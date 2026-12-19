import { expect, test } from "bun:test";

import { canonicalizeJson, sha256Hex } from "../src/contracts/canonical.js";
import type { GhGateway } from "../src/github-user/gh-gateway.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories, type ReviewJob } from "../src/storage/repositories.js";
import {
  assertReviewCompletion,
  type CheckoutPolicyBlock,
  type CheckoutPolicyNoticePublisher,
  makeDescriptionSnapshotKey,
  type ReviewCompletion,
} from "../src/storage/repository-types.js";
import { persistCiObservationSnapshot, processCiObservation } from "../src/workers/ci-gate.js";
import { type PublicationDependencies, publishReview } from "../src/workers/publication.js";
import { runOneReview } from "../src/workers/scheduler.js";
import { ciProof } from "./fixtures/ci-rollup.js";
import { markLocalReady } from "./fixtures/compute-environment.js";
import { seedRepositories } from "./fixtures/repositories.js";

const headSha = "a".repeat(40);
const baseSha = "b".repeat(40);
const requestEpoch = "2026-08-25T00:00:00.000Z";
const description = createDescriptionObservationV1({ title: "Review", body: "Review body" });
const pr = { owner: "acme", repo: "widget", number: 7, headSha };
const publicationIdentity = (repositoryId: string) => ({
  snapshotKey: makeDescriptionSnapshotKey({
    repositoryId,
    pullRequestNumber: pr.number,
    headSha,
    baseSha,
    observedDescriptionDigest: description.observedDescriptionDigest,
  }),
  observedDescriptionDigest: description.observedDescriptionDigest,
  projectionDigest: description.projection.projectionDigest,
});

function sealedObservation(repositories: Repositories, status: "PENDING" | "PASSED", sourceUrl?: string) {
  const repository = repositories.getRepository("repo-1")!;
  const proof =
    status === "PENDING"
      ? ciProof("PENDING", "NO_EVIDENCE")
      : repository.requirePassedCi === false
        ? {}
        : ciProof("SUCCESS", "SATISFIED");
  repositories.upsertReviewRequest({
    requestAuthority: "assignment",
    repositoryId: "repo-1",
    pullRequestNumber: 7,
    headSha,
    source: "poll",
    requestedAt: requestEpoch,
    requestEpoch,
  });
  repositories.insertOrGetReviewDescriptionSnapshot({
    repositoryId: "repo-1",
    pullRequestNumber: 7,
    headSha,
    baseSha,
    observedDescriptionDigest: description.observedDescriptionDigest,
    projectionDigest: description.projection.projectionDigest,
    projection: description.projection,
  });
  return {
    repositoryId: "repo-1",
    pullRequestNumber: 7,
    headSha,
    status,
    reviewRequestAt: requestEpoch,
    ciFingerprint: sha256Hex(canonicalizeJson({ headSha: headSha.toLowerCase(), status, running: false })),
    baseSha,
    reviewConfigId: repositories.getRepository("repo-1")!.reviewConfigId!,
    policyDigest: repositories.getRepository("repo-1")!.policyDigest!,
    snapshotKey: makeDescriptionSnapshotKey({
      repositoryId: "repo-1",
      pullRequestNumber: 7,
      headSha,
      baseSha,
      observedDescriptionDigest: description.observedDescriptionDigest,
    }),
    observedDescriptionDigest: description.observedDescriptionDigest,
    projectionDigest: description.projection.projectionDigest,
    intentProjection: description.projection,
    ...proof,
    displayCiObservedAt: new Date().toISOString(),
    displayCiLifetimeMs: 60_000,
    ...(sourceUrl === undefined ? {} : { sourceUrl }),
  };
}
const checkoutPolicyBlock = {
  schemaVersion: 1,
  checkoutPolicyDigest: sha256Hex(
    canonicalizeJson({ version: 1, directory: ".gjc", allowedDirectEntries: ["agents"] }),
  ),
  blockedInputsDigest: sha256Hex(canonicalizeJson(["evidence"])),
  paths: [".gjc/evidence"],
  omittedPathCount: 0,
} as const satisfies CheckoutPolicyBlock;
const blockedCompletion = {
  kind: "blocked",
  code: "checkout_policy_blocked",
  retry: "none",
  phase: "controller",
  detail: { phase: "controller", code: "checkout_policy_blocked" },
  checkoutPolicyBlock,
} as const satisfies ReviewCompletion;

