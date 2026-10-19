import { expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { readFileSync } from "node:fs";
import { access, lstat, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { GhGateway, PullRequestReview } from "../src/github-user/gh-gateway.js";
import { CoherentPullRequestObservationError, createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import type { CommandRunner } from "../src/github-user/types.js";
import { ControlPlaneMetrics, PrometheusMetrics } from "../src/observability/metrics.js";
import {
  controllerWorktreeMarker,
  controllerWorktreeMarkerName,
  controllerWorktreeName,
  readControllerWorktreeMarker,
} from "../src/runtime/gjc-controller-worktree.js";
import { commentReviewMarker, gjcReviewPolicyDigest } from "../src/runtime/gjc-review-session.js";
import { acquireNativeFileLock } from "../src/runtime/native-child-process.js";
import { createProductionControlRuntime, createProductionReviewWorkerRuntime } from "../src/runtime/production.js";
import { createSupervisedCommandRunner } from "../src/runtime/production-command.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories, type ReviewJob } from "../src/storage/repositories.js";
import { processCiObservation } from "../src/workers/ci-gate.js";
import { runOneReview } from "../src/workers/scheduler.js";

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
  requirePassedCi: false,
};

const pullRequest = {
  number: 7,
  headRefOid: headSha,
  baseRefOid: baseSha,
  baseRefName: "main",
  title: "Review fixture",
  body: "Review body",
  authorLogin: "contributor",
  requestedReviewers: ["reviewer"],
  state: "OPEN" as const,
  isDraft: false,
  mergeable: "MERGEABLE" as const,
};

function reviewJob(description: ReturnType<typeof createDescriptionObservationV1>): ReviewJob {
  return {
    id: "job-1",
    repositoryId: repository.id,
    pullRequestNumber: 7,
    headSha,
    baseSha,
    reviewConfigId,
    state: "RUNNING",
    priority: 0,
    requestedAt: "2026-09-03T00:00:00.000Z",
    evidenceEpoch: "evidence-1",
    policyDigest: gjcReviewPolicyDigest(),
    observedDescriptionDigest: description.observedDescriptionDigest,
    projectionDigest: description.projection.projectionDigest,
    requestAuthority: "manual",
    claimToken: "claim-1",
  };
}

function executionConfigText(preset: string): string {
  const { reviewConfigId: _reviewConfigId, ...savedRepository } = repository;
  return JSON.stringify({ providers: { github: {} }, repositories: [savedRepository], gjc: { preset } });
}

function submittedReview(id: number): PullRequestReview {
  return {
    id,
    state: "APPROVED",
    commitId: headSha,
    login: "reviewer",
    submittedAt: "2026-09-05T09:00:00.000Z",
  };
}

async function runLocalCommand(
  executable: string,
  args: readonly string[],
  cwd?: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  const child = Bun.spawn([executable, ...args], {
    ...(cwd === undefined ? {} : { cwd }),
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { exitCode, stdout, stderr };
}

async function runGit(args: readonly string[], cwd: string): Promise<string> {
  const result = await runLocalCommand("git", args, cwd);
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout.trim();
}

for (const scenario of ["self", "not_requested", "unmarked", "other_author", "wrong_head", "disabled"] as const) {
  test(`self-review COMMENT completion qualification: ${scenario}`, async () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      const configured = { ...repository, commentOnSelfReview: scenario !== "disabled" };
      repositories.upsertRepository(configured);
      const current = {
        ...pullRequest,
        authorLogin: scenario === "other_author" || scenario === "not_requested" ? "contributor" : "reviewer",
        requestedReviewers: scenario === "not_requested" ? ["someone-else"] : ["reviewer"],
      };
      const description = createDescriptionObservationV1({ title: current.title, body: current.body });
      let launches = 0;
      const published = {
        ...submittedReview(92),
        state: "COMMENTED",
        commitId: scenario === "wrong_head" ? "d".repeat(40) : headSha,
        body: scenario === "unmarked" ? "Ordinary discussion" : `Review result\n${commentReviewMarker(headSha)}`,
      };
      const runtime = await createProductionReviewWorkerRuntime({
        config: { providers: { github: {} }, repositories: [configured] },
        repositories,
        environment: {
          PARANG_GITHUB_USER_TOKEN: "token",
          PARANG_WORKSPACE_ROOT: "/reviews",
          PARANG_GJC_AGENT_DIR: "/gjc-agent",
        },
        seams: {
          gateway: {
            verifyUser: async () => ({ login: "reviewer" }),
            getPullRequest: async () => current,
            getCoherentPullRequestObservation: async () => ({ pullRequest: current, checks: [], description }),
            getPullRequestReviews: async () => (launches === 0 ? [] : [published]),
            run: async () => {
              throw new Error("Parang must not publish");
            },
          } as unknown as GhGateway,
          createWorktree: async () => ({ path: "/reviews/pr7", cleanup: async () => {} }),
          runReviewSession: async (input) => {
            launches += 1;
            published.submittedAt = new Date().toISOString();
            expect(input.commentReview).toEqual(
              scenario === "other_author"
                ? undefined
                : {
                    headSha,
                    reason: scenario === "not_requested" ? "not_requested" : "self_authored",
                  },
            );
            return { stdout: "Review submitted", stderr: "" };
          },
        },
      });
      if (scenario === "self" || scenario === "not_requested") {
        repositories.recordCiSnapshot(repository.id, 7, headSha, "PASSED");
        const requestEpoch = new Date().toISOString();
        const queued = repositories.enqueueReviewForPassedHead(
          repository.id,
          7,
          headSha,
          { ...reviewJob(description), requestEpoch },
          undefined,
          true,
          0,
          "manual",
        );
        expect(queued).not.toBeNull();
        let result: Awaited<ReturnType<typeof runtime.executeReview>> | undefined;
        expect(
          await runOneReview(repositories, async (job) => {
            result = await runtime.executeReview(job);
            return result;
          }),
        ).toBeTrue();
        expect(result).toMatchObject({
          completion: {
            kind: "review_submitted",
            retry: "none",
            detail: {
              reviewState: "COMMENTED",
              reviewId: 92,
              publicationMode: "comment_review",
              commentReason: scenario === "self" ? "self_authored" : "not_requested",
            },
          },
        });
        expect(repositories.listOpenCompletedReviewSnapshots()).toMatchObject([
          { status: "RESOLVED", reviewState: "COMMENTED", headSha },
        ]);
        expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id = ?").get(queued!.id)).toEqual({
          state: "COMPLETED",
        });
        expect(repositories.hasEffectiveFormalReview(repository.id, 7, headSha, requestEpoch)).toBeTrue();
        expect(await runOneReview(repositories, runtime.executeReview)).toBeFalse();
        expect(launches).toBe(1);
      } else if (scenario === "disabled") {
        expect(await runtime.executeReview(reviewJob(description))).toMatchObject({
          completion: { code: "self_review_unpublishable", retry: "none" },
        });
        expect(launches).toBe(0);
      } else {
        await expect(runtime.executeReview(reviewJob(description))).rejects.toThrow(
          "before submitting a formal review",
        );
        expect(repositories.listOpenCompletedReviewSnapshots()).toEqual([]);
      }
    } finally {
      database.close();
    }
  });
}

