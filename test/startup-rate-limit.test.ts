import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startReviewWorkerLifecycle } from "../src/cli/daemon/review-worker.js";
import { startDaemonLifecycle } from "../src/cli/main.js";
import { createGhGateway, type GhGateway } from "../src/github-user/gh-gateway.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { GhRateLimitedError, RateLimitGate } from "../src/github-user/rate-limit.js";
import type { CommandResult } from "../src/github-user/types.js";
import { gjcReviewPolicyDigest } from "../src/runtime/gjc-review-session.js";
import { createProductionControlRuntime, createProductionReviewWorkerRuntime } from "../src/runtime/production.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import { markLocalReady } from "./fixtures/compute-environment.js";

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
const config = { providers: { github: {} } };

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

test("cached startup identity re-verifies its stable user ID after the rate gate opens for auto-self", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({ ...repository, githubHost: "github.com" });
    repositories.recordGitHubIdentity("github.com", "reviewer");
    const gate = new RateLimitGate();
    let blocked = true;
    let verifications = 0;
    let historyReads = 0;
    const sha = "d".repeat(40);
    const pr = {
      number: 7,
      authorLogin: "REVIEWER",
      requestedReviewers: [],
      headRefOid: sha,
      baseRefOid: "b".repeat(40),
      baseRefName: "main",
      title: "Self",
      body: "",
      state: "OPEN",
      isDraft: false,
      mergeable: "MERGEABLE",
    };
    const gateway: GhGateway = {
      rateLimitGate: gate,
      verifyUser: async () => {
        verifications += 1;
        if (blocked) throw new GhRateLimitedError("rest_primary", Date.now() + 60_000);
        return { id: "123", login: "reviewer" };
      },
      listOpenPullRequests: async () => [
        { number: 7, headSha: sha, baseSha: pr.baseRefOid, authorLogin: pr.authorLogin, requestedReviewers: [] },
      ],
      getPullRequest: async () => pr,
      getPullRequestChecks: async () => [],
      getPullRequestReviews: async () => {
        expect(blocked).toBeFalse();
        expect(verifications).toBe(2);
        historyReads += 1;
        return [];
      },
      run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    };
    const runtime = await createProductionControlRuntime(runtimeOptions(repositories, gateway));
    expect(await runtime.discoverOpenPullRequests!(repository)).toEqual([]);
    expect(historyReads).toBe(0);
    expect(verifications).toBe(1);
    blocked = false;
    gate.recordSuccess(gate.generation());
    expect(await runtime.discoverOpenPullRequests!(repository)).toMatchObject([
      {
        requestAuthority: "auto_self",
        autoSelfReviewUserId: "123",
        autoSelfReviewHost: "github.com",
      },
    ]);
    expect(verifications).toBe(2);
    expect(historyReads).toBe(1);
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

test("managed identity startup feeds exact assignment discovery and dashboard author metadata", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const managedRepository = {
      ...repository,
      externalId: "octo_admin/widget_core",
      owner: "octo_admin",
      name: "widget_core",
      githubHost: "github.com",
    };
    repositories.upsertRepository(managedRepository);
    const sha = "a".repeat(40);
    const base = "b".repeat(40);
    const requestedAt = "2026-10-01T12:00:00Z";
    let assigned = true;
    let requestTime = requestedAt;
    let listedHead = sha;
    const calls: string[][] = [];
    const actualGateway = createGhGateway(
      { kind: "github_user", token: "token" },
      async ({ command, args }) => {
        expect(command).toBe("gh");
        calls.push([...args]);
        if (args.join(" ") === "api user --method GET")
          return { exitCode: 0, stdout: JSON.stringify({ id: 123, login: "mona-cat_octo" }), stderr: "" };
        expect(args).toEqual([
          "pr",
          "view",
          "7",
          "--repo",
          "octo_admin/widget_core",
          "--json",
          "number,author,reviewRequests,headRefOid,baseRefOid,baseRefName,title,body,state,isDraft,mergeable",
        ]);
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            number: 7,
            author: { login: "octo_admin" },
            reviewRequests: [{ __typename: "User", login: "mona-cat_octo" }],
            headRefOid: sha,
            baseRefOid: base,
            baseRefName: "main",
            title: "Managed PR",
            body: "body",
            state: "OPEN",
            isDraft: false,
            mergeable: "MERGEABLE",
          }),
          stderr: "",
        };
      },
      {},
    );
    const gateway: GhGateway = {
      ...actualGateway,
      listOpenPullRequests: async (ref) => {
        expect(ref).toEqual({ owner: "octo_admin", repo: "widget_core" });
        return [
          { number: 7, headSha: listedHead, baseSha: base, requestedReviewers: assigned ? ["MONA-CAT_OCTO"] : [] },
        ];
      },
      getPullRequestReviewRequests: async () => [{ login: "mona-cat_octo", requestedAt: requestTime }],
      getPullRequestReviews: async () => [],
    };
    const runtime = await createProductionControlRuntime({
      ...runtimeOptions(repositories, gateway),
      config: { ...config },
    });
    expect(runtime.githubLogin).toBe("mona-cat_octo");
    expect(repositories.getGitHubIdentity("github.com")).toBe("mona-cat_octo");
    const observations = await runtime.discoverOpenPullRequests!(managedRepository);
    expect(observations).toHaveLength(1);
    expect(observations[0]).toMatchObject({
      pullRequestNumber: 7,
      headSha: sha,
      baseSha: base,
      reviewRequestAt: requestedAt,
    });
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: managedRepository.id,
      pullRequestNumber: 7,
      headSha: sha,
      source: "poll",
    });
    expect(repositories.dashboardStatus().cards).toContainEqual(
      expect.objectContaining({
        repositoryLabel: "octo_admin/widget_core",
        pullRequestUrl: "https://github.com/octo_admin/widget_core/pull/7",
        authorLogin: "octo_admin",
      }),
    );
    assigned = false;
    expect(await runtime.discoverOpenPullRequests!(managedRepository)).toEqual([]);
    assigned = true;
    requestTime = "invalid-timestamp";
    expect(await runtime.discoverOpenPullRequests!(managedRepository)).toEqual([]);
    requestTime = requestedAt;
    listedHead = "c".repeat(40);
    expect(await runtime.discoverOpenPullRequests!(managedRepository)).toEqual([]);
    expect(calls.filter((args) => args[0] === "pr")).toHaveLength(3);
    const restarted = await createProductionControlRuntime({
      ...runtimeOptions(repositories, gatewayThatRateLimits(new RateLimitGate())),
      config: { ...config },
    });
    expect(restarted.githubLogin).toBe("mona-cat_octo");
    expect(restarted.rateLimitGate?.isBlocked()).toBeTrue();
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
    markLocalReady(repositories);
    const claimed = repositories.claimNextReviewJob()!;
    expect(claimed.state).toBe("RUNNING");
    await runtime.reconcileClosedPullRequest!(repository, 7, "STALE", "b".repeat(40));
    expect(repositories.heartbeatReviewJob(claimed.id, claimed.claimToken!)).not.toBe("renewed");
    expect(repositories.operatorRetryDisposition(claimed.id)).not.toHaveProperty("stopToken");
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

