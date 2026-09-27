import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProductionRepositoryCliApi } from "../src/cli/repository-api.js";
import { createDashboardControls, seedRepositoryPolicies } from "../src/cli/daemon/run.js";
import type { GhGateway, PullRequestCheck, PullRequestReview } from "../src/github-user/gh-gateway.js";
import { createDashboardHandler } from "../src/http/dashboard.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import {
  isRetryableReviewFailure,
  publicationMarkerV2,
  type OperatorFailedReviewAdmission,
  type PublicationIntentV2Identity,
  type ReviewJob,
} from "../src/storage/repository-types.js";
import { commentReviewMarker, gjcReviewPolicyDigest } from "../src/runtime/gjc-review-session.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";

function failRuntime(repositories: Repositories, job: ReviewJob, code = "runtime_failure") {
  repositories.failReviewJob(
    job.id,
    job.claimToken!,
    "upstream_server_error: adapter_eof",
    { code },
    {
      kind: "runtime_failure",
      code,
      phase: "controller",
      retry: "none",
      detail: { code },
    },
  );
}

async function fixture(databasePath = ":memory:", failureCode?: string, authority: "manual" | "assignment" = "manual") {
  const database = new ParangDatabase(databasePath);
  const repositories = new Repositories(database);
  const repository = {
    id: "repo",
    provider: "github" as const,
    externalId: "acme/widget",
    owner: "acme",
    name: "widget",
    defaultBranch: "main",
    enabled: true,
    requirePassedCi: false,
  };
  const config = { providers: {}, repositories: [repository] };
  seedRepositoryPolicies(config, repositories);
  let head = "a".repeat(40);
  let base = "b".repeat(40);
  let body = "Test description";
  let open = true;
  let failure = false;
  let reads = 0;
  let reviews: readonly PullRequestReview[] = [];
  let reviewFailure = false;
  let viewerFailure = false;
  let viewer = "reviewer";
  let requestedReviewers: string[] = authority === "assignment" ? ["ReViEwEr"] : [];
  let checks: readonly PullRequestCheck[] = [];
  let checksHook: (() => void | Promise<void>) | undefined;
  let reviewsHook: (() => void) | undefined;
  let reviewReads = 0;
  let viewerReads = 0;
  const gateway = {
    verifyUser: async () => {
      viewerReads++;
      if (viewerFailure) throw new Error("GitHub identity unavailable");
      return { login: viewer };
    },
    getPullRequestReviews: async () => {
      reviewReads++;
      if (reviewFailure) throw new Error("GitHub reviews unavailable");
      reviewsHook?.();
      return reviews;
    },
    getPullRequest: async () => {
      reads++;
      if (failure) throw new Error("GitHub unavailable");
      return {
        number: 7,
        headRefOid: head,
        baseRefOid: base,
        baseRefName: "main",
        title: "Test",
        body,
        authorLogin: "author",
        requestedReviewers,
        state: open ? "OPEN" : "CLOSED",
        isDraft: false,
        mergeable: "MERGEABLE",
      };
    },
    getPullRequestChecks: async () => {
      await checksHook?.();
      return checks;
    },
  } as unknown as GhGateway;
  const api = createProductionRepositoryCliApi({ config, repositories, gateway, webhookUrl: "", webhookSecret: "" });
  if (authority === "manual") await api.requestReview!("https://github.com/acme/widget/pull/7");
  else {
    const requestEpoch = new Date().toISOString();
    const description = createDescriptionObservationV1({ title: "Test", body });
    const identity = {
      baseSha: base,
      reviewConfigId: repositories.getEnabledRepository(repository.id)!.reviewConfigId!,
      policyDigest: gjcReviewPolicyDigest(),
      requestEpoch,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
    };
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: head,
      requestedAt: requestEpoch,
      source: "poll",
    });
    repositories.insertOrGetReviewDescriptionSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: head,
      ...identity,
      projection: description.projection,
    });
    repositories.recordCiAndEnqueue(repository.id, 7, head, "PENDING", undefined, identity);
  }
  const claimed = repositories.claimNextReviewJob();
  if (!claimed) {
    database.close();
    throw new Error("Initial review was not claimable");
  }
  if (failureCode === undefined)
    expect(repositories.cancelDashboardJob(claimed.id, "cancelled_by_dashboard").outcome).toBe("cancelled");
  else failRuntime(repositories, claimed, failureCode);
  const controls = createDashboardControls(
    repositories,
    {
      refreshCi: async () => undefined,
      executeReview: async () => {
        throw new Error("This test must not execute a model");
      },
    },
    3,
    api,
    {} as Parameters<typeof createDashboardControls>[4],
  );
  const handler = createDashboardHandler({ controls });
  const retry = () =>
    handler(
      new Request("http://localhost/dashboard/api/retry", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jobId: claimed.id }),
      }),
    );
  return {
    database,
    repositories,
    api,
    gateway,
    claimed,
    retry,
    hide: (stopToken: string) =>
      handler(
        new Request("http://localhost/dashboard/api/dismiss-stopped", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jobId: claimed.id, stopToken }),
        }),
      ),
    setHead: (value: string) => {
      head = value;
    },
    setBase: (value: string) => {
      base = value;
    },
    setBody: (value: string) => {
      body = value;
    },
    setOpen: (value: boolean) => {
      open = value;
    },
    setFailure: (value: boolean) => {
      failure = value;
    },
    setReviews: (value: readonly PullRequestReview[]) => {
      reviews = value;
    },
    setReviewFailure: (value: boolean) => {
      reviewFailure = value;
    },
    setViewerFailure: (value: boolean) => {
      viewerFailure = value;
    },
    setViewer: (value: string) => {
      viewer = value;
    },
    setRequestedReviewers: (value: string[]) => {
      requestedReviewers = value;
    },
    setChecks: (value: readonly PullRequestCheck[]) => {
      checks = value;
    },
    setChecksHook: (value: (() => void | Promise<void>) | undefined) => {
      checksHook = value;
    },
    setReviewsHook: (value: (() => void) | undefined) => {
      reviewsHook = value;
    },
    remoteReads: () => ({ reviews: reviewReads, viewer: viewerReads }),
    reads: () => reads,
  };
}

