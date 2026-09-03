import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { canonicalizeJson, type JsonValue, sha256Hex } from "../contracts/canonical.js";
import { REVIEW_TREE_LANES_V2, type ReviewTreeLaneV2 } from "../storage/repository-types.js";

export type { ReviewTreeLaneV2 } from "../storage/repository-types.js";

/** Durable wire version. Application callers use the unversioned protocol names below. */
export const REVIEW_SESSION_PROTOCOL_VERSION = 1 as const;
export const REVIEW_SESSION_BROKER_FD = 3 as const;
export const REVIEW_SESSION_FRAME_HEADER_BYTES = 4 as const;
export const REVIEW_SESSION_MAX_FRAME_BYTES = 1_048_576 as const;
export const REVIEW_SESSION_MAX_EVIDENCE_BYTES = 1_000_000 as const;
export const REVIEW_SESSION_MAX_DIFF_CHUNK_BYTES = 200_000 as const;

export type ReviewSessionRole = "LANE" | "WRAPUP";
export type WrapUpPhase = "SUMMARY" | "NORMALIZE";
export type ReviewSessionEvidenceOperation =
  | "manifest"
  | "read_diff"
  | "read_file"
  | "ci_summary"
  | "pr_metadata"
  | "intent_projection"
  | "lane_documents"
  | "summary_document";

export interface ReviewSessionProtocolLimits {
  readonly maxFrameBytes: number;
  readonly maxEvidenceBytes: number;
  readonly maxModelBytes: number;
  readonly heartbeatIntervalMs: number;
  readonly heartbeatTimeoutMs: number;
}
export const REVIEW_SESSION_PROTOCOL_LIMITS: ReviewSessionProtocolLimits = Object.freeze({
  maxFrameBytes: REVIEW_SESSION_MAX_FRAME_BYTES,
  maxEvidenceBytes: REVIEW_SESSION_MAX_EVIDENCE_BYTES,
  maxModelBytes: 16_777_216,
  heartbeatIntervalMs: 10_000,
  heartbeatTimeoutMs: 30_000,
});

export type ReviewSessionFrameHeader = Readonly<{
  readonly version: 1;
  readonly type: string;
  readonly treeId: string;
  readonly sessionBindingId: string;
  readonly attemptId: string;
  readonly descriptorDigest: string;
  readonly connectionId: string;
  readonly connectionEpoch: number;
  readonly sequence: number;
  readonly role: ReviewSessionRole;
  readonly lane?: ReviewTreeLaneV2;
  readonly phase?: WrapUpPhase;
  readonly sdkSessionId?: string;
}>;

export type ReviewSessionChallengeFrame = ReviewSessionFrameHeader &
  Readonly<{
    readonly type: "challenge";
    readonly snapshotDigest: string;
    readonly authorityDigest: string;
    readonly nonce: string;
  }>;
export type ReviewSessionChallengeResponseFrame = ReviewSessionFrameHeader &
  Readonly<{
    readonly type: "challenge_response";
    readonly nonce: string;
  }>;
export type ReviewSessionReadyFrame = ReviewSessionFrameHeader &
  Readonly<{
    readonly type: "session_ready";
    readonly sdkSessionId: string;
  }>;
export type ReviewSessionReadyAckFrame = ReviewSessionFrameHeader &
  Readonly<{
    readonly type: "session_ready_ack";
    readonly sdkSessionId: string;
    readonly snapshotDigest: string;
    readonly authorityDigest: string;
    readonly limitsDigest: string;
  }>;
export type ReviewSessionModelRequestFrame = ReviewSessionFrameHeader &
  Readonly<{
    readonly type: "model_request";
    readonly requestId: string;
    readonly context: JsonValue;
    readonly maxTokens: number;
  }>;
export type ReviewSessionModelEventFrame = ReviewSessionFrameHeader &
  Readonly<{
    readonly type: "model_event";
    readonly requestId: string;
    readonly event: JsonValue;
    readonly eventSequence: number;
  }>;
export type ReviewSessionModelEndFrame = ReviewSessionFrameHeader &
  Readonly<{
    readonly type: "model_end";
    readonly requestId: string;
    readonly reason: "stop" | "length" | "tool_use" | "error" | "cancelled";
    readonly usage?: JsonValue;
  }>;
export type ReviewSessionModelCancelFrame = ReviewSessionFrameHeader &
  Readonly<{
    readonly type: "model_cancel";
    readonly requestId: string;
    readonly cause: "timeout" | "steering" | "session_cancelled" | "shutdown";
  }>;
export type ReviewSessionEvidenceReadFrame = ReviewSessionFrameHeader &
  Readonly<{
    readonly type: "evidence_read";
    readonly requestId: string;
    readonly operation: ReviewSessionEvidenceOperation;
    readonly path?: string;
    readonly offset?: number;
    readonly length?: number;
  }>;
export type ReviewSessionEvidenceResultFrame = ReviewSessionFrameHeader &
  Readonly<{
    readonly type: "evidence_result";
    readonly requestId: string;
    readonly operation: ReviewSessionEvidenceOperation;
    readonly resultDigest: string;
    readonly value: JsonValue;
    readonly offset: number;
    readonly bytesRead: number;
    readonly eof: boolean;
    readonly path?: string;
  }>;