const workerHeadSha = "d".repeat(40);
const workerBaseSha = "e".repeat(40);
const workerDescription = createDescriptionObservationV1({ title: "Gate probe", body: "Real gateway path" });
const workerPullRequestView = JSON.stringify({
  number: 7,
  author: { login: "contributor" },
  reviewRequests: [{ __typename: "User", login: "reviewer" }],
  headRefOid: workerHeadSha,
  baseRefOid: workerBaseSha,
  baseRefName: "main",
  title: "Gate probe",
  body: "Real gateway path",
  state: "OPEN",
  isDraft: false,
  mergeable: "MERGEABLE",
});

/**
 * Every test here builds a real `createGhGateway` over a stub command runner:
 * a seam-aliased `gateway` bypasses the gate wiring this file exists to pin, so
 * no test may inject one.
 */
function enqueueWorkerJob(repositories: Repositories, pullRequestNumber: number) {
  const job = repositories.recordCiAndEnqueue(repository.id, pullRequestNumber, workerHeadSha, "PASSED", undefined, {
    baseSha: workerBaseSha,
    reviewConfigId: repository.reviewConfigId,
    observedDescriptionDigest: workerDescription.observedDescriptionDigest,
    projectionDigest: workerDescription.projection.projectionDigest,
    policyDigest: gjcReviewPolicyDigest(),
  });
  if (job === null) throw new Error("expected a queued review job");
  return job;
}

function rateLimitedResponse(): CommandResult {
  return { exitCode: 1, stdout: "", stderr: "gh: API rate limit exceeded (HTTP 403)\nretry-after: 60" };
}

test("a 403 at the startup identity probe blocks the gate through the real gateway path", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({ ...repository, githubHost: "github.com" });
    repositories.recordGitHubIdentity("github.com", "reviewer");
    const calls: string[] = [];
    const runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} } },
      repositories,
      runner: async (request) => {
        calls.push(request.args.join(" "));
        if (request.command === "gh" && request.args[0] === "api" && request.args[1] === "user")
          return rateLimitedResponse();
        throw new Error(`unexpected invocation: ${request.command} ${request.args.join(" ")}`);
      },
      environment: {
        PARANG_GITHUB_USER_TOKEN: "token",
        PARANG_WORKSPACE_ROOT: join(tmpdir(), "parang-startup-gate-workspace"),
        PARANG_GJC_AGENT_DIR: join(tmpdir(), "parang-startup-gate-agent"),
      },
    });
    expect({ blocked: runtime.rateLimitGate?.isBlocked(), calls }).toEqual({
      blocked: true,
      calls: ["api user --method GET"],
    });
  } finally {
    database.close();
  }
});

