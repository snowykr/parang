import { describe, expect, test } from "bun:test";
import {
  GJC_REVIEW_BROKER_MAX_SESSION_INIT_FRAME_BYTES,
  GJC_REVIEW_BROKER_MAX_FRAME_BYTES,
  GjcReviewBrokerHost,
  GjcReviewBrokerProtocolError,
  computeGjcReviewPromptDigest,
  createGjcReviewBrokerSessionInit,
  decodeGjcReviewBrokerFrame,
  encodeGjcReviewBrokerFrame,
  parseGjcLaneFailureDiagnostics,
  sanitizeBrokerText,
} from "../src/providers/gjc-review-broker-protocol.js";

const challenge = Uint8Array.from({ length: 32 }, (_, index) => index);
const role = "A3" as const;
const system = "You are the host-provided review system prompt.";
const user = "Review only the sealed bundle and preserve the assigned role.";

function host() {
  return new GjcReviewBrokerHost({ challenge, role, system, user });
}

function completeHandshake() {
  const broker = host();
  const challengeMessage = decodeGjcReviewBrokerFrame(broker.challengeFrame);
  if (challengeMessage.type !== "challenge") throw new Error("test challenge was not emitted");
  broker.acceptChallengeResponse(
    encodeGjcReviewBrokerFrame({ type: "challenge_response", seq: 1, response: challengeMessage.challenge }),
  );
  const init = createGjcReviewBrokerSessionInit({ role, system, user });
  return { broker, init, result: broker.acceptSessionInit(encodeGjcReviewBrokerFrame(init)) };
}

