import { expect, test } from "bun:test";
import { dispatchDaemonWebhook, interpretGitHubPullRequestEvent, seedRepositoryPolicies, startDaemonLifecycle } from "../src/cli/main.js";
import { createDashboardControls, createReviewIngress } from "../src/cli/daemon/run.js";
import { policyReviewConfigId } from "../src/cli/policy-identity.js";
import { parseConfig } from "../src/config/load.js";
import { createProductionRuntime } from "../src/runtime/production.js";
import { ParangDatabase } from "../src/storage/database.js";
import { makeDescriptionSnapshotKey, Repositories } from "../src/storage/repositories.js";
import { ReviewIngressDispatcher } from "../src/ingress/dispatch.js";
import { durableGitHubTargets, githubWebhookReviewIntent, manualGitHubReviewIntent } from "../src/ingress/github.js";
import type { ParangConfig } from "../src/config/types.js";
import type { CiObservation } from "../src/workers/ci-gate.js";
import { LEGACY_PUBLICATION_STALE_ERROR } from "../src/storage/repository-types.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";

const repository = { id: "repo-1", provider: "github" as const, externalId: "123", owner: "acme", name: "widget", defaultBranch: "main", enabled: true, reviewConfigId: "c".repeat(64) };
const headSha = "a".repeat(40);
const reviewDescription = createDescriptionObservationV1({ title: "Fixture review", body: "Fixture review body" });
const reviewDescriptionIdentity = { observedDescriptionDigest: reviewDescription.observedDescriptionDigest, projectionDigest: reviewDescription.projection.projectionDigest } as const;
const reviewJobIdentity = (baseSha: string, reviewConfigId: string) => ({ baseSha, reviewConfigId, ...reviewDescriptionIdentity });
const reviewObservationIdentity = (repositoryId: string, pullRequestNumber: number, headSha: string, baseSha: string, reviewConfigId: string) => ({
  baseSha,
  reviewConfigId,
  snapshotKey: makeDescriptionSnapshotKey({ repositoryId, pullRequestNumber, headSha, baseSha, observedDescriptionDigest: reviewDescriptionIdentity.observedDescriptionDigest }),
  ...reviewDescriptionIdentity,
  intentProjection: reviewDescription.projection,
  ciFingerprint: "f".repeat(64),
});

function seedControllerLanesExhausted(database: ParangDatabase, repositories: Repositories, configured: typeof repository, pullRequestNumber: number, diagnostics: { readonly category: string; readonly rootError?: string; readonly retryable?: boolean }, generation = 1): { readonly jobId: string; readonly snapshotId: string } {
  const baseSha = "b".repeat(40);
  const queued = repositories.recordCiAndEnqueue(configured.id, pullRequestNumber, headSha, "PASSED", undefined, reviewJobIdentity(baseSha, configured.reviewConfigId!));
  if (!queued) throw new Error("exhausted controller fixture was not queued");
  const claimed = repositories.claimNextReviewJob();
  if (!claimed?.claimToken) throw new Error("exhausted controller fixture was not claimed");
  repositories.failReviewJob(claimed.id, claimed.claimToken, "controller_lanes_exhausted", { phase: "controller", code: "controller_lanes_exhausted" }, { kind: "lane_exhausted", code: "controller_lanes_exhausted", detail: { phase: "controller", code: "controller_lanes_exhausted" }, retry: "none", phase: "controller" });
  const timestamp = new Date().toISOString();
  const sessionId = `${claimed.id}-generation-${generation}`;
  database.sqlite.query("INSERT INTO review_sessions (id, repository_id, pull_request_number, head_sha, base_sha, preset_id, generation, task_id, job_id, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'FAILED', ?, ?)")
    .run(sessionId, configured.id, pullRequestNumber, headSha, baseSha, configured.reviewConfigId, generation, `${sessionId}-task`, claimed.id, timestamp, timestamp);
  for (const lane of ["A1", "A2", "A3", "A4", "A5"]) database.sqlite.query("INSERT INTO review_lane_allocations (id, session_id, generation, lane, attempt, max_attempts, state, terminal_json, created_at, updated_at, finished_at, protocol_session_nonce, protocol_lane_nonce, snapshot_digest) VALUES (?, ?, ?, ?, 1, 2, 'FAILED', ?, ?, ?, ?, ?, ?, ?)")
    .run(`${sessionId}-${lane}`, sessionId, generation, lane, JSON.stringify({ lane, ...diagnostics }), timestamp, timestamp, timestamp, `${sessionId}-protocol`, `${sessionId}-${lane}-protocol`, "d".repeat(64));
  const snapshotId = repositories.recordCiSnapshot(configured.id, pullRequestNumber, headSha, "PASSED");
  return { jobId: claimed.id, snapshotId };
}

test("daemon configuration rejects removed Pi selectors", () => {
  expect(() => parseConfig({ providers: {}, repositories: [], pi_harness_profile: "pi-v1" }))
    .toThrow("config.pi_harness_profile: is not supported");
  expect(() => parseConfig({
    providers: { github: {} },
    repositories: [{
      id: repository.id,
      provider: repository.provider,
      externalId: repository.externalId,
      owner: repository.owner,
      name: repository.name,
      defaultBranch: repository.defaultBranch,
      enabled: repository.enabled,
      piHarnessEnabled: false,
    }],
  })).toThrow("repositories[0].piHarnessEnabled: is not supported");
});

test("daemon policy identity binds the controller execution contract", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = {
      id: repository.id,
      provider: repository.provider,
      externalId: repository.externalId,
      owner: repository.owner,
      name: repository.name,
      defaultBranch: repository.defaultBranch,
      enabled: repository.enabled,
    } as const;
    const config: ParangConfig = { providers: { github: { apiUrl: "https://api.github.com" } }, repositories: [configured] };
    seedRepositoryPolicies(config, repositories);
    expect(repositories.listRepositories()[0]?.reviewConfigId).toBe(policyReviewConfigId(configured, config.providers));
    expect(policyReviewConfigId(configured, config.providers)).not.toBe(policyReviewConfigId(configured, {}));
  } finally {
    database.close();
  }
});

test("daemon startup reconciles a stale repository policy identity without changing lifecycle state", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = {
      id: repository.id,
      provider: repository.provider,
      externalId: repository.externalId,
      owner: repository.owner,
      name: repository.name,
      defaultBranch: repository.defaultBranch,
      enabled: true,
      commentOnSelfReview: false,
    };
    const config: ParangConfig = { providers: { github: { apiUrl: "https://api.github.com" } }, repositories: [configured] };
    repositories.upsertRepository({ ...configured, reviewConfigId: "0".repeat(64), webhookUrl: "https://parang.example/hook", webhookId: 42 });

    seedRepositoryPolicies(config, repositories);

    expect(repositories.listRepositories()[0]).toMatchObject({
      reviewConfigId: policyReviewConfigId(configured, config.providers),
      commentOnSelfReview: false,
      webhookUrl: "https://parang.example/hook",
      webhookId: 42,
    });
  } finally {
    database.close();
  }
});

test("daemon ingress target provider follows repository add, remove, and disabled state", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const targetRepository = { ...repository, id: "target-repo", externalId: "acme/widget", owner: "acme", name: "widget", reviewConfigId: "c".repeat(64), enabled: true, useWebhook: true };
    const targets = durableGitHubTargets(repositories);
    const pullRequestUrl = "https://github.com/acme/widget/pull/7";
    const webhook = {
      deliveryId: "target-delivery",
      event: "pull_request" as const,
      payload: {
        action: "opened",
        number: 7,
        repository: { full_name: targetRepository.externalId },
        pull_request: { number: 7, html_url: pullRequestUrl, head: { sha: headSha }, base: { sha: baseSha } },
        sender: { login: "owner" },
      },
    };

    expect(() => manualGitHubReviewIntent(pullRequestUrl, "daemon", targets)).toThrow("enabled configured repository");
    expect(githubWebhookReviewIntent(webhook, targets)).toBeUndefined();

    repositories.upsertRepository(targetRepository);
    expect(manualGitHubReviewIntent(pullRequestUrl, "daemon", targets)).toMatchObject({ repositoryId: targetRepository.id, presetId: targetRepository.reviewConfigId });
    expect(githubWebhookReviewIntent(webhook, targets)).toMatchObject({ repositoryId: targetRepository.id, pullRequestNumber: 7 });

    expect(repositories.removeRepository(targetRepository.id)).toBeTrue();
    expect(() => manualGitHubReviewIntent(pullRequestUrl, "daemon", targets)).toThrow("enabled configured repository");
    expect(githubWebhookReviewIntent(webhook, targets)).toBeUndefined();

    repositories.upsertRepository({ ...targetRepository, enabled: false });
    expect(() => manualGitHubReviewIntent(pullRequestUrl, "daemon", targets)).toThrow("enabled configured repository");
    expect(githubWebhookReviewIntent(webhook, targets)).toBeUndefined();
  } finally {
    database.close();
  }
});

test("manual review resolves an open PR without requiring a GitHub reviewer assignment", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = { ...repository, externalId: "acme/widget", reviewConfigId: "c".repeat(64), requirePassedCi: false };
    repositories.upsertRepository(configured);
    repositories.upsertReviewRequest({ repositoryId: configured.id, pullRequestNumber: 4669, headSha, requestedAt: "2026-08-23T00:00:00Z", requestEpoch: "2026-08-23T00:00:00Z", source: "poll" });
    repositories.clearReviewRequest(configured.id, 4669, "request_not_active", headSha);
    let resolved = 0;
    let discovered = 0;
    const manualDescription = createDescriptionObservationV1({ title: "Draft review", body: "Manual review body" });
    const ingress = createReviewIngress(repositories, {
      resolvePullRequest: async (_repository: unknown, pullRequestNumber: number) => { resolved += 1; return pullRequestNumber === 4669 ? { headSha, baseSha: "b".repeat(40), observedDescriptionDigest: manualDescription.observedDescriptionDigest, projectionDigest: manualDescription.projection.projectionDigest, intentProjection: manualDescription.projection } : undefined; },
      discoverOpenPullRequests: async () => { discovered += 1; return []; },
      refreshCi: async () => ({ repositoryId: configured.id, pullRequestNumber: 4669, headSha, baseSha: "b".repeat(40), reviewConfigId: configured.reviewConfigId, status: "FAILED", running: true, ciFingerprint: "f".repeat(64), observedDescriptionDigest: manualDescription.observedDescriptionDigest, projectionDigest: manualDescription.projection.projectionDigest, intentProjection: manualDescription.projection }),
      executeReview: async () => ({ verdict: "OWNER_CONFIRMATION_REQUIRED" }),
    } as never);
    const intent = manualGitHubReviewIntent("https://github.com/acme/widget/pull/4669", "dashboard", ingress.targets);
    expect(await ingress.reviews.dispatch(intent)).toBe("accepted");
    expect(resolved).toBe(1);
    expect(discovered).toBe(0);
    expect(database.sqlite.query<{ state: string; head_sha: string; request_authority: string }, []>("SELECT state, head_sha, request_authority FROM review_jobs ORDER BY requested_at DESC LIMIT 1").get()).toEqual({ state: "QUEUED", head_sha: headSha, request_authority: "manual" });
    expect(database.sqlite.query<{ observed_description_digest: string; projection_digest: string }, []>("SELECT observed_description_digest, projection_digest FROM review_jobs ORDER BY requested_at DESC LIMIT 1").get()).toEqual({ observed_description_digest: manualDescription.observedDescriptionDigest, projection_digest: manualDescription.projection.projectionDigest });
    expect(database.sqlite.query<{ count: number }, [string, number, string, string]>("SELECT COUNT(*) AS count FROM review_description_snapshots WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND base_sha = ?").get(configured.id, 4669, headSha, "b".repeat(40))).toEqual({ count: 1 });
    expect(database.sqlite.query<{ status: string; running: number }, []>("SELECT status, running FROM ci_snapshots ORDER BY observed_at DESC LIMIT 1").get()).toEqual({ status: "FAILED", running: 1 });
    expect(repositories.dashboardStatus().cards).toMatchObject([{ kind: "QUEUED", pullRequestNumber: 4669, headSha, gate: { kind: "CI_RUNNING" } }]);
    repositories.upsertReviewRequest({ repositoryId: configured.id, pullRequestNumber: 4669, headSha, requestedAt: "2026-08-24T00:00:00Z", requestEpoch: "2026-08-24T00:00:00Z", source: "poll" });
    repositories.clearReviewRequest(configured.id, 4669, "request_not_active", headSha);
    expect(database.sqlite.query<{ state: string }, []>("SELECT state FROM review_jobs ORDER BY requested_at DESC LIMIT 1").get()).toEqual({ state: "QUEUED" });
  } finally {
    database.close();
  }
});

