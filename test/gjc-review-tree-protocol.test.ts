import { describe, expect, test } from "bun:test";
import { canonicalizeJson } from "../src/contracts/canonical.js";
import {
  ATTEMPT_DESCRIPTOR_MAX_BYTES_V2,
  encodeAttemptDescriptorV2,
  encodeReviewTreeFrameV2,
  GJC_REVIEW_TREE_PROTOCOL_BINDING_V2,
  GjcReviewTreeProtocolError,
  GjcReviewTreeProtocolV2,
  parseReviewTreeFrameV2,
  type ReviewTreeModelRequestFrameV2,
  ReviewTreeProtocolSequencerV2,
} from "../src/providers/gjc-review-tree-protocol.js";
import { type AttemptDescriptorV2, withAttemptDescriptorV2Digest } from "../src/storage/repository-types.js";

const treeId = "tree-1";
const connectionId = "connection-1";
const authorityDigest = "a".repeat(64);
const snapshotDigest = "b".repeat(64);
const masterSessionId = "master-session";

function descriptor(lane: AttemptDescriptorV2["lane"] = "A1"): AttemptDescriptorV2 {
  return withAttemptDescriptorV2Digest({
    schemaVersion: 2,
    treeAuthorityId: treeId,
    lane,
    attemptId: `${lane}-attempt`,
    attempt: 1,
    maxAttempts: 2,
    launchNonce: `${lane}-launch`,
    checkpointKey: `${lane}-checkpoint`,
    leaseEpoch: 1,
    snapshotDigest,
    expiresAt: "2026-08-27T00:00:00.000Z",
  });
}
function childModel(sequence = 0, lane: "A1" | "A2" | "A3" | "A4" | "A5" = "A1"): ReviewTreeModelRequestFrameV2 {
  return {
    version: 2,
    type: "model_request",
    treeAuthorityId: treeId,
    connectionId,
    connectionEpoch: 1,
    streamId: lane,
    sequence,
    sdkMasterSessionId: masterSessionId,
    requestId: `${lane}-request`,
    role: lane,
    lane,
    attemptId: `${lane}-attempt`,
    childSessionId: `${lane}-session`,
    taskId: `${lane}-task`,
    descriptorDigest: descriptor(lane).descriptorDigest,
    context: { exactHead: snapshotDigest },
    maxTokens: 128,
  };
}