test("production detects the submitted formal review and terminates the GJC session", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
    const job = reviewJob(description);
    let reviewReads = 0;
    const gateway = {
      verifyUser: async () => ({ login: "reviewer" }),
      getPullRequest: async () => pullRequest,
      getPullRequestChecks: async () => [],
      getCoherentPullRequestObservation: async () => ({
        pullRequest,
        checks: [],
        description,
      }),
      getPullRequestReviews: async () => {
        reviewReads += 1;
        return reviewReads === 1
          ? []
          : [
              {
                id: 91,
                state: "CHANGES_REQUESTED",
                commitId: headSha,
                login: "reviewer",
                submittedAt: "2026-09-03T00:01:00.000Z",
              },
            ];
      },
      run: async () => {
        throw new Error("Parang must not publish the GJC-owned review");
      },
    } as unknown as GhGateway;
    let sessionInput:
      | Parameters<
          NonNullable<
            NonNullable<Parameters<typeof createProductionReviewWorkerRuntime>[0]["seams"]>["runReviewSession"]
          >
        >[0]
      | undefined;
    let cleaned = false;
    let sessionAborted = false;
    const runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} }, repositories: [repository], gjc: { preset: "review-luna" } },
      repositories,
      environment: {
        PARANG_GITHUB_USER_TOKEN: "github-token",
        PARANG_WORKSPACE_ROOT: "/reviews",
        PARANG_GJC_AGENT_DIR: "/gjc-agent",
      },
      seams: {
        gateway,
        createWorktree: async () => ({
          path: `/reviews/acme-widget-pr7-a${job.claimToken}`,
          cleanup: async () => {
            cleaned = true;
            throw new Error("simulated cleanup failure");
          },
        }),
        runReviewSession: async (input) => {
          sessionInput = input;
          if (input.signal === undefined) throw new Error("review session signal is missing");
          await new Promise<void>((_resolve, reject) => {
            input.signal!.addEventListener(
              "abort",
              () => {
                sessionAborted = true;
                reject(input.signal!.reason);
              },
              { once: true },
            );
          });
          return { stdout: "", stderr: "" };
        },
      },
    });
    expect("refreshCi" in runtime).toBeFalse();
    expect("refreshCiBatch" in runtime).toBeFalse();
    expect("discoverOpenPullRequests" in runtime).toBeFalse();
    expect("discoverCompletedReviews" in runtime).toBeFalse();
    expect(reviewReads).toBe(0);
    const execution = runtime.executeReview(job);
    expect(await execution).toMatchObject({
      completion: {
        kind: "review_submitted",
        code: "gjc_formal_review_submitted",
        retry: "none",
        phase: "agent",
        detail: { reviewId: 91, preset: "review-luna" },
      },
    });
    expect(sessionInput).toMatchObject({
      cwd: `/reviews/acme-widget-pr7-a${job.claimToken}`,
      agentDir: "/gjc-agent",
      preset: "review-luna",
      pullRequestUrl: "https://github.com/acme/widget/pull/7",
      githubToken: "github-token",
      githubHost: "github.com",
    });
    expect(sessionAborted).toBeTrue();
    expect(cleaned).toBeTrue();
  } finally {
    database.close();
  }
});

test.each([
  undefined,
  "../unsafe-claim",
] as const)("production rejects a missing or unsafe worktree claim before custody/filesystem mutation: %s", async (claimToken) => {
  const root = await mkdtemp(join(tmpdir(), "parang-invalid-worktree-claim-"));
  const workspaceRoot = join(root, "workspaces");
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
    const gateway = {
      verifyUser: async () => ({ login: "reviewer" }),
      getPullRequest: async () => pullRequest,
      getCoherentPullRequestObservation: async () => ({ pullRequest, checks: [], description }),
      getPullRequestReviews: async () => [],
    } as unknown as GhGateway;
    const runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} }, repositories: [repository] },
      repositories,
      environment: {
        PARANG_GITHUB_USER_TOKEN: "token",
        PARANG_WORKSPACE_ROOT: workspaceRoot,
        PARANG_GJC_AGENT_DIR: join(root, "agent"),
      },
      seams: { gateway },
    });
    const { claimToken: _fixtureClaim, ...unclaimedJob } = reviewJob(description);
    const job = claimToken === undefined ? unclaimedJob : { ...unclaimedJob, claimToken };
    await expect(runtime.executeReview(job)).rejects.toThrow();
    await expect(access(workspaceRoot)).rejects.toThrow();
    expect(
      database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM controller_worktree_custody_v1").get()
        ?.count,
    ).toBe(0);
  } finally {
    database.close();
    await rm(root, { recursive: true, force: true });
  }
});

test.each([
  "default",
  "generic",
] as const)("concrete production execution rejects %s non-supervised runner before custody", async (mode) => {
  const root = await mkdtemp(join(tmpdir(), "parang-unsupervised-factory-"));
  const workspaceRoot = join(root, "workspaces");
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
    const gateway = {
      verifyUser: async () => ({ login: "reviewer" }),
      getPullRequest: async () => pullRequest,
      getCoherentPullRequestObservation: async () => ({ pullRequest, checks: [], description }),
      getPullRequestReviews: async () => [],
    } as unknown as GhGateway;
    const generic: CommandRunner = async () => {
      throw new Error("generic runner must not execute");
    };
    const runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} }, repositories: [repository] },
      repositories,
      executionDatabasePath: join(root, "database.sqlite"),
      ...(mode === "generic" ? { runner: generic } : {}),
      environment: { PARANG_GITHUB_USER_TOKEN: "token", PARANG_WORKSPACE_ROOT: workspaceRoot },
      seams: { gateway },
    });
    await expect(runtime.executeReview(reviewJob(description))).rejects.toThrow("supervisor-capable command runner");
    expect(database.sqlite.query("SELECT id FROM controller_worktree_executions_v1").all()).toEqual([]);
    expect(database.sqlite.query("SELECT checkout_name FROM controller_worktree_custody_v1").all()).toEqual([]);
    await expect(access(workspaceRoot)).rejects.toThrow();
  } finally {
    database.close();
    await rm(root, { recursive: true, force: true });
  }
});

