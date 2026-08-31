import { describe, expect, test } from "bun:test";
import { canonicalizeJson, type JsonValue, sha256Hex } from "../src/contracts/canonical.js";
import {
  composeGjcNativeLanePromptV2,
  GJC_NATIVE_LANE_PROMPT_BINDING_V2,
  GJC_NATIVE_LANE_PROMPT_DIGEST_V2,
} from "../src/runtime/gjc-lane-prompt.js";
import {
  GJC_REVIEW_MASTER_PROMPT_BINDING_V2,
  GJC_REVIEW_MASTER_SYSTEM_PROMPT_V2,
  GJC_REVIEW_MASTER_TASK_PROMPT_V2,
} from "../src/runtime/gjc-review-master-prompt.js";
import {
  assertGjcReviewTreeCompleteCustodyV2,
  deterministicMandatoryAdjudicationV1,
  GJC_REVIEW_TREE_CHILD_PROMPT_BINDING_V2,
  GJC_REVIEW_TREE_CHILD_PROMPT_DIGEST_V2,
  GJC_REVIEW_TREE_LANE_AGENT_NAME_V2,
  GJC_REVIEW_TREE_LANE_OUTPUT_SCHEMA_V2,
  GJC_REVIEW_TREE_MASTER_OUTPUT_SCHEMA_V2,
  isEmptyHostAdjudicationRequestV1,
  type LaneSemanticResultV1,
  planGjcReviewTreeChildAttachmentV2,
  runGjcReviewTreeWorker,
  validateGjcReviewTreeNativeProgressYieldV2,
} from "../src/runtime/gjc-review-tree-worker.js";
import {
  type AttemptDescriptorV2,
  type LaneArtifactV2,
  withAttemptDescriptorV2Digest,
} from "../src/storage/repository-types.js";

