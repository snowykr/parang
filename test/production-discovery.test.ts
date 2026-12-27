import { expect, setSystemTime, test } from "bun:test";
import { type ControlPlaneRuntime, dispatchDaemonWebhook, startDaemonLifecycle } from "../src/cli/daemon/lifecycle.js";
import type { GhGateway, PullRequestData, PullRequestReview } from "../src/github-user/gh-gateway.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { renderFormalReview } from "../src/review/renderer.js";
import { gjcReviewPolicyDigest } from "../src/runtime/gjc-review-session.js";
import { createProductionControlRuntime } from "../src/runtime/production.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories, type RepositoryInput, type ReviewJob } from "../src/storage/repositories.js";
import type { CompletedReviewObservation } from "../src/storage/repository-types.js";
import { ciRollupChecks } from "./fixtures/ci-rollup.js";
import { markLocalReady } from "./fixtures/compute-environment.js";

const headSha = "a".repeat(40);
const baseSha = "b".repeat(40);
const reviewConfigId = "c".repeat(64);

const repository = {
  id: "repo-1",
  provider: "github" as const,
  externalId: "acme/widget",
  owner: "acme",
  name: "widget",
  defaultBranch: "main",
  enabled: true,
  reviewConfigId,
  policyDigest: gjcReviewPolicyDigest(),
  requirePassedCi: false,
};

const pullRequest: PullRequestData = {
  number: 7,
  headRefOid: headSha,
  baseRefOid: baseSha,
  baseRefName: "main",
  title: "Review fixture",
  body: "Review body",
  authorLogin: "contributor",
  requestedReviewers: ["reviewer"],
  state: "OPEN",
  isDraft: false,
  mergeable: "MERGEABLE",
};

function canonicalCommentBody(reviewedHeadSha: string): string {
  return renderFormalReview({
    verdict: "APPROVED",
    summary: "Read-only analysis completed.",
    findings: [],
    verification: ["Inspected admitted revisions."],
    limitations: [],
    axisCoverage: {
      A1: "Inspected",
      A2: "Inspected",
      A3: "Inspected",
      A4: "Inspected",
      A5: "Inspected",
      A6: "Inspected",
    },
    axisVerdicts: {
      A1: "APPROVED",
      A2: "APPROVED",
      A3: "APPROVED",
      A4: "APPROVED",
      A5: "APPROVED",
      A6: "APPROVED",
    },
    reviewedHeadSha,
    baseSha,
    evidenceDigest: "e".repeat(64),
    marker: `<!-- parang:pub.v2:${"c".repeat(64)} -->`,
  });
}

function admitNativeJob(repositories: Repositories, configured: RepositoryInput): ReviewJob {
  repositories.upsertRepository({ ...configured, githubHost: "github.com" });
  const description = createDescriptionObservationV1({
    title: pullRequest.title ?? "",
    body: pullRequest.body ?? "",
  });
  repositories.insertOrGetReviewDescriptionSnapshot({
    repositoryId: configured.id,
    pullRequestNumber: pullRequest.number,
    headSha,
    baseSha,
    observedDescriptionDigest: description.observedDescriptionDigest,
    projectionDigest: description.projection.projectionDigest,
    projection: description.projection,
  });
  repositories.recordCiSnapshot(configured.id, pullRequest.number, headSha, "PASSED");
  const queued = repositories.enqueueReviewForPassedHead(
    configured.id,
    pullRequest.number,
    headSha,
    {
      baseSha,
      reviewConfigId: configured.reviewConfigId ?? reviewConfigId,
      policyDigest: configured.policyDigest ?? gjcReviewPolicyDigest(),
      requestEpoch: "2026-09-03T00:00:00.000Z",
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
    },
    undefined,
    true,
    0,
    "manual",
  );
  if (!queued) throw new Error("expected a queued review job");
  markLocalReady(repositories);
  const claimed = repositories.claimNextReviewJob();
  if (!claimed) throw new Error("expected a claimed review job");
  return claimed;
}

