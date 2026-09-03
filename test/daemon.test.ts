import { expect, test } from "bun:test";
import {
  createDashboardControls,
  createProductionPassedReviewDispatcher,
  createReviewIngress,
} from "../src/cli/daemon/run.js";
import {
  dispatchDaemonWebhook,
  interpretGitHubPullRequestEvent,
  seedRepositoryPolicies,
  startDaemonLifecycle,
} from "../src/cli/main.js";
import { policyReviewConfigId } from "../src/cli/policy-identity.js";
import { parseConfig } from "../src/config/load.js";
import type { ParangConfig } from "../src/config/types.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { RateLimitGate } from "../src/github-user/rate-limit.js";
import { ReviewIngressDispatcher } from "../src/ingress/dispatch.js";
import { durableGitHubTargets, githubWebhookReviewIntent, manualGitHubReviewIntent } from "../src/ingress/github.js";
import { createProductionRuntime } from "../src/runtime/production.js";
import { ParangDatabase } from "../src/storage/database.js";
import { makeDescriptionSnapshotKey, Repositories } from "../src/storage/repositories.js";
import { LEGACY_PUBLICATION_STALE_ERROR } from "../src/storage/repository-types.js";

const repository = {
  id: "repo-1",
  provider: "github" as const,
  externalId: "123",
  owner: "acme",
  name: "widget",
  defaultBranch: "main",
  enabled: true,
  reviewConfigId: "c".repeat(64),
};
const headSha = "a".repeat(40);
const reviewDescription = createDescriptionObservationV1({ title: "Fixture review", body: "Fixture review body" });
const reviewDescriptionIdentity = {
  observedDescriptionDigest: reviewDescription.observedDescriptionDigest,
  projectionDigest: reviewDescription.projection.projectionDigest,
} as const;
const reviewJobIdentity = (baseSha: string, reviewConfigId: string) => ({
  baseSha,
  reviewConfigId,
  ...reviewDescriptionIdentity,
});
const reviewObservationIdentity = (
  repositoryId: string,
  pullRequestNumber: number,
  headSha: string,
  baseSha: string,
  reviewConfigId: string,
) => ({
  baseSha,
  reviewConfigId,
  snapshotKey: makeDescriptionSnapshotKey({
    repositoryId,
    pullRequestNumber,
    headSha,
    baseSha,
    observedDescriptionDigest: reviewDescriptionIdentity.observedDescriptionDigest,
  }),
  ...reviewDescriptionIdentity,
  intentProjection: reviewDescription.projection,
  ciFingerprint: "f".repeat(64),
});

test("daemon configuration rejects removed Pi selectors", () => {
  expect(() => parseConfig({ providers: {}, repositories: [], pi_harness_profile: "pi-v1" })).toThrow(
    "config.pi_harness_profile: is not supported",
  );
  expect(() =>
    parseConfig({
      providers: { github: {} },
      repositories: [
        {
          id: repository.id,
          provider: repository.provider,
          externalId: repository.externalId,
          owner: repository.owner,
          name: repository.name,
          defaultBranch: repository.defaultBranch,
          enabled: repository.enabled,
          piHarnessEnabled: false,
        },
      ],
    }),
  ).toThrow("repositories[0].piHarnessEnabled: is not supported");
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
    const config: ParangConfig = {
      providers: { github: { apiUrl: "https://api.github.com" } },
      repositories: [configured],
    };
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
    const config: ParangConfig = {
      providers: { github: { apiUrl: "https://api.github.com" } },
      repositories: [configured],
    };
    repositories.upsertRepository({
      ...configured,
      reviewConfigId: "0".repeat(64),
      webhookUrl: "https://parang.example/hook",
      webhookId: 42,
    });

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
    const targetRepository = {
      ...repository,
      id: "target-repo",
      externalId: "acme/widget",
      owner: "acme",
      name: "widget",
      reviewConfigId: "c".repeat(64),
      enabled: true,
      useWebhook: true,
    };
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
    expect(manualGitHubReviewIntent(pullRequestUrl, "daemon", targets)).toMatchObject({
      repositoryId: targetRepository.id,
      presetId: targetRepository.reviewConfigId,
    });
    expect(githubWebhookReviewIntent(webhook, targets)).toMatchObject({
      repositoryId: targetRepository.id,
      pullRequestNumber: 7,
    });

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

test("manual review resolves an open PR without requiring passed CI or a GitHub reviewer assignment", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = {
      ...repository,
      externalId: "acme/widget",
      reviewConfigId: "c".repeat(64),
      requirePassedCi: false,
    };
    repositories.upsertRepository(configured);
    repositories.upsertReviewRequest({
      repositoryId: configured.id,
      pullRequestNumber: 4669,
      headSha,
      requestedAt: "2026-08-23T00:00:00Z",
      requestEpoch: "2026-08-23T00:00:00Z",
      source: "poll",
    });
    repositories.clearReviewRequest(configured.id, 4669, "request_not_active", headSha);
    let resolved = 0;
    let discovered = 0;
    const manualDescription = createDescriptionObservationV1({ title: "Draft review", body: "Manual review body" });
    const ingress = createReviewIngress(repositories, {
      resolvePullRequest: async (_repository: unknown, pullRequestNumber: number) => {
        resolved += 1;
        return pullRequestNumber === 4669
          ? {
              headSha,
              baseSha: "b".repeat(40),
              observedDescriptionDigest: manualDescription.observedDescriptionDigest,
              projectionDigest: manualDescription.projection.projectionDigest,
              intentProjection: manualDescription.projection,
            }
          : undefined;
      },
      discoverOpenPullRequests: async () => {
        discovered += 1;
        return [];
      },
      refreshCi: async () => ({
        repositoryId: configured.id,
        pullRequestNumber: 4669,
        headSha,
        baseSha: "b".repeat(40),
        reviewConfigId: configured.reviewConfigId,
        status: "FAILED",
        running: true,
        ciFingerprint: "f".repeat(64),
        observedDescriptionDigest: manualDescription.observedDescriptionDigest,
        projectionDigest: manualDescription.projection.projectionDigest,
        intentProjection: manualDescription.projection,
      }),
      executeReview: async () => ({ verdict: "OWNER_CONFIRMATION_REQUIRED" }),
    } as never);
    const intent = manualGitHubReviewIntent("https://github.com/acme/widget/pull/4669", "dashboard", ingress.targets);
    expect(await ingress.reviews.dispatch(intent)).toBe("accepted");
    expect(resolved).toBe(1);
    expect(discovered).toBe(0);
    expect(
      database.sqlite
        .query<{ state: string; head_sha: string; request_authority: string }, []>(
          "SELECT state, head_sha, request_authority FROM review_jobs ORDER BY requested_at DESC LIMIT 1",
        )
        .get(),
    ).toEqual({ state: "QUEUED", head_sha: headSha, request_authority: "manual" });
    expect(
      database.sqlite
        .query<{ count: number }, [string, number, string, string]>(
          "SELECT COUNT(*) AS count FROM review_description_snapshots WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND base_sha = ?",
        )
        .get(configured.id, 4669, headSha, "b".repeat(40)),
    ).toEqual({ count: 1 });
    expect(
      database.sqlite
        .query<{ status: string; running: number }, []>(
          "SELECT status, running FROM ci_snapshots ORDER BY observed_at DESC LIMIT 1",
        )
        .get(),
    ).toEqual({ status: "FAILED", running: 1 });
    expect(repositories.dashboardStatus().cards).toMatchObject([
      { kind: "QUEUED", pullRequestNumber: 4669, headSha, gate: { kind: "NONE" } },
    ]);
    repositories.upsertReviewRequest({
      repositoryId: configured.id,
      pullRequestNumber: 4669,
      headSha,
      requestedAt: "2026-08-24T00:00:00Z",
      requestEpoch: "2026-08-24T00:00:00Z",
      source: "poll",
    });
    repositories.clearReviewRequest(configured.id, 4669, "request_not_active", headSha);
    expect(
      database.sqlite
        .query<{ state: string }, []>("SELECT state FROM review_jobs ORDER BY requested_at DESC LIMIT 1")
        .get(),
    ).toEqual({ state: "QUEUED" });
  } finally {
    database.close();
  }
});

