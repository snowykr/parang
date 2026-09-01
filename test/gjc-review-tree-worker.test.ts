import { describe, expect, test } from "bun:test";
import { z } from "zod";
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
  assertGjcReviewTreeChildIdentitySeparationV2,
  assertGjcReviewTreeCompleteCustodyV2,
  awaitNativeLaneCustodyV2,
  GJC_REVIEW_TREE_CHILD_PROMPT_BINDING_V2,
  GJC_REVIEW_TREE_CHILD_PROMPT_DIGEST_V2,
  GJC_REVIEW_TREE_LANE_AGENT_NAME_V2,
  GJC_REVIEW_TREE_LANE_OUTPUT_SCHEMA_V2,
  GJC_REVIEW_TREE_MASTER_OUTPUT_SCHEMA_V2,
  GJC_REVIEW_TREE_NATIVE_COMPLETION_TIMEOUT_MS_V2,
  GJC_REVIEW_TREE_WORKER_TOOL_SCHEMA_DIGEST_V3,
  GJC_REVIEW_TREE_WORKER_TOOL_SCHEMA_V3,
  isEmptyHostAdjudicationRequestV1,
  type LaneSemanticResultV1,
  parseLaneSemanticResultV1,
  planGjcReviewTreeChildAttachmentV2,
  projectModelContextForBrokerV1,
  projectLaneEvidenceResultV1,
  runGjcReviewTreeWorker,
  serializeLaneToolExecutorV1,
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
    expect(GJC_REVIEW_TREE_LANE_OUTPUT_SCHEMA_V2.required).toContain("conclusion");
    expect(
      Array.isArray(
        (GJC_REVIEW_TREE_LANE_OUTPUT_SCHEMA_V2.properties.conclusion.properties.evidence as { oneOf?: unknown }).oneOf,
      ),
    ).toBe(true);
  });

  test("projects Zod custom-tool parameters into the broker wire context", () => {
    const context = projectModelContextForBrokerV1({
      tools: [
        {
          name: "parang_lane_fact_read",
          parameters: z
            .object({
              path: z.string().min(1),
              offset: z.number().int().min(0),
              length: z.number().int().positive(),
            })
            .strict(),
        },
      ],
    }) as { tools: Array<{ parameters: { properties: Record<string, unknown>; required: string[] } }> };
    expect(Object.keys(context.tools[0]!.parameters.properties).sort()).toEqual(["length", "offset", "path"]);
    expect(context.tools[0]!.parameters.required.sort()).toEqual(["length", "offset", "path"]);
  });

  test("projects evidence receipts without the ambiguous transport sequence", () => {
    const projected = projectLaneEvidenceResultV1({
      version: 2,
      type: "evidence_result",
      treeAuthorityId: "tree",
      connectionId: "connection",
      connectionEpoch: 1,
      streamId: "A1",
      sequence: 64,
      sdkMasterSessionId: "master",
      lane: "A1",
      attemptId: "attempt",
      childSessionId: "child",
      taskId: "task",
      descriptorDigest: "a".repeat(64),
      requestId: "request",
      operation: "read_file",
      resultDigest: "b".repeat(64),
      value: { receipt: { sequence: 23, receiptDigest: "c".repeat(64) }, text: "source" },
      offset: 0,
      bytesRead: 6,
      eof: true,
      path: "src/file.ts",
    });
    expect(projected).not.toHaveProperty("sequence");
    expect(projected).toMatchObject({
      value: { receipt: { sequence: 23, receiptDigest: "c".repeat(64) } },
    });
  });

  test("serializes parallel lane fact reads on one protocol route", async () => {
    const order: string[] = [];
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const execute = serializeLaneToolExecutorV1(async (value: string) => {
      order.push(`start:${value}`);
      if (value === "first") await firstGate;
      order.push(`end:${value}`);
      return value;
    });
    const first = execute("first");
    const second = execute("second");
    await Promise.resolve();
    expect(order).toEqual(["start:first"]);
    releaseFirst();
    expect(await Promise.all([first, second])).toEqual(["first", "second"]);
    expect(order).toEqual(["start:first", "end:first", "start:second", "end:second"]);
  });

  test("auto-accepts only a host-authored empty validated finding set", () => {
    const laneConclusions = ["A1", "A2", "A3", "A4", "A5"].map((lane) => ({
      lane,
      conclusion: { verdict: "NO_DEFECT" },
    }));
    expect(isEmptyHostAdjudicationRequestV1({ validatedFindings: [], laneConclusions, limitations: [] })).toBe(true);
    expect(isEmptyHostAdjudicationRequestV1({ validatedFindings: [], limitations: [] })).toBe(false);
    expect(isEmptyHostAdjudicationRequestV1({ validatedFindings: [{ findingId: "host" }], limitations: [] })).toBe(
      false,
    );
    expect(isEmptyHostAdjudicationRequestV1({ limitations: [] })).toBe(false);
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
    conclusion: {
      verdict: "NO_DEFECT",
      rationale: "A1 completed its exact-head contract review without finding a concrete defect.",
      evidence: {
        type: "diff_hunk",
        snapshotDigest: "a".repeat(64),
        oldPath: "src/a.ts",
        newPath: "src/a.ts",
        side: "postimage",
        diffStartByte: 0,
        diffEndByte: 1,
        startLine: 1,
        endLine: 1,
        receiptSequence: 1,
        receiptDigest: "c".repeat(64),
      },
    },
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
    terminalSdkSessionId: "sdk-A1",
    terminalTaskId: "1-A1",
    ...overrides,
  });

  test("rejects a NO_DEFECT conclusion without exact repository evidence", () => {
    expect(() =>
      parseLaneSemanticResultV1(
        semantic({
          conclusion: {
            verdict: "NO_DEFECT",
            rationale: "Host policy alone cannot prove that this repository axis has no defect.",
            evidence: {
              type: "host_policy",
              policyBundleDigest: "b".repeat(64),
              ruleId: "review-policy",
              ruleVersion: 1,
              ruleDigest: "c".repeat(64),
            },
          },
        }),
        descriptor(),
      ),
    ).toThrow(/requires exact repository evidence/);
  });

  test("rejects every limitation on a COMPLETE lane", () => {
    expect(() =>
      parseLaneSemanticResultV1(
        semantic({
          limitations: [
            {
              schemaVersion: 1,
              category: "evidence_unavailable",
              fact: "The file-read tool exposed no usable argument contract.",
              preventedClaim: "No file-level defect exists.",
              sourceRole: "A1",
            },
          ],
        }),
        descriptor(),
      ),
    ).toThrow(/COMPLETE lane cannot carry limitations/);

    expect(() =>
      parseLaneSemanticResultV1(
        semantic({
          limitations: [
            {
              schemaVersion: 1,
              category: "platform_unknown",
              fact: "The authenticated host policy does not cover the target platform.",
              preventedClaim: "The change is compatible with that target platform.",
              evidence: {
                type: "host_policy",
                policyBundleDigest: "b".repeat(64),
                ruleId: "supported-platforms",
                ruleVersion: 1,
                ruleDigest: "c".repeat(64),
              },
              sourceRole: "A1",
            },
          ],
        }),
        descriptor(),
      ),
    ).toThrow(/COMPLETE lane cannot carry limitations/);

    expect(
      parseLaneSemanticResultV1(
        semantic({
          status: "INCONCLUSIVE",
          failureClass: "evidence_unavailable",
          conclusion: {
            ...semantic().conclusion,
            verdict: "INCONCLUSIVE",
            rationale: "The authenticated platform limitation prevents a complete axis conclusion.",
          },
          limitations: [
            {
              schemaVersion: 1,
              category: "platform_unknown",
              fact: "The authenticated host policy does not cover the target platform.",
              preventedClaim: "The change is compatible with that target platform.",
              evidence: {
                type: "host_policy",
                policyBundleDigest: "b".repeat(64),
                ruleId: "supported-platforms",
                ruleVersion: 1,
                ruleDigest: "c".repeat(64),
              },
              sourceRole: "A1",
            },
          ],
        }),
        descriptor(),
      ).status,
    ).toBe("INCONCLUSIVE");
  });

  test("normalizes a nullable COMPLETE failure class out of durable artifacts", () => {
    expect(
      parseLaneSemanticResultV1(
        semantic({
          failureClass: null as never,
        }),
        descriptor(),
      ),
    ).not.toHaveProperty("failureClass");
  });

  test("waits for every durable checkpoint before consulting task terminal receipts", async () => {
    const sequence: string[] = [];
    const terminal = await awaitNativeLaneCustodyV2(
      async () => {
        sequence.push("checkpoints");
      },
      async () => {
        sequence.push("terminal");
        return "done";
      },
    );
    expect(sequence).toEqual(["checkpoints", "terminal"]);
    expect(terminal).toBe("done");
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
      childSessionId: "sdk-A1",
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
          childSessionId: `sdk-${lane}`,
          taskId: `1-${lane}`,
          artifact: artifact({ lane, terminalSdkSessionId: `sdk-${lane}`, terminalTaskId: `1-${lane}` }),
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
      childSessionId: "sdk-A1",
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

  test("requires separate concrete SDK session and TaskTool allocation identities", () => {
    expect(() => assertGjcReviewTreeChildIdentitySeparationV2("", "task-A1")).toThrow(/both required/);
    expect(() => assertGjcReviewTreeChildIdentitySeparationV2("sdk-A1", "")).toThrow(/both required/);
    expect(() => assertGjcReviewTreeChildIdentitySeparationV2("same-A1", "same-A1")).toThrow(/must differ/);
    expect(() => assertGjcReviewTreeChildIdentitySeparationV2("sdk-A1", "task-A1")).not.toThrow();
  });

  test("accepts an exact SDK alias attach and rejects a foreign live-lane route", () => {
    const current = descriptor();
    const route = {
      lane: current.lane,
      attemptId: current.attemptId,
      descriptorDigest: current.descriptorDigest,
      childSessionId: "sdk-A1",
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
        requestedRoute: { ...route, childSessionId: "sdk-alias-A1", taskId: "alias-A1" },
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
      childSessionId: "sdk-A1",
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
    expect(GJC_REVIEW_MASTER_TASK_PROMPT_V2).toContain("host allocates adjudication");
    expect(GJC_REVIEW_MASTER_TASK_PROMPT_V2).not.toContain("parang_tree_adjudication_allocate");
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
    expect(prompt).toContain("observable behavior change, timing change, or scope addition is not by itself a defect");
    expect(prompt).toContain("Scope or intent mismatch claims require intent_plus_implementation evidence");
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
    expect(completeChildBinding).toContain("tools: yield,parang_lane_evidence_next,parang_lane_fact_read");
    expect(completeChildBinding).toContain("at least one resulting read_file receipt when available");
    expect(completeChildBinding).not.toContain("set terminalSdkSessionId");
    expect(GJC_REVIEW_TREE_CHILD_PROMPT_BINDING_V2.assignmentDescriptorPrefix).toBe(" Exact descriptor authority: ");
    expect(GJC_REVIEW_TREE_CHILD_PROMPT_BINDING_V2.assignmentEvidencePrefix).toBe(
      ". Immutable receipt and intent authority: ",
    );
    expect(completeChildBinding).not.toContain(GJC_REVIEW_MASTER_SYSTEM_PROMPT_V2);
    expect(completeChildBinding).not.toContain(GJC_REVIEW_MASTER_TASK_PROMPT_V2);
    expect(GJC_REVIEW_MASTER_SYSTEM_PROMPT_V2).toContain("evidence_does_not_establish_defect");
    expect(GJC_REVIEW_MASTER_SYSTEM_PROMPT_V2).toContain(
      "A scope or intent mismatch backed only by diff_hunk evidence must be rejected",
    );
    expect(GJC_REVIEW_TREE_WORKER_TOOL_SCHEMA_V3.adjudication.dispositionPolicy).toBe("semantic_evidence_v2");
    expect(GJC_REVIEW_TREE_WORKER_TOOL_SCHEMA_V3.masterTools.adjudicationSubmission.emptyArgumentsAllowed).toBeFalse();
    expect(
      (
        GJC_REVIEW_TREE_WORKER_TOOL_SCHEMA_V3.masterTools.adjudicationSubmission.inputSchema as {
          required?: string[];
        }
      ).required,
    ).toEqual([
      "adjudicationAttemptId",
      "engineBindingDigest",
      "rawEvidenceDigest",
      "receiptLedgerDigest",
      "validatedFindingsDigest",
      "adjudications",
    ]);
    expect(GJC_REVIEW_TREE_WORKER_TOOL_SCHEMA_DIGEST_V3).toBe(
      sha256Hex(canonicalizeJson(GJC_REVIEW_TREE_WORKER_TOOL_SCHEMA_V3 as unknown as JsonValue)),
    );
  });

  test("requires broker-observed full-diff traversal instead of inline truncation", () => {
    const prompt = composeGjcNativeLanePromptV2("A4");
    expect(prompt).toContain("parang_lane_evidence_next");
    expect(prompt).toContain("complete PR diff in contiguous bounded chunks");
    expect(prompt).toContain("parang_lane_fact_read read_file operation");
    expect(GJC_NATIVE_LANE_PROMPT_BINDING_V2.evidenceContract).toBe("brokered-full-diff-exact-head-v1");
    expect(GJC_REVIEW_TREE_NATIVE_COMPLETION_TIMEOUT_MS_V2).toBe(1_800_000);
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
      "conclusion",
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
