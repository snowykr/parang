import { expect, setSystemTime, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { policyReviewConfigId } from "../src/cli/policy-identity.js";
import { canonicalizeJson, sha256Hex } from "../src/contracts/canonical.js";
import type { GhGateway } from "../src/github-user/gh-gateway.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import type { CommandRunner } from "../src/github-user/types.js";
import { nativeAnalysisDigest, parseNativeReviewAnalysis } from "../src/review/analysis.js";
import { gjcReviewPolicyDigest } from "../src/runtime/gjc-review-session.js";
import {
  acquireNativeFileLock,
  NativeFileLockUnavailableError,
  UndrainedCommandError,
} from "../src/runtime/native-child-process.js";
import { createProductionReviewWorkerRuntime } from "../src/runtime/production.js";
import { bunCommandRunner } from "../src/runtime/production-command.js";
import { prepareRemoteReviewEvidence, type RemoteReviewCompute } from "../src/runtime/remote-review-compute.js";
import { releaseRepositoryEvidence, repositoryCacheDirectoryName } from "../src/runtime/repository-object-cache.js";
import { reviewAgentResultDigest } from "../src/runtime/review-agent-protocol.js";
import { runReviewObjectGit } from "../src/runtime/review-object-transfer.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import { reconcileExpiredLeases } from "../src/workers/reconciler.js";
import { runOneReview } from "../src/workers/scheduler.js";

const executionMs = 5 * 60_000;
const preparationMs = 15 * 60_000;
const retryDelays = [30_000, 60_000, 120_000] as const;
const descriptorDigest = "d".repeat(64);
const unresolvedDrainEvent = "review.controller_preparation_drain_unresolved";
const iso = (at: number) => new Date(at).toISOString();

function readyRemote(repositories: Repositories, priority = 10, laneLimit = 1) {
  const store = repositories.computeEnvironments;
  store.confirmLocal(store.get("local")!.revision, { laneLimit: 0, resumeAdmission: true });
  const pending = store.add({
    label: `Preparation fixture ${priority}`,
    priority,
    laneLimit,
    connection: { host: "worker" },
  });
  const encoded = Buffer.concat([Buffer.from("0000000b7373682d6564323535313900000020", "hex"), Buffer.alloc(32, 1)]);
  const hostKey = {
    publicKey: `ssh-ed25519 ${encoded.toString("base64")}`,
    fingerprint: `SHA256:${createHash("sha256").update(encoded).digest("base64").replace(/=+$/, "")}`,
  };
  expect(store.recordHostKeyCandidate(pending.id, pending.revision, hostKey)).toBeTrue();
  const remote = store.approveHostKey(pending.id, pending.revision, hostKey.fingerprint);
  const agentId = `agent-${priority}`;
  const agentIncarnation = `boot-${priority}`;
  expect(
    store.recordObservation(remote.id, {
      configurationRevision: remote.revision,
      status: "ready",
      ready: true,
      compatible: true,
      reconciled: true,
      agentId,
      agentIncarnation,
      heartbeatAt: iso(Date.now()),
      expiresAt: iso(Date.now() + 2 * 60 * 60_000),
    }),
  ).toBeTrue();
  return { environmentId: remote.id, agentId, agentIncarnation, descriptorDigest };
}

function repository(repositories: Repositories, name: string) {
  const settings = {
    id: name,
    provider: "github" as const,
    externalId: `acme/${name}`,
    owner: "acme",
    name,
    defaultBranch: "main",
    enabled: true,
    requirePassedCi: false,
  };
  const configured = {
    ...settings,
    githubHost: "github.com",
    reviewConfigId: policyReviewConfigId(settings, "github.com"),
    policyDigest: gjcReviewPolicyDigest(),
  };
  repositories.upsertRepository(configured);
  return configured;
}

function queue(
  repositories: Repositories,
  configured: ReturnType<typeof repository>,
  number: number,
  headSha: string,
  baseSha: string,
  priority = 0,
) {
  const pullRequest = {
    number,
    headRefOid: headSha,
    baseRefOid: baseSha,
    baseRefName: "main",
    title: `Review ${number}`,
    body: "Preparation lease fixture",
    authorLogin: "contributor",
    requestedReviewers: ["reviewer"],
    state: "OPEN" as const,
    isDraft: false,
    mergeable: "MERGEABLE" as const,
  };
  const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
  const identity = {
    baseSha,
    reviewConfigId: configured.reviewConfigId,
    policyDigest: configured.policyDigest,
    observedDescriptionDigest: description.observedDescriptionDigest,
    projectionDigest: description.projection.projectionDigest,
  };
  repositories.insertOrGetReviewDescriptionSnapshot({
    repositoryId: configured.id,
    pullRequestNumber: number,
    headSha,
    ...identity,
    projection: description.projection,
  });
  repositories.recordCiSnapshot(configured.id, number, headSha, "PASSED");
  const job = repositories.enqueueReviewForPassedHead(
    configured.id,
    number,
    headSha,
    identity,
    undefined,
    true,
    priority,
    "manual",
  );
  if (!job) throw new Error(`Expected queued fixture PR ${number}`);
  return { job, pullRequest, description };
}

function jobState(database: ParangDatabase, id: string) {
  return database.sqlite
    .query<
      {
        state: string;
        completion_code: string | null;
        retry_not_before: string | null;
        lease_expires_at: string | null;
      },
      [string]
    >("SELECT state, completion_code, retry_not_before, lease_expires_at FROM review_jobs WHERE id=?")
    .get(id);
}

function observation(database: ParangDatabase, id: string) {
  return database.sqlite.query("SELECT * FROM compute_environment_observations WHERE environment_id=?").get(id);
}

function failedNotifications(database: ParangDatabase) {
  return database.sqlite
    .query("SELECT json_extract(payload_json, '$.code') AS code FROM outbox WHERE topic='review.failed'")
    .all();
}

function faultCount(database: ParangDatabase) {
  return database.sqlite
    .query("SELECT count(*) AS count FROM review_runs WHERE outcome_code='compute_environment_fault'")
    .get();
}

function runCodes(database: ParangDatabase, jobId: string) {
  return database.sqlite
    .query<{ outcome_code: string }, [string]>("SELECT outcome_code FROM review_runs WHERE job_id=? ORDER BY attempt")
    .all(jobId)
    .map(({ outcome_code }) => outcome_code);
}

async function source(root: string, name: string, count: number) {
  const directory = join(root, `${name}.git`);
  const git = async (...args: string[]) => {
    const result = await bunCommandRunner({
      command: "git",
      args,
      cwd: root,
      env: {
        PATH: process.env.PATH,
        GIT_DIR: directory,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_AUTHOR_NAME: "Fixture",
        GIT_COMMITTER_NAME: "Fixture",
        GIT_AUTHOR_EMAIL: "fixture@example.invalid",
        GIT_COMMITTER_EMAIL: "fixture@example.invalid",
      },
    });
    if (result.exitCode !== 0) throw new Error(`Fixture git ${args[0]} failed: ${result.stderr}`);
    return result.stdout.trim();
  };
  await git("init", "--bare", "--quiet", "--initial-branch=main", directory);
  const tree = await git("write-tree");
  const base = await git("commit-tree", tree, "-m", `${name} base`);
  await git("update-ref", "refs/heads/main", base);
  const heads: string[] = [];
  for (let i = 1; i <= count; i++) {
    const head = await git("commit-tree", tree, "-p", base, "-m", `${name} head ${i}`);
    await git("update-ref", `refs/heads/pr-${i}`, head);
    heads.push(head);
  }
  return { directory, base, heads };
}

function analysisOutput(headSha: string, baseSha: string): string {
  return JSON.stringify({
    schemaVersion: 1,
    headSha,
    baseSha,
    verdict: "APPROVED",
    summary: "No blocking findings.",
    findings: [],
    verification: ["Inspected immutable source."],
    limitations: [],
    axes: Object.fromEntries(
      ["A1", "A2", "A3", "A4", "A5"].map((axis) => [axis, { verdict: "APPROVED", coverage: "Reviewed." }]),
    ),
  });
}

function stall(kind: "cold" | "warm") {
  return { kind, reached: Promise.withResolvers<string>(), release: undefined as Promise<() => void> | undefined };
}

test("three cold-fetch and warm retain-lock expiries do not strand eight same-repository heads or block a ninth", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "parang-preparation-")));
  const path = join(root, "controller.sqlite");
  const database = new ParangDatabase(path);
  const observerDatabase = new ParangDatabase(path);
  let clock = Date.now();
  setSystemTime(clock);
  let pending: Promise<boolean> | undefined;
  let activeStall: ReturnType<typeof stall> | undefined;
  let runtime: Awaited<ReturnType<typeof createProductionReviewWorkerRuntime>> | undefined;
  const logger = spyOn(console, "error");
  const stagesFor = (attemptId: string) =>
    logger.mock.calls.flatMap(([line]) => {
      if (typeof line !== "string" || !line.includes('"message":"controller review preparation"')) return [];
      const { fields } = JSON.parse(line) as {
        fields: { attemptId: string; jobId: string; stage: string; remainingMs: number };
      };
      return fields.attemptId === attemptId ? [fields] : [];
    });
  try {
    const repositories = new Repositories(database, { notifyReviewFailures: true });
    const observer = new Repositories(observerDatabase, { notifyReviewFailures: true });
    const store = repositories.computeEnvironments;
    const remote = readyRemote(repositories, 10, 9);
    const initialObservation = observation(database, remote.environmentId);
    const busy = repository(repositories, "busy");
    const independent = repository(repositories, "independent");
    const busySource = await source(root, busy.name, 8);
    const independentSource = await source(root, independent.name, 1);
    const reviews = [
      ...busySource.heads.map((head, i) => queue(repositories, busy, i + 1, head, busySource.base, i === 0 ? 100 : 10)),
      queue(repositories, independent, 9, independentSource.heads[0]!, independentSource.base),
    ];
    const blocked = reviews[0]!.job;
    const starts: string[] = [];
    const posts: number[] = [];
    let stalledFetchRef: string | undefined;
    const workspace = join(root, "workspace");
    const busyCache = join(workspace, repositoryCacheDirectoryName, "github.com", "acme", "busy.git");
    const busyLock = join(busyCache, "..", "busy.lock");
    const runner: CommandRunner = async (request) => {
      const gitDir = request.env.GIT_DIR ?? "";
      const args = request.args;
      const busyGit = gitDir === busyCache || gitDir === `${busyCache}.new`;
      if (args[0] === "fetch" && busyGit && activeStall?.kind === "cold") {
        stalledFetchRef = args.at(-1);
        const claim = store
          .listReservations()
          .find((reservation) => reservation.jobId === blocked.id && reservation.state === "RESERVED");
        if (!claim || !request.signal) throw new Error("Cold fetch must own a cancellable preparation claim");
        activeStall.reached.resolve(claim.claimToken);
        const signal = request.signal;
        if (!signal.aborted)
          await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
        signal.throwIfAborted();
      }
      return bunCommandRunner({
        ...request,
        args:
          args[0] === "remote" && args[1] === "add"
            ? [...args.slice(0, 3), busyGit ? busySource.directory : independentSource.directory]
            : args,
      });
    };
    const compute: RemoteReviewCompute = {
      execute: async (input) => {
        expect(input.environmentId).toBe(remote.environmentId);
        expect(input.source.graph).toEqual({
          headSha: input.headSha,
          baseSha: input.baseSha,
          mergeBaseSha: input.baseSha,
        });
        expect(input.executionTimeoutMs).toBe(executionMs);
        input.onPreparationStage?.("descriptor");
        expect(store.transitionReservation(input.attemptId, "RESERVED", "DISPATCHING", remote)).toBeTrue();
        expect(jobState(database, input.jobId)?.lease_expires_at).toBe(iso(Date.now() + executionMs));
        input.onPreparationDispatched?.(Date.now() + executionMs);
        expect(store.transitionReservation(input.attemptId, "DISPATCHING", "RUNNING")).toBeTrue();
        input.onExecutionAdmitted?.(Date.now() + executionMs);
        starts.push(input.headSha);
        const stdout = analysisOutput(input.headSha, input.baseSha);
        const result = {
          category: "analysis_completed" as const,
          analysis: stdout,
          diagnostic: "controlled remote drained",
          sourceDigest: sha256Hex(canonicalizeJson({ ...input.source.graph })),
          synthesisDigest: nativeAnalysisDigest(parseNativeReviewAnalysis(stdout, input.headSha, input.baseSha)),
        };
        return {
          kind: "analysis_completed",
          stdout,
          result,
          delivery: { ...remote, attemptId: input.attemptId, resultDigest: reviewAgentResultDigest(result) },
        };
      },
      acknowledge: async (delivery) => {
        expect(repositories.readAcceptedComputeResult(delivery.attemptId)).toMatchObject({
          resultDigest: delivery.resultDigest,
        });
        expect(
          store.recordReservationDrain(delivery.attemptId, { ...remote, evidence: "supervisor_drained" }),
        ).toBeTrue();
      },
      reject: async () => {
        throw new Error("Fixture returned valid exact-head analysis");
      },
      waitForAttemptPreparation: async () => {}, // No fixture transport source writers.
    };
    const gateway: GhGateway = {
      verifyUser: async () => ({ id: "101", login: "reviewer" }),
      getPullRequest: async ({ number }) => reviews[number - 1]!.pullRequest,
      getCoherentPullRequestObservation: async ({ number }) => {
        const { pullRequest, description } = reviews[number - 1]!;
        return { pullRequest, description, checks: [] };
      },
      getPullRequestChecks: async () => [],
      getPullRequestReviews: async () => [],
      run: async (args, stdin) => {
        if (!args.includes("POST")) return { exitCode: 0, stdout: "[]", stderr: "" };
        const number = Number(args[1]?.match(/^repos\/acme\/(?:busy|independent)\/pulls\/(\d+)\/reviews$/)?.[1]);
        const { commit_id, event } = JSON.parse(String(stdin));
        expect(commit_id).toBe(reviews[number - 1]?.job.headSha);
        expect(event).toBe("APPROVE");
        posts.push(number);
        return {
          exitCode: 0,
          stdout: JSON.stringify({ id: number, commit_id, state: "APPROVED", submitted_at: iso(Date.now()) }),
          stderr: "",
        };
      },
    };
    const worker = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} }, gjc: { preset: "controlled-provider" } },
      repositories,
      runner,
      remoteReviewCompute: compute,
      environment: { PARANG_GITHUB_USER_TOKEN: "fixture-token", PARANG_WORKSPACE_ROOT: workspace },
      seams: {
        gateway,
        reviewSessionTimeoutMs: executionMs,
        prepareRemoteEvidence: (input) =>
          prepareRemoteReviewEvidence({
            ...input,
            onPreparationStage: (stage) => {
              input.onPreparationStage?.(stage);
              if (stage === "retain_lock_wait" && input.repository.name === busy.name && activeStall?.kind === "warm") {
                // The nonblocking flock syscall runs before the lock helper first yields.
                const current = activeStall;
                current.release = acquireNativeFileLock(busyLock, 0, { closeOnExec: true });
                void current.release.then(() => current.reached.resolve(input.attemptId), current.reached.reject);
              }
            },
          }),
      },
    });
    runtime = worker;
    const work = () => runOneReview(repositories, worker.executeReview);
    const advance = (ms: number) => {
      clock += ms;
      setSystemTime(clock);
    };

    for (const [index, delay] of retryDelays.entries()) {
      activeStall = stall(index === 0 ? "cold" : "warm");
      const current = activeStall;
      pending = work();
      const token = await Promise.race([
        current.reached.promise,
        pending.then(() => {
          throw new Error(`Preparation settled before reaching ${current.kind} stall`);
        }),
      ]);
      const claim = store.listReservations().find((reservation) => reservation.claimToken === token);
      expect(claim).toMatchObject({ jobId: blocked.id, state: "RESERVED", descriptorDigest: null, startedAt: null });
      expect(jobState(database, blocked.id)?.lease_expires_at).toBe(iso(clock + preparationMs));
      if (index === 0) {
        expect(stalledFetchRef).toBe(`+${blocked.headSha}:refs/parang/head`);
        // The other seven busy heads have higher priority than PR 9. Passing them
        // proves real SQLite admission skipped the busy repository, not a full host.
        expect(await work()).toBeTrue();
        expect(posts).toEqual([9]);
        expect(starts).toEqual([reviews[8]!.job.headSha]);
        expect(store.get(remote.environmentId)?.availableLanes).toBe(8);
        expect(observer.claimNextReviewJob()).toBeNull();
        expect(
          observerDatabase.sqlite
            .query(
              "SELECT state, count(*) AS count FROM review_jobs WHERE repository_id='busy' GROUP BY state ORDER BY state",
            )
            .all(),
        ).toEqual([
          { state: "QUEUED", count: 7 },
          { state: "RUNNING", count: 1 },
        ]);
      } else {
        expect(await runReviewObjectGit(busyCache, "rev-parse", "refs/parang/head", "refs/parang/base")).toBe(
          `${blocked.headSha}\n${blocked.baseSha}`,
        );
      }
      expect(stagesFor(token).map(({ stage }) => stage)).toEqual([
        "claim",
        "admission",
        "github_identity_or_pr",
        "github_snapshot",
        "populate_lock_wait",
        "populate_lock_acquired",
        "fetch",
        ...(index === 0 ? [] : ["verify_cache", "retain_lock_wait"]),
      ]);
      for (const event of stagesFor(token))
        expect(event).toMatchObject({ jobId: blocked.id, remainingMs: preparationMs });
      advance(executionMs + 1);
      expect(reconcileExpiredLeases({ repositories: observer }).recoveredReviewJobs).toBe(0);
      expect(observer.hasLiveReviewClaim(blocked.id, token)).toBeTrue();
      expect(posts).toEqual([9]);
      advance(preparationMs - executionMs - 1);
      expect(store.transitionReservation(token, "RESERVED", "DISPATCHING", remote)).toBeFalse();
      expect(reconcileExpiredLeases({ repositories: observer }).recoveredReviewJobs).toBe(1);
      expect(reconcileExpiredLeases({ repositories: observer }).recoveredReviewJobs).toBe(0);
      expect(jobState(database, blocked.id)).toMatchObject({
        state: "QUEUED",
        completion_code: "controller_preparation_timeout",
        retry_not_before: iso(clock + delay),
      });
      expect(store.listReservations().find((reservation) => reservation.claimToken === token)).toMatchObject({
        state: "RELEASED",
        descriptorDigest: null,
        startedAt: null,
        attemptHeartbeatAt: null,
      });
      expect(store.transitionReservation(token, "RESERVED", "DISPATCHING", remote)).toBeFalse();
      // Deliver the revocation the worker heartbeat timer would observe, without making the regression wait on wall time.
      worker.abortReviewJob?.(token, "review lease expired");
      expect(await pending).toBeTrue();
      pending = undefined;
      if (current.release) (await current.release)();
      activeStall = undefined;
      expect(stagesFor(token).at(-1)).toMatchObject({ stage: "claim_cancelled", remainingMs: 0 });
      expect(stagesFor(token).map(({ stage }) => stage)).not.toContain("descriptor");
      expect(faultCount(database)).toEqual({ count: 0 });
      expect(store.get(remote.environmentId)?.status).toBe("ready");
      expect(observation(database, remote.environmentId)).toEqual(initialObservation);
      expect(failedNotifications(database)).toEqual([]);
      expect(posts).toEqual([9]);
      expect(starts).toEqual([reviews[8]!.job.headSha]);
      advance(delay);
      if (index === 0) {
        // Populate and verify the exact head independently. Later attempts stall
        // at retention, not an empty cache or a fetch that never delivered objects.
        const warm = await prepareRemoteReviewEvidence({
          workspaceRoot: workspace,
          repository: busy,
          pullRequestNumber: 1,
          attemptId: "prime-warm-head",
          headSha: blocked.headSha,
          baseSha: blocked.baseSha,
          credential: { kind: "github_user", token: "fixture-token" },
          runner,
          signal: new AbortController().signal,
        });
        expect(warm.graph).toMatchObject({ headSha: blocked.headSha, baseSha: blocked.baseSha });
        await releaseRepositoryEvidence({
          workspaceRoot: workspace,
          host: "github.com",
          repository: busy,
          attemptId: warm.attemptId,
          generationId: warm.generationId,
        });
      }
    }

    // A fourth attempt can wait past the entire old execution budget and
    // still dispatch with a full, fresh runtime deadline when the lock opens.
    const recovered = stall("warm");
    activeStall = recovered;
    pending = work();
    const recoveredToken = await Promise.race([
      recovered.reached.promise,
      pending.then(() => {
        throw new Error("Recovered attempt did not wait for retention");
      }),
    ]);
    advance(executionMs + 1);
    expect(observer.hasLiveReviewClaim(blocked.id, recoveredToken)).toBeTrue();
    expect(starts).toEqual([reviews[8]!.job.headSha]);
    (await recovered.release!)();
    expect(await pending).toBeTrue();
    pending = undefined;
    activeStall = undefined;
    expect(stagesFor(recoveredToken).at(-1)).toMatchObject({
      stage: "descriptor",
      remainingMs: preparationMs - executionMs - 1,
    });
    for (let remaining = busySource.heads.length - 1; remaining > 0; remaining--) expect(await work()).toBeTrue();
    expect(await work()).toBeFalse();
    expect(posts).toEqual([9, 1, 2, 3, 4, 5, 6, 7, 8]);
    expect(
      database.sqlite.query("SELECT count(*) AS count FROM action_reservations WHERE state='CONFIRMED'").get(),
    ).toEqual({ count: 9 });
    expect(starts).toEqual([reviews[8]!.job.headSha, ...busySource.heads]);
    for (const { job } of reviews)
      expect(jobState(database, job.id)).toMatchObject({
        state: "COMPLETED",
        completion_code: "completed_publication",
      });
    expect(runCodes(database, blocked.id)).toEqual([
      ...retryDelays.map(() => "controller_preparation_timeout"),
      "publication_confirmed",
    ]);
    expect(faultCount(database)).toEqual({ count: 0 });
    expect(store.get(remote.environmentId)).toMatchObject({ status: "ready", availableLanes: 9 });
    expect(observation(database, remote.environmentId)).toEqual(initialObservation);
  } finally {
    await runtime?.stopReviewRuntime?.();
    if (activeStall?.release) (await activeStall.release.catch(() => undefined))?.();
    await pending?.catch(() => {});
    logger.mockRestore();
    setSystemTime();
    observerDatabase.close();
    database.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test.each([
  "expiry",
  "explicit failure",
] as const)("permanent controller preparation %s is separately bounded", (mode) => {
  const database = new ParangDatabase(":memory:");
  let clock = Date.now();
  setSystemTime(clock);
  try {
    const repositories = new Repositories(database, { notifyReviewFailures: true });
    const remote = readyRemote(repositories);
    const store = repositories.computeEnvironments;
    const initial = observation(database, remote.environmentId);
    const { job } = queue(repositories, repository(repositories, "blocked"), 1, "a".repeat(40), "b".repeat(40));
    const code = mode === "expiry" ? "controller_preparation_timeout" : "controller_preparation_failed";
    let epoch: string | undefined;
    for (let index = 0; index <= retryDelays.length; index++) {
      const claimed = repositories.claimNextReviewJob();
      if (!claimed?.claimToken) throw new Error("Expected a preparation retry after backoff");
      const token = claimed.claimToken;
      epoch ??= claimed.evidenceEpoch;
      expect(claimed).toMatchObject({ id: job.id, evidenceEpoch: epoch });
      expect(repositories.retryReviewEnvironmentFailure(job.id, token)).toBeFalse();
      if (mode === "expiry") {
        clock += preparationMs;
        setSystemTime(clock);
        expect(reconcileExpiredLeases({ repositories }).recoveredReviewJobs).toBe(1);
      } else {
        expect(repositories.retryReviewPreparationFailure(job.id, token)).toBeTrue();
      }
      expect(repositories.retryReviewPreparationFailure(job.id, token)).toBeFalse();
      if (mode === "explicit failure") {
        expect(repositories.failReviewPreparationDrainUnresolved(job.id, token)).toBeFalse();
        expect(
          database.sqlite.query("SELECT subject FROM audit_log WHERE event_type=?").all(unresolvedDrainEvent),
        ).toEqual([]);
      }
      expect(store.transitionReservation(token, "RESERVED", "DISPATCHING", remote)).toBeFalse();
      expect(store.listReservations().find((reservation) => reservation.claimToken === token)).toMatchObject({
        state: "RELEASED",
        descriptorDigest: null,
        startedAt: null,
        attemptHeartbeatAt: null,
      });
      const delay = retryDelays[index];
      if (delay === undefined) {
        expect(jobState(database, job.id)).toMatchObject({
          state: "FAILED",
          completion_code: code,
          retry_not_before: null,
        });
      } else {
        expect(jobState(database, job.id)).toMatchObject({
          state: "QUEUED",
          completion_code: code,
          retry_not_before: iso(clock + delay),
        });
        clock += delay - 1;
        setSystemTime(clock);
        expect(repositories.claimNextReviewJob()).toBeNull();
        setSystemTime(++clock);
      }
      expect(store.get(remote.environmentId)).toMatchObject({ status: "ready", availableLanes: 1 });
      expect(observation(database, remote.environmentId)).toEqual(initial);
      expect(failedNotifications(database)).toEqual(delay === undefined ? [{ code }] : []);
    }
    clock += preparationMs;
    setSystemTime(clock);
    expect(repositories.claimNextReviewJob()).toBeNull();
    expect(runCodes(database, job.id)).toEqual(Array(4).fill(code));
    expect(faultCount(database)).toEqual({ count: 0 });
  } finally {
    setSystemTime();
    database.close();
  }
});

test.each([
  "retry with successor",
  "fourth expiry",
] as const)("late unresolved native drain after preparation reaper wins: %s", async (mode) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "parang-late-preparation-drain-")));
  const path = join(root, "controller.sqlite");
  const database = new ParangDatabase(path);
  const observerDatabase = new ParangDatabase(path);
  const worker = new Repositories(database, { notifyReviewFailures: true });
  const reaper = new Repositories(observerDatabase, { notifyReviewFailures: true });
  const fetching = Promise.withResolvers<void>();
  const reportDrain = Promise.withResolvers<void>();
  const advance = (ms: number) => setSystemTime(Date.now() + ms);
  let runtime: Awaited<ReturnType<typeof createProductionReviewWorkerRuntime>> | undefined;
  let pending: Promise<boolean> | undefined;
  const logger = spyOn(console, "error").mockImplementation(() => undefined);
  setSystemTime(Date.now());
  try {
    const remote = readyRemote(worker);
    const configured = repository(worker, "blocked");
    const { job, pullRequest, description } = queue(worker, configured, 1, "a".repeat(40), "b".repeat(40));
    if (mode === "fourth expiry") {
      for (const delay of retryDelays) {
        expect(worker.claimNextReviewJob()).toMatchObject({ id: job.id });
        advance(preparationMs);
        expect(reconcileExpiredLeases({ repositories: reaper }).recoveredReviewJobs).toBe(1);
        advance(delay);
      }
    }
    const gateway: GhGateway = {
      verifyUser: async () => ({ id: "101", login: "reviewer" }),
      getPullRequest: async () => pullRequest,
      getCoherentPullRequestObservation: async () => ({ pullRequest, description, checks: [] }),
      getPullRequestChecks: async () => [],
      getPullRequestReviews: async () => [],
      run: async () => {
        throw new Error("No review publication expected");
      },
    };
    const workspace = join(root, "workspace");
    const cacheLock = join(workspace, repositoryCacheDirectoryName, "github.com", "acme", "blocked.lock");
    const remoteExecute = async () => {
      throw new Error("No remote dispatch expected");
    };
    runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} } },
      repositories: worker,
      runner: async (request) => {
        if (request.args[0] !== "fetch") return bunCommandRunner(request);
        fetching.resolve();
        await reportDrain.promise;
        throw new UndrainedCommandError("native command details include late-drain-fixture-secret");
      },
      remoteReviewCompute: {
        execute: remoteExecute,
        acknowledge: remoteExecute,
        reject: remoteExecute,
        waitForAttemptPreparation: remoteExecute,
      },
      environment: { PARANG_GITHUB_USER_TOKEN: "fixture-token", PARANG_WORKSPACE_ROOT: workspace },
      seams: { gateway },
    });
    pending = runOneReview(worker, runtime.executeReview);
    await Promise.race([
      fetching.promise,
      pending.then(() => {
        throw new Error("Preparation settled before entering the cache writer");
      }),
    ]);
    const reservation = worker.computeEnvironments.listReservations().find((row) => row.state === "RESERVED");
    if (!reservation) throw new Error("Expected an active preparation reservation");
    const attemptId = reservation.claimToken;
    advance(preparationMs);
    expect(reconcileExpiredLeases({ repositories: reaper }).recoveredReviewJobs).toBe(1);
    expect(jobState(observerDatabase, job.id)).toMatchObject({
      state: mode === "fourth expiry" ? "FAILED" : "QUEUED",
      completion_code: "controller_preparation_timeout",
    });
    const diagnostics = () =>
      observerDatabase.sqlite
        .query("SELECT * FROM audit_log WHERE event_type=? ORDER BY subject")
        .all(unresolvedDrainEvent);
    expect(worker.failReviewPreparationDrainUnresolved("different-job", attemptId)).toBeFalse();
    expect(diagnostics()).toEqual([]);
    if (mode === "retry with successor") {
      advance(retryDelays[0]);
      const successor = reaper.claimNextReviewJob();
      expect(successor).toMatchObject({ id: job.id, claimToken: expect.any(String) });
      expect(successor?.claimToken).not.toBe(attemptId);
    }
    const settled = () => ({
      job: observerDatabase.sqlite.query("SELECT * FROM review_jobs WHERE id=?").get(job.id),
      runs: observerDatabase.sqlite.query("SELECT * FROM review_runs WHERE job_id=? ORDER BY attempt").all(job.id),
      reservations: observerDatabase.sqlite
        .query("SELECT * FROM compute_environment_reservations WHERE job_id=? ORDER BY claim_token")
        .all(job.id),
      observation: observation(observerDatabase, remote.environmentId),
      notifications: observerDatabase.sqlite.query("SELECT * FROM outbox WHERE topic='review.failed'").all(),
    });
    const before = settled();
    runtime.abortReviewJob?.(attemptId, "review lease expired");
    reportDrain.resolve();
    expect(await pending).toBeTrue();
    const verifyLockStillHeld = () =>
      expect(
        acquireNativeFileLock(cacheLock, 0, { create: false }).then((release) => release()),
      ).rejects.toBeInstanceOf(NativeFileLockUnavailableError);
    await verifyLockStillHeld();
    expect(settled()).toEqual(before);
    const recordedAt = iso(Date.now());
    expect(diagnostics()).toEqual([
      {
        id: expect.any(String),
        repository_id: configured.id,
        subject: attemptId,
        event_type: unresolvedDrainEvent,
        detail_json: canonicalizeJson({ code: "controller_preparation_drain_unresolved", jobId: job.id }),
        created_at: recordedAt,
        reconciliation_key: `${unresolvedDrainEvent}:${attemptId}`,
      },
    ]);
    const recorded = diagnostics();
    advance(1);
    expect(worker.failReviewPreparationDrainUnresolved(job.id, attemptId)).toBeFalse();
    expect(diagnostics()).toEqual(recorded);
    expect(settled()).toEqual(before);
    await verifyLockStillHeld();
  } finally {
    reportDrain.resolve();
    await pending?.catch(() => {});
    await runtime?.stopReviewRuntime?.();
    logger.mockRestore();
    setSystemTime();
    observerDatabase.close();
    database.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test("a cache quarantined by an unresolved drain defers later same-repository jobs without spending their budget", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "parang-cache-held-")));
  const path = join(root, "controller.sqlite");
  const database = new ParangDatabase(path);
  const worker = new Repositories(database, { notifyReviewFailures: true });
  let clock = Date.now();
  setSystemTime(clock);
  const advance = (ms: number) => {
    clock += ms;
    setSystemTime(clock);
  };
  let runtime: Awaited<ReturnType<typeof createProductionReviewWorkerRuntime>> | undefined;
  const logger = spyOn(console, "error").mockImplementation(() => undefined);
  try {
    const remote = readyRemote(worker);
    const held = repository(worker, "held");
    const independent = repository(worker, "independent");
    const heldSource = await source(root, held.name, 2);
    const independentSource = await source(root, independent.name, 1);
    const owner = queue(worker, held, 1, heldSource.heads[0]!, heldSource.base);
    const later = queue(worker, held, 2, heldSource.heads[1]!, heldSource.base);
    const unrelated = queue(worker, independent, 3, independentSource.heads[0]!, independentSource.base);
    const fixtures = new Map(
      [owner, later, unrelated].map(({ job, pullRequest, description }) => [
        job.pullRequestNumber,
        { pullRequest, description },
      ]),
    );
    const workspace = join(root, "workspace");
    const heldCache = join(workspace, repositoryCacheDirectoryName, "github.com", "acme", `${held.name}.git`);
    const heldLock = join(heldCache, "..", `${held.name}.lock`);
    let drainArmed = true;
    const starts: string[] = [];
    const runner: CommandRunner = async (request) => {
      const gitDir = request.env.GIT_DIR ?? "";
      if (drainArmed && gitDir === heldCache && request.args[0] === "fetch")
        throw new UndrainedCommandError("fixture native writer details");
      return bunCommandRunner({
        ...request,
        args:
          request.args[0] === "remote" && request.args[1] === "add"
            ? [
                ...request.args.slice(0, 3),
                gitDir.includes(`${held.name}.git`) ? heldSource.directory : independentSource.directory,
              ]
            : request.args,
      });
    };
    const compute: RemoteReviewCompute = {
      execute: async (input) => {
        expect(input.environmentId).toBe(remote.environmentId);
        input.onPreparationStage?.("descriptor");
        expect(
          worker.computeEnvironments.transitionReservation(input.attemptId, "RESERVED", "DISPATCHING", remote),
        ).toBeTrue();
        input.onPreparationDispatched?.(Date.now() + executionMs);
        expect(worker.computeEnvironments.transitionReservation(input.attemptId, "DISPATCHING", "RUNNING")).toBeTrue();
        input.onExecutionAdmitted?.(Date.now() + executionMs);
        starts.push(input.headSha);
        const stdout = analysisOutput(input.headSha, input.baseSha);
        const result = {
          category: "analysis_completed" as const,
          analysis: stdout,
          diagnostic: "controlled remote drained",
          sourceDigest: sha256Hex(canonicalizeJson({ ...input.source.graph })),
          synthesisDigest: nativeAnalysisDigest(parseNativeReviewAnalysis(stdout, input.headSha, input.baseSha)),
        };
        return {
          kind: "analysis_completed",
          stdout,
          result,
          delivery: { ...remote, attemptId: input.attemptId, resultDigest: reviewAgentResultDigest(result) },
        };
      },
      acknowledge: async (delivery) => {
        expect(worker.readAcceptedComputeResult(delivery.attemptId)).toMatchObject({
          resultDigest: delivery.resultDigest,
        });
        expect(
          worker.computeEnvironments.recordReservationDrain(delivery.attemptId, {
            ...remote,
            evidence: "supervisor_drained",
          }),
        ).toBeTrue();
      },
      reject: async () => {
        throw new Error("Fixture returned valid exact-head analysis");
      },
      waitForAttemptPreparation: async () => {}, // No fixture transport source writers.
    };
    const gateway: GhGateway = {
      verifyUser: async () => ({ id: "101", login: "reviewer" }),
      getPullRequest: async ({ number }) => fixtures.get(number)!.pullRequest,
      getCoherentPullRequestObservation: async ({ number }) => ({ ...fixtures.get(number)!, checks: [] }),
      getPullRequestChecks: async () => [],
      getPullRequestReviews: async () => [],
      run: async (args, stdin) => {
        if (!args.includes("POST")) return { exitCode: 0, stdout: "[]", stderr: "" };
        const number = Number(args[1]?.match(/^repos\/acme\/[^/]+\/pulls\/(\d+)\/reviews$/)?.[1]);
        const { commit_id, event } = JSON.parse(String(stdin));
        expect(commit_id).toBe(fixtures.get(number)?.pullRequest.headRefOid);
        expect(event).toBe("APPROVE");
        return {
          exitCode: 0,
          stdout: JSON.stringify({ id: number, commit_id, state: "APPROVED", submitted_at: iso(Date.now()) }),
          stderr: "",
        };
      },
    };
    runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} }, gjc: { preset: "controlled-provider" } },
      repositories: worker,
      runner,
      remoteReviewCompute: compute,
      environment: { PARANG_GITHUB_USER_TOKEN: "fixture-token", PARANG_WORKSPACE_ROOT: workspace },
      seams: { gateway },
    });

    // The owning attempt keeps the real OS lock and its exact terminal outcome.
    expect(await runOneReview(worker, runtime.executeReview)).toBeTrue();
    drainArmed = false;
    expect(jobState(database, owner.job.id)).toMatchObject({
      state: "FAILED",
      completion_code: "controller_preparation_drain_unresolved",
    });
    expect(runCodes(database, owner.job.id)).toEqual(["controller_preparation_drain_unresolved"]);
    expect(failedNotifications(database)).toEqual([{ code: "controller_preparation_drain_unresolved" }]);
    await expect(
      acquireNativeFileLock(heldLock, 0, { create: false }).then((release) => release()),
    ).rejects.toBeInstanceOf(NativeFileLockUnavailableError);

    // More than the bounded pre-intent budget: the later job waits, uncounted.
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      advance(60_000);
      expect(await runOneReview(worker, runtime.executeReview)).toBeTrue();
      expect(jobState(database, later.job.id)).toMatchObject({
        state: "QUEUED",
        completion_code: "controller_repository_cache_held",
        retry_not_before: iso(clock + 60_000),
      });
      expect(runCodes(database, later.job.id)).toEqual(Array(attempt).fill("controller_repository_cache_held"));
      expect(failedNotifications(database)).toEqual([{ code: "controller_preparation_drain_unresolved" }]);
      // The later job never records the owner's terminal drain diagnosis.
      expect(
        database.sqlite
          .query(
            "SELECT count(*) AS count FROM audit_log WHERE event_type LIKE 'review.controller_preparation_drain_unresolved'",
          )
          .get(),
      ).toEqual({ count: 0 });
    }
    expect(faultCount(database)).toEqual({ count: 0 });
    // The quarantine is per cache: an unrelated repository still prepares and dispatches.
    expect(await runOneReview(worker, runtime.executeReview)).toBeTrue();
    expect(jobState(database, unrelated.job.id)).toMatchObject({ state: "COMPLETED" });
    expect(starts).toEqual([unrelated.job.headSha]);
    expect(failedNotifications(database)).toEqual([{ code: "controller_preparation_drain_unresolved" }]);
    expect(faultCount(database)).toEqual({ count: 0 });
    // No later attempt released the owner's native lock or rewrote its outcome.
    await expect(
      acquireNativeFileLock(heldLock, 0, { create: false }).then((release) => release()),
    ).rejects.toBeInstanceOf(NativeFileLockUnavailableError);
    expect(runCodes(database, owner.job.id)).toEqual(["controller_preparation_drain_unresolved"]);
  } finally {
    await runtime?.stopReviewRuntime?.();
    logger.mockRestore();
    setSystemTime();
    database.close();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test("losing a dispatched supervisor still exhausts the remote fault budget without forgiving physical occupancy", () => {
  const database = new ParangDatabase(":memory:");
  let clock = Date.now();
  setSystemTime(clock);
  try {
    const repositories = new Repositories(database);
    const store = repositories.computeEnvironments;
    const remotes = [30, 20, 10].map((priority) => readyRemote(repositories, priority));
    const undrained: Array<{ token: string; remote: (typeof remotes)[number] }> = [];
    const { job } = queue(repositories, repository(repositories, "dispatched"), 1, "a".repeat(40), "b".repeat(40));
    let epoch: string | undefined;
    for (const [index, remote] of remotes.entries()) {
      const claimed = repositories.claimNextReviewJob();
      if (!claimed?.claimToken) throw new Error("Expected a remote failover claim");
      const token = claimed.claimToken;
      epoch ??= claimed.evidenceEpoch;
      expect(claimed).toMatchObject({ id: job.id, environmentId: remote.environmentId, evidenceEpoch: epoch });
      for (const prior of undrained)
        expect(store.listReservations(prior.remote.environmentId)).toMatchObject([
          { claimToken: prior.token, state: "UNRESOLVED" },
        ]);
      if (index === 0) {
        clock += executionMs + 1;
        setSystemTime(clock);
      }
      expect(store.transitionReservation(token, "RESERVED", "DISPATCHING", remote)).toBeTrue();
      expect(store.transitionReservation(token, "DISPATCHING", "RUNNING")).toBeTrue();
      expect(repositories.retryReviewPreparationFailure(job.id, token)).toBeFalse();
      expect(jobState(database, job.id)?.lease_expires_at).toBe(iso(clock + executionMs));
      clock += executionMs - 1;
      setSystemTime(clock);
      expect(reconcileExpiredLeases({ repositories }).recoveredReviewJobs).toBe(0);
      setSystemTime(++clock);
      expect(reconcileExpiredLeases({ repositories }).recoveredReviewJobs).toBe(1);
      expect(jobState(database, job.id)).toMatchObject({
        state: index === 2 ? "FAILED" : "QUEUED",
        completion_code: "compute_environment_fault",
        retry_not_before: null,
      });
      expect(store.get(remote.environmentId)).toMatchObject({ status: "offline", unresolved: 1, availableLanes: 0 });
      expect(store.listReservations(remote.environmentId)).toMatchObject([
        { state: "UNRESOLVED", descriptorDigest, startedAt: expect.any(String) },
      ]);
      expect(store.releaseReservation(token, "not_dispatched")).toBeFalse();
      expect(
        store.recordReservationDrain(token, {
          ...remote,
          descriptorDigest: "f".repeat(64),
          evidence: "supervisor_drained",
        }),
      ).toBeFalse();
      expect(store.get(remote.environmentId)?.unresolved).toBe(1);
      undrained.push({ token, remote });
    }
    expect(repositories.claimNextReviewJob()).toBeNull();
    expect(runCodes(database, job.id)).toEqual(Array(3).fill("compute_environment_fault"));
    for (const { token, remote } of undrained) {
      expect(store.recordReservationDrain(token, { ...remote, evidence: "supervisor_drained" })).toBeTrue();
      expect(store.listReservations(remote.environmentId)).toMatchObject([{ claimToken: token, state: "RELEASED" }]);
      expect(repositories.failReviewPreparationDrainUnresolved(job.id, token)).toBeFalse();
    }
    expect(database.sqlite.query("SELECT subject FROM audit_log WHERE event_type=?").all(unresolvedDrainEvent)).toEqual(
      [],
    );
  } finally {
    setSystemTime();
    database.close();
  }
});