const checkoutPolicyNoticePublisher: CheckoutPolicyNoticePublisher = {
  publisherUserId: "101",
  publisherHost: "github.com",
  publisherLogin: "RenamedReviewer",
};

function blockedSchedulerFixture() {
  const job: ReviewJob = {
    id: "publisher-job",
    repositoryId: "repo-1",
    pullRequestNumber: 7,
    headSha,
    baseSha,
    reviewConfigId: "d".repeat(64),
    state: "RUNNING",
    priority: 0,
    requestedAt: requestEpoch,
    requestEpoch,
    evidenceEpoch: "e".repeat(64),
    policyDigest: "f".repeat(64),
    ciFingerprint: "c".repeat(64),
    claimToken: "publisher-claim",
  };
  if (!job.evidenceEpoch || !job.requestEpoch || !job.ciFingerprint || !job.policyDigest)
    throw new Error("blocked scheduler fixture requires complete admitted authority");
  const completion: ReviewCompletion = {
    ...blockedCompletion,
    evidenceEpoch: job.evidenceEpoch,
    requestEpoch: job.requestEpoch,
    ciFingerprint: job.ciFingerprint,
    policyDigest: job.policyDigest,
  };
  const blocks: unknown[][] = [];
  let live = true;
  const repositories = {
    claimNextReviewJob: () => job,
    hasLiveReviewClaim: () => live,
    settleReviewExecution: (jobId: string, claimToken: string, settle: () => void) => {
      if (live && jobId === job.id && claimToken === job.claimToken) settle();
    },
    blockReviewJob: (...args: unknown[]) => {
      blocks.push(args);
    },
    failReviewJob: () => {
      throw new Error("blocked execution must not use failure completion");
    },
    cancelReviewJob: () => {
      throw new Error("blocked execution must not use generic cancellation");
    },
    completeReviewJob: () => {
      throw new Error("blocked execution must not complete a code review");
    },
    appendAudit: () => {
      throw new Error("scheduler must leave notice admission and audit to blockReviewJob");
    },
  } as unknown as Repositories;
  return {
    job,
    completion,
    repositories,
    blocks,
    loseClaim: () => {
      live = false;
    },
  };
}

test("checkout policy publisher scheduler forwards host pins as the fourth block argument without polluting completion", async () => {
  const fixture = blockedSchedulerFixture();
  const execution = {
    detail: fixture.completion.detail,
    completion: fixture.completion,
    checkoutPolicyNoticePublisher,
  };
  expect(await runOneReview(fixture.repositories, async () => execution)).toBeTrue();
  expect(fixture.blocks).toEqual([
    [fixture.job.id, fixture.job.claimToken, fixture.completion, checkoutPolicyNoticePublisher],
  ]);
  expect(fixture.blocks[0]![2]).toBe(fixture.completion);
  expect(fixture.blocks[0]![3]).toBe(checkoutPolicyNoticePublisher);
  expect(fixture.completion).not.toHaveProperty("checkoutPolicyNoticePublisher");
  expect(fixture.completion.detail).toEqual({ phase: "controller", code: "checkout_policy_blocked" });
});

test("checkout policy publisher scheduler preserves optional backend pins for an unproven producer", async () => {
  const fixture = blockedSchedulerFixture();
  expect(
    await runOneReview(fixture.repositories, async () => ({
      detail: fixture.completion.detail,
      completion: fixture.completion,
    })),
  ).toBeTrue();
  expect(fixture.blocks).toHaveLength(1);
  expect(fixture.blocks[0]!.slice(0, 3)).toEqual([fixture.job.id, fixture.job.claimToken, fixture.completion]);
  expect(fixture.blocks[0]![3]).toBeUndefined();
});