export type ReviewSessionDocumentSubmitFrame = ReviewSessionFrameHeader &
  Readonly<{
    readonly type: "document_submit";
    readonly requestId: string;
    readonly document: JsonValue;
    readonly documentDigest: string;
  }>;
export type ReviewSessionDocumentAckFrame = ReviewSessionFrameHeader &
  Readonly<{
    readonly type: "document_ack";
    readonly requestId: string;
    readonly documentDigest: string;
    readonly artifactDigest: string;
  }>;
export type ReviewSessionDocumentRejectFrame = ReviewSessionFrameHeader &
  Readonly<{
    readonly type: "document_reject";
    readonly requestId: string;
    readonly documentDigest: string;
    readonly rejectCode:
      | "schema_invalid"
      | "identity_mismatch"
      | "descriptor_mismatch"
      | "evidence_mismatch"
      | "coverage_incomplete"
      | "input_mismatch"
      | "stale_authority"
      | "duplicate"
      | "exhausted";
  }>;
export type ReviewSessionHeartbeatFrame = ReviewSessionFrameHeader &
  Readonly<{
    readonly type: "heartbeat" | "heartbeat_ack";
    readonly leaseEpoch: number;
    readonly counter: number;
  }>;
export type ReviewSessionCancelFrame = ReviewSessionFrameHeader &
  Readonly<{
    readonly type: "session_cancel";
    readonly cause: "timeout" | "host_cancelled" | "shutdown";
  }>;
export type ReviewSessionProtocolErrorFrame = ReviewSessionFrameHeader &
  Readonly<{
    readonly type: "protocol_error";
    readonly code: ReviewSessionProtocolDiagnosticCode;
    readonly requestId?: string;
  }>;

export type ReviewSessionFrame =
  | ReviewSessionChallengeFrame
  | ReviewSessionChallengeResponseFrame
  | ReviewSessionReadyFrame
  | ReviewSessionReadyAckFrame
  | ReviewSessionModelRequestFrame
  | ReviewSessionModelEventFrame
  | ReviewSessionModelEndFrame
  | ReviewSessionModelCancelFrame
  | ReviewSessionEvidenceReadFrame
  | ReviewSessionEvidenceResultFrame
  | ReviewSessionDocumentSubmitFrame
  | ReviewSessionDocumentAckFrame
  | ReviewSessionDocumentRejectFrame
  | ReviewSessionHeartbeatFrame
  | ReviewSessionCancelFrame
  | ReviewSessionProtocolErrorFrame;

export type ReviewSessionProtocolDiagnosticCode =
  | "frame_malformed"
  | "frame_oversized"
  | "utf8_invalid"
  | "json_invalid"
  | "message_invalid"
  | "schema_version_mismatch"
  | "identity_mismatch"
  | "sequence_replay"
  | "sequence_out_of_order"
  | "evidence_invalid"
  | "document_invalid"
  | "request_replay"
  | "stream_overflow"
  | "credential_payload"
  | "host_path_payload"
  | "handshake_invalid"
  | "protocol_closed";

