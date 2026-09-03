import { describe, expect, test } from "bun:test";

import {
  encodeReviewSessionFrame,
  parseReviewSessionFrame,
  REVIEW_SESSION_FRAME_HEADER_BYTES,
  REVIEW_SESSION_MAX_DIFF_CHUNK_BYTES,
  REVIEW_SESSION_MAX_FRAME_BYTES,
  REVIEW_SESSION_PROTOCOL_BINDING,
  REVIEW_SESSION_PROTOCOL_LIMITS,
  type ReviewSessionChallengeFrame,
  type ReviewSessionModelEventFrame,
  ReviewSessionProtocol,
  ReviewSessionProtocolError,
  type ReviewSessionProtocolOptions,
} from "../src/providers/gjc-review-tree-protocol.js";

const DIGEST = "a".repeat(64);
const SNAPSHOT = "b".repeat(64);
const AUTHORITY = "c".repeat(64);

function options(overrides: Partial<ReviewSessionProtocolOptions> = {}): ReviewSessionProtocolOptions {
  return {
    treeId: "tree-1",
    sessionBindingId: "binding-1",
    attemptId: "attempt-1",
    descriptorDigest: DIGEST,
    role: "LANE",
    lane: "A1",
    connectionId: "connection-1",
    connectionEpoch: 1,
    sdkSessionId: "sdk-1",
    ...overrides,
  };
}

function event(protocol: ReviewSessionProtocol, sequence = 0): ReviewSessionModelEventFrame {
  return {
    ...protocol.frameHeader("model_event"),
    type: "model_event",
    sequence,
    requestId: `request-${sequence}`,
    event: { type: "text_delta", text: "evidence" },
    eventSequence: sequence,
  } as ReviewSessionModelEventFrame;
}

function challenge(protocol: ReviewSessionProtocol): ReviewSessionChallengeFrame {
  return {
    ...protocol.frameHeader("challenge", undefined),
    type: "challenge",
    sequence: 0,
    snapshotDigest: SNAPSHOT,
    authorityDigest: AUTHORITY,
    nonce: DIGEST,
  };
}

