import { randomBytes, timingSafeEqual } from "node:crypto";
import { canonicalizeJson, sha256Hex, type JsonValue } from "../contracts/canonical.js";

/** The protocol is intentionally a byte-level primitive; it does not open sockets or select a model provider. */
export const GJC_REVIEW_BROKER_FD = 3 as const;
export const GJC_REVIEW_BROKER_PROTOCOL_VERSION = 1 as const;
export const GJC_REVIEW_BROKER_FRAME_HEADER_BYTES = 4 as const;
export const GJC_REVIEW_BROKER_MAX_FRAME_BYTES = 8 * 1024 * 1024;
export const GJC_REVIEW_BROKER_MAX_SESSION_INIT_FRAME_BYTES = 1 * 1024 * 1024;
export const GJC_REVIEW_BROKER_CHALLENGE_BYTES = 32 as const;

// Short aliases make the cap part of the public protocol vocabulary without hiding the scoped names above.
export const FRAME_HEADER_BYTES = GJC_REVIEW_BROKER_FRAME_HEADER_BYTES;
export const MAX_FRAME_BYTES = GJC_REVIEW_BROKER_MAX_FRAME_BYTES;
export const MAX_SESSION_INIT_FRAME_BYTES = GJC_REVIEW_BROKER_MAX_SESSION_INIT_FRAME_BYTES;
export const CHALLENGE_BYTES = GJC_REVIEW_BROKER_CHALLENGE_BYTES;

export const GJC_REVIEW_BROKER_ROLES = Object.freeze([
  "A1",
  "A2",
  "A3",
  "A4",
  "A5",
] as const);
export type GjcReviewBrokerRole = (typeof GJC_REVIEW_BROKER_ROLES)[number];

/** Bounded categories emitted by the isolated lane worker when no structured result is available. */
export const GJC_LANE_FAILURE_CATEGORIES = Object.freeze([
  "assistant_error",
  "assistant_truncated",
  "no_completion_text",
  "completion_schema",
  "transport_error",
  "timeout",
  "sandbox_violation",
  "protocol_violation",
] as const);
export type GjcLaneFailureCategory = (typeof GJC_LANE_FAILURE_CATEGORIES)[number];
export interface GjcLaneFailureDiagnostics {
  readonly category: GjcLaneFailureCategory;
  /** Optional durable discriminator for an audited legacy harness defect. */
  readonly legacySignature?: string;
  readonly stopReason?: string;
  readonly lastEventType?: string;
  readonly rootError?: string;
  readonly rootCause?: string;
  readonly retryable?: boolean;
  readonly evidence: string;
}

/** Validates the closed, bounded diagnostics object carried by lane_failed. */
export function parseGjcLaneFailureDiagnostics(value: unknown): GjcLaneFailureDiagnostics {
  if (!isRecord(value)) throw new GjcReviewBrokerProtocolError("message_invalid", "lane_failed diagnostics must be an object");
  const keys = Object.keys(value);
  if (keys.some((key) => !["category", "legacySignature", "stopReason", "lastEventType", "rootError", "rootCause", "retryable", "evidence"].includes(key)) || !Object.hasOwn(value, "category") || !Object.hasOwn(value, "evidence")) {
    throw new GjcReviewBrokerProtocolError("message_invalid", "lane_failed diagnostics must be a closed object");
  }
  const category = value.category;
  if (typeof category !== "string" || !GJC_LANE_FAILURE_CATEGORIES.includes(category as GjcLaneFailureCategory)) {
    throw new GjcReviewBrokerProtocolError("message_invalid", "lane_failed diagnostics category is invalid");
  }
  const bounded = (key: string, limit: number, required = false): string | undefined => {
    const field = value[key];
    if (field === undefined && !required) return undefined;
    if (typeof field !== "string" || hasLoneSurrogate(field) || field.length === 0 || field.length > limit) {
      throw new GjcReviewBrokerProtocolError("message_invalid", `lane_failed diagnostics ${key} is not bounded`);
    }
    return sanitizeBrokerText(field);
  };
  const stopReason = bounded("stopReason", 128);
  const legacySignature = bounded("legacySignature", 128);
  const lastEventType = bounded("lastEventType", 128);
  const rootError = bounded("rootError", 512);
  const rootCause = bounded("rootCause", 768);
  const retryable = value.retryable === undefined ? undefined : value.retryable;
  if (retryable !== undefined && typeof retryable !== "boolean") {
    throw new GjcReviewBrokerProtocolError("message_invalid", "lane_failed diagnostics retryable must be boolean");
  }
  return Object.freeze({
    category: category as GjcLaneFailureCategory,
    ...(legacySignature === undefined ? {} : { legacySignature }),
    ...(stopReason === undefined ? {} : { stopReason }),
    ...(lastEventType === undefined ? {} : { lastEventType }),
    ...(rootError === undefined ? {} : { rootError }),
    ...(rootCause === undefined ? {} : { rootCause }),
    ...(retryable === undefined ? {} : { retryable }),
    evidence: bounded("evidence", 768, true)!,
  });
}