export class ReviewSessionProtocolError extends Error {
  readonly diagnosticCode: ReviewSessionProtocolDiagnosticCode;
  constructor(code: ReviewSessionProtocolDiagnosticCode, message: string) {
    super(`review_session_protocol: ${message}`);
    this.name = "ReviewSessionProtocolError";
    this.diagnosticCode = code;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const digestPattern = /^[0-9a-f]{64}$/;
const idPattern = /^[A-Za-z0-9._:@+\-/]{1,256}$/;
const pathPattern = /^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[^\0]{1,4096}$/;
const noncePattern = /^[0-9a-f]{64}$/;
const operationSet = new Set<ReviewSessionEvidenceOperation>([
  "manifest",
  "read_diff",
  "read_file",
  "ci_summary",
  "pr_metadata",
  "intent_projection",
  "lane_documents",
  "summary_document",
]);
const roles = new Set<ReviewSessionRole>(["LANE", "WRAPUP"]);
const phases = new Set<WrapUpPhase>(["SUMMARY", "NORMALIZE"]);
const credentialKeys = new Set([
  "credential",
  "credentials",
  "token",
  "accessToken",
  "refreshToken",
  "password",
  "secret",
  "authorization",
  "apiKey",
  "leaseToken",
]);
const pathKeys = new Set([
  "statePath",
  "hostPath",
  "worktreePath",
  "factsPath",
  "databasePath",
  "configPath",
  "operatorHome",
]);

function fail(code: ReviewSessionProtocolDiagnosticCode, message: string): never {
  throw new ReviewSessionProtocolError(code, message);
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function noSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        index += 1;
        continue;
      }
      return false;
    }
    if (code >= 0xdc00 && code <= 0xdfff) return false;
  }
  return true;
}
function text(value: unknown, label: string, max = 4_096): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > max ||
    value.includes("\0") ||
    !noSurrogate(value)
  )
    fail("message_invalid", `${label} must be bounded text`);
  return value;
}
function identity(value: unknown, label: string): string {
  const result = text(value, label, 256);
  if (!idPattern.test(result)) fail("identity_mismatch", `${label} has invalid identity characters`);
  return result;
}
function digest(value: unknown, label: string): string {
  const result = text(value, label, 64);
  if (!digestPattern.test(result)) fail("message_invalid", `${label} must be a lowercase SHA-256 digest`);
  return result;
}
function integer(value: unknown, label: string, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > max)
    fail("message_invalid", `${label} must be an unsigned bounded integer`);
  return value;
}
function json(value: unknown, label: string): JsonValue {
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "string") {
    if (value.includes("\0") || !noSurrogate(value)) fail("message_invalid", `${label} contains invalid text`);
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) fail("message_invalid", `${label} contains a non-finite number`);
    return value;
  }
  if (Array.isArray(value)) return value.map((child, index) => json(child, `${label}[${index}]`));
  if (!isRecord(value)) fail("message_invalid", `${label} must be JSON data`);
  const result: Record<string, JsonValue> = {};
  for (const [key, child] of Object.entries(value)) {
    if (credentialKeys.has(key)) fail("credential_payload", `${label} contains credential authority`);
    if (pathKeys.has(key)) fail("host_path_payload", `${label} contains host path authority`);
    result[key] = json(child, `${label}.${key}`);
  }
  return result;
}
function closed(value: Record<string, unknown>, expected: readonly string[], label: string): void {
  const keys = Object.keys(value);
  const set = new Set([
    "version",
    "type",
    "treeId",
    "sessionBindingId",
    "attemptId",
    "descriptorDigest",
    "connectionId",
    "connectionEpoch",
    "sequence",
    "role",
    ...expected,
  ]);
  if (keys.length !== set.size || keys.some((key) => !set.has(key))) fail("message_invalid", `${label} is not closed`);
}
function route(value: Record<string, unknown>, label: string, sdkRequired: boolean): ReviewSessionFrameHeader {
  if (value.version !== REVIEW_SESSION_PROTOCOL_VERSION)
    fail("schema_version_mismatch", `${label}.version is unsupported`);
  const type = text(value.type, `${label}.type`, 64);
  const treeId = identity(value.treeId, `${label}.treeId`);
  const sessionBindingId = identity(value.sessionBindingId, `${label}.sessionBindingId`);
  const attemptId = identity(value.attemptId, `${label}.attemptId`);
  const descriptorDigest = digest(value.descriptorDigest, `${label}.descriptorDigest`);
  const connectionId = identity(value.connectionId, `${label}.connectionId`);
  const connectionEpoch = integer(value.connectionEpoch, `${label}.connectionEpoch`);
  const sequence = integer(value.sequence, `${label}.sequence`, 0xffffffff);
  const role = text(value.role, `${label}.role`, 16) as ReviewSessionRole;
  if (!roles.has(role)) fail("identity_mismatch", `${label}.role is invalid`);
  const hasLane = Object.hasOwn(value, "lane");
  const hasPhase = Object.hasOwn(value, "phase");
  if (role === "LANE" && (!hasLane || hasPhase || !REVIEW_TREE_LANES_V2.includes(value.lane as ReviewTreeLaneV2)))
    fail("identity_mismatch", `${label} lane discriminator is invalid`);
  if (role === "WRAPUP" && (hasLane || !hasPhase || !phases.has(value.phase as WrapUpPhase)))
    fail("identity_mismatch", `${label} phase discriminator is invalid`);
  const hasSdk = Object.hasOwn(value, "sdkSessionId");
  if (sdkRequired !== hasSdk) fail("handshake_invalid", `${label}.sdkSessionId binding is invalid`);
  return Object.freeze({
    version: REVIEW_SESSION_PROTOCOL_VERSION,
    type,
    treeId,
    sessionBindingId,
    attemptId,
    descriptorDigest,
    connectionId,
    connectionEpoch,
    sequence,
    role,
    ...(hasLane ? { lane: value.lane as ReviewTreeLaneV2 } : {}),
    ...(hasPhase ? { phase: value.phase as WrapUpPhase } : {}),
    ...(hasSdk ? { sdkSessionId: identity(value.sdkSessionId, `${label}.sdkSessionId`) } : {}),
  });
}
function baseWithDiscriminator(
  base: ReviewSessionFrameHeader,
  value: Record<string, unknown>,
): Record<string, unknown> {
  return {
    ...base,
    ...(base.lane === undefined ? {} : { lane: base.lane }),
    ...(base.phase === undefined ? {} : { phase: base.phase }),
    ...(base.sdkSessionId === undefined ? {} : { sdkSessionId: base.sdkSessionId }),
    type: value.type as string,
  };
}
function nonce(value: unknown, label: string): string {
  const result = text(value, label, 64);
  if (!noncePattern.test(result)) fail("message_invalid", `${label} must be a 32-byte nonce`);
  return result;
}
function operation(value: unknown): ReviewSessionEvidenceOperation {
  const result = text(value, "evidence operation", 32) as ReviewSessionEvidenceOperation;
  if (!operationSet.has(result)) fail("evidence_invalid", "evidence operation is unsupported");
  return result;
}
function path(value: unknown, label: string): string {
  const result = text(value, label, 4_096);
  if (!pathPattern.test(result)) fail("host_path_payload", `${label} must be a relative exact-head path`);
  return result;
}