test("manual admission rejects a head/base-only resolution", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = {
      ...repository,
      externalId: "acme/widget",
      reviewConfigId: "c".repeat(64),
      requirePassedCi: false,
    };
    repositories.upsertRepository(configured);
    const ingress = createReviewIngress(repositories, {
      resolvePullRequest: async () => ({ headSha, baseSha: "b".repeat(40) }),
      refreshCi: async () => ({
        repositoryId: configured.id,
        pullRequestNumber: 4669,
        headSha,
        baseSha: "b".repeat(40),
        reviewConfigId: configured.reviewConfigId,
        status: "PASSED",
      }),
      executeReview: async () => ({ verdict: "OWNER_CONFIRMATION_REQUIRED" }),
    } as never);
    const intent = manualGitHubReviewIntent("https://github.com/acme/widget/pull/4669", "dashboard", ingress.targets);
    expect(await ingress.reviews.dispatch(intent)).toBe("stale");
    expect(database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM review_jobs").get()).toEqual({
      count: 0,
    });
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
    repositories.admitControllerSession(
      { repositoryId: repository.id, pullRequestNumber: 7, headSha, baseSha, presetId: "c".repeat(64), generation: 1 },
      "dashboard-session",
      "dashboard-task",
    );
    const aborts: Array<{ readonly sessionId: string; readonly reason: string }> = [];
    const runtime = {
      refreshCi: async () => undefined,
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      abortReviewSession(sessionId: string, reason: string): void {
        const durable = database.sqlite
          .query<{ state: string; cancellation_reason: string | null }, [string]>(
            "SELECT state, cancellation_reason FROM review_sessions WHERE id = ?",
          )
          .get(sessionId);
        expect(durable).toEqual({ state: "CANCELLED", cancellation_reason: reason });
        aborts.push({ sessionId, reason });
      },
    };
    const repositoryLifecycle = { list: () => [], status: () => [], add: () => {}, remove: () => true };
    const ingress = {
      targets: durableGitHubTargets(repositories),
      reviews: new ReviewIngressDispatcher({
        repositories,
        resolver: { resolve: async () => undefined },
        queue: () => {},
      }),
    };
    const controls = createDashboardControls(repositories, runtime, 3, repositoryLifecycle, ingress);
    const sessions = controls.sessions;
    if (sessions === undefined) throw new Error("dashboard session controls are missing");

    expect(await sessions.cancel("dashboard-session")).toBe("cancelled");
    expect(aborts).toEqual([{ sessionId: "dashboard-session", reason: "cancelled_by_dashboard" }]);
    expect(
      database.sqlite
        .query<{ state: string; cancellation_reason: string | null }, [string]>(
          "SELECT state, cancellation_reason FROM review_sessions WHERE id = ?",
        )
        .get("dashboard-session"),
    ).toEqual({ state: "CANCELLED", cancellation_reason: "cancelled_by_dashboard" });
  } finally {
    database.close();
  }
});

test("composed dashboard job cancellation preserves the repository store receiver", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const job = repositories.recordCiAndEnqueue(
      repository.id,
      8,
      headSha,
      "PASSED",
      undefined,
      reviewJobIdentity(baseSha, repository.reviewConfigId!),
    );
    if (!job) throw new Error("expected dashboard cancellation job");
    const claimed = repositories.claimNextReviewJob();
    if (!claimed?.claimToken) throw new Error("expected claimed dashboard cancellation job");
    const aborts: string[] = [];
    const controls = createDashboardControls(
      repositories,
      {
        refreshCi: async () => undefined,
        executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
        abortReviewJob(jobId: string): void {
          expect(
            database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(jobId),
          ).toEqual({ state: "CANCELLED" });
          aborts.push(jobId);
        },
      },
      3,
      { list: () => [], status: () => [], add: () => {}, remove: () => true },
      {
        targets: durableGitHubTargets(repositories),
        reviews: new ReviewIngressDispatcher({
          repositories,
          resolver: { resolve: async () => undefined },
          queue: () => {},
        }),
      },
    );
    expect(await controls.cancel(claimed.id)).toBe("cancelled");
    expect(aborts).toEqual([claimed.id]);
  } finally {
    database.close();
  }
});

test("dashboard retry maps runtime validation errors to a precise blocked outcome", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const queued = repositories.recordCiAndEnqueue(
      repository.id,
      4720,
      headSha,
      "PASSED",
      undefined,
      reviewJobIdentity(baseSha, repository.reviewConfigId!),
    );
    if (!queued) throw new Error("expected retry fixture job");
    const claimed = repositories.claimNextReviewJob();
    if (!claimed?.claimToken) throw new Error("expected retry fixture claim");
    repositories.failReviewJob(
      claimed.id,
      claimed.claimToken,
      "controller synthesis failed: transient provider response",
    );
    const runtime = {
      refreshCi: async () => undefined,
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      retryReviewJobRequest: async () => {
        throw new TypeError("exact-head review-request evidence is unavailable");
      },
    };
    const repositoryLifecycle = { list: () => [], status: () => [], add: () => {}, remove: () => true };
    const ingress = {
      targets: durableGitHubTargets(repositories),
      reviews: new ReviewIngressDispatcher({
        repositories,
        resolver: { resolve: async () => undefined },
        queue: () => {},
      }),
    };
    const controls = createDashboardControls(repositories, runtime, 3, repositoryLifecycle, ingress);
    expect(await controls.retry?.(claimed.id)).toBe("blocked_stale");
    expect(
      database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(claimed.id),
    ).toEqual({ state: "FAILED" });
  } finally {
    database.close();
  }
});

test("daemon runs at most three reviews concurrently and starts queued work as a worker frees", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    for (const pullRequestNumber of [7, 8, 9, 10]) {
      repositories.recordCiAndEnqueue(
        repository.id,
        pullRequestNumber,
        `${pullRequestNumber}`.repeat(40),
        "PASSED",
        undefined,
        reviewJobIdentity(baseSha, repository.reviewConfigId),
      );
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
  } finally {
    database.close();
  }
});

const reviewIdentity = reviewJobIdentity(baseSha, repository.reviewConfigId);
const dispatchPassedReview = (repositories: Repositories) =>
  createProductionPassedReviewDispatcher(repositories, "p".repeat(64));
test("webhook events are ignored for the default polling-only repository", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    let refreshes = 0;
    await dispatchDaemonWebhook(
      repositories,
      { providers: {}, repositories: [repository] },
      {
        refreshCi: async () => {
          refreshes += 1;
          return { repositoryId: repository.id, pullRequestNumber: 7, headSha, status: "PASSED" as const };
        },
        executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      },
      {
        deliveryId: "polling-only",
        event: "pull_request",
        payload: {
          repository: { full_name: repository.externalId },
          pull_request: { number: 7, head: { sha: headSha } },
        },
      },
    );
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
    const config: ParangConfig = {
      providers: {},
      repositories: [{ ...repository, reviewConfigId: "d".repeat(64), useWebhook: true }],
    };
    const runtime = {
      refreshCi: async (...args: unknown[]) => {
        refreshCalls.push(args);
        return {
          repositoryId: repository.id,
          pullRequestNumber: 7,
          headSha,
          status: "PASSED" as const,
          ...reviewIdentity,
        };
      },
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
    };
    const webhook = {
      deliveryId: "delivery-1",
      event: "pull_request",
      payload: {
        repository: { id: repository.externalId, full_name: repository.externalId },
        pull_request: { number: 7, head: { sha: headSha } },
      },
    };

    await dispatchDaemonWebhook(repositories, config, runtime, webhook, dispatchPassedReview(repositories));
    await dispatchDaemonWebhook(repositories, config, runtime, webhook, dispatchPassedReview(repositories));

    expect(refreshCalls).toHaveLength(1);
    expect(refreshCalls[0]).toMatchObject([
      { id: repository.id, reviewConfigId: repository.reviewConfigId },
      7,
      headSha,
    ]);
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
    repositories.upsertReviewRequest({
      repositoryId: configured.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestedAt: "2026-08-25T00:00:00.000Z",
    });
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
        pull_request: {
          number: 7,
          html_url: "https://github.com/acme/widget/pull/7",
          head: { sha: headSha },
          base: { sha: baseSha },
          title: "webhook title must not be used",
          body: "webhook body must not be used",
        },
        sender: { login: "owner" },
      },
    };
    expect(githubWebhookReviewIntent(webhook, durableGitHubTargets(repositories))).toBeUndefined();
    let refreshes = 0;
    await dispatchDaemonWebhook(
      repositories,
      { providers: {}, repositories: [configured] },
      {
        isReviewRequested: async () => ({ requested: true, requestEpoch: "2026-08-25T00:00:00.000Z" }),
        refreshCi: async () => {
          refreshes += 1;
          return {
            repositoryId: configured.id,
            pullRequestNumber: 7,
            headSha,
            baseSha,
            reviewConfigId: configured.reviewConfigId,
            status: "PASSED" as const,
            observedDescriptionDigest: observation.observedDescriptionDigest,
            projectionDigest: observation.projection.projectionDigest,
            intentProjection: observation.projection,
          };
        },
        executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      },
      webhook,
    );
    expect(refreshes).toBe(1);
    expect(database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM review_jobs").get()).toEqual({
      count: 1,
    });
    expect(
      database.sqlite
        .query<{ state: string; observed_description_digest: string | null }, [string]>(
          "SELECT state, observed_description_digest FROM review_jobs WHERE id = ?",
        )
        .get(initial.id),
    ).toEqual({ state: "QUEUED", observed_description_digest: observation.observedDescriptionDigest });
  } finally {
    database.close();
  }
});

