import { describe, expect, test } from "bun:test";
import { GJC_REVIEW_MASTER_PROMPT_BINDING_V2, GJC_REVIEW_MASTER_SYSTEM_PROMPT_V2, GJC_REVIEW_MASTER_TASK_PROMPT_V2 } from "../src/runtime/gjc-review-master-prompt.js";
import { GJC_REVIEW_TREE_LANE_AGENT_NAME_V2, GJC_REVIEW_TREE_LANE_OUTPUT_SCHEMA_V2, GJC_REVIEW_TREE_MASTER_OUTPUT_SCHEMA_V2, assertGjcReviewTreeCompleteCustodyV2, runGjcReviewTreeWorker, validateGjcReviewTreeNativeProgressYieldV2 } from "../src/runtime/gjc-review-tree-worker.js";
import { withAttemptDescriptorV2Digest, type AttemptDescriptorV2, type LaneArtifactV2 } from "../src/storage/repository-types.js";

describe("native review tree worker", () => {
  const descriptor = (lane: AttemptDescriptorV2["lane"] = "A1"): AttemptDescriptorV2 => withAttemptDescriptorV2Digest({ schemaVersion: 2, treeAuthorityId: "tree", lane, attemptId: `${lane}-attempt`, attempt: 1, maxAttempts: 2, launchNonce: `${lane}-launch`, checkpointKey: `${lane}-checkpoint`, leaseEpoch: 1, snapshotDigest: "s".repeat(64), expiresAt: "2026-08-27T00:00:00.000Z" });
  const artifact = (overrides: Partial<LaneArtifactV2> = {}): LaneArtifactV2 => ({ schemaVersion: 2, treeId: "tree", lane: "A1", attempt: 1, status: "COMPLETE", snapshotDigest: "s".repeat(64), outputDigest: "o".repeat(64), summary: "Adds exact-head review orchestration.", coverageSummary: "A1 reviewed the exact-head contract.", findings: [], limitations: [], coverageProof: { complete: true, missingCoverage: [] }, coverageProofDigest: "c".repeat(64), ircDigest: "i".repeat(64), terminalSdkSessionId: "1-A1", terminalTaskId: "1-A1", ...overrides });

  test("accepts exactly one identity-bound successful structured progress yield", () => {
    const value = validateGjcReviewTreeNativeProgressYieldV2({ id: "1-A1", agent: GJC_REVIEW_TREE_LANE_AGENT_NAME_V2, agentSource: "project", status: "completed", extractedToolData: { yield: [{ data: artifact(), status: "success", error: undefined }] } }, descriptor(), "1-A1");
    expect(value.lane).toBe("A1");
    expect(value.terminalTaskId).toBe("1-A1");
  });

  test("fails closed for malformed, duplicate, overridden, foreign-lane, and foreign-attempt progress yields", () => {
    const base = { id: "1-A1", agent: GJC_REVIEW_TREE_LANE_AGENT_NAME_V2, agentSource: "project", status: "completed" };
    expect(() => validateGjcReviewTreeNativeProgressYieldV2({ ...base, extractedToolData: { yield: [{ data: artifact(), status: "success" }] } }, descriptor(), "1-A1")).toThrow(/exactly one successful/);
    expect(() => validateGjcReviewTreeNativeProgressYieldV2({ ...base, extractedToolData: { yield: [{ data: artifact(), status: "success", error: undefined }, { data: artifact(), status: "success", error: undefined }] } }, descriptor(), "1-A1")).toThrow(/exactly one extracted yield/);
    expect(() => validateGjcReviewTreeNativeProgressYieldV2({ ...base, extractedToolData: { yield: [{ data: { ...artifact(), unexpected: true }, status: "success", error: undefined }] } }, descriptor(), "1-A1")).toThrow();
    expect(() => validateGjcReviewTreeNativeProgressYieldV2({ ...base, extractedToolData: { yield: [{ data: artifact({ terminalTaskId: "foreign-task" }), status: "success", error: undefined }] } }, descriptor(), "1-A1")).toThrow(/foreign/);
    expect(() => validateGjcReviewTreeNativeProgressYieldV2({ ...base, id: "1-A2", extractedToolData: { yield: [{ data: artifact({ lane: "A2", terminalSdkSessionId: "1-A2", terminalTaskId: "1-A2" }), status: "success", error: undefined }] } }, descriptor(), "1-A2")).toThrow(/does not match host lane/);
    expect(() => validateGjcReviewTreeNativeProgressYieldV2({ ...base, extractedToolData: { yield: [{ data: artifact({ attempt: 2 }), status: "success", error: undefined }] } }, descriptor(), "1-A1")).toThrow(/AttemptDescriptorV2/);
  });

  test("fails closed when a COMPLETE native output is not checkpointed", () => {
    const current = { lane: "A1" as const, attemptId: "A1-attempt", descriptorDigest: descriptor().descriptorDigest, childSessionId: "1-A1", taskId: "1-A1", artifactDigest: "d".repeat(64), artifact: artifact(), checkpointed: false } as const;
    expect(() => assertGjcReviewTreeCompleteCustodyV2([current])).toThrow(/before artifact acknowledgement/);
    expect(() => assertGjcReviewTreeCompleteCustodyV2([{ ...current, checkpointed: true }, ...(["A2", "A3", "A4", "A5"] as const).map(lane => ({ ...current, lane, attemptId: `${lane}-attempt`, childSessionId: `1-${lane}`, taskId: `1-${lane}`, artifact: artifact({ lane, terminalSdkSessionId: `1-${lane}`, terminalTaskId: `1-${lane}` }), checkpointed: true }))])).not.toThrow();
  });

  test("fails closed before broker I/O when a non-FD-3 authority is supplied", async () => {
    await expect(runGjcReviewTreeWorker({ treeId: "tree", snapshotDigest: "a".repeat(64), authorityDigest: "b".repeat(64), brokerFd: 4, installSeccomp: false })).rejects.toThrow(/fd 3/);
  });

  test("uses one durable master prompt with native task and bounded candidate rules", () => {
    expect(GJC_REVIEW_MASTER_SYSTEM_PROMPT_V2).toContain("sole native master");
    expect(GJC_REVIEW_MASTER_SYSTEM_PROMPT_V2).toContain("never retry the whole tree");
    expect(GJC_REVIEW_MASTER_TASK_PROMPT_V2).toContain("native child");
    expect(GJC_REVIEW_MASTER_TASK_PROMPT_V2).toContain("synthesis candidate");
    expect(GJC_REVIEW_MASTER_SYSTEM_PROMPT_V2).toContain("typed host decisions");
    expect(GJC_REVIEW_MASTER_TASK_PROMPT_V2).toContain("TreeRecoverySnapshotV2");
    expect(GJC_REVIEW_MASTER_PROMPT_BINDING_V2.schemaVersion).toBe(2);
    expect(GJC_REVIEW_MASTER_PROMPT_BINDING_V2.sdkPin).toBe("@gajae-code/coding-agent@0.14.0");
    expect(GJC_REVIEW_MASTER_PROMPT_BINDING_V2.lanes).toEqual(["A1", "A2", "A3", "A4", "A5"]);
  });

  test("publishes closed master and lane output schemas", () => {
    expect(GJC_REVIEW_TREE_MASTER_OUTPUT_SCHEMA_V2.additionalProperties).toBe(false);
    expect(GJC_REVIEW_TREE_MASTER_OUTPUT_SCHEMA_V2.required).toEqual(["status", "summary"]);
    expect(GJC_REVIEW_TREE_LANE_OUTPUT_SCHEMA_V2.additionalProperties).toBe(false);
    expect(GJC_REVIEW_TREE_LANE_OUTPUT_SCHEMA_V2.required).toEqual(["schemaVersion", "treeId", "lane", "status", "attempt", "snapshotDigest", "outputDigest", "summary", "coverageSummary", "findings", "limitations", "coverageProof", "coverageProofDigest", "ircDigest", "terminalSdkSessionId", "terminalTaskId"]);
    expect(GJC_REVIEW_TREE_LANE_OUTPUT_SCHEMA_V2.properties.coverageSummary).toMatchObject({ maxLength: 180 });
    expect(GJC_REVIEW_TREE_LANE_AGENT_NAME_V2).toBe("review-lane");
  });

  test("rejects verbose axis coverage summaries", () => {
    const base = { id: "1-A1", agent: GJC_REVIEW_TREE_LANE_AGENT_NAME_V2, agentSource: "project", status: "completed" };
    expect(() => validateGjcReviewTreeNativeProgressYieldV2({
      ...base,
      extractedToolData: { yield: [{ data: artifact({ coverageSummary: "x".repeat(181) }), status: "success", error: undefined }] },
    }, descriptor(), "1-A1")).toThrow();
  });

  test("worker source is wired to public SDK registry/lifecycle and file-backed resume", async () => {
    const source = await Bun.file("src/runtime/gjc-review-tree-worker.ts").text();
    expect(source).toContain("agentRegistry");
    expect(source).toContain("TASK_SUBAGENT_LIFECYCLE_CHANNEL");
    expect(source).toContain("TASK_SUBAGENT_PROGRESS_CHANNEL");
    expect(source).toContain("extractedToolData");
    expect(source).toContain("assertNativeCompletion");
    expect(source).toContain("SessionManager.open");
    expect(source).toContain("Settings.isolated");
    expect(source).toContain("kNoAuth");
    expect(source).toContain("@gajae-code/coding-agent@0.14.0");
    expect(source).toContain("recovery_snapshot");
    expect(source).toContain("artifact_reject");
    expect(source).toContain("retry_reject");
    expect(source).toContain("synthesis_reject");
    expect(source).toContain("strictYieldParameters");
    expect(source).toContain("laneArtifact.parse");
    expect(source).toContain("pending.matcher");
    expect(source).toContain("remainingAttempts");
    expect(source).toContain("reserveSynthesisAttempt");
    expect(source).toContain("authorityDigest");
    expect(source).toContain("isolated SDK state root");
    expect(source).toContain("recoveryPromptContext");
    expect(source).toContain("taskDepth: 0");
    expect(source).not.toContain("resultText");
    expect(source).not.toContain("outputRef");
    expect(source).not.toContain("runGjcLaneWorker");
  });
});
