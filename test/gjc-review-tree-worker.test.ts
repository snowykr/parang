import { describe, expect, test } from "bun:test";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { GjcLaneAdmissionRegistry } from "../src/runtime/gjc-lane-admission.js";
import { createReviewFactSnapshotV1, GjcLaneReadBroker } from "../src/runtime/gjc-lane-broker.js";
import {
  composeLaneReviewPrompt,
  LANE_REVIEW_PROMPT_BINDING,
  LANE_REVIEW_PROMPT_DIGEST,
} from "../src/runtime/gjc-lane-prompt.js";
import {
  composeWrapUpNormalizationPrompt,
  composeWrapUpSummaryPrompt,
  WRAP_UP_NORMALIZATION_SYSTEM_PROMPT,
  WRAP_UP_PROMPT_BINDING,
  WRAP_UP_PROMPT_DIGEST,
  WRAP_UP_SUMMARY_SYSTEM_PROMPT,
} from "../src/runtime/gjc-review-master-prompt.js";
import {
  LANE_REVIEW_DOCUMENT_SCHEMA,
  NORMALIZED_REVIEW_DOCUMENT_SCHEMA,
  PULL_REQUEST_SUMMARY_DOCUMENT_SCHEMA,
  REVIEW_SESSION_WORKER_AUTHORITY_DIGEST,
  REVIEW_SESSION_WORKER_TOOL_SCHEMA,
  REVIEW_SESSION_WORKER_TOOL_SCHEMA_DIGEST,
  runReviewSessionWorker,
} from "../src/runtime/gjc-review-tree-worker.js";
import {
  decodeLaneReviewDocument,
  decodeNormalizedReviewDocument,
  decodePullRequestSummaryDocument,
  type LaneReviewDocument,
  type NormalizedReviewDocument,
  type PullRequestSummaryDocument,
  type SourceEvidenceV1,
} from "../src/storage/repository-types.js";

const treeId = "tree-1";
const repositoryId = "repo-1";
const headSha = "a".repeat(40);
const baseSha = "b".repeat(40);
const snapshotDigest = "c".repeat(64);
const descriptorDigest = "d".repeat(64);
const engineBindingDigest = "e".repeat(64);
const inputSetDigest = "f".repeat(64);
const receiptLedgerDigest = "1".repeat(64);
const createdAt = "2026-09-02T00:00:00.000Z";

const exactEvidence = (path = "src/index.ts"): SourceEvidenceV1 => ({
  type: "exact_text",
  snapshotDigest,
  path,
  startByte: 0,
  endByte: 4,
  startLine: 1,
  endLine: 1,
  receiptSequence: 1,
  receiptDigest: "2".repeat(64),
});

function laneDocument(lane: LaneReviewDocument["lane"] = "A1"): LaneReviewDocument {
  return {
    schemaVersion: 1,
    treeId,
    repositoryId,
    pullRequestNumber: 7,
    headSha,
    baseSha,
    snapshotDigest,
    lane,
    attemptId: `${lane}-attempt-1`,
    descriptorDigest,
    promptDigest: LANE_REVIEW_PROMPT_DIGEST,
    engineBindingDigest,
    inputSetDigest,
    status: "COMPLETE",
    summary: `${lane} completed an exact-head review.`,
    coverageSummary: `${lane} traversed the immutable evidence and checked its assigned axis.`,
    conclusion: {
      verdict: "NO_DEFECT",
      rationale: `${lane} found no evidence-backed defect.`,
      evidence: exactEvidence(),
    },
    findings: [],
    limitations: [],
    receiptLedgerDigest,
    createdAt,
  };
}

function summaryDocument(): PullRequestSummaryDocument {
  return {
    schemaVersion: 1,
    phase: "SUMMARY",
    treeId,
    repositoryId,
    pullRequestNumber: 7,
    headSha,
    baseSha,
    snapshotDigest,
    attemptId: "summary-attempt-1",
    descriptorDigest,
    promptDigest: WRAP_UP_PROMPT_DIGEST,
    engineBindingDigest,
    inputSetDigest,
    summary: "The exact-head change updates the review runtime.",
    coverageSummary: "Summary traversed the complete exact-head diff and host metadata.",
    receiptLedgerDigest,
    createdAt,
  };
}