test("edited lifecycle supersedes changed automatic identity once and leaves manual work untouched", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const configured = { ...repository, externalId: "acme/widget", owner: "acme", name: "widget", useWebhook: true };
    const repositories = new Repositories(database);
    repositories.upsertRepository(configured);
    const firstObservation = createDescriptionObservationV1({ title: "Title", body: "First" });
    const secondObservation = createDescriptionObservationV1({ title: "Title", body: "Second" });
    repositories.upsertReviewRequest({
      repositoryId: configured.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestedAt: "2026-08-25T00:00:00.000Z",
    });
    const initial = repositories.recordCiAndEnqueue(configured.id, 7, headSha, "PASSED", undefined, {
      baseSha,
      reviewConfigId: configured.reviewConfigId!,
      observedDescriptionDigest: firstObservation.observedDescriptionDigest,
      projectionDigest: firstObservation.projection.projectionDigest,
    });
    if (!initial) throw new Error("expected initial automatic job");
    const webhook = (deliveryId: string) => ({
      deliveryId,
      event: "pull_request" as const,
      payload: {
        action: "edited",
        number: 7,
        repository: { full_name: configured.externalId },
        pull_request: { number: 7, head: { sha: headSha }, base: { sha: baseSha }, title: "ignored", body: "ignored" },
        sender: { login: "owner" },
      },
    });
    const runtime = {
      isReviewRequested: async () => ({ requested: true, requestEpoch: "2026-08-25T00:00:00.000Z" }),
      refreshCi: async () => ({
        repositoryId: configured.id,
        pullRequestNumber: 7,
        headSha,
        baseSha,
        reviewConfigId: configured.reviewConfigId,
        status: "PASSED" as const,
        observedDescriptionDigest: secondObservation.observedDescriptionDigest,
        projectionDigest: secondObservation.projection.projectionDigest,
        intentProjection: secondObservation.projection,
      }),
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
    };
    expect(githubWebhookReviewIntent(webhook("edited-changed"), durableGitHubTargets(repositories))).toBeUndefined();
    await dispatchDaemonWebhook(
      repositories,
      { providers: {}, repositories: [configured] },
      runtime,
      webhook("edited-changed"),
    );
    await dispatchDaemonWebhook(
      repositories,
      { providers: {}, repositories: [configured] },
      runtime,
      webhook("edited-duplicate"),
    );
    expect(database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM review_jobs").get()).toEqual({
      count: 1,
    });
    expect(
      database.sqlite
        .query<{ state: string; request_authority: string; observed_description_digest: string | null }, [string]>(
          "SELECT state, request_authority, observed_description_digest FROM review_jobs WHERE id = ?",
        )
        .get(initial.id),
    ).toEqual({
      state: "QUEUED",
      request_authority: "assignment",
      observed_description_digest: secondObservation.observedDescriptionDigest,
    });
    expect(
      database.sqlite
        .query<{ state: string; request_authority: string; observed_description_digest: string | null }, []>(
          "SELECT state, request_authority, observed_description_digest FROM review_jobs ORDER BY requested_at DESC LIMIT 1",
        )
        .get(),
    ).toEqual({
      state: "QUEUED",
      request_authority: "assignment",
      observed_description_digest: secondObservation.observedDescriptionDigest,
    });
  } finally {
    database.close();
  }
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
    repositories.upsertReviewRequest({
      repositoryId: configured.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestedAt: requestEpoch,
    });
    const initial = repositories.recordCiAndEnqueue(configured.id, 7, headSha, "PASSED", undefined, {
      baseSha,
      reviewConfigId: configured.reviewConfigId!,
      observedDescriptionDigest: firstObservation.observedDescriptionDigest,
      projectionDigest: firstObservation.projection.projectionDigest,
    });
    if (!initial) throw new Error("expected initial automatic job");
    let assignmentChecks = 0;
    const webhook = {
      deliveryId: "edited-assignment-removed",
      event: "pull_request" as const,
      payload: {
        action: "edited",
        number: 7,
        repository: { full_name: configured.externalId },
        pull_request: { number: 7, head: { sha: headSha }, base: { sha: baseSha }, title: "ignored", body: "ignored" },
        sender: { login: "owner" },
      },
    };
    await dispatchDaemonWebhook(
      repositories,
      { providers: {}, repositories: [configured] },
      {
        isReviewRequested: async () => {
          assignmentChecks += 1;
          return assignmentChecks === 1 ? { requested: true, requestEpoch } : { requested: false, requestEpoch };
        },
        refreshCi: async () => ({
          repositoryId: configured.id,
          pullRequestNumber: 7,
          headSha,
          baseSha,
          reviewConfigId: configured.reviewConfigId,
          status: "PASSED" as const,
          observedDescriptionDigest: secondObservation.observedDescriptionDigest,
          projectionDigest: secondObservation.projection.projectionDigest,
          intentProjection: secondObservation.projection,
        }),
        executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      },
      webhook,
    );
    expect(assignmentChecks).toBe(2);
    expect(database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM review_jobs").get()).toEqual({
      count: 1,
    });
    expect(
      database.sqlite
        .query<{ state: string; observed_description_digest: string | null }, [string]>(
          "SELECT state, observed_description_digest FROM review_jobs WHERE id = ?",
        )
        .get(initial.id),
    ).toEqual({ state: "QUEUED", observed_description_digest: firstObservation.observedDescriptionDigest });
  } finally {
    database.close();
  }
});

test("edited lifecycle does not queue an automatic draft when the authoritative refresh is absent", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const configured = { ...repository, externalId: "acme/widget", owner: "acme", name: "widget", useWebhook: true };
    const repositories = new Repositories(database);
    repositories.upsertRepository(configured);
    repositories.upsertReviewRequest({ repositoryId: configured.id, pullRequestNumber: 7, headSha, source: "poll" });
    const webhook = {
      deliveryId: "edited-draft",
      event: "pull_request" as const,
      payload: {
        action: "edited",
        number: 7,
        repository: { full_name: configured.externalId },
        pull_request: { number: 7, head: { sha: headSha } },
        sender: { login: "owner" },
      },
    };
    expect(githubWebhookReviewIntent(webhook, durableGitHubTargets(repositories))).toBeUndefined();
    await dispatchDaemonWebhook(
      repositories,
      { providers: {}, repositories: [configured] },
      {
        isReviewRequested: async () => true,
        refreshCi: async () => undefined,
        executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      },
      webhook,
    );
    expect(database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM review_jobs").get()).toEqual({
      count: 0,
    });
  } finally {
    database.close();
  }
});