test("stopped card exposes retry and HTTP retry queues fresh head through normal admission", async () => {
  const f = await fixture();
  try {
    expect(f.repositories.dashboardStatus().cards).toMatchObject([
      { kind: "INACTIVE", lane: "Inactive", reason: "Stopped by operator.", retryable: true },
    ]);
    const before = f.reads();
    f.setHead("c".repeat(40));
    const response = await f.retry();
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ status: "requeued" });
    expect(f.reads()).toBeGreaterThan(before);
    expect(f.repositories.dashboardStatus().cards).toMatchObject([{ kind: "QUEUED", headSha: "c".repeat(40) }]);
    const next = f.repositories.claimNextReviewJob();
    expect(next).toMatchObject({ state: "RUNNING", requestAuthority: "manual", headSha: "c".repeat(40) });
    expect(f.repositories.claimNextReviewJob()).toBeNull();
  } finally {
    f.database.close();
  }
});

test("failed or stale retry validation leaves the explicit stop intact", async () => {
  const f = await fixture();
  try {
    f.setFailure(true);
    expect((await f.retry()).status).toBe(502);
    expect(f.repositories.getOperatorStoppedReview(f.claimed.id)).toBeDefined();
    expect(f.repositories.claimNextReviewJob()).toBeNull();
    f.setFailure(false);
    f.setOpen(false);
    expect((await f.retry()).status).toBe(409);
    expect(f.repositories.dashboardStatus().cards).toMatchObject([{ kind: "INACTIVE", retryable: true }]);
    expect(f.repositories.getOperatorStoppedReview(f.claimed.id)).toBeDefined();
    f.setOpen(true);
    expect((await f.retry()).status).toBe(202);
  } finally {
    f.database.close();
  }
});

test("ordinary manual submission does not release an operator stop", async () => {
  const f = await fixture();
  try {
    expect(await f.api.requestReview!("https://github.com/acme/widget/pull/7")).toMatchObject({ review: "stale" });
    expect(f.repositories.getOperatorStoppedReview(f.claimed.id)).toBeDefined();
    expect(f.repositories.claimNextReviewJob()).toBeNull();
    expect(f.repositories.dashboardStatus().cards).toMatchObject([{ kind: "INACTIVE", retryable: true }]);
  } finally {
    f.database.close();
  }
});