test("manual admission rejects a head/base-only resolution", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = { ...repository, externalId: "acme/widget", reviewConfigId: "c".repeat(64), requirePassedCi: false };
    repositories.upsertRepository(configured);
    const ingress = createReviewIngress(repositories, {
      resolvePullRequest: async () => ({ headSha, baseSha: "b".repeat(40) }),
      refreshCi: async () => ({ repositoryId: configured.id, pullRequestNumber: 4669, headSha, baseSha: "b".repeat(40), reviewConfigId: configured.reviewConfigId, status: "PASSED" }),
      executeReview: async () => ({ verdict: "OWNER_CONFIRMATION_REQUIRED" }),
    } as never);
    const intent = manualGitHubReviewIntent("https://github.com/acme/widget/pull/4669", "dashboard", ingress.targets);
    expect(await ingress.reviews.dispatch(intent)).toBe("stale");
    expect(database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM review_jobs").get()).toEqual({ count: 0 });
  } finally {
    database.close();
  }
});

const baseSha = "b".repeat(40);

test("composed dashboard session cancellation commits before exactly one runtime abort", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({ ...repository, externalId: "acme/widget", reviewConfigId: "c".repeat(64) });
    repositories.admitControllerSession({ repositoryId: repository.id, pullRequestNumber: 7, headSha, baseSha, presetId: "c".repeat(64), generation: 1 }, "dashboard-session", "dashboard-task");
    const aborts: Array<{ readonly sessionId: string; readonly reason: string }> = [];
    const runtime = {
      refreshCi: async () => undefined,
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      abortReviewSession(sessionId: string, reason: string): void {
        const durable = database.sqlite.query<{ state: string; cancellation_reason: string | null }, [string]>("SELECT state, cancellation_reason FROM review_sessions WHERE id = ?").get(sessionId);
        expect(durable).toEqual({ state: "CANCELLED", cancellation_reason: reason });
        aborts.push({ sessionId, reason });
      },
    };
    const repositoryLifecycle = { list: () => [], status: () => [], add: () => {}, remove: () => true };
    const ingress = {
      targets: durableGitHubTargets(repositories),
      reviews: new ReviewIngressDispatcher({ repositories, resolver: { resolve: async () => undefined }, queue: () => {} }),
    };
    const controls = createDashboardControls(repositories, runtime, 3, repositoryLifecycle, ingress);
    const sessions = controls.sessions;
    if (sessions === undefined) throw new Error("dashboard session controls are missing");

    expect(await sessions.cancel("dashboard-session")).toBe("cancelled");
    expect(aborts).toEqual([{ sessionId: "dashboard-session", reason: "cancelled_by_dashboard" }]);
    expect(database.sqlite.query<{ state: string; cancellation_reason: string | null }, [string]>("SELECT state, cancellation_reason FROM review_sessions WHERE id = ?").get("dashboard-session"))
      .toEqual({ state: "CANCELLED", cancellation_reason: "cancelled_by_dashboard" });
  } finally {
    database.close();
  }
});

test("dashboard retry maps runtime validation errors to a precise blocked outcome", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const queued = repositories.recordCiAndEnqueue(repository.id, 4720, headSha, "PASSED", undefined, reviewJobIdentity(baseSha, repository.reviewConfigId!));
    if (!queued) throw new Error("expected retry fixture job");
    const claimed = repositories.claimNextReviewJob();
    if (!claimed?.claimToken) throw new Error("expected retry fixture claim");
    repositories.failReviewJob(claimed.id, claimed.claimToken, "controller synthesis failed: transient provider response");
    const runtime = {
      refreshCi: async () => undefined,
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      retryReviewJobRequest: async () => { throw new TypeError("exact-head review-request evidence is unavailable"); },
    };
    const repositoryLifecycle = { list: () => [], status: () => [], add: () => {}, remove: () => true };
    const ingress = { targets: durableGitHubTargets(repositories), reviews: new ReviewIngressDispatcher({ repositories, resolver: { resolve: async () => undefined }, queue: () => {} }) };
    const controls = createDashboardControls(repositories, runtime, 3, repositoryLifecycle, ingress);
    expect(await controls.retry?.(claimed.id)).toBe("blocked_stale");
    expect(database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(claimed.id)).toEqual({ state: "FAILED" });
  } finally { database.close(); }
});

test("dashboard retry migrates a legacy exhausted-budget job exactly once", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const queued = repositories.recordCiAndEnqueue(repository.id, 4602, headSha, "PASSED", undefined, reviewJobIdentity(baseSha, repository.reviewConfigId!));
    if (!queued) throw new Error("expected legacy retry fixture job");
    const claimed = repositories.claimNextReviewJob();
    if (!claimed?.claimToken) throw new Error("expected legacy retry fixture claim");
    repositories.failReviewJob(claimed.id, claimed.claimToken, `Review job ${claimed.id} exhausted its bounded controller generation restart budget`);
    const snapshotId = repositories.recordCiSnapshot(repository.id, 4602, headSha, "PASSED");
    const runtime = {
      refreshCi: async () => undefined,
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      retryReviewJobRequest: async () => ({ status: "requeued" as const, snapshotId, baseSha }),
    };
    const repositoryLifecycle = { list: () => [], status: () => [], add: () => {}, remove: () => true };
    const ingress = { targets: durableGitHubTargets(repositories), reviews: new ReviewIngressDispatcher({ repositories, resolver: { resolve: async () => undefined }, queue: () => {} }) };
    const controls = createDashboardControls(repositories, runtime, 3, repositoryLifecycle, ingress);
    expect(await controls.retry?.(claimed.id)).toBe("legacy_recovered");
    expect(await controls.retry?.(claimed.id)).toBe("not_found");
    expect(database.sqlite.query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM audit_log WHERE event_type = 'review.legacy_controller_budget.recovered' AND subject = ?").get(claimed.id)).toEqual({ count: 1 });
  } finally { database.close(); }
});

test("dashboard Restart uses the shared classifier, live guard, and durable idempotence", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const fixture = seedControllerLanesExhausted(database, repositories, repository, 4801, { category: "timeout", rootError: "temporary provider timeout", retryable: true });
    let validationCalls = 0;
    const runtime = {
      refreshCi: async () => undefined,
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      retryReviewJobRequest: async () => { validationCalls += 1; return { status: "requeued" as const, snapshotId: fixture.snapshotId, baseSha }; },
    };
    const repositoryLifecycle = { list: () => [], status: () => [], add: () => {}, remove: () => true };
    const ingress = { targets: durableGitHubTargets(repositories), reviews: new ReviewIngressDispatcher({ repositories, resolver: { resolve: async () => undefined }, queue: () => {} }) };
    const controls = createDashboardControls(repositories, runtime, 3, repositoryLifecycle, ingress);
    expect(await controls.retry?.(fixture.jobId)).toBe("restart_queued");
    expect(await controls.retry?.(fixture.jobId)).toBe("restart_already_applied");
    expect(validationCalls).toBe(1);
    expect(database.sqlite.query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM audit_log WHERE event_type = 'review.controller_lanes.restarted' AND subject = ?").get(fixture.jobId)).toEqual({ count: 1 });
  } finally { database.close(); }
});

test("dashboard Restart rejects deterministic/auth/schema generations before live validation", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    let validations = 0;
    const runtime = {
      refreshCi: async () => undefined,
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      retryReviewJobRequest: async () => { validations += 1; return "blocked_stale" as const; },
    };
    const repositoryLifecycle = { list: () => [], status: () => [], add: () => {}, remove: () => true };
    const ingress = { targets: durableGitHubTargets(repositories), reviews: new ReviewIngressDispatcher({ repositories, resolver: { resolve: async () => undefined }, queue: () => {} }) };
    const controls = createDashboardControls(repositories, runtime, 3, repositoryLifecycle, ingress);
    const authFixture = seedControllerLanesExhausted(database, repositories, repository, 4802, { category: "assistant_error", rootError: "HTTP 401 invalid API key", retryable: false });
    const schemaRepository = { ...repository, id: "schema-repo", externalId: "schema", owner: "acme", name: "schema", reviewConfigId: repository.reviewConfigId };
    repositories.upsertRepository(schemaRepository);
    const schemaFixture = seedControllerLanesExhausted(database, repositories, schemaRepository, 4803, { category: "completion_schema", rootError: "schema mismatch", retryable: false });
    expect(await controls.retry?.(authFixture.jobId)).toBe("restart_rejected_auth");
    expect(await controls.retry?.(schemaFixture.jobId)).toBe("restart_rejected_schema");
    expect(validations).toBe(0);
  } finally { database.close(); }
});

test("daemon runs at most three reviews concurrently and starts queued work as a worker frees", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    for (const pullRequestNumber of [7, 8, 9, 10]) {
      repositories.recordCiAndEnqueue(repository.id, pullRequestNumber, `${pullRequestNumber}`.repeat(40), "PASSED", undefined, reviewJobIdentity(baseSha, repository.reviewConfigId));
    }
    const started: number[] = [];
    const releases = new Map<number, () => void>();
    const waitForStarts = async (count: number): Promise<void> => {
      for (let attempt = 0; attempt < 50 && started.length < count; attempt += 1) await Bun.sleep(2);
      expect(started).toHaveLength(count);
    };
    const stop = startDaemonLifecycle(repositories, {
      refreshCi: async () => undefined,
      executeReview: async (job) => {
        started.push(job.pullRequestNumber);
        await new Promise<void>((resolve) => releases.set(job.pullRequestNumber, resolve));
        return { verdict: "APPROVED", detail: {} };
      },
      maxConcurrentReviews: 3,
      reconciliationIntervalMs: 60_000,
      reviewPollIntervalMs: 60_000,
    });

    await waitForStarts(3);
    expect(new Set(started).size).toBe(3);
    releases.get(started[0]!)!();
    await waitForStarts(4);
    expect(new Set(started).size).toBe(4);
    for (const release of releases.values()) release();
    await stop();
  } finally { database.close(); }
});