// #423-follow: production discovery reads the pull request OPEN, then waits on
// the review queries. A worker snapshot timeout can end the same-head job with
// pull_request_closed during that wait. Saving the delayed not_resolved
// observation with the write time would then end the only recovery candidate,
// even though the observation predates the job ending.
test("#423-follow a delayed review read after an OPEN state read keeps the same-head pull_request_closed recovery candidate", async () => {
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  const t0 = Date.parse("2026-12-20T10:00:00.000Z");
  const t1 = Date.parse("2026-12-20T10:00:10.000Z");
  const t2 = Date.parse("2026-12-20T10:00:20.000Z");
  const t3 = Date.parse("2026-12-20T10:00:30.000Z");
  let pullRequestState = "OPEN";
  const reviewReadStarted = Promise.withResolvers<void>();
  const releaseReviewReads = Promise.withResolvers<void>();
  let reviewReadHeld = false;
  const holdReviewRead = async (): Promise<never[]> => {
    if (!reviewReadHeld) {
      reviewReadHeld = true;
      reviewReadStarted.resolve();
    }
    await releaseReviewReads.promise;
    return [];
  };
  const gateway: GhGateway = {
    verifyUser: async () => ({ id: "101", login: "reviewer" }),
    listOpenPullRequests: async () => [
      {
        number: pullRequest.number,
        headSha: pullRequest.headRefOid,
        baseSha: pullRequest.baseRefOid,
        authorLogin: pullRequest.authorLogin,
        requestedReviewers: pullRequest.requestedReviewers,
      },
    ],
    getPullRequest: async () => ({ ...pullRequest, state: pullRequestState }),
    getPullRequestChecks: async () => ciRollupChecks(null, []),
    getPullRequestReviews: holdReviewRead,
    getPullRequestReviewRequests: holdReviewRead,
    getPullRequestCommitShas: async () => [headSha],
    run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
  };
  let stop: ReturnType<typeof startDaemonLifecycle> | undefined;
  let discovered: readonly CompletedReviewObservation[] | undefined;
  try {
    setSystemTime(t0);
    const configured = { ...repository, githubHost: "github.com" };
    const job = admitNativeJob(repositories, configured);
    const claimToken = job.claimToken;
    if (!claimToken) throw new Error("expected a claimed review job");
    database.sqlite.query("UPDATE review_jobs SET request_authority = 'assignment' WHERE id = ?").run(job.id);
    const control = await createProductionControlRuntime({
      config: { providers: { github: {} } },
      repositories,
      environment: { PARANG_GITHUB_USER_TOKEN: "token" },
      seams: { gateway },
    });
    const runtime: ControlPlaneRuntime = {
      refreshCi: async () => undefined,
      reconciliationIntervalMs: 600_000,
      discoverCompletedReviews: async (repo, scope, beginRead, retainEvidence) => {
        const result = await control.discoverCompletedReviews!(repo, scope, beginRead, retainEvidence);
        discovered = result;
        return result;
      },
    };
    const lifecycle = startDaemonLifecycle(repositories, runtime);
    stop = lifecycle;

    await reviewReadStarted.promise;
    expect(repositories.listTerminalReviewCandidates(configured.id)).toEqual([]);

    setSystemTime(t1);
    const detail = { phase: "controller", code: "pull_request_closed" };
    repositories.cancelReviewJob(job.id, claimToken, "pull_request_closed", detail, {
      kind: "stale_request",
      code: "pull_request_closed",
      detail,
      retry: "none",
      phase: "controller",
    });
    const candidate = {
      repositoryId: configured.id,
      pullRequestNumber: pullRequest.number,
      headSha,
      inactiveCard: false,
      finishedAt: new Date(t1).toISOString(),
    };
    expect(repositories.listTerminalReviewCandidates(configured.id)).toEqual([candidate]);

    setSystemTime(t2);
    releaseReviewReads.resolve();
    await lifecycle.startupReady;

    const observation = discovered?.find((item) => item.pullRequestNumber === pullRequest.number);
    if (!observation) throw new Error("expected a not_resolved terminal observation");
    expect(observation).toMatchObject({
      repositoryId: configured.id,
      pullRequestNumber: pullRequest.number,
      headSha,
      status: "STALE",
      staleReason: "not_resolved",
    });
    expect(observation.observedAt).toBe(new Date(t0).toISOString());
    expect(repositories.listTerminalReviewCandidates(configured.id)).toEqual([candidate]);

    setSystemTime(t3);
    pullRequestState = "MERGED";
    await lifecycle.refresh();
    const recovered = discovered?.find((item) => item.pullRequestNumber === pullRequest.number);
    if (!recovered) throw new Error("expected a merged terminal observation after the job ended");
    expect(recovered).toMatchObject({
      repositoryId: configured.id,
      pullRequestNumber: pullRequest.number,
      headSha,
      status: "STALE",
      staleReason: "merged",
    });
    expect(recovered.observedAt).toBe(new Date(t3).toISOString());
    expect(repositories.listTerminalReviewCandidates(configured.id)).toEqual([]);
  } finally {
    releaseReviewReads.resolve();
    try {
      await stop?.();
    } finally {
      setSystemTime();
      database.close();
    }
  }
});