async function productionRetriesWithTrackedMarker(trackedMarkerKind: "regular" | "symlink"): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "parang-attempt-checkout-retry-"));
  const databasePath = join(root, "parang.sqlite");
  const database = new ParangDatabase(databasePath);
  const release = await acquireNativeFileLock(databasePath, 0);
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const source = join(root, "source");
    const remote = join(root, "remote.git");
    const workspaceRoot = join(root, "workspaces");
    await mkdir(source);
    await runGit(["init", "--quiet"], source);
    await runGit(["config", "user.email", "test@example.invalid"], source);
    await runGit(["config", "user.name", "Test"], source);
    await writeFile(join(source, "review.txt"), "review fixture\n");
    await writeFile(join(source, "marker-content.txt"), "PR-controlled marker content\n");
    if (trackedMarkerKind === "regular")
      await writeFile(join(source, controllerWorktreeMarkerName), "PR-controlled marker content\n");
    else await symlink("marker-content.txt", join(source, controllerWorktreeMarkerName));
    await runGit(["add", "."], source);
    await runGit(["commit", "--quiet", "-m", "review fixture"], source);
    const exactHead = await runGit(["rev-parse", "HEAD"], source);
    await runGit(["clone", "--bare", "--quiet", source, remote], root);

    const exactPullRequest = { ...pullRequest, headRefOid: exactHead, baseRefOid: exactHead };
    const description = createDescriptionObservationV1({
      title: exactPullRequest.title,
      body: exactPullRequest.body,
    });
    const recordedReview = { ...submittedReview(101), commitId: exactHead };
    let reviewPublished = false;
    let sessionStarts = 0;
    let abortedSessions = 0;
    const gateway = {
      verifyUser: async () => ({ login: "reviewer" }),
      getPullRequest: async () => exactPullRequest,
      getCoherentPullRequestObservation: async () => ({
        pullRequest: exactPullRequest,
        checks: [],
        description,
      }),
      getPullRequestReviews: async () => (reviewPublished ? [recordedReview] : []),
      run: async () => {
        throw new Error("Parang must not publish the GJC-owned review");
      },
    } as unknown as GhGateway;
    const executionIds: string[] = [];
    const runner = createSupervisedCommandRunner(release.fd, (request) => {
      expect(request.executionCustody).toMatchObject({ databasePath });
      const executionId = request.executionCustody!.executionId;
      expect(executionIds).not.toContain(executionId);
      expect(
        database.sqlite.query("SELECT state FROM controller_worktree_executions_v1 WHERE id = ?").get(executionId),
      ).toEqual({ state: "OPEN" });
      executionIds.push(executionId);
      const args =
        request.command === "git" && request.args[0] === "remote" && request.args[1] === "add"
          ? [...request.args.slice(0, 3), remote]
          : request.args;
      return { ...request, args };
    });
    const runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} }, repositories: [repository], gjc: { preset: "review-luna" } },
      repositories,
      runner,
      executionDatabasePath: databasePath,
      environment: {
        PARANG_GITHUB_USER_TOKEN: "github-token",
        PARANG_WORKSPACE_ROOT: workspaceRoot,
        PARANG_GJC_AGENT_DIR: join(root, "agent"),
      },
      seams: {
        gateway,
        reviewSessionTimeoutMs: 20,
        remoteObservationIntervalMs: 1_000,
        runReviewSession: async ({ signal, cwd }) => {
          const name = basename(cwd!);
          const hostMarker = controllerWorktreeMarker({
            workspaceRoot,
            checkoutName: name,
            headSha: exactHead,
            baseSha: exactHead,
          });
          expect(await readControllerWorktreeMarker({ path: cwd!, checkoutName: name })).toBe(hostMarker.text);
          expect((await lstat(join(cwd!, controllerWorktreeMarkerName))).isSymbolicLink()).toBe(
            trackedMarkerKind === "symlink",
          );
          expect(await Bun.file(join(cwd!, controllerWorktreeMarkerName)).text()).toBe(
            "PR-controlled marker content\n",
          );
          sessionStarts += 1;
          if (sessionStarts < 3) {
            if (signal === undefined) throw new Error("review session signal is missing");
            await new Promise<void>((_resolve, reject) => {
              const onAbort = (): void => {
                abortedSessions += 1;
                reject(signal.reason);
              };
              if (signal.aborted) onAbort();
              else signal.addEventListener("abort", onAbort, { once: true });
            });
          }
          reviewPublished = true;
          return { stdout: "Review submitted", stderr: "" };
        },
      },
    });
    repositories.recordCiSnapshot(repository.id, 7, exactHead, "PASSED");
    const queued = repositories.enqueueReviewForPassedHead(
      repository.id,
      7,
      exactHead,
      { ...reviewJob(description), baseSha: exactHead, requestEpoch: new Date().toISOString() },
      undefined,
      true,
      0,
      "manual",
    );
    expect(queued).not.toBeNull();

    const attempts: { readonly claimToken: string; readonly requestedAt: string }[] = [];
    const outcomes: NonNullable<Awaited<ReturnType<typeof runtime.executeReview>>["completion"]>[] = [];
    const runAttempt = async (): Promise<void> => {
      let execution: Awaited<ReturnType<typeof runtime.executeReview>> | undefined;
      expect(
        await runOneReview(repositories, async (job) => {
          if (!job.claimToken) throw new Error("scheduler did not provide a review claim");
          const run = database.sqlite
            .query<{ id: string }, [string]>("SELECT id FROM review_runs WHERE job_id = ? AND state = 'RUNNING'")
            .get(job.id);
          expect(run?.id).toBe(job.claimToken);
          attempts.push({ claimToken: job.claimToken, requestedAt: job.requestedAt });
          const result = await runtime.executeReview(job);
          execution = result;
          const completion = result.completion;
          outcomes.push(completion!);
          if (completion?.retry !== "defer") return result;
          return {
            ...result,
            completion: { ...completion, retryNotBefore: "2000-01-01T00:00:00.000Z" },
          };
        }),
      ).toBeTrue();
      expect(execution).toBeDefined();
    };
    const checkoutName = (attempt: (typeof attempts)[number]): string =>
      controllerWorktreeName({
        repository: { owner: repository.owner, name: repository.name },
        pullRequestNumber: 7,
        attemptId: attempt.claimToken,
      });
    const custodyRow = (name: string) =>
      database.sqlite
        .query<
          {
            checkout_name: string;
            state: string;
            claim_token: string;
            reclaimed_at: string | null;
            updated_at: string;
          },
          [string, string]
        >(
          "SELECT checkout_name, state, claim_token, reclaimed_at, updated_at FROM controller_worktree_custody_v1 WHERE workspace_root = ? AND checkout_name = ?",
        )
        .get(workspaceRoot, name);

    await runAttempt();
    expect(outcomes[0]).toMatchObject({ kind: "runtime_failure", code: "review_session_stale", retry: "defer" });
    const firstName = checkoutName(attempts[0]!);
    const firstTombstone = custodyRow(firstName);
    expect(firstTombstone).toMatchObject({
      checkout_name: firstName,
      state: "RECLAIMED",
      claim_token: attempts[0]!.claimToken,
    });
    await expect(access(join(workspaceRoot, firstName))).rejects.toThrow();

    await runAttempt();
    expect(sessionStarts).toBe(2);
    expect(outcomes[1]).toMatchObject({ kind: "runtime_failure", code: "review_session_stale", retry: "defer" });
    expect(custodyRow(firstName)).toEqual(firstTombstone);
    const secondName = checkoutName(attempts[1]!);
    expect(secondName).not.toBe(firstName);
    expect(custodyRow(secondName)).toMatchObject({
      checkout_name: secondName,
      state: "RECLAIMED",
      claim_token: attempts[1]!.claimToken,
    });

    await runAttempt();
    expect(outcomes[2]).toMatchObject({ kind: "review_submitted", retry: "none" });
    expect(sessionStarts).toBe(3);
    expect(abortedSessions).toBe(2);
    expect(new Set(attempts.map(({ claimToken }) => claimToken)).size).toBe(3);
    expect(new Set(attempts.map(checkoutName)).size).toBe(3);
    expect(attempts.map(({ requestedAt }) => requestedAt)).toEqual([
      attempts[0]!.requestedAt,
      attempts[0]!.requestedAt,
      attempts[0]!.requestedAt,
    ]);
    expect(custodyRow(firstName)).toEqual(firstTombstone);
    const runs = database.sqlite
      .query<{ id: string; state: string; outcome_code: string | null }, [string]>(
        "SELECT id, state, outcome_code FROM review_runs WHERE job_id = ? ORDER BY attempt",
      )
      .all(queued!.id);
    expect(runs.map(({ id }) => id)).toEqual(attempts.map(({ claimToken }) => claimToken));
    expect(runs.slice(0, 2).map(({ outcome_code }) => outcome_code)).toEqual([
      "review_session_stale",
      "review_session_stale",
    ]);
    expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id = ?").get(queued!.id)).toEqual({
      state: "COMPLETED",
    });
    expect(executionIds.length).toBeGreaterThan(0);
    expect(
      database.sqlite.query("SELECT id, state FROM controller_worktree_executions_v1 ORDER BY rowid").all(),
    ).toEqual(executionIds.map((id) => ({ id, state: "DRAINED" })));
  } finally {
    release();
    database.close();
    await rm(root, { recursive: true, force: true });
  }
}

test.each(["regular", "symlink"] as const)(
  "production retries reclaim checkout with PR-controlled %s marker",
  productionRetriesWithTrackedMarker,
  20_000,
);