test("lifecycle auto-recovers admissible exhaustion once and skips rejects, backoff, and budget", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const transient = seedControllerLanesExhausted(database, repositories, repository, 4901, { category: "timeout", rootError: "temporary timeout", retryable: true });
    const rejected = seedControllerLanesExhausted(database, repositories, repository, 4902, { category: "completion_schema", rootError: "schema mismatch", retryable: false });
    const backoff = seedControllerLanesExhausted(database, repositories, repository, 4903, { category: "timeout", rootError: "temporary timeout", retryable: true });
    const budget = seedControllerLanesExhausted(database, repositories, repository, 4904, { category: "timeout", rootError: "temporary timeout", retryable: true });
    const timestamp = new Date().toISOString();
    database.sqlite.query("INSERT INTO audit_log (id, repository_id, event_type, subject, detail_json, created_at) VALUES (?, ?, 'review.controller_lanes.restarted', ?, '{}', ?)").run("backoff-audit", repository.id, backoff.jobId, timestamp);
    for (const id of ["budget-a", "budget-b", "budget-c"]) database.sqlite.query("INSERT INTO audit_log (id, repository_id, event_type, subject, detail_json, created_at) VALUES (?, ?, 'review.controller_lanes.restarted', ?, '{}', ?)").run(id, repository.id, budget.jobId, "2020-01-01T00:00:00.000Z");
    const snapshots = new Map([[transient.jobId, transient.snapshotId], [rejected.jobId, rejected.snapshotId], [backoff.jobId, backoff.snapshotId], [budget.jobId, budget.snapshotId]]);
    const runtime = {
      refreshCi: async () => undefined,
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      retryReviewJobRequest: async (job: { readonly id: string }) => ({ status: "requeued" as const, snapshotId: snapshots.get(job.id)!, baseSha }),
      reconciliationIntervalMs: 60_000,
      reviewPollIntervalMs: 60_000,
    };
    const stop = startDaemonLifecycle(repositories, runtime);
    await stop.startupReady;
    expect(database.sqlite.query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM audit_log WHERE event_type = 'review.controller_lanes.restarted' AND subject = ?").get(transient.jobId)).toEqual({ count: 1 });
    expect(database.sqlite.query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM audit_log WHERE event_type = 'review.controller_lanes.restarted' AND subject = ?").get(rejected.jobId)).toEqual({ count: 0 });
    expect(database.sqlite.query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM audit_log WHERE event_type = 'review.controller_lanes.restarted' AND subject = ?").get(backoff.jobId)).toEqual({ count: 1 });
    expect(database.sqlite.query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM audit_log WHERE event_type = 'review.controller_lanes.restarted' AND subject = ?").get(budget.jobId)).toEqual({ count: 3 });
    await stop();
  } finally { database.close(); }
});
const reviewIdentity = reviewJobIdentity(baseSha, repository.reviewConfigId);
const dispatchPassedReview = (repositories: Repositories) => async (observation: CiObservation): Promise<void> => {
  if (observation.baseSha === undefined || observation.reviewConfigId === undefined || observation.observedDescriptionDigest === undefined || observation.projectionDigest === undefined) return;
  repositories.recordCiAndEnqueue(
    observation.repositoryId,
    observation.pullRequestNumber,
    observation.headSha,
    "PASSED",
    undefined,
    { baseSha: observation.baseSha, reviewConfigId: observation.reviewConfigId, observedDescriptionDigest: observation.observedDescriptionDigest, projectionDigest: observation.projectionDigest },
  );
};
test("webhook events are ignored for the default polling-only repository", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    let refreshes = 0;
    await dispatchDaemonWebhook(repositories, { providers: {}, repositories: [repository] }, {
      refreshCi: async () => { refreshes += 1; return { repositoryId: repository.id, pullRequestNumber: 7, headSha, status: "PASSED" as const }; },
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
    }, { deliveryId: "polling-only", event: "pull_request", payload: { repository: { full_name: repository.externalId }, pull_request: { number: 7, head: { sha: headSha } } } });
    expect(refreshes).toBe(0);
    expect(repositories.listPendingCiObservations()).toEqual([]);
  } finally {
    database.close();
  }
});
test("verified pull-request webhook refreshes CI and creates one durable review job", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({ ...repository, useWebhook: true });
    const refreshCalls: unknown[] = [];
    const config: ParangConfig = { providers: {}, repositories: [{ ...repository, reviewConfigId: "d".repeat(64), useWebhook: true }] };
    const runtime = {
      refreshCi: async (...args: unknown[]) => {
        refreshCalls.push(args);
        return { repositoryId: repository.id, pullRequestNumber: 7, headSha, status: "PASSED" as const, ...reviewIdentity };
      },
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
    };
    const webhook = { deliveryId: "delivery-1", event: "pull_request", payload: { repository: { id: repository.externalId, full_name: repository.externalId }, pull_request: { number: 7, head: { sha: headSha } } } };

    await dispatchDaemonWebhook(repositories, config, runtime, webhook, dispatchPassedReview(repositories));
    await dispatchDaemonWebhook(repositories, config, runtime, webhook, dispatchPassedReview(repositories));

    expect(refreshCalls).toHaveLength(1);
    expect(refreshCalls[0]).toMatchObject([{ id: repository.id, reviewConfigId: repository.reviewConfigId }, 7, headSha]);
    const job = repositories.claimNextReviewJob();
    expect(job).toMatchObject({ repositoryId: repository.id, pullRequestNumber: 7, headSha, state: "RUNNING" });
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally {
    database.close();
  }
});

test("edited lifecycle ignores generic ingress and is idempotent for unchanged description identity", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const configured = { ...repository, externalId: "acme/widget", owner: "acme", name: "widget", useWebhook: true };
    const repositories = new Repositories(database);
    repositories.upsertRepository(configured);
    const observation = createDescriptionObservationV1({ title: "Title", body: "Body" });
    repositories.upsertReviewRequest({ repositoryId: configured.id, pullRequestNumber: 7, headSha, source: "poll", requestedAt: "2026-08-25T00:00:00.000Z" });
    const initial = repositories.recordCiAndEnqueue(configured.id, 7, headSha, "PASSED", undefined, {
      baseSha,
      reviewConfigId: configured.reviewConfigId!,
      observedDescriptionDigest: observation.observedDescriptionDigest,
      projectionDigest: observation.projection.projectionDigest,
    });
    if (!initial) throw new Error("expected initial automatic job");
    const webhook = {
      deliveryId: "edited-unchanged",
      event: "pull_request" as const,
      payload: {
        action: "edited",
        number: 7,
        repository: { full_name: configured.externalId, html_url: "https://github.com/acme/widget" },
        pull_request: { number: 7, html_url: "https://github.com/acme/widget/pull/7", head: { sha: headSha }, base: { sha: baseSha }, title: "webhook title must not be used", body: "webhook body must not be used" },
        sender: { login: "owner" },
      },
    };
    expect(githubWebhookReviewIntent(webhook, durableGitHubTargets(repositories))).toBeUndefined();
    let refreshes = 0;
    await dispatchDaemonWebhook(repositories, { providers: {}, repositories: [configured] }, {
      isReviewRequested: async () => ({ requested: true, requestEpoch: "2026-08-25T00:00:00.000Z" }),
      refreshCi: async () => { refreshes += 1; return { repositoryId: configured.id, pullRequestNumber: 7, headSha, baseSha, reviewConfigId: configured.reviewConfigId, status: "PASSED" as const, observedDescriptionDigest: observation.observedDescriptionDigest, projectionDigest: observation.projection.projectionDigest, intentProjection: observation.projection }; },
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
    }, webhook);
    expect(refreshes).toBe(1);
    expect(database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM review_jobs").get()).toEqual({ count: 1 });
    expect(database.sqlite.query<{ state: string; observed_description_digest: string | null }, [string]>("SELECT state, observed_description_digest FROM review_jobs WHERE id = ?").get(initial.id)).toEqual({ state: "QUEUED", observed_description_digest: observation.observedDescriptionDigest });
  } finally { database.close(); }
});

test("edited lifecycle supersedes changed automatic identity once and leaves manual work untouched", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const configured = { ...repository, externalId: "acme/widget", owner: "acme", name: "widget", useWebhook: true };
    const repositories = new Repositories(database);
    repositories.upsertRepository(configured);
    const firstObservation = createDescriptionObservationV1({ title: "Title", body: "First" });
    const secondObservation = createDescriptionObservationV1({ title: "Title", body: "Second" });
    repositories.upsertReviewRequest({ repositoryId: configured.id, pullRequestNumber: 7, headSha, source: "poll", requestedAt: "2026-08-25T00:00:00.000Z" });
    const initial = repositories.recordCiAndEnqueue(configured.id, 7, headSha, "PASSED", undefined, { baseSha, reviewConfigId: configured.reviewConfigId!, observedDescriptionDigest: firstObservation.observedDescriptionDigest, projectionDigest: firstObservation.projection.projectionDigest });
    if (!initial) throw new Error("expected initial automatic job");
    const webhook = (deliveryId: string) => ({ deliveryId, event: "pull_request" as const, payload: { action: "edited", number: 7, repository: { full_name: configured.externalId }, pull_request: { number: 7, head: { sha: headSha }, base: { sha: baseSha }, title: "ignored", body: "ignored" }, sender: { login: "owner" } } });
    const runtime = {
      isReviewRequested: async () => ({ requested: true, requestEpoch: "2026-08-25T00:00:00.000Z" }),
      refreshCi: async () => ({ repositoryId: configured.id, pullRequestNumber: 7, headSha, baseSha, reviewConfigId: configured.reviewConfigId, status: "PASSED" as const, observedDescriptionDigest: secondObservation.observedDescriptionDigest, projectionDigest: secondObservation.projection.projectionDigest, intentProjection: secondObservation.projection }),
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
    };
    expect(githubWebhookReviewIntent(webhook("edited-changed"), durableGitHubTargets(repositories))).toBeUndefined();
    await dispatchDaemonWebhook(repositories, { providers: {}, repositories: [configured] }, runtime, webhook("edited-changed"));
    await dispatchDaemonWebhook(repositories, { providers: {}, repositories: [configured] }, runtime, webhook("edited-duplicate"));
    expect(database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM review_jobs").get()).toEqual({ count: 1 });
    expect(database.sqlite.query<{ state: string; request_authority: string; observed_description_digest: string | null }, [string]>("SELECT state, request_authority, observed_description_digest FROM review_jobs WHERE id = ?").get(initial.id)).toEqual({ state: "QUEUED", request_authority: "assignment", observed_description_digest: secondObservation.observedDescriptionDigest });
    expect(database.sqlite.query<{ state: string; request_authority: string; observed_description_digest: string | null }, []>("SELECT state, request_authority, observed_description_digest FROM review_jobs ORDER BY requested_at DESC LIMIT 1").get()).toEqual({ state: "QUEUED", request_authority: "assignment", observed_description_digest: secondObservation.observedDescriptionDigest });
  } finally { database.close(); }
});