function validate(value: unknown): ReviewSessionFrame {
  if (!isRecord(value)) fail("frame_malformed", "frame must be an object");
  const kind = text(value.type, "frame.type", 64);
  if (kind === "challenge") {
    closed(
      value,
      [
        "version",
        "type",
        "treeId",
        "sessionBindingId",
        "connectionId",
        "connectionEpoch",
        "sequence",
        "role",
        "lane",
        "phase",
        "snapshotDigest",
        "authorityDigest",
        "nonce",
      ].filter((key) => Object.hasOwn(value, key)),
      kind,
    );
    const base = route(value, kind, false);
    if (base.sequence !== 0) fail("handshake_invalid", "challenge must be sequence zero");
    return Object.freeze({
      ...baseWithDiscriminator(base, value),
      type: "challenge",
      snapshotDigest: digest(value.snapshotDigest, `${kind}.snapshotDigest`),
      authorityDigest: digest(value.authorityDigest, `${kind}.authorityDigest`),
      nonce: nonce(value.nonce, `${kind}.nonce`),
    }) as ReviewSessionChallengeFrame;
  }
  if (kind === "challenge_response") {
    closed(
      value,
      [
        "version",
        "type",
        "treeId",
        "sessionBindingId",
        "connectionId",
        "connectionEpoch",
        "sequence",
        "role",
        "lane",
        "phase",
        "nonce",
      ].filter((key) => Object.hasOwn(value, key)),
      kind,
    );
    const base = route(value, kind, false);
    if (base.sequence !== 1) fail("handshake_invalid", "challenge response must be sequence one");
    return Object.freeze({
      ...baseWithDiscriminator(base, value),
      type: "challenge_response",
      nonce: nonce(value.nonce, `${kind}.nonce`),
    }) as ReviewSessionChallengeResponseFrame;
  }
  if (kind === "session_ready") {
    closed(
      value,
      [
        "version",
        "type",
        "treeId",
        "sessionBindingId",
        "connectionId",
        "connectionEpoch",
        "sequence",
        "role",
        "lane",
        "phase",
        "sdkSessionId",
      ].filter((key) => Object.hasOwn(value, key)),
      kind,
    );
    const base = route(value, kind, true);
    if (base.sequence !== 2) fail("handshake_invalid", "session_ready must be sequence two");
    return Object.freeze({
      ...baseWithDiscriminator(base, value),
      type: "session_ready",
      sdkSessionId: identity(value.sdkSessionId, `${kind}.sdkSessionId`),
    }) as ReviewSessionReadyFrame;
  }
  if (kind === "session_ready_ack") {
    closed(
      value,
      [
        "version",
        "type",
        "treeId",
        "sessionBindingId",
        "connectionId",
        "connectionEpoch",
        "sequence",
        "role",
        "lane",
        "phase",
        "sdkSessionId",
        "snapshotDigest",
        "authorityDigest",
        "limitsDigest",
      ].filter((key) => Object.hasOwn(value, key)),
      kind,
    );
    const base = route(value, kind, true);
    if (base.sequence !== 3) fail("handshake_invalid", "session ready acknowledgement must be sequence three");
    return Object.freeze({
      ...baseWithDiscriminator(base, value),
      type: "session_ready_ack",
      snapshotDigest: digest(value.snapshotDigest, `${kind}.snapshotDigest`),
      authorityDigest: digest(value.authorityDigest, `${kind}.authorityDigest`),
      limitsDigest: digest(value.limitsDigest, `${kind}.limitsDigest`),
    }) as ReviewSessionReadyAckFrame;
  }
  const base = route(value, kind, true);
  const common = baseWithDiscriminator(base, value);
  if (kind === "model_request") {
    closed(value, [...Object.keys(common), "requestId", "context", "maxTokens"], kind);
    const maxTokens = integer(value.maxTokens, `${kind}.maxTokens`, 8_192);
    if (maxTokens < 1) fail("message_invalid", "model request maxTokens must be positive");
    return Object.freeze({
      ...common,
      type: kind,
      requestId: identity(value.requestId, `${kind}.requestId`),
      context: json(value.context, `${kind}.context`),
      maxTokens,
    }) as ReviewSessionModelRequestFrame;
  }
  if (kind === "model_event") {
    closed(value, [...Object.keys(common), "requestId", "event", "eventSequence"], kind);
    return Object.freeze({
      ...common,
      type: kind,
      requestId: identity(value.requestId, `${kind}.requestId`),
      event: json(value.event, `${kind}.event`),
      eventSequence: integer(value.eventSequence, `${kind}.eventSequence`, 10_000),
    }) as ReviewSessionModelEventFrame;
  }
  if (kind === "model_end") {
    const expected = [
      ...Object.keys(common),
      "requestId",
      "reason",
      ...(Object.hasOwn(value, "usage") ? ["usage"] : []),
    ];
    closed(value, expected, kind);
    if (!("stop length tool_use error cancelled".split(" ") as string[]).includes(String(value.reason)))
      fail("message_invalid", "model end reason is invalid");
    return Object.freeze({
      ...common,
      type: kind,
      requestId: identity(value.requestId, `${kind}.requestId`),
      reason: value.reason as ReviewSessionModelEndFrame["reason"],
      ...(Object.hasOwn(value, "usage") ? { usage: json(value.usage, `${kind}.usage`) } : {}),
    }) as ReviewSessionModelEndFrame;
  }
  if (kind === "model_cancel") {
    closed(value, [...Object.keys(common), "requestId", "cause"], kind);
    if (!("timeout steering session_cancelled shutdown".split(" ") as string[]).includes(String(value.cause)))
      fail("message_invalid", "model cancellation cause is invalid");
    return Object.freeze({
      ...common,
      type: kind,
      requestId: identity(value.requestId, `${kind}.requestId`),
      cause: value.cause as ReviewSessionModelCancelFrame["cause"],
    }) as ReviewSessionModelCancelFrame;
  }
  if (kind === "evidence_read") {
    const op = operation(value.operation);
    const ranged = op === "read_diff" || op === "read_file";
    const hasPath = Object.hasOwn(value, "path");
    const hasRange = Object.hasOwn(value, "offset") || Object.hasOwn(value, "length");
    const expected = [
      ...Object.keys(common),
      "requestId",
      "operation",
      ...(hasPath ? ["path"] : []),
      ...(hasRange ? ["offset", "length"] : []),
    ];
    closed(value, expected, kind);
    if (op === "read_file" && !hasPath) fail("evidence_invalid", "read_file requires path");
    if (op !== "read_file" && hasPath) fail("evidence_invalid", "only read_file accepts path");
    if (ranged && !hasRange) fail("evidence_invalid", `${op} requires offset and length`);
    if (!ranged && hasRange) fail("evidence_invalid", `${op} does not accept a range`);
    const offset = hasRange ? integer(value.offset, `${kind}.offset`, Number.MAX_SAFE_INTEGER) : undefined;
    const length = hasRange ? integer(value.length, `${kind}.length`, REVIEW_SESSION_MAX_EVIDENCE_BYTES) : undefined;
    if (length === 0) fail("evidence_invalid", "evidence length must be positive");
    if (op === "read_diff" && length !== undefined && length > REVIEW_SESSION_MAX_DIFF_CHUNK_BYTES)
      fail("evidence_invalid", "diff chunk exceeds bound");
    return Object.freeze({
      ...common,
      type: kind,
      requestId: identity(value.requestId, `${kind}.requestId`),
      operation: op,
      ...(hasPath ? { path: path(value.path, `${kind}.path`) } : {}),
      ...(offset === undefined ? {} : { offset }),
      ...(length === undefined ? {} : { length }),
    }) as ReviewSessionEvidenceReadFrame;
  }
  if (kind === "evidence_result") {
    const op = operation(value.operation);
    const hasPath = Object.hasOwn(value, "path");
    closed(
      value,
      [
        ...Object.keys(common),
        "requestId",
        "operation",
        "resultDigest",
        "value",
        "offset",
        "bytesRead",
        "eof",
        ...(hasPath ? ["path"] : []),
      ],
      kind,
    );
    if (hasPath && op !== "read_file") fail("evidence_invalid", "only read_file evidence has a path");
    const offset = integer(value.offset, `${kind}.offset`);
    const bytesRead = integer(value.bytesRead, `${kind}.bytesRead`, REVIEW_SESSION_MAX_EVIDENCE_BYTES);
    if (bytesRead > REVIEW_SESSION_MAX_EVIDENCE_BYTES) fail("evidence_invalid", "evidence result exceeds bound");
    const resultValue = json(value.value, `${kind}.value`);
    const resultDigest = digest(value.resultDigest, `${kind}.resultDigest`);
    if (resultDigest !== sha256Hex(canonicalizeJson(resultValue)))
      fail("evidence_invalid", "evidence result digest mismatch");
    if (typeof value.eof !== "boolean") fail("evidence_invalid", "evidence eof must be boolean");
    return Object.freeze({
      ...common,
      type: kind,
      requestId: identity(value.requestId, `${kind}.requestId`),
      operation: op,
      resultDigest,
      value: resultValue,
      offset,
      bytesRead,
      eof: value.eof,
      ...(hasPath ? { path: path(value.path, `${kind}.path`) } : {}),
    }) as ReviewSessionEvidenceResultFrame;
  }
  if (kind === "document_submit") {
    closed(value, [...Object.keys(common), "requestId", "document", "documentDigest"], kind);
    const document = json(value.document, `${kind}.document`);
    const documentDigest = digest(value.documentDigest, `${kind}.documentDigest`);
    if (documentDigest !== sha256Hex(canonicalizeJson(document))) fail("document_invalid", "document digest mismatch");
    return Object.freeze({
      ...common,
      type: kind,
      requestId: identity(value.requestId, `${kind}.requestId`),
      document,
      documentDigest,
    }) as ReviewSessionDocumentSubmitFrame;
  }
  if (kind === "document_ack") {
    closed(value, [...Object.keys(common), "requestId", "documentDigest", "artifactDigest"], kind);
    return Object.freeze({
      ...common,
      type: kind,
      requestId: identity(value.requestId, `${kind}.requestId`),
      documentDigest: digest(value.documentDigest, `${kind}.documentDigest`),
      artifactDigest: digest(value.artifactDigest, `${kind}.artifactDigest`),
    }) as ReviewSessionDocumentAckFrame;
  }
  if (kind === "document_reject") {
    closed(value, [...Object.keys(common), "requestId", "documentDigest", "rejectCode"], kind);
    const codes = [
      "schema_invalid",
      "identity_mismatch",
      "descriptor_mismatch",
      "evidence_mismatch",
      "coverage_incomplete",
      "input_mismatch",
      "stale_authority",
      "duplicate",
      "exhausted",
    ];
    if (!codes.includes(String(value.rejectCode))) fail("document_invalid", "document rejection code is invalid");
    return Object.freeze({
      ...common,
      type: kind,
      requestId: identity(value.requestId, `${kind}.requestId`),
      documentDigest: digest(value.documentDigest, `${kind}.documentDigest`),
      rejectCode: value.rejectCode as ReviewSessionDocumentRejectFrame["rejectCode"],
    }) as ReviewSessionDocumentRejectFrame;
  }
  if (kind === "heartbeat" || kind === "heartbeat_ack") {
    closed(value, [...Object.keys(common), "leaseEpoch", "counter"], kind);
    return Object.freeze({
      ...common,
      type: kind,
      leaseEpoch: integer(value.leaseEpoch, `${kind}.leaseEpoch`),
      counter: integer(value.counter, `${kind}.counter`),
    }) as ReviewSessionHeartbeatFrame;
  }
  if (kind === "session_cancel") {
    closed(value, [...Object.keys(common), "cause"], kind);
    if (!("timeout host_cancelled shutdown".split(" ") as string[]).includes(String(value.cause)))
      fail("message_invalid", "session cancellation cause is invalid");
    return Object.freeze({
      ...common,
      type: kind,
      cause: value.cause as ReviewSessionCancelFrame["cause"],
    }) as ReviewSessionCancelFrame;
  }
  if (kind === "protocol_error") {
    const hasRequest = Object.hasOwn(value, "requestId");
    closed(value, [...Object.keys(common), "code", ...(hasRequest ? ["requestId"] : [])], kind);
    const codes: readonly ReviewSessionProtocolDiagnosticCode[] = [
      "frame_malformed",
      "frame_oversized",
      "utf8_invalid",
      "json_invalid",
      "message_invalid",
      "schema_version_mismatch",
      "identity_mismatch",
      "sequence_replay",
      "sequence_out_of_order",
      "evidence_invalid",
      "document_invalid",
      "request_replay",
      "stream_overflow",
      "credential_payload",
      "host_path_payload",
      "handshake_invalid",
      "protocol_closed",
    ];
    if (!codes.includes(value.code as ReviewSessionProtocolDiagnosticCode))
      fail("message_invalid", "protocol error code is invalid");
    return Object.freeze({
      ...common,
      type: kind,
      code: value.code as ReviewSessionProtocolDiagnosticCode,
      ...(hasRequest ? { requestId: identity(value.requestId, `${kind}.requestId`) } : {}),
    }) as ReviewSessionProtocolErrorFrame;
  }
  fail("message_invalid", `unknown frame type ${kind}`);
}

