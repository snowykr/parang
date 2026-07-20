import { expect, test } from "bun:test";
import { DEFAULT_PROVIDER_ROUTES_V1 } from "../contracts/review-policy-v1/policy.js";
import { dispatchDaemonWebhook, interpretGitHubPullRequestEvent, startDaemonLifecycle } from "../src/cli/main.js";
import { configuredProviderCredentials, createProductionRuntime, internalProductionReviewExecutor } from "../src/runtime/production.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import type { ParangConfig } from "../src/config/types.js";

const repository = { id: "repo-1", provider: "github" as const, externalId: "123", owner: "acme", name: "widget", defaultBranch: "main", enabled: true, mergeMode: "auto" as const, reviewConfigId: "c".repeat(64) };
const headSha = "a".repeat(40);
const baseSha = "b".repeat(40);
test("production provider credentials attach a trimmed Codex account ID only to configured Codex OAuth", () => {
  expect(configuredProviderCredentials({
    PARANG_CODEX_OAUTH_TOKEN: " codex-token ",
    PARANG_CODEX_ACCOUNT_ID: " account-id ",
    PARANG_KIMI_CODE_OAUTH_TOKEN: "kimi-token",
  })).toEqual({
    codex_oauth: { value: "codex-token", accountId: "account-id" },
    kimi_code_oauth: { value: "kimi-token" },
  });
  expect(configuredProviderCredentials({
    PARANG_CODEX_OAUTH_TOKEN: "codex-token",
    PARANG_CODEX_ACCOUNT_ID: " \t\n",
  })).toEqual({ codex_oauth: { value: "codex-token" } });
  expect(configuredProviderCredentials({
    PARANG_KIMI_CODE_OAUTH_TOKEN: "kimi-token",
    PARANG_CODEX_ACCOUNT_ID: "account-id",
  })).toEqual({ kimi_code_oauth: { value: "kimi-token" } });
});
test("Codex policy assigns the 5.6 model family by review role", () => {
  expect(Object.fromEntries(Object.entries(DEFAULT_PROVIDER_ROUTES_V1).map(([route, config]) => [
    route,
    { model: config.primary.model, reasoning: config.primary.reasoning },
  ]))).toEqual({
    P1: { model: "gpt-5.6-luna", reasoning: "high" },
    P2: { model: "gpt-5.6-terra", reasoning: "high" },
    P3: { model: "gpt-5.6-terra", reasoning: "xhigh" },
    P4: { model: "gpt-5.6-luna", reasoning: "low" },
    P5: { model: "gpt-5.6-terra", reasoning: "low" },
    Challenger1: { model: "gpt-5.6-terra", reasoning: "xhigh" },
    Challenger2: { model: "gpt-5.6-terra", reasoning: "xhigh" },
    Synthesizer: { model: "gpt-5.6-sol", reasoning: "low" },
  });
});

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
        return { repositoryId: repository.id, pullRequestNumber: 7, headSha, status: "PASSED" as const };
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
        return { repositoryId: repository.id, pullRequestNumber: 7, headSha, status: "PASSED" as const };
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
        if (attempts === 1) throw new Error("transient provider failure");
        return { repositoryId: repository.id, pullRequestNumber: 7, headSha, status: "PENDING" as const };
      },
      executeReview: async () => ({ verdict: "MERGE_READY" as const, detail: {} }),
      diagnose: () => {},
    };
    const webhook = { deliveryId: "delivery-retry", event: "pull_request", payload: { repository: { id: repository.externalId, full_name: repository.externalId }, pull_request: { number: 7, head: { sha: headSha } } } };

    await expect(dispatchDaemonWebhook(repositories, config, runtime, webhook)).rejects.toThrow("transient provider failure");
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
      refreshCi: async () => ({ repositoryId: repository.id, pullRequestNumber: 7, headSha, status: statuses.shift() ?? "PASSED" }),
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
    repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED");
    let refreshes = 0;
    let executions = 0;
    let releaseExecution!: () => void;
    const executionHeld = new Promise<void>((resolve) => { releaseExecution = resolve; });
    const stop = startDaemonLifecycle(repositories, {
      refreshCi: async () => {
        refreshes += 1;
        return { repositoryId: repository.id, pullRequestNumber: 7, headSha, status: "PASSED" };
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
test("production runtime requires no external executor environment and uses the internal stale-head terminal path", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const config: ParangConfig = { providers: { github: {} }, repositories: [repository] };
    const environment = {
      PARANG_GITHUB_USER_TOKEN: "user-token",
      PARANG_CODEX_OAUTH_TOKEN: "codex",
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
        PARANG_CODEX_OAUTH_TOKEN: " \t",
        PARANG_KIMI_CODE_OAUTH_TOKEN: "\n",
        PARANG_OPENCODE_GO_API_TOKEN: "  ",
        PARANG_OPENROUTER_API_TOKEN: "\r\n",
        PARANG_WORKSPACE_ROOT: "/tmp/parang-production-test",
        PARANG_EVIDENCE_ROOT: "/tmp/parang-production-evidence-test",
      },
      runner: async () => ({ exitCode: 0, stdout: JSON.stringify({ login: "owner" }), stderr: "" }),
    })).rejects.toThrow("At least one provider credential must be set");
    await expect(createProductionRuntime({
      config,
      repositories,
      environment: {
        PARANG_GITHUB_USER_TOKEN: "user-token",
        PARANG_CODEX_OAUTH_TOKEN: " \t",
        PARANG_KIMI_CODE_OAUTH_TOKEN: "\n",
        PARANG_OPENCODE_GO_API_TOKEN: "opencode",
        PARANG_OPENROUTER_API_TOKEN: "\r\n",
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
        credentials: {},
        adapters: {
          codex_oauth: { providerId: "codex_oauth", invoke: async () => { throw new Error("must not invoke providers for a stale head"); } },
          kimi_code_oauth: { providerId: "kimi_code_oauth", invoke: async () => { throw new Error("must not invoke providers for a stale head"); } },
          opencode_go_api: { providerId: "opencode_go_api", invoke: async () => { throw new Error("must not invoke providers for a stale head"); } },
          openrouter_api: { providerId: "openrouter_api", invoke: async () => { throw new Error("must not invoke providers for a stale head"); } },
        },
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
    const queued = repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED");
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
    const queued = repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED");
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
    repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED");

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