test("checkout policy publisher scheduler cannot forward pins after the execution loses its live claim", async () => {
  const fixture = blockedSchedulerFixture();
  expect(
    await runOneReview(fixture.repositories, async () => {
      fixture.loseClaim();
      return {
        detail: fixture.completion.detail,
        completion: fixture.completion,
        checkoutPolicyNoticePublisher,
      };
    }),
  ).toBeTrue();
  expect(fixture.blocks).toEqual([]);
});

// Exercise the runtime validator with deliberately malformed inputs.
function assertCompletionInput(value: unknown): void {
  assertReviewCompletion(value as Parameters<typeof assertReviewCompletion>[0]);
}

test("checkout policy completion accepts only a valid terminal controller block without a verdict", () => {
  expect(() => assertReviewCompletion(blockedCompletion)).not.toThrow();
  expect(() => assertReviewCompletion({ ...blockedCompletion, detail: {} })).not.toThrow();
  expect(() =>
    assertReviewCompletion({
      ...blockedCompletion,
      checkoutPolicyBlock: { ...checkoutPolicyBlock, paths: [], omittedPathCount: 3 },
    }),
  ).not.toThrow();
});

test.each([
  ["wrong code", { code: "runtime_failure" }],
  ["completed code", { code: "publication_confirmed" }],
  ["defer retry", { retry: "defer" }],
  ["controller retry", { retry: "controller" }],
  ["publication retry", { retry: "publication" }],
  ["agent phase", { phase: "agent" }],
  ["publication phase", { phase: "publication" }],
  ["reconciliation phase", { phase: "reconciliation" }],
  ["admission phase", { phase: "admission" }],
  ["operator phase", { phase: "operator" }],
  ["defer timestamp", { retryNotBefore: "2026-12-03T00:00:00.000Z" }],
  ["null detail", { detail: null }],
  ["array detail", { detail: [] }],
  ["string detail", { detail: "blocked" }],
  ["contradictory detail phase", { detail: { phase: "publication" } }],
  ["contradictory detail code", { detail: { code: "publication_confirmed" } }],
  ["verdict detail", { detail: { verdict: "APPROVED" } }],
  ["analysis detail", { detail: { analysis: { findings: [] } } }],
  ["synthesis detail", { detail: { acceptedSynthesisDigest: "a".repeat(64) } }],
  ["source detail", { detail: { sourceSnapshotDigest: "b".repeat(64) } }],
  ["defer detail", { detail: { retryNotBefore: "2026-12-03T00:00:00.000Z" } }],
  ["publication detail", { detail: { publication: { reviewId: 7 } } }],
  ["publication target detail", { detail: { publicationTarget: "pr_comment" } }],
  ["published review detail", { detail: { reviewId: 7, reviewState: "COMMENTED" } }],
] as const)("checkout policy completion rejects contradictory disposition: %s", (_name, patch) => {
  expect(() => assertCompletionInput({ ...blockedCompletion, ...patch })).toThrow(TypeError);
});