function rejectDuplicateKeys(source: string): void {
  // JSON.parse silently keeps the last duplicate key; durable wire records must not.
  const stack: Array<Set<string> | undefined> = [];
  let inString = false;
  let escaped = false;
  let expectingKey = false;
  let key = "";
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') {
        inString = false;
        if (expectingKey) {
          const parsed = JSON.parse(`"${key}"`) as string;
          const set = stack[stack.length - 1];
          if (set?.has(parsed)) fail("json_invalid", "duplicate JSON object key");
          set?.add(parsed);
          expectingKey = false;
        }
      } else if (expectingKey) key += character;
      continue;
    }
    if (character === '"') {
      inString = true;
      if (source[index - 1] === "{" || source[index - 1] === ",") {
        expectingKey = true;
        key = "";
      }
    } else if (character === "{") stack.push(new Set());
    else if (character === "}") stack.pop();
  }
}

export function parseReviewSessionFrame(
  bytes: Uint8Array,
  limits: Partial<ReviewSessionProtocolLimits> = {},
): ReviewSessionFrame {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < REVIEW_SESSION_FRAME_HEADER_BYTES)
    fail("frame_malformed", "frame must contain a length prefix");
  const max = limits.maxFrameBytes ?? REVIEW_SESSION_MAX_FRAME_BYTES;
  const size = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0);
  if (size > max - REVIEW_SESSION_FRAME_HEADER_BYTES || bytes.byteLength !== size + REVIEW_SESSION_FRAME_HEADER_BYTES)
    fail("frame_oversized", "frame length is outside the protocol bound");
  let source: string;
  try {
    source = decoder.decode(bytes.subarray(REVIEW_SESSION_FRAME_HEADER_BYTES));
  } catch {
    fail("utf8_invalid", "frame is not UTF-8");
  }
  try {
    rejectDuplicateKeys(source);
    return validate(JSON.parse(source) as unknown);
  } catch (error) {
    if (error instanceof ReviewSessionProtocolError) throw error;
    fail("json_invalid", "frame is not valid JSON");
  }
}