export type GjcReviewBrokerDiagnosticCode =
  | "frame_malformed"
  | "frame_oversized"
  | "session_init_oversized"
  | "utf8_invalid"
  | "json_invalid"
  | "message_invalid"
  | "sequence_invalid"
  | "challenge_invalid"
  | "challenge_replayed"
  | "prompt_digest_mismatch"
  | "role_mismatch"
  | "authority_binding_mismatch"
  | "handshake_state_invalid"
  | "lease_closed";

/** Every protocol failure is typed and fail-closed; callers must not fall back to another transport. */
export class GjcReviewBrokerProtocolError extends Error {
  constructor(
    readonly diagnosticCode: GjcReviewBrokerDiagnosticCode,
    message: string,
  ) {
    super(`gjc_review_broker_protocol: ${message}`);
    this.name = "GjcReviewBrokerProtocolError";
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export type GjcReviewBrokerChallenge = Readonly<{
  readonly type: "challenge";
  readonly seq: 0;
  readonly challenge: string;
}>;

export type GjcReviewBrokerChallengeResponse = Readonly<{
  readonly type: "challenge_response";
  readonly seq: 1;
  readonly response: string;
}>;

export type GjcReviewBrokerSessionInit = Readonly<{
  readonly type: "session_init";
  readonly seq: 2;
  readonly role: GjcReviewBrokerRole;
  /** The two prompt roles are deliberately separate wire fields. */
  readonly system: string;
  readonly user: string;
  /** Lowercase SHA-256 over the canonical { role, system, user } tuple. */
  readonly promptDigest: string;
  readonly allocationId?: string;
  readonly generation?: string;
  readonly snapshotDigest?: string;
}>;

export type GjcReviewBrokerSessionReady = Readonly<{
  readonly type: "session_ready";
  readonly seq: 3;
  readonly role: GjcReviewBrokerRole;
  readonly promptDigest: string;
}>;

export type GjcReviewBrokerData = Readonly<{
  readonly type: "broker_data";
  readonly seq: number;
  readonly role: GjcReviewBrokerRole;
  readonly promptDigest: string;
  readonly payload: JsonValue;
}>;

export type GjcReviewBrokerMessage =
  | GjcReviewBrokerChallenge
  | GjcReviewBrokerChallengeResponse
  | GjcReviewBrokerSessionInit
  | GjcReviewBrokerSessionReady
  | GjcReviewBrokerData;

export interface GjcReviewBrokerSessionInitInput {
  readonly role: GjcReviewBrokerRole;
  readonly system: string;
  readonly user: string;
  readonly seq?: 2;
  readonly authorityBinding?: GjcReviewBrokerAuthorityBinding;
}

export interface GjcReviewBrokerHostOptions extends GjcReviewBrokerSessionInitInput {
  /** A fixed challenge is a deterministic test seam; production callers use fresh random bytes. */
  readonly challenge?: Uint8Array;
}

export interface GjcReviewBrokerAuthorityBinding {
  readonly allocationId: string;
  readonly generation: string;
  readonly snapshotDigest: string;
}

export interface GjcReviewBrokerHandshakeResult {
  readonly readyFrame: Uint8Array;
  readonly ready: GjcReviewBrokerSessionReady;
  readonly sessionInit: GjcReviewBrokerSessionInit;
  readonly lease: GjcReviewBrokerLease;
}

const textDecoder = new TextDecoder("utf-8", { fatal: true });
const textEncoder = new TextEncoder();
const digestPattern = /^[0-9a-f]{64}$/;
const challengePattern = /^[0-9a-f]{64}$/;

function protocolError(code: GjcReviewBrokerDiagnosticCode, message: string): never {
  throw new GjcReviewBrokerProtocolError(code, message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasLoneSurrogate(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = index + 1 < text.length ? text.charCodeAt(index + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        index += 1;
        continue;
      }
      return true;
    }
    if (code >= 0xdc00 && code <= 0xdfff) return true;
  }
  return false;
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[], label: string): void {
  const expected = new Set(keys);
  const actual = Object.keys(value);
  if (actual.length !== expected.size || actual.some((key) => !expected.has(key))) {
    protocolError("message_invalid", `${label} must be a closed JSON object`);
  }
}

function stringField(value: Record<string, unknown>, key: string, label: string): string {
  const field = value[key];
  if (typeof field !== "string" || hasLoneSurrogate(field)) {
    protocolError("message_invalid", `${label}.${key} must be a Unicode scalar string`);
  }
  return field;
}

function sequenceField(value: Record<string, unknown>, label: string): number {
  const sequence = value.seq;
  if (typeof sequence !== "number" || !Number.isSafeInteger(sequence) || sequence < 0 || sequence > 0xffffffff) {
    protocolError("sequence_invalid", `${label}.seq must be an unsigned 32-bit integer`);
  }
  return sequence;
}

function roleField(value: Record<string, unknown>, label: string): GjcReviewBrokerRole {
  const role = value.role;
  if (typeof role !== "string" || !GJC_REVIEW_BROKER_ROLES.includes(role as GjcReviewBrokerRole)) {
    protocolError("role_mismatch", `${label}.role is not a registered review role`);
  }
  return role as GjcReviewBrokerRole;
}

function digestField(value: Record<string, unknown>, key: string, label: string): string {
  const digest = stringField(value, key, label);
  if (!digestPattern.test(digest)) protocolError("prompt_digest_mismatch", `${label}.${key} is not a SHA-256 digest`);
  return digest;
}

function isJsonValue(value: unknown): value is JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return typeof value !== "string" || !hasLoneSurrogate(value);
  }
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJsonValue);
  if (!isRecord(value)) return false;
  return Object.entries(value).every(([key, child]) => !hasLoneSurrogate(key) && isJsonValue(child));
}