test.each([
  ["missing payload", undefined],
  ["null payload", null],
  ["array payload", []],
  ["string payload", "blocked"],
  ["missing schema", { ...checkoutPolicyBlock, schemaVersion: undefined }],
  ["wrong schema", { ...checkoutPolicyBlock, schemaVersion: 2 }],
  ["missing policy digest", { ...checkoutPolicyBlock, checkoutPolicyDigest: undefined }],
  ["short policy digest", { ...checkoutPolicyBlock, checkoutPolicyDigest: "a".repeat(63) }],
  ["uppercase policy digest", { ...checkoutPolicyBlock, checkoutPolicyDigest: "A".repeat(64) }],
  ["missing input digest", { ...checkoutPolicyBlock, blockedInputsDigest: undefined }],
  ["invalid input digest", { ...checkoutPolicyBlock, blockedInputsDigest: "z".repeat(64) }],
  ["long input digest", { ...checkoutPolicyBlock, blockedInputsDigest: "a".repeat(65) }],
  ["missing paths", { ...checkoutPolicyBlock, paths: undefined }],
  ["nonarray paths", { ...checkoutPolicyBlock, paths: ".gjc/evidence" }],
  ["nonstring path", { ...checkoutPolicyBlock, paths: [7] }],
  ["absolute path", { ...checkoutPolicyBlock, paths: ["/private/checkouts/.gjc/evidence"] }],
  ["home path", { ...checkoutPolicyBlock, paths: ["~/.gjc/evidence"] }],
  ["drive path", { ...checkoutPolicyBlock, paths: ["C:\\checkout\\.gjc\\evidence"] }],
  ["traversal path", { ...checkoutPolicyBlock, paths: [".gjc/../private"] }],
  ["backslash path", { ...checkoutPolicyBlock, paths: [".gjc/..\\private"] }],
  ["encoded path", { ...checkoutPolicyBlock, paths: [".gjc/%2fprivate"] }],
  ["control path", { ...checkoutPolicyBlock, paths: [".gjc/bad\nname"] }],
  ["markup path", { ...checkoutPolicyBlock, paths: [".gjc/<script>"] }],
  ["credential path", { ...checkoutPolicyBlock, paths: [`.gjc/ghp_${"s".repeat(36)}`] }],
  ["oversized path", { ...checkoutPolicyBlock, paths: [`.gjc/${"a".repeat(156)}`] }],
  ["too many paths", { ...checkoutPolicyBlock, paths: Array.from({ length: 9 }, (_, i) => `.gjc/item-${i}`) }],
  ["duplicate paths", { ...checkoutPolicyBlock, paths: [".gjc/evidence", ".gjc/evidence"] }],
  ["missing omitted count", { ...checkoutPolicyBlock, omittedPathCount: undefined }],
  ["negative omitted count", { ...checkoutPolicyBlock, omittedPathCount: -1 }],
  ["fractional omitted count", { ...checkoutPolicyBlock, omittedPathCount: 0.5 }],
  ["unsafe omitted count", { ...checkoutPolicyBlock, omittedPathCount: Number.MAX_SAFE_INTEGER + 1 }],
  ["nonfinite omitted count", { ...checkoutPolicyBlock, omittedPathCount: Number.NaN }],
  ["no blocked inputs", { ...checkoutPolicyBlock, paths: [], omittedPathCount: 0 }],
] as const)("checkout policy completion rejects invalid block payload: %s", (_name, payload) => {
  expect(() => assertCompletionInput({ ...blockedCompletion, checkoutPolicyBlock: payload })).toThrow(TypeError);
});

const nonblockedCompletions = [
  { kind: "completed_publication", code: "publication_confirmed", retry: "none", phase: "publication" },
  { kind: "review_submitted", code: "gjc_formal_review_submitted", retry: "none", phase: "agent" },
  { kind: "stale_head", code: "head_changed", retry: "none", phase: "controller" },
  { kind: "stale_base", code: "base_changed", retry: "none", phase: "controller" },
  { kind: "stale_request", code: "request_not_active", retry: "none", phase: "controller" },
  { kind: "stale_policy", code: "controller_policy_changed", retry: "none", phase: "controller" },
  { kind: "review_request_removed", code: "review_request_removed", retry: "none", phase: "controller" },
  { kind: "runtime_failure", code: "runtime_failure", retry: "none", phase: "agent" },
  { kind: "retryable_lane_runtime_failure", code: "runtime_failure", retry: "controller", phase: "agent" },
  { kind: "lane_exhausted", code: "controller_lanes_exhausted", retry: "none", phase: "controller" },
  { kind: "publication_reconciliation", code: "publication_ambiguous", retry: "publication", phase: "reconciliation" },
  { kind: "publication_duplicate", code: "publication_duplicate_active", retry: "publication", phase: "publication" },
  { kind: "claim_cancelled", code: "claim_cancelled", retry: "none", phase: "operator" },
  { kind: "operator_stopped", code: "operator_stopped", retry: "none", phase: "operator" },
] as const;