test("edited lifecycle remains ignored and idempotent when assignment is absent", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const configured = { ...repository, externalId: "acme/widget", owner: "acme", name: "widget", useWebhook: true };
    const repositories = new Repositories(database);
    repositories.upsertRepository(configured);
    let refreshes = 0;
    const webhook = (deliveryId: string) => ({
      deliveryId,
      event: "pull_request" as const,
      payload: {
        action: "edited",
        number: 7,
        repository: { full_name: configured.externalId },
        pull_request: { number: 7, head: { sha: headSha } },
        sender: { login: "owner" },
      },
    });
    const runtime = {
      isReviewRequested: async () => false,
      refreshCi: async () => {
        refreshes += 1;
        return undefined;
      },
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
    };
    expect(
      githubWebhookReviewIntent(webhook("edited-no-assignment"), durableGitHubTargets(repositories)),
    ).toBeUndefined();
    await dispatchDaemonWebhook(
      repositories,
      { providers: {}, repositories: [configured] },
      runtime,
      webhook("edited-no-assignment"),
    );
    await dispatchDaemonWebhook(
      repositories,
      { providers: {}, repositories: [configured] },
      runtime,
      webhook("edited-no-assignment"),
    );
    expect(refreshes).toBe(0);
    expect(database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM review_jobs").get()).toEqual({
      count: 0,
    });
  } finally {
    database.close();
  }
});
test("review-requested webhook persists a fallback card before CI evidence exists", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({ ...repository, useWebhook: true });
    await dispatchDaemonWebhook(
      repositories,
      { providers: {}, repositories: [{ ...repository, useWebhook: true }] },
      {
        githubLogin: "reviewer",
        refreshCi: async () => undefined,
        executeReview: async () => ({ verdict: "APPROVED", detail: {} }),
      },
      {
        deliveryId: "review-requested-fallback",
        event: "pull_request",
        payload: {
          action: "review_requested",
          repository: { full_name: repository.externalId },
          requested_reviewer: { login: "reviewer" },
          review_request: { created_at: "2026-08-21T00:00:00.000Z" },
          pull_request: { number: 7, head: { sha: headSha } },
        },
      },
    );
    expect(repositories.dashboardStatus().requested).toMatchObject([
      { pullRequestNumber: 7, headSha, requestedAt: "2026-08-21T00:00:00.000Z" },
    ]);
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
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestedAt: "2026-08-21T00:00:00.000Z",
    });
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      status: "RESOLVED",
      reviewState: "APPROVED",
      submittedAt: "2026-08-21T00:01:00.000Z",
    });
    repositories.clearReviewRequest(repository.id, 7, "request consumed", headSha);
    await dispatchDaemonWebhook(
      repositories,
      { providers: {}, repositories: [{ ...repository, useWebhook: true }] },
      {
        githubLogin: "reviewer",
        isReviewRequested: async () => false,
        refreshCi: async () => undefined,
        executeReview: async () => ({ verdict: "APPROVED", detail: {} }),
      },
      {
        deliveryId: "review-requested-delayed",
        event: "pull_request",
        payload: {
          action: "review_requested",
          repository: { full_name: repository.externalId },
          requested_reviewer: { login: "reviewer" },
          review_request: { created_at: "2026-08-21T00:00:00.000Z" },
          pull_request: { number: 7, head: { sha: headSha } },
        },
      },
    );
    expect(repositories.listOpenReviewRequests()).toEqual([]);
    expect(repositories.dashboardStatus().cards).toMatchObject([
      { pullRequestNumber: 7, kind: "COMPLETED", tag: "APPROVED" },
    ]);
  } finally {
    database.close();
  }
});
test("startup preserves completed-first ordering and periodic discovery publishes a new request first", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestedAt: "2026-08-21T00:00:00.000Z",
    });
    const order: string[] = [];
    const stop = startDaemonLifecycle(repositories, {
      refreshCi: async () => undefined,
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      discoverCompletedReviews: async () => {
        order.push("completed");
        return [
          {
            repositoryId: repository.id,
            pullRequestNumber: 7,
            headSha,
            status: "RESOLVED" as const,
            reviewState: "APPROVED" as const,
            submittedAt: "2026-08-21T00:01:00.000Z",
          },
        ];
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
    expect(repositories.dashboardStatus().cards).toMatchObject([
      { pullRequestNumber: 7, kind: "COMPLETED", tag: "APPROVED" },
    ]);
    for (let attempt = 0; attempt < 40 && !order.slice(2).includes("completed"); attempt += 1) await Bun.sleep(5);
    expect(order[2]).toBe("open");
    expect(order.slice(2)).toContain("completed");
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
        return [
          {
            repositoryId: repository.id,
            pullRequestNumber: 7,
            headSha: head,
            baseSha,
            reviewConfigId: repository.reviewConfigId,
            status: "PENDING" as const,
            reviewRequestAt: `2026-08-24T00:00:0${openCalls}Z`,
          },
        ];
      },
      discoverCompletedReviews: async () => {
        completedCalls += 1;
        return completedCalls === 1
          ? []
          : [
              {
                repositoryId: repository.id,
                pullRequestNumber: 7,
                headSha: oldHead,
                status: "STALE" as const,
                staleReason: "closed" as const,
              },
            ];
      },
      refreshCi: async (_configured, _pullRequestNumber, headSha) => ({
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha,
        baseSha,
        reviewConfigId: repository.reviewConfigId,
        status: "PENDING" as const,
        running: true,
      }),
      reconcileClosedPullRequest: async (_configured, _pullRequestNumber, _status, headSha) => {
        reconciledHeads.push(headSha);
      },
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
    const started = new Promise<void>((resolve) => {
      executionStarted = resolve;
    });
    const runtime = {
      discoverOpenPullRequests: async () => [
        {
          repositoryId: repository.id,
          pullRequestNumber: 7,
          headSha,
          status: "PENDING" as const,
          reviewRequestAt: "2026-08-21T00:00:00.000Z",
          baseSha,
          reviewConfigId: repository.reviewConfigId,
        },
      ],
      refreshCi: async () => ({
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha,
        status: "PASSED" as const,
        baseSha,
        reviewConfigId: repository.reviewConfigId,
        ...reviewDescriptionIdentity,
      }),
      executeReview: async () => {
        executionStarted();
        await new Promise<void>((resolve) => {
          releaseExecution = resolve;
        });
        return { verdict: "APPROVED" as const, detail: {} };
      },
      reconciliationIntervalMs: 60_000,
      reviewPollIntervalMs: 60_000,
    };
    const stop = startDaemonLifecycle(repositories, runtime, dispatchPassedReview(repositories));
    await stop.startupReady;
    await started;
    expect(repositories.dashboardStatus().jobs).toMatchObject([
      { repositoryId: repository.id, pullRequestNumber: 7, headSha, state: "RUNNING" },
    ]);
    expect(
      database.sqlite
        .query<{ last_success_at: string | null }, [string, string]>(
          "SELECT last_success_at FROM discovery_health WHERE repository_id = ? AND component = ?",
        )
        .get(repository.id, "ci"),
    ).toMatchObject({ last_success_at: expect.any(String) });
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
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestedAt: "2999-01-01T00:00:00.000Z",
    });
    let refreshes = 0;
    let releaseExecution: (() => void) | undefined;
    let executionStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      executionStarted = resolve;
    });
    const runtime = {
      discoverOpenPullRequests: async () => [
        {
          repositoryId: repository.id,
          pullRequestNumber: 7,
          headSha,
          status: "PENDING" as const,
          reviewRequestAt: "2999-01-01T00:00:00.000Z",
          baseSha,
          reviewConfigId: repository.reviewConfigId,
        },
      ],
      refreshCi: async () => {
        refreshes += 1;
        return {
          repositoryId: repository.id,
          pullRequestNumber: 7,
          headSha,
          status: "PASSED" as const,
          baseSha,
          reviewConfigId: repository.reviewConfigId,
          ...reviewDescriptionIdentity,
        };
      },
      executeReview: async () => {
        executionStarted();
        await new Promise<void>((resolve) => {
          releaseExecution = resolve;
        });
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
    repositories.upsertReviewRequest({
      repositoryId: configured.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestedAt: "2999-01-01T00:00:00.000Z",
    });
    let releaseExecution: (() => void) | undefined;
    let executionStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      executionStarted = resolve;
    });
    let refreshes = 0;
    const runtime = {
      discoverOpenPullRequests: async () => [
        {
          repositoryId: configured.id,
          pullRequestNumber: 7,
          headSha,
          status: "PENDING" as const,
          reviewRequestAt: "2999-01-01T00:00:00.000Z",
          baseSha,
          reviewConfigId: configured.reviewConfigId,
        },
      ],
      refreshCi: async () => {
        refreshes += 1;
        return {
          repositoryId: configured.id,
          pullRequestNumber: 7,
          headSha,
          status: "FAILED" as const,
          ...reviewObservationIdentity(configured.id, 7, headSha, baseSha, configured.reviewConfigId!),
        };
      },
      executeReview: async () => {
        executionStarted();
        await new Promise<void>((resolve) => {
          releaseExecution = resolve;
        });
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

    await dispatchDaemonWebhook(
      repositories,
      { providers: {}, repositories: [{ ...repository, useWebhook: true }] },
      {
        refreshCi: async () => undefined,
        executeReview: async () => ({ verdict: "APPROVED", detail: {} }),
      },
      webhook,
    );

    expect(repositories.listPendingCiObservations()).toEqual([
      {
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha: currentHead,
      },
    ]);
  } finally {
    database.close();
  }
});
test("pull-request webhook identifies an opted-in repository by GitHub full_name", () => {
  const config: ParangConfig = {
    providers: {},
    repositories: [{ ...repository, externalId: "acme/widget", useWebhook: true }],
  };

  expect(
    interpretGitHubPullRequestEvent(config.repositories, {
      deliveryId: "delivery-full-name",
      event: "pull_request",
      payload: {
        repository: { id: 987, full_name: "acme/widget" },
        pull_request: { number: 7, head: { sha: headSha } },
      },
    }),
  ).toMatchObject({ repositoryId: repository.id, pullRequestNumber: 7, headSha });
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
        return {
          repositoryId: repository.id,
          pullRequestNumber: 7,
          headSha,
          status: "PASSED" as const,
          ...reviewIdentity,
        };
      },
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
    };
    const webhook = (deliveryId: string) => ({
      deliveryId,
      event: "pull_request",
      payload: {
        repository: { id: repository.externalId, full_name: repository.externalId },
        pull_request: { number: 7, head: { sha: headSha } },
      },
    });
    await dispatchDaemonWebhook(repositories, config, runtime, webhook("added"));
    expect(
      database.sqlite
        .query<{ status: string }, [string]>("SELECT status FROM ci_snapshots WHERE repository_id = ?")
        .get(repository.id),
    ).toEqual({ status: "PASSED" });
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
    const webhook = {
      deliveryId: "delivery-retry",
      event: "pull_request",
      payload: {
        repository: { id: repository.externalId, full_name: repository.externalId },
        pull_request: { number: 7, head: { sha: headSha } },
      },
    };

    await expect(dispatchDaemonWebhook(repositories, config, runtime, webhook)).rejects.toThrow(
      "transient review failure",
    );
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
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "webhook",
      requestedAt: "2026-08-25T00:00:00.000Z",
      requestEpoch: "2026-08-25T00:00:00.000Z",
    });
    const statuses: Array<"PENDING" | "PASSED"> = ["PENDING", "PASSED"];
    const config: ParangConfig = { providers: {}, repositories: [{ ...repository, useWebhook: true }] };
    const runtime = {
      refreshCi: async () => ({
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha,
        status: statuses.shift() ?? "PASSED",
        ...reviewObservationIdentity(repository.id, 7, headSha, baseSha, repository.reviewConfigId!),
      }),
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
    };
    const webhook = (deliveryId: string) => ({
      deliveryId,
      event: "pull_request",
      payload: {
        repository: { id: repository.externalId, full_name: repository.externalId },
        pull_request: { number: 7, head: { sha: headSha } },
      },
    });

    await dispatchDaemonWebhook(repositories, config, runtime, webhook("delivery-pending"));
    expect(repositories.claimNextReviewJob()).toBeNull();
    await dispatchDaemonWebhook(
      repositories,
      config,
      runtime,
      webhook("delivery-passed"),
      dispatchPassedReview(repositories),
    );
    expect(repositories.claimNextReviewJob()).toMatchObject({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
    });
  } finally {
    database.close();
  }
});
test("production PASSED callback binds a PENDING-to-PASSED admission to its fresh CI snapshot", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const requestEpoch = "2026-08-25T00:00:00.000Z";
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestedAt: requestEpoch,
      requestEpoch,
    });
    repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PENDING");
    const ciFingerprint = "1".repeat(64);
    await createProductionPassedReviewDispatcher(
      repositories,
      "2".repeat(64),
    )({
      ...reviewObservationIdentity(repository.id, 7, headSha, baseSha, repository.reviewConfigId!),
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      status: "PASSED",
      sourceUrl: "https://ci.example/passed",
      reviewRequestAt: requestEpoch,
      ciFingerprint,
    });

    const snapshot = database.sqlite
      .query<{ id: string; status: string; authorization_fingerprint: string | null }, []>(
        "SELECT id, status, authorization_fingerprint FROM ci_snapshots ORDER BY rowid DESC LIMIT 1",
      )
      .get();
    const job = database.sqlite
      .query<
        {
          ciSnapshotId: string;
          ciFingerprint: string | null;
          policyDigest: string | null;
          requestEpoch: string | null;
          requestAuthority: string;
        },
        []
      >(
        "SELECT ci_snapshot_id AS ciSnapshotId, ci_fingerprint AS ciFingerprint, policy_digest AS policyDigest, request_epoch AS requestEpoch, request_authority AS requestAuthority FROM review_jobs",
      )
      .get();
    if (!job) throw new Error("fresh PASSED snapshot did not enqueue a job");
    expect(snapshot).toEqual({ id: job?.ciSnapshotId, status: "PASSED", authorization_fingerprint: ciFingerprint });
    expect(job).toMatchObject({
      ciFingerprint: expect.any(String),
      policyDigest: "2".repeat(64),
      requestEpoch,
      requestAuthority: "assignment",
    });
    expect(job?.ciFingerprint).not.toBe(ciFingerprint);
  } finally {
    database.close();
  }
});
test("production PASSED callback replaces a materially changed PASSED authorization with its fresh snapshot", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const requestEpoch = "2026-08-25T00:00:00.000Z";
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestedAt: requestEpoch,
      requestEpoch,
    });
    const dispatcher = createProductionPassedReviewDispatcher(repositories, "3".repeat(64));
    const first = createDescriptionObservationV1({ title: "First title", body: "First body" });
    const second = createDescriptionObservationV1({ title: "Second title", body: "Second body" });
    await dispatcher({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      status: "PASSED",
      reviewRequestAt: requestEpoch,
      ciFingerprint: "4".repeat(64),
      baseSha,
      reviewConfigId: repository.reviewConfigId,
      snapshotKey: makeDescriptionSnapshotKey({
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha,
        baseSha,
        observedDescriptionDigest: first.observedDescriptionDigest,
      }),
      observedDescriptionDigest: first.observedDescriptionDigest,
      projectionDigest: first.projection.projectionDigest,
      intentProjection: first.projection,
    });
    await dispatcher({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      status: "PASSED",
      reviewRequestAt: requestEpoch,
      ciFingerprint: "5".repeat(64),
      baseSha,
      reviewConfigId: repository.reviewConfigId,
      snapshotKey: makeDescriptionSnapshotKey({
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha,
        baseSha,
        observedDescriptionDigest: second.observedDescriptionDigest,
      }),
      observedDescriptionDigest: second.observedDescriptionDigest,
      projectionDigest: second.projection.projectionDigest,
      intentProjection: second.projection,
    });

    const snapshot = database.sqlite
      .query<{ id: string; authorization_fingerprint: string | null }, []>(
        "SELECT id, authorization_fingerprint FROM ci_snapshots ORDER BY rowid DESC LIMIT 1",
      )
      .get();
    const job = database.sqlite
      .query<
        {
          ciSnapshotId: string;
          ciFingerprint: string | null;
          policyDigest: string | null;
          observedDescriptionDigest: string | null;
          projectionDigest: string | null;
          requestAuthority: string;
        },
        []
      >(
        "SELECT ci_snapshot_id AS ciSnapshotId, ci_fingerprint AS ciFingerprint, policy_digest AS policyDigest, observed_description_digest AS observedDescriptionDigest, projection_digest AS projectionDigest, request_authority AS requestAuthority FROM review_jobs",
      )
      .get();
    if (!job) throw new Error("changed PASSED snapshot did not enqueue a job");
    expect(database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM review_jobs").get()).toEqual({
      count: 1,
    });
    expect(snapshot).toEqual({ id: job?.ciSnapshotId, authorization_fingerprint: "5".repeat(64) });
    expect(job).toMatchObject({
      ciFingerprint: "5".repeat(64),
      policyDigest: "3".repeat(64),
      observedDescriptionDigest: second.observedDescriptionDigest,
      projectionDigest: second.projection.projectionDigest,
      requestAuthority: "assignment",
    });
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
    const executionHeld = new Promise<void>((resolve) => {
      releaseExecution = resolve;
    });
    const stop = startDaemonLifecycle(
      repositories,
      {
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
      },
      dispatchPassedReview(repositories),
    );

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
    expect(repositories.listPendingCiObservations()).toEqual([
      { repositoryId: repository.id, pullRequestNumber: 7, headSha, reviewRequestAt: expect.any(String) },
    ]);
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

    expect(
      database.sqlite
        .query<{ state: string; error: string | null }, [string]>("SELECT state, error FROM review_jobs WHERE id = ?")
        .get(job.id),
    ).toEqual({ state: "CANCELLED", error: "request_not_active" });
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
    const job = repositories.enqueueReviewForPassedHead(
      repository.id,
      4713,
      headSha,
      reviewIdentity,
      snapshotId,
      true,
      0,
      "manual",
    );
    if (!job) throw new Error("expected a manual review job");
    let assignmentChecks = 0;
    const stop = startDaemonLifecycle(repositories, {
      discoverOpenPullRequests: async () => [],
      isReviewRequested: async () => {
        assignmentChecks += 1;
        return false;
      },
      refreshCi: async () => undefined,
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      reconciliationIntervalMs: 60_000,
      reviewPollIntervalMs: 60_000,
    });
    await stop.startupReady;
    await stop();
    expect(assignmentChecks).toBe(0);
    const stored = database.sqlite
      .query<{ state: string; error: string | null }, [string]>("SELECT state, error FROM review_jobs WHERE id = ?")
      .get(job.id);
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
    const blocker = repositories.recordCiAndEnqueue(
      repository.id,
      999,
      "9".repeat(40),
      "PASSED",
      undefined,
      reviewIdentity,
    );
    const job = repositories.recordCiAndEnqueue(repository.id, 4712, headSha, "PASSED", undefined, reviewIdentity);
    if (!blocker || !job) throw new Error("expected queued review jobs");
    let entered!: () => void;
    let release!: () => void;
    const enteredDiscovery = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const releaseDiscovery = new Promise<void>((resolve) => {
      release = resolve;
    });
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

    expect(
      database.sqlite
        .query<{ state: string; error: string | null }, [string]>("SELECT state, error FROM review_jobs WHERE id = ?")
        .get(job.id),
    ).toEqual({ state: "QUEUED", error: null });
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
    const blocker = repositories.recordCiAndEnqueue(
      repository.id,
      999,
      "9".repeat(40),
      "PASSED",
      undefined,
      reviewIdentity,
    );
    const errorHead = "e".repeat(40);
    const rateHead = "f".repeat(40);
    const errorJob = repositories.recordCiAndEnqueue(
      repository.id,
      4712,
      errorHead,
      "PASSED",
      undefined,
      reviewIdentity,
    );
    const rateJob = repositories.recordCiAndEnqueue(repository.id, 4713, rateHead, "PASSED", undefined, reviewIdentity);
    if (!blocker || !errorJob || !rateJob) throw new Error("expected queued review jobs");
    let entered!: () => void;
    let release!: () => void;
    const enteredDiscovery = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const releaseDiscovery = new Promise<void>((resolve) => {
      release = resolve;
    });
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

    expect(
      database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(errorJob.id),
    ).toEqual({ state: "QUEUED" });
    expect(
      database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(rateJob.id),
    ).toEqual({ state: "QUEUED" });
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
      discoverOpenPullRequests: async () => [
        { repositoryId: repository.id, pullRequestNumber: 4712, headSha: currentHead, status: "PENDING" as const },
      ],
      isReviewRequested: async (_configured, _pullRequestNumber, observedHeadSha) =>
        observedHeadSha.toLowerCase() === currentHead,
      refreshCi: async () => undefined,
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      reconciliationIntervalMs: 60_000,
      reviewPollIntervalMs: 60_000,
    });
    await stop.startupReady;
    await stop();

    expect(
      database.sqlite
        .query<{ state: string; error: string | null }, [string]>("SELECT state, error FROM review_jobs WHERE id = ?")
        .get(stale.id),
    ).toEqual({ state: "CANCELLED", error: "request_not_active" });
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
    const enteredDiscovery = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const releaseDiscovery = new Promise<void>((resolve) => {
      release = resolve;
    });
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
        expect(
          database.sqlite
            .query<{ state: string; error: string | null }, [string]>(
              "SELECT state, error FROM review_jobs WHERE id = ?",
            )
            .get(jobId),
        ).toEqual({ state: "CANCELLED", error: "request_not_active" });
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
    expect(
      database.sqlite
        .query<{ state: string; error: string | null }, [string]>("SELECT state, error FROM review_jobs WHERE id = ?")
        .get(job.id),
    ).toEqual({ state: "CANCELLED", error: "request_not_active" });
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
    const disabledRepository = {
      ...repository,
      id: "repo-3",
      externalId: "789",
      name: "disabled-widget",
      enabled: false,
    };
    let startupDiscovered!: () => void;
    let addedRefreshed!: () => void;
    const startupDiscovery = new Promise<void>((resolve) => {
      startupDiscovered = resolve;
    });
    const addedRefresh = new Promise<void>((resolve) => {
      addedRefreshed = resolve;
    });
    const discoveredRepositoryIds: string[] = [];
    let addedRefreshes = 0;
    const stop = startDaemonLifecycle(
      repositories,
      {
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
          return {
            repositoryId: configured.id,
            pullRequestNumber,
            headSha: observedHeadSha,
            status: "PASSED" as const,
            ...reviewIdentity,
          };
        },
        executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
        reconciliationIntervalMs: 5,
        reviewPollIntervalMs: 60_000,
      },
      dispatchPassedReview(repositories),
    );
    await startupDiscovery;
    repositories.upsertRepository(addedRepository);
    repositories.upsertRepository(disabledRepository);
    await addedRefresh;
    await Bun.sleep(20);

    expect(discoveredRepositoryIds).toContain(addedRepository.id);
    expect(discoveredRepositoryIds).not.toContain(disabledRepository.id);
    expect(repositories.listPendingCiObservations()).toEqual([
      { repositoryId: addedRepository.id, pullRequestNumber: 8, headSha, reviewRequestAt: expect.any(String) },
    ]);
    expect(database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM review_jobs").get()).toEqual({
      count: 1,
    });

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
    expect(
      database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(queued!.id),
    ).toEqual({ state: "CANCELLED" });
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
      discoverOpenPullRequests: async () => [
        { repositoryId: repository.id, pullRequestNumber: 7, headSha: "not-a-sha", status: "PENDING" as const },
      ],
      refreshCi: async () => {
        throw new Error("malformed discovery must not refresh");
      },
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

      environment: {
        PARANG_GITHUB_USER_TOKEN: "user-token",
        PARANG_WORKSPACE_ROOT: "/tmp/parang-production-test",
        PARANG_BWRAP_PATH: "/usr/bin/bwrap",
        PARANG_GJC_SECCOMP_PROFILE: "/tmp/parang-gjc-seccomp",
        PARANG_GJC_TREE_WORKER: "/tmp/parang-gjc-review-tree-worker",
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
          stdout: JSON.stringify({
            number: 7,
            headRefOid: headSha,
            baseRefOid: baseSha,
            baseRefName: "main",
            title: "",
            body: "",
            author: { login: "contributor" },
            state: "CLOSED",
            isDraft: false,
            mergeable: "MERGEABLE",
          }),
          stderr: "",
        };
      },
    });
    expect(await runtime.refreshCi(repository, 7, headSha)).toEqual({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      status: "CANCELLED",
    });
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
    await dispatchDaemonWebhook(
      freshDaemon,
      { providers: {}, repositories: [repository] },
      {
        refreshCi: async () => {
          refreshes += 1;
          return { repositoryId: repository.id, pullRequestNumber: 7, headSha, status: "PASSED" };
        },
        executeReview: async () => ({ verdict: "APPROVED", detail: {} }),
      },
      {
        deliveryId: "stale-toml",
        event: "pull_request",
        payload: {
          repository: { id: repository.externalId, full_name: repository.externalId },
          pull_request: { number: 7, head: { sha: headSha } },
        },
      },
    );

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
    const executionStarted = new Promise<void>((resolve) => {
      beginExecution = resolve;
    });
    let releaseExecution!: () => void;
    const execution = new Promise<void>((resolve) => {
      releaseExecution = resolve;
    });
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

    expect(
      database.sqlite
        .query<{ state: string; finished_at: string | null }, [string]>(
          "SELECT state, finished_at FROM review_jobs WHERE id = ?",
        )
        .get(queued!.id),
    ).toMatchObject({ state: "CANCELLED" });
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
    const executionStarted = new Promise<void>((resolve) => {
      beginExecution = resolve;
    });
    let releaseExecution!: () => void;
    const execution = new Promise<void>((resolve) => {
      releaseExecution = resolve;
    });
    const aborts: Array<{ jobId: string; reason: string }> = [];
    const stop = startDaemonLifecycle(repositories, {
      refreshCi: async () => undefined,
      executeReview: async () => {
        beginExecution();
        await execution;
        return { verdict: "APPROVED", detail: {} };
      },
      abortReviewJob: (jobId, reason) => aborts.push({ jobId, reason }),
      reviewHeartbeatIntervalMs: 1,
      reconciliationIntervalMs: 60_000,
      reviewPollIntervalMs: 60_000,
    });
    await executionStarted;
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: "d".repeat(40),
      source: "poll",
    });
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
    const executionStarted = new Promise<void>((resolve) => {
      beginExecution = resolve;
    });
    let releaseExecution!: () => void;
    const execution = new Promise<void>((resolve) => {
      releaseExecution = resolve;
    });
    const aborts: Array<{ jobId: string; reason: string }> = [];
    const stop = startDaemonLifecycle(repositories, {
      refreshCi: async () => undefined,
      executeReview: async () => {
        beginExecution();
        await execution;
        return { verdict: "APPROVED", detail: {} };
      },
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
    const executionStarted = new Promise<void>((resolve) => {
      beginExecution = resolve;
    });
    let releaseExecution!: () => void;
    const execution = new Promise<void>((resolve) => {
      releaseExecution = resolve;
    });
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
    database.sqlite
      .query("UPDATE review_jobs SET lease_expires_at = ? WHERE id = ?")
      .run("2000-01-01T00:00:00.000Z", queued!.id);
    for (let attempt = 0; attempt < 20 && diagnostics.length === 0; attempt += 1) await Bun.sleep(2);

    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({
      component: "review-worker",
      error: expect.objectContaining({ message: `Review job ${queued!.id} lease expired` }),
    });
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
    const executionStarted = new Promise<void>((resolve) => {
      beginExecution = resolve;
    });
    let releaseExecution!: () => void;
    const execution = new Promise<void>((resolve) => {
      releaseExecution = resolve;
    });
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
    expect(diagnostics[0]).toMatchObject({
      component: "review-worker",
      error: expect.objectContaining({ message: "heartbeat storage failure" }),
    });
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
    const runtime = {
      refreshCi: async () => undefined,
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
    };
    const review = (deliveryId: string, action: string, state: string, commit = headSha) => ({
      deliveryId,
      event: "pull_request_review",
      payload: {
        action,
        repository: { full_name: repository.externalId },
        pull_request: { number: 7, head: { sha: headSha } },
        review: { state, commit_id: commit },
      },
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
    ])
      await dispatchDaemonWebhook(repositories, config, runtime, event);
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
    const refreshStarted = new Promise<void>((resolve) => {
      beginRefresh = resolve;
    });
    let releaseRefresh!: () => void;
    const refreshHeld = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    let refreshes = 0;
    const runtime = {
      refreshCi: async () => {
        refreshes += 1;
        beginRefresh();
        await refreshHeld;
        return { repositoryId: repository.id, pullRequestNumber: 7, headSha, status: "PENDING" as const };
      },
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      webhookClaimLeaseMs: 8,
      webhookHeartbeatIntervalMs: 1,
    };
    const webhook = {
      deliveryId: "heartbeated",
      event: "pull_request",
      payload: {
        repository: { full_name: repository.externalId },
        pull_request: { number: 7, head: { sha: headSha } },
      },
    };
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
    await expect(
      dispatchDaemonWebhook(
        repositories,
        config,
        {
          ...runtime,
          refreshCi: async () => {
            await Bun.sleep(10);
            return undefined;
          },
        },
        lost,
      ),
    ).rejects.toThrow("claim is no longer current");
    repositories.heartbeatWebhookDeliveryClaim = heartbeat;
    await dispatchDaemonWebhook(repositories, config, runtime, lost);
    expect(refreshes).toBe(2);
  } finally {
    database.close();
  }
});

