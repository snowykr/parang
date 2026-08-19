import { expect, test } from "bun:test";
import { dispatchDaemonWebhook, interpretGitHubPullRequestEvent, seedRepositoryPolicies, startDaemonLifecycle } from "../src/cli/main.js";
import { policyReviewConfigId } from "../src/cli/policy-identity.js";
import { parseConfig } from "../src/config/load.js";
import { createProductionRuntime, internalProductionReviewExecutor } from "../src/runtime/production.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import type { ParangConfig } from "../src/config/types.js";

const repository = { id: "repo-1", provider: "github" as const, externalId: "123", owner: "acme", name: "widget", defaultBranch: "main", enabled: true, mergeMode: "auto" as const, reviewConfigId: "c".repeat(64) };
const headSha = "a".repeat(40);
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
      mergeMode: repository.mergeMode,
      piHarnessEnabled: false,
    }],
  })).toThrow("repositories[0].piHarnessEnabled: is not supported");
});

test("daemon policy identity binds the direct GJC execution contract", () => {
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
      mergeMode: repository.mergeMode,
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
      mergeMode: "auto" as const,
    };
    const config: ParangConfig = { providers: { github: { apiUrl: "https://api.github.com" } }, repositories: [configured] };
    repositories.upsertRepository({ ...configured, reviewConfigId: "0".repeat(64), webhookUrl: "https://parang.example/hook", webhookId: 42 });

    seedRepositoryPolicies(config, repositories);

    expect(repositories.listRepositories()[0]).toMatchObject({
      reviewConfigId: policyReviewConfigId(configured, config.providers),
      webhookUrl: "https://parang.example/hook",
      webhookId: 42,
    });
  } finally {
    database.close();
  }
});