test("edited lifecycle rejects assignment removal observed after the initial check", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const configured = { ...repository, externalId: "acme/widget", owner: "acme", name: "widget", useWebhook: true };
    const repositories = new Repositories(database);
    repositories.upsertRepository(configured);
    const firstObservation = createDescriptionObservationV1({ title: "Title", body: "First" });
    const secondObservation = createDescriptionObservationV1({ title: "Title", body: "Second" });
    const requestEpoch = "2026-08-25T00:00:00.000Z";
    repositories.upsertReviewRequest({ repositoryId: configured.id, pullRequestNumber: 7, headSha, source: "poll", requestedAt: requestEpoch });
    const initial = repositories.recordCiAndEnqueue(configured.id, 7, headSha, "PASSED", undefined, { baseSha, reviewConfigId: configured.reviewConfigId!, observedDescriptionDigest: firstObservation.observedDescriptionDigest, projectionDigest: firstObservation.projection.projectionDigest });
    if (!initial) throw new Error("expected initial automatic job");
    let assignmentChecks = 0;
    const webhook = { deliveryId: "edited-assignment-removed", event: "pull_request" as const, payload: { action: "edited", number: 7, repository: { full_name: configured.externalId }, pull_request: { number: 7, head: { sha: headSha }, base: { sha: baseSha }, title: "ignored", body: "ignored" }, sender: { login: "owner" } } };
    await dispatchDaemonWebhook(repositories, { providers: {}, repositories: [configured] }, {
      isReviewRequested: async () => {
        assignmentChecks += 1;
        return assignmentChecks === 1 ? { requested: true, requestEpoch } : { requested: false, requestEpoch };
      },
      refreshCi: async () => ({ repositoryId: configured.id, pullRequestNumber: 7, headSha, baseSha, reviewConfigId: configured.reviewConfigId, status: "PASSED" as const, observedDescriptionDigest: secondObservation.observedDescriptionDigest, projectionDigest: secondObservation.projection.projectionDigest, intentProjection: secondObservation.projection }),
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
    }, webhook);
    expect(assignmentChecks).toBe(2);
    expect(database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM review_jobs").get()).toEqual({ count: 1 });
    expect(database.sqlite.query<{ state: string; observed_description_digest: string | null }, [string]>("SELECT state, observed_description_digest FROM review_jobs WHERE id = ?").get(initial.id)).toEqual({ state: "QUEUED", observed_description_digest: firstObservation.observedDescriptionDigest });
  } finally { database.close(); }
});

test("edited lifecycle does not queue an automatic draft when the authoritative refresh is absent", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const configured = { ...repository, externalId: "acme/widget", owner: "acme", name: "widget", useWebhook: true };
    const repositories = new Repositories(database);
    repositories.upsertRepository(configured);
    repositories.upsertReviewRequest({ repositoryId: configured.id, pullRequestNumber: 7, headSha, source: "poll" });
    const webhook = { deliveryId: "edited-draft", event: "pull_request" as const, payload: { action: "edited", number: 7, repository: { full_name: configured.externalId }, pull_request: { number: 7, head: { sha: headSha } }, sender: { login: "owner" } } };
    expect(githubWebhookReviewIntent(webhook, durableGitHubTargets(repositories))).toBeUndefined();
    await dispatchDaemonWebhook(repositories, { providers: {}, repositories: [configured] }, { isReviewRequested: async () => true, refreshCi: async () => undefined, executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }) }, webhook);
    expect(database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM review_jobs").get()).toEqual({ count: 0 });
  } finally { database.close(); }
});