test.each([
  "command-exit",
  "pre-helper-failure",
  "pre-helper-spawn",
] as const)("failed exact-checkout fetch (%s) is reclaimed through custody", async (failureMode) => {
  const root = await mkdtemp(join(tmpdir(), "parang-failed-checkout-custody-"));
  const databasePath = join(root, "parang.sqlite");
  const database = new ParangDatabase(databasePath);
  const release = await acquireNativeFileLock(databasePath, 0);
  let openFailure: ReturnType<typeof spyOn<typeof fs, "openSync">> | undefined;
  const notStartedExecutionIds = new Set<string>();
  const executable = process.execPath;
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const source = join(root, "source");
    const remote = join(root, "remote.git");
    const workspaceRoot = join(root, "workspaces");
    await mkdir(source);
    await runGit(["init", "--quiet"], source);
    await runGit(["config", "user.email", "test@example.invalid"], source);
    await runGit(["config", "user.name", "Test"], source);
    await writeFile(join(source, "review.txt"), "review fixture\n");
    await runGit(["add", "."], source);
    await runGit(["commit", "--quiet", "-m", "review fixture"], source);
    const exactHead = await runGit(["rev-parse", "HEAD"], source);
    await runGit(["clone", "--bare", "--quiet", source, remote], root);

    const exactPullRequest = { ...pullRequest, headRefOid: exactHead, baseRefOid: exactHead };
    const description = createDescriptionObservationV1({
      title: exactPullRequest.title,
      body: exactPullRequest.body,
    });
    const gateway = {
      verifyUser: async () => ({ login: "reviewer" }),
      getPullRequest: async () => exactPullRequest,
      getCoherentPullRequestObservation: async () => ({
        pullRequest: exactPullRequest,
        checks: [],
        description,
      }),
      getPullRequestReviews: async () => [],
      run: async () => {
        throw new Error("Parang must not publish");
      },
    } as unknown as GhGateway;
    let expectedMarker: ReturnType<typeof controllerWorktreeMarker> | undefined;
    const observedMarkers: string[] = [];
    const executionIds: string[] = [];
    const runner = createSupervisedCommandRunner(release.fd, (request) => {
      expect(request.executionCustody).toMatchObject({ databasePath });
      const executionId = request.executionCustody!.executionId;
      expect(executionIds).not.toContain(executionId);
      expect(
        database.sqlite.query("SELECT state FROM controller_worktree_executions_v1 WHERE id = ?").get(executionId),
      ).toEqual({ state: "OPEN" });
      executionIds.push(executionId);
      if (request.command === "git" && request.args[0] === "fetch") {
        observedMarkers.push(readFileSync(join(request.cwd!, ".git", controllerWorktreeMarkerName), "utf8"));
        if (failureMode === "pre-helper-spawn") {
          notStartedExecutionIds.add(executionId);
          process.execPath = join(root, "nonexistent-supervisor-executable");
          return request;
        }
        if (failureMode === "pre-helper-failure") {
          notStartedExecutionIds.add(executionId);
          if (openFailure === undefined) {
            const originalOpen = fs.openSync;
            openFailure = spyOn(fs, "openSync").mockImplementation((path, flags, mode) => {
              if (path === "/dev/null") throw new Error("fixture pre-helper descriptor failure");
              return originalOpen(path, flags, mode);
            });
          }
          return request;
        }
        return {
          ...request,
          command: "/bin/sh",
          args: ["-c", "echo 'injected fetch failure' >&2; exit 1"],
        };
      }
      const args =
        request.command === "git" && request.args[0] === "remote" && request.args[1] === "add"
          ? [...request.args.slice(0, 3), remote]
          : request.args;
      return { ...request, args };
    });
    const runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} }, repositories: [repository] },
      repositories,
      runner,
      executionDatabasePath: databasePath,
      environment: {
        PARANG_GITHUB_USER_TOKEN: "github-token",
        PARANG_WORKSPACE_ROOT: workspaceRoot,
        PARANG_GJC_AGENT_DIR: join(root, "agent"),
      },
      seams: {
        gateway,
        runReviewSession: async () => {
          throw new Error("GJC must not run after checkout materialization fails");
        },
      },
    });
    repositories.recordCiSnapshot(repository.id, 7, exactHead, "PASSED");
    const queued = repositories.enqueueReviewForPassedHead(
      repository.id,
      7,
      exactHead,
      { ...reviewJob(description), baseSha: exactHead, requestEpoch: new Date().toISOString() },
      undefined,
      true,
      0,
      "manual",
    );
    expect(queued).not.toBeNull();

    let checkoutName: string | undefined;
    await expect(
      runOneReview(repositories, async (job) => {
        if (!job.claimToken) throw new Error("scheduler did not provide a review claim");
        checkoutName = controllerWorktreeName({
          repository: { owner: repository.owner, name: repository.name },
          pullRequestNumber: 7,
          attemptId: job.claimToken,
        });
        expectedMarker = controllerWorktreeMarker({
          workspaceRoot,
          checkoutName,
          headSha: exactHead,
          baseSha: exactHead,
        });
        return runtime.executeReview(job);
      }),
    ).rejects.toThrow(
      failureMode === "pre-helper-failure"
        ? "fixture pre-helper descriptor failure"
        : failureMode === "pre-helper-spawn"
          ? "native supervisor spawn failed with errno"
          : "git fetch failed",
    );
    process.execPath = executable;
    openFailure?.mockRestore();

    expect(observedMarkers.length).toBeGreaterThan(0);
    expect(observedMarkers.every((text) => text === expectedMarker?.text)).toBeTrue();
    const custodyRow = database.sqlite
      .query<
        { state: string; quarantine_name: string | null; marker_digest: string; reclaimed_at: string | null },
        [string, string]
      >(
        "SELECT state, quarantine_name, marker_digest, reclaimed_at FROM controller_worktree_custody_v1 WHERE workspace_root = ? AND checkout_name = ?",
      )
      .get(workspaceRoot, checkoutName!);
    expect(custodyRow).toMatchObject({
      state: "RECLAIMED",
      marker_digest: expectedMarker!.digest,
    });
    expect(custodyRow?.quarantine_name).toMatch(/^\.reaping-/);
    expect(custodyRow?.reclaimed_at).not.toBeNull();
    await expect(access(join(workspaceRoot, checkoutName!))).rejects.toThrow();
    await expect(access(join(workspaceRoot, custodyRow!.quarantine_name!))).rejects.toThrow();
    expect(executionIds.length).toBeGreaterThan(0);
    expect(
      database.sqlite.query("SELECT id, state FROM controller_worktree_executions_v1 ORDER BY rowid").all(),
    ).toEqual(executionIds.map((id) => ({ id, state: notStartedExecutionIds.has(id) ? "NOT_STARTED" : "DRAINED" })));
  } finally {
    process.execPath = executable;
    openFailure?.mockRestore();
    release();
    database.close();
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);

test("worker protects preparation and pending cleanup from the workspace janitor", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
    const job = reviewJob(description);
    const name = `acme-widget-pr7-a${job.claimToken}`;
    let launched = false;
    let prepared!: () => void;
    let cleanupStarted!: () => void;
    let releasePreparation!: () => void;
    let releaseCleanup!: () => void;
    const preparing = new Promise<void>((resolve) => {
      prepared = resolve;
    });
    const cleaning = new Promise<void>((resolve) => {
      cleanupStarted = resolve;
    });
    const preparation = new Promise<void>((resolve) => {
      releasePreparation = resolve;
    });
    const cleanup = new Promise<void>((resolve) => {
      releaseCleanup = resolve;
    });
    const runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} }, repositories: [repository] },
      repositories,
      environment: {
        PARANG_GITHUB_USER_TOKEN: "token",
        PARANG_WORKSPACE_ROOT: "/reviews",
        PARANG_GJC_AGENT_DIR: "/gjc-agent",
      },
      seams: {
        gateway: {
          verifyUser: async () => ({ login: "reviewer" }),
          getPullRequest: async () => pullRequest,
          getCoherentPullRequestObservation: async () => ({ pullRequest, checks: [], description }),
          getPullRequestReviews: async () => (launched ? [submittedReview(99)] : []),
        } as unknown as GhGateway,
        createWorktree: async () => {
          prepared();
          await preparation;
          return {
            path: `/reviews/${name}`,
            cleanup: async () => {
              cleanupStarted();
              await cleanup;
            },
          };
        },
        runReviewSession: async () => {
          launched = true;
          return { stdout: "", stderr: "" };
        },
      },
    });
    const execution = runtime.executeReview(job);
    await preparing;
    expect(runtime.isWorktreeReclaimable!(name)).toBeFalse();
    releasePreparation();
    await cleaning;
    expect(runtime.isWorktreeReclaimable!(name)).toBeFalse();
    releaseCleanup();
    expect(await execution).toMatchObject({ completion: { kind: "review_submitted" } });
    expect(runtime.isWorktreeReclaimable!(name)).toBeTrue();
  } finally {
    database.close();
  }
});

test("failed worktree preparation releases janitor ownership after rejection settles", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
    const job = reviewJob(description);
    const name = `acme-widget-pr7-a${job.claimToken}`;
    const runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} }, repositories: [repository] },
      repositories,
      environment: { PARANG_GITHUB_USER_TOKEN: "token", PARANG_WORKSPACE_ROOT: "/reviews" },
      seams: {
        gateway: {
          verifyUser: async () => ({ login: "reviewer" }),
          getPullRequest: async () => pullRequest,
          getCoherentPullRequestObservation: async () => ({ pullRequest, checks: [], description }),
          getPullRequestReviews: async () => [],
        } as unknown as GhGateway,
        createWorktree: async () => {
          expect(runtime.isWorktreeReclaimable!(name)).toBeFalse();
          throw new Error("preparation failed");
        },
      },
    });
    await expect(runtime.executeReview(job)).rejects.toThrow("preparation failed");
    expect(runtime.isWorktreeReclaimable!(name)).toBeTrue();
  } finally {
    database.close();
  }
});