/** Replaces UTF-16 lone surrogates before producer values cross the broker. */
export function sanitizeBrokerText(text: string): string {
  let output = "";
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = index + 1 < text.length ? text.charCodeAt(index + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        output += text[index]! + text[index + 1]!;
        index += 1;
      } else output += "\uFFFD";
    } else if (code >= 0xdc00 && code <= 0xdfff) output += "\uFFFD";
    else output += text[index]!;
  }
  return output;
}

function challengeHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

function challengeBytes(value: string): Uint8Array {
  if (!challengePattern.test(value)) protocolError("challenge_invalid", "challenge must be exactly 32 bytes encoded as lowercase hex");
  return new Uint8Array(Buffer.from(value, "hex"));
}

/** Computes the immutable digest that binds role and the two distinct prompt strings. */
export function computeGjcReviewPromptDigest(role: GjcReviewBrokerRole, system: string, user: string): string {
  if (!GJC_REVIEW_BROKER_ROLES.includes(role)) protocolError("role_mismatch", "cannot digest an unregistered review role");
  if (hasLoneSurrogate(system) || hasLoneSurrogate(user)) {
    protocolError("message_invalid", "prompt strings must contain Unicode scalar values");
  }
  return sha256Hex(canonicalizeJson({ role, system, user } as unknown as JsonValue));
}