describe("GJC review broker FD-3 protocol composition spike", () => {
  test("producer sanitizer replaces lone surrogates while wire validation remains fail-closed", () => {
    const unsafe = `before${String.fromCharCode(0xd800)}after`;
    expect(sanitizeBrokerText(unsafe)).toBe("before�after");
    expect(sanitizeBrokerText("astral 😀 text")).toBe("astral 😀 text");
    expect(() => encodeGjcReviewBrokerFrame({ type: "broker_data", seq: 4, role, promptDigest: computeGjcReviewPromptDigest(role, system, user), payload: { text: unsafe } })).toThrowError(
      expect.objectContaining({ diagnosticCode: "message_invalid" }),
    );
    const safe = sanitizeBrokerText(unsafe);
    expect(() => encodeGjcReviewBrokerFrame({ type: "broker_data", seq: 4, role, promptDigest: computeGjcReviewPromptDigest(role, system, user), payload: { text: safe } })).not.toThrow();
  });

  test("performs the one-time challenge, exact session_init, and session_ready handshake", () => {
    const { result } = completeHandshake();

    expect(decodeGjcReviewBrokerFrame(result.readyFrame)).toEqual({
      type: "session_ready",
      seq: 3,
      role,
      promptDigest: computeGjcReviewPromptDigest(role, system, user),
    });
    expect(result.ready).toEqual({
      type: "session_ready",
      seq: 3,
      role,
      promptDigest: computeGjcReviewPromptDigest(role, system, user),
    });
    expect(result.sessionInit).toEqual(createGjcReviewBrokerSessionInit({ role, system, user }));

    const payload = { accepted: true, note: "composition only" } as const;
    const accepted = result.lease.receiveFrame(result.lease.send(payload));
    expect(accepted).toMatchObject({ type: "broker_data", seq: 4, role, payload });
  });

  test("rejects prompt-role swaps even when the stale immutable digest is retained", () => {
    const broker = host();
    const challengeMessage = decodeGjcReviewBrokerFrame(broker.challengeFrame);
    if (challengeMessage.type !== "challenge") throw new Error("test challenge was not emitted");
    broker.acceptChallengeResponse(
      encodeGjcReviewBrokerFrame({ type: "challenge_response", seq: 1, response: challengeMessage.challenge }),
    );
    const init = createGjcReviewBrokerSessionInit({ role, system, user });
    const swapped = { ...init, system: user, user: system };

    expect(() => broker.acceptSessionInit(encodeGjcReviewBrokerFrame(swapped))).toThrowError(
      expect.objectContaining({ diagnosticCode: "prompt_digest_mismatch" }),
    );
  });

  test("rejects a session_init carrying another registered review role", () => {
    const broker = host();
    const challengeMessage = decodeGjcReviewBrokerFrame(broker.challengeFrame);
    if (challengeMessage.type !== "challenge") throw new Error("test challenge was not emitted");
    broker.acceptChallengeResponse(
      encodeGjcReviewBrokerFrame({ type: "challenge_response", seq: 1, response: challengeMessage.challenge }),
    );
    const otherRole = createGjcReviewBrokerSessionInit({ role: "A2", system, user });

    expect(() => broker.acceptSessionInit(encodeGjcReviewBrokerFrame(otherRole))).toThrowError(
      expect.objectContaining({ diagnosticCode: "role_mismatch" }),
    );
  });

  test("rejects challenge replay and never accepts a second response", () => {
    const broker = host();
    const challengeMessage = decodeGjcReviewBrokerFrame(broker.challengeFrame);
    if (challengeMessage.type !== "challenge") throw new Error("test challenge was not emitted");
    const response = encodeGjcReviewBrokerFrame({ type: "challenge_response", seq: 1, response: challengeMessage.challenge });
    broker.acceptChallengeResponse(response);

    expect(() => broker.acceptChallengeResponse(response)).toThrowError(
      expect.objectContaining({ diagnosticCode: "challenge_replayed" }),
    );
    expect(broker.handshakeState).toBe("failed");
  });

  test("accepts only bounded closed lane failure diagnostics", () => {
    const diagnostics = parseGjcLaneFailureDiagnostics({ category: "assistant_error", stopReason: "error", lastEventType: "error", rootError: "HTTP 503 overloaded", rootCause: "transportFailure=upstream_overloaded", retryable: true, evidence: "terminal stream error" });
    expect(diagnostics).toEqual({ category: "assistant_error", stopReason: "error", lastEventType: "error", rootError: "HTTP 503 overloaded", rootCause: "transportFailure=upstream_overloaded", retryable: true, evidence: "terminal stream error" });
    expect(() => parseGjcLaneFailureDiagnostics({ category: "assistant_error", evidence: "x", extra: true })).toThrowError(
      expect.objectContaining({ diagnosticCode: "message_invalid" }),
    );
    expect(() => parseGjcLaneFailureDiagnostics({ category: "assistant_error", evidence: "x".repeat(769) })).toThrowError(
      expect.objectContaining({ diagnosticCode: "message_invalid" }),
    );
  });

  test("binds the opening frame to the host allocation, generation, and immutable snapshot", () => {
    const authorityBinding = { allocationId: "allocation-1", generation: "7", snapshotDigest: "a".repeat(64) };
    const broker = new GjcReviewBrokerHost({ challenge, role, system, user, authorityBinding });
    const challengeMessage = decodeGjcReviewBrokerFrame(broker.challengeFrame);
    if (challengeMessage.type !== "challenge") throw new Error("test challenge was not emitted");
    broker.acceptChallengeResponse(encodeGjcReviewBrokerFrame({ type: "challenge_response", seq: 1, response: challengeMessage.challenge }));
    const init = createGjcReviewBrokerSessionInit({ role, system, user, authorityBinding: { ...authorityBinding, generation: "foreign" } });
    expect(() => broker.acceptSessionInit(encodeGjcReviewBrokerFrame(init))).toThrowError(
      expect.objectContaining({ diagnosticCode: "authority_binding_mismatch" }),
    );
  });

  test("fails closed for malformed UTF-8, closed-object violations, and oversize session_init frames", () => {
    expect(() => decodeGjcReviewBrokerFrame(Uint8Array.from([0, 0, 0, 1, 0xff]))).toThrowError(
      expect.objectContaining({ diagnosticCode: "utf8_invalid" }),
    );
    const oversizedDeclared = new Uint8Array(4);
    new DataView(oversizedDeclared.buffer).setUint32(0, GJC_REVIEW_BROKER_MAX_FRAME_BYTES, false);
    expect(() => decodeGjcReviewBrokerFrame(oversizedDeclared)).toThrowError(
      expect.objectContaining({ diagnosticCode: "frame_oversized" }),
    );
    const openObject = new TextEncoder().encode(`{"type":"challenge","seq":0,"challenge":"${"00".repeat(32)}","extra":true}`);
    const openFrame = new Uint8Array(4 + openObject.byteLength);
    new DataView(openFrame.buffer).setUint32(0, openObject.byteLength, false);
    openFrame.set(openObject, 4);
    expect(() => decodeGjcReviewBrokerFrame(openFrame)).toThrowError(
      expect.objectContaining({ diagnosticCode: "message_invalid" }),
    );
    const duplicateObject = new TextEncoder().encode(`{"type":"challenge","seq":0,"challenge":"${"00".repeat(32)}","challenge":"${"11".repeat(32)}"}`);
    const duplicateFrame = new Uint8Array(4 + duplicateObject.byteLength);
    new DataView(duplicateFrame.buffer).setUint32(0, duplicateObject.byteLength, false);
    duplicateFrame.set(duplicateObject, 4);
    expect(() => decodeGjcReviewBrokerFrame(duplicateFrame)).toThrowError(
      expect.objectContaining({ diagnosticCode: "json_invalid" }),
    );

    const oversized = createGjcReviewBrokerSessionInit({ role, system, user: "u".repeat(GJC_REVIEW_BROKER_MAX_SESSION_INIT_FRAME_BYTES) });
    expect(() => encodeGjcReviewBrokerFrame(oversized)).toThrowError(
      expect.objectContaining({ diagnosticCode: "session_init_oversized" }),
    );
  });

  test("checks lease state before parsing every late frame", () => {
    const { result } = completeHandshake();
    result.lease.close();

    expect(() => result.lease.receiveFrame(Uint8Array.from([0xff]))).toThrowError(
      expect.objectContaining({ diagnosticCode: "lease_closed" }),
    );
    expect(() => result.lease.send({ late: true })).toThrowError(
      expect.objectContaining({ diagnosticCode: "lease_closed" }),
    );
    expect(result.lease.isClosed).toBe(true);
  });

  test("exposes typed protocol errors rather than generic parser failures", () => {
    let error: unknown;
    try {
      decodeGjcReviewBrokerFrame(new Uint8Array(0));
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(GjcReviewBrokerProtocolError);
    expect(error).toMatchObject({ diagnosticCode: "frame_malformed" });
  });
});

