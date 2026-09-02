import { expect, test } from "bun:test";
import { canonicalizeJson, sha256Hex } from "../src/contracts/canonical.js";
import { createReviewFactSnapshotV1 } from "../src/runtime/gjc-lane-broker.js";
import {
  boundedUtf8EvidenceChunkV1,
  exactTextEvidenceObservedInFileReadsV1,
  GJC_PRODUCTION_TREE_LAUNCHER_IMPLEMENTATION_DIGEST_V1,
  nativeLifecycleFailureRequiresOwnerConfirmation,
  projectHostAdjudicationRequestV1,
  runGjcProductionTree,
} from "../src/runtime/gjc-production-tree-launcher.js";
import {
  GJC_REVIEW_TREE_CONTROLLER_IMPLEMENTATION_DIGEST_V1,
  GJC_NATIVE_REPAIR_TIMEOUT_MS_V1,
  GJC_REVIEW_TREE_EXECUTION_AUTHORITY_DIGEST_V13,
  reviewTreeTerminalCompletionV2,
} from "../src/runtime/production.js";
import { GJC_REVIEW_TREE_WORKER_AUTHORITY_DIGEST_V3 } from "../src/runtime/gjc-review-tree-worker.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import {
  REVIEW_TREE_DURABLE_SEMANTIC_AUTHORITY_DIGEST_V1,
  REVIEW_TREE_DURABLE_SEMANTIC_AUTHORITY_V1,
  REVIEW_TREE_DURABLE_SEMANTIC_IMPLEMENTATION_DIGEST_V1,
} from "../src/storage/repository-work.js";
import {
  publicationActionKeyV2,
  publicationMarkerV2,
  REVIEW_TREE_ADJUDICATION_MAX_ATTEMPTS_V1,
  REVIEW_TREE_LANE_MAX_ATTEMPTS_V2,
  reviewTreeAuthorityDigestV2,
} from "../src/storage/repository-types.js";
import { runOneReview } from "../src/workers/scheduler.js";

const repository = {
  id: "native-tree-repo",
  provider: "github" as const,
  externalId: "acme/native-tree",
  owner: "acme",
  name: "native-tree",
  defaultBranch: "main",
};
const head = "a".repeat(40);
const base = "b".repeat(40);
const config = "c".repeat(64);
const digest = "d".repeat(64);

test("deterministic native custody defects require owner confirmation", () => {
  expect(nativeLifecycleFailureRequiresOwnerConfirmation("native adjudication allocation lacks complete host authority")).toBeTrue();
  expect(nativeLifecycleFailureRequiresOwnerConfirmation("native repair worker exceeded its bounded lifetime")).toBeTrue();
  expect(nativeLifecycleFailureRequiresOwnerConfirmation("source evidence receipt identity is missing or mismatched")).toBeTrue();
  expect(nativeLifecycleFailureRequiresOwnerConfirmation("temporary broker transport failure")).toBeFalse();
});

test("engine execution authority binds worker and durable semantic enforcement", () => {
  expect(REVIEW_TREE_DURABLE_SEMANTIC_AUTHORITY_DIGEST_V1).toBe(
    sha256Hex(
      canonicalizeJson({
        binding: REVIEW_TREE_DURABLE_SEMANTIC_AUTHORITY_V1,
        implementationDigest: REVIEW_TREE_DURABLE_SEMANTIC_IMPLEMENTATION_DIGEST_V1,
      }),
    ),
  );
  expect(GJC_REVIEW_TREE_EXECUTION_AUTHORITY_DIGEST_V13).toBe(
    sha256Hex(
      canonicalizeJson({
        workerAuthorityDigest: GJC_REVIEW_TREE_WORKER_AUTHORITY_DIGEST_V3,
        durableSemanticAuthorityDigest: REVIEW_TREE_DURABLE_SEMANTIC_AUTHORITY_DIGEST_V1,
        controllerImplementationDigest: GJC_REVIEW_TREE_CONTROLLER_IMPLEMENTATION_DIGEST_V1,
        launcherImplementationDigest: GJC_PRODUCTION_TREE_LAUNCHER_IMPLEMENTATION_DIGEST_V1,
        laneMaxAttempts: REVIEW_TREE_LANE_MAX_ATTEMPTS_V2,
        adjudicationMaxAttempts: REVIEW_TREE_ADJUDICATION_MAX_ATTEMPTS_V1,
        repairTimeoutMs: GJC_NATIVE_REPAIR_TIMEOUT_MS_V1,
        custodySchedulerVersion: "native-custody-scheduler-v6",
      }),
    ),
  );
});