// #423-sibling: the #329 verified COMMENT early-save path can outlive the
// OPEN state read when a worker ends the same-head job with
// pull_request_closed. A sibling PR's 503 aborts the batch before its final
// observation timestamp is applied, so the early-saved COMMENT must already
// carry the state GET start time or it would retire the recovery candidate.
test("#423-sibling a verified COMMENT saved before a sibling 503 keeps its OPEN read time and the same-head pull_request_closed recovery candidate", async () => {
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  const t0 = Date.parse("2026-12-20T10:00:00.000Z");
  const t1 = Date.parse("2026-12-20T10:00:10.000Z");
  const t2 = Date.parse("2026-12-20T10:00:20.000Z");
  const t3 = Date.parse("2026-12-20T10:00:30.000Z");
  const reviewSubmittedAt = new Date(t0 + 5_000).toISOString();
  const commentReview: PullRequestReview = {
    id: Date.parse(reviewSubmittedAt),
    state: "COMMENTED",
    commitId: headSha,
    login: "reviewer",
    submittedAt: reviewSubmittedAt,
    body: canonicalCommentBody(headSha),
  };
  const siblingNumber = pullRequest.number + 1;
  const siblingHeadSha = "d".repeat(40);
  const siblingPullRequest: PullRequestData = {
    ...pullRequest,
    number: siblingNumber,
    headRefOid: siblingHeadSha,
    authorLogin: "contributor",
    requestedReviewers: ["reviewer"],
  };
  let pullRequestState = "OPEN";
  let siblingFails = true;
  const reviewReadStarted = Promise.withResolvers<void>();
  const releaseReviewReads = Promise.withResolvers<void>();
  const commentRetained = Promise.withResolvers<void>();
  let reviewReadHeld = false;
  const holdReviewRead = async (): Promise<void> => {
    if (!reviewReadHeld) {
      reviewReadHeld = true;
      reviewReadStarted.resolve();
    }
    await releaseReviewReads.promise;
  };
  const gateway: GhGateway = {
    verifyUser: async () => ({ id: "101", login: "reviewer" }),
    listOpenPullRequests: async () => [
      {
        number: pullRequest.number,
        headSha: pullRequest.headRefOid,
        baseSha: pullRequest.baseRefOid,
        authorLogin: "reviewer",
        requestedReviewers: ["reviewer"],
      },
      {
        number: siblingNumber,
        headSha: siblingHeadSha,
        baseSha: siblingPullRequest.baseRefOid,
        authorLogin: siblingPullRequest.authorLogin,
        requestedReviewers: siblingPullRequest.requestedReviewers,
      },
    ],
    getPullRequest: async (ref) => {
      if (ref.number === siblingNumber) {
        await commentRetained.promise;
        if (siblingFails) throw new Error("HTTP 503: Service Unavailable (https://api.github.com/graphql)");
        return siblingPullRequest;
      }
      return {
        ...pullRequest,
        authorLogin: "reviewer",
        requestedReviewers: ["reviewer"],
        state: pullRequestState,
      };
    },
    getPullRequestChecks: async () => ciRollupChecks(null, []),
    getPullRequestReviews: async (ref) => {
      if (ref.number !== pullRequest.number) return [];
      await holdReviewRead();
      return [commentReview];
    },
    getPullRequestReviewRequests: async (ref) => {
      if (ref.number !== pullRequest.number) return [];
      await holdReviewRead();
      return [];
    },
    getPullRequestCommitShas: async () => [headSha],
    run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
  };
  const latestSnapshot = () =>
    database.sqlite
      .query(
        "SELECT head_sha, status, review_state, stale_reason, submitted_at, observed_at, verified_comment_review FROM completed_review_snapshots WHERE repository_id = ? AND pull_request_number = ? ORDER BY rowid DESC LIMIT 1",
      )
      .get(repository.id, pullRequest.number);
  let stop: ReturnType<typeof startDaemonLifecycle> | undefined;
  let discovered: readonly CompletedReviewObservation[] | undefined;
  try {
    setSystemTime(t0);
    const configured = { ...repository, githubHost: "github.com" };
    const job = admitNativeJob(repositories, configured);
    const claimToken = job.claimToken;
    if (!claimToken) throw new Error("expected a claimed review job");
    database.sqlite.query("UPDATE review_jobs SET request_authority = 'assignment' WHERE id = ?").run(job.id);
    const control = await createProductionControlRuntime({
      config: { providers: { github: {} } },
      repositories,
      environment: { PARANG_GITHUB_USER_TOKEN: "token" },
      seams: { gateway },
    });
    const runtime: ControlPlaneRuntime = {
      refreshCi: async () => undefined,
      reconciliationIntervalMs: 600_000,
      discoverCompletedReviews: async (repo, scope, beginRead, retainEvidence) => {
        const result = await control.discoverCompletedReviews!(
          repo,
          scope,
          beginRead,
          (number, submittedAt, coverage) => {
            retainEvidence?.(number, submittedAt, coverage);
            if (number === pullRequest.number && coverage?.verifiedCommentReview === true) commentRetained.resolve();
          },
        );
        discovered = result;
        return result;
      },
    };
    const lifecycle = startDaemonLifecycle(repositories, runtime);
    stop = lifecycle;

    await reviewReadStarted.promise;
    expect(repositories.listTerminalReviewCandidates(configured.id)).toEqual([]);

    setSystemTime(t1);
    const detail = { phase: "controller", code: "pull_request_closed" };
    repositories.cancelReviewJob(job.id, claimToken, "pull_request_closed", detail, {
      kind: "stale_request",
      code: "pull_request_closed",
      detail,
      retry: "none",
      phase: "controller",
    });
    const candidate = {
      repositoryId: configured.id,
      pullRequestNumber: pullRequest.number,
      headSha,
      inactiveCard: false,
      finishedAt: new Date(t1).toISOString(),
    };
    expect(repositories.listTerminalReviewCandidates(configured.id)).toEqual([candidate]);

    setSystemTime(t2);
    releaseReviewReads.resolve();
    await lifecycle.startupReady;

    expect(discovered).toBeUndefined();
    expect(latestSnapshot()).toEqual({
      head_sha: headSha,
      status: "RESOLVED",
      review_state: "COMMENTED",
      stale_reason: null,
      submitted_at: reviewSubmittedAt,
      observed_at: new Date(t0).toISOString(),
      verified_comment_review: 1,
    });
    expect(repositories.listTerminalReviewCandidates(configured.id)).toEqual([candidate]);

    setSystemTime(t3);
    pullRequestState = "MERGED";
    siblingFails = false;
    await lifecycle.refresh();
    const recovered = discovered?.find((item) => item.pullRequestNumber === pullRequest.number);
    if (!recovered) throw new Error("expected a merged terminal observation after the sibling failure");
    expect(recovered).toMatchObject({
      repositoryId: configured.id,
      pullRequestNumber: pullRequest.number,
      headSha,
      status: "STALE",
      staleReason: "merged",
    });
    expect(recovered.observedAt).toBe(new Date(t3).toISOString());
    expect(latestSnapshot()).toMatchObject({
      head_sha: headSha,
      status: "STALE",
      stale_reason: "merged",
      observed_at: new Date(t3).toISOString(),
    });
    expect(repositories.listTerminalReviewCandidates(configured.id)).toEqual([]);
  } finally {
    releaseReviewReads.resolve();
    commentRetained.resolve();
    try {
      await stop?.();
    } finally {
      setSystemTime();
      database.close();
    }
  }
});