for (const completion of nonblockedCompletions) {
  test(`checkout policy payload is forbidden on nonblocked ${completion.kind}`, () => {
    expect(() => assertCompletionInput({ ...completion, detail: {} })).not.toThrow();
    expect(() => assertCompletionInput({ ...completion, detail: {}, checkoutPolicyBlock })).toThrow(TypeError);
  });
}

const contradictoryNonblockedCompletions = [
  { kind: "completed_publication", code: "publication_confirmed", retry: "controller", phase: "publication" },
  { kind: "review_submitted", code: "gjc_formal_review_submitted", retry: "defer", phase: "agent" },
  { kind: "stale_head", code: "head_changed", retry: "controller", phase: "controller" },
  { kind: "publication_reconciliation", code: "publication_ambiguous", retry: "none", phase: "reconciliation" },
  { kind: "lane_exhausted", code: "controller_lanes_exhausted", retry: "defer", phase: "controller" },
  { kind: "claim_cancelled", code: "claim_cancelled", retry: "controller", phase: "operator" },
] as const;
for (const completion of contradictoryNonblockedCompletions) {
  test(`nonblocked disposition validation stays strict for ${completion.kind}`, () => {
    expect(() => assertCompletionInput({ ...completion, detail: {} })).toThrow(TypeError);
  });
}