test("edited lifecycle remains ignored and idempotent when assignment is absent", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const configured = { ...repository, externalId: "acme/widget", owner: "acme", name: "widget", useWebhook: true };
    const repositories = new Repositories(database);
    repositories.upsertRepository(configured);
    let refreshes = 0;
    const webhook = (deliveryId: string) => ({ deliveryId, event: "pull_request" as const, payload: { action: "edited", number: 7, repository: { full_name: configured.externalId }, pull_request: { number: 7, head: { sha: headSha } }, sender: { login: "owner" } } });
    const runtime = { isReviewRequested: async () => false, refreshCi: async () => { refreshes += 1; return undefined; }, executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }) };
    expect(githubWebhookReviewIntent(webhook("edited-no-assignment"), durableGitHubTargets(repositories))).toBeUndefined();
    await dispatchDaemonWebhook(repositories, { providers: {}, repositories: [configured] }, runtime, webhook("edited-no-assignment"));
    await dispatchDaemonWebhook(repositories, { providers: {}, repositories: [configured] }, runtime, webhook("edited-no-assignment"));
    expect(refreshes).toBe(0);
    expect(database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM review_jobs").get()).toEqual({ count: 0 });
  } finally { database.close(); }
});
test("review-requested webhook persists a fallback card before CI evidence exists", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({ ...repository, useWebhook: true });
    await dispatchDaemonWebhook(repositories, { providers: {}, repositories: [{ ...repository, useWebhook: true }] }, {
      githubLogin: "reviewer",
      refreshCi: async () => undefined,
      executeReview: async () => ({ verdict: "APPROVED", detail: {} }),
    }, {
      deliveryId: "review-requested-fallback",
      event: "pull_request",
      payload: {
        action: "review_requested",
        repository: { full_name: repository.externalId },
        requested_reviewer: { login: "reviewer" },
        review_request: { created_at: "2026-08-21T00:00:00.000Z" },
        pull_request: { number: 7, head: { sha: headSha } },
      },
    });
    expect(repositories.dashboardStatus().requested).toMatchObject([{ pullRequestNumber: 7, headSha, requestedAt: "2026-08-21T00:00:00.000Z" }]);
    expect(repositories.dashboardStatus().jobs).toEqual([]);
  } finally {
    database.close();
  }
});
test("delayed review-requested webhook is fresh-validated and cannot resurrect consumed completion", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({ ...repository, useWebhook: true });
    repositories.upsertReviewRequest({ repositoryId: repository.id, pullRequestNumber: 7, headSha, source: "poll", requestedAt: "2026-08-21T00:00:00.000Z" });
    repositories.recordCompletedReviewSnapshot({ repositoryId: repository.id, pullRequestNumber: 7, headSha, status: "RESOLVED", reviewState: "APPROVED", submittedAt: "2026-08-21T00:01:00.000Z" });
    repositories.clearReviewRequest(repository.id, 7, "request consumed", headSha);
    await dispatchDaemonWebhook(repositories, { providers: {}, repositories: [{ ...repository, useWebhook: true }] }, {
      githubLogin: "reviewer",
      isReviewRequested: async () => false,
      refreshCi: async () => undefined,
      executeReview: async () => ({ verdict: "APPROVED", detail: {} }),
    }, {
      deliveryId: "review-requested-delayed",
      event: "pull_request",
      payload: {
        action: "review_requested",
        repository: { full_name: repository.externalId },
        requested_reviewer: { login: "reviewer" },
        review_request: { created_at: "2026-08-21T00:00:00.000Z" },
        pull_request: { number: 7, head: { sha: headSha } },
      },
    });
    expect(repositories.listOpenReviewRequests()).toEqual([]);
    expect(repositories.dashboardStatus().cards).toMatchObject([{ pullRequestNumber: 7, kind: "COMPLETED", tag: "APPROVED" }]);
  } finally {
    database.close();
  }
});
test("startup preserves completed-first ordering and periodic discovery publishes a new request first", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    repositories.upsertReviewRequest({ repositoryId: repository.id, pullRequestNumber: 7, headSha, source: "poll", requestedAt: "2026-08-21T00:00:00.000Z" });
    const order: string[] = [];
    const stop = startDaemonLifecycle(repositories, {
      refreshCi: async () => undefined,
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      discoverCompletedReviews: async () => {
        order.push("completed");
        return [{ repositoryId: repository.id, pullRequestNumber: 7, headSha, status: "RESOLVED" as const, reviewState: "APPROVED" as const, submittedAt: "2026-08-21T00:01:00.000Z" }];
      },
      discoverOpenPullRequests: async () => {
        order.push("open");
        return [];
      },
      reconciliationIntervalMs: 10,
      reviewPollIntervalMs: 60_000,
    });
    await stop.startupReady;
    expect(order.slice(0, 2)).toEqual(["completed", "open"]);
    expect(repositories.dashboardStatus().cards).toMatchObject([{ pullRequestNumber: 7, kind: "COMPLETED", tag: "APPROVED" }]);
    for (let attempt = 0; attempt < 20 && order.length < 4; attempt += 1) await Bun.sleep(5);
    expect(order.slice(2, 4)).toEqual(["open", "completed"]);
    await stop();
  } finally {
    database.close();
  }
});
test("periodic new-head discovery survives a stale old-head closure observation", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const oldHead = "1".repeat(40);
    const newHead = "2".repeat(40);
    let openCalls = 0;
    let completedCalls = 0;
    const reconciledHeads: string[] = [];
    const stop = startDaemonLifecycle(repositories, {
      discoverOpenPullRequests: async () => {
        openCalls += 1;
        const head = openCalls === 1 ? oldHead : newHead;
        return [{ repositoryId: repository.id, pullRequestNumber: 7, headSha: head, baseSha, reviewConfigId: repository.reviewConfigId, status: "PENDING" as const, reviewRequestAt: `2026-08-24T00:00:0${openCalls}Z` }];
      },
      discoverCompletedReviews: async () => {
        completedCalls += 1;
        return completedCalls === 1 ? [] : [{ repositoryId: repository.id, pullRequestNumber: 7, headSha: oldHead, status: "STALE" as const, staleReason: "closed" as const }];
      },
      refreshCi: async (_configured, _pullRequestNumber, headSha) => ({ repositoryId: repository.id, pullRequestNumber: 7, headSha, baseSha, reviewConfigId: repository.reviewConfigId, status: "PENDING" as const, running: true }),
      reconcileClosedPullRequest: async (_configured, _pullRequestNumber, _status, headSha) => { reconciledHeads.push(headSha); },
      executeReview: async () => ({ verdict: "OWNER_CONFIRMATION_REQUIRED" as const, detail: {} }),
      reconciliationIntervalMs: 10,
      reviewPollIntervalMs: 60_000,
    });
    await stop.startupReady;
    for (let attempt = 0; attempt < 30 && (openCalls < 2 || completedCalls < 2); attempt += 1) await Bun.sleep(5);
    expect(repositories.listOpenReviewRequests()).toMatchObject([{ pullRequestNumber: 7, headSha: newHead }]);
    expect(reconciledHeads).toContain(oldHead);
    await stop();
  } finally {
    database.close();
  }
});
test("request discovery bootstraps exact-head CI and admits the review", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    let releaseExecution: (() => void) | undefined;
    let executionStarted!: () => void;
    const started = new Promise<void>((resolve) => { executionStarted = resolve; });
    const runtime = {
      discoverOpenPullRequests: async () => [{ repositoryId: repository.id, pullRequestNumber: 7, headSha, status: "PENDING" as const, reviewRequestAt: "2026-08-21T00:00:00.000Z", baseSha, reviewConfigId: repository.reviewConfigId }],
      refreshCi: async () => ({ repositoryId: repository.id, pullRequestNumber: 7, headSha, status: "PASSED" as const, baseSha, reviewConfigId: repository.reviewConfigId, ...reviewDescriptionIdentity }),
      executeReview: async () => {
        executionStarted();
        await new Promise<void>((resolve) => { releaseExecution = resolve; });
        return { verdict: "APPROVED" as const, detail: {} };
      },
      reconciliationIntervalMs: 60_000,
      reviewPollIntervalMs: 60_000,
    };
    const stop = startDaemonLifecycle(repositories, runtime, dispatchPassedReview(repositories));
    await stop.startupReady;
    await started;
    expect(repositories.dashboardStatus().jobs).toMatchObject([{ repositoryId: repository.id, pullRequestNumber: 7, headSha, state: "RUNNING" }]);
    expect(database.sqlite.query<{ last_success_at: string | null }, [string, string]>("SELECT last_success_at FROM discovery_health WHERE repository_id = ? AND component = ?").get(repository.id, "ci")).toMatchObject({ last_success_at: expect.any(String) });
    releaseExecution?.();
    await stop();
  } finally {
    database.close();
  }
});
test("a newer request revalidates a stranded prior-head snapshot and queues the current head", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    repositories.recordCiSnapshot(repository.id, 7, headSha, "PASSED");
    repositories.upsertReviewRequest({ repositoryId: repository.id, pullRequestNumber: 7, headSha, source: "poll", requestedAt: "2999-01-01T00:00:00.000Z" });
    let refreshes = 0;
    let releaseExecution: (() => void) | undefined;
    let executionStarted!: () => void;
    const started = new Promise<void>((resolve) => { executionStarted = resolve; });
    const runtime = {
      discoverOpenPullRequests: async () => [{ repositoryId: repository.id, pullRequestNumber: 7, headSha, status: "PENDING" as const, reviewRequestAt: "2999-01-01T00:00:00.000Z", baseSha, reviewConfigId: repository.reviewConfigId }],
      refreshCi: async () => {
        refreshes += 1;
        return { repositoryId: repository.id, pullRequestNumber: 7, headSha, status: "PASSED" as const, baseSha, reviewConfigId: repository.reviewConfigId, ...reviewDescriptionIdentity };
      },
      executeReview: async () => {
        executionStarted();
        await new Promise<void>((resolve) => { releaseExecution = resolve; });
        return { verdict: "APPROVED" as const, detail: {} };
      },
      reconciliationIntervalMs: 60_000,
      reviewPollIntervalMs: 60_000,
    };
    const stop = startDaemonLifecycle(repositories, runtime, dispatchPassedReview(repositories));
    await stop.startupReady;
    await started;
    expect(refreshes).toBe(1);
    expect(repositories.dashboardStatus().jobs).toMatchObject([{ pullRequestNumber: 7, headSha, state: "RUNNING" }]);
    releaseExecution?.();
    await stop();
  } finally {
    database.close();
  }
});
test("current review request admits a failed CI observation when passed CI is disabled", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const configured = { ...repository, id: "failed-ci-request-repo", requirePassedCi: false };
    const repositories = new Repositories(database);
    repositories.upsertRepository(configured);
    const prior = repositories.recordCiAndEnqueue(configured.id, 7, headSha, "FAILED", undefined, reviewIdentity);
    if (!prior) throw new Error("expected prior failed-CI job");
    const claimed = repositories.claimNextReviewJob();
    if (!claimed?.claimToken) throw new Error("expected prior job claim");
    repositories.failReviewJob(claimed.id, claimed.claimToken, "prior failed attempt");
    repositories.recordCiSnapshot(configured.id, 7, headSha, "FAILED");
    repositories.upsertReviewRequest({ repositoryId: configured.id, pullRequestNumber: 7, headSha, source: "poll", requestedAt: "2999-01-01T00:00:00.000Z" });
    let releaseExecution: (() => void) | undefined;
    let executionStarted!: () => void;
    const started = new Promise<void>((resolve) => { executionStarted = resolve; });
    let refreshes = 0;
    const runtime = {
      discoverOpenPullRequests: async () => [{ repositoryId: configured.id, pullRequestNumber: 7, headSha, status: "PENDING" as const, reviewRequestAt: "2999-01-01T00:00:00.000Z", baseSha, reviewConfigId: configured.reviewConfigId }],
      refreshCi: async () => {
        refreshes += 1;
        return { repositoryId: configured.id, pullRequestNumber: 7, headSha, status: "FAILED" as const, ...reviewObservationIdentity(configured.id, 7, headSha, baseSha, configured.reviewConfigId!) };
      },
      executeReview: async () => {
        executionStarted();
        await new Promise<void>((resolve) => { releaseExecution = resolve; });
        return { verdict: "APPROVED" as const, detail: {} };
      },
      reconciliationIntervalMs: 60_000,
      reviewPollIntervalMs: 60_000,
    };
    const stop = startDaemonLifecycle(repositories, runtime, dispatchPassedReview(repositories));
    await stop.startupReady;
    await started;
    expect(refreshes).toBe(1);
    expect(repositories.dashboardStatus().jobs).toMatchObject([{ pullRequestNumber: 7, headSha, state: "RUNNING" }]);
    releaseExecution?.();
    await stop();
  } finally {
    database.close();
  }
});
test("stale pull request webhooks preserve the current head's pending CI observation", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({ ...repository, useWebhook: true });
    const currentHead = "c".repeat(40);
    repositories.recordCiAndEnqueue(repository.id, 7, currentHead, "PENDING");
    const webhook = {
      deliveryId: "stale-delivery",
      event: "pull_request",
      payload: {
        repository: { id: repository.externalId, full_name: repository.externalId },
        pull_request: { number: 7, head: { sha: headSha } },
      },
    };

    await dispatchDaemonWebhook(repositories, { providers: {}, repositories: [{ ...repository, useWebhook: true }] }, {
      refreshCi: async () => undefined,
      executeReview: async () => ({ verdict: "APPROVED", detail: {} }),
    }, webhook);

    expect(repositories.listPendingCiObservations()).toEqual([{
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: currentHead,
    }]);
  } finally {
    database.close();
  }
});
test("pull-request webhook identifies an opted-in repository by GitHub full_name", () => {
  const config: ParangConfig = { providers: {}, repositories: [{ ...repository, externalId: "acme/widget", useWebhook: true }] };

  expect(interpretGitHubPullRequestEvent(config.repositories, {
    deliveryId: "delivery-full-name",
    event: "pull_request",
    payload: { repository: { id: 987, full_name: "acme/widget" }, pull_request: { number: 7, head: { sha: headSha } } },
  })).toMatchObject({ repositoryId: repository.id, pullRequestNumber: 7, headSha });
});
test("webhook dispatch honors production repository add and removal lifecycle", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({ ...repository, useWebhook: true });
    const calls: string[] = [];
    const config: ParangConfig = { providers: {}, repositories: [{ ...repository, useWebhook: true }] };
    const runtime = {
      refreshCi: async () => {
        calls.push("refresh");
        return { repositoryId: repository.id, pullRequestNumber: 7, headSha, status: "PASSED" as const, ...reviewIdentity };
      },
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
    };
    const webhook = (deliveryId: string) => ({ deliveryId, event: "pull_request", payload: { repository: { id: repository.externalId, full_name: repository.externalId }, pull_request: { number: 7, head: { sha: headSha } } } });
    await dispatchDaemonWebhook(repositories, config, runtime, webhook("added"));
    expect(database.sqlite.query<{ status: string }, [string]>(
      "SELECT status FROM ci_snapshots WHERE repository_id = ?",
    ).get(repository.id)).toEqual({ status: "PASSED" });
    expect(repositories.removeRepository(repository.id)).toBeTrue();
    await dispatchDaemonWebhook(repositories, config, runtime, webhook("removed"));

    expect(calls).toEqual(["refresh"]);
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally {
    database.close();
  }
});

test("a failed webhook delivery remains eligible for an identical retry", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({ ...repository, useWebhook: true });
    let attempts = 0;
    const config: ParangConfig = { providers: {}, repositories: [{ ...repository, useWebhook: true }] };
    const runtime = {
      refreshCi: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("transient review failure");
        return { repositoryId: repository.id, pullRequestNumber: 7, headSha, status: "PENDING" as const };
      },
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      diagnose: () => {},
    };
    const webhook = { deliveryId: "delivery-retry", event: "pull_request", payload: { repository: { id: repository.externalId, full_name: repository.externalId }, pull_request: { number: 7, head: { sha: headSha } } } };

    await expect(dispatchDaemonWebhook(repositories, config, runtime, webhook)).rejects.toThrow("transient review failure");
    await dispatchDaemonWebhook(repositories, config, runtime, webhook);

    expect(attempts).toBe(2);
  } finally {
    database.close();
  }
});