// #423-webhook: a review submitted before the same-head job ended with
// pull_request_closed can arrive by webhook after the closure. Saving that
// RESOLVED snapshot with the receive time must not retire the only terminal
// candidate; a terminal-only discovery pass still has to record the merge.
test("#423-webhook a delayed review webhook after pull_request_closed keeps the terminal candidate until terminal-only discovery records the merge", async () => {
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  const t0 = Date.parse("2026-12-20T10:00:00.000Z");
  const t1 = Date.parse("2026-12-20T10:00:10.000Z");
  const t2 = Date.parse("2026-12-20T10:00:20.000Z");
  const t3 = Date.parse("2026-12-20T10:00:30.000Z");
  const reviewSubmittedAt = new Date(t1 - 5_000).toISOString();
  let pullRequestState = "OPEN";
  const gateway: GhGateway = {
    verifyUser: async () => ({ id: "101", login: "reviewer" }),
    listOpenPullRequests: async () => [],
    getPullRequest: async () => ({ ...pullRequest, state: pullRequestState }),
    getPullRequestChecks: async () => ciRollupChecks(null, []),
    getPullRequestReviews: async () => [],
    getPullRequestReviewRequests: async () => [],
    getPullRequestCommitShas: async () => [headSha],
    run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
  };
  const latestSnapshot = () =>
    database.sqlite
      .query(
        "SELECT head_sha, status, review_state, stale_reason, submitted_at, observed_at FROM completed_review_snapshots WHERE repository_id = ? AND pull_request_number = ? ORDER BY rowid DESC LIMIT 1",
      )
      .get(repository.id, pullRequest.number);
  let stop: ReturnType<typeof startDaemonLifecycle> | undefined;
  const scopes: Array<"all" | "terminal_candidates"> = [];
  let discovered: readonly CompletedReviewObservation[] | undefined;
  try {
    setSystemTime(t0);
    const configured = { ...repository, githubHost: "github.com", useWebhook: true };
    const job = admitNativeJob(repositories, configured);
    const claimToken = job.claimToken;
    if (!claimToken) throw new Error("expected a claimed review job");
    database.sqlite.query("UPDATE review_jobs SET request_authority = 'assignment' WHERE id = ?").run(job.id);

    setSystemTime(t1);
    const detail = { phase: "controller", code: "pull_request_closed" };
    repositories.cancelReviewJob(job.id, claimToken, "pull_request_closed", detail, {
      kind: "stale_request",
      code: "pull_request_closed",
      detail,
      retry: "none",
      phase: "controller",
    });
    const candidate = {
      repositoryId: configured.id,
      pullRequestNumber: pullRequest.number,
      headSha,
      inactiveCard: false,
      finishedAt: new Date(t1).toISOString(),
    };
    expect(repositories.listTerminalReviewCandidates(configured.id)).toEqual([candidate]);

    const control = await createProductionControlRuntime({
      config: { providers: { github: {} } },
      repositories,
      environment: { PARANG_GITHUB_USER_TOKEN: "token" },
      seams: { gateway },
    });

    setSystemTime(t2);
    await dispatchDaemonWebhook(repositories, control, {
      deliveryId: "delayed-review-after-closure",
      event: "pull_request_review",
      payload: {
        action: "submitted",
        repository: { full_name: configured.externalId, html_url: "https://github.com/acme/widget" },
        pull_request: { number: pullRequest.number, head: { sha: headSha } },
        review: {
          state: "APPROVED",
          commit_id: headSha,
          submitted_at: reviewSubmittedAt,
          user: { login: "reviewer" },
        },
      },
    });
    expect(latestSnapshot()).toMatchObject({
      head_sha: headSha,
      status: "RESOLVED",
      review_state: "APPROVED",
      stale_reason: null,
      submitted_at: reviewSubmittedAt,
    });
    expect(repositories.listTerminalReviewCandidates(configured.id)).toEqual([candidate]);

    repositories.upsertRepository({ ...configured, enabled: false, useWebhook: true });
    expect(repositories.getRepository(configured.id)).toMatchObject({ enabled: false, managed: true });
    expect(repositories.listEnabledRepositories()).toEqual([]);
    expect(repositories.listTerminalReviewCandidates(configured.id)).toEqual([candidate]);

    setSystemTime(t3);
    pullRequestState = "MERGED";
    const runtime: ControlPlaneRuntime = {
      refreshCi: async () => undefined,
      reconciliationIntervalMs: 600_000,
      discoverCompletedReviews: async (repo, scope, beginRead, retainEvidence) => {
        scopes.push(scope ?? "all");
        const result = await control.discoverCompletedReviews!(repo, scope, beginRead, retainEvidence);
        discovered = result;
        return result;
      },
    };
    const lifecycle = startDaemonLifecycle(repositories, runtime);
    stop = lifecycle;
    await lifecycle.startupReady;

    expect(scopes).toEqual(["terminal_candidates"]);
    const recovered = discovered?.find((item) => item.pullRequestNumber === pullRequest.number);
    if (!recovered) throw new Error("expected a merged terminal observation from terminal-only discovery");
    expect(recovered).toMatchObject({
      repositoryId: configured.id,
      pullRequestNumber: pullRequest.number,
      headSha,
      status: "STALE",
      staleReason: "merged",
    });
    expect(latestSnapshot()).toMatchObject({
      head_sha: headSha,
      status: "STALE",
      stale_reason: "merged",
      observed_at: new Date(t3).toISOString(),
    });
    expect(repositories.listTerminalReviewCandidates(configured.id)).toEqual([]);
  } finally {
    try {
      await stop?.();
    } finally {
      setSystemTime();
      database.close();
    }
  }
});