test("an incomplete v2 identity fails closed before GitHub mutation", async () => {
  const repositoryCalls: string[] = [];
  const repositories = {
    reserveAction: () => {
      repositoryCalls.push("reserve");
      return true;
    },
    releaseActionReservation: () => repositoryCalls.push("release"),
    completeActionReservation: () => repositoryCalls.push("complete"),
    appendAudit: () => repositoryCalls.push("audit"),
  } as unknown as Repositories;
  const gateway: GhGateway = {
    verifyUser: async () => ({ id: "123", login: "owner" }),
    getPullRequest: async () => {
      throw new Error("must not read PR");
    },
    getPullRequestChecks: async () => {
      throw new Error("must not read checks");
    },
    run: async () => {
      throw new Error("must not publish");
    },
  };
  expect(
    await publishReview("CHANGES_REQUESTED", {
      repositories,
      repositoryId: "repo",
      gateway,
      isCurrent: async () => false,
      pr,
      baseSha,
      descriptionIdentity: publicationIdentity("repo"),
      body: "body",
    } as unknown as PublicationDependencies),
  ).toMatchObject({ kind: "stale", code: "publication_authority_mismatch" });
  expect(repositoryCalls).toEqual([]);
});
test("publication rejects a missing v2 target verifier before any currentness retry", async () => {
  const calls: string[] = [];
  const repositories = {
    reserveAction: () => {
      calls.push("reserve");
      return true;
    },
    releaseActionReservation: () => calls.push("release"),
    heartbeatActionReservation: () => calls.push("heartbeat"),
    completeActionReservation: () => calls.push("complete"),
    markActionAmbiguous: () => calls.push("ambiguous"),
  } as unknown as Repositories;
  const gateway: GhGateway = {
    verifyUser: async () => ({ id: "123", login: "owner" }),
    getPullRequest: async () => {
      throw new Error("must not read PR");
    },
    getPullRequestChecks: async () => {
      throw new Error("must not read checks");
    },
    run: async () => ({ exitCode: 0, stdout: "[]", stderr: "" }),
  };
  let checks = 0;

  expect(
    await publishReview("APPROVED", {
      repositories,
      repositoryId: "repo",
      gateway,
      pr,
      baseSha,
      descriptionIdentity: publicationIdentity("repo"),
      body: "body\n<!-- parang:test:APPROVED -->",
      isCurrent: async () => ++checks === 1,
    } as unknown as PublicationDependencies),
  ).toMatchObject({ kind: "stale", code: "publication_authority_mismatch" });
  expect(calls).toEqual([]);
});
test("CI polling persists PENDING before scheduling exactly one PASSED current-head review", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    seedRepositories(repositories, [
      {
        id: "repo-1",
        provider: "github",
        externalId: "123",
        owner: "acme",
        name: "widget",
        defaultBranch: "main",
        enabled: true,
        requirePassedCi: true,
      },
    ]);

    expect(processCiObservation(repositories, sealedObservation(repositories, "PENDING")).job).toBeNull();
    markLocalReady(repositories);
    expect(repositories.claimNextReviewJob()).toBeNull();
    const scheduled = processCiObservation(repositories, sealedObservation(repositories, "PASSED")).job;
    expect(scheduled).toMatchObject({ repositoryId: "repo-1", pullRequestNumber: 7, headSha, state: "QUEUED" });
    expect(processCiObservation(repositories, sealedObservation(repositories, "PASSED")).job?.id).toBe(scheduled?.id);
  } finally {
    database.close();
  }
});
test("an unposted owner-confirmation verdict fails its durable job for explicit retry", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    seedRepositories(repositories, [
      {
        id: "repo-1",
        provider: "github",
        externalId: "123",
        owner: "acme",
        name: "widget",
        defaultBranch: "main",
        enabled: true,
        requirePassedCi: true,
      },
    ]);
    const job = processCiObservation(repositories, sealedObservation(repositories, "PASSED")).job!;

    markLocalReady(repositories);
    expect(
      await runOneReview(repositories, async () => ({
        verdict: "OWNER_CONFIRMATION_REQUIRED",
        detail: { reason: "stale_head" },
      })),
    ).toBeTrue();
    expect(
      database.sqlite
        .query<{ state: string; error: string | null }, [string]>("SELECT state, error FROM review_jobs WHERE id = ?")
        .get(job.id),
    ).toEqual({ state: "FAILED", error: "owner_confirmation_required" });
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally {
    database.close();
  }
});
test("untyped review failures are terminal because lane retry is tree-local", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    seedRepositories(repositories, [
      {
        id: "repo-1",
        provider: "github",
        externalId: "123",
        owner: "acme",
        name: "widget",
        defaultBranch: "main",
        enabled: true,
        requirePassedCi: true,
      },
    ]);
    const job = processCiObservation(repositories, sealedObservation(repositories, "PASSED")).job!;
    const failureMessage = `transient review failure\n${"x".repeat(2_000)}`;
    const fail = async () => {
      throw new Error(failureMessage);
    };

    markLocalReady(repositories);
    await expect(runOneReview(repositories, fail)).rejects.toThrow("transient review failure");
    expect(
      database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(job.id)
        ?.state,
    ).toBe("FAILED");
    expect(
      database.sqlite
        .query<{ count: number }, []>(
          "SELECT COUNT(*) AS count FROM audit_log WHERE event_type = 'review.runtime_failure'",
        )
        .get()?.count,
    ).toBe(1);
    expect(
      database.sqlite
        .query<{ count: number }, []>("SELECT COUNT(*) AS count FROM outbox WHERE topic = 'review.failed'")
        .get()?.count,
    ).toBe(0);
    expect(await runOneReview(repositories, fail)).toBeFalse();
    expect(processCiObservation(repositories, sealedObservation(repositories, "PASSED")).job?.state).toBe("FAILED");
    expect(
      database.sqlite
        .query<{ count: number }, []>(
          "SELECT COUNT(*) AS count FROM audit_log WHERE event_type = 'review.runtime_failure'",
        )
        .get()?.count,
    ).toBe(1);
    expect(
      database.sqlite
        .query<{ count: number }, []>("SELECT COUNT(*) AS count FROM outbox WHERE topic = 'review.failed'")
        .get()?.count,
    ).toBe(0);
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally {
    database.close();
  }
});
test("a submitted GJC review completes the job without inventing a verdict", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    seedRepositories(repositories, [
      {
        id: "repo-1",
        provider: "github",
        externalId: "123",
        owner: "acme",
        name: "widget",
        defaultBranch: "main",
        enabled: true,
        requirePassedCi: false,
      },
    ]);
    const job = processCiObservation(repositories, sealedObservation(repositories, "PASSED")).job!;
    const completion = {
      kind: "review_submitted",
      code: "gjc_formal_review_submitted",
      detail: { phase: "agent", code: "gjc_formal_review_submitted" },
      retry: "none",
      phase: "agent",
    } as const;
    markLocalReady(repositories);
    expect(
      await runOneReview(repositories, async () => ({
        detail: completion.detail,
        completion,
      })),
    ).toBeTrue();
    expect(
      database.sqlite
        .query<{ state: string; completion_code: string | null }, [string]>(
          "SELECT state, completion_code FROM review_jobs WHERE id = ?",
        )
        .get(job.id),
    ).toEqual({ state: "COMPLETED", completion_code: "gjc_formal_review_submitted" });
    expect(
      database.sqlite
        .query<{ state: string; verdict: string | null }, [string]>(
          "SELECT state, verdict FROM review_runs WHERE job_id = ?",
        )
        .get(job.id),
    ).toEqual({ state: "COMPLETED", verdict: null });
    for (const status of ["PENDING", "PASSED"] as const) {
      const next = processCiObservation(repositories, {
        ...sealedObservation(repositories, status),
        ciFingerprint: "f".repeat(64),
      }).job;
      expect(next?.state).toBe("COMPLETED");
      expect(repositories.claimNextReviewJob()).toBeNull();
    }
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally {
    database.close();
  }
});
test("aborted review generation becomes terminally cancelled without retry", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    seedRepositories(repositories, [
      {
        id: "repo-1",
        provider: "github",
        externalId: "123",
        owner: "acme",
        name: "widget",
        defaultBranch: "main",
        enabled: true,
        requirePassedCi: true,
      },
    ]);
    const job = processCiObservation(repositories, sealedObservation(repositories, "PASSED")).job!;
    markLocalReady(repositories);
    await expect(
      runOneReview(repositories, async () => {
        throw new DOMException("cancelled", "AbortError");
      }),
    ).resolves.toBeTrue();
    expect(
      database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(job.id)
        ?.state,
    ).toBe("CANCELLED");
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally {
    database.close();
  }
});