test("startup ignores synthetic legacy-stale rows created after v49 and proceeds to discovery", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = { ...repository, id: "legacy-order", reviewConfigId: "c".repeat(64), requirePassedCi: false };
    repositories.upsertRepository(configured);
    const queued = repositories.recordCiAndEnqueue(configured.id, 7, headSha, "FAILED", undefined, {
      baseSha,
      reviewConfigId: configured.reviewConfigId!,
    });
    if (!queued) throw new Error("expected legacy job");
    database.sqlite
      .query(
        "UPDATE review_jobs SET state = 'CANCELLED', finished_at = ?, error = ?, completion_code = NULL WHERE id = ?",
      )
      .run(new Date().toISOString(), LEGACY_PUBLICATION_STALE_ERROR, queued.id);
    const order: string[] = [];
    const runtime = {
      refreshCi: async () => undefined,
      executeReview: async () => ({ verdict: "OWNER_CONFIRMATION_REQUIRED" as const, detail: {} }),
      migrateLegacyPublicationStale: async () => {
        order.push("migration");
        return { kind: "defer" as const };
      },
      discoverOpenPullRequests: async () => {
        order.push("discovery");
        return [];
      },
    };
    const stop = startDaemonLifecycle(repositories, runtime);
    await stop.startupReady;
    expect(order.slice(0, 1)).toEqual(["discovery"]);
    expect(order).not.toContain("migration");
    expect(
      database.sqlite
        .query<{ completion_code: string | null }, [string]>("SELECT completion_code FROM review_jobs WHERE id = ?")
        .get(queued.id),
    ).toEqual({ completion_code: null });
    await stop();
  } finally {
    database.close();
  }
});