test.each([
  "timeout",
  "submitted_at_timeout",
  "MERGED",
  "CLOSED",
] as const)("production bounds a live review session: %s", async (scenario) => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
    let launched = false;
    let aborted = false;
    let cleaned = false;
    let remoteReads = 0;
    const runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} }, repositories: [repository] },
      repositories,
      environment: {
        PARANG_GITHUB_USER_TOKEN: "token",
        PARANG_WORKSPACE_ROOT: "/reviews",
        PARANG_GJC_AGENT_DIR: "/gjc-agent",
      },
      seams: {
        reviewSessionTimeoutMs: 25,
        remoteObservationIntervalMs: 2,
        gateway: {
          verifyUser: async () => ({ login: "reviewer" }),
          getPullRequest: async () => {
            if (launched) remoteReads += 1;
            return {
              ...pullRequest,
              state:
                launched && remoteReads > 1 && (scenario === "MERGED" || scenario === "CLOSED") ? scenario : "OPEN",
            };
          },
          getCoherentPullRequestObservation: async () => ({ pullRequest, checks: [], description }),
          getPullRequestReviews: async () =>
            aborted && scenario === "submitted_at_timeout" ? [submittedReview(101)] : [],
          run: async () => {
            throw new Error("Parang must not publish");
          },
        } as unknown as GhGateway,
        createWorktree: async () => ({
          path: "/reviews/pr7",
          cleanup: async () => {
            cleaned = true;
          },
        }),
        runReviewSession: async ({ signal }) => {
          launched = true;
          await new Promise<void>((_resolve, reject) =>
            signal!.addEventListener(
              "abort",
              () => {
                aborted = true;
                reject(signal!.reason);
              },
              { once: true },
            ),
          );
          return { stdout: "", stderr: "" };
        },
      },
    });
    const started = Date.now();
    const result = await runtime.executeReview(reviewJob(description));
    expect(aborted).toBeTrue();
    expect(cleaned).toBeTrue();
    if (scenario === "timeout") {
      expect(result).toMatchObject({
        completion: { kind: "runtime_failure", code: "review_session_stale", retry: "defer", phase: "controller" },
      });
      expect(Date.parse(result.completion!.retryNotBefore!)).toBeGreaterThanOrEqual(started + 60_000);
    } else if (scenario === "submitted_at_timeout") {
      expect(result).toMatchObject({ completion: { kind: "review_submitted", retry: "none" } });
      expect(repositories.listOpenCompletedReviewSnapshots()).toHaveLength(1);
    } else {
      expect(result).toMatchObject({
        completion: { kind: "stale_request", code: "review_request_removed", retry: "none" },
      });
      expect(result.completion!.retryNotBefore).toBeUndefined();
      expect(repositories.listOpenCompletedReviewSnapshots()).toEqual([]);
    }
  } finally {
    database.close();
  }
});

test("production rejects a completed GJC turn without a formal review", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
    const gateway = {
      verifyUser: async () => ({ login: "reviewer" }),
      getPullRequest: async () => pullRequest,
      getPullRequestChecks: async () => [],
      getCoherentPullRequestObservation: async () => ({ pullRequest, checks: [], description }),
      getPullRequestReviews: async () => [],
    } as unknown as GhGateway;
    const runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} }, repositories: [repository], gjc: { preset: "review-luna" } },
      repositories,
      environment: {
        PARANG_GITHUB_USER_TOKEN: "github-token",
        PARANG_WORKSPACE_ROOT: "/reviews",
        PARANG_GJC_AGENT_DIR: "/gjc-agent",
      },
      seams: {
        gateway,
        createWorktree: async () => ({ path: "/reviews/acme-widget-pr7-g1", cleanup: async () => {} }),
        runReviewSession: async () => ({ stdout: "review was not submitted", stderr: "" }),
      },
    });

    expect(
      await runtime.executeReview({ ...reviewJob(description), id: "stale-config", reviewConfigId: "d".repeat(64) }),
    ).toMatchObject({ detail: { preset: "review-luna" }, completion: { detail: { preset: "review-luna" } } });
    await expect(runtime.executeReview(reviewJob(description))).rejects.toThrow(
      "GJC main turn ended before submitting a formal review: review was not submitted",
    );
  } finally {
    database.close();
  }
});