export function encodeReviewSessionFrame(
  frame: ReviewSessionFrame,
  limits: Partial<ReviewSessionProtocolLimits> = {},
): Uint8Array {
  const parsed = validate(frame);
  const body = encoder.encode(canonicalizeJson(parsed as unknown as JsonValue));
  const max = limits.maxFrameBytes ?? REVIEW_SESSION_MAX_FRAME_BYTES;
  if (body.byteLength > max - REVIEW_SESSION_FRAME_HEADER_BYTES)
    fail("frame_oversized", "frame exceeds protocol bound");
  const output = new Uint8Array(body.byteLength + REVIEW_SESSION_FRAME_HEADER_BYTES);
  new DataView(output.buffer).setUint32(0, body.byteLength);
  output.set(body, REVIEW_SESSION_FRAME_HEADER_BYTES);
  return output;
}

export interface ReviewSessionProtocolOptions {
  readonly treeId: string;
  readonly sessionBindingId: string;
  readonly attemptId: string;
  readonly descriptorDigest: string;
  readonly role: ReviewSessionRole;
  readonly lane?: ReviewTreeLaneV2;
  readonly phase?: WrapUpPhase;
  readonly connectionId: string;
  readonly connectionEpoch: number;
  readonly sdkSessionId?: string;
  readonly limits?: Partial<ReviewSessionProtocolLimits>;
}