test("legacy read-only reconciliation is delegated to runtime before its exact observation is applied", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = {
      ...repository,
      id: "legacy-read-only",
      externalId: "legacy-read-only",
      reviewConfigId: "c".repeat(64),
    };
    repositories.upsertRepository(configured);
    const detail = { reconciliationToken: "legacy-token", publicationTarget: "formal_review" };
    const candidate = {
      jobId: "legacy-job",
      repositoryId: configured.id,
      pullRequestNumber: 7,
      headSha,
      baseSha,
      reviewConfigId: configured.reviewConfigId!,
      priority: 0,
      requestedAt: "2026-08-29T00:00:00.000Z",
      error: LEGACY_PUBLICATION_STALE_ERROR,
      evidenceEpoch: "e".repeat(64),
      publicationTarget: "formal_review" as const,
      historicalDetail: detail,
      actions: [],
      intents: [],
    };
    let listed = false;
    repositories.listLegacyPublicationStaleCandidates = () => {
      if (listed) return [];
      listed = true;
      return [candidate];
    };
    repositories.classifyLegacyPublicationStaleCandidate = () => ({
      kind: "reconciling",
      actionKey: "legacy-action",
      verdict: "APPROVED",
      body: "legacy body",
      evidenceEpoch: "e".repeat(64),
      publicationTarget: "formal_review",
      detail,
    });
    let applied: string | undefined;
    repositories.applyLegacyPublicationStaleDecision = (_jobId, decision) => {
      applied = decision.kind;
      return "resolved";
    };
    let runtimeCalls = 0;
    const stop = startDaemonLifecycle(repositories, {
      refreshCi: async () => undefined,
      executeReview: async () => ({ verdict: "OWNER_CONFIRMATION_REQUIRED" as const, detail: {} }),
      migrateLegacyPublicationStale: async () => {
        runtimeCalls += 1;
        return { kind: "publication_observed" as const, detail };
      },
    });
    await stop.startupReady;
    expect(runtimeCalls).toBe(1);
    expect(applied).toBe("publication_observed");
    await stop();
  } finally {
    database.close();
  }
});