const baseSha = "b".repeat(40);
const reviewIdentity = { baseSha, reviewConfigId: repository.reviewConfigId };
test("verified pull-request webhook refreshes CI and creates one durable review job", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const refreshCalls: unknown[] = [];
    const config: ParangConfig = { providers: {}, repositories: [{ ...repository, reviewConfigId: "d".repeat(64) }] };
    const runtime = {
      refreshCi: async (...args: unknown[]) => {
        refreshCalls.push(args);
        return { repositoryId: repository.id, pullRequestNumber: 7, headSha, status: "PASSED" as const, ...reviewIdentity };
      },
      executeReview: async () => ({ verdict: "MERGE_READY" as const, detail: {} }),
    };
    const webhook = { deliveryId: "delivery-1", event: "pull_request", payload: { repository: { id: repository.externalId, full_name: repository.externalId }, pull_request: { number: 7, head: { sha: headSha } } } };

    await dispatchDaemonWebhook(repositories, config, runtime, webhook);
    await dispatchDaemonWebhook(repositories, config, runtime, webhook);

    expect(refreshCalls).toHaveLength(1);
    expect(refreshCalls[0]).toMatchObject([{ id: repository.id, reviewConfigId: repository.reviewConfigId }, 7, headSha]);
    const job = repositories.claimNextReviewJob();
    expect(job).toMatchObject({ repositoryId: repository.id, pullRequestNumber: 7, headSha, state: "RUNNING" });
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally {
    database.close();
  }
});
test("stale pull request webhooks preserve the current head's pending CI observation", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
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

    await dispatchDaemonWebhook(repositories, { providers: {}, repositories: [repository] }, {
      refreshCi: async () => undefined,
      executeReview: async () => ({ verdict: "MERGE_READY", detail: {} }),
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
test("pull-request webhook identifies a configured repository by GitHub full_name", () => {
  const config: ParangConfig = { providers: {}, repositories: [{ ...repository, externalId: "acme/widget" }] };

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
    repositories.upsertRepository(repository);
    const calls: string[] = [];
    const runtime = {
      refreshCi: async () => {
        calls.push("refresh");
        return { repositoryId: repository.id, pullRequestNumber: 7, headSha, status: "PASSED" as const, ...reviewIdentity };
      },
      executeReview: async () => ({ verdict: "MERGE_READY" as const, detail: {} }),
    };
    const webhook = (deliveryId: string) => ({ deliveryId, event: "pull_request", payload: { repository: { id: repository.externalId, full_name: repository.externalId }, pull_request: { number: 7, head: { sha: headSha } } } });
    await dispatchDaemonWebhook(repositories, { providers: {}, repositories: [repository] }, runtime, webhook("added"));
    expect(repositories.removeRepository(repository.id)).toBeTrue();
    await dispatchDaemonWebhook(repositories, { providers: {}, repositories: [repository] }, runtime, webhook("removed"));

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
    repositories.upsertRepository(repository);
    let attempts = 0;
    const config: ParangConfig = { providers: {}, repositories: [repository] };
    const runtime = {
      refreshCi: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("transient review failure");
        return { repositoryId: repository.id, pullRequestNumber: 7, headSha, status: "PENDING" as const };
      },
      executeReview: async () => ({ verdict: "MERGE_READY" as const, detail: {} }),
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
    repositories.upsertRepository(repository);
    const config: ParangConfig = { providers: {}, repositories: [repository] };
    const statuses: Array<"PENDING" | "PASSED"> = ["PENDING", "PASSED"];
    const runtime = {
      refreshCi: async () => ({ repositoryId: repository.id, pullRequestNumber: 7, headSha, status: statuses.shift() ?? "PASSED", ...reviewIdentity }),
      executeReview: async () => ({ verdict: "MERGE_READY" as const, detail: {} }),
    };
    const webhook = (deliveryId: string) => ({ deliveryId, event: "pull_request", payload: { repository: { id: repository.externalId, full_name: repository.externalId }, pull_request: { number: 7, head: { sha: headSha } } } });

    await dispatchDaemonWebhook(repositories, config, runtime, webhook("delivery-pending"));
    expect(repositories.claimNextReviewJob()).toBeNull();
    await dispatchDaemonWebhook(repositories, config, runtime, webhook("delivery-passed"));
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
        return { verdict: "MERGE_READY", detail: {} };
      },
      reconciliationIntervalMs: 5,
      reviewPollIntervalMs: 1_000,
    });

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
test("daemon startup backfills discovered open pull requests exactly once", async () => {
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
      executeReview: async () => ({ verdict: "MERGE_READY" as const, detail: {} }),
      reconciliationIntervalMs: 60_000,
      reviewPollIntervalMs: 60_000,
    };
    await startDaemonLifecycle(repositories, runtime)();
    await startDaemonLifecycle(repositories, runtime)();

    expect(discoveries).toBe(2);
    expect(refreshes).toBe(1);
    expect(repositories.listPendingCiObservations()).toEqual([{ repositoryId: repository.id, pullRequestNumber: 7, headSha }]);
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
      executeReview: async () => ({ verdict: "MERGE_READY" as const, detail: {} }),
      reconciliationIntervalMs: 5,
      reviewPollIntervalMs: 60_000,
    });
    await startupDiscovery;
    repositories.upsertRepository(addedRepository);
    repositories.upsertRepository(disabledRepository);
    await addedRefresh;
    await Bun.sleep(20);

    expect(discoveredRepositoryIds).toContain(addedRepository.id);
    expect(discoveredRepositoryIds).not.toContain(disabledRepository.id);
    expect(repositories.listPendingCiObservations()).toEqual([{ repositoryId: addedRepository.id, pullRequestNumber: 8, headSha }]);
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
    const queued = repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED");
    let refreshes = 0;
    const stop = startDaemonLifecycle(repositories, {
      refreshCi: async () => {
        refreshes += 1;
        return { repositoryId: repository.id, pullRequestNumber: 7, headSha, status: "CANCELLED" as const };
      },
      executeReview: async () => ({ verdict: "MERGE_READY" as const, detail: {} }),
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
      executeReview: async () => ({ verdict: "MERGE_READY" as const, detail: {} }),
      diagnose: (diagnostic) => diagnostics.push(diagnostic),
      reconciliationIntervalMs: 60_000,
      reviewPollIntervalMs: 60_000,
    });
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
      environment: {
        PARANG_GITHUB_USER_TOKEN: "user-token",
        PARANG_WORKSPACE_ROOT: "/tmp/parang-production-test",
        PARANG_EVIDENCE_ROOT: "/tmp/parang-production-evidence-test",
      },
      runner: async ({ args }) => {
        if (args[1] === "user") return { exitCode: 0, stdout: JSON.stringify({ login: "owner" }), stderr: "" };
        if (args[1] === "checks") {
          checkQueries += 1;
          throw new Error("closed pull request must not query checks");
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({ number: 7, headRefOid: headSha, baseRefOid: baseSha, baseRefName: "main", title: "", body: "", state: "CLOSED", isDraft: false, mergeable: "MERGEABLE" }),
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
test("production runtime requires no external executor environment and uses the internal stale-head terminal path", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const config: ParangConfig = { providers: { github: {} }, repositories: [repository] };
    const environment = {
      PARANG_GITHUB_USER_TOKEN: "user-token",
      PARANG_WORKSPACE_ROOT: "/tmp/parang-production-test",
      PARANG_EVIDENCE_ROOT: "/tmp/parang-production-evidence-test",
    };
    const runtime = await createProductionRuntime({
      config,
      repositories,
      environment,
      runner: async () => ({ exitCode: 0, stdout: JSON.stringify({ login: "owner" }), stderr: "" }),
    });

    expect(runtime.executeReview).toBeDefined();
    await expect(createProductionRuntime({
      config,
      repositories,
      environment: { ...environment, PARANG_GITHUB_USER_TOKEN: "" },
    })).rejects.toThrow("PARANG_GITHUB_USER_TOKEN must be set");
    await expect(createProductionRuntime({
      config,
      repositories,
      environment: {
        PARANG_GITHUB_USER_TOKEN: "user-token",
        PARANG_WORKSPACE_ROOT: "/tmp/parang-production-test",
        PARANG_EVIDENCE_ROOT: "/tmp/parang-production-evidence-test",
      },
      runner: async () => ({ exitCode: 0, stdout: JSON.stringify({ login: "owner" }), stderr: "" }),
    })).resolves.toMatchObject({ executeReview: expect.any(Function) });
    await expect(createProductionRuntime({
      config,
      repositories,
      environment: {
        PARANG_GITHUB_USER_TOKEN: "user-token",
        PARANG_WORKSPACE_ROOT: "/tmp/parang-production-test",
        PARANG_EVIDENCE_ROOT: "/tmp/parang-production-evidence-test",
      },
      runner: async () => ({ exitCode: 0, stdout: JSON.stringify({ login: "owner" }), stderr: "" }),
    })).resolves.toMatchObject({ executeReview: expect.any(Function) });

    const stale = await internalProductionReviewExecutor.execute(
      { id: "job", repositoryId: repository.id, pullRequestNumber: 7, headSha, baseSha, reviewConfigId: "d".repeat(64), state: "QUEUED", requestedAt: "2026-01-01T00:00:00.000Z" },
      {
        config,
        repositories,
        credential: { kind: "github_user", token: "user-token" },
        runner: async () => { throw new Error("must not auto-merge a stale head"); },
        workspaceRoot: "/tmp/parang-production-test",
        gateway: {
          verifyUser: async () => ({ login: "owner" }),
          getPullRequest: async () => ({ number: 7, headRefOid: "b".repeat(40), baseRefOid: "c".repeat(40), state: "OPEN", isDraft: false, mergeable: "MERGEABLE" }),
          getPullRequestChecks: async () => [],
          run: async () => { throw new Error("must not publish a stale head"); },
        },
      },
    );
    expect(stale).toEqual({ verdict: "OWNER_CONFIRMATION_REQUIRED", detail: { state: "STALE_HEAD", headSha } });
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
      executeReview: async () => ({ verdict: "MERGE_READY", detail: {} }),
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
    const stop = startDaemonLifecycle(repositories, {
      refreshCi: async () => undefined,
      executeReview: async () => {
        beginExecution();
        await execution;
        return { verdict: "MERGE_READY", detail: {} };
      },
      diagnose: (diagnostic) => diagnostics.push(diagnostic),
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
    releaseExecution();
    await stop();

    expect(database.sqlite.query<{ state: string; finished_at: string | null }, [string]>(
      "SELECT state, finished_at FROM review_jobs WHERE id = ?",
    ).get(queued!.id)).toMatchObject({ state: "CANCELLED" });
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
        return { verdict: "MERGE_READY", detail: {} };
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
        return { verdict: "MERGE_READY", detail: {} };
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
test("policy-relevant pull-request reviews explicitly requeue a completed exact-head review once", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const complete = (): void => {
      const job = repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED", undefined, reviewIdentity);
      const claimed = job && repositories.claimNextReviewJob();
      if (!claimed?.claimToken) throw new Error("expected claimed review");
      repositories.completeReviewJob(claimed.id, claimed.claimToken, "MERGE_READY", {});
    };
    const runtime = { refreshCi: async () => undefined, executeReview: async () => ({ verdict: "MERGE_READY" as const, detail: {} }) };
    const review = (deliveryId: string, action: string, state: string, commit = headSha) => ({
      deliveryId, event: "pull_request_review", payload: { action, repository: { full_name: repository.externalId }, pull_request: { number: 7, head: { sha: headSha } }, review: { state, commit_id: commit } },
    });
    complete();
    await dispatchDaemonWebhook(repositories, { providers: {}, repositories: [repository] }, runtime, review("approved", "submitted", "approved"));
    await dispatchDaemonWebhook(repositories, { providers: {}, repositories: [repository] }, runtime, review("approved", "submitted", "approved"));
    const approved = repositories.claimNextReviewJob();
    expect(approved).toMatchObject({ state: "RUNNING", headSha });
    if (!approved?.claimToken) throw new Error("expected approved requeue");
    repositories.completeReviewJob(approved.id, approved.claimToken, "MERGE_READY", {});
    await dispatchDaemonWebhook(repositories, { providers: {}, repositories: [repository] }, runtime, review("dismissed", "dismissed", "dismissed"));
    expect(repositories.claimNextReviewJob()).toMatchObject({ state: "RUNNING", headSha });
    for (const event of [
      review("stale", "submitted", "approved", "c".repeat(40)),
      review("irrelevant-action", "edited", "approved"),
      review("irrelevant-state", "submitted", "commented"),
      { deliveryId: "malformed", event: "pull_request_review", payload: { action: "submitted" } },
    ]) await dispatchDaemonWebhook(repositories, { providers: {}, repositories: [repository] }, runtime, event);
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally {
    database.close();
  }
});

test("webhook claims are heartbeated and stale owners cannot complete", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    let beginRefresh!: () => void;
    const refreshStarted = new Promise<void>((resolve) => { beginRefresh = resolve; });
    let releaseRefresh!: () => void;
    const refreshHeld = new Promise<void>((resolve) => { releaseRefresh = resolve; });
    let refreshes = 0;
    const runtime = {
      refreshCi: async () => { refreshes += 1; beginRefresh(); await refreshHeld; return { repositoryId: repository.id, pullRequestNumber: 7, headSha, status: "PENDING" as const }; },
      executeReview: async () => ({ verdict: "MERGE_READY" as const, detail: {} }),
      webhookClaimLeaseMs: 8,
      webhookHeartbeatIntervalMs: 1,
    };
    const webhook = { deliveryId: "heartbeated", event: "pull_request", payload: { repository: { full_name: repository.externalId }, pull_request: { number: 7, head: { sha: headSha } } } };
    const dispatch = dispatchDaemonWebhook(repositories, { providers: {}, repositories: [repository] }, runtime, webhook);
    await refreshStarted;
    await Bun.sleep(20);
    await dispatchDaemonWebhook(repositories, { providers: {}, repositories: [repository] }, runtime, webhook);
    expect(refreshes).toBe(1);
    releaseRefresh();
    await dispatch;
    await dispatchDaemonWebhook(repositories, { providers: {}, repositories: [repository] }, runtime, webhook);
    expect(refreshes).toBe(1);

    const heartbeat = repositories.heartbeatWebhookDeliveryClaim.bind(repositories);
    repositories.heartbeatWebhookDeliveryClaim = (deliveryId, claimToken, leaseMs) => {
      repositories.releaseWebhookDeliveryClaim(deliveryId, claimToken);
      heartbeat(deliveryId, claimToken, leaseMs);
    };
    const lost = { ...webhook, deliveryId: "lost-heartbeat" };
    await expect(dispatchDaemonWebhook(repositories, { providers: {}, repositories: [repository] }, { ...runtime, refreshCi: async () => { await Bun.sleep(10); return undefined; } }, lost)).rejects.toThrow("claim is no longer current");
    repositories.heartbeatWebhookDeliveryClaim = heartbeat;
    await dispatchDaemonWebhook(repositories, { providers: {}, repositories: [repository] }, runtime, lost);
    expect(refreshes).toBe(2);
  } finally {
    database.close();
  }
});