test("PENDING webhook observation schedules no review until a PASSED observation for the same head", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({ ...repository, useWebhook: true });
    repositories.upsertReviewRequest({ repositoryId: repository.id, pullRequestNumber: 7, headSha, source: "webhook", requestedAt: "2026-08-25T00:00:00.000Z", requestEpoch: "2026-08-25T00:00:00.000Z" });
    const statuses: Array<"PENDING" | "PASSED"> = ["PENDING", "PASSED"];
    const config: ParangConfig = { providers: {}, repositories: [{ ...repository, useWebhook: true }] };
    const runtime = {
      refreshCi: async () => ({ repositoryId: repository.id, pullRequestNumber: 7, headSha, status: statuses.shift() ?? "PASSED", ...reviewObservationIdentity(repository.id, 7, headSha, baseSha, repository.reviewConfigId!) }),
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
    };
    const webhook = (deliveryId: string) => ({ deliveryId, event: "pull_request", payload: { repository: { id: repository.externalId, full_name: repository.externalId }, pull_request: { number: 7, head: { sha: headSha } } } });

    await dispatchDaemonWebhook(repositories, config, runtime, webhook("delivery-pending"));
    expect(repositories.claimNextReviewJob()).toBeNull();
    await dispatchDaemonWebhook(repositories, config, runtime, webhook("delivery-passed"), dispatchPassedReview(repositories));
    expect(repositories.claimNextReviewJob()).toMatchObject({ repositoryId: repository.id, pullRequestNumber: 7, headSha });
  } finally {
    database.close();
  }
});
test("daemon periodically refreshes a PASSED exact head while its review remains active", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    let refreshes = 0;
    let executions = 0;
    repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED", undefined, reviewIdentity);
    let releaseExecution!: () => void;
    const executionHeld = new Promise<void>((resolve) => { releaseExecution = resolve; });
    const stop = startDaemonLifecycle(repositories, {
      refreshCi: async () => {
        refreshes += 1;
        return { repositoryId: repository.id, pullRequestNumber: 7, headSha, status: "PASSED", ...reviewIdentity };
      },
      executeReview: async () => {
        executions += 1;
        await executionHeld;
        return { verdict: "APPROVED", detail: {} };
      },
      reconciliationIntervalMs: 5,
      reviewPollIntervalMs: 1_000,
    }, dispatchPassedReview(repositories));

    await new Promise((resolve) => setTimeout(resolve, 25));

    expect(refreshes).toBeGreaterThanOrEqual(2);
    expect(executions).toBe(1);
    releaseExecution();
    await stop();
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally {
    database.close();
  }
});
test("daemon startup refreshes discovered pull requests on every startup", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    let discoveries = 0;
    let refreshes = 0;
    const runtime = {
      discoverOpenPullRequests: async () => {
        discoveries += 1;
        return [{ repositoryId: repository.id, pullRequestNumber: 7, headSha, status: "PENDING" as const }];
      },
      refreshCi: async () => {
        refreshes += 1;
        return { repositoryId: repository.id, pullRequestNumber: 7, headSha, status: "PENDING" as const };
      },
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      reconciliationIntervalMs: 60_000,
      reviewPollIntervalMs: 60_000,
    };
    const stopFirst = startDaemonLifecycle(repositories, runtime);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await stopFirst();
    const stopSecond = startDaemonLifecycle(repositories, runtime);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await stopSecond();

    expect(discoveries).toBe(2);
    expect(refreshes).toBe(2);
    expect(repositories.listPendingCiObservations()).toEqual([{ repositoryId: repository.id, pullRequestNumber: 7, headSha, reviewRequestAt: expect.any(String) }]);
  } finally {
    database.close();
  }
});
test("successful request discovery durably cancels an explicitly unrequested queued job", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const job = repositories.recordCiAndEnqueue(repository.id, 4712, headSha, "PASSED", undefined, reviewIdentity);
    if (!job) throw new Error("expected a queued review job");
    const stop = startDaemonLifecycle(repositories, {
      discoverOpenPullRequests: async () => [],
      isReviewRequested: async () => false,
      refreshCi: async () => undefined,
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      reconciliationIntervalMs: 60_000,
      reviewPollIntervalMs: 60_000,
    });
    await stop.startupReady;
    await stop();

    expect(database.sqlite.query<{ state: string; error: string | null }, [string]>("SELECT state, error FROM review_jobs WHERE id = ?").get(job.id))
      .toEqual({ state: "CANCELLED", error: "request_not_active" });
    expect(repositories.dashboardStatus().jobs).toEqual([]);
  } finally {
    database.close();
  }
});
test("successful request discovery does not cancel an explicitly manual job", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const snapshotId = repositories.recordCiSnapshot(repository.id, 4713, headSha, "PASSED");
    const job = repositories.enqueueReviewForPassedHead(repository.id, 4713, headSha, reviewIdentity, snapshotId, true, 0, "manual");
    if (!job) throw new Error("expected a manual review job");
    let assignmentChecks = 0;
    const stop = startDaemonLifecycle(repositories, {
      discoverOpenPullRequests: async () => [],
      isReviewRequested: async () => { assignmentChecks += 1; return false; },
      refreshCi: async () => undefined,
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      reconciliationIntervalMs: 60_000,
      reviewPollIntervalMs: 60_000,
    });
    await stop.startupReady;
    await stop();
    expect(assignmentChecks).toBe(0);
    const stored = database.sqlite.query<{ state: string; error: string | null }, [string]>("SELECT state, error FROM review_jobs WHERE id = ?").get(job.id);
    expect(stored?.error).not.toBe("request_not_active");
  } finally {
    database.close();
  }
});
test("successful request discovery preserves a job with positive exact-head request evidence", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    repositories.setDashboardConcurrencyTarget(1);
    const blocker = repositories.recordCiAndEnqueue(repository.id, 999, "9".repeat(40), "PASSED", undefined, reviewIdentity);
    const job = repositories.recordCiAndEnqueue(repository.id, 4712, headSha, "PASSED", undefined, reviewIdentity);
    if (!blocker || !job) throw new Error("expected queued review jobs");
    let entered!: () => void;
    let release!: () => void;
    const enteredDiscovery = new Promise<void>((resolve) => { entered = resolve; });
    const releaseDiscovery = new Promise<void>((resolve) => { release = resolve; });
    const stop = startDaemonLifecycle(repositories, {
      discoverOpenPullRequests: async () => {
        entered();
        await releaseDiscovery;
        return [];
      },
      isReviewRequested: async () => true,
      refreshCi: async () => undefined,
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      reconciliationIntervalMs: 60_000,
      reviewPollIntervalMs: 60_000,
    });
    await enteredDiscovery;
    expect(repositories.claimNextReviewJob()).toMatchObject({ id: blocker.id, state: "RUNNING" });
    release();
    await stop.startupReady;
    await stop();

    expect(database.sqlite.query<{ state: string; error: string | null }, [string]>("SELECT state, error FROM review_jobs WHERE id = ?").get(job.id))
      .toEqual({ state: "QUEUED", error: null });
  } finally {
    database.close();
  }
});
test("request-evidence errors, including rate limits, preserve active jobs", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    repositories.setDashboardConcurrencyTarget(1);
    const blocker = repositories.recordCiAndEnqueue(repository.id, 999, "9".repeat(40), "PASSED", undefined, reviewIdentity);
    const errorHead = "e".repeat(40);
    const rateHead = "f".repeat(40);
    const errorJob = repositories.recordCiAndEnqueue(repository.id, 4712, errorHead, "PASSED", undefined, reviewIdentity);
    const rateJob = repositories.recordCiAndEnqueue(repository.id, 4713, rateHead, "PASSED", undefined, reviewIdentity);
    if (!blocker || !errorJob || !rateJob) throw new Error("expected queued review jobs");
    let entered!: () => void;
    let release!: () => void;
    const enteredDiscovery = new Promise<void>((resolve) => { entered = resolve; });
    const releaseDiscovery = new Promise<void>((resolve) => { release = resolve; });
    const stop = startDaemonLifecycle(repositories, {
      discoverOpenPullRequests: async () => {
        entered();
        await releaseDiscovery;
        return [];
      },
      isReviewRequested: async (_configured, _pullRequestNumber, observedHeadSha) => {
        if (observedHeadSha === errorHead) throw new Error("GitHub request lookup failed");
        if (observedHeadSha === rateHead) throw new Error("GitHub rate limit");
        return true;
      },
      refreshCi: async () => undefined,
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      reconciliationIntervalMs: 60_000,
      reviewPollIntervalMs: 60_000,
    });
    await enteredDiscovery;
    expect(repositories.claimNextReviewJob()).toMatchObject({ id: blocker.id, state: "RUNNING" });
    release();
    await stop.startupReady;
    await stop();

    expect(database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(errorJob.id)).toEqual({ state: "QUEUED" });
    expect(database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(rateJob.id)).toEqual({ state: "QUEUED" });
  } finally {
    database.close();
  }
});
test("request cleanup cancels only the stale exact head when a pull request is reopened", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const staleHead = "1".repeat(40);
    const currentHead = "2".repeat(40);
    const stale = repositories.recordCiAndEnqueue(repository.id, 4712, staleHead, "PASSED", undefined, reviewIdentity);
    if (!stale) throw new Error("expected a queued stale review job");
    const stop = startDaemonLifecycle(repositories, {
      discoverOpenPullRequests: async () => [{ repositoryId: repository.id, pullRequestNumber: 4712, headSha: currentHead, status: "PENDING" as const }],
      isReviewRequested: async (_configured, _pullRequestNumber, observedHeadSha) => observedHeadSha.toLowerCase() === currentHead,
      refreshCi: async () => undefined,
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      reconciliationIntervalMs: 60_000,
      reviewPollIntervalMs: 60_000,
    });
    await stop.startupReady;
    await stop();

    expect(database.sqlite.query<{ state: string; error: string | null }, [string]>("SELECT state, error FROM review_jobs WHERE id = ?").get(stale.id))
      .toEqual({ state: "CANCELLED", error: "request_not_active" });
  } finally {
    database.close();
  }
});
test("request cleanup durably cancels and aborts a stale running job", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const job = repositories.recordCiAndEnqueue(repository.id, 4712, headSha, "PASSED", undefined, reviewIdentity);
    if (!job) throw new Error("expected a queued review job");
    let entered!: () => void;
    let release!: () => void;
    const enteredDiscovery = new Promise<void>((resolve) => { entered = resolve; });
    const releaseDiscovery = new Promise<void>((resolve) => { release = resolve; });
    const aborts: string[] = [];
    const stop = startDaemonLifecycle(repositories, {
      discoverOpenPullRequests: async () => {
        entered();
        await releaseDiscovery;
        return [];
      },
      isReviewRequested: async () => false,
      refreshCi: async () => undefined,
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      abortReviewJob: (jobId, reason) => {
        expect(database.sqlite.query<{ state: string; error: string | null }, [string]>("SELECT state, error FROM review_jobs WHERE id = ?").get(jobId))
          .toEqual({ state: "CANCELLED", error: "request_not_active" });
        void reason;
        aborts.push(jobId);
      },
      reconciliationIntervalMs: 60_000,
      reviewPollIntervalMs: 60_000,
    });
    await enteredDiscovery;
    expect(repositories.claimNextReviewJob()).toMatchObject({ id: job.id, state: "RUNNING" });
    release();
    await stop.startupReady;
    await stop();

    expect(aborts).toEqual([job.id]);
    expect(database.sqlite.query<{ state: string; error: string | null }, [string]>("SELECT state, error FROM review_jobs WHERE id = ?").get(job.id))
      .toEqual({ state: "CANCELLED", error: "request_not_active" });
  } finally {
    database.close();
  }
});
test("daemon periodically discovers newly enabled repositories without duplicating exact heads", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const addedRepository = { ...repository, id: "repo-2", externalId: "456", name: "new-widget" };
    const disabledRepository = { ...repository, id: "repo-3", externalId: "789", name: "disabled-widget", enabled: false };
    let startupDiscovered!: () => void;
    let addedRefreshed!: () => void;
    const startupDiscovery = new Promise<void>((resolve) => { startupDiscovered = resolve; });
    const addedRefresh = new Promise<void>((resolve) => { addedRefreshed = resolve; });
    const discoveredRepositoryIds: string[] = [];
    let addedRefreshes = 0;
    const stop = startDaemonLifecycle(repositories, {
      discoverOpenPullRequests: async (configured) => {
        discoveredRepositoryIds.push(configured.id);
        if (configured.id === repository.id) {
          startupDiscovered();
          return [];
        }
        return configured.id === addedRepository.id
          ? [{ repositoryId: configured.id, pullRequestNumber: 8, headSha, status: "PENDING" as const }]
          : [];
      },
      refreshCi: async (configured, pullRequestNumber, observedHeadSha) => {
        if (configured.id !== addedRepository.id) return undefined;
        addedRefreshes += 1;
        if (addedRefreshes > 1) return undefined;
        addedRefreshed();
        return { repositoryId: configured.id, pullRequestNumber, headSha: observedHeadSha, status: "PASSED" as const, ...reviewIdentity };
      },
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      reconciliationIntervalMs: 5,
      reviewPollIntervalMs: 60_000,
    }, dispatchPassedReview(repositories));
    await startupDiscovery;
    repositories.upsertRepository(addedRepository);
    repositories.upsertRepository(disabledRepository);
    await addedRefresh;
    await Bun.sleep(20);

    expect(discoveredRepositoryIds).toContain(addedRepository.id);
    expect(discoveredRepositoryIds).not.toContain(disabledRepository.id);
    expect(repositories.listPendingCiObservations()).toEqual([{ repositoryId: addedRepository.id, pullRequestNumber: 8, headSha, reviewRequestAt: expect.any(String) }]);
    expect(database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM review_jobs").get()).toEqual({ count: 1 });

    await stop();
    const discoveriesAtStop = discoveredRepositoryIds.length;
    const refreshesAtStop = addedRefreshes;
    await Bun.sleep(10);
    expect(discoveredRepositoryIds).toHaveLength(discoveriesAtStop);
    expect(addedRefreshes).toBe(refreshesAtStop);
  } finally {
    database.close();
  }
});
test("tracked closed exact head is cancelled before checks and removed from polling", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const queued = repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED", undefined, reviewIdentity);
    let refreshes = 0;
    const stop = startDaemonLifecycle(repositories, {
      refreshCi: async () => {
        refreshes += 1;
        return { repositoryId: repository.id, pullRequestNumber: 7, headSha, status: "CANCELLED" as const };
      },
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      reconciliationIntervalMs: 60_000,
      reviewPollIntervalMs: 60_000,
    });
    await Bun.sleep(2);
    await stop();

    expect(refreshes).toBe(1);
    expect(repositories.listPendingCiObservations()).toEqual([]);
    expect(database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(queued!.id)).toEqual({ state: "CANCELLED" });
  } finally {
    database.close();
  }
});
test("malformed startup discovery fails closed", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const diagnostics: unknown[] = [];
    const stop = startDaemonLifecycle(repositories, {
      discoverOpenPullRequests: async () => [{ repositoryId: repository.id, pullRequestNumber: 7, headSha: "not-a-sha", status: "PENDING" as const }],
      refreshCi: async () => { throw new Error("malformed discovery must not refresh"); },
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      diagnose: (diagnostic) => diagnostics.push(diagnostic),
      reconciliationIntervalMs: 60_000,
      reviewPollIntervalMs: 60_000,
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await stop();

    expect(diagnostics).toHaveLength(1);
    expect(repositories.listPendingCiObservations()).toEqual([]);
  } finally {
    database.close();
  }
});
test("production refresh persists a closed exact head without querying checks", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    let checkQueries = 0;
    const runtime = await createProductionRuntime({
      config: { providers: { github: {} }, repositories: [repository] },
      repositories,
      modelTransport: { preset: "lunamaxxing", async *stream() {} },
      seams: { launchLane: async () => { throw new Error("refresh test must not launch a review lane"); } },
      environment: {
        PARANG_GITHUB_USER_TOKEN: "user-token",
        PARANG_WORKSPACE_ROOT: "/tmp/parang-production-test",
        PARANG_BWRAP_PATH: "/usr/bin/bwrap",
        PARANG_GJC_SECCOMP_PROFILE: "/tmp/parang-gjc-seccomp",
        PARANG_GJC_LANE_WORKER: "/tmp/parang-gjc-lane-worker",
        PARANG_GJC_AGENT_DIR: "/tmp/parang-gjc-agent",
      },
      runner: async ({ args }) => {
        if (args[1] === "user") return { exitCode: 0, stdout: JSON.stringify({ login: "owner" }), stderr: "" };
        if (args[1] === "checks") {
          checkQueries += 1;
          throw new Error("closed pull request must not query checks");
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({ number: 7, headRefOid: headSha, baseRefOid: baseSha, baseRefName: "main", title: "", body: "", author: { login: "contributor" }, state: "CLOSED", isDraft: false, mergeable: "MERGEABLE" }),
          stderr: "",
        };
      },
    });
    expect(await runtime.refreshCi(repository, 7, headSha)).toEqual({ repositoryId: repository.id, pullRequestNumber: 7, headSha, status: "CANCELLED" });
    expect(checkQueries).toBe(0);
  } finally {
    database.close();
  }
});
test("a fresh daemon instance does not resurrect a repository removed from SQLite by stale TOML", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const seeded = new Repositories(database);
    seeded.upsertRepository(repository);
    expect(seeded.removeRepository(repository.id)).toBeTrue();

    const freshDaemon = new Repositories(database);
    let refreshes = 0;
    await dispatchDaemonWebhook(freshDaemon, { providers: {}, repositories: [repository] }, {
      refreshCi: async () => {
        refreshes += 1;
        return { repositoryId: repository.id, pullRequestNumber: 7, headSha, status: "PASSED" };
      },
      executeReview: async () => ({ verdict: "APPROVED", detail: {} }),
    }, { deliveryId: "stale-toml", event: "pull_request", payload: { repository: { id: repository.externalId, full_name: repository.externalId }, pull_request: { number: 7, head: { sha: headSha } } } });

    expect(refreshes).toBe(0);
    expect(freshDaemon.listEnabledRepositories()).toEqual([]);
  } finally {
    database.close();
  }
});
test("daemon heartbeat stops benignly when CI revokes a held review claim", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const queued = repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED", undefined, reviewIdentity);
    expect(queued).not.toBeNull();

    let heartbeatCalls = 0;
    const heartbeatReviewJob = repositories.heartbeatReviewJob.bind(repositories);
    repositories.heartbeatReviewJob = (jobId, claimToken, leaseMs) => {
      heartbeatCalls += 1;
      return heartbeatReviewJob(jobId, claimToken, leaseMs);
    };
    let beginExecution!: () => void;
    const executionStarted = new Promise<void>((resolve) => { beginExecution = resolve; });
    let releaseExecution!: () => void;
    const execution = new Promise<void>((resolve) => { releaseExecution = resolve; });
    const diagnostics: unknown[] = [];
    const aborts: Array<{ jobId: string; reason: string }> = [];
    const stop = startDaemonLifecycle(repositories, {
      refreshCi: async () => undefined,
      executeReview: async () => {
        beginExecution();
        await execution;
        return { verdict: "APPROVED", detail: {} };
      },
      diagnose: (diagnostic) => diagnostics.push(diagnostic),
      abortReviewJob: (jobId, reason) => aborts.push({ jobId, reason }),
      reviewHeartbeatIntervalMs: 1,
      reconciliationIntervalMs: 60_000,
      reviewPollIntervalMs: 60_000,
    });

    await executionStarted;
    repositories.recordCiAndEnqueue(repository.id, 7, headSha, "FAILED");
    for (let attempt = 0; attempt < 20 && heartbeatCalls < 2; attempt += 1) await Bun.sleep(2);

    expect(heartbeatCalls).toBeGreaterThanOrEqual(2);
    const callsAfterRevocation = heartbeatCalls;
    await Bun.sleep(5);
    expect(heartbeatCalls).toBe(callsAfterRevocation);
    expect(diagnostics).toEqual([]);
    expect(aborts).toEqual([{ jobId: queued!.id, reason: "review claim revoked" }]);
    releaseExecution();
    await stop();

    expect(database.sqlite.query<{ state: string; finished_at: string | null }, [string]>(
      "SELECT state, finished_at FROM review_jobs WHERE id = ?",
    ).get(queued!.id)).toMatchObject({ state: "CANCELLED" });
  } finally {
    database.close();
  }
});