test("hiding a stopped card persists without releasing Stop or changing review history", async () => {
  const directory = mkdtempSync(join(tmpdir(), "parang-stop-hide-"));
  const path = join(directory, "state.sqlite");
  let f: Awaited<ReturnType<typeof fixture>> | undefined;
  try {
    // Test durable card writes, not the fsync cost of every historical migration.
    // The fixture and every assertion below still use the real file-backed DB.
    const schema = new ParangDatabase(":memory:");
    try {
      writeFileSync(path, schema.sqlite.serialize());
    } finally {
      schema.close();
    }
    f = await fixture(path);
    const stop = f.repositories.getOperatorStoppedReview(f.claimed.id)!;
    const jobs = f.database.sqlite.query("SELECT * FROM review_jobs").all();
    const runs = f.database.sqlite.query("SELECT * FROM review_runs").all();
    expect(f.repositories.dashboardStatus().cards).toMatchObject([{ kind: "INACTIVE", stopToken: stop.stopToken }]);
    expect(f.repositories.dismissStoppedCard("missing", stop.stopToken)).toBe("not_found");
    expect(f.repositories.dismissStoppedCard(f.claimed.id, "wrong-stop")).toBe("conflict");
    expect(f.repositories.dismissStoppedCard(f.claimed.id, stop.stopToken)).toBe("dismissed");
    expect(f.repositories.dismissStoppedCard(f.claimed.id, stop.stopToken)).toBe("dismissed");
    expect(f.repositories.dashboardStatus().cards).toEqual([]);
    expect(f.database.sqlite.query("SELECT * FROM review_jobs").all()).toEqual(jobs);
    expect(f.database.sqlite.query("SELECT * FROM review_runs").all()).toEqual(runs);
    expect(
      f.database.sqlite
        .query("SELECT COUNT(*) AS count FROM audit_log WHERE event_type = 'dashboard.stopped_card_dismissed'")
        .get(),
    ).toEqual({ count: 1 });
    const reopened = new ParangDatabase(path);
    try {
      const repositories = new Repositories(reopened);
      expect(repositories.dashboardStatus().cards).toEqual([]);
      expect(repositories.getOperatorStoppedReview(f.claimed.id)).toEqual(stop);
      expect(repositories.claimNextReviewJob()).toBeNull();
    } finally {
      reopened.close();
    }
    f.setHead("c".repeat(40));
    expect(await f.api.requestReview!("https://github.com/acme/widget/pull/7")).toMatchObject({ review: "stale" });
    expect(f.repositories.dashboardStatus().cards).toEqual([]);
    expect(f.repositories.claimNextReviewJob()).toBeNull();
    expect(f.repositories.getOperatorStoppedReview(f.claimed.id)).toBeDefined();
    expect((await f.retry()).status).toBe(202);
    expect(f.repositories.dashboardStatus().cards).toMatchObject([{ kind: "QUEUED", headSha: "c".repeat(40) }]);
    expect(f.repositories.dismissStoppedCard(f.claimed.id, stop.stopToken)).toBe("conflict");
  } finally {
    f?.database.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test.each([false, true])("a later stop rejects stale dismissal on a reused job (hidden=%s)", async (hidden) => {
  const f = await fixture();
  try {
    const firstStop = f.repositories.getOperatorStoppedReview(f.claimed.id)!;
    if (hidden) expect(f.repositories.dismissStoppedCard(f.claimed.id, firstStop.stopToken)).toBe("dismissed");
    expect((await f.retry()).status).toBe(202);
    const claimed = f.repositories.claimNextReviewJob()!;
    expect(claimed.id).toBe(f.claimed.id);
    expect(f.repositories.dismissStoppedCard(claimed.id, firstStop.stopToken)).toBe("conflict");
    expect(f.repositories.cancelDashboardJob(claimed.id, "cancelled_by_chat").outcome).toBe("cancelled");
    const secondStop = f.repositories.getOperatorStoppedReview(claimed.id)!;
    expect(secondStop.stopToken).not.toBe(firstStop.stopToken);
    const before = f.database.sqlite.query("SELECT * FROM audit_log").all();
    expect(f.repositories.dismissStoppedCard(claimed.id, firstStop.stopToken)).toBe("conflict");
    expect((await f.hide(firstStop.stopToken)).status).toBe(409);
    expect(f.database.sqlite.query("SELECT * FROM audit_log").all()).toEqual(before);
    expect(f.repositories.dashboardStatus().cards).toMatchObject([
      { kind: "INACTIVE", tag: "STOPPED", jobId: claimed.id, stopToken: secondStop.stopToken },
    ]);
    expect((await f.hide(secondStop.stopToken)).status).toBe(200);
    expect(f.repositories.dashboardStatus().cards).toEqual([]);
    expect(f.repositories.getOperatorStoppedReview(claimed.id)).toBeDefined();
  } finally {
    f.database.close();
  }
});

test("concurrent retry clicks release one stop and admit only one review", async () => {
  const f = await fixture();
  try {
    const responses = await Promise.all([f.retry(), f.retry()]);
    expect(responses.map((response) => response.status).sort()).toEqual([202, 409]);
    expect(f.repositories.getOperatorStoppedReview(f.claimed.id)).toBeUndefined();
    expect(f.repositories.queuedReviewDepth()).toBe(1);
    expect(f.repositories.claimNextReviewJob()).not.toBeNull();
    expect(f.repositories.claimNextReviewJob()).toBeNull();
  } finally {
    f.database.close();
  }
});

type RetryFixture = Awaited<ReturnType<typeof fixture>>;

function retryState(f: RetryFixture) {
  return {
    jobs: f.database.sqlite.query("SELECT * FROM review_jobs ORDER BY rowid").all(),
    runs: f.database.sqlite.query("SELECT * FROM review_runs ORDER BY rowid").all(),
    ci: f.database.sqlite.query("SELECT * FROM ci_snapshots ORDER BY rowid").all(),
    descriptions: f.database.sqlite.query("SELECT * FROM review_description_snapshots ORDER BY rowid").all(),
    requests: f.database.sqlite.query("SELECT * FROM review_requests ORDER BY rowid").all(),
    audit: f.database.sqlite.query("SELECT * FROM audit_log ORDER BY rowid").all(),
    ingress: f.database.sqlite.query("SELECT * FROM review_ingress ORDER BY rowid").all(),
  };
}

function admissionFor(f: RetryFixture): OperatorFailedReviewAdmission {
  const job = f.claimed;
  return {
    headSha: job.headSha,
    baseSha: job.baseSha,
    reviewConfigId: job.reviewConfigId,
    policyDigest: job.policyDigest!,
    requestEpoch: new Date(Date.parse(job.requestEpoch!) + 1_000).toISOString(),
    ciFingerprint: job.ciFingerprint!,
    status: "PASSED",
    observedDescriptionDigest: job.observedDescriptionDigest!,
    projectionDigest: job.projectionDigest!,
  };
}

function fence(f: RetryFixture, state = "AMBIGUOUS", owner = true) {
  const job = f.claimed;
  const identity: PublicationIntentV2Identity = {
    channel: "ci_failure",
    repositoryId: job.repositoryId,
    pullRequestNumber: job.pullRequestNumber,
    headSha: job.headSha,
    baseSha: job.baseSha,
    verdict: "CHANGES_REQUESTED",
    evidenceEpoch: job.evidenceEpoch!,
    requestEpoch: job.requestEpoch!,
    ciFingerprint: job.ciFingerprint!,
    reviewConfigId: job.reviewConfigId,
    policyDigest: job.policyDigest!,
    observedDescriptionDigest: job.observedDescriptionDigest!,
    projectionDigest: job.projectionDigest!,
    descriptionSnapshotKey: "retry-publication",
  };
  const action = f.repositories.materializePublicationIntentV2({
    ...identity,
    body: `Failure\n${publicationMarkerV2(identity)}`,
  });
  f.database.sqlite
    .query(`UPDATE action_reservations SET state = ?, publication_target = 'formal_review',
    owner_job_id = ?, owner_job_epoch = ?, owner_claim_token = ?, post_fenced_at = ? WHERE id = ?`)
    .run(
      state,
      owner ? job.id : null,
      owner ? job.evidenceEpoch! : null,
      owner ? job.claimToken! : null,
      new Date().toISOString(),
      action.actionId,
    );
  return action;
}

function currentReview(f: RetryFixture, overrides: Partial<PullRequestReview> = {}): PullRequestReview {
  return {
    id: 1,
    state: "APPROVED",
    commitId: f.claimed.headSha,
    login: "ReViEwEr",
    submittedAt: new Date(Date.parse(f.claimed.requestEpoch!) + 1).toISOString(),
    ...overrides,
  };
}

test("runtime failure stays terminal until HTTP retry admits fresh evidence and preserves the failed run", async () => {
  const f = await fixture(":memory:", "runtime_failure");
  try {
    expect(f.repositories.dashboardStatus().cards).toMatchObject([
      { kind: "INACTIVE", tag: "FAILED", retryable: true },
    ]);
    expect(f.repositories.dashboardStatus().jobs).toMatchObject([{ id: f.claimed.id, retryable: true }]);
    expect(f.repositories.dashboardReviewExecutions()).toMatchObject([
      { attempt: 1, state: "FAILED", retryable: true },
    ]);
    expect(f.repositories.claimNextReviewJob()).toBeNull();
    const oldRun = f.database.sqlite.query("SELECT * FROM review_runs WHERE id = ?").get(f.claimed.claimToken!);
    const captured = f.repositories.getOperatorRetryableFailedReview(f.claimed.id)!;
    expect(captured.runId).toBe(f.claimed.claimToken!);
    const response = await f.retry();
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ status: "requeued" });
    expect(f.remoteReads()).toEqual({ viewer: 1, reviews: 1 });
    expect(f.repositories.dashboardStatus().cards).toMatchObject([{ kind: "QUEUED", headSha: captured.headSha }]);
    expect(f.database.sqlite.query("SELECT * FROM review_runs WHERE id = ?").get(captured.runId)).toEqual(oldRun);
    expect(f.repositories.dashboardReviewExecutions()[0]).not.toHaveProperty("retryable");
    const next = f.repositories.claimNextReviewJob()!;
    expect(next).toMatchObject({ id: f.claimed.id, requestAuthority: "manual", state: "RUNNING" });
    expect(next.claimToken).not.toBe(captured.runId);
    expect(next.evidenceEpoch).not.toBe(captured.evidenceEpoch);
    expect(Date.parse(next.requestEpoch!)).toBeGreaterThan(Date.parse(captured.requestEpoch));
    expect(f.repositories.dashboardReviewExecutions()).toHaveLength(2);
    expect(f.repositories.claimNextReviewJob()).toBeNull();
  } finally {
    f.database.close();
  }
});

test("quality runtime failure admits a fresh explicit retry", async () => {
  const f = await fixture(":memory:", "quality_runtime_failed");
  try {
    expect(isRetryableReviewFailure("git pack-objects exceeded 300000ms", "quality_runtime_failed")).toBeTrue();
    expect(f.repositories.dashboardStatus().cards).toMatchObject([{ kind: "INACTIVE", retryable: true }]);
    expect((await f.retry()).status).toBe(202);
    expect(f.repositories.dashboardStatus().cards).toMatchObject([{ kind: "QUEUED" }]);
  } finally {
    f.database.close();
  }
});

test("incomplete quality review admits a fresh explicit retry", async () => {
  const f = await fixture(":memory:", "quality_review_incomplete");
  try {
    expect(isRetryableReviewFailure("Native analysis ended without a host-accepted completion", "quality_review_incomplete")).toBeTrue();
    expect(f.repositories.dashboardStatus().cards).toMatchObject([{ kind: "INACTIVE", retryable: true }]);
    expect((await f.retry()).status).toBe(202);
    expect(f.repositories.dashboardStatus().cards).toMatchObject([{ kind: "QUEUED" }]);
  } finally {
    f.database.close();
  }
});

test("duplicate concurrent failed retries admit once without allocating a second attempt", async () => {
  const f = await fixture(":memory:", "runtime_failure");
  try {
    const responses = await Promise.all([f.retry(), f.retry()]);
    expect(responses.map((response) => response.status).sort()).toEqual([202, 409]);
    expect(f.repositories.queuedReviewDepth()).toBe(1);
    expect(f.database.sqlite.query("SELECT COUNT(*) AS count FROM review_runs").get()).toEqual({ count: 1 });
    expect(f.repositories.claimNextReviewJob()).not.toBeNull();
    expect(f.repositories.claimNextReviewJob()).toBeNull();
    expect(f.database.sqlite.query("SELECT COUNT(*) AS count FROM review_runs").get()).toEqual({ count: 2 });
  } finally {
    f.database.close();
  }
});

test.each([
  "pr",
  "viewer",
  "reviews",
  "missing_reviews",
  "closed",
  "head",
  "head_drift",
  "base_drift",
  "description_drift",
  "review_head_drift",
  "invalid_time",
  "unknown_state",
])("failed retry rejects %s remote uncertainty without storage changes", async (scenario) => {
  const f = await fixture(":memory:", "runtime_failure");
  try {
    if (scenario === "pr") f.setFailure(true);
    if (scenario === "viewer") f.setViewerFailure(true);
    if (scenario === "reviews") f.setReviewFailure(true);
    if (scenario === "missing_reviews") delete f.gateway.getPullRequestReviews;
    if (scenario === "closed") f.setOpen(false);
    if (scenario === "head") f.setHead("c".repeat(40));
    if (scenario === "head_drift") f.setChecksHook(() => f.setHead("c".repeat(40)));
    if (scenario === "base_drift") f.setChecksHook(() => f.setBase("c".repeat(40)));
    if (scenario === "description_drift") f.setChecksHook(() => f.setBody("Changed during observation"));
    if (scenario === "review_head_drift") f.setReviewsHook(() => f.setHead("c".repeat(40)));
    if (scenario === "invalid_time") f.setReviews([currentReview(f, { submittedAt: "invalid" })]);
    if (scenario === "unknown_state") f.setReviews([currentReview(f, { state: "UNKNOWN" })]);
    const before = retryState(f);
    expect((await f.retry()).status).toBe(["closed", "head", "review_head_drift"].includes(scenario) ? 409 : 502);
    expect(retryState(f)).toEqual(before);
    expect(f.repositories.claimNextReviewJob()).toBeNull();
  } finally {
    f.database.close();
  }
});

test.each([
  "APPROVED",
  "CHANGES_REQUESTED",
  "COMMENTED",
  "equal_epoch",
  "same_second_APPROVED",
  "same_second_CHANGES_REQUESTED",
  "same_second_COMMENTED",
])("an authenticated exact-head %s completion cannot be overridden by a fresh manual epoch", async (state) => {
  const f = await fixture(":memory:", "runtime_failure");
  try {
    f.setReviews([
      currentReview(f, {
        state: state === "equal_epoch" ? "APPROVED" : state.replace("same_second_", ""),
        ...(state === "equal_epoch" ? { submittedAt: f.claimed.requestEpoch! } : {}),
        ...(state.startsWith("same_second_")
          ? { submittedAt: new Date(Math.floor(Date.parse(f.claimed.requestEpoch!) / 1_000) * 1_000).toISOString() }
          : {}),
        ...(state.endsWith("COMMENTED") ? { body: `Review\n${commentReviewMarker(f.claimed.headSha)}` } : {}),
      }),
    ]);
    const before = retryState(f);
    expect((await f.retry()).status).toBe(409);
    expect(retryState(f)).toEqual(before);
  } finally {
    f.database.close();
  }
});

test.each([
  "other_author",
  "other_head",
  "old_review",
  "dismissed",
  "pending",
  "ordinary_comment",
  "formal_mode_comment",
])("%s does not become a new formal or comment-review completion", async (scenario) => {
  const f = await fixture(":memory:", "runtime_failure");
  try {
    const review = currentReview(f, {
      ...(scenario === "other_author" ? { login: "someone-else" } : {}),
      ...(scenario === "other_head" ? { commitId: "c".repeat(40) } : {}),
      ...(scenario === "old_review"
        ? {
            submittedAt: new Date(
              Math.floor(Date.parse(f.claimed.requestEpoch!) / 1_000) * 1_000 - 1_000,
            ).toISOString(),
          }
        : {}),
      ...(scenario === "dismissed" ? { state: "DISMISSED" } : {}),
      ...(scenario === "pending" ? { state: "PENDING", submittedAt: "" } : {}),
      ...(scenario.includes("comment") ? { state: "COMMENTED", body: "ordinary conversation" } : {}),
      ...(scenario === "formal_mode_comment" ? { body: commentReviewMarker(f.claimed.headSha) } : {}),
    });
    if (scenario === "formal_mode_comment") f.setRequestedReviewers(["reviewer"]);
    f.setReviews(scenario === "dismissed" ? [currentReview(f, { id: 0 }), review] : [review]);
    expect((await f.retry()).status).toBe(202);
    expect(f.repositories.queuedReviewDepth()).toBe(1);
  } finally {
    f.database.close();
  }
});

test.each([
  "controller_summary_rejected",
  "controller_lanes_exhausted",
  "publication_ambiguous",
  "publication_retry_exhausted",
  "security_violation",
  "self_review_unpublishable",
  "request_not_active",
  "operator_stopped",
  "review_session_stale",
])("%s remains terminal and never advertises failed retry", async (code) => {
  const f = await fixture(":memory:", code);
  try {
    expect(isRetryableReviewFailure("upstream_server_error", code)).toBeFalse();
    expect(f.repositories.getOperatorRetryableFailedReview(f.claimed.id)).toBeUndefined();
    expect((await f.retry()).status).toBe(409);
    expect(f.remoteReads()).toEqual({ viewer: 0, reviews: 0 });
    expect(f.repositories.dashboardStatus().jobs.find((job) => job.id === f.claimed.id)?.retryable).not.toBe(true);
    expect(f.repositories.dashboardReviewExecutions()[0]).not.toHaveProperty("retryable");
    expect(f.repositories.claimNextReviewJob()).toBeNull();
  } finally {
    f.database.close();
  }
});

test.each([
  "POST_FENCED",
  "AMBIGUOUS",
  "RECONCILING",
  "CONFIRMED",
  "ABSENT",
  "orphan",
])("%s publication evidence fences failed retry before and during GitHub observation", async (state) => {
  for (const during of [false, true]) {
    const f = await fixture(":memory:", "runtime_failure");
    try {
      const install = () => {
        fence(f, state === "orphan" ? "AMBIGUOUS" : state, state !== "orphan");
      };
      if (during) f.setChecksHook(install);
      else install();
      const jobs = f.database.sqlite.query("SELECT * FROM review_jobs").all();
      expect((await f.retry()).status).toBe(409);
      expect(f.database.sqlite.query("SELECT * FROM review_jobs").all()).toEqual(jobs);
      expect(f.repositories.getOperatorRetryableFailedReview(f.claimed.id)).toBeUndefined();
      expect(f.repositories.dashboardStatus().jobs.find((job) => job.id === f.claimed.id)?.retryable).not.toBe(true);
      expect(f.repositories.dashboardReviewExecutions()[0]).not.toHaveProperty("retryable");
    } finally {
      f.database.close();
    }
  }
});

test.each([
  "disabled",
  "policy",
  "policy_digest",
  "ci",
  "ci_update",
  "completion",
  "competing",
  "stop",
  "aba",
  "job_head",
  "job_epoch",
])("transactional recapture rejects %s arriving during remote reads without cancelling newer work", async (scenario) => {
  const f = await fixture(":memory:", "runtime_failure");
  try {
    let afterInterference: ReturnType<typeof retryState> | undefined;
    let newer: ReviewJob | undefined;
    f.setChecksHook(async () => {
      f.setChecksHook(undefined);
      if (scenario === "disabled")
        f.database.sqlite.query("UPDATE repositories SET enabled = 0 WHERE id = 'repo'").run();
      if (scenario === "policy")
        f.database.sqlite
          .query("UPDATE repositories SET required_ci_checks = '[\"new-check\"]' WHERE id = 'repo'")
          .run();
      if (scenario === "policy_digest")
        f.database.sqlite.query("UPDATE repositories SET policy_digest = ? WHERE id = 'repo'").run("f".repeat(64));
      if (scenario === "ci") f.repositories.recordCiSnapshot("repo", 7, f.claimed.headSha, "FAILED");
      if (scenario === "ci_update")
        f.database.sqlite.query("UPDATE ci_snapshots SET status = 'FAILED' WHERE repository_id = 'repo'").run();
      if (scenario === "job_head")
        f.database.sqlite.query("UPDATE review_jobs SET head_sha = ? WHERE id = ?").run("d".repeat(40), f.claimed.id);
      if (scenario === "job_epoch")
        f.database.sqlite
          .query("UPDATE review_jobs SET evidence_epoch = ? WHERE id = ?")
          .run("f".repeat(64), f.claimed.id);
      if (scenario === "completion")
        f.repositories.recordCompletedReviewSnapshot({
          repositoryId: "repo",
          pullRequestNumber: 7,
          headSha: f.claimed.headSha,
          status: "RESOLVED",
          reviewState: "APPROVED",
          submittedAt: currentReview(f).submittedAt,
        });
      if (["competing", "stop"].includes(scenario)) {
        const ci = f.repositories.recordCiSnapshot("repo", 7, "c".repeat(40), "PASSED");
        newer = f.repositories.enqueueReviewForPassedHead(
          "repo",
          7,
          "c".repeat(40),
          {
            ...admissionFor(f),
            baseSha: "d".repeat(40),
          },
          ci,
          true,
          0,
          "manual",
        )!;
        if (scenario === "stop") {
          expect(f.repositories.cancelDashboardJob(newer.id, "cancelled_by_dashboard").outcome).toBe("cancelled");
          f.repositories.recordCiSnapshot("repo", 7, f.claimed.headSha, "PASSED");
        }
      }
      if (scenario === "aba") {
        expect(await f.api.retryReview!(f.claimed.id)).toBe("requeued");
        newer = f.repositories.claimNextReviewJob()!;
        failRuntime(f.repositories, newer);
        // Restore the old job epoch to model ABA: the new immutable run still
        // has a different id/attempt, so an old capture cannot be resurrected.
        f.database.sqlite
          .query("UPDATE review_jobs SET evidence_epoch = ?, request_epoch = ? WHERE id = ?")
          .run(f.claimed.evidenceEpoch!, f.claimed.requestEpoch!, f.claimed.id);
      }
      afterInterference = retryState(f);
    });
    expect((await f.retry()).status).toBe(409);
    expect(afterInterference).toBeDefined();
    expect(retryState(f)).toEqual(afterInterference!);
    if (scenario === "competing") expect(f.repositories.claimNextReviewJob()?.id).toBe(newer!.id);
    else expect(f.repositories.claimNextReviewJob()).toBeNull();
    if (scenario === "stop") expect(f.repositories.getOperatorStoppedReview(newer!.id)).toBeDefined();
  } finally {
    f.database.close();
  }
});

test.each([
  "null",
  "wrong_pr",
  "stale_epoch",
  "wrong_head",
  "forged_epoch",
  "wrong_ci",
])("failed retry rolls back callback writes when admission returns %s", async (scenario) => {
  const f = await fixture(":memory:", "runtime_failure");
  try {
    const captured = f.repositories.getOperatorRetryableFailedReview(f.claimed.id)!;
    const admission = admissionFor(f);
    const before = retryState(f);
    const result = f.repositories.retryOperatorFailedReview(captured, admission, () => {
      f.repositories.recordCiSnapshot(
        "repo",
        7,
        f.claimed.headSha,
        "PASSED",
        undefined,
        false,
        admission.ciFingerprint,
      );
      if (scenario === "null") return null;
      if (scenario === "wrong_pr") return { ...f.claimed, state: "QUEUED", pullRequestNumber: 8 };
      if (scenario === "wrong_head") return { ...f.claimed, state: "QUEUED", headSha: "d".repeat(40) };
      const queued = f.repositories.enqueueReviewForPassedHead(
        "repo",
        7,
        f.claimed.headSha,
        {
          ...admission,
          requestEpoch: scenario === "stale_epoch" ? captured.requestEpoch : admission.requestEpoch,
        },
        undefined,
        true,
        0,
        "manual",
      );
      if (scenario === "forged_epoch")
        f.database.sqlite
          .query("UPDATE review_jobs SET evidence_epoch = ? WHERE id = ?")
          .run("e".repeat(64), captured.id);
      if (scenario === "wrong_ci") f.repositories.recordCiSnapshot("repo", 7, f.claimed.headSha, "FAILED");
      return queued;
    });
    expect(result).toBe("blocked_stale");
    expect(retryState(f)).toEqual(before);
  } finally {
    f.database.close();
  }
});

test("captured run identity and attempt are required independently of matching job epochs", async () => {
  const f = await fixture(":memory:", "runtime_failure");
  try {
    const captured = f.repositories.getOperatorRetryableFailedReview(f.claimed.id)!;
    const admission = admissionFor(f);
    const before = retryState(f);
    let callbacks = 0;
    for (const stale of [
      { ...captured, runId: "older-run" },
      { ...captured, attempt: captured.attempt + 1 },
    ]) {
      expect(
        f.repositories.retryOperatorFailedReview(stale, admission, () => {
          callbacks++;
          return null;
        }),
      ).toBe("blocked_stale");
    }
    expect(callbacks).toBe(0);
    expect(retryState(f)).toEqual(before);
  } finally {
    f.database.close();
  }
});

test("failed retry refreshes coherent base, description, and CI without rewriting the old failed run", async () => {
  const f = await fixture(":memory:", "runtime_failure");
  try {
    const oldRun = f.database.sqlite.query("SELECT * FROM review_runs WHERE id = ?").get(f.claimed.claimToken!);
    f.setBase("c".repeat(40));
    f.setBody("Updated requirements before explicit retry");
    f.setChecks([{ name: "test", state: "SUCCESS", bucket: "pass", link: null, workflow: null }]);
    expect((await f.retry()).status).toBe(202);
    const next = f.repositories.claimNextReviewJob()!;
    expect(next.baseSha).toBe("c".repeat(40));
    expect(next.headSha).toBe(f.claimed.headSha);
    expect(next.observedDescriptionDigest).not.toBe(f.claimed.observedDescriptionDigest);
    expect(next.ciFingerprint).not.toBe(f.claimed.ciFingerprint);
    expect(next.evidenceEpoch).not.toBe(f.claimed.evidenceEpoch);
    expect(f.database.sqlite.query("SELECT * FROM review_runs WHERE id = ?").get(f.claimed.claimToken!)).toEqual(
      oldRun,
    );
  } finally {
    f.database.close();
  }
});

test.each(["ci", "self_review"])("failed retry cannot bypass current %s policy", async (scenario) => {
  const f = await fixture(":memory:", "runtime_failure");
  try {
    if (scenario === "ci") {
      f.database.sqlite.query("UPDATE repositories SET require_passed_ci = 1 WHERE id = 'repo'").run();
      f.setChecks([{ name: "test", state: "FAILURE", bucket: "fail", link: null, workflow: null }]);
    } else {
      f.database.sqlite.query("UPDATE repositories SET comment_on_self_review = 0 WHERE id = 'repo'").run();
      f.setViewer("author");
    }
    const before = retryState(f);
    expect((await f.retry()).status).toBe(409);
    expect(retryState(f)).toEqual(before);
    expect(f.repositories.claimNextReviewJob()).toBeNull();
  } finally {
    f.database.close();
  }
});

test.each([
  false,
  true,
])("failed assignment retry preserves request and card lineage (changed base=%s)", async (changedBase) => {
  const f = await fixture(":memory:", "runtime_failure", "assignment");
  try {
    expect(f.claimed.requestAuthority).toBe("assignment");
    const captured = f.repositories.getOperatorRetryableFailedReview(f.claimed.id)!;
    expect(captured).toMatchObject({
      requestAuthority: "assignment",
      request: { headSha: f.claimed.headSha, requestEpoch: f.claimed.requestEpoch, clearedAt: null },
    });
    expect(f.repositories.dashboardStatus().cards).toMatchObject([{ kind: "INACTIVE", retryable: true }]);
    const oldRun = f.database.sqlite.query("SELECT * FROM review_runs WHERE id = ?").get(captured.runId);
    const oldRequest = f.database.sqlite.query("SELECT * FROM review_requests").get();
    if (changedBase) f.setBase("c".repeat(40));
    expect((await f.retry()).status).toBe(202);
    expect(f.remoteReads()).toEqual({ viewer: 1, reviews: 1 });
    const queuedCard = f.repositories.dashboardStatus().cards[0];
    expect(queuedCard).toMatchObject({ kind: "QUEUED", cancellable: true });
    if (changedBase) expect(queuedCard?.jobId).not.toBe(captured.id);
    else expect(queuedCard?.jobId).toBe(captured.id);
    const next = f.repositories.claimNextReviewJob()!;
    expect(queuedCard?.jobId).toBe(next.id);
    expect(next).toMatchObject({ state: "RUNNING", requestAuthority: "manual", headSha: captured.headSha });
    expect(next.evidenceEpoch).not.toBe(captured.evidenceEpoch);
    expect(f.database.sqlite.query("SELECT * FROM review_runs WHERE id = ?").get(captured.runId)).toEqual(oldRun);
    expect(f.database.sqlite.query("SELECT * FROM review_requests").get()).toEqual(oldRequest);
    failRuntime(f.repositories, next);
    expect(f.repositories.dashboardStatus().cards).toMatchObject([
      { kind: "INACTIVE", tag: "FAILED", jobId: next.id, retryable: true },
    ]);
    expect(f.database.sqlite.query("SELECT * FROM review_requests").get()).toEqual(oldRequest);
  } finally {
    f.database.close();
  }
});

test.each(["head", "request"])("a newer %s remains authoritative over a retried assignment card", async (change) => {
  const f = await fixture(":memory:", "runtime_failure", "assignment");
  try {
    expect((await f.retry()).status).toBe(202);
    const next = f.repositories.claimNextReviewJob()!;
    failRuntime(f.repositories, next);
    const newHead = change === "head" ? "c".repeat(40) : next.headSha;
    f.repositories.upsertReviewRequest({
      repositoryId: "repo",
      pullRequestNumber: 7,
      source: "poll",
      headSha: newHead,
      requestedAt: new Date(Date.parse(next.requestEpoch!) + 1_000).toISOString(),
    });
    f.repositories.recordCiSnapshot("repo", 7, newHead, "PASSED");
    const card = f.repositories.dashboardStatus().cards[0];
    expect(card?.headSha).toBe(newHead);
    expect(card?.kind).not.toBe("INACTIVE");
    expect(card?.retryable).not.toBe(true);
  } finally {
    f.database.close();
  }
});

test.each([
  "removed",
  "missing",
  "head_changed",
  "epoch_changed",
])("failed assignment with %s durable request refuses both initial capture and admission recapture", async (scenario) => {
  for (const during of [false, true]) {
    const f = await fixture(":memory:", "runtime_failure", "assignment");
    try {
      const captured = f.repositories.getOperatorRetryableFailedReview(f.claimed.id)!;
      let expected: ReturnType<typeof retryState> | undefined;
      const changeRequest = () => {
        if (scenario === "removed")
          f.repositories.clearReviewRequest("repo", 7, "review_request_removed", f.claimed.headSha);
        else if (scenario === "missing")
          f.database.sqlite.query("DELETE FROM review_requests WHERE repository_id = 'repo'").run();
        else
          f.repositories.upsertReviewRequest({
            repositoryId: "repo",
            pullRequestNumber: 7,
            source: "poll",
            headSha: scenario === "head_changed" ? "c".repeat(40) : f.claimed.headSha,
            requestedAt: new Date(Date.parse(captured.requestEpoch) + 1_000).toISOString(),
          });
        expected = retryState(f);
      };
      if (during) f.setReviewsHook(changeRequest);
      else changeRequest();
      expect((await f.retry()).status).toBe(409);
      expect(expected).toBeDefined();
      expect(retryState(f)).toEqual(expected!);
      expect(f.repositories.getOperatorRetryableFailedReview(f.claimed.id)).toBeUndefined();
      expect(f.repositories.dashboardStatus().cards.some((card) => card.retryable === true)).toBeFalse();
      let callbacks = 0;
      expect(
        f.repositories.retryOperatorFailedReview(captured, admissionFor(f), () => {
          callbacks++;
          return null;
        }),
      ).toBe("blocked_stale");
      expect(callbacks).toBe(0);
      expect(f.repositories.claimNextReviewJob()).toBeNull();
    } finally {
      f.database.close();
    }
  }
});

test("assignment recapture compares the actual request row even when its effective epoch is unchanged", async () => {
  const f = await fixture(":memory:", "runtime_failure", "assignment");
  try {
    const captured = f.repositories.getOperatorRetryableFailedReview(f.claimed.id)!;
    f.setReviewsHook(() => {
      f.database.sqlite
        .query("UPDATE review_requests SET observed_at = ? WHERE repository_id = 'repo'")
        .run(new Date(Date.parse(captured.requestEpoch) + 1_000).toISOString());
    });
    const oldJobs = f.database.sqlite.query("SELECT * FROM review_jobs").all();
    expect((await f.retry()).status).toBe(409);
    expect(f.repositories.getOperatorRetryableFailedReview(f.claimed.id)).toMatchObject({
      requestEpoch: captured.requestEpoch,
    });
    expect(f.database.sqlite.query("SELECT * FROM review_jobs").all()).toEqual(oldJobs);
    expect(f.repositories.claimNextReviewJob()).toBeNull();
  } finally {
    f.database.close();
  }
});

test.each([
  "removed",
  "different_viewer",
  "self_author",
  "removed_during_reviews",
  "unreadable_reviewers",
])("assignment retry rejects %s rather than converting the assignment to comment mode", async (scenario) => {
  const f = await fixture(":memory:", "runtime_failure", "assignment");
  try {
    if (scenario === "removed") f.setRequestedReviewers([]);
    if (scenario === "different_viewer") f.setViewer("another-viewer");
    if (scenario === "self_author") {
      f.setViewer("author");
      f.setRequestedReviewers(["author"]);
    }
    if (scenario === "removed_during_reviews") f.setReviewsHook(() => f.setRequestedReviewers([]));
    if (scenario === "unreadable_reviewers") {
      const getPullRequest = f.gateway.getPullRequest;
      f.gateway.getPullRequest = async (pr) => {
        const pullRequest = await getPullRequest(pr);
        throw new Error(`GitHub could not read requested reviewers for PR ${pullRequest.number}`);
      };
    }
    const before = retryState(f);
    expect((await f.retry()).status).toBe(scenario === "unreadable_reviewers" ? 502 : 409);
    expect(retryState(f)).toEqual(before);
    expect(f.repositories.claimNextReviewJob()).toBeNull();
  } finally {
    f.database.close();
  }
});
