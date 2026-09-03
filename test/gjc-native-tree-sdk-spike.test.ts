import { describe, expect, test } from "bun:test";
import { canonicalizeJson, sha256Hex } from "../src/contracts/canonical.js";
import { LANE_REVIEW_PROMPT_DIGEST } from "../src/runtime/gjc-lane-prompt.js";
import { WRAP_UP_PROMPT_DIGEST } from "../src/runtime/gjc-review-master-prompt.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import {
  type LaneReviewDocument,
  laneReviewDocumentDigest,
  type PullRequestSummaryDocument,
  pullRequestSummaryDocumentDigest,
  REVIEW_TREE_LANES_V2,
  type ReviewAgentTreeV2,
} from "../src/storage/repository-types.js";

const lanes = [...REVIEW_TREE_LANES_V2];
const repository = {
  id: "independent-repo",
  provider: "github" as const,
  externalId: "acme/independent",
  owner: "acme",
  name: "independent",
  defaultBranch: "main",
  reviewConfigId: "1".repeat(64),
};
const headSha = "a".repeat(40);
const baseSha = "b".repeat(40);
const snapshotDigest = "c".repeat(64);
const policyDigest = "d".repeat(64);
const engineComponents = {
  lanePromptDigest: "1".repeat(64),
  masterSystemPromptDigest: "2".repeat(64),
  masterTaskPromptDigest: "3".repeat(64),
  masterAdjudicationPromptDigest: "4".repeat(64),
  workerToolSchemaDigest: "5".repeat(64),
  brokerFrameSchemaDigest: "6".repeat(64),
  hostPolicyBundleDigest: "7".repeat(64),
};

function fixture(): { database: ParangDatabase; repositories: Repositories; tree: ReviewAgentTreeV2 } {
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  repositories.upsertRepository(repository);
  const engineDigest = repositories.insertOrGetReviewEngineBindingComponentsV1(engineComponents);
  const tree = repositories.admitReviewTree({
    repositoryId: repository.id,
    pullRequestNumber: 7,
    headSha,
    baseSha,
    presetId: "independent-preset",
    reviewConfigId: repository.reviewConfigId,
    policyDigest,
    engineDigest,
    snapshotDigest,
  });
  return { database, repositories, tree };
}

function sessionInput(
  tree: ReviewAgentTreeV2,
  role: "LANE" | "WRAPUP",
  lane?: (typeof lanes)[number],
  phase?: "SUMMARY" | "NORMALIZE",
) {
  const discriminator = lane ?? phase!;
  return {
    treeId: tree.id,
    treeLeaseToken: tree.leaseToken!,
    treeLeaseEpoch: tree.leaseEpoch,
    repositoryId: repository.id,
    pullRequestNumber: 7,
    headSha,
    baseSha,
    snapshotDigest,
    role,
    ...(lane === undefined ? { phase: phase! } : { lane }),
    statePathDigest: sha256Hex(`state:${tree.id}:${role}:${discriminator}`),
    promptDigest: role === "LANE" ? LANE_REVIEW_PROMPT_DIGEST : WRAP_UP_PROMPT_DIGEST,
    engineBindingDigest: tree.engineDigest!,
    inputSetDigest: sha256Hex(`input:${tree.id}:${role}:${discriminator}`),
    leaseMs: 30_000,
  } as const;
}

function laneDocument(binding: ReturnType<Repositories["allocateReviewSessionBinding"]>): LaneReviewDocument {
  const lane = binding.lane!;
  return {
    schemaVersion: 1,
    treeId: binding.treeId,
    repositoryId: binding.repositoryId,
    pullRequestNumber: binding.pullRequestNumber,
    headSha: binding.headSha,
    baseSha: binding.baseSha,
    snapshotDigest: binding.snapshotDigest,
    lane,
    attemptId: binding.attemptId,
    descriptorDigest: sha256Hex(`descriptor:${binding.sessionBindingId}`),
    promptDigest: binding.promptDigest,
    engineBindingDigest: binding.engineBindingDigest,
    inputSetDigest: binding.inputSetDigest,
    status: "COMPLETE",
    summary: `${lane} independently reviewed the exact head.`,
    coverageSummary: `${lane} traversed all host-selected evidence.`,
    conclusion: {
      verdict: "NO_DEFECT",
      rationale: `${lane} found no evidence-backed defect.`,
      evidence: {
        type: "diff_hunk",
        snapshotDigest: binding.snapshotDigest,
        oldPath: "src/index.ts",
        newPath: "src/index.ts",
        side: "postimage",
        diffStartByte: 0,
        diffEndByte: 1,
        startLine: 1,
        endLine: 1,
        receiptSequence: 1,
        receiptDigest: "8".repeat(64),
      },
    },
    findings: [],
    limitations: [],
    receiptLedgerDigest: laneLedgerDigest(binding),
    createdAt: "2026-09-02T00:00:00.000Z",
  };
}