/** Sequence and identity authority for one independent fd-3 session. */
export class ReviewSessionProtocol {
  readonly options: Readonly<ReviewSessionProtocolOptions>;
  readonly limits: ReviewSessionProtocolLimits;
  private inboundSequence = -1;
  private outboundSequence = 0;
  private bufferedBytes = 0;
  private closed = false;

  constructor(options: ReviewSessionProtocolOptions) {
    if (
      options.role === "LANE" &&
      (options.lane === undefined || options.phase !== undefined || !REVIEW_TREE_LANES_V2.includes(options.lane))
    )
      throw new ReviewSessionProtocolError("identity_mismatch", "LANE protocol options require one lane and no phase");
    if (
      options.role === "WRAPUP" &&
      (options.phase === undefined || options.lane !== undefined || !phases.has(options.phase))
    )
      throw new ReviewSessionProtocolError(
        "identity_mismatch",
        "WRAPUP protocol options require one phase and no lane",
      );
    this.options = Object.freeze({ ...options });
    const supplied = options.limits ?? {};
    const candidate = { ...REVIEW_SESSION_PROTOCOL_LIMITS, ...supplied };
    for (const key of Object.keys(REVIEW_SESSION_PROTOCOL_LIMITS) as (keyof ReviewSessionProtocolLimits)[]) {
      const value = candidate[key];
      const hard = REVIEW_SESSION_PROTOCOL_LIMITS[key];
      if (!Number.isSafeInteger(value) || value < 1 || value > hard)
        throw new ReviewSessionProtocolError("message_invalid", `protocol limit ${key} is outside its hard bound`);
    }
    if (
      candidate.maxFrameBytes < REVIEW_SESSION_FRAME_HEADER_BYTES ||
      candidate.maxEvidenceBytes > REVIEW_SESSION_MAX_EVIDENCE_BYTES
    )
      throw new ReviewSessionProtocolError("message_invalid", "protocol limits are inconsistent");
    this.limits = Object.freeze(candidate);
  }
  frameHeader(type: string, sdkSessionId = this.options.sdkSessionId): ReviewSessionFrameHeader {
    return {
      version: REVIEW_SESSION_PROTOCOL_VERSION,
      type,
      treeId: this.options.treeId,
      sessionBindingId: this.options.sessionBindingId,
      attemptId: this.options.attemptId,
      descriptorDigest: this.options.descriptorDigest,
      connectionId: this.options.connectionId,
      connectionEpoch: this.options.connectionEpoch,
      sequence: this.outboundSequence,
      role: this.options.role,
      ...(this.options.lane === undefined ? {} : { lane: this.options.lane }),
      ...(this.options.phase === undefined ? {} : { phase: this.options.phase }),
      ...(sdkSessionId === undefined ? {} : { sdkSessionId }),
    };
  }
  beginApplicationFrames(): void {
    if (this.outboundSequence > 4 || this.inboundSequence > 4)
      fail("sequence_out_of_order", "application frames already started");
    this.outboundSequence = 4;
    this.inboundSequence = 3;
  }
  encode(frame: ReviewSessionFrame): Uint8Array {
    if (this.closed) fail("protocol_closed", "protocol is closed");
    const encoded = encodeReviewSessionFrame(frame, this.limits);
    if (
      frame.sequence !== this.outboundSequence &&
      frame.type !== "challenge" &&
      frame.type !== "challenge_response" &&
      frame.type !== "session_ready" &&
      frame.type !== "session_ready_ack"
    )
      fail("sequence_out_of_order", "outbound sequence does not advance from the protocol authority");
    this.outboundSequence = frame.sequence + 1;
    return encoded;
  }
  accept(bytes: Uint8Array): ReviewSessionFrame {
    if (this.closed) fail("protocol_closed", "protocol is closed");
    const frame = parseReviewSessionFrame(bytes, this.limits);
    if (
      frame.treeId !== this.options.treeId ||
      frame.sessionBindingId !== this.options.sessionBindingId ||
      frame.connectionId !== this.options.connectionId ||
      frame.connectionEpoch !== this.options.connectionEpoch ||
      frame.role !== this.options.role ||
      frame.lane !== this.options.lane ||
      frame.phase !== this.options.phase
    )
      fail("identity_mismatch", "frame belongs to a foreign independent session");
    if (
      this.options.sdkSessionId !== undefined &&
      frame.sdkSessionId !== undefined &&
      frame.sdkSessionId !== this.options.sdkSessionId
    )
      fail("identity_mismatch", "frame has a foreign SDK session identity");
    if (
      frame.type !== "challenge" &&
      frame.type !== "challenge_response" &&
      frame.type !== "session_ready" &&
      frame.type !== "session_ready_ack"
    ) {
      if (frame.sequence <= this.inboundSequence) fail("sequence_replay", "frame sequence was replayed");
      this.inboundSequence = frame.sequence;
    }
    this.bufferedBytes += bytes.byteLength;
    if (this.bufferedBytes > this.limits.maxFrameBytes * 16)
      fail("stream_overflow", "session buffered bytes exceed bound");
    return frame;
  }
  release(bytes: number): void {
    this.bufferedBytes = Math.max(0, this.bufferedBytes - bytes);
  }
  close(): void {
    this.closed = true;
  }
  static challengeResponse(challenge: ReviewSessionChallengeFrame): ReviewSessionChallengeResponseFrame {
    return {
      version: 1,
      type: "challenge_response",
      treeId: challenge.treeId,
      sessionBindingId: challenge.sessionBindingId,
      attemptId: challenge.attemptId,
      descriptorDigest: challenge.descriptorDigest,
      connectionId: challenge.connectionId,
      connectionEpoch: challenge.connectionEpoch,
      sequence: 1,
      role: challenge.role,
      ...(challenge.lane === undefined ? {} : { lane: challenge.lane }),
      ...(challenge.phase === undefined ? {} : { phase: challenge.phase }),
      nonce: challenge.nonce,
    };
  }
}