test("post-v49 synthetic legacy-stale rows never invoke remote migration", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = {
      ...repository,
      id: "legacy-transient",
      reviewConfigId: "c".repeat(64),
      requirePassedCi: false,
    };
    repositories.upsertRepository(configured);
    const queued = repositories.recordCiAndEnqueue(configured.id, 7, headSha, "FAILED", undefined, {
      baseSha,
      reviewConfigId: configured.reviewConfigId!,
    });
    if (!queued) throw new Error("expected legacy job");
    database.sqlite
      .query(
        "UPDATE review_jobs SET state = 'CANCELLED', finished_at = ?, error = ?, completion_code = NULL WHERE id = ?",
      )
      .run(new Date().toISOString(), LEGACY_PUBLICATION_STALE_ERROR, queued.id);
    let migrationCalls = 0;
    const runtime = {
      refreshCi: async () => undefined,
      executeReview: async () => ({ verdict: "OWNER_CONFIRMATION_REQUIRED" as const, detail: {} }),
      migrateLegacyPublicationStale: async () => {
        migrationCalls += 1;
        throw new Error("temporary GitHub transport failure");
      },
    };
    const stop = startDaemonLifecycle(repositories, runtime);
    await stop.startupReady;
    expect(repositories.listLegacyPublicationStaleCandidates()).toHaveLength(0);
    expect(migrationCalls).toBe(0);
    expect(
      database.sqlite
        .query<{ completion_code: string | null }, [string]>("SELECT completion_code FROM review_jobs WHERE id = ?")
        .get(queued.id),
    ).toEqual({ completion_code: null });
    await stop();
  } finally {
    database.close();
  }
});

test("periodic GitHub observation failures leave native claims enabled", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PENDING");
    const nativeClaims: boolean[] = [];
    const diagnostics: unknown[] = [];
    let refreshCalls = 0;
    const stop = startDaemonLifecycle(repositories, {
      refreshCi: async () => {
        refreshCalls += 1;
        throw new Error("GitHub check-runs pagination failed");
      },
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      setNativeClaimsEnabled: (enabled) => nativeClaims.push(enabled),
      diagnose: (diagnostic) => diagnostics.push(diagnostic),
      reconciliationIntervalMs: 5,
      reviewPollIntervalMs: 60_000,
    });
    await stop.startupReady;
    await Bun.sleep(20);

    expect(refreshCalls).toBeGreaterThan(1);
    expect(nativeClaims).toEqual([false, true]);
    expect(diagnostics).toContainEqual(
      expect.objectContaining({
        component: "reconciliation",
        error: expect.objectContaining({ message: "GitHub check-runs pagination failed" }),
      }),
    );
    await stop();
  } finally {
    database.close();
  }
});

test("periodic native custody repair failures disable native claims", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const nativeClaims: boolean[] = [];
    let custodyPasses = 0;
    const stop = startDaemonLifecycle(repositories, {
      refreshCi: async () => undefined,
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      reconcileNativeTreeCustody: async () => {
        custodyPasses += 1;
        if (custodyPasses > 1) throw new Error("native custody repair failed");
      },
      setNativeClaimsEnabled: (enabled) => nativeClaims.push(enabled),
      reconciliationIntervalMs: 5,
      reviewPollIntervalMs: 60_000,
    });
    await stop.startupReady;
    await Bun.sleep(20);

    expect(custodyPasses).toBeGreaterThan(1);
    expect(nativeClaims.slice(0, 2)).toEqual([false, true]);
    expect(nativeClaims.at(-1)).toBeFalse();
    await stop();
  } finally {
    database.close();
  }
});

test("startup custody failure recovers admission after a later clean repair pass", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const configured = { ...repository, requirePassedCi: false };
    const repositories = new Repositories(database);
    repositories.upsertRepository(configured);
    repositories.recordCiAndEnqueue(
      configured.id,
      7,
      headSha,
      "PASSED",
      undefined,
      reviewJobIdentity(baseSha, configured.reviewConfigId),
    );
    const nativeClaims: boolean[] = [];
    let custodyPasses = 0;
    let runtimeReaps = 0;
    let workspaceReconciliations = 0;
    let reviewExecutions = 0;
    const releaseRuntimeReap = Promise.withResolvers<void>();
    const stop = startDaemonLifecycle(repositories, {
      refreshCi: async () => undefined,
      executeReview: async () => {
        reviewExecutions += 1;
        return { verdict: "APPROVED" as const, detail: {} };
      },
      reconcileNativeTreeCustody: async () => {
        custodyPasses += 1;
        if (custodyPasses === 1) throw new Error("transient startup custody failure");
      },
      reapControllerRuntime: async () => {
        runtimeReaps += 1;
        await releaseRuntimeReap.promise;
      },
      reconcileControllerWorkspaces: async () => {
        workspaceReconciliations += 1;
      },
      setNativeClaimsEnabled: (enabled) => nativeClaims.push(enabled),
      reconciliationIntervalMs: 5,
      reviewPollIntervalMs: 5,
    });

    await stop.startupReady;
    for (let attempt = 0; runtimeReaps === 0 && attempt < 40; attempt += 1) await Bun.sleep(5);
    await Bun.sleep(20);
    const claimsBeforeCleanupCompleted = nativeClaims.at(-1);
    const runtimeReapsBeforeCleanupCompleted = runtimeReaps;
    const workspaceReconciliationsBeforeRuntimeReap = workspaceReconciliations;
    releaseRuntimeReap.resolve();
    for (let attempt = 0; nativeClaims.at(-1) !== true && attempt < 40; attempt += 1) await Bun.sleep(5);
    for (let attempt = 0; reviewExecutions === 0 && attempt < 40; attempt += 1) await Bun.sleep(5);

    expect(nativeClaims.slice(0, 2)).toEqual([false, false]);
    expect(claimsBeforeCleanupCompleted).toBeFalse();
    expect(runtimeReapsBeforeCleanupCompleted).toBe(1);
    expect(workspaceReconciliationsBeforeRuntimeReap).toBe(0);
    expect(nativeClaims.at(-1)).toBeTrue();
    expect(runtimeReaps).toBe(1);
    expect(workspaceReconciliations).toBe(1);
    expect(reviewExecutions).toBe(1);
    await stop();
  } finally {
    database.close();
  }
});

test("periodic custody failure re-enables claims without repeating startup cleanup", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const nativeClaims: boolean[] = [];
    let custodyPasses = 0;
    let runtimeReaps = 0;
    let workspaceReconciliations = 0;
    const stop = startDaemonLifecycle(repositories, {
      refreshCi: async () => undefined,
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      reconcileNativeTreeCustody: async () => {
        custodyPasses += 1;
        if (custodyPasses === 2) throw new Error("transient periodic custody failure");
      },
      reapControllerRuntime: async () => {
        runtimeReaps += 1;
      },
      reconcileControllerWorkspaces: async () => {
        workspaceReconciliations += 1;
      },
      setNativeClaimsEnabled: (enabled) => nativeClaims.push(enabled),
      reconciliationIntervalMs: 5,
      reviewPollIntervalMs: 60_000,
    });

    await stop.startupReady;
    for (
      let attempt = 0;
      !(nativeClaims.includes(false, 2) && nativeClaims.at(-1) === true) && attempt < 40;
      attempt += 1
    )
      await Bun.sleep(5);

    expect(nativeClaims).toEqual([false, true, false, true]);
    expect(runtimeReaps).toBe(1);
    expect(workspaceReconciliations).toBe(1);
    await stop();
  } finally {
    database.close();
  }
});

test("custody repair continues while startup prerequisites block admission", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const releaseMigrationVerification = Promise.withResolvers<void>();
    const nativeClaims: boolean[] = [];
    let custodyPasses = 0;
    let runtimeReaps = 0;
    let workspaceReconciliations = 0;
    const stop = startDaemonLifecycle(repositories, {
      refreshCi: async () => undefined,
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      verifyNativeCustodyMigration: async () => releaseMigrationVerification.promise,
      reconcileNativeTreeCustody: async () => {
        custodyPasses += 1;
      },
      reapControllerRuntime: async () => {
        runtimeReaps += 1;
      },
      reconcileControllerWorkspaces: async () => {
        workspaceReconciliations += 1;
      },
      setNativeClaimsEnabled: (enabled) => nativeClaims.push(enabled),
      reconciliationIntervalMs: 5,
      reviewPollIntervalMs: 60_000,
    });

    await Bun.sleep(25);
    const passesBeforePrerequisites = custodyPasses;
    expect(passesBeforePrerequisites).toBeGreaterThan(0);
    expect(runtimeReaps).toBe(0);
    expect(workspaceReconciliations).toBe(0);
    expect(nativeClaims).toEqual([false]);

    releaseMigrationVerification.resolve();
    await stop.startupReady;

    expect(custodyPasses).toBeGreaterThanOrEqual(passesBeforePrerequisites);
    expect(runtimeReaps).toBe(1);
    expect(workspaceReconciliations).toBe(1);
    expect(nativeClaims).toEqual([false, true]);
    await stop();
  } finally {
    database.close();
  }
});