function laneLedger(binding: ReturnType<Repositories["allocateReviewSessionBinding"]>) {
  return {
    receipts: [
      {
        sequence: 1,
        receiptDigest: "8".repeat(64),
        operation: "read_diff",
        snapshotDigest: binding.snapshotDigest,
        offset: 0,
        bytesRead: 1,
      },
    ],
  } as const;
}

function laneLedgerDigest(binding: ReturnType<Repositories["allocateReviewSessionBinding"]>): string {
  return sha256Hex(canonicalizeJson(laneLedger(binding)));
}

function recordLaneLedger(
  repositories: Repositories,
  binding: ReturnType<Repositories["allocateReviewSessionBinding"]>,
): void {
  repositories.recordReviewTreeReceiptLedgerV1({
    treeId: binding.treeId,
    lane: binding.lane!,
    attempt: binding.attempt,
    ledger: laneLedger(binding),
    ledgerDigest: laneLedgerDigest(binding),
  });
}

function recordArtifactFile(
  repositories: Repositories,
  binding: ReturnType<Repositories["allocateReviewSessionBinding"]>,
  artifactDigest: string,
  artifactKind: "LANE" | "SUMMARY" | "NORMALIZE",
): void {
  repositories.registerReviewArtifactFileReceipt({
    artifactDigest,
    treeId: binding.treeId,
    repositoryId: binding.repositoryId,
    artifactKind,
    relativePath: `${artifactKind.toLowerCase()}/${artifactDigest}.json`,
    byteLength: 1,
    createdAt: "2026-09-02T00:00:00.000Z",
    verifiedAt: "2026-09-02T00:00:00.000Z",
  });
}

function summaryDocument(
  binding: ReturnType<Repositories["allocateReviewSessionBinding"]>,
): PullRequestSummaryDocument {
  return {
    schemaVersion: 1,
    phase: "SUMMARY",
    treeId: binding.treeId,
    repositoryId: binding.repositoryId,
    pullRequestNumber: binding.pullRequestNumber,
    headSha: binding.headSha,
    baseSha: binding.baseSha,
    snapshotDigest: binding.snapshotDigest,
    attemptId: binding.attemptId,
    descriptorDigest: sha256Hex(`descriptor:${binding.sessionBindingId}`),
    promptDigest: binding.promptDigest,
    engineBindingDigest: binding.engineBindingDigest,
    inputSetDigest: binding.inputSetDigest,
    summary: "The independent summary describes the exact-head change.",
    coverageSummary: "The host selected and completed all exact-head summary evidence.",
    receiptLedgerDigest: "9".repeat(64),
    createdAt: "2026-09-02T00:00:00.000Z",
  };
}