export const promptDigest = computeGjcReviewPromptDigest;

/** Creates the exact role-preserving session_init object. */
export function createGjcReviewBrokerSessionInit(input: GjcReviewBrokerSessionInitInput): GjcReviewBrokerSessionInit {
  if (input.seq !== undefined && input.seq !== 2) protocolError("sequence_invalid", "session_init.seq must be 2");
  const promptDigest = computeGjcReviewPromptDigest(input.role, input.system, input.user);
  const binding = input.authorityBinding;
  if (binding !== undefined && (!binding.allocationId || !binding.generation || !digestPattern.test(binding.snapshotDigest))) {
    protocolError("authority_binding_mismatch", "authority binding is invalid");
  }
  return Object.freeze({
    type: "session_init" as const,
    seq: 2 as const,
    role: input.role,
    system: input.system,
    user: input.user,
    promptDigest,
    ...(binding === undefined ? {} : { allocationId: binding.allocationId, generation: binding.generation, snapshotDigest: binding.snapshotDigest }),
  });
}

export const createSessionInit = createGjcReviewBrokerSessionInit;

function validateMessage(value: unknown): GjcReviewBrokerMessage {
  if (!isRecord(value)) protocolError("message_invalid", "frame JSON must be an object");
  const type = value.type;
  if (typeof type !== "string") protocolError("message_invalid", "frame message type is required");

  if (type === "challenge") {
    exactKeys(value, ["type", "seq", "challenge"], "challenge");
    const seq = sequenceField(value, "challenge");
    if (seq !== 0) protocolError("sequence_invalid", "challenge.seq must be 0");
    const challenge = stringField(value, "challenge", "challenge");
    challengeBytes(challenge);
    return Object.freeze({ type, seq: 0, challenge });
  }
  if (type === "challenge_response") {
    exactKeys(value, ["type", "seq", "response"], "challenge_response");
    const seq = sequenceField(value, "challenge_response");
    if (seq !== 1) protocolError("sequence_invalid", "challenge_response.seq must be 1");
    const response = stringField(value, "response", "challenge_response");
    challengeBytes(response);
    return Object.freeze({ type, seq: 1, response });
  }
  if (type === "session_init") {
    const bindingKeys = ["allocationId", "generation", "snapshotDigest"];
    const hasBinding = bindingKeys.some((key) => Object.hasOwn(value, key));
    exactKeys(value, hasBinding ? ["type", "seq", "role", "system", "user", "promptDigest", ...bindingKeys] : ["type", "seq", "role", "system", "user", "promptDigest"], "session_init");
    const seq = sequenceField(value, "session_init");
    if (seq !== 2) protocolError("sequence_invalid", "session_init.seq must be 2");
    const role = roleField(value, "session_init");
    const system = stringField(value, "system", "session_init");
    const user = stringField(value, "user", "session_init");
    const promptDigest = digestField(value, "promptDigest", "session_init");
    if (promptDigest !== computeGjcReviewPromptDigest(role, system, user)) {
      protocolError("prompt_digest_mismatch", "session_init prompt digest does not bind its role and prompt strings");
    }
    if (hasBinding && (!stringField(value, "allocationId", "session_init") || !stringField(value, "generation", "session_init") || !digestPattern.test(stringField(value, "snapshotDigest", "session_init")))) {
      protocolError("authority_binding_mismatch", "session_init authority binding is invalid");
    }
    return Object.freeze({ type, seq: 2, role, system, user, promptDigest, ...(hasBinding ? { allocationId: value.allocationId as string, generation: value.generation as string, snapshotDigest: value.snapshotDigest as string } : {}) });
  }
  if (type === "session_ready") {
    exactKeys(value, ["type", "seq", "role", "promptDigest"], "session_ready");
    const seq = sequenceField(value, "session_ready");
    if (seq !== 3) protocolError("sequence_invalid", "session_ready.seq must be 3");
    const role = roleField(value, "session_ready");
    const promptDigest = digestField(value, "promptDigest", "session_ready");
    return Object.freeze({ type, seq: 3, role, promptDigest });
  }
  if (type === "broker_data") {
    exactKeys(value, ["type", "seq", "role", "promptDigest", "payload"], "broker_data");
    const seq = sequenceField(value, "broker_data");
    if (seq < 4) protocolError("sequence_invalid", "broker_data.seq must follow the handshake");
    const role = roleField(value, "broker_data");
    const promptDigest = digestField(value, "promptDigest", "broker_data");
    if (!isJsonValue(value.payload)) protocolError("message_invalid", "broker_data.payload must be JSON data");
    return Object.freeze({ type, seq, role, promptDigest, payload: value.payload as JsonValue });
  }
  protocolError("message_invalid", `unknown frame message type: ${type}`);
}