test("production reloads the execution preset for each review", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-production-preset-reload-"));
  const configPath = join(root, "config.json");
  const database = new ParangDatabase(":memory:");
  try {
    await writeFile(configPath, executionConfigText("review-luna"));
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
    let reviews: PullRequestReview[] = [];
    let nextReviewId = 90;
    const presets: string[] = [];
    const gateway = {
      verifyUser: async () => ({ login: "reviewer" }),
      getPullRequest: async () => pullRequest,
      getPullRequestChecks: async () => [],
      getCoherentPullRequestObservation: async () => ({ pullRequest, checks: [], description }),
      getPullRequestReviews: async () => reviews,
    } as unknown as GhGateway;
    const registry = new PrometheusMetrics();
    const runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} }, repositories: [repository], gjc: { preset: "review-luna" } },
      configPath,
      repositories,
      environment: {
        PARANG_GITHUB_USER_TOKEN: "github-token",
        PARANG_WORKSPACE_ROOT: "/reviews",
        PARANG_GJC_AGENT_DIR: "/gjc-agent",
      },
      metrics: new ControlPlaneMetrics(registry),
      seams: {
        gateway,
        createWorktree: async () => ({ path: "/reviews/acme-widget-pr7-g1", cleanup: async () => {} }),
        runReviewSession: async ({ preset }) => {
          presets.push(preset);
          reviews = [submittedReview(++nextReviewId)];
          return { stdout: "", stderr: "" };
        },
      },
    });

    const first = await runtime.executeReview(reviewJob(description));
    expect(first).toMatchObject({
      detail: { preset: "review-luna" },
      completion: { detail: { preset: "review-luna" } },
    });
    await writeFile(configPath, executionConfigText("prxy-cdx-eco"));
    const second = await runtime.executeReview({
      ...reviewJob(description),
      id: "job-2",
      requestedAt: "2026-09-04T00:00:00.000Z",
    });
    expect(second).toMatchObject({
      detail: { preset: "prxy-cdx-eco" },
      completion: { detail: { preset: "prxy-cdx-eco" } },
    });
    expect(presets).toEqual(["review-luna", "prxy-cdx-eco"]);
    expect(registry.render()).toContain('parang_preset_runs_total{preset="review-luna"} 1');
    expect(registry.render()).toContain('parang_preset_runs_total{preset="prxy-cdx-eco"} 1');
  } finally {
    database.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("production pins a loaded preset while its GJC turn is pending", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-production-preset-pending-"));
  const configPath = join(root, "config.json");
  const database = new ParangDatabase(":memory:");
  try {
    await writeFile(configPath, executionConfigText("review-luna"));
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
    let reviews: PullRequestReview[] = [];
    let resolveSession!: () => void;
    let signalAborted = false;
    let sessionReleased = false;
    let resolveSessionStarted!: () => void;
    const sessionStarted = new Promise<void>((resolve) => {
      resolveSessionStarted = resolve;
    });
    const gateway = {
      verifyUser: async () => ({ login: "reviewer" }),
      getPullRequest: async () => pullRequest,
      getPullRequestChecks: async () => [],
      getCoherentPullRequestObservation: async () => ({ pullRequest, checks: [], description }),
      getPullRequestReviews: async () => reviews,
    } as unknown as GhGateway;
    const runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} }, repositories: [repository], gjc: { preset: "review-luna" } },
      configPath,
      repositories,
      environment: {
        PARANG_GITHUB_USER_TOKEN: "github-token",
        PARANG_WORKSPACE_ROOT: "/reviews",
        PARANG_GJC_AGENT_DIR: "/gjc-agent",
      },
      seams: {
        gateway,
        createWorktree: async () => ({ path: "/reviews/acme-widget-pr7-g1", cleanup: async () => {} }),
        runReviewSession: async ({ preset, signal }) => {
          expect(preset).toBe("review-luna");
          resolveSessionStarted();
          if (signal !== undefined)
            signal.addEventListener(
              "abort",
              () => {
                if (!sessionReleased) signalAborted = true;
              },
              { once: true },
            );
          await new Promise<void>((resolve) => {
            resolveSession = resolve;
          });
          reviews = [submittedReview(91)];
          return { stdout: "", stderr: "" };
        },
      },
    });
    const execution = runtime.executeReview(reviewJob(description));
    await sessionStarted;
    await writeFile(configPath, executionConfigText("prxy-cdx-eco"));
    sessionReleased = true;
    resolveSession();
    const result = await execution;
    expect(result).toMatchObject({
      detail: { preset: "review-luna" },
      completion: { detail: { preset: "review-luna" } },
    });
    expect(signalAborted).toBeFalse();
  } finally {
    database.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("production rejects malformed or unreadable execution config without stale preset fallback", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-production-preset-invalid-"));
  const configPath = join(root, "config.json");
  const database = new ParangDatabase(":memory:");
  try {
    await writeFile(configPath, executionConfigText("review-luna"));
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
    let pullRequestReads = 0;
    let worktreeCreates = 0;
    let sessionLaunches = 0;
    const gateway = {
      verifyUser: async () => ({ login: "reviewer" }),
      getPullRequest: async () => {
        pullRequestReads += 1;
        return pullRequest;
      },
      getPullRequestChecks: async () => [],
      getCoherentPullRequestObservation: async () => ({ pullRequest, checks: [], description }),
      getPullRequestReviews: async () => [],
    } as unknown as GhGateway;
    const runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} }, repositories: [repository], gjc: { preset: "review-luna" } },
      configPath,
      repositories,
      environment: {
        PARANG_GITHUB_USER_TOKEN: "github-token",
        PARANG_WORKSPACE_ROOT: "/reviews",
        PARANG_GJC_AGENT_DIR: "/gjc-agent",
      },
      seams: {
        gateway,
        createWorktree: async () => {
          worktreeCreates += 1;
          return { path: "/reviews/acme-widget-pr7-g1", cleanup: async () => {} };
        },
        runReviewSession: async () => {
          sessionLaunches += 1;
          return { stdout: "", stderr: "" };
        },
      },
    });
    await writeFile(configPath, '{"gjc":');
    await expect(runtime.executeReview(reviewJob(description))).rejects.toThrow();
    await rm(configPath);
    await expect(runtime.executeReview({ ...reviewJob(description), id: "job-unreadable" })).rejects.toThrow();
    expect(pullRequestReads).toBe(0);
    expect(worktreeCreates).toBe(0);
    expect(sessionLaunches).toBe(0);
  } finally {
    database.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("production keeps queued admission identity stable across a preset-only edit", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-production-preset-queue-"));
  const configPath = join(root, "config.json");
  const database = new ParangDatabase(":memory:");
  try {
    await writeFile(configPath, executionConfigText("review-luna"));
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const requestedAt = "2026-09-05T08:00:00.000Z";
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestedAt,
    });
    const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
    const checks = [{ name: "CI", state: "success", bucket: "pass", link: null, running: false }];
    let reviews: PullRequestReview[] = [];
    let launches = 0;
    const gateway = {
      verifyUser: async () => ({ login: "reviewer" }),
      getPullRequest: async () => pullRequest,
      getPullRequestChecks: async () => checks,
      getCoherentPullRequestObservation: async () => ({ pullRequest, checks, description }),
      listReviewRequestedPullRequests: async () => [{ number: 7, headSha, baseSha, requestedReviewers: ["reviewer"] }],
      getPullRequestReviewRequests: async () => [{ login: "reviewer", requestedAt }],
      getPullRequestReviews: async () => reviews,
    } as unknown as GhGateway;
    const runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} }, repositories: [repository], gjc: { preset: "review-luna" } },
      configPath,
      repositories,
      environment: {
        PARANG_GITHUB_USER_TOKEN: "github-token",
        PARANG_WORKSPACE_ROOT: "/reviews",
        PARANG_GJC_AGENT_DIR: "/gjc-agent",
      },
      seams: {
        gateway,
        createWorktree: async () => ({ path: "/reviews/acme-widget-pr7-g1", cleanup: async () => {} }),
        runReviewSession: async ({ preset }) => {
          launches += 1;
          expect(preset).toBe("prxy-cdx-eco");
          reviews = [submittedReview(91)];
          return { stdout: "", stderr: "" };
        },
      },
    });
    const control = await createProductionControlRuntime({
      config: { providers: { github: {} }, repositories: [repository] },
      repositories,
      environment: { PARANG_GITHUB_USER_TOKEN: "github-token" },
      seams: { gateway },
    });
    const observation = await control.refreshCi(repository, 7, headSha);
    expect(observation?.policyDigest).toBe(gjcReviewPolicyDigest());
    const queued = processCiObservation(repositories, {
      ...observation!,
      reviewRequestAt: requestedAt,
      policyDigest: gjcReviewPolicyDigest(),
    }).job;
    expect(queued).toMatchObject({ state: "QUEUED", policyDigest: gjcReviewPolicyDigest() });
    await writeFile(configPath, executionConfigText("prxy-cdx-eco"));
    expect(await runOneReview(repositories, runtime.executeReview)).toBeTrue();
    expect(repositories.dashboardStatus().cards).toMatchObject([{ kind: "COMPLETED", reviewState: "APPROVED" }]);
    processCiObservation(repositories, { ...observation!, reviewRequestAt: requestedAt }).job;
    expect(await runOneReview(repositories, runtime.executeReview)).toBeFalse();
    expect(launches).toBe(1);
  } finally {
    database.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("production lets a long-running GJC review finish after admission", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
    let pullRequestReads = 0;
    let reviewReads = 0;
    const gateway = {
      verifyUser: async () => ({ login: "reviewer" }),
      getPullRequest: async () => {
        pullRequestReads += 1;
        return pullRequestReads === 1 ? pullRequest : { ...pullRequest, headRefOid: "f".repeat(40) };
      },
      getPullRequestChecks: async () => [],
      getCoherentPullRequestObservation: async () => ({ pullRequest, checks: [], description }),
      getPullRequestReviews: async () => {
        reviewReads += 1;
        return reviewReads === 1
          ? []
          : [
              {
                id: 91,
                state: "APPROVED",
                commitId: headSha,
                login: "reviewer",
                submittedAt: "2026-09-05T07:00:00.000Z",
              },
            ];
      },
    } as unknown as GhGateway;
    const runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} }, repositories: [repository], gjc: { preset: "review-luna" } },
      repositories,
      environment: {
        PARANG_GITHUB_USER_TOKEN: "github-token",
        PARANG_WORKSPACE_ROOT: "/reviews",
        PARANG_GJC_AGENT_DIR: "/gjc-agent",
      },
      seams: {
        gateway,
        createWorktree: async () => ({ path: "/reviews/acme-widget-pr7-g1", cleanup: async () => {} }),
        runReviewSession: async () => {
          await new Promise((resolve) => setTimeout(resolve, 25));
          return { stdout: "", stderr: "" };
        },
      },
    });

    expect(await runtime.executeReview(reviewJob(description))).toMatchObject({
      completion: { kind: "review_submitted", code: "gjc_formal_review_submitted", retry: "none" },
    });
    expect(pullRequestReads).toBeGreaterThanOrEqual(2);
  } finally {
    database.close();
  }
});

for (const reviewState of ["APPROVED", "CHANGES_REQUESTED"] as const) {
  test(`production completes the claimed old head when this session publishes ${reviewState} on the current head`, async () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      repositories.upsertRepository(repository);
      const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
      const requestedAt = new Date(Date.now() - 60_000).toISOString();
      const advancedHead = "f".repeat(40);
      const published = { ...submittedReview(91), state: reviewState, commitId: advancedHead };
      let launches = 0;
      let aborted = false;
      let currentHeadReads = 0;
      repositories.upsertReviewRequest({
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha,
        source: "poll",
        requestedAt,
      });
      const gateway = {
        verifyUser: async () => ({ login: "reviewer" }),
        getPullRequest: async () => {
          if (launches > 0) currentHeadReads += 1;
          return { ...pullRequest, headRefOid: launches > 0 ? advancedHead : headSha };
        },
        getCoherentPullRequestObservation: async () => ({ pullRequest, checks: [], description }),
        listReviewRequestedPullRequests: async () => [
          { number: 7, headSha, baseSha, requestedReviewers: ["reviewer"] },
        ],
        getPullRequestReviewRequests: async () => [{ login: "reviewer", requestedAt }],
        getPullRequestReviews: async () => (launches === 0 ? [] : [published]),
      } as unknown as GhGateway;
      const runtime = await createProductionReviewWorkerRuntime({
        config: { providers: { github: {} }, repositories: [repository] },
        repositories,
        environment: {
          PARANG_GITHUB_USER_TOKEN: "token",
          PARANG_WORKSPACE_ROOT: "/reviews",
          PARANG_GJC_AGENT_DIR: "/gjc-agent",
        },
        seams: {
          gateway,
          createWorktree: async (input) => {
            expect(input.headSha).toBe(headSha);
            return { path: "/reviews/pr7", cleanup: async () => {} };
          },
          runReviewSession: async (input) => {
            launches += 1;
            published.submittedAt = new Date().toISOString();
            await new Promise<void>((_resolve, reject) =>
              input.signal!.addEventListener(
                "abort",
                () => {
                  aborted = true;
                  reject(input.signal!.reason);
                },
                { once: true },
              ),
            );
            return { stdout: "", stderr: "" };
          },
        },
      });
      const control = await createProductionControlRuntime({
        config: { providers: { github: {} }, repositories: [repository] },
        repositories,
        environment: { PARANG_GITHUB_USER_TOKEN: "token" },
        seams: { gateway },
      });
      const observation = (await control.refreshCi(repository, 7, headSha))!;
      const queued = processCiObservation(repositories, observation).job!;
      expect(queued.state).toBe("QUEUED");
      expect(await runOneReview(repositories, runtime.executeReview)).toBeTrue();
      expect(
        database.sqlite.query("SELECT state, completion_code FROM review_jobs WHERE id = ?").get(queued.id),
      ).toEqual({ state: "COMPLETED", completion_code: "gjc_formal_review_submitted" });
      const run = database.sqlite
        .query<{ detail_json: string }, [string]>("SELECT detail_json FROM review_runs WHERE job_id = ?")
        .get(queued.id)!;
      expect(JSON.parse(run.detail_json)).toMatchObject({
        reviewId: 91,
        reviewState,
        submittedAt: published.submittedAt,
        reviewHeadSha: advancedHead,
        admittedHeadSha: headSha,
        headAdvanced: true,
      });
      expect(repositories.listOpenCompletedReviewSnapshots()).toMatchObject([{ headSha: advancedHead, reviewState }]);
      expect(repositories.listOpenReviewRequests()).toEqual([]);
      expect(aborted).toBeTrue();
      expect(currentHeadReads).toBeGreaterThanOrEqual(1);
      expect(await runOneReview(repositories, runtime.executeReview)).toBeFalse();
      expect(launches).toBe(1);
    } finally {
      database.close();
    }
  });
}