test("native evidence chunks preserve UTF-8 scalars across the 40,000-byte boundary", () => {
  const bytes = new TextEncoder().encode(`${"a".repeat(39_999)}💥tail`);
  const first = boundedUtf8EvidenceChunkV1(bytes, 0, 40_000);
  expect(first).toEqual({ bytesRead: 39_999, eof: false, text: "a".repeat(39_999) });
  expect(boundedUtf8EvidenceChunkV1(bytes, first.bytesRead, 40_000)).toEqual({
    bytesRead: 8,
    eof: true,
    text: "💥tail",
  });
  expect(() => boundedUtf8EvidenceChunkV1(new Uint8Array([0xff]), 0, 40_000)).toThrow(
    "not valid boundary-aligned UTF-8",
  );
});

test("exact-text finding authority requires a same-path observed child file range", () => {
  const evidence = { path: "src/auth.ts", startByte: 12, endByte: 28 };
  expect(exactTextEvidenceObservedInFileReadsV1([], evidence)).toBeFalse();
  expect(exactTextEvidenceObservedInFileReadsV1([{ path: "src/other.ts", offset: 0, end: 100 }], evidence)).toBeFalse();
  expect(exactTextEvidenceObservedInFileReadsV1([{ path: "src/auth.ts", offset: 13, end: 40 }], evidence)).toBeFalse();
  expect(exactTextEvidenceObservedInFileReadsV1([{ path: "src/auth.ts", offset: 0, end: 27 }], evidence)).toBeFalse();
  expect(exactTextEvidenceObservedInFileReadsV1([{ path: "src/auth.ts", offset: 0, end: 28 }], evidence)).toBeTrue();
});

test("host adjudication projection retains ordered lane conclusions", () => {
  const laneConclusions = ["A1", "A2", "A3", "A4", "A5"].map((lane) => ({
    lane,
    conclusion: { verdict: "NO_DEFECT", rationale: `${lane} found no defect.`, evidence: {} },
  }));
  expect(
    projectHostAdjudicationRequestV1({
      laneConclusions,
      validatedFindings: [],
      limitations: [],
      excerpts: [],
    } as never),
  ).toMatchObject({ laneConclusions });
});

function engine(stores: Repositories): string {
  return stores.insertOrGetReviewEngineBindingComponentsV1({
    lanePromptDigest: "1".repeat(64),
    masterSystemPromptDigest: "2".repeat(64),
    masterTaskPromptDigest: "3".repeat(64),
    masterAdjudicationPromptDigest: "4".repeat(64),
    workerToolSchemaDigest: "5".repeat(64),
    brokerFrameSchemaDigest: "6".repeat(64),
    hostPolicyBundleDigest: "7".repeat(64),
  });
}

function snapshot(): ReturnType<typeof createReviewFactSnapshotV1> {
  return createReviewFactSnapshotV1({
    repository: { owner: repository.owner, name: repository.name },
    pullRequestNumber: 1,
    headSha: head,
    baseSha: base,
    reviewConfigId: config,
    generation: "native-tree-job",
    manifest: [],
    diff: new Uint8Array(),
    files: new Map(),
    ciSummary: { passed: true },
    prMetadata: { state: "OPEN" },
  });
}

test("native publication identities give each material epoch a distinct action and marker", () => {
  const input = {
    channel: "review" as const,
    repositoryId: repository.id,
    pullRequestNumber: 1,
    headSha: head,
    baseSha: base,
    verdict: "APPROVED" as const,
    evidenceEpoch: digest,
    reviewConfigId: config,
    policyDigest: digest,
    observedDescriptionDigest: digest,
    projectionDigest: digest,
    descriptionSnapshotKey: `${repository.id}:1:${head}:${base}:${digest}`,
  };
  const next = { ...input, evidenceEpoch: "b".repeat(64), requestEpoch: "2026-08-29T00:00:00.000Z" };
  expect(publicationActionKeyV2(input)).not.toBe(publicationActionKeyV2(next));
  expect(publicationMarkerV2(input)).not.toBe(publicationMarkerV2(next));
});

test("native tree authority digest is stable across casing and replay", () => {
  const input = {
    repositoryId: repository.id,
    pullRequestNumber: 1,
    headSha: head,
    baseSha: base,
    presetId: "preset",
    reviewConfigId: config,
    policyDigest: digest,
    snapshotDigest: digest,
  };
  expect(reviewTreeAuthorityDigestV2(input)).toBe(
    reviewTreeAuthorityDigestV2({
      ...input,
      headSha: head.toUpperCase(),
      baseSha: base.toUpperCase(),
      policyDigest: digest.toUpperCase(),
      snapshotDigest: digest.toUpperCase(),
    }),
  );
});

test("native terminal mapping does not invent lost-process exhaustion before launch material exists", () => {
  expect(reviewTreeTerminalCompletionV2(undefined, undefined)).toEqual({
    code: "native_tree_terminal",
    kind: "retryable_lane_runtime_failure",
  });
  expect(reviewTreeTerminalCompletionV2("native_tree_prelaunch_failure", undefined)).toEqual({
    code: "native_tree_prelaunch_failure",
    kind: "retryable_lane_runtime_failure",
  });
});