test("admission rechecks stranded custody when no repair dispatcher exists", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    let custodyScans = 0;
    repositories.scanStrandedReviewTreesV2 = () => {
      custodyScans += 1;
      return custodyScans === 1 ? [] : [{} as never];
    };
    const nativeClaims: boolean[] = [];
    let runtimeReaps = 0;
    let workspaceReconciliations = 0;
    const stop = startDaemonLifecycle(repositories, {
      refreshCi: async () => undefined,
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      reapControllerRuntime: async () => {
        runtimeReaps += 1;
      },
      reconcileControllerWorkspaces: async () => {
        workspaceReconciliations += 1;
      },
      setNativeClaimsEnabled: (enabled) => nativeClaims.push(enabled),
      reconciliationIntervalMs: 60_000,
      reviewPollIntervalMs: 60_000,
    });

    await stop.startupReady;

    expect(custodyScans).toBe(2);
    expect(runtimeReaps).toBe(0);
    expect(workspaceReconciliations).toBe(0);
    expect(nativeClaims).toEqual([false, false]);
    await stop();
  } finally {
    database.close();
  }
});

test("startup native custody repair does not spin on unresolved custody", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    let custodyPasses = 0;
    repositories.scanStrandedReviewTreesV2 = () => [{} as never];
    const stop = startDaemonLifecycle(repositories, {
      refreshCi: async () => undefined,
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      reconcileNativeTreeCustody: async () => {
        custodyPasses += 1;
      },
      reconciliationIntervalMs: 60_000,
      reviewPollIntervalMs: 60_000,
    });

    await stop.startupReady;

    expect(custodyPasses).toBe(1);
    await stop();
  } finally {
    database.close();
  }
});

test("periodic native custody repair runs while GitHub rate-limit gate is blocked", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const gate = new RateLimitGate();
    gate.recordBlocked("rest_primary", Date.now() + 60_000);
    let custodyPasses = 0;
    const stop = startDaemonLifecycle(repositories, {
      refreshCi: async () => undefined,
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      reconcileNativeTreeCustody: async () => {
        custodyPasses += 1;
      },
      rateLimitGate: gate,
      reconciliationIntervalMs: 5,
      reviewPollIntervalMs: 60_000,
    });
    await stop.startupReady;
    await Bun.sleep(20);

    expect(custodyPasses).toBeGreaterThan(1);
    await stop();
  } finally {
    database.close();
  }
});

test("native custody repair waits for an active in-process review controller", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED", undefined, reviewIdentity);
    const execution = Promise.withResolvers<{ verdict: "APPROVED"; detail: Record<string, never> }>();
    let executionStarted = false;
    let custodyPasses = 0;
    const stop = startDaemonLifecycle(repositories, {
      refreshCi: async () => undefined,
      executeReview: async () => {
        executionStarted = true;
        return execution.promise;
      },
      reconcileNativeTreeCustody: async () => {
        custodyPasses += 1;
      },
      reconciliationIntervalMs: 5,
      reviewPollIntervalMs: 5,
    });

    await stop.startupReady;
    for (let attempt = 0; !executionStarted && attempt < 40; attempt += 1) await Bun.sleep(5);
    expect(executionStarted).toBeTrue();
    const passesWhileReviewActive = custodyPasses;
    await Bun.sleep(25);
    expect(custodyPasses).toBe(passesWhileReviewActive);

    execution.resolve({ verdict: "APPROVED", detail: {} });
    for (let attempt = 0; custodyPasses === passesWhileReviewActive && attempt < 40; attempt += 1) await Bun.sleep(5);
    expect(custodyPasses).toBeGreaterThan(passesWhileReviewActive);
    await stop();
  } finally {
    database.close();
  }
});

test("completed-review discovery continues while review controllers are active", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED", undefined, reviewIdentity);
    const execution = Promise.withResolvers<{ verdict: "APPROVED"; detail: Record<string, never> }>();
    let executionStarted = false;
    let completedReviewScans = 0;
    const stop = startDaemonLifecycle(repositories, {
      refreshCi: async () => undefined,
      executeReview: async () => {
        executionStarted = true;
        return execution.promise;
      },
      discoverCompletedReviews: async () => {
        completedReviewScans += 1;
        return [];
      },
      reconciliationIntervalMs: 2,
      reviewPollIntervalMs: 2,
    });

    await stop.startupReady;
    for (let attempt = 0; !executionStarted && attempt < 40; attempt += 1) await Bun.sleep(5);
    expect(executionStarted).toBeTrue();
    const scansAtExecutionStart = completedReviewScans;
    for (let attempt = 0; completedReviewScans === scansAtExecutionStart && attempt < 40; attempt += 1)
      await Bun.sleep(5);
    expect(completedReviewScans).toBeGreaterThan(scansAtExecutionStart);

    execution.resolve({ verdict: "APPROVED", detail: {} });
    await stop();
  } finally {
    database.close();
  }
});

test("slow GitHub reconciliation does not block native custody repair cadence", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const remote = Promise.withResolvers<void>();
    let refreshStarted = false;
    let custodyPasses = 0;
    const stop = startDaemonLifecycle(repositories, {
      refreshCi: async () => {
        refreshStarted = true;
        await remote.promise;
        return undefined;
      },
      executeReview: async () => ({ verdict: "APPROVED" as const, detail: {} }),
      reconcileNativeTreeCustody: async () => {
        custodyPasses += 1;
      },
      reconciliationIntervalMs: 5,
      reviewPollIntervalMs: 60_000,
    });
    await stop.startupReady;
    repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PENDING");
    for (let attempt = 0; !refreshStarted && attempt < 20; attempt += 1) await Bun.sleep(5);
    expect(refreshStarted).toBeTrue();
    const passesDuringRemoteRead = custodyPasses;
    await Bun.sleep(20);

    expect(custodyPasses).toBeGreaterThan(passesDuringRemoteRead);
    remote.resolve();
    await stop();
  } finally {
    database.close();
  }
});

test("review polling claims queued work during slow remote reconciliation", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    let executionStarted = false;
    let completedReviewScans = 0;
    const execution = Promise.withResolvers<{ verdict: "APPROVED"; detail: Record<string, never> }>();
    const remoteStarted = Promise.withResolvers<void>();
    const releaseRemote = Promise.withResolvers<void>();
    const stop = startDaemonLifecycle(repositories, {
      refreshCi: async () => undefined,
      executeReview: async () => {
        executionStarted = true;
        return execution.promise;
      },
      discoverCompletedReviews: async () => {
        completedReviewScans += 1;
        if (completedReviewScans > 1) {
          remoteStarted.resolve();
          await releaseRemote.promise;
        }
        return [];
      },
      reconciliationIntervalMs: 5,
      reviewPollIntervalMs: 5,
    });

    await stop.startupReady;
    await remoteStarted.promise;
    repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED", undefined, reviewIdentity);
    for (let attempt = 0; !executionStarted && attempt < 40; attempt += 1) await Bun.sleep(5);

    expect(executionStarted).toBeTrue();
    execution.resolve({ verdict: "APPROVED", detail: {} });
    releaseRemote.resolve();
    await stop();
  } finally {
    database.close();
  }
});

test("review polling waits for an in-flight custody admission turn", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    let custodyPasses = 0;
    let executionStarted = false;
    const custodyStarted = Promise.withResolvers<void>();
    const releaseCustody = Promise.withResolvers<void>();
    const stop = startDaemonLifecycle(repositories, {
      refreshCi: async () => undefined,
      executeReview: async () => {
        executionStarted = true;
        return { verdict: "APPROVED" as const, detail: {} };
      },
      reconcileNativeTreeCustody: async () => {
        custodyPasses += 1;
        if (custodyPasses === 2) {
          custodyStarted.resolve();
          await releaseCustody.promise;
        }
      },
      reconciliationIntervalMs: 5,
      reviewPollIntervalMs: 5,
    });

    await stop.startupReady;
    await custodyStarted.promise;
    repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED", undefined, reviewIdentity);
    await Bun.sleep(30);
    expect(executionStarted).toBeFalse();

    releaseCustody.resolve();
    for (let attempt = 0; !executionStarted && attempt < 40; attempt += 1) await Bun.sleep(5);
    expect(executionStarted).toBeTrue();
    await stop();
  } finally {
    database.close();
  }
});

test("remote reconciliation yields while an exact-owner review is active", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED", undefined, reviewIdentity);
    const execution = Promise.withResolvers<{ verdict: "APPROVED"; detail: Record<string, never> }>();
    let executionStarted = false;
    let completedReviewScans = 0;
    const stop = startDaemonLifecycle(repositories, {
      refreshCi: async () => undefined,
      executeReview: async () => {
        executionStarted = true;
        return execution.promise;
      },
      discoverCompletedReviews: async () => {
        completedReviewScans += 1;
        return [];
      },
      reconciliationIntervalMs: 5,
      reviewPollIntervalMs: 5,
    });
    await stop.startupReady;
    for (let attempt = 0; !executionStarted && attempt < 20; attempt += 1) await Bun.sleep(5);
    expect(executionStarted).toBeTrue();
    completedReviewScans = 0;
    await Bun.sleep(20);

    expect(completedReviewScans).toBe(0);
    execution.resolve({ verdict: "APPROVED", detail: {} });
    await stop();
  } finally {
    database.close();
  }
});