for (const scenario of [
  "noncurrent",
  "closed",
  "prebaseline",
  "old_submission",
  "wrong_login",
  "commented",
  "baseline_failure",
  "current_lookup_failure",
] as const) {
  test(`production rejects unqualified advanced-head publication: ${scenario}`, async () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      repositories.upsertRepository(repository);
      const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
      const published = {
        ...submittedReview(91),
        commitId: "f".repeat(40),
        login: scenario === "wrong_login" ? "someone-else" : "reviewer",
        state: scenario === "commented" ? "COMMENTED" : "APPROVED",
        submittedAt: scenario === "old_submission" ? "2000-01-01T00:00:00.000Z" : new Date().toISOString(),
      };
      let launched = false;
      let currentReads = 0;
      const gateway = {
        verifyUser: async () => ({ login: "reviewer" }),
        getPullRequest: async () => {
          if (!launched) return pullRequest;
          currentReads += 1;
          if (scenario === "current_lookup_failure") throw new Error("current PR unavailable");
          return {
            ...pullRequest,
            state: scenario === "closed" ? "CLOSED" : "OPEN",
            headRefOid: scenario === "noncurrent" ? "e".repeat(40) : published.commitId,
          };
        },
        getCoherentPullRequestObservation: async () => ({ pullRequest, checks: [], description }),
        getPullRequestReviews: async () => {
          if (scenario === "baseline_failure") throw new Error("baseline unavailable");
          if (launched && scenario !== "old_submission") published.submittedAt = new Date().toISOString();
          return launched || scenario === "prebaseline" ? [published] : [];
        },
      } as unknown as GhGateway;
      const runtime = await createProductionReviewWorkerRuntime({
        config: { providers: { github: {} }, repositories: [repository] },
        repositories,
        environment: {
          PARANG_GITHUB_USER_TOKEN: "token",
          PARANG_WORKSPACE_ROOT: "/reviews",
          PARANG_GJC_AGENT_DIR: "/gjc-agent",
        },
        seams: {
          gateway,
          createWorktree: async () => ({ path: "/reviews/pr7", cleanup: async () => {} }),
          runReviewSession: async () => {
            launched = true;
            return { stdout: "", stderr: "" };
          },
        },
      });
      if (scenario === "closed") {
        expect(await runtime.executeReview(reviewJob(description))).toMatchObject({
          completion: { kind: "stale_request", code: "review_request_removed", retry: "none" },
        });
      } else {
        await expect(runtime.executeReview(reviewJob(description))).rejects.toThrow(
          scenario === "baseline_failure"
            ? "baseline unavailable"
            : scenario === "current_lookup_failure"
              ? "current PR unavailable"
              : "before submitting a formal review",
        );
      }
      expect(launched).toBe(scenario !== "baseline_failure");
      expect(repositories.listOpenCompletedReviewSnapshots()).toEqual([]);
      if (scenario === "baseline_failure") expect(currentReads).toBe(0);
    } finally {
      database.close();
    }
  });
}

test("production isolates a drifting PR from the remaining CI refresh batch", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
    const gateway = {
      verifyUser: async () => ({ login: "reviewer" }),
      getCoherentPullRequestObservation: async (input: { number: number }) => {
        if (input.number === 7) throw new CoherentPullRequestObservationError("expected_head_mismatch");
        return { pullRequest: { ...pullRequest, number: 8 }, checks: [], description };
      },
    } as unknown as GhGateway;
    const runtime = await createProductionControlRuntime({
      config: { providers: { github: {} }, repositories: [repository], gjc: { preset: "review-luna" } },
      repositories,
      environment: {
        PARANG_GITHUB_USER_TOKEN: "github-token",
        PARANG_WORKSPACE_ROOT: "/reviews",
        PARANG_GJC_AGENT_DIR: "/gjc-agent",
      },
      seams: { gateway },
    });

    const refreshed = await runtime.refreshCiBatch!(repository, [
      { pullRequestNumber: 7, headSha },
      { pullRequestNumber: 8, headSha },
    ]);
    expect(refreshed.get(`7:${headSha}`)).toBeUndefined();
    expect(refreshed.get(`8:${headSha}`)).toMatchObject({ pullRequestNumber: 8, headSha });
  } finally {
    database.close();
  }
});

for (const running of [false, true]) {
  for (const scenario of ["needs-human", "marked", "ordinary", "removed_request", "manual"] as const) {
    test(`production CI admission and execution agree for ${scenario} ${running ? "running" : "failed"} checks`, async () => {
      const database = new ParangDatabase(":memory:");
      try {
        const repositories = new Repositories(database);
        const configured = { ...repository, requirePassedCi: true };
        repositories.upsertRepository(configured);
        const requestedAt = new Date().toISOString();
        if (scenario !== "manual") {
          repositories.upsertReviewRequest({
            repositoryId: repository.id,
            pullRequestNumber: 7,
            headSha,
            source: "poll",
            requestedAt,
          });
        }
        const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
        const passed = { name: "CI", state: "success", bucket: "pass", link: null, running: false };
        const ignored = scenario === "needs-human" || scenario === "marked" || scenario === "removed_request";
        const adverse = {
          name: scenario === "needs-human" || scenario === "removed_request" ? "needs-human" : "contract",
          state: running ? "in_progress" : "failure",
          bucket: running ? "pending" : "fail",
          link: null,
          running,
          ...(scenario === "marked" ? { needsHuman: true } : {}),
        };
        let checks = scenario === "ordinary" ? [passed] : [passed, adverse];
        let assigned = scenario !== "manual";
        let worktrees = 0;
        let launches = 0;
        const gateway = {
          verifyUser: async () => ({ login: "reviewer" }),
          getPullRequest: async () => pullRequest,
          getCoherentPullRequestObservation: async () => ({ pullRequest, checks, description }),
          listReviewRequestedPullRequests: async () =>
            assigned ? [{ number: 7, headSha, baseSha, requestedReviewers: ["reviewer"] }] : [],
          getPullRequestReviewRequests: async () => [{ login: "reviewer", requestedAt }],
          getPullRequestReviews: async () =>
            launches === 0 ? [] : [{ ...submittedReview(91), submittedAt: new Date().toISOString() }],
        } as unknown as GhGateway;
        const runtime = await createProductionReviewWorkerRuntime({
          config: { providers: { github: {} }, repositories: [configured] },
          repositories,
          environment: {
            PARANG_GITHUB_USER_TOKEN: "github-token",
            PARANG_WORKSPACE_ROOT: "/reviews",
            PARANG_GJC_AGENT_DIR: "/gjc-agent",
          },
          seams: {
            gateway,
            createWorktree: async () => {
              worktrees += 1;
              return { path: "/reviews/pr7", cleanup: async () => {} };
            },
            runReviewSession: async () => {
              launches += 1;
              return { stdout: "", stderr: "" };
            },
          },
        });
        const control = await createProductionControlRuntime({
          config: { providers: { github: {} }, repositories: [configured] },
          repositories,
          environment: { PARANG_GITHUB_USER_TOKEN: "github-token" },
          seams: { gateway },
        });
        if (scenario !== "manual") {
          const admission = await control.refreshCi(configured, 7, headSha);
          expect(admission).toMatchObject({ status: "PASSED", running: false });
          expect(processCiObservation(repositories, admission!).job).toMatchObject({
            state: "QUEUED",
            requestAuthority: "assignment",
          });
        }

        // Ordinary CI may regress after admission; execution must still recheck it.
        checks = [passed, adverse];
        const expectedCi = {
          status: ignored ? "PASSED" : running ? "PENDING" : "FAILED",
          running: !ignored && running,
        };
        expect(await control.refreshCi(configured, 7, headSha)).toMatchObject(expectedCi);
        const batch = await control.refreshCiBatch!(configured, [{ pullRequestNumber: 7, headSha }]);
        expect(batch.get(`7:${headSha}`)).toMatchObject(expectedCi);
        if (scenario === "removed_request") assigned = false;

        let execution: Awaited<ReturnType<typeof runtime.executeReview>> | undefined;
        if (scenario === "manual") {
          execution = await runtime.executeReview(reviewJob(description));
        } else {
          expect(
            await runOneReview(repositories, async (job) => {
              execution = await runtime.executeReview(job);
              return execution;
            }),
          ).toBeTrue();
        }
        const shouldLaunch = scenario !== "ordinary" && scenario !== "removed_request";
        expect(worktrees).toBe(shouldLaunch ? 1 : 0);
        expect(launches).toBe(shouldLaunch ? 1 : 0);
        expect(execution).toMatchObject({
          completion: shouldLaunch
            ? { kind: "review_submitted", code: "gjc_formal_review_submitted", retry: "none" }
            : scenario === "removed_request"
              ? { kind: "review_request_removed", code: "request_not_active", retry: "none" }
              : running
                ? { kind: "ci_running", code: "ci_running", retry: "defer" }
                : { kind: "stale_request", code: "ci_not_authorized", retry: "none" },
        });
      } finally {
        database.close();
      }
    });
  }
}