// #444-legacy: a terminal snapshot written before the same-head job ended, and
// a legacy storage-time dismissed snapshot written after it, carry no verified
// GET-start provenance. Neither may retire a non-manual pull_request_closed
// recovery candidate; only a later state GET that began after the job finished
// can complete recovery.
test("#444-legacy pre-termination terminal rows and legacy storage-time dismissed rows without provenance keep the terminal candidate until a later GET observes closure", async () => {
  for (const variant of ["closed", "merged", "merged_with_fix", "dismissed"] as const) {
    const database = new ParangDatabase(":memory:");
    const repositories = new Repositories(database);
    const t0 = Date.parse("2026-12-20T10:00:00.000Z");
    const tPre = t0 + 5_000;
    const t1 = t0 + 10_000;
    const t2 = t0 + 20_000;
    const t3 = t0 + 30_000;
    let pullRequestState = "OPEN";
    const gateway: GhGateway = {
      verifyUser: async () => ({ id: "101", login: "reviewer" }),
      listOpenPullRequests: async () => [],
      getPullRequest: async () => ({ ...pullRequest, state: pullRequestState }),
      getPullRequestChecks: async () => ciRollupChecks(null, []),
      getPullRequestReviews: async () => [],
      getPullRequestReviewRequests: async () => [],
      getPullRequestCommitShas: async () => [headSha],
      run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    };
    const latestSnapshot = () =>
      database.sqlite
        .query(
          "SELECT head_sha, status, review_state, stale_reason, submitted_at, observed_at FROM completed_review_snapshots WHERE repository_id = ? AND pull_request_number = ? ORDER BY rowid DESC LIMIT 1",
        )
        .get(repository.id, pullRequest.number);
    let stop: ReturnType<typeof startDaemonLifecycle> | undefined;
    const scopes: Array<"all" | "terminal_candidates"> = [];
    let discovered: readonly CompletedReviewObservation[] | undefined;
    try {
      setSystemTime(t0);
      const configured = { ...repository, githubHost: "github.com" };
      const job = admitNativeJob(repositories, configured);
      const claimToken = job.claimToken;
      if (!claimToken) throw new Error("expected a claimed review job");
      database.sqlite.query("UPDATE review_jobs SET request_authority = 'assignment' WHERE id = ?").run(job.id);

      if (variant !== "dismissed") {
        setSystemTime(tPre);
        repositories.recordCompletedReviewSnapshot({
          repositoryId: configured.id,
          pullRequestNumber: pullRequest.number,
          headSha,
          status: "STALE",
          staleReason: variant,
        });
        expect(latestSnapshot()).toMatchObject({
          head_sha: headSha,
          status: "STALE",
          stale_reason: variant,
          observed_at: new Date(tPre).toISOString(),
        });
      }

      setSystemTime(t1);
      const detail = { phase: "controller", code: "pull_request_closed" };
      repositories.cancelReviewJob(job.id, claimToken, "pull_request_closed", detail, {
        kind: "stale_request",
        code: "pull_request_closed",
        detail,
        retry: "none",
        phase: "controller",
      });
      const candidate = {
        repositoryId: configured.id,
        pullRequestNumber: pullRequest.number,
        headSha,
        inactiveCard: false,
        finishedAt: new Date(t1).toISOString(),
      };
      expect(repositories.listTerminalReviewCandidates(configured.id)).toEqual([candidate]);

      if (variant === "dismissed") {
        setSystemTime(t2);
        repositories.recordCompletedReviewSnapshot({
          repositoryId: configured.id,
          pullRequestNumber: pullRequest.number,
          headSha,
          status: "STALE",
          staleReason: "dismissed",
        });
        expect(latestSnapshot()).toMatchObject({
          head_sha: headSha,
          status: "STALE",
          stale_reason: "dismissed",
          observed_at: new Date(t2).toISOString(),
        });
        expect(repositories.listTerminalReviewCandidates(configured.id)).toEqual([candidate]);
      }

      const control = await createProductionControlRuntime({
        config: { providers: { github: {} } },
        repositories,
        environment: { PARANG_GITHUB_USER_TOKEN: "token" },
        seams: { gateway },
      });
      repositories.upsertRepository({ ...configured, enabled: false });
      expect(repositories.listEnabledRepositories()).toEqual([]);
      expect(repositories.listTerminalReviewCandidates(configured.id)).toEqual([candidate]);

      setSystemTime(t3);
      pullRequestState = "CLOSED";
      const runtime: ControlPlaneRuntime = {
        refreshCi: async () => undefined,
        reconciliationIntervalMs: 600_000,
        discoverCompletedReviews: async (repo, scope, beginRead, retainEvidence) => {
          scopes.push(scope ?? "all");
          const result = await control.discoverCompletedReviews!(repo, scope, beginRead, retainEvidence);
          discovered = result;
          return result;
        },
      };
      const lifecycle = startDaemonLifecycle(repositories, runtime);
      stop = lifecycle;
      await lifecycle.startupReady;

      expect(scopes).toEqual(["terminal_candidates"]);
      const recovered = discovered?.find((item) => item.pullRequestNumber === pullRequest.number);
      if (!recovered) throw new Error("expected a closed terminal observation from terminal-only discovery");
      expect(recovered).toMatchObject({
        repositoryId: configured.id,
        pullRequestNumber: pullRequest.number,
        headSha,
        status: "STALE",
        staleReason: "closed",
      });
      expect(recovered.observedAt).toBe(new Date(t3).toISOString());
      expect(latestSnapshot()).toMatchObject({
        head_sha: headSha,
        status: "STALE",
        stale_reason: "closed",
        observed_at: new Date(t3).toISOString(),
      });
      expect(repositories.listTerminalReviewCandidates(configured.id)).toEqual([]);
    } finally {
      try {
        await stop?.();
      } finally {
        setSystemTime();
        database.close();
      }
    }
  }
});