describe("independent session coordination", () => {
  test("allocates and starts exactly five independently bound lane sessions", () => {
    const { database, repositories, tree } = fixture();
    try {
      const bindings = lanes.map((lane) => repositories.allocateReviewSessionBinding(sessionInput(tree, "LANE", lane)));
      expect(bindings).toHaveLength(5);
      expect(new Set(bindings.map((binding) => binding.sessionBindingId)).size).toBe(5);
      expect(bindings.map((binding) => binding.lane)).toEqual(lanes);
      const started = bindings.map((binding) =>
        repositories.startReviewSessionBinding({
          treeId: tree.id,
          sessionBindingId: binding.sessionBindingId,
          treeLeaseToken: tree.leaseToken!,
          treeLeaseEpoch: tree.leaseEpoch,
          leaseToken: binding.leaseToken,
          leaseEpoch: binding.leaseEpoch,
        }),
      );
      expect(started.every((binding) => binding.state === "RUNNING")).toBe(true);
      expect(started.every((binding) => binding.role === "LANE")).toBe(true);
    } finally {
      database.close();
    }
  });

  test("enforces summary-before-join and gates NORMALIZE until five lane documents are accepted", () => {
    const { database, repositories, tree } = fixture();
    try {
      const normalizeInput = sessionInput(tree, "WRAPUP", undefined, "NORMALIZE");
      expect(() => repositories.allocateReviewSessionBinding(normalizeInput)).toThrow(
        /accepted SUMMARY and five COMPLETE/,
      );
      const summaryBinding = repositories.allocateReviewSessionBinding(
        sessionInput(tree, "WRAPUP", undefined, "SUMMARY"),
      );
      const startedSummary = repositories.startReviewSessionBinding({
        treeId: tree.id,
        sessionBindingId: summaryBinding.sessionBindingId,
        treeLeaseToken: tree.leaseToken!,
        treeLeaseEpoch: tree.leaseEpoch,
        leaseToken: summaryBinding.leaseToken,
        leaseEpoch: summaryBinding.leaseEpoch,
      });
      const summary = summaryDocument(startedSummary);
      recordArtifactFile(repositories, startedSummary, pullRequestSummaryDocumentDigest(summary), "SUMMARY");
      repositories.checkpointWrapUpArtifact({
        treeId: tree.id,
        sessionBindingId: startedSummary.sessionBindingId,
        treeLeaseToken: tree.leaseToken!,
        treeLeaseEpoch: tree.leaseEpoch,
        leaseToken: startedSummary.leaseToken,
        leaseEpoch: startedSummary.leaseEpoch,
        phase: "SUMMARY",
        document: summary,
        artifactDigest: pullRequestSummaryDocumentDigest(summary),
      });
      expect(() => repositories.allocateReviewSessionBinding(normalizeInput)).toThrow(/five COMPLETE/);
      for (const lane of lanes) {
        const binding = repositories.startReviewSessionBinding(
          (() => {
            const allocated = repositories.allocateReviewSessionBinding(sessionInput(tree, "LANE", lane));
            return {
              treeId: tree.id,
              sessionBindingId: allocated.sessionBindingId,
              treeLeaseToken: tree.leaseToken!,
              treeLeaseEpoch: tree.leaseEpoch,
              leaseToken: allocated.leaseToken,
              leaseEpoch: allocated.leaseEpoch,
            };
          })(),
        );
        recordLaneLedger(repositories, binding);
        const document = laneDocument(binding);
        recordArtifactFile(repositories, binding, laneReviewDocumentDigest(document), "LANE");
        repositories.checkpointLaneReviewDocument({
          treeId: tree.id,
          sessionBindingId: binding.sessionBindingId,
          treeLeaseToken: tree.leaseToken!,
          treeLeaseEpoch: tree.leaseEpoch,
          leaseToken: binding.leaseToken,
          leaseEpoch: binding.leaseEpoch,
          document,
          artifactDigest: laneReviewDocumentDigest(document),
        });
      }
      const normalize = repositories.allocateReviewSessionBinding(normalizeInput);
      expect(normalize.role).toBe("WRAPUP");
      expect(normalize.phase).toBe("NORMALIZE");
      expect(repositories.getIndependentReviewTreeState(tree.id)).toBe("WRAPUP_READY");
    } finally {
      database.close();
    }
  });

  test("rejects altered lane document identity and preserves complete document custody", () => {
    const { database, repositories, tree } = fixture();
    try {
      const allocated = repositories.allocateReviewSessionBinding(sessionInput(tree, "LANE", "A1"));
      const started = repositories.startReviewSessionBinding({
        treeId: tree.id,
        sessionBindingId: allocated.sessionBindingId,
        treeLeaseToken: tree.leaseToken!,
        treeLeaseEpoch: tree.leaseEpoch,
        leaseToken: allocated.leaseToken,
        leaseEpoch: allocated.leaseEpoch,
      });
      const document = laneDocument(started);
      expect(() =>
        repositories.checkpointLaneReviewDocument({
          treeId: tree.id,
          sessionBindingId: started.sessionBindingId,
          treeLeaseToken: tree.leaseToken!,
          treeLeaseEpoch: tree.leaseEpoch,
          leaseToken: started.leaseToken,
          leaseEpoch: started.leaseEpoch,
          document: { ...document, headSha: baseSha },
          artifactDigest: laneReviewDocumentDigest({ ...document, headSha: baseSha }),
        }),
      ).toThrow(/identity/);
      recordLaneLedger(repositories, started);
      recordArtifactFile(repositories, started, laneReviewDocumentDigest(document), "LANE");
      const accepted = repositories.checkpointLaneReviewDocument({
        treeId: tree.id,
        sessionBindingId: started.sessionBindingId,
        treeLeaseToken: tree.leaseToken!,
        treeLeaseEpoch: tree.leaseEpoch,
        leaseToken: started.leaseToken,
        leaseEpoch: started.leaseEpoch,
        document,
        artifactDigest: laneReviewDocumentDigest(document),
      });
      expect(accepted.state).toBe("SUCCEEDED");
      expect(repositories.getAcceptedLaneReviewDocument(tree.id, "A1")).toEqual(document);
    } finally {
      database.close();
    }
  });

  test("retries one failed binding with the exact immutable input set", () => {
    const { database, repositories, tree } = fixture();
    try {
      const allocated = repositories.allocateReviewSessionBinding(sessionInput(tree, "LANE", "A2"));
      const failed = repositories.failReviewSessionBinding({
        treeId: tree.id,
        sessionBindingId: allocated.sessionBindingId,
        treeLeaseToken: tree.leaseToken!,
        treeLeaseEpoch: tree.leaseEpoch,
        leaseToken: allocated.leaseToken,
        leaseEpoch: allocated.leaseEpoch,
        status: "FAILED",
        failureClass: "worker_crash",
        diagnostic: "isolated process exited before submission",
      });
      expect(failed.state).toBe("FAILED");
      expect(failed.failureReceiptDigest).toMatch(/^[0-9a-f]{64}$/);
      const retry = repositories.retryReviewSessionBinding({
        treeId: tree.id,
        sessionBindingId: failed.sessionBindingId,
        treeLeaseToken: tree.leaseToken!,
        treeLeaseEpoch: tree.leaseEpoch,
        leaseToken: failed.leaseToken,
        leaseEpoch: failed.leaseEpoch,
      });
      expect(retry).toMatchObject({
        role: "LANE",
        lane: "A2",
        attempt: 2,
        inputSetDigest: allocated.inputSetDigest,
        state: "ALLOCATED",
      });
      expect(retry!.sessionBindingId).not.toBe(allocated.sessionBindingId);
      expect(() =>
        repositories.retryReviewSessionBinding({
          treeId: tree.id,
          sessionBindingId: failed.sessionBindingId,
          treeLeaseToken: tree.leaseToken!,
          treeLeaseEpoch: tree.leaseEpoch,
          leaseToken: "foreign",
          leaseEpoch: failed.leaseEpoch,
        }),
      ).toThrow(/lease/);
    } finally {
      database.close();
    }
  });

  test("renews the host tree lease and active independent bindings atomically", () => {
    const { database, repositories, tree } = fixture();
    try {
      const allocated = repositories.allocateReviewSessionBinding(sessionInput(tree, "LANE", "A3"));
      const started = repositories.startReviewSessionBinding({
        treeId: tree.id,
        sessionBindingId: allocated.sessionBindingId,
        treeLeaseToken: tree.leaseToken!,
        treeLeaseEpoch: tree.leaseEpoch,
        leaseToken: allocated.leaseToken,
        leaseEpoch: allocated.leaseEpoch,
      });
      const renewed = repositories.renewIndependentReviewLease({
        treeId: tree.id,
        treeLeaseToken: tree.leaseToken!,
        treeLeaseEpoch: tree.leaseEpoch,
        leaseMs: 30_000,
      });
      expect(renewed.outcome).toBe("renewed");
      expect(renewed.renewedBindings).toBeGreaterThanOrEqual(1);
      expect(repositories.getReviewSessionBinding(started.sessionBindingId)?.leaseExpiresAt).toBe(
        renewed.leaseExpiresAt,
      );
      expect(
        repositories.renewIndependentReviewLease({
          treeId: tree.id,
          treeLeaseToken: "foreign",
          treeLeaseEpoch: tree.leaseEpoch,
        }).outcome,
      ).toBe("revoked");
    } finally {
      database.close();
    }
  });

  test("keeps host-owned independent tree transitions monotonic", () => {
    const { database, repositories, tree } = fixture();
    try {
      expect(repositories.getIndependentReviewTreeState(tree.id)).toBe("ADMITTED");
      expect(
        repositories.transitionIndependentReviewTree({
          treeId: tree.id,
          treeLeaseToken: tree.leaseToken!,
          treeLeaseEpoch: tree.leaseEpoch,
          from: "ADMITTED",
          to: "SNAPSHOT_READY",
        }),
      ).toBe("SNAPSHOT_READY");
      expect(
        repositories.transitionIndependentReviewTree({
          treeId: tree.id,
          treeLeaseToken: tree.leaseToken!,
          treeLeaseEpoch: tree.leaseEpoch,
          from: "SNAPSHOT_READY",
          to: "REVIEWING",
        }),
      ).toBe("REVIEWING");
      expect(() =>
        repositories.transitionIndependentReviewTree({
          treeId: tree.id,
          treeLeaseToken: tree.leaseToken!,
          treeLeaseEpoch: tree.leaseEpoch,
          from: "REVIEWING",
          to: "ADMITTED",
        }),
      ).toThrow(/not allowed/);
    } finally {
      database.close();
    }
  });
});