function frameLimitFor(message: GjcReviewBrokerMessage): number {
  return message.type === "session_init" ? GJC_REVIEW_BROKER_MAX_SESSION_INIT_FRAME_BYTES : GJC_REVIEW_BROKER_MAX_FRAME_BYTES;
}

/** Encodes one closed JSON message with an unsigned big-endian payload-length prefix. */
export function encodeGjcReviewBrokerFrame(message: GjcReviewBrokerMessage): Uint8Array {
  const validated = validateMessage(message);
  const payload = textEncoder.encode(JSON.stringify(validated));
  const totalBytes = GJC_REVIEW_BROKER_FRAME_HEADER_BYTES + payload.byteLength;
  const maximum = frameLimitFor(validated);
  if (totalBytes > maximum) {
    protocolError(
      validated.type === "session_init" ? "session_init_oversized" : "frame_oversized",
      `${validated.type} frame exceeds its ${maximum} byte cap`,
    );
  }
  const frame = new Uint8Array(totalBytes);
  new DataView(frame.buffer).setUint32(0, payload.byteLength, false);
  frame.set(payload, GJC_REVIEW_BROKER_FRAME_HEADER_BYTES);
  return frame;
}

export const encodeFrame = encodeGjcReviewBrokerFrame;

export interface GjcReviewBrokerDecodeOptions {
  /** Use this for a frame whose type is expected to be session_init. */
  readonly sessionInit?: boolean;
  /** Optional smaller bound for a caller-owned subprotocol. */
  readonly maximumFrameBytes?: number;
}

/** JSON.parse silently keeps the last duplicate key; the wire format does not. */
function rejectDuplicateJsonKeys(json: string): void {
  let index = 0;
  const whitespace = () => {
    while (index < json.length && /\s/.test(json[index]!)) index += 1;
  };
  const parseString = (): string => {
    const start = index;
    if (json[index] !== '"') throw new Error("expected JSON string");
    index += 1;
    while (index < json.length) {
      const character = json[index]!;
      if (character === "\\") {
        index += 2;
        continue;
      }
      index += 1;
      if (character === '"') {
        return JSON.parse(json.slice(start, index)) as string;
      }
    }
    throw new Error("unterminated JSON string");
  };
  const parseValue = (): void => {
    whitespace();
    const character = json[index];
    if (character === '"') {
      parseString();
      return;
    }
    if (character === "{") {
      index += 1;
      whitespace();
      const keys = new Set<string>();
      if (json[index] === "}") {
        index += 1;
        return;
      }
      while (index < json.length) {
        whitespace();
        const key = parseString();
        if (keys.has(key)) throw new Error("duplicate JSON object key");
        keys.add(key);
        whitespace();
        if (json[index] !== ":") throw new Error("expected JSON object colon");
        index += 1;
        parseValue();
        whitespace();
        if (json[index] === "}") {
          index += 1;
          return;
        }
        if (json[index] !== ",") throw new Error("expected JSON object comma");
        index += 1;
      }
      throw new Error("unterminated JSON object");
    }
    if (character === "[") {
      index += 1;
      whitespace();
      if (json[index] === "]") {
        index += 1;
        return;
      }
      while (index < json.length) {
        parseValue();
        whitespace();
        if (json[index] === "]") {
          index += 1;
          return;
        }
        if (json[index] !== ",") throw new Error("expected JSON array comma");
        index += 1;
      }
      throw new Error("unterminated JSON array");
    }
    const start = index;
    while (index < json.length && !/[\s,[\]{}:]/.test(json[index]!)) index += 1;
    if (start === index) throw new Error("expected JSON value");
  };
  parseValue();
  whitespace();
  if (index !== json.length) throw new Error("trailing JSON value");
}