test("only an exact-head formal review can settle queued work", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    seedRepositories(repositories, [
      {
        id: "repo-1",
        provider: "github",
        externalId: "123",
        owner: "acme",
        name: "widget",
        defaultBranch: "main",
        enabled: true,
        requirePassedCi: false,
      },
    ]);
    const job = processCiObservation(repositories, sealedObservation(repositories, "PASSED")).job!;
    for (const review of [
      { headSha: "f".repeat(40), reviewState: "APPROVED" as const },
      { headSha, reviewState: "COMMENTED" as const },
    ]) {
      repositories.recordCompletedReviewSnapshot({
        repositoryId: "repo-1",
        pullRequestNumber: 7,
        ...review,
        status: "RESOLVED",
        submittedAt: new Date().toISOString(),
      });
      expect(repositories.listOpenReviewRequests("repo-1")).toHaveLength(1);
      expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id = ?").get(job.id)).toEqual({
        state: "QUEUED",
      });
    }
    repositories.clearReviewRequest("repo-1", 7, "verified removal", headSha);
    // A cleared request projection is visibility-only: already admitted work
    // stays claimable until positive lifecycle evidence cancels it.
    markLocalReady(repositories);
    expect(repositories.claimNextReviewJob()).toMatchObject({ id: job.id, state: "RUNNING" });
  } finally {
    database.close();
  }
});
test.each([true, false])("CI approval waiting does not change admission when CI is required=%s", (requirePassedCi) => {
  const outcomes = [false, true].map((ciApprovalWaiting) => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      seedRepositories(repositories, [
        {
          id: "repo-1",
          provider: "github",
          externalId: "123",
          owner: "acme",
          name: "widget",
          defaultBranch: "main",
          enabled: true,
          requirePassedCi,
        },
      ]);
      const headRead = repositories.captureDashboardHeadRead("repo-1", 7);
      expect(repositories.commitDashboardHeadRead("repo-1", 7, headRead, headSha)).toBeTrue();
      const pending = processCiObservation(repositories, {
        ...sealedObservation(repositories, "PENDING"),
        ...(ciApprovalWaiting ? { ciApprovalWaiting: true as const } : {}),
      }).job;
      const stored = database.sqlite
        .query<{ ci_approval_waiting: number }, []>(
          "SELECT ci_approval_waiting FROM ci_snapshots ORDER BY rowid DESC LIMIT 1",
        )
        .get();
      if (requirePassedCi) expect(stored).toEqual({ ci_approval_waiting: ciApprovalWaiting ? 1 : 0 });
      else {
        // Optional automatic reviews admit on PR authority, not a synthetic CI row.
        expect(stored).toBeNull();
        expect(pending?.state).toBe("QUEUED");
      }
      const pendingCards = repositories.dashboardStatus().cards ?? [];
      const passed = processCiObservation(repositories, sealedObservation(repositories, "PASSED")).job;
      markLocalReady(repositories);
      return {
        pending: pending === null ? null : { state: pending.state, ciFingerprint: pending.ciFingerprint },
        pendingCards: pendingCards.map((card) => ({ kind: card.kind, lane: card.lane, tag: card.tag })),
        passed: passed === null ? null : { state: passed.state, ciFingerprint: passed.ciFingerprint },
        claimed: repositories.claimNextReviewJob()?.state ?? null,
      };
    } finally {
      database.close();
    }
  });
  const [plain, approvalWaiting] = outcomes;
  expect(approvalWaiting).toEqual({
    ...plain!,
    pendingCards: plain!.pendingCards.map((card) =>
      card.tag === "REVIEW REQUESTED" ? { ...card, lane: "Inactive", tag: "CI APPROVAL WAITING" } : card,
    ),
  });
  expect(plain!.passed?.state).toBe("QUEUED");
  expect(plain!.claimed).toBe("RUNNING");
  if (requirePassedCi) {
    expect(plain!.pending).toBeNull();
    expect(approvalWaiting!.pendingCards).toEqual([
      { kind: "REQUESTED_AWAITING_CI", lane: "Inactive", tag: "CI APPROVAL WAITING" },
    ]);
  }
});
test("a CI snapshot persisted without admission keeps the approval flag", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    seedRepositories(repositories, [
      {
        id: "repo-1",
        provider: "github",
        externalId: "123",
        owner: "acme",
        name: "widget",
        defaultBranch: "main",
        enabled: true,
        requirePassedCi: true,
      },
    ]);
    const flag = () =>
      database.sqlite
        .query<{ ci_approval_waiting: number }, []>(
          "SELECT ci_approval_waiting FROM ci_snapshots ORDER BY rowid DESC LIMIT 1",
        )
        .get()?.ci_approval_waiting;
    const observation = sealedObservation(repositories, "PENDING");
    expect(persistCiObservationSnapshot(repositories, { ...observation, ciApprovalWaiting: true })).toBeString();
    expect(flag()).toBe(1);
    const cursor = repositories.captureCiObservationCursor("repo-1", 7);
    expect(
      persistCiObservationSnapshot(repositories, { ...observation, ciSnapshotCursor: cursor, ciApprovalWaiting: true }),
    ).toBeString();
    expect(flag()).toBe(1);
    expect(persistCiObservationSnapshot(repositories, observation)).toBeString();
    expect(flag()).toBe(0);
  } finally {
    database.close();
  }
});
test("CI observations retain the exact-head source artifact before scheduling", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    seedRepositories(repositories, [
      {
        id: "repo-1",
        provider: "github",
        externalId: "123",
        owner: "acme",
        name: "widget",
        defaultBranch: "main",
        enabled: true,
        requirePassedCi: true,
      },
    ]);
    const sourceUrl = "https://ci.example.test/runs/42";
    processCiObservation(repositories, sealedObservation(repositories, "PASSED", sourceUrl)).job;

    expect(
      database.sqlite
        .query<{ head_sha: string; source_url: string | null }, [string, number]>(
          "SELECT head_sha, source_url FROM ci_snapshots WHERE repository_id = ? AND pull_request_number = ?",
        )
        .get("repo-1", 7),
    ).toEqual({ head_sha: headSha, source_url: sourceUrl });
  } finally {
    database.close();
  }
});