test("daemon heartbeat aborts held execution when the requested head supersedes its claim", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({ ...repository, requirePassedCi: false });
    repositories.upsertReviewRequest({ repositoryId: repository.id, pullRequestNumber: 7, headSha, source: "poll" });
    const queued = repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED", undefined, reviewIdentity);
    expect(queued).not.toBeNull();
    let beginExecution!: () => void;
    const executionStarted = new Promise<void>((resolve) => { beginExecution = resolve; });
    let releaseExecution!: () => void;
    const execution = new Promise<void>((resolve) => { releaseExecution = resolve; });
    const aborts: Array<{ jobId: string; reason: string }> = [];
    const stop = startDaemonLifecycle(repositories, {
      refreshCi: async () => undefined,
      executeReview: async () => { beginExecution(); await execution; return { verdict: "APPROVED", detail: {} }; },
      abortReviewJob: (jobId, reason) => aborts.push({ jobId, reason }),
      reviewHeartbeatIntervalMs: 1,
      reconciliationIntervalMs: 60_000,
      reviewPollIntervalMs: 60_000,
    });
    await executionStarted;
    repositories.upsertReviewRequest({ repositoryId: repository.id, pullRequestNumber: 7, headSha: "d".repeat(40), source: "poll" });
    for (let attempt = 0; attempt < 20 && aborts.length === 0; attempt += 1) await Bun.sleep(2);
    expect(aborts).toEqual([{ jobId: queued!.id, reason: "review claim revoked" }]);
    releaseExecution();
    await stop();
  } finally {
    database.close();
  }
});

test("daemon heartbeat aborts held execution when its review request is cleared", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({ ...repository, requirePassedCi: false });
    repositories.upsertReviewRequest({ repositoryId: repository.id, pullRequestNumber: 8, headSha, source: "poll" });
    const queued = repositories.recordCiAndEnqueue(repository.id, 8, headSha, "PASSED", undefined, reviewIdentity);
    expect(queued).not.toBeNull();
    let beginExecution!: () => void;
    const executionStarted = new Promise<void>((resolve) => { beginExecution = resolve; });
    let releaseExecution!: () => void;
    const execution = new Promise<void>((resolve) => { releaseExecution = resolve; });
    const aborts: Array<{ jobId: string; reason: string }> = [];
    const stop = startDaemonLifecycle(repositories, {
      refreshCi: async () => undefined,
      executeReview: async () => { beginExecution(); await execution; return { verdict: "APPROVED", detail: {} }; },
      abortReviewJob: (jobId, reason) => aborts.push({ jobId, reason }),
      reviewHeartbeatIntervalMs: 1,
      reconciliationIntervalMs: 60_000,
      reviewPollIntervalMs: 60_000,
    });
    await executionStarted;
    repositories.clearReviewRequest(repository.id, 8, "request removed", headSha);
    for (let attempt = 0; attempt < 20 && aborts.length === 0; attempt += 1) await Bun.sleep(2);
    expect(aborts).toEqual([{ jobId: queued!.id, reason: "review claim revoked" }]);
    releaseExecution();
    await stop();
  } finally {
    database.close();
  }
});
test("daemon diagnoses an expired heartbeat lease without leaking from its timer", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const queued = repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED", undefined, reviewIdentity);
    expect(queued).not.toBeNull();

    let beginExecution!: () => void;
    const executionStarted = new Promise<void>((resolve) => { beginExecution = resolve; });
    let releaseExecution!: () => void;
    const execution = new Promise<void>((resolve) => { releaseExecution = resolve; });
    const diagnostics: unknown[] = [];
    const stop = startDaemonLifecycle(repositories, {
      refreshCi: async () => undefined,
      executeReview: async () => {
        beginExecution();
        await execution;
        return { verdict: "APPROVED", detail: {} };
      },
      diagnose: (diagnostic) => diagnostics.push(diagnostic),
      reviewHeartbeatIntervalMs: 1,
      reconciliationIntervalMs: 60_000,
      reviewPollIntervalMs: 60_000,
    });

    await executionStarted;
    database.sqlite.query("UPDATE review_jobs SET lease_expires_at = ? WHERE id = ?").run("2000-01-01T00:00:00.000Z", queued!.id);
    for (let attempt = 0; attempt < 20 && diagnostics.length === 0; attempt += 1) await Bun.sleep(2);

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({ component: "review-worker", error: expect.objectContaining({ message: `Review job ${queued!.id} lease expired` }) });
    releaseExecution();
    await stop();
  } finally {
    database.close();
  }
});