/** Decodes one complete frame and rejects truncation, trailing bytes, invalid UTF-8, and non-closed JSON. */
export function decodeGjcReviewBrokerFrame(frame: Uint8Array, options: GjcReviewBrokerDecodeOptions = {}): GjcReviewBrokerMessage {
  if (!(frame instanceof Uint8Array) || frame.byteLength < GJC_REVIEW_BROKER_FRAME_HEADER_BYTES) {
    protocolError("frame_malformed", "frame must contain a four-byte length prefix");
  }
  const requestedMaximum = options.maximumFrameBytes ?? GJC_REVIEW_BROKER_MAX_FRAME_BYTES;
  if (!Number.isSafeInteger(requestedMaximum) || requestedMaximum < GJC_REVIEW_BROKER_FRAME_HEADER_BYTES) {
    protocolError("frame_malformed", "maximum frame bound is invalid");
  }
  const maximum = Math.min(
    requestedMaximum,
    options.sessionInit ? GJC_REVIEW_BROKER_MAX_SESSION_INIT_FRAME_BYTES : GJC_REVIEW_BROKER_MAX_FRAME_BYTES,
  );
  if (frame.byteLength > maximum) {
    protocolError(options.sessionInit ? "session_init_oversized" : "frame_oversized", "frame exceeds its configured cap");
  }
  const payloadBytes = new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getUint32(0, false);
  if (payloadBytes > maximum - GJC_REVIEW_BROKER_FRAME_HEADER_BYTES) {
    protocolError(options.sessionInit ? "session_init_oversized" : "frame_oversized", "declared payload exceeds its configured cap");
  }
  if (frame.byteLength !== GJC_REVIEW_BROKER_FRAME_HEADER_BYTES + payloadBytes) {
    protocolError("frame_malformed", "frame has truncated or trailing bytes");
  }
  let json: string;
  try {
    json = textDecoder.decode(frame.subarray(GJC_REVIEW_BROKER_FRAME_HEADER_BYTES));
  } catch {
    protocolError("utf8_invalid", "frame payload is not valid UTF-8");
  }
  let value: unknown;
  try {
    rejectDuplicateJsonKeys(json);
    value = JSON.parse(json) as unknown;
  } catch {
    protocolError("json_invalid", "frame payload is not valid JSON");
  }
  const message = validateMessage(value);
  if (options.sessionInit && message.type !== "session_init") {
    protocolError("message_invalid", "session-init decode requires a session_init message");
  }
  if (!options.sessionInit && message.type === "session_init") {
    // The cap is checked again after type discrimination so callers cannot accidentally bypass the narrow cap.
    if (frame.byteLength > GJC_REVIEW_BROKER_MAX_SESSION_INIT_FRAME_BYTES) {
      protocolError("session_init_oversized", "session_init frame exceeds its 1 MiB cap");
    }
  }
  return message;
}

export const decodeFrame = decodeGjcReviewBrokerFrame;