export const REVIEW_SESSION_PROTOCOL_BINDING = Object.freeze({
  schemaVersion: REVIEW_SESSION_PROTOCOL_VERSION,
  implementationDigest: sha256Hex(readFileSync(fileURLToPath(import.meta.url), "utf8")),
  frameVersion: REVIEW_SESSION_PROTOCOL_VERSION,
  roles: ["LANE", "WRAPUP"],
  phases: ["SUMMARY", "NORMALIZE"],
  fd: REVIEW_SESSION_BROKER_FD,
});

// Import-only compatibility names. They deliberately point at the independent
// session wire implementation and do not recreate multiplexed child streams.
export const GJC_REVIEW_TREE_PROTOCOL_VERSION_V2 = REVIEW_SESSION_PROTOCOL_VERSION;
export const GJC_REVIEW_TREE_BROKER_FD_V2 = REVIEW_SESSION_BROKER_FD;
export const GJC_REVIEW_TREE_FRAME_HEADER_BYTES_V2 = REVIEW_SESSION_FRAME_HEADER_BYTES;
export const GJC_REVIEW_TREE_MAX_FRAME_BYTES_V2 = REVIEW_SESSION_MAX_FRAME_BYTES;
export interface TreeProtocolLimitsV2 extends ReviewSessionProtocolLimits {
  readonly maxTreeBufferedBytes: number;
  readonly maxStreamBufferedBytes: number;
  readonly maxConcurrentChildren: number;
  readonly maxConcurrentModelRequests: number;
  readonly maxModelRequestsPerTree: number;
  readonly maxModelEventsPerRequest: number;
  readonly maxModelEventsPerTree: number;
  readonly maxEvidenceRequestsPerAttempt: number;
  readonly maxCheckpointBytes: number;
  readonly maxIrcBytesPerEnvelope: number;
  readonly maxIrcEnvelopesPerAttempt: number;
  readonly treeLifetimeMs: number;
}
export const GJC_REVIEW_TREE_PROTOCOL_HARD_LIMITS_V2: TreeProtocolLimitsV2 = Object.freeze({
  ...REVIEW_SESSION_PROTOCOL_LIMITS,
  maxTreeBufferedBytes: 16_777_216,
  maxStreamBufferedBytes: 2_097_152,
  maxConcurrentChildren: 5,
  maxConcurrentModelRequests: 5,
  maxModelRequestsPerTree: 64,
  maxModelEventsPerRequest: 10_000,
  maxModelEventsPerTree: 50_000,
  maxEvidenceRequestsPerAttempt: 256,
  maxCheckpointBytes: REVIEW_SESSION_MAX_FRAME_BYTES,
  maxIrcBytesPerEnvelope: 4_096,
  maxIrcEnvelopesPerAttempt: 64,
  treeLifetimeMs: 1_800_000,
});
export const REVIEW_TREE_PROTOCOL_VERSION_V2 = REVIEW_SESSION_PROTOCOL_VERSION;
export const REVIEW_TREE_MAX_FRAME_BYTES_V2 = REVIEW_SESSION_MAX_FRAME_BYTES;
export const ATTEMPT_DESCRIPTOR_MAX_BYTES_V2 = REVIEW_SESSION_MAX_FRAME_BYTES;
export type ReviewTreeFrameV2 = ReviewSessionFrame;
export type ReviewTreeModelRequestFrameV2 = ReviewSessionModelRequestFrame;
export type ReviewTreeModelCancelFrameV2 = ReviewSessionModelCancelFrame;
export type ReviewTreeModelEventFrameV2 = ReviewSessionModelEventFrame;
export const parseReviewTreeFrameV2 = parseReviewSessionFrame;
export const encodeReviewTreeFrameV2 = encodeReviewSessionFrame;
export const GjcReviewTreeProtocolV2 = ReviewSessionProtocol;
export const ReviewTreeProtocolSequencerV2 = ReviewSessionProtocol;
export const GJC_REVIEW_TREE_PROTOCOL_BINDING_V2 = REVIEW_SESSION_PROTOCOL_BINDING;
