import { expect, test } from "bun:test";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import { runOneReview } from "../src/workers/scheduler.js";
import { nativeReviewTreeActionKey, reviewTreeAuthorityDigestV2 } from "../src/storage/repository-types.js";
import { runGjcProductionTree } from "../src/runtime/gjc-production-tree-launcher.js";
import { createReviewFactSnapshotV1 } from "../src/runtime/gjc-lane-broker.js";

const repository = { id: "native-tree-repo", provider: "github" as const, externalId: "acme/native-tree", owner: "acme", name: "native-tree", defaultBranch: "main" };
const head = "a".repeat(40);
const base = "b".repeat(40);
const config = "c".repeat(64);
const digest = "d".repeat(64);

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

test("native publication action keys remain evidence-epoch scoped", () => {
  expect(nativeReviewTreeActionKey("APPROVED", digest)).toBe(`publish:APPROVED:${digest}`);
  expect(nativeReviewTreeActionKey("CHANGES_REQUESTED")).toBe("publish:CHANGES_REQUESTED");
});

test("native tree authority digest is stable across casing and replay", () => {
  const input = { repositoryId: repository.id, pullRequestNumber: 1, headSha: head, baseSha: base, presetId: "preset", reviewConfigId: config, policyDigest: digest, snapshotDigest: digest };
  expect(reviewTreeAuthorityDigestV2(input)).toBe(reviewTreeAuthorityDigestV2({ ...input, headSha: head.toUpperCase(), baseSha: base.toUpperCase(), policyDigest: digest.toUpperCase(), snapshotDigest: digest.toUpperCase() }));
});

test("OWNER_CONFIRMATION_REQUIRED never requeues a native tree runtime failure", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const stores = new Repositories(database);
    stores.upsertRepository(repository);
    const job = stores.recordCiAndEnqueue(repository.id, 1, head, "PASSED", undefined, { baseSha: base, reviewConfigId: config, ciFingerprint: digest, observedDescriptionDigest: digest, projectionDigest: digest });
    if (!job) throw new Error("expected native tree review job");
    expect(await runOneReview(stores, async () => ({
      verdict: "OWNER_CONFIRMATION_REQUIRED",
      detail: { phase: "controller", code: "native_tree_runtime_failure" },
      completion: { kind: "retryable_lane_runtime_failure", code: "native_tree_runtime_failure", detail: { phase: "controller", code: "native_tree_runtime_failure" }, retry: "controller", phase: "controller" },
    }))).toBeTrue();
    expect(database.sqlite.query<{ state: string; error: string | null }, [string]>("SELECT state, error FROM review_jobs WHERE id = ?").get(job.id)).toEqual({ state: "FAILED", error: "native_tree_runtime_failure" });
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
    const tree = stores.admitReviewAgentTreeV2({ repositoryId: repository.id, pullRequestNumber: 1, headSha: head, baseSha: base, presetId: "preset", reviewConfigId: config, snapshotDigest: digest });
    const modelTransport = { preset: "preset", stream: async function* () { yield null; } };
    await expect(runGjcProductionTree({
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
    })).rejects.toThrow(/exact-head identity mismatch/);
  } finally {
    database.close();
  }
});