test("daemon diagnoses a live-claim heartbeat failure without throwing from its timer", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED", undefined, reviewIdentity);

    let heartbeatCalls = 0;
    const heartbeatReviewJob = repositories.heartbeatReviewJob.bind(repositories);
    repositories.heartbeatReviewJob = (jobId, claimToken, leaseMs) => {
      heartbeatCalls += 1;
      if (heartbeatCalls > 1) throw new Error("heartbeat storage failure");
      return heartbeatReviewJob(jobId, claimToken, leaseMs);
    };
    let beginExecution!: () => void;
    const executionStarted = new Promise<void>((resolve) => { beginExecution = resolve; });
    let releaseExecution!: () => void;
    const execution = new Promise<void>((resolve) => { releaseExecution = resolve; });
    const diagnostics: unknown[] = [];
    const stop = startDaemonLifecycle(repositories, {
      refreshCi: async () => undefined,
      executeReview: async () => {
        beginExecution();
        await execution;
        return { verdict: "APPROVED", detail: {} };
      },
      diagnose: (diagnostic) => diagnostics.push(diagnostic),
      reviewHeartbeatIntervalMs: 1,
      reconciliationIntervalMs: 60_000,
      reviewPollIntervalMs: 60_000,
    });

    await executionStarted;
    for (let attempt = 0; attempt < 20 && diagnostics.length === 0; attempt += 1) await Bun.sleep(2);

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({ component: "review-worker", error: expect.objectContaining({ message: "heartbeat storage failure" }) });
    releaseExecution();
    await stop();
  } finally {
    database.close();
  }
});
test("lifecycle does not bypass normalized ingress for pull-request review requeue", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({ ...repository, useWebhook: true });
    const complete = (): void => {
      const job = repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED", undefined, reviewIdentity);
      const claimed = job && repositories.claimNextReviewJob();
      if (!claimed?.claimToken) throw new Error("expected claimed review");
      repositories.completeReviewJob(claimed.id, claimed.claimToken, "APPROVED", {});
    };
    const runtime = { refreshCi: async () => undefined, executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }) };
    const review = (deliveryId: string, action: string, state: string, commit = headSha) => ({
      deliveryId, event: "pull_request_review", payload: { action, repository: { full_name: repository.externalId }, pull_request: { number: 7, head: { sha: headSha } }, review: { state, commit_id: commit } },
    });
    complete();
    const config: ParangConfig = { providers: {}, repositories: [{ ...repository, useWebhook: true }] };
    await dispatchDaemonWebhook(repositories, config, runtime, review("approved", "submitted", "approved"));
    await dispatchDaemonWebhook(repositories, config, runtime, review("approved", "submitted", "approved"));
    expect(repositories.claimNextReviewJob()).toBeNull();
    await dispatchDaemonWebhook(repositories, config, runtime, review("dismissed", "dismissed", "dismissed"));
    expect(repositories.claimNextReviewJob()).toBeNull();
    for (const event of [
      review("stale", "submitted", "approved", "c".repeat(40)),
      review("irrelevant-action", "edited", "approved"),
      review("irrelevant-state", "submitted", "commented"),
      { deliveryId: "malformed", event: "pull_request_review", payload: { action: "submitted" } },
    ]) await dispatchDaemonWebhook(repositories, config, runtime, event);
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally {
    database.close();
  }
});

test("webhook claims are heartbeated and stale owners cannot complete", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({ ...repository, useWebhook: true });
    let beginRefresh!: () => void;
    const refreshStarted = new Promise<void>((resolve) => { beginRefresh = resolve; });
    let releaseRefresh!: () => void;
    const refreshHeld = new Promise<void>((resolve) => { releaseRefresh = resolve; });
    let refreshes = 0;
    const runtime = {
      refreshCi: async () => { refreshes += 1; beginRefresh(); await refreshHeld; return { repositoryId: repository.id, pullRequestNumber: 7, headSha, status: "PENDING" as const }; },
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      webhookClaimLeaseMs: 8,
      webhookHeartbeatIntervalMs: 1,
    };
    const webhook = { deliveryId: "heartbeated", event: "pull_request", payload: { repository: { full_name: repository.externalId }, pull_request: { number: 7, head: { sha: headSha } } } };
    const config: ParangConfig = { providers: {}, repositories: [{ ...repository, useWebhook: true }] };
    const dispatch = dispatchDaemonWebhook(repositories, config, runtime, webhook);
    await refreshStarted;
    await Bun.sleep(20);
    await dispatchDaemonWebhook(repositories, config, runtime, webhook);
    expect(refreshes).toBe(1);
    releaseRefresh();
    await dispatch;
    await dispatchDaemonWebhook(repositories, config, runtime, webhook);
    expect(refreshes).toBe(1);

    const heartbeat = repositories.heartbeatWebhookDeliveryClaim.bind(repositories);
    repositories.heartbeatWebhookDeliveryClaim = (deliveryId, claimToken, leaseMs) => {
      repositories.releaseWebhookDeliveryClaim(deliveryId, claimToken);
      heartbeat(deliveryId, claimToken, leaseMs);
    };
    const lost = { ...webhook, deliveryId: "lost-heartbeat" };
    await expect(dispatchDaemonWebhook(repositories, config, { ...runtime, refreshCi: async () => { await Bun.sleep(10); return undefined; } }, lost)).rejects.toThrow("claim is no longer current");
    repositories.heartbeatWebhookDeliveryClaim = heartbeat;
    await dispatchDaemonWebhook(repositories, config, runtime, lost);
    expect(refreshes).toBe(2);
  } finally {
    database.close();
  }
});


test("startup migrates the exact legacy publication-stale row before discovery", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = { ...repository, id: "legacy-order", reviewConfigId: "c".repeat(64), requirePassedCi: false };
    repositories.upsertRepository(configured);
    const queued = repositories.recordCiAndEnqueue(configured.id, 7, headSha, "FAILED", undefined, { baseSha, reviewConfigId: configured.reviewConfigId! });
    if (!queued) throw new Error("expected legacy job");
    database.sqlite.query("UPDATE review_jobs SET state = 'CANCELLED', finished_at = ?, error = ?, completion_code = NULL WHERE id = ?").run(new Date().toISOString(), LEGACY_PUBLICATION_STALE_ERROR, queued.id);
    const order: string[] = [];
    const runtime = {
      refreshCi: async () => undefined,
      executeReview: async () => ({ verdict: "OWNER_CONFIRMATION_REQUIRED" as const, detail: {} }),
      migrateLegacyPublicationStale: async () => { order.push("migration"); return { kind: "terminal" as const, code: "request_not_active" as const }; },
      discoverOpenPullRequests: async () => { order.push("discovery"); return []; },
    };
    const stop = startDaemonLifecycle(repositories, runtime);
    await stop.startupReady;
    expect(order.slice(0, 1)).toEqual(["discovery"]);
    expect(database.sqlite.query<{ completion_code: string | null }, [string]>("SELECT completion_code FROM review_jobs WHERE id = ?").get(queued.id)).toEqual({ completion_code: "legacy_publication_unprovable" });
    await stop();
  } finally { database.close(); }
});

test("legacy migration admits failed CI only when passed-CI gating is disabled", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = { ...repository, id: "legacy-failed-ci", reviewConfigId: "c".repeat(64), requirePassedCi: false };
    repositories.upsertRepository(configured);
    repositories.upsertReviewRequest({ repositoryId: configured.id, pullRequestNumber: 7, headSha, source: "webhook", requestedAt: "2026-08-22T00:00:00.000Z" });
    const queued = repositories.recordCiAndEnqueue(configured.id, 7, headSha, "FAILED", undefined, { baseSha, reviewConfigId: configured.reviewConfigId! });
    if (!queued) throw new Error("expected legacy job");
    database.sqlite.query("UPDATE review_jobs SET state = 'CANCELLED', finished_at = ?, error = ?, completion_code = NULL WHERE id = ?").run(new Date().toISOString(), LEGACY_PUBLICATION_STALE_ERROR, queued.id);
    const runtime = {
      refreshCi: async () => ({ repositoryId: configured.id, pullRequestNumber: 7, headSha, baseSha, reviewConfigId: configured.reviewConfigId, status: "FAILED" as const, running: false, ciFingerprint: "1".repeat(64) }),
      executeReview: async () => ({ verdict: "OWNER_CONFIRMATION_REQUIRED" as const, detail: {} }),
      migrateLegacyPublicationStale: async () => ({ kind: "controller_requeued" as const, snapshotId: repositories.recordCiSnapshot(configured.id, 7, headSha, "FAILED", undefined, false, "1".repeat(64)), baseSha, evidenceEpoch: "2".repeat(64), ciFingerprint: "1".repeat(64), policyDigest: "3".repeat(64) }),
    };
    const stop = startDaemonLifecycle(repositories, runtime);
    await stop.startupReady;
    const migrated = database.sqlite.query<{ state: string; completion_code: string | null }, [string]>("SELECT state, completion_code FROM review_jobs WHERE id = ?").get(queued.id);
    if (!migrated) throw new Error("expected migrated legacy job");
    expect(migrated).toEqual({ state: "CANCELLED", completion_code: "description_changed" });
    await stop();
  } finally { database.close(); }
});


test("transient legacy migration evidence leaves the exact candidate pending", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = { ...repository, id: "legacy-transient", reviewConfigId: "c".repeat(64), requirePassedCi: false };
    repositories.upsertRepository(configured);
    const queued = repositories.recordCiAndEnqueue(configured.id, 7, headSha, "FAILED", undefined, { baseSha, reviewConfigId: configured.reviewConfigId! });
    if (!queued) throw new Error("expected legacy job");
    database.sqlite.query("UPDATE review_jobs SET state = 'CANCELLED', finished_at = ?, error = ?, completion_code = NULL WHERE id = ?").run(new Date().toISOString(), LEGACY_PUBLICATION_STALE_ERROR, queued.id);
    const runtime = {
      refreshCi: async () => undefined,
      executeReview: async () => ({ verdict: "OWNER_CONFIRMATION_REQUIRED" as const, detail: {} }),
      migrateLegacyPublicationStale: async () => { throw new Error("temporary GitHub transport failure"); },
    };
    const stop = startDaemonLifecycle(repositories, runtime);
    await stop.startupReady;
    expect(repositories.listLegacyPublicationStaleCandidates()).toHaveLength(0);
    expect(database.sqlite.query<{ completion_code: string | null }, [string]>("SELECT completion_code FROM review_jobs WHERE id = ?").get(queued.id)).toEqual({ completion_code: "legacy_publication_unprovable" });
    await stop();
  } finally { database.close(); }
});