describe("native review tree worker", () => {
  test("publishes a closed SourceEvidenceV1 schema to every SDK lane", () => {
    const finding = GJC_REVIEW_TREE_LANE_OUTPUT_SCHEMA_V2.properties.findings.items as {
      properties: { evidence: unknown };
    };
    expect(Array.isArray((finding.properties.evidence as { oneOf?: unknown }).oneOf)).toBe(true);
    expect((finding.properties.evidence as { oneOf: unknown[] }).oneOf.length).toBe(7);
    expect(
      Array.isArray(
        (GJC_REVIEW_TREE_LANE_OUTPUT_SCHEMA_V2.properties.limitations.items.properties.evidence as { oneOf?: unknown })
          .oneOf,
      ),
    ).toBe(true);
  });

  test("auto-accepts only a host-authored empty validated finding set", () => {
    expect(isEmptyHostAdjudicationRequestV1({ validatedFindings: [], limitations: [] })).toBe(true);
    expect(isEmptyHostAdjudicationRequestV1({ validatedFindings: [{ findingId: "host" }], limitations: [] })).toBe(
      false,
    );
    expect(isEmptyHostAdjudicationRequestV1({ limitations: [] })).toBe(false);
  });

  test("auto-preserves only host-classified mandatory blockers", () => {
    const mandatory = {
      findingId: "a".repeat(64),
      kind: "repository_defect",
      eligibility: { hostClass: "mandatory_blocker", allowed: ["preserve", "owner_confirmation"] },
    } as unknown as JsonValue;
    expect(deterministicMandatoryAdjudicationV1({ validatedFindings: [mandatory] })).toEqual([
      {
        schemaVersion: 1,
        findingId: "a".repeat(64),
        disposition: "preserve",
        reasonCode: "source_proven_repository_action",
        rationale: "Host eligibility classifies this exact source-proven finding as a mandatory blocker.",
      },
    ]);
    expect(
      deterministicMandatoryAdjudicationV1({
        validatedFindings: [
          { ...(mandatory as object), eligibility: { hostClass: "bounded_verification_gap" } } as unknown as JsonValue,
        ],
      }),
    ).toBeUndefined();
    expect(deterministicMandatoryAdjudicationV1({ validatedFindings: [] })).toBeUndefined();
  });
  const descriptor = (lane: AttemptDescriptorV2["lane"] = "A1"): AttemptDescriptorV2 =>
    withAttemptDescriptorV2Digest({
      schemaVersion: 2,
      treeAuthorityId: "tree",
      lane,
      attemptId: `${lane}-attempt`,
      attempt: 1,
      maxAttempts: 2,
      launchNonce: `${lane}-launch`,
      checkpointKey: `${lane}-checkpoint`,
      leaseEpoch: 1,
      snapshotDigest: "a".repeat(64),
      expiresAt: "2026-08-27T00:00:00.000Z",
    });
  const semantic = (overrides: Partial<LaneSemanticResultV1> = {}): LaneSemanticResultV1 => ({
    schemaVersion: 1,
    status: "COMPLETE",
    summary: "Adds exact-head review orchestration.",
    coverageSummary: "A1 reviewed the exact-head contract.",
    findings: [],
    limitations: [],
    ...overrides,
  });
  const artifact = (overrides: Partial<LaneArtifactV2> = {}): LaneArtifactV2 => ({
    ...semantic(),
    schemaVersion: 2,
    treeId: "tree",
    lane: "A1",
    attempt: 1,
    snapshotDigest: "a".repeat(64),
    outputDigest: "b".repeat(64),
    coverageProof: { complete: true, missingCoverage: [] },
    coverageProofDigest: "c".repeat(64),
    ircDigest: "d".repeat(64),
    terminalSdkSessionId: "1-A1",
    terminalTaskId: "1-A1",
    ...overrides,
  });

  test("accepts exactly one identity-bound successful structured progress yield", () => {
    const value = validateGjcReviewTreeNativeProgressYieldV2(
      {
        id: "1-A1",
        agent: GJC_REVIEW_TREE_LANE_AGENT_NAME_V2,
        agentSource: "project",
        status: "completed",
        extractedToolData: { yield: [{ data: semantic(), status: "success", error: undefined }] },
      },
      descriptor(),
      "1-A1",
    );
    expect(value).toEqual(semantic());
    expect(value).not.toHaveProperty("lane");
    expect(value).not.toHaveProperty("outputDigest");
  });

  test("fails closed for malformed, duplicate, overridden, foreign-lane, and foreign-attempt progress yields", () => {
    const base = { id: "1-A1", agent: GJC_REVIEW_TREE_LANE_AGENT_NAME_V2, agentSource: "project", status: "completed" };
    expect(() =>
      validateGjcReviewTreeNativeProgressYieldV2(
        { ...base, extractedToolData: { yield: [{ data: semantic(), status: "success" }] } },
        descriptor(),
        "1-A1",
      ),
    ).toThrow(/exactly one successful/);
    expect(() =>
      validateGjcReviewTreeNativeProgressYieldV2(
        {
          ...base,
          extractedToolData: {
            yield: [
              { data: semantic(), status: "success", error: undefined },
              { data: semantic(), status: "success", error: undefined },
            ],
          },
        },
        descriptor(),
        "1-A1",
      ),
    ).toThrow(/exactly one extracted yield/);
    expect(() =>
      validateGjcReviewTreeNativeProgressYieldV2(
        {
          ...base,
          extractedToolData: {
            yield: [{ data: { ...semantic(), unexpected: true }, status: "success", error: undefined }],
          },
        },
        descriptor(),
        "1-A1",
      ),
    ).toThrow();
    expect(() =>
      validateGjcReviewTreeNativeProgressYieldV2(
        {
          ...base,
          extractedToolData: { yield: [{ data: { ...semantic(), lane: "A1" }, status: "success", error: undefined }] },
        },
        descriptor(),
        "1-A1",
      ),
    ).toThrow();
    expect(() =>
      validateGjcReviewTreeNativeProgressYieldV2(
        {
          ...base,
          extractedToolData: {
            yield: [{ data: { ...semantic(), outputDigest: "0".repeat(64) }, status: "success", error: undefined }],
          },
        },
        descriptor(),
        "1-A1",
      ),
    ).toThrow();
    expect(() =>
      validateGjcReviewTreeNativeProgressYieldV2(
        {
          ...base,
          extractedToolData: {
            yield: [
              {
                data: semantic({
                  findings: [
                    {
                      schemaVersion: 1,
                      sourceRole: "A1",
                      targetId: "src/a.ts:1",
                      action: "Fix it.",
                      severity: "P1",
                      title: "Broken",
                      explanation: "This is broken.",
                      evidence: {},
                    } as never,
                  ],
                }),
                status: "success",
                error: undefined,
              },
            ],
          },
        },
        descriptor(),
        "1-A1",
      ),
    ).toThrow();
  });

  test("fails closed when a COMPLETE native output is not checkpointed", () => {
    const current = {
      lane: "A1" as const,
      attemptId: "A1-attempt",
      descriptorDigest: descriptor().descriptorDigest,
      childSessionId: "1-A1",
      taskId: "1-A1",
      artifactDigest: "d".repeat(64),
      artifact: artifact(),
      checkpointed: false,
    } as const;
    expect(() => assertGjcReviewTreeCompleteCustodyV2([current])).toThrow(/before artifact acknowledgement/);
    expect(() =>
      assertGjcReviewTreeCompleteCustodyV2([
        { ...current, checkpointed: true },
        ...(["A2", "A3", "A4", "A5"] as const).map((lane) => ({
          ...current,
          lane,
          attemptId: `${lane}-attempt`,
          childSessionId: `1-${lane}`,
          taskId: `1-${lane}`,
          artifact: artifact({ lane, terminalSdkSessionId: `1-${lane}`, terminalTaskId: `1-${lane}` }),
          checkpointed: true,
        })),
      ]),
    ).not.toThrow();
  });

  test("treats an exact duplicate SDK child attach as a no-op", () => {
    const current = descriptor();
    const route = {
      lane: current.lane,
      attemptId: current.attemptId,
      descriptorDigest: current.descriptorDigest,
      childSessionId: "1-A1",
      taskId: "1-A1",
    } as const;
    expect(
      planGjcReviewTreeChildAttachmentV2({
        descriptor: current,
        state: "ALLOCATED",
        requestedRoute: route,
        registeredRoute: route,
        alreadyAttached: false,
      }),
    ).toEqual(["allocated", "bound", "running"]);
    expect(
      planGjcReviewTreeChildAttachmentV2({
        descriptor: current,
        state: "RUNNING",
        requestedRoute: route,
        registeredRoute: route,
        alreadyAttached: true,
      }),
    ).toEqual([]);
  });

  test("accepts an exact SDK alias attach and rejects a foreign live-lane route", () => {
    const current = descriptor();
    const route = {
      lane: current.lane,
      attemptId: current.attemptId,
      descriptorDigest: current.descriptorDigest,
      childSessionId: "1-A1",
      taskId: "1-A1",
    } as const;
    expect(
      planGjcReviewTreeChildAttachmentV2({
        descriptor: current,
        state: "BOUND",
        requestedRoute: route,
        registeredRoute: route,
        alreadyAttached: false,
      }),
    ).toEqual(["running"]);
    expect(() =>
      planGjcReviewTreeChildAttachmentV2({
        descriptor: current,
        state: "BOUND",
        requestedRoute: { ...route, childSessionId: "alias-A1", taskId: "alias-A1" },
        registeredRoute: route,
        alreadyAttached: false,
      }),
    ).toThrow(/foreign child route/);
  });

  test("attaches recovered BOUND and RUNNING routes without replaying allocated", () => {
    const current = descriptor();
    const route = {
      lane: current.lane,
      attemptId: current.attemptId,
      descriptorDigest: current.descriptorDigest,
      childSessionId: "1-A1",
      taskId: "1-A1",
    } as const;
    expect(
      planGjcReviewTreeChildAttachmentV2({
        descriptor: current,
        state: "BOUND",
        requestedRoute: route,
        registeredRoute: route,
        alreadyAttached: false,
      }),
    ).toEqual(["running"]);
    expect(
      planGjcReviewTreeChildAttachmentV2({
        descriptor: current,
        state: "RUNNING",
        requestedRoute: route,
        registeredRoute: route,
        alreadyAttached: false,
      }),
    ).toEqual([]);
  });

  test("fails closed before broker I/O when a non-FD-3 authority is supplied", async () => {
    await expect(
      runGjcReviewTreeWorker({
        treeId: "tree",
        snapshotDigest: "a".repeat(64),
        authorityDigest: "b".repeat(64),
        brokerFd: 4,
        installSeccomp: false,
      }),
    ).rejects.toThrow(/fd 3/);
  });

  test("uses one durable master prompt with bounded host adjudication rules", () => {
    expect(GJC_REVIEW_MASTER_SYSTEM_PROMPT_V2).toContain("sole native master");
    expect(GJC_REVIEW_MASTER_SYSTEM_PROMPT_V2).toContain("never retry the whole tree");
    expect(GJC_REVIEW_MASTER_TASK_PROMPT_V2).toContain("native child");
    expect(GJC_REVIEW_MASTER_TASK_PROMPT_V2).toContain("parang_tree_adjudication_allocate");
    expect(GJC_REVIEW_MASTER_TASK_PROMPT_V2).toContain("exactly one disposition per finding");
    expect(GJC_REVIEW_MASTER_SYSTEM_PROMPT_V2).toContain("typed host decisions");
    expect(GJC_REVIEW_MASTER_TASK_PROMPT_V2).toContain("TreeRecoverySnapshotV2");
    expect(GJC_REVIEW_MASTER_PROMPT_BINDING_V2.schemaVersion).toBe(2);
    expect(GJC_REVIEW_MASTER_PROMPT_BINDING_V2.sdkPin).toBe("@gajae-code/coding-agent@0.14.0");
    expect(GJC_REVIEW_MASTER_PROMPT_BINDING_V2.lanes).toEqual(["A1", "A2", "A3", "A4", "A5"]);
  });

  test("binds native children to a reviewer prompt without master adjudicator leakage", () => {
    const prompt = composeGjcNativeLanePromptV2("A2");
    expect(prompt).toContain("independently inspect");
    expect(prompt).toContain("architecture, functional correctness, concurrency");
    expect(prompt).toContain("do not suppress a finding merely because");
    expect(prompt).not.toContain("never a second reviewer");
    expect(prompt).not.toContain("Never create a finding");
    expect(prompt).toBe(
      [
        GJC_NATIVE_LANE_PROMPT_BINDING_V2.system,
        GJC_NATIVE_LANE_PROMPT_BINDING_V2.assignedAxisPrefix,
        "A2",
        GJC_NATIVE_LANE_PROMPT_BINDING_V2.taskSeparator,
        GJC_NATIVE_LANE_PROMPT_BINDING_V2.tasks.A2,
      ].join(""),
    );
    expect(GJC_NATIVE_LANE_PROMPT_DIGEST_V2).toBe(
      sha256Hex(canonicalizeJson(GJC_NATIVE_LANE_PROMPT_BINDING_V2 as unknown as JsonValue)),
    );
    expect(GJC_REVIEW_TREE_CHILD_PROMPT_DIGEST_V2).toBe(
      sha256Hex(canonicalizeJson(GJC_REVIEW_TREE_CHILD_PROMPT_BINDING_V2 as unknown as JsonValue)),
    );
    const completeChildBinding = canonicalizeJson(GJC_REVIEW_TREE_CHILD_PROMPT_BINDING_V2 as unknown as JsonValue);
    expect(completeChildBinding).toContain("tools: yield,parang_lane_evidence_next");
    expect(GJC_REVIEW_TREE_CHILD_PROMPT_BINDING_V2.assignmentDescriptorPrefix).toBe(" Exact descriptor authority: ");
    expect(GJC_REVIEW_TREE_CHILD_PROMPT_BINDING_V2.assignmentEvidencePrefix).toBe(
      ". Immutable receipt and intent authority: ",
    );
    expect(completeChildBinding).not.toContain(GJC_REVIEW_MASTER_SYSTEM_PROMPT_V2);
    expect(completeChildBinding).not.toContain(GJC_REVIEW_MASTER_TASK_PROMPT_V2);
  });

  test("requires broker-observed full-diff traversal instead of inline truncation", () => {
    const prompt = composeGjcNativeLanePromptV2("A4");
    expect(prompt).toContain("parang_lane_evidence_next");
    expect(prompt).toContain("complete PR diff in contiguous bounded chunks");
    expect(GJC_NATIVE_LANE_PROMPT_BINDING_V2.evidenceContract).toBe("brokered-full-diff-exact-head-v1");
  });

  test("publishes closed master and lane output schemas", () => {
    expect(GJC_REVIEW_TREE_MASTER_OUTPUT_SCHEMA_V2.additionalProperties).toBe(false);
    expect(GJC_REVIEW_TREE_MASTER_OUTPUT_SCHEMA_V2.required).toEqual(["status", "summary"]);
    expect(GJC_REVIEW_TREE_LANE_OUTPUT_SCHEMA_V2.additionalProperties).toBe(false);
    expect(GJC_REVIEW_TREE_LANE_OUTPUT_SCHEMA_V2.required).toEqual([
      "schemaVersion",
      "status",
      "summary",
      "coverageSummary",
      "findings",
      "limitations",
    ]);
    expect(GJC_REVIEW_TREE_LANE_OUTPUT_SCHEMA_V2.properties).not.toHaveProperty("lane");
    expect(GJC_REVIEW_TREE_LANE_OUTPUT_SCHEMA_V2.properties).not.toHaveProperty("outputDigest");
    expect(GJC_REVIEW_TREE_LANE_OUTPUT_SCHEMA_V2.properties.coverageSummary).toMatchObject({ maxLength: 180 });
    expect(GJC_REVIEW_TREE_LANE_AGENT_NAME_V2).toBe("review-lane");
  });

  test("rejects verbose axis coverage summaries", () => {
    const base = { id: "1-A1", agent: GJC_REVIEW_TREE_LANE_AGENT_NAME_V2, agentSource: "project", status: "completed" };
    expect(() =>
      validateGjcReviewTreeNativeProgressYieldV2(
        {
          ...base,
          extractedToolData: {
            yield: [{ data: semantic({ coverageSummary: "x".repeat(181) }), status: "success", error: undefined }],
          },
        },
        descriptor(),
        "1-A1",
      ),
    ).toThrow();
  });
});