type HandshakeState = "challenge_sent" | "response_accepted" | "ready" | "failed";

/** Host-owned half of the FD-3 handshake. The host supplies and authenticates all role/prompt authority. */
export class GjcReviewBrokerHost {
  private readonly challengeValue: Uint8Array;
  private readonly challengeFrameValue: Uint8Array;
  readonly expectedSessionInit: GjcReviewBrokerSessionInit;
  private state: HandshakeState = "challenge_sent";

  constructor(options: GjcReviewBrokerHostOptions) {
    const challenge = options.challenge === undefined ? randomBytes(GJC_REVIEW_BROKER_CHALLENGE_BYTES) : new Uint8Array(options.challenge);
    if (challenge.byteLength !== GJC_REVIEW_BROKER_CHALLENGE_BYTES) {
      protocolError("challenge_invalid", "host challenge must be exactly 32 bytes");
    }
    this.challengeValue = new Uint8Array(challenge);
    this.expectedSessionInit = createGjcReviewBrokerSessionInit(options);
    this.challengeFrameValue = encodeGjcReviewBrokerFrame({ type: "challenge", seq: 0, challenge: challengeHex(this.challengeValue) });
  }

  /** Returns a copy so callers cannot mutate host challenge authority. */
  get challenge(): Uint8Array {
    return new Uint8Array(this.challengeValue);
  }

  get challengeFrame(): Uint8Array {
    return new Uint8Array(this.challengeFrameValue);
  }

  get handshakeState(): HandshakeState {
    return this.state;
  }

  private fail(code: GjcReviewBrokerDiagnosticCode, message: string): never {
    this.state = "failed";
    protocolError(code, message);
  }

  acceptChallengeResponse(frame: Uint8Array): void {
    if (this.state !== "challenge_sent") {
      if (this.state === "response_accepted" || this.state === "ready") {
        let replay: GjcReviewBrokerMessage | undefined;
        try {
          replay = decodeGjcReviewBrokerFrame(frame);
        } catch {
          this.fail("handshake_state_invalid", "challenge response arrived after the challenge was consumed");
        }
        if (replay?.type === "challenge_response") this.fail("challenge_replayed", "challenge response is one-time");
      }
      this.fail("handshake_state_invalid", "challenge response is not valid in the current handshake state");
    }
    let message: GjcReviewBrokerMessage;
    try {
      message = decodeGjcReviewBrokerFrame(frame);
    } catch (error) {
      this.state = "failed";
      throw error;
    }
    if (message.type !== "challenge_response") this.fail("message_invalid", "expected challenge_response after challenge");
    if (message.seq !== 1) this.fail("sequence_invalid", "challenge response sequence is not 1");
    const expected = Buffer.from(this.challengeValue);
    const actual = Buffer.from(challengeBytes(message.response));
    if (!timingSafeEqual(expected, actual)) this.fail("challenge_invalid", "challenge response does not match the one-time challenge");
    this.state = "response_accepted";
  }