describe("ReviewSessionProtocol", () => {
  test("publishes one canonical independent-session binding with the current frame limits", () => {
    expect(REVIEW_SESSION_PROTOCOL_BINDING).toMatchObject({
      schemaVersion: 1,
      frameVersion: 1,
      roles: ["LANE", "WRAPUP"],
      phases: ["SUMMARY", "NORMALIZE"],
      fd: 3,
    });
    expect(REVIEW_SESSION_PROTOCOL_BINDING.implementationDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(REVIEW_SESSION_PROTOCOL_LIMITS.maxFrameBytes).toBe(REVIEW_SESSION_MAX_FRAME_BYTES);
    expect(REVIEW_SESSION_FRAME_HEADER_BYTES).toBe(4);
  });

  test("round-trips a lane application frame with immutable identity and sequence", () => {
    const protocol = new ReviewSessionProtocol(options());
    const encoded = protocol.encode(event(protocol));
    expect(new DataView(encoded.buffer, encoded.byteOffset, encoded.byteLength).getUint32(0)).toBe(
      encoded.byteLength - REVIEW_SESSION_FRAME_HEADER_BYTES,
    );
    expect(parseReviewSessionFrame(encoded)).toEqual(event(protocol));
    expect(protocol.accept(encoded)).toMatchObject({
      type: "model_event",
      treeId: "tree-1",
      sessionBindingId: "binding-1",
      attemptId: "attempt-1",
      descriptorDigest: DIGEST,
      lane: "A1",
      sdkSessionId: "sdk-1",
      sequence: 0,
    });
  });

  test("binds challenge and exact nonce response before SDK identity is known", () => {
    const { sdkSessionId: _sdkSessionId, ...withoutSdkIdentity } = options();
    const protocol = new ReviewSessionProtocol(withoutSdkIdentity);
    const challengeBytes = protocol.encode(challenge(protocol));
    const parsed = parseReviewSessionFrame(challengeBytes);
    expect(parsed).toMatchObject({ type: "challenge", snapshotDigest: SNAPSHOT, authorityDigest: AUTHORITY });
    if (parsed.type !== "challenge") throw new Error("challenge did not parse");
    const response = ReviewSessionProtocol.challengeResponse(parsed);
    expect(response).toMatchObject({
      type: "challenge_response",
      sequence: 1,
      nonce: DIGEST,
      treeId: "tree-1",
      sessionBindingId: "binding-1",
      lane: "A1",
    });
    expect(parseReviewSessionFrame(encodeReviewSessionFrame(response))).toEqual(response);
  });

  test("rejects foreign identity, replay, and closed protocol traffic", () => {
    const protocol = new ReviewSessionProtocol(options());
    expect(() => protocol.encode(event(protocol, 1))).toThrow(/outbound sequence/);
    const first = protocol.encode(event(protocol));
    protocol.accept(first);
    expect(() => protocol.accept(first)).toThrow(ReviewSessionProtocolError);
    expect(() => protocol.accept(encodeReviewSessionFrame({ ...event(protocol, 1), treeId: "foreign" }))).toThrow(
      /foreign independent session/,
    );
    expect(() => encodeReviewSessionFrame({ ...event(protocol), unexpected: true } as never)).toThrow(/not closed/);
    protocol.close();
    expect(() => protocol.accept(first)).toThrow(/closed/);
    expect(() => protocol.encode(event(protocol, 1))).toThrow(/closed/);
  });

  test("requires role discriminators and prevents lane/phase conflation", () => {
    expect(() => new ReviewSessionProtocol({ ...options(), role: "LANE", lane: undefined } as never)).toThrow(/LANE/);
    expect(() => new ReviewSessionProtocol({ ...options(), role: "LANE", phase: "SUMMARY" })).toThrow(/LANE/);
    expect(
      () => new ReviewSessionProtocol({ ...options(), role: "WRAPUP", lane: undefined, phase: undefined } as never),
    ).toThrow(/WRAPUP/);
    expect(() =>
      parseReviewSessionFrame(
        encodeReviewSessionFrame({
          ...event(new ReviewSessionProtocol(options())),
          role: "WRAPUP",
          phase: "SUMMARY",
          lane: undefined,
        } as never),
      ),
    ).toThrow(/phase discriminator/);
    const wrap = new ReviewSessionProtocol({
      ...options(),
      role: "WRAPUP",
      lane: undefined,
      phase: "SUMMARY",
    } as never);
    expect(wrap.frameHeader("model_event")).toMatchObject({ role: "WRAPUP", phase: "SUMMARY" });
  });

  test("rejects SDK identity mismatches and credential or host-path payloads", () => {
    const protocol = new ReviewSessionProtocol(options());
    expect(() =>
      protocol.accept(encodeReviewSessionFrame({ ...event(protocol), sdkSessionId: "sdk-foreign" })),
    ).toThrow(/foreign SDK session/);
    expect(() => encodeReviewSessionFrame({ ...event(protocol), context: { token: "secret" } } as never)).toThrow(
      /closed/,
    );
    expect(() =>
      encodeReviewSessionFrame({ ...event(protocol), context: { worktreePath: "/host/worktree" } } as never),
    ).toThrow(/closed/);
  });

  test("enforces bounded evidence requests and exact diff chunk limits", () => {
    const protocol = new ReviewSessionProtocol(options());
    const readDiff = {
      ...protocol.frameHeader("evidence_read"),
      type: "evidence_read",
      sequence: 0,
      requestId: "read-1",
      operation: "read_diff",
      offset: 0,
      length: REVIEW_SESSION_MAX_DIFF_CHUNK_BYTES,
    } as const;
    expect(protocol.encode(readDiff as never).byteLength).toBeGreaterThan(REVIEW_SESSION_FRAME_HEADER_BYTES);
    expect(() =>
      encodeReviewSessionFrame({ ...readDiff, length: REVIEW_SESSION_MAX_DIFF_CHUNK_BYTES + 1 } as never),
    ).toThrow(/diff chunk exceeds bound/);
    expect(() => encodeReviewSessionFrame({ ...readDiff, path: "src/index.ts" } as never)).toThrow(/only read_file/);
    expect(() => encodeReviewSessionFrame({ ...readDiff, length: 0 } as never)).toThrow(/positive/);
  });

  test("rejects malformed UTF-8, duplicate JSON keys, and oversized frames", () => {
    const protocol = new ReviewSessionProtocol(options());
    const valid = protocol.encode(event(protocol));
    const duplicate = new TextEncoder().encode(
      `{"connectionEpoch":1,"connectionId":"connection-1","descriptorDigest":"${DIGEST}","event":{"type":"text_delta","text":"evidence"},"event":{"type":"text_delta","text":"evidence"},"eventSequence":0,"requestId":"request-0","role":"LANE","sdkSessionId":"sdk-1","sequence":0,"sessionBindingId":"binding-1","lane":"A1","attemptId":"attempt-1","treeId":"tree-1","type":"model_event","version":1}`,
    );
    const framed = new Uint8Array(REVIEW_SESSION_FRAME_HEADER_BYTES + duplicate.byteLength);
    new DataView(framed.buffer).setUint32(0, duplicate.byteLength);
    framed.set(duplicate, REVIEW_SESSION_FRAME_HEADER_BYTES);
    expect(() => parseReviewSessionFrame(framed)).toThrow(/duplicate/);
    const invalidUtf8 = new Uint8Array(REVIEW_SESSION_FRAME_HEADER_BYTES + 1);
    new DataView(invalidUtf8.buffer).setUint32(0, 1);
    invalidUtf8[REVIEW_SESSION_FRAME_HEADER_BYTES] = 0xff;
    expect(() => parseReviewSessionFrame(invalidUtf8)).toThrow(/UTF-8/);
    expect(valid.byteLength).toBeGreaterThan(REVIEW_SESSION_FRAME_HEADER_BYTES);
    const tiny = new ReviewSessionProtocol({ ...options(), limits: { maxFrameBytes: 64 } });
    expect(() => tiny.encode(event(tiny))).toThrow(/exceeds protocol bound/);
  });

  test("closes a session when accepted frames exceed the bounded buffer", () => {
    const protocol = new ReviewSessionProtocol({ ...options(), limits: { maxFrameBytes: 1_024 } });
    for (let sequence = 0; sequence < 64; sequence += 1) {
      const bytes = encodeReviewSessionFrame(event(protocol, sequence), protocol.limits);
      try {
        protocol.accept(bytes);
      } catch (error) {
        expect(error).toBeInstanceOf(ReviewSessionProtocolError);
        expect(String(error)).toMatch(/buffered/);
        return;
      }
    }
    throw new Error("session did not close at the bounded buffer limit");
  });
});