for (const bucket of ["pending", "fail", "pass"] as const) {
  test(`batch CI ${bucket} admits and completes with the execution policy`, async () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      repositories.upsertRepository(repository);
      const preset = "prxy-cdx-eco";
      const requestedAt = new Date().toISOString();
      repositories.upsertReviewRequest({
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha,
        source: "poll",
        requestedAt,
      });
      const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
      const checks = [{ name: "CI", state: bucket, bucket, link: null, running: false }];
      let launched = 0;
      const gateway = {
        verifyUser: async () => ({ login: "reviewer" }),
        getPullRequest: async () => pullRequest,
        getCoherentPullRequestObservation: async () => ({ pullRequest, checks, description }),
        listReviewRequestedPullRequests: async () => [
          { number: 7, headSha, baseSha, requestedReviewers: ["reviewer"] },
        ],
        getPullRequestReviewRequests: async () => [{ login: "reviewer", requestedAt }],
        getPullRequestReviews: async () =>
          launched === 0
            ? []
            : [
                {
                  id: 91,
                  state: "APPROVED",
                  commitId: headSha,
                  login: "reviewer",
                  submittedAt: new Date().toISOString(),
                },
              ],
      } as unknown as GhGateway;
      const runtime = await createProductionReviewWorkerRuntime({
        config: { providers: { github: {} }, repositories: [repository], gjc: { preset } },
        repositories,
        environment: {
          PARANG_GITHUB_USER_TOKEN: "github-token",
          PARANG_WORKSPACE_ROOT: "/reviews",
          PARANG_GJC_AGENT_DIR: "/gjc-agent",
        },
        seams: {
          gateway,
          createWorktree: async () => ({ path: "/reviews/pr7", cleanup: async () => {} }),
          runReviewSession: async (input) => {
            expect(input.preset).toBe(preset);
            launched += 1;
            return { stdout: "", stderr: "" };
          },
        },
      });
      const control = await createProductionControlRuntime({
        config: { providers: { github: {} }, repositories: [repository] },
        repositories,
        environment: { PARANG_GITHUB_USER_TOKEN: "github-token" },
        seams: { gateway },
      });
      const batch = await control.refreshCiBatch!(repository, [{ pullRequestNumber: 7, headSha }]);
      const observation = batch.get(`7:${headSha}`)!;
      const single = await control.refreshCi(repository, 7, headSha);
      expect(observation.policyDigest).toBe(gjcReviewPolicyDigest());
      expect(observation.policyDigest).toBe(single?.policyDigest);
      expect(observation.policyDigest).not.toBe(reviewConfigId);
      expect(await control.discoverOpenPullRequests!(repository)).toMatchObject([
        { pullRequestNumber: 7, policyDigest: observation.policyDigest },
      ]);

      // Reproduce an already rejected job carrying the substituted repository
      // hash, then recover it via the same fresh observation as the daemon.
      const poisoned = processCiObservation(repositories, { ...observation, policyDigest: reviewConfigId }).job;
      expect(poisoned?.state).toBe("QUEUED");
      expect(await runOneReview(repositories, runtime.executeReview)).toBeTrue();
      expect(
        database.sqlite.query("SELECT state, completion_code FROM review_jobs WHERE id = ?").get(poisoned!.id),
      ).toMatchObject({
        state: "CANCELLED",
        completion_code: "controller_policy_changed",
      });
      expect(launched).toBe(0);

      const recovered = processCiObservation(repositories, observation).job;
      expect(recovered).toMatchObject({
        id: poisoned!.id,
        state: "QUEUED",
        policyDigest: gjcReviewPolicyDigest(),
      });
      expect(recovered?.evidenceEpoch).not.toBe(poisoned?.evidenceEpoch);
      expect(await runOneReview(repositories, runtime.executeReview)).toBeTrue();
      expect(
        database.sqlite.query("SELECT state, completion_code FROM review_jobs WHERE id = ?").get(poisoned!.id),
      ).toMatchObject({
        state: "COMPLETED",
        completion_code: "gjc_formal_review_submitted",
      });
      processCiObservation(repositories, observation).job;
      expect(await runOneReview(repositories, runtime.executeReview)).toBeFalse();
      expect(launched).toBe(1);
      expect(repositories.listOpenReviewRequests(repository.id)).toEqual([]);
      expect(repositories.dashboardStatus().cards).toMatchObject([
        { kind: "COMPLETED", reviewState: "APPROVED", headSha, completionSource: "REMOTE_VERIFIED" },
      ]);
      // Lagging discovery may still report the consumed assignment. Neither
      // new CI evidence nor that old request can authorize another review.
      repositories.upsertReviewRequest({
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha,
        source: "poll",
        requestedAt,
      });
      for (const status of ["PENDING", "FAILED", "PASSED"] as const) {
        processCiObservation(repositories, { ...observation, status, ciFingerprint: "f".repeat(64) }).job;
        expect(repositories.claimNextReviewJob()).toBeNull();
      }
      // Simulate the already-corrupted rows seen in production, including a
      // duplicate queued by an old daemon. Claim must never promote it.
      database.sqlite.query("UPDATE review_jobs SET state = 'QUEUED' WHERE id = ?").run(poisoned!.id);
      expect(repositories.claimNextReviewJob()).toBeNull();
      database.sqlite
        .query("UPDATE review_jobs SET state = 'CANCELLED', completion_code = 'request_not_active' WHERE id = ?")
        .run(poisoned!.id);
      const completed = repositories.listOpenCompletedReviewSnapshots()[0]!;
      repositories.recordCompletedReviewSnapshot(completed);
      expect(
        database.sqlite.query("SELECT state,completion_code FROM review_jobs WHERE id = ?").get(poisoned!.id),
      ).toEqual({ state: "COMPLETED", completion_code: "gjc_formal_review_submitted" });
      expect(repositories.dashboardStatus().cards).toMatchObject([{ kind: "COMPLETED", reviewState: "APPROVED" }]);

      const nextRequest = new Date(Date.parse(completed.submittedAt!) + 1_000).toISOString();
      repositories.upsertReviewRequest({
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha,
        source: "poll",
        requestedAt: nextRequest,
      });
      expect(processCiObservation(repositories, { ...observation, reviewRequestAt: nextRequest }).job?.state).toBe(
        "QUEUED",
      );
      // Late discovery of the older review cannot consume a fresh request.
      repositories.recordCompletedReviewSnapshot(completed);
      expect(repositories.listOpenReviewRequests(repository.id)).toHaveLength(1);
      expect(repositories.claimNextReviewJob()).toMatchObject({ state: "RUNNING", requestEpoch: nextRequest });
    } finally {
      database.close();
    }
  });
}