test("a 403 on a review-path read blocks the gate and pauses the worker pump", async () => {
  const database = new ParangDatabase(":memory:");
  const root = await mkdtemp(join(tmpdir(), "parang-worker-gate-pump-"));
  // Distinctive so the surfaced failure can prove the credential never travels
  // with the provider's diagnosis.
  const workerToken = "ghp_gateReviewPathSecret123456";
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({ ...repository, githubHost: "github.com" });
    let sessionStarted = false;
    const runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} } },
      repositories,
      runner: async (request) => {
        if (request.command !== "gh") throw new Error(`unexpected command ${request.command}`);
        const args = request.args.join(" ");
        if (request.args[0] === "api" && request.args[1] === "user")
          return { exitCode: 0, stdout: JSON.stringify({ login: "reviewer", id: 101 }), stderr: "" };
        if (request.args[0] === "pr" && request.args[1] === "view")
          return sessionStarted ? rateLimitedResponse() : { exitCode: 0, stdout: workerPullRequestView, stderr: "" };
        if (request.args[0] === "api" && request.args[1] === "graphql")
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              data: {
                repository: {
                  pullRequest: {
                    headRefOid: workerHeadSha,
                    baseRefOid: workerBaseSha,
                    commits: {
                      nodes: [{ commit: { id: "head-commit", oid: workerHeadSha, statusCheckRollup: null } }],
                    },
                  },
                },
              },
            }),
            stderr: "",
          };
        // No other read or publication may happen: a POST here would be the very
        // follow-on the gate exists to prevent, and it must fail loudly.
        throw new Error(`unexpected gh invocation: ${args}`);
      },
      environment: {
        PARANG_GITHUB_USER_TOKEN: workerToken,
        PARANG_WORKSPACE_ROOT: join(root, "workspaces"),
        PARANG_GJC_AGENT_DIR: join(root, "agent"),
      },
      seams: {
        reviewSessionTimeoutMs: 5_000,
        remoteObservationIntervalMs: 1,
        createWorktree: async () => ({
          path: "/reviews/pr7",
          mergeBaseSha: workerBaseSha,
          cleanup: async () => {},
        }),
        runReviewSession: async (input) => {
          expect(input.repositoryId).toBe(repository.id);
          expect(input.mergeBaseSha).toBe(workerBaseSha);
          const signal = input.signal;
          sessionStarted = true;
          return await new Promise((_resolve, reject) => {
            const abort = (): void => reject(signal?.reason);
            if (signal?.aborted) abort();
            else signal?.addEventListener("abort", abort, { once: true });
          });
        },
      },
    });
    const firstJob = enqueueWorkerJob(repositories, 7);
    database.sqlite
      .query("UPDATE review_jobs SET request_authority = 'manual', request_epoch = ? WHERE id = ?")
      .run("2026-09-03T00:00:00.000Z", firstJob.id);
    markLocalReady(repositories);
    const claimed = repositories.claimNextReviewJob();
    if (claimed === null) throw new Error("expected a claimed review job");
    const settlement = runtime.executeReview(claimed).then(
      () => undefined,
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );
    const gateDeadline = Date.now() + 1_000;
    while (runtime.rateLimitGate?.isBlocked() !== true && Date.now() < gateDeadline) await Bun.sleep(10);
    const startupGateBlocked = runtime.rateLimitGate?.isBlocked() === true;
    await runtime.stopReviewRuntime?.();
    // The surfaced failure is the gated review's only output: the shutdown that
    // ended it, which must never carry the credential that produced the 403.
    const surfaced = await settlement;
    // A second claimable job proves the pump itself is gated, not just this review.
    enqueueWorkerJob(repositories, 8);
    const started: string[] = [];
    const stop = startReviewWorkerLifecycle(repositories, {
      ...runtime,
      reviewPollIntervalMs: 5,
      executeReview: async (job) => {
        started.push(job.id);
        return await runtime.executeReview(job);
      },
    });
    await stop.startupReady;
    await Bun.sleep(200);
    const pumpedJobState = database.sqlite
      .query<{ state: string }, []>("SELECT state FROM review_jobs WHERE pull_request_number = 8")
      .get();
    await stop();
    // The 403 is the gate's input, not the review's report: the remote-observation
    // monitor drains a failed read by design, so the gated run can only end on the
    // shutdown that follows, and the pump must stay idle while the gate is closed.
    expect({
      startupGateBlocked,
      pumped: started,
      secondJob: pumpedJobState,
      surfaced,
      leakedToken: surfaced?.includes(workerToken) === true,
    }).toEqual({
      startupGateBlocked: true,
      pumped: [],
      secondJob: { state: "QUEUED" },
      surfaced: "review worker shutdown",
      leakedToken: false,
    });
  } finally {
    database.close();
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);