  acceptSessionInit(frame: Uint8Array): GjcReviewBrokerHandshakeResult {
    if (this.state !== "response_accepted") {
      if (this.state === "ready") this.fail("handshake_state_invalid", "session_init was replayed after session_ready");
      this.fail("handshake_state_invalid", "session_init requires an accepted challenge response");
    }
    let message: GjcReviewBrokerMessage;
    try {
      message = decodeGjcReviewBrokerFrame(frame, { sessionInit: true });
    } catch (error) {
      this.state = "failed";
      throw error;
    }
    if (message.type !== "session_init") this.fail("message_invalid", "expected session_init after challenge response");
    if (message.seq !== 2) this.fail("sequence_invalid", "session_init sequence is not 2");
    if (message.role !== this.expectedSessionInit.role) this.fail("role_mismatch", "session_init role does not match host authority");
    if (message.system !== this.expectedSessionInit.system || message.user !== this.expectedSessionInit.user) {
      this.fail("prompt_digest_mismatch", "session_init prompt roles or strings do not match host authority");
    }
    if (message.promptDigest !== this.expectedSessionInit.promptDigest) {
      this.fail("prompt_digest_mismatch", "session_init prompt digest does not match host authority");
    }
    if (message.allocationId !== this.expectedSessionInit.allocationId || message.generation !== this.expectedSessionInit.generation || message.snapshotDigest !== this.expectedSessionInit.snapshotDigest) {
      this.fail("authority_binding_mismatch", "session_init authority binding does not match host authority");
    }
    const ready: GjcReviewBrokerSessionReady = Object.freeze({
      type: "session_ready",
      seq: 3,
      role: this.expectedSessionInit.role,
      promptDigest: this.expectedSessionInit.promptDigest,
    });
    this.state = "ready";
    const readyFrame = encodeGjcReviewBrokerFrame(ready);
    return {
      readyFrame,
      ready,
      sessionInit: message,
      lease: new GjcReviewBrokerLease(this.expectedSessionInit.role, this.expectedSessionInit.promptDigest),
    };
  }
}

export const GjcReviewBrokerHandshake = GjcReviewBrokerHost;

export function createGjcReviewBrokerHost(options: GjcReviewBrokerHostOptions): GjcReviewBrokerHost {
  return new GjcReviewBrokerHost(options);
}

/** A private session lease. Closing it happens before parsing, so late or malformed frames cannot act after close. */
export class GjcReviewBrokerLease {
  private closed = false;
  private nextInboundSequence = 4;
  private nextOutboundSequence = 4;

  constructor(
    readonly role: GjcReviewBrokerRole,
    readonly promptDigest: string,
  ) {
    if (!digestPattern.test(promptDigest)) protocolError("prompt_digest_mismatch", "lease requires a SHA-256 prompt digest");
  }

  get isClosed(): boolean {
    return this.closed;
  }

  close(): void {
    this.closed = true;
  }

  private assertOpen(): void {
    if (this.closed) protocolError("lease_closed", "frame rejected after the session lease was closed");
  }

  /** Accepts one inbound broker_data frame, enforcing role, digest, and monotonic sequence. */
  receiveFrame(frame: Uint8Array): GjcReviewBrokerData {
    this.assertOpen();
    let message: GjcReviewBrokerMessage;
    try {
      message = decodeGjcReviewBrokerFrame(frame);
    } catch (error) {
      this.closed = true;
      throw error;
    }
    if (message.type !== "broker_data") {
      this.closed = true;
      protocolError("message_invalid", "lease accepts only broker_data after session_ready");
    }
    if (message.seq !== this.nextInboundSequence) {
      this.closed = true;
      protocolError("sequence_invalid", `expected broker_data sequence ${this.nextInboundSequence}, received ${message.seq}`);
    }
    if (message.role !== this.role) {
      this.closed = true;
      protocolError("role_mismatch", "broker_data role does not match the leased session");
    }
    if (message.promptDigest !== this.promptDigest) {
      this.closed = true;
      protocolError("prompt_digest_mismatch", "broker_data prompt digest does not match the leased session");
    }
    this.nextInboundSequence += 1;
    return message;
  }

  acceptFrame(frame: Uint8Array): GjcReviewBrokerData {
    return this.receiveFrame(frame);
  }

  receive(frame: Uint8Array): GjcReviewBrokerData {
    return this.receiveFrame(frame);
  }

  /** Creates a role-bound outbound broker_data frame without selecting a transport or provider. */
  send(payload: JsonValue): Uint8Array {
    this.assertOpen();
    if (!isJsonValue(payload)) protocolError("message_invalid", "broker_data payload must be JSON data");
    const message: GjcReviewBrokerData = {
      type: "broker_data",
      seq: this.nextOutboundSequence,
      role: this.role,
      promptDigest: this.promptDigest,
      payload,
    };
    this.nextOutboundSequence += 1;
    return encodeGjcReviewBrokerFrame(message);
  }
}