describe("review tree protocol v2", () => {
  test("binds the executable frame parser and route sequencer implementation", () => {
    expect(GJC_REVIEW_TREE_PROTOCOL_BINDING_V2.implementationDigest).toMatch(/^[0-9a-f]{64}$/);
  });

  test("keeps storage descriptor bytes canonical and enforces the 4 KiB cap", () => {
    const value = descriptor();
    const bytes = encodeAttemptDescriptorV2(value);
    expect(bytes.byteLength).toBeLessThanOrEqual(ATTEMPT_DESCRIPTOR_MAX_BYTES_V2);
    expect(new TextDecoder().decode(bytes)).toBe(
      canonicalizeJson({
        schemaVersion: 2,
        treeAuthorityId: treeId,
        lane: "A1",
        attemptId: "A1-attempt",
        attempt: 1,
        maxAttempts: 2,
        launchNonce: "A1-launch",
        checkpointKey: "A1-checkpoint",
        leaseEpoch: 1,
        snapshotDigest,
        expiresAt: "2026-08-27T00:00:00.000Z",
      }),
    );
  });

  test("round-trips a mixed A1-A5 multiplex with independent stream sequence", () => {
    const sequencer = new ReviewTreeProtocolSequencerV2({
      treeAuthorityId: treeId,
      connectionId,
      connectionEpoch: 1,
      sdkMasterSessionId: masterSessionId,
    });
    for (const [index, lane] of (["A1", "A2", "A3", "A4", "A5"] as const).entries()) {
      const frame = childModel(0, lane);
      sequencer.registerStreamRoute({
        lane,
        attemptId: `${lane}-attempt`,
        childSessionId: `${lane}-session`,
        taskId: `${lane}-task`,
        descriptorDigest: descriptor(lane).descriptorDigest,
      });
      const encoded = encodeReviewTreeFrameV2(frame);
      expect(parseReviewTreeFrameV2(encoded).streamId).toBe(lane);
      expect(sequencer.send(frame).byteLength).toBeGreaterThan(4);
      expect(sequencer.accept(encoded).sequence).toBe(0);
      expect(index).toBeGreaterThanOrEqual(0);
    }
  });

  test("keeps child model responses on the descriptor-bound lane stream", () => {
    const sequencer = new ReviewTreeProtocolSequencerV2({
      treeAuthorityId: treeId,
      connectionId,
      connectionEpoch: 1,
      sdkMasterSessionId: masterSessionId,
    });
    sequencer.registerStreamRoute({
      lane: "A1",
      attemptId: "A1-attempt",
      childSessionId: "A1-session",
      taskId: "A1-task",
      descriptorDigest: descriptor("A1").descriptorDigest,
    });
    const event = {
      version: 2,
      type: "model_event",
      treeAuthorityId: treeId,
      connectionId,
      connectionEpoch: 1,
      streamId: "A1",
      sequence: 0,
      sdkMasterSessionId: masterSessionId,
      requestId: "A1-request",
      event: { type: "start" },
      eventSequence: 0,
    } as const;
    const end = {
      version: 2,
      type: "model_end",
      treeAuthorityId: treeId,
      connectionId,
      connectionEpoch: 1,
      streamId: "A1",
      sequence: 1,
      sdkMasterSessionId: masterSessionId,
      requestId: "A1-request",
      reason: "stop",
    } as const;
    expect(sequencer.accept(encodeReviewTreeFrameV2(event))).toMatchObject({ type: "model_event", streamId: "A1" });
    expect(sequencer.accept(encodeReviewTreeFrameV2(end))).toMatchObject({ type: "model_end", streamId: "A1" });
  });

  test("rejects child-stream response traffic before route registration", () => {
    const sequencer = new ReviewTreeProtocolSequencerV2({
      treeAuthorityId: treeId,
      connectionId,
      connectionEpoch: 1,
      sdkMasterSessionId: masterSessionId,
    });
    const event = {
      version: 2,
      type: "model_event",
      treeAuthorityId: treeId,
      connectionId,
      connectionEpoch: 1,
      streamId: "A1",
      sequence: 0,
      sdkMasterSessionId: masterSessionId,
      requestId: "A1-request",
      event: { type: "start" },
      eventSequence: 0,
    } as const;
    expect(() => sequencer.accept(encodeReviewTreeFrameV2(event))).toThrow(/no registered route/);
  });

  test("replaces one lane route only for a new attempt descriptor", () => {
    const sequencer = new ReviewTreeProtocolSequencerV2({
      treeAuthorityId: treeId,
      connectionId,
      connectionEpoch: 1,
      sdkMasterSessionId: masterSessionId,
    });
    const first = descriptor("A1");
    sequencer.registerStreamRoute({
      lane: "A1",
      attemptId: first.attemptId,
      childSessionId: "sdk:0-A1",
      taskId: "0-A1",
      descriptorDigest: first.descriptorDigest,
    });
    expect(() =>
      sequencer.replaceStreamRoute({
        lane: "A1",
        attemptId: first.attemptId,
        childSessionId: "sdk:5-A1",
        taskId: "5-A1",
        descriptorDigest: first.descriptorDigest,
      }),
    ).toThrow(/new attempt descriptor/);
    const replacement = withAttemptDescriptorV2Digest({
      schemaVersion: 2,
      treeAuthorityId: treeId,
      lane: "A1",
      attemptId: "A1-attempt-2",
      attempt: 2,
      maxAttempts: 2,
      launchNonce: "A1-launch-2",
      checkpointKey: "A1-checkpoint-2",
      leaseEpoch: 1,
      snapshotDigest,
      expiresAt: "2026-08-27T00:05:00.000Z",
    });
    expect(() =>
      sequencer.replaceStreamRoute({
        lane: "A1",
        attemptId: replacement.attemptId,
        childSessionId: "sdk:5-A1",
        taskId: "5-A1",
        descriptorDigest: replacement.descriptorDigest,
      }),
    ).not.toThrow();
  });

  test("accepts opaque canonical SDK session identities but rejects identity conflation", () => {
    const sequencer = new ReviewTreeProtocolSequencerV2({
      treeAuthorityId: treeId,
      connectionId,
      connectionEpoch: 1,
      sdkMasterSessionId: masterSessionId,
    });
    const opaqueSessionId = '["subagent-canonical","production-master","3-A4"]';
    expect(() =>
      sequencer.registerStreamRoute({
        lane: "A4",
        attemptId: "A4-attempt",
        childSessionId: opaqueSessionId,
        taskId: "3-A4",
        descriptorDigest: descriptor("A4").descriptorDigest,
      }),
    ).not.toThrow();
    expect(() =>
      new ReviewTreeProtocolSequencerV2({
        treeAuthorityId: treeId,
        connectionId,
        connectionEpoch: 1,
      }).registerStreamRoute({
        lane: "A1",
        attemptId: "A1-attempt",
        childSessionId: "same-id",
        taskId: "same-id",
        descriptorDigest: descriptor("A1").descriptorDigest,
      }),
    ).toThrow(/must differ/);
  });

  test("rejects child-scoped evidence frames from a foreign registered identity", () => {
    const sequencer = new ReviewTreeProtocolSequencerV2({
      treeAuthorityId: treeId,
      connectionId,
      connectionEpoch: 1,
      sdkMasterSessionId: masterSessionId,
    });
    sequencer.registerStreamRoute({
      lane: "A1",
      attemptId: "A1-attempt",
      childSessionId: "sdk:A1",
      taskId: "1-A1",
      descriptorDigest: descriptor("A1").descriptorDigest,
    });
    const foreignEvidence = {
      version: 2,
      type: "evidence_read",
      treeAuthorityId: treeId,
      connectionId,
      connectionEpoch: 1,
      streamId: "A1",
      sequence: 0,
      sdkMasterSessionId: masterSessionId,
      lane: "A1",
      attemptId: "A1-attempt",
      childSessionId: "sdk:foreign",
      taskId: "1-A1",
      descriptorDigest: descriptor("A1").descriptorDigest,
      requestId: "read-1",
      operation: "manifest",
    } as const;
    expect(() => sequencer.accept(encodeReviewTreeFrameV2(foreignEvidence))).toThrow(/registered attempt/);
  });

  test("accepts artifact aggregate digests only as an all-or-none acknowledgement triple", () => {
    const acknowledgement = {
      version: 2,
      type: "artifact_ack",
      treeAuthorityId: treeId,
      connectionId,
      connectionEpoch: 1,
      streamId: "master",
      sequence: 0,
      sdkMasterSessionId: masterSessionId,
      lane: "A1",
      attemptId: "A1-attempt",
      checkpointKey: "A1-checkpoint",
      artifactDigest: "c".repeat(64),
    } as const;
    expect(() => encodeReviewTreeFrameV2(acknowledgement)).not.toThrow();
    expect(() =>
      encodeReviewTreeFrameV2({
        ...acknowledgement,
        rawEvidenceDigest: "d".repeat(64),
        receiptLedgerDigest: "e".repeat(64),
        validatedFindingsDigest: "f".repeat(64),
      }),
    ).not.toThrow();
    expect(() => encodeReviewTreeFrameV2({ ...acknowledgement, rawEvidenceDigest: "d".repeat(64) } as never)).toThrow(
      /all present or all absent/,
    );
  });

  test("rejects replay, out-of-order, foreign connection and stale epoch frames", () => {
    const sequencer = new ReviewTreeProtocolSequencerV2({
      treeAuthorityId: treeId,
      connectionId,
      connectionEpoch: 1,
      sdkMasterSessionId: masterSessionId,
    });
    sequencer.registerStreamRoute({
      lane: "A1",
      attemptId: "A1-attempt",
      childSessionId: "A1-session",
      taskId: "A1-task",
      descriptorDigest: descriptor("A1").descriptorDigest,
    });
    const first = encodeReviewTreeFrameV2(childModel());
    sequencer.accept(first);
    expect(() => sequencer.accept(first)).toThrow(GjcReviewTreeProtocolError);
    expect(() => sequencer.accept(encodeReviewTreeFrameV2(childModel(2)))).toThrow(/sequence/);
    expect(() =>
      parseReviewTreeFrameV2(encodeReviewTreeFrameV2({ ...childModel(), connectionId: "foreign" }), {
        treeAuthorityId: treeId,
        connectionId,
      }),
    ).toThrow(/foreign connection/);
    expect(() =>
      parseReviewTreeFrameV2(encodeReviewTreeFrameV2({ ...childModel(), connectionEpoch: 0 }), { connectionEpoch: 1 }),
    ).toThrow(/stale/);
  });

  test("challenge binds authority, nonce and limits before SDK master identity", () => {
    const challenge = GjcReviewTreeProtocolV2.challenge({
      treeAuthorityId: treeId,
      connectionId,
      connectionEpoch: 1,
      authorityDigest,
      snapshotDigest,
    });
    const parsed = parseReviewTreeFrameV2(encodeReviewTreeFrameV2(challenge));
    if (parsed.type !== "challenge") throw new Error("challenge did not parse as challenge");
    const response = GjcReviewTreeProtocolV2.challengeResponse(parsed);
    GjcReviewTreeProtocolV2.verifyChallengeResponse(parsed, response);
    expect(response.sequence).toBe(1);
    expect(() =>
      GjcReviewTreeProtocolV2.verifyChallengeResponse(parsed, { ...response, nonce: "c".repeat(64) }),
    ).toThrow(/nonce/);
  });

  test("closed key and credential/path payload checks fail before routing", () => {
    expect(() => encodeReviewTreeFrameV2({ ...childModel(), extra: true } as never)).toThrow(/closed/);
    expect(() => encodeReviewTreeFrameV2({ ...childModel(), context: { token: "secret" } })).toThrow(/credential/);
    expect(() => encodeReviewTreeFrameV2({ ...childModel(), context: { statePath: "/host/state" } })).toThrow(
      /host path/,
    );
  });

  test("bounded request and event backpressure closes an overflowing stream", () => {
    const sequencer = new ReviewTreeProtocolSequencerV2({
      treeAuthorityId: treeId,
      connectionId,
      connectionEpoch: 1,
      sdkMasterSessionId: masterSessionId,
      limits: { maxFrameBytes: 5_000, maxStreamBufferedBytes: 5_000, maxTreeBufferedBytes: 5_000 },
    });
    sequencer.registerStreamRoute({
      lane: "A1",
      attemptId: "A1-attempt",
      childSessionId: "A1-session",
      taskId: "A1-task",
      descriptorDigest: descriptor("A1").descriptorDigest,
    });
    const frame = encodeReviewTreeFrameV2(childModel());
    expect(() => sequencer.accept(frame)).not.toThrow();
    expect(() => sequencer.reserve("A1", 5_000)).toThrow(/buffered/);
    expect(sequencer.isClosed).toBeTrue();
  });
});