test("native terminal mapping preserves durable adjudication exhaustion", () => {
  expect(reviewTreeTerminalCompletionV2("process_lost_exhausted", "adjudication_exhausted")).toEqual({
    code: "adjudication_exhausted",
    kind: "retryable_lane_runtime_failure",
  });
  expect(reviewTreeTerminalCompletionV2("process_lost_exhausted", "adjudication_timeout")).toEqual({
    code: "adjudication_timeout",
    kind: "retryable_lane_runtime_failure",
  });
});

test("native terminal mapping recognizes only durable lane exhaustion", () => {
  expect(reviewTreeTerminalCompletionV2("lane_exhausted", undefined)).toEqual({
    code: "controller_lanes_exhausted",
    kind: "lane_exhausted",
  });
  expect(reviewTreeTerminalCompletionV2("process_lost_exhausted", undefined)).toEqual({
    code: "process_lost_exhausted",
    kind: "retryable_lane_runtime_failure",
  });
});

test("native publication provenance is rejected atomically when incomplete", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const stores = new Repositories(database);
    stores.upsertRepository(repository);
    const identity = {
      channel: "review" as const,
      repositoryId: repository.id,
      pullRequestNumber: 1,
      headSha: head,
      baseSha: base,
      verdict: "APPROVED" as const,
      evidenceEpoch: digest,
      reviewConfigId: config,
      policyDigest: digest,
      observedDescriptionDigest: digest,
      projectionDigest: digest,
      descriptionSnapshotKey: `${repository.id}:1:${head}:${base}:${digest}`,
    };
    expect(() =>
      stores.materializePublicationIntentV2({ ...identity, body: `review\n${publicationMarkerV2(identity)}` }),
    ).toThrow("channel requires exact native provenance");
    expect(() =>
      stores.materializePublicationIntentV2({
        ...identity,
        body: `review\n${publicationMarkerV2(identity)}`,
        sourceTreeId: "forged-tree",
      }),
    ).toThrow("all present or all absent");
    expect(
      database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM review_publication_intents").get()
        ?.count,
    ).toBe(0);
    expect(
      database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM action_reservations").get()?.count,
    ).toBe(0);
  } finally {
    database.close();
  }
});

test("OWNER_CONFIRMATION_REQUIRED never requeues a native tree runtime failure", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const stores = new Repositories(database);
    stores.upsertRepository(repository);
    const job = stores.recordCiAndEnqueue(repository.id, 1, head, "PASSED", undefined, {
      baseSha: base,
      reviewConfigId: config,
      ciFingerprint: digest,
      observedDescriptionDigest: digest,
      projectionDigest: digest,
    });
    if (!job) throw new Error("expected native tree review job");
    expect(
      await runOneReview(stores, async () => ({
        verdict: "OWNER_CONFIRMATION_REQUIRED",
        detail: { phase: "controller", code: "native_tree_runtime_failure" },
        completion: {
          kind: "retryable_lane_runtime_failure",
          code: "native_tree_runtime_failure",
          detail: { phase: "controller", code: "native_tree_runtime_failure" },
          retry: "controller",
          phase: "controller",
        },
      })),
    ).toBeTrue();
    expect(
      database.sqlite
        .query<{ state: string; error: string | null }, [string]>("SELECT state, error FROM review_jobs WHERE id = ?")
        .get(job.id),
    ).toEqual({ state: "FAILED", error: "native_tree_runtime_failure" });
    expect(stores.claimNextReviewJob()).toBeNull();
  } finally {
    database.close();
  }
});

test("native launcher fails closed before spawning on exact-head mismatch", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const stores = new Repositories(database);
    stores.upsertRepository(repository);
    const tree = stores.admitReviewAgentTreeV2({
      repositoryId: repository.id,
      pullRequestNumber: 1,
      headSha: head,
      baseSha: base,
      presetId: "preset",
      reviewConfigId: config,
      engineDigest: engine(stores),
      snapshotDigest: digest,
    });
    let modelStreams = 0;
    const modelTransport = {
      preset: "preset",
      stream: async function* () {
        modelStreams += 1;
        yield null;
      },
    };
    await expect(
      runGjcProductionTree({
        repositories: stores,
        tree,
        snapshot: snapshot(),
        worktreePath: "/missing-worktree",
        factsPath: "/missing-facts",
        statePath: "/missing-state",
        workerPath: "/missing-worker",
        bwrapPath: "/missing-bwrap",
        modelTransport,
        evidenceEpoch: digest,
      }),
    ).rejects.toThrow(/exact-head identity mismatch/);
    expect(modelStreams).toBe(0);
  } finally {
    database.close();
  }
});
