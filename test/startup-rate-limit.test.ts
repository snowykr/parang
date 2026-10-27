import { expect, test } from "bun:test";
import { startDaemonLifecycle } from "../src/cli/main.js";
import type { GhGateway } from "../src/github-user/gh-gateway.js";
import { GhRateLimitedError, RateLimitGate } from "../src/github-user/rate-limit.js";
import type { CommandResult } from "../src/github-user/types.js";
import { createProductionControlRuntime } from "../src/runtime/production.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";

const repository = {
  id: "startup-repo",
  provider: "github" as const,
  externalId: "acme/widget",
  owner: "acme",
  name: "widget",
  defaultBranch: "main",
  enabled: true,
  requirePassedCi: false,
  reviewConfigId: "a".repeat(64),
};
const config = { providers: { github: {} }, repositories: [repository] };

function gatewayThatRateLimits(gate: RateLimitGate): GhGateway {
  return {
    rateLimitGate: gate,
    verifyUser: async () => {
      throw new GhRateLimitedError("rest_primary", Date.now() + 60_000);
    },
    getPullRequest: async () => {
      throw new Error("GitHub reconciliation must be gated before PR lookup");
    },
    getPullRequestChecks: async () => [],
    run: async (): Promise<CommandResult> => ({ exitCode: 0, stdout: "", stderr: "" }),
  };
}

const runtimeOptions = (repositories: Repositories, gateway: GhGateway) => ({
  config,
  repositories,
  environment: { PARANG_GITHUB_USER_TOKEN: "token" },
  seams: {
    gateway,
    runReviewSession: async () => {
      throw new Error("review execution is not part of startup identity verification");
    },
  },
});

test("rate-limited startup uses a durable GitHub identity cache and gates reconciliation", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    repositories.recordGitHubIdentity("github.com", "reviewer");
    const gate = new RateLimitGate();
    const runtime = await createProductionControlRuntime(runtimeOptions(repositories, gatewayThatRateLimits(gate)));
    expect(runtime.githubLogin).toBe("reviewer");
    expect(runtime.rateLimitGate?.isBlocked()).toBeTrue();
    expect(runtime.rateLimitGate?.blockedUntil()).toBeGreaterThan(Date.now());
  } finally {
    database.close();
  }
});

test("rate-limited startup fails closed when no durable GitHub identity exists", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    await expect(
      createProductionControlRuntime(runtimeOptions(repositories, gatewayThatRateLimits(new RateLimitGate()))),
    ).rejects.toThrow("no matching durable identity cache exists");
  } finally {
    database.close();
  }
});

test("successful startup persists the non-secret GitHub login for a future rate-limited restart", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const gateway: GhGateway = {
      verifyUser: async () => ({ id: "123", login: "reviewer" }),
      getPullRequest: async () => {
        throw new Error("not called");
      },
      getPullRequestChecks: async () => [],
      run: async (): Promise<CommandResult> => ({ exitCode: 0, stdout: "", stderr: "" }),
    };
    const runtime = await createProductionControlRuntime({
      ...runtimeOptions(repositories, gateway),
      runner: async () => {
        throw new Error("control startup must not launch an executable");
      },
    });
    expect("executeReview" in runtime).toBeFalse();
    expect("stopReviewRuntime" in runtime).toBeFalse();
    expect("abortReviewJob" in runtime).toBeFalse();
    expect("isWorktreeReclaimable" in runtime).toBeFalse();
    expect(repositories.getGitHubIdentity("github.com")).toBe("reviewer");
  } finally {
    database.close();
  }
});

test("control closure durably revokes manual claims without operator-stop authority", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const gateway = {
      verifyUser: async () => ({ id: "123", login: "reviewer" }),
    } as unknown as GhGateway;
    const runtime = await createProductionControlRuntime(runtimeOptions(repositories, gateway));
    const ci = repositories.recordCiSnapshot(repository.id, 7, "b".repeat(40), "PASSED");
    repositories.enqueueReviewForPassedHead(
      repository.id,
      7,
      "b".repeat(40),
      {
        baseSha: "c".repeat(40),
        reviewConfigId: repository.reviewConfigId,
        observedDescriptionDigest: "d".repeat(64),
        projectionDigest: "e".repeat(64),
      },
      ci,
      true,
      0,
      "manual",
    );
    const claimed = repositories.claimNextReviewJob()!;
    expect(claimed.state).toBe("RUNNING");
    await runtime.reconcileClosedPullRequest!(repository, 7, "STALE", "b".repeat(40));
    expect(repositories.heartbeatReviewJob(claimed.id, claimed.claimToken!)).not.toBe("renewed");
    expect(repositories.getOperatorStoppedReview(claimed.id)).toBeUndefined();
    expect(repositories.reviewJobIdsForPullRequest(repository.id, 7)).toEqual([]);
  } finally {
    database.close();
  }
});

test("a rate-limited startup leaves durable queued reviews untouched", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    repositories.recordGitHubIdentity("github.com", "reviewer");
    const runtime = await createProductionControlRuntime(
      runtimeOptions(repositories, gatewayThatRateLimits(new RateLimitGate())),
    );
    repositories.recordCiAndEnqueue(repository.id, 7, "b".repeat(40), "PASSED", undefined, {
      baseSha: "c".repeat(40),
      reviewConfigId: repository.reviewConfigId,
    });
    const stop = startDaemonLifecycle(repositories, runtime);
    await stop.startupReady;
    expect(repositories.dashboardStatus().jobs).toMatchObject([{ pullRequestNumber: 7, state: "QUEUED" }]);
    await stop();
  } finally {
    database.close();
  }
});