function normalizedDocument(): NormalizedReviewDocument {
  return {
    schemaVersion: 1,
    phase: "NORMALIZE",
    treeId,
    repositoryId,
    pullRequestNumber: 7,
    headSha,
    baseSha,
    snapshotDigest,
    attemptId: "normalize-attempt-1",
    descriptorDigest,
    promptDigest: WRAP_UP_PROMPT_DIGEST,
    engineBindingDigest,
    inputSetDigest,
    summaryArtifactDigest: "3".repeat(64),
    laneArtifactDigests: {
      A1: "4".repeat(64),
      A2: "5".repeat(64),
      A3: "6".repeat(64),
      A4: "7".repeat(64),
      A5: "8".repeat(64),
    },
    dispositions: [],
    limitations: [],
    normalizedFindings: [],
    rawEvidenceDigest: "9".repeat(64),
    laneSetDigest: "a".repeat(64),
    summaryDigest: "b".repeat(64),
    finalEvidenceDigest: "c".repeat(64),
    receiptLedgerDigest,
    createdAt,
  };
}

describe("independent review session worker contracts", () => {
  test("publishes closed lane, summary, and normalization output schemas", () => {
    expect(LANE_REVIEW_DOCUMENT_SCHEMA.additionalProperties).toBe(false);
    expect(PULL_REQUEST_SUMMARY_DOCUMENT_SCHEMA.additionalProperties).toBe(false);
    expect(NORMALIZED_REVIEW_DOCUMENT_SCHEMA.additionalProperties).toBe(false);
    expect(LANE_REVIEW_DOCUMENT_SCHEMA.required).toContain("attemptId");
    expect(LANE_REVIEW_DOCUMENT_SCHEMA.required).toContain("receiptLedgerDigest");
    expect(PULL_REQUEST_SUMMARY_DOCUMENT_SCHEMA.required).toContain("engineBindingDigest");
    expect(NORMALIZED_REVIEW_DOCUMENT_SCHEMA.required).toContain("laneArtifactDigests");
    expect(REVIEW_SESSION_WORKER_TOOL_SCHEMA_DIGEST).toMatch(/^[0-9a-f]{64}$/);
    expect(REVIEW_SESSION_WORKER_AUTHORITY_DIGEST).toMatch(/^[0-9a-f]{64}$/);
  });

  test("uses distinct SUMMARY and NORMALIZE prompts and host tools", () => {
    expect(WRAP_UP_PROMPT_BINDING.summary.outputContract).toBe("PullRequestSummaryDocument");
    expect(WRAP_UP_PROMPT_BINDING.normalize.outputContract).toBe("NormalizedReviewDocument");
    expect(composeWrapUpSummaryPrompt()).toContain("parang_wrapup_evidence_next");
    expect(composeWrapUpSummaryPrompt()).not.toContain("parang_wrapup_documents_next");
    expect(composeWrapUpNormalizationPrompt()).toContain("parang_wrapup_documents_next");
    expect(composeWrapUpNormalizationPrompt()).not.toContain("parang_wrapup_evidence_next");
    expect(WRAP_UP_SUMMARY_SYSTEM_PROMPT).toContain("summary session");
    expect(WRAP_UP_NORMALIZATION_SYSTEM_PROMPT).toContain("normalization session");
    expect(REVIEW_SESSION_WORKER_TOOL_SCHEMA.summary.evidenceNext.name).toBe("parang_wrapup_evidence_next");
    expect(REVIEW_SESSION_WORKER_TOOL_SCHEMA.normalize.documentsNext.name).toBe("parang_wrapup_documents_next");
    expect(REVIEW_SESSION_WORKER_TOOL_SCHEMA.summary).not.toHaveProperty("documentsNext");
    expect(REVIEW_SESSION_WORKER_TOOL_SCHEMA.normalize).not.toHaveProperty("evidenceNext");
    expect(WRAP_UP_PROMPT_DIGEST).toMatch(/^[0-9a-f]{64}$/);
  });

  test("binds each lane prompt to one axis without coordinator or multiplexed tools", () => {
    const prompt = composeLaneReviewPrompt("A3");
    expect(prompt).toContain("Assigned axis A3");
    expect(prompt).toContain("parang_lane_evidence_next");
    expect(prompt).toContain("parang_lane_fact_read");
    expect(prompt).not.toContain("parang_tree_attempt");
    expect(prompt).not.toContain("parang_tree_adjudication");
    expect(LANE_REVIEW_PROMPT_BINDING.outputContract).toBe("LaneReviewDocument");
    expect(LANE_REVIEW_PROMPT_BINDING.lanes).toEqual(["A1", "A2", "A3", "A4", "A5"]);
  });

  test("requires complete contiguous diff traversal and host metadata receipts", () => {
    const registry = new GjcLaneAdmissionRegistry();
    const admitted = registry.admit({
      id: "allocation-A1",
      controllerSessionId: "controller-1",
      generation: "generation-1",
      lane: "A1",
      attempt: 1,
      retryPermitted: true,
      admittedAt: new Date("2026-09-02T00:00:00.000Z"),
    });
    const allocation = registry.bind(admitted.id, "lane-nonce-A1", "session-nonce-A1");
    const diff = new TextEncoder().encode("d".repeat(200_001));
    const snapshot = createReviewFactSnapshotV1({
      repository: { owner: "acme", name: "widget" },
      pullRequestNumber: 7,
      headSha,
      baseSha,
      generation: "generation-1",
      manifest: [{ path: "src/index.ts", status: "modified" }],
      diff,
      files: new Map([["src/index.ts", new TextEncoder().encode("abcd")]]),
      ciSummary: { status: "PASSED" },
      prMetadata: { state: "OPEN" },
      intentProjection: createDescriptionObservationV1({ title: "Review", body: "Review body" }).projection,
    });
    const broker = new GjcLaneReadBroker(allocation, snapshot);
    broker.read({
      allocationId: allocation.id,
      generation: snapshot.generation,
      snapshotDigest: snapshot.digest,
      sequence: 0,
      operation: "manifest",
    });
    broker.read({
      allocationId: allocation.id,
      generation: snapshot.generation,
      snapshotDigest: snapshot.digest,
      sequence: 1,
      operation: "pr_metadata",
    });
    broker.read({
      allocationId: allocation.id,
      generation: snapshot.generation,
      snapshotDigest: snapshot.digest,
      sequence: 2,
      operation: "ci_summary",
    });
    broker.read({
      allocationId: allocation.id,
      generation: snapshot.generation,
      snapshotDigest: snapshot.digest,
      sequence: 3,
      operation: "intent_projection",
    });
    const first = broker.read({
      allocationId: allocation.id,
      generation: snapshot.generation,
      snapshotDigest: snapshot.digest,
      sequence: 4,
      operation: "read_diff",
      offset: 0,
      length: 200_000,
    }) as { bytesRead: number; eof: boolean };
    const second = broker.read({
      allocationId: allocation.id,
      generation: snapshot.generation,
      snapshotDigest: snapshot.digest,
      sequence: 5,
      operation: "read_diff",
      offset: first.bytesRead,
      length: 200_000,
    }) as { bytesRead: number; eof: boolean };
    broker.read({
      allocationId: allocation.id,
      generation: snapshot.generation,
      snapshotDigest: snapshot.digest,
      sequence: 6,
      operation: "read_file",
      path: "src/index.ts",
      offset: 0,
      length: 4,
    });
    const proof = broker.coverageProof();
    expect(first.eof).toBe(false);
    expect(second).toMatchObject({ bytesRead: 1, eof: true });
    expect(proof).toMatchObject({
      manifestRead: true,
      prMetadataRead: true,
      ciSummaryRead: true,
      intentProjectionRead: true,
      diffByteLength: 200_001,
      complete: true,
    });
    expect(proof.diffRanges).toEqual([
      { offset: 0, bytesRead: 200_000, eof: false },
      { offset: 200_000, bytesRead: 1, eof: true },
    ]);
    expect(proof.receipts).toHaveLength(4);
  });

  test("restricts intent evidence to A1 and fails closed on incomplete coverage", () => {
    const registry = new GjcLaneAdmissionRegistry();
    const admitted = registry.admit({
      id: "allocation-A2",
      controllerSessionId: "controller-1",
      generation: "generation-2",
      lane: "A2",
      attempt: 1,
      retryPermitted: true,
      admittedAt: new Date(),
    });
    const allocation = registry.bind(admitted.id, "lane-nonce-A2", "session-nonce-A2");
    const snapshot = createReviewFactSnapshotV1({
      repository: { owner: "acme", name: "widget" },
      pullRequestNumber: 7,
      headSha,
      baseSha,
      generation: "generation-2",
      manifest: [],
      diff: new TextEncoder().encode("diff"),
      files: new Map(),
      ciSummary: {},
      prMetadata: {},
      intentProjection: createDescriptionObservationV1({ title: "Review", body: "Body" }).projection,
    });
    const broker = new GjcLaneReadBroker(allocation, snapshot);
    expect(() =>
      broker.read({
        allocationId: allocation.id,
        generation: snapshot.generation,
        snapshotDigest: snapshot.digest,
        sequence: 0,
        operation: "intent_projection",
      }),
    ).toThrow(/restricted to A1/);
    broker.read({
      allocationId: allocation.id,
      generation: snapshot.generation,
      snapshotDigest: snapshot.digest,
      sequence: 1,
      operation: "manifest",
    });
    expect(broker.coverageProof().complete).toBe(false);
  });

  test("round-trips complete identity-bound lane, summary, and normalized documents", () => {
    expect(decodeLaneReviewDocument(laneDocument() as never)).toEqual(laneDocument());
    expect(decodePullRequestSummaryDocument(summaryDocument() as never)).toEqual(summaryDocument());
    expect(decodeNormalizedReviewDocument(normalizedDocument() as never)).toEqual(normalizedDocument());
  });

  test("rejects missing identity, altered role, and unknown fields in durable documents", () => {
    const lane = laneDocument();
    expect(() => decodeLaneReviewDocument({ ...lane, inputSetDigest: undefined } as never)).toThrow(/inputSetDigest/);
    expect(() => decodeLaneReviewDocument({ ...lane, lane: "A9" } as never)).toThrow(/identity/);
    expect(() => decodeLaneReviewDocument({ ...lane, extra: true } as never)).toThrow(/unsupported field/);
    expect(() => decodePullRequestSummaryDocument({ ...summaryDocument(), phase: "NORMALIZE" } as never)).toThrow(
      /phase/,
    );
    expect(() =>
      decodeNormalizedReviewDocument({
        ...normalizedDocument(),
        laneArtifactDigests: { ...normalizedDocument().laneArtifactDigests, A5: undefined },
      } as never),
    ).toThrow(/digest/);
  });

  test("requires worker fd-3 authority before opening an independent SDK session", async () => {
    await expect(
      runReviewSessionWorker({
        treeId,
        sessionBindingId: "binding-1",
        role: "LANE",
        lane: "A1",
        repositoryId,
        pullRequestNumber: 7,
        headSha,
        baseSha,
        snapshotDigest,
        authorityDigest: "0".repeat(64),
        attemptId: "attempt-1",
        descriptorDigest,
        promptDigest: LANE_REVIEW_PROMPT_DIGEST,
        engineBindingDigest,
        inputSetDigest,
        receiptLedgerDigest,
        leaseEpoch: 1,
        sdkSessionPath: "/tmp/review-session.jsonl",
        brokerFd: 4,
        installSeccomp: false,
      }),
    ).rejects.toThrow(/fd 3/);
  });
});
