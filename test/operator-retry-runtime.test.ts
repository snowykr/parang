// Operator retry, the requeue of a review a worker shutdown interrupted, and ordinary pull request events while a
// review runs, through the real control and worker runtimes, the dashboard handler and the CLI.
// The GitHub gateway and the model session are the only fakes.
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { copyFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatchDaemonWebhook, startDaemonLifecycle } from "../src/cli/daemon/lifecycle.js";
import { startReviewWorkerLifecycle } from "../src/cli/daemon/review-worker.js";
import {
  createDashboardControls,
  createProductionPassedReviewDispatcher,
  createReviewIngress,
} from "../src/cli/daemon/run.js";
import { runCli } from "../src/cli/main.js";
import { createProductionRepositoryCliApi } from "../src/cli/repository-api.js";
import { cancelJobsOfHeads, publishedHeadsSince, ROLLBACK_CANCEL_CODE } from "../src/cli/update/live-db.js";
import { canonicalizeJson, sha256Hex } from "../src/contracts/canonical.js";
import { createControlService } from "../src/control/service.js";
import type { GhGateway, PullRequestReview } from "../src/github-user/gh-gateway.js";
import { getPullRequestReviews } from "../src/github-user/gh-gateway-pr.js";
import { GhApiError } from "../src/github-user/gh-gateway-repository.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { GhRateLimitedError } from "../src/github-user/rate-limit.js";
import { createDashboardHandler } from "../src/http/dashboard.js";
import { nativeAnalysisDigest, parseNativeReviewAnalysis } from "../src/review/analysis.js";
import { GjcReviewSessionExitError, gjcReviewPolicyDigest } from "../src/runtime/gjc-review-session.js";
import { createProductionControlRuntime, createProductionReviewWorkerRuntime } from "../src/runtime/production.js";
import { CommandExecutionError } from "../src/runtime/production-command.js";
import type { RemoteReviewCompute, RemoteReviewComputeInput } from "../src/runtime/remote-review-compute.js";
import { reviewAgentResultDigest } from "../src/runtime/review-agent-protocol.js";
import { createControlReviewReader } from "../src/storage/control-reviews.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import { type CiObservation, processCiObservation } from "../src/workers/ci-gate.js";
import { runOneReview } from "../src/workers/scheduler.js";
import { type CiRollupChecks, ciRollupChecks } from "./fixtures/ci-rollup.js";
import { markLocalReady, setLocalLaneLimit } from "./fixtures/compute-environment.js";
import { isPullRequestSourceRead, pullRequestSourceResponse } from "./fixtures/review-source.js";

let workspaceRoot: string;
beforeAll(async () => {
  workspaceRoot = await mkdtemp(join(tmpdir(), "parang-operator-retry-"));
});
afterAll(async () => {
  await rm(workspaceRoot, { recursive: true, force: true });
});

const HEAD_A = "a".repeat(40);
const BASE = "b".repeat(40);
const PR_URL = "https://github.com/acme/widget/pull/7";
const EPOCH_1 = "2026-09-03T00:00:00.000Z";
const UNKNOWN_JOB = "00000000-0000-4000-8000-000000000000";
const T = 60_000;

interface Check {
  name: string;
  state: string;
  bucket: string;
  link: null;
  workflow: null;
  running: boolean;
}
const PASSED = ciRollupChecks<Check>("SUCCESS", [
  { name: "CI", state: "success", bucket: "pass", link: null, workflow: null, running: false },
]);
const FAILED_CI = ciRollupChecks<Check>("FAILURE", [
  { name: "CI", state: "failure", bucket: "fail", link: null, workflow: null, running: false },
]);

const repository = {
  id: "repo-1",
  provider: "github" as const,
  externalId: "acme/widget",
  owner: "acme",
  name: "widget",
  defaultBranch: "main",
  enabled: true,
  reviewConfigId: "c".repeat(64),
  policyDigest: gjcReviewPolicyDigest(),
  requirePassedCi: true,
};

function analysisOutput(headSha: string, baseSha = BASE): string {
  return JSON.stringify({
    schemaVersion: 2,
    headSha,
    baseSha,
    verdict: "APPROVED",
    summary: "No blocking findings.",
    findings: [],
    verification: ["Inspected immutable source."],
    limitations: [],
    axes: Object.fromEntries(
      ["A1", "A2", "A3", "A4", "A5", "A6"].map((axis) => [axis, { verdict: "APPROVED", coverage: "Reviewed." }]),
    ),
  });
}

/** What GitHub currently says about pull request 7. */
interface Live {
  headSha: string;
  baseSha: string;
  requested: boolean;
  requestedAt: string;
  body: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  isDraft: boolean;
  checks: CiRollupChecks<Check>;
  /** GitHub holds the head's workflows for maintainer approval. */
  ciApprovalWaiting?: boolean;
  failPost: boolean;
  /** Runs once, while the next review POST is in flight (its action is fenced). */
  onPost?: (() => Promise<void> | void) | undefined;
  /**
   * Runs once, when the publisher's account is read while a publication action is RESERVED: between the
   * reservation and the POST fence.
   */
  onReserved?: (() => Promise<void> | void) | undefined;
  /** The body of the latest review POST. */
  postedBody?: string;
  remoteReviews: unknown[];
  reviews: PullRequestReview[];
  /** The account the token authenticates as now. */
  account: { login: string; id: string };
  /** The pull request also carries a review by a deleted account (`user: null`). */
  deletedAccountReview: boolean;
  /** Errors the next pull request reads throw, one per read, in order. */
  failPullRequestReads: Error[];
  /** Errors the next coherent pull request and checks observations throw, one per read, in order. */
  failCoherentReads: Error[];
}

/** A review GitHub lists with `user: null`: its author's account was deleted. */
const DELETED_ACCOUNT_REVIEW = {
  id: 9,
  body: "An old review.",
  user: null,
  state: "COMMENTED",
  commit_id: HEAD_A,
  submitted_at: "2026-09-01T00:00:00.000Z",
};

interface JobView {
  id: string;
  head_sha: string;
  state: string;
  completion_code: string | null;
  retry_not_before: string | null;
  request_authority: string;
  runs: number;
}

interface CardView {
  kind?: string;
  lane?: string;
  tag?: string;
  reason?: string;
  jobId?: string;
  retryable?: boolean;
  unresolvedPost?: boolean;
  cancellation?: { kind: string; attempt?: number; queuedAt?: string; afterAttempt?: number };
}

interface World {
  readonly database: ParangDatabase;
  readonly repositories: Repositories;
  readonly configured: typeof repository;
  readonly live: Live;
  /**
   * `throw` is a refusal before the review process starts (not retried); `exit` the process exiting
   * non-zero, `overflow` it overrunning its output budget and `invalid` a malformed result run again,
   * three runs at most.
   */
  readonly session: {
    mode: "ok" | "throw" | "hang" | "exit" | "overflow" | "invalid";
    hook?: (() => Promise<void> | void) | undefined;
  };
  /** Review sessions launched, and GitHub reads of pull request 7. */
  readonly counts: { launches: number; pullRequestReads: number };
  /** One-shot barrier after the next successful ordinary PR read captures its response. */
  onPullRequestRead?: (() => Promise<void> | void) | undefined;
  readonly posts: string[];
  /** The abort signal of each review session launched, in order. */
  readonly sessionSignals: (AbortSignal | undefined)[];
  control: Awaited<ReturnType<typeof createProductionControlRuntime>>;
  worker: Awaited<ReturnType<typeof createProductionReviewWorkerRuntime>>;
  handler: ReturnType<typeof createDashboardHandler>;
  service: ReturnType<typeof createControlService>;
  rebuild(): Promise<void>;
  observeRequest(requestedAt?: string): void;
  http(path: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }>;
  cli(argv: readonly string[]): Promise<{ exit: number; out: unknown; err: unknown }>;
  /** One worker poll: claims and executes at most one review. */
  work(): Promise<{ ran: boolean; threw?: string }>;
  /** One turn of the daemon CI poller. */
  poll(): Promise<void>;
  /** One full control-plane pass: reconciliation, completed reviews, request discovery, pending CI refresh. */
  controlPass(): Promise<void>;
  jobs(): JobView[];
  job(jobId: string): JobView | undefined;
  /** The dashboard card of pull request 7, as served by GET /dashboard/api/status. */
  card(): Promise<CardView | undefined>;
  actions(): string[];
  close(): void;
}

/** The claim token of the job's latest run: what the review worker aborts a run by. */
const latestClaim = (w: World, jobId: string): string =>
  w.database.sqlite
    .query<{ id: string }, [string]>("SELECT id FROM review_runs WHERE job_id = ? ORDER BY attempt DESC LIMIT 1")
    .get(jobId)!.id;

/** The client's rule for drawing the Retry button (src/http/dashboard.ts). */
const offersRetry = (card: CardView | undefined): boolean =>
  card !== undefined && typeof card.jobId === "string" && card.retryable === true;

interface RemoteFixture {
  beforeDispatch?: () => Promise<void>;
  analyze?: (input: RemoteReviewComputeInput) => Promise<void>;
  acknowledge?: () => Promise<void>;
  intervalMs?: number;
}

async function makeWorld(
  options: {
    requested?: boolean;
    timeoutMs?: number;
    remote?: RemoteFixture;
    requirePassedCi?: boolean;
    requiredCiChecks?: string[];
    /** PARANG_GITHUB_USER_LOGIN, the configured login pin. */
    loginPin?: string;
    /** A notification target is configured: failed reviews enqueue `review.failed`. */
    notify?: boolean;
    /** An existing database, such as one a rollback restored, instead of a new in-memory one. */
    database?: ParangDatabase;
    /** false: the gateway lacks the coherent PR read, so callers use their own PR-checks-PR fallback. */
    coherentObservation?: false;
  } = {},
): Promise<World> {
  const configured = {
    ...repository,
    requirePassedCi: options.requirePassedCi ?? repository.requirePassedCi,
    ...(options.requiredCiChecks === undefined ? {} : { requiredCiChecks: options.requiredCiChecks }),
  };
  const database = options.database ?? new ParangDatabase(":memory:");
  const repositories = new Repositories(database, { notifyReviewFailures: options.notify === true });
  markLocalReady(repositories);
  const live: Live = {
    headSha: HEAD_A,
    baseSha: BASE,
    requested: options.requested ?? true,
    requestedAt: EPOCH_1,
    body: "Review body",
    state: "OPEN",
    isDraft: false,
    checks: PASSED,
    failPost: false,
    remoteReviews: [],
    reviews: [],
    account: { login: "reviewer", id: "101" },
    deletedAccountReview: false,
    failPullRequestReads: [],
    failCoherentReads: [],
  };
  const counts = { launches: 0, pullRequestReads: 0 };
  const posts: string[] = [];
  const sessionSignals: (AbortSignal | undefined)[] = [];
  const session: World["session"] = { mode: "ok" };
  function observedLiveChecks(live: Live) {
    if (live.ciApprovalWaiting !== true) return live.checks;
    const observation = [...live.checks] as Check[] & {
      rollupState?: CiRollupChecks<Check>["rollupState"];
      ciApprovalWaiting?: true;
    };
    if (live.checks.rollupState !== undefined)
      Object.defineProperty(observation, "rollupState", {
        value: live.checks.rollupState,
        enumerable: false,
        configurable: false,
        writable: false,
      });
    Object.defineProperty(observation, "ciApprovalWaiting", {
      value: true,
      enumerable: false,
      configurable: false,
      writable: false,
    });
    return Object.freeze(observation);
  }
  const livePullRequest = () => ({
    number: 7,
    headRefOid: live.headSha,
    baseRefOid: live.baseSha,
    baseRefName: "main",
    title: "Review fixture",
    body: live.body,
    authorLogin: "contributor",
    requestedReviewers: live.requested ? ["reviewer"] : [],
    state: live.state,
    isDraft: live.isDraft,
    mergeable: "MERGEABLE" as const,
  });
  const gateway = {
    verifyUser: async (expectedLogin?: string) => {
      if (expectedLogin !== undefined && expectedLogin.toLowerCase() !== live.account.login)
        throw new Error("Authenticated GitHub login does not match configured login");
      const onReserved = live.onReserved;
      if (
        onReserved !== undefined &&
        database.sqlite.query("SELECT 1 FROM action_reservations WHERE state = 'RESERVED'").get() !== null
      ) {
        live.onReserved = undefined;
        await onReserved();
      }
      return { ...live.account };
    },
    getPullRequest: async () => {
      counts.pullRequestReads += 1;
      const failure = live.failPullRequestReads.shift();
      if (failure !== undefined) throw failure;
      const pullRequest = livePullRequest();
      const onRead = w.onPullRequestRead;
      w.onPullRequestRead = undefined;
      if (onRead !== undefined) await onRead();
      return pullRequest;
    },
    getCoherentPullRequestObservation: async () => {
      counts.pullRequestReads += 1;
      const failure = live.failCoherentReads.shift();
      if (failure !== undefined) throw failure;
      const pullRequest = livePullRequest();
      return {
        pullRequest,
        checks: observedLiveChecks(live),
        description: createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body }),
        ...(live.ciApprovalWaiting === true ? { ciApprovalWaiting: true as const } : {}),
      };
    },
    getPullRequestChecks: async () => observedLiveChecks(live),
    listOpenPullRequests: async () =>
      live.state === "OPEN"
        ? [
            {
              number: 7,
              headSha: live.headSha,
              baseSha: live.baseSha,
              authorLogin: "contributor",
              requestedReviewers: live.requested ? ["reviewer"] : [],
              draft: live.isDraft,
            },
          ]
        : [],
    getPullRequestReviewRequests: async () =>
      live.requested ? [{ login: "reviewer", requestedAt: live.requestedAt }] : [],
    getPullRequestReviews: async (pr: { owner: string; repo: string; number: number }) => [
      ...live.reviews,
      // Through the real parser, as GitHub returns it.
      ...(live.deletedAccountReview
        ? await getPullRequestReviews(
            async () => ({ exitCode: 0, stdout: JSON.stringify([[DELETED_ACCOUNT_REVIEW]]), stderr: "" }),
            pr,
          )
        : []),
    ],
    getPullRequestCommitShas: async () => [live.headSha],
    run: async (args: readonly string[], stdin?: string | Uint8Array) => {
      if (isPullRequestSourceRead(args))
        return pullRequestSourceResponse(args, { headRefOid: live.headSha, baseRefOid: BASE });
      if (!args.includes("POST"))
        return {
          exitCode: 0,
          stdout: JSON.stringify([
            [...live.remoteReviews, ...(live.deletedAccountReview ? [DELETED_ACCOUNT_REVIEW] : [])],
          ]),
          stderr: "",
        };
      const payload = JSON.parse(String(stdin)) as { event: string; commit_id: string; body: string };
      posts.push(payload.event);
      live.postedBody = payload.body;
      const onPost = live.onPost;
      live.onPost = undefined;
      if (onPost !== undefined) await onPost();
      if (live.failPost) throw new Error("connection lost after POST");
      const state =
        payload.event === "COMMENT"
          ? "COMMENTED"
          : payload.event === "REQUEST_CHANGES"
            ? "CHANGES_REQUESTED"
            : "APPROVED";
      const submittedAt = new Date().toISOString();
      // GitHub lists the submitted review and consumes the reviewer's request.
      live.requested = false;
      live.reviews.push({
        id: 123 + posts.length,
        state,
        commitId: payload.commit_id,
        login: "reviewer",
        submittedAt,
        body: payload.body,
      });
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          id: 123 + posts.length,
          commit_id: payload.commit_id,
          state,
          submitted_at: submittedAt,
        }),
        stderr: "",
      };
    },
  } as unknown as GhGateway;
  if (options.coherentObservation === false) delete gateway.getCoherentPullRequestObservation;
  repositories.upsertRepository({ ...configured, githubHost: "github.com" });

  const jobs = (): JobView[] =>
    database.sqlite
      .query<JobView, []>(
        `SELECT id, head_sha, state, completion_code, retry_not_before, request_authority,
          (SELECT COUNT(*) FROM review_runs WHERE job_id = review_jobs.id) AS runs
         FROM review_jobs ORDER BY rowid`,
      )
      .all();
  const w = {
    database,
    repositories,
    configured,
    live,
    session,
    counts,
    posts,
    sessionSignals,
    jobs,
    job: (jobId: string) => jobs().find((job) => job.id === jobId),
    actions: () =>
      database.sqlite
        .query<{ state: string }, []>("SELECT state FROM action_reservations ORDER BY rowid")
        .all()
        .map((action) => action.state),
    close: () => database.close(),
  } as World;

  const remote = options.remote;
  const graph = { headSha: HEAD_A, baseSha: BASE, mergeBaseSha: BASE };
  let remoteReviewCompute: RemoteReviewCompute | undefined;
  if (remote !== undefined) {
    setLocalLaneLimit(repositories, 0);
    const store = repositories.computeEnvironments;
    let worker = store.add({ label: "Remote fixture", laneLimit: 1, connection: { host: "worker.example" } });
    const keyBytes = Buffer.concat([
      Buffer.from([0, 0, 0, 11]),
      Buffer.from("ssh-ed25519"),
      Buffer.from([0, 0, 0, 32]),
      Buffer.alloc(32, 7),
    ]);
    const fingerprint = `SHA256:${createHash("sha256").update(keyBytes).digest("base64").replace(/=+$/, "")}`;
    expect(
      store.recordHostKeyCandidate(worker.id, worker.revision, {
        publicKey: `ssh-ed25519 ${keyBytes.toString("base64")}`,
        fingerprint,
      }),
    ).toBeTrue();
    worker = store.approveHostKey(worker.id, worker.revision, fingerprint);
    expect(
      store.recordObservation(worker.id, {
        configurationRevision: worker.revision,
        agentIncarnation: "remote-fixture-incarnation",
        status: "ready",
        ready: true,
        compatible: true,
        reconciled: true,
        heartbeatAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + T).toISOString(),
      }),
    ).toBeTrue();
    remoteReviewCompute = {
      execute: async (input) => {
        expect(input.environmentId).toBe(worker.id);
        await remote.beforeDispatch?.();
        input.signal.throwIfAborted();
        const { attemptId, environmentId, agentIncarnation } = input;
        const descriptorDigest = "d".repeat(64);
        expect(
          store.transitionReservation(attemptId, "RESERVED", "DISPATCHING", {
            agentId: "remote-fixture-agent",
            agentIncarnation,
            descriptorDigest,
          }),
        ).toBeTrue();
        const executionTimeoutMs = input.executionTimeoutMs;
        if (executionTimeoutMs === undefined) throw new Error("Expected the remote execution budget");
        input.onPreparationDispatched?.(15 * 60_000);
        expect(store.transitionReservation(attemptId, "DISPATCHING", "RUNNING")).toBeTrue();
        input.onExecutionAdmitted?.(executionTimeoutMs);
        // The SSH execution manager owns the final deadline after admission.
        const executionTimer = setTimeout(() => input.onExecutionExpired?.(), executionTimeoutMs);
        try {
          counts.launches += 1;
          sessionSignals.push(input.signal);
          await remote.analyze?.(input);
          input.signal.throwIfAborted();
          const stdout = analysisOutput(input.headSha, input.baseSha);
          const result = {
            category: "analysis_completed" as const,
            analysis: stdout,
            diagnostic: "remote fixture drained",
            sourceDigest: sha256Hex(canonicalizeJson(graph)),
            synthesisDigest: nativeAnalysisDigest(parseNativeReviewAnalysis(stdout, input.headSha, input.baseSha)),
          };
          return {
            kind: "analysis_completed",
            stdout,
            result,
            delivery: {
              attemptId,
              environmentId,
              agentIncarnation,
              descriptorDigest,
              resultDigest: reviewAgentResultDigest(result),
            },
          };
        } finally {
          clearTimeout(executionTimer);
        }
      },
      acknowledge: async () => {
        await remote.acknowledge?.();
      },
      reject: async () => {
        throw new Error("Remote fixture result was unexpectedly rejected");
      },
    };
  }
  const pin = options.loginPin === undefined ? {} : { PARANG_GITHUB_USER_LOGIN: options.loginPin };
  w.rebuild = async () => {
    const config = { providers: { github: {} }, repositories: [configured] };
    w.control = await createProductionControlRuntime({
      config,
      repositories,
      environment: { PARANG_GITHUB_USER_TOKEN: "github-token", ...pin },
      seams: { gateway },
    });
    w.worker = await createProductionReviewWorkerRuntime({
      config,
      repositories,
      ...(remoteReviewCompute === undefined ? {} : { remoteReviewCompute }),
      environment: {
        PARANG_GITHUB_USER_TOKEN: "github-token",
        ...pin,
        PARANG_WORKSPACE_ROOT: workspaceRoot,
        PARANG_GJC_AGENT_DIR: "/gjc-agent",
      },
      seams: {
        gateway,
        ...(options.timeoutMs === undefined
          ? {}
          : { reviewSessionTimeoutMs: options.timeoutMs, remoteObservationIntervalMs: 20 }),
        ...(remote?.intervalMs === undefined ? {} : { remoteObservationIntervalMs: remote.intervalMs }),
        ...(remote === undefined
          ? {}
          : {
              prepareRemoteEvidence: async ({ attemptId }: { attemptId: string }) => ({
                attemptId,
                generationId: "fixture-generation",
                gitDir: join(workspaceRoot, ".repository-evidence", attemptId),
                graph,
              }),
            }),
        createWorktree: async () => ({
          path: "/reviews/acme-widget-pr7-retry",
          mergeBaseSha: BASE,
          cleanup: async () => {},
        }),
        runReviewSession: async (input) => {
          expect(input.repositoryId).toBe(repository.id);
          expect(input.mergeBaseSha).toBe(BASE);
          counts.launches += 1;
          sessionSignals.push(input.signal);
          const hook = session.hook;
          session.hook = undefined;
          if (hook !== undefined) await hook();
          if (session.mode === "throw") throw new Error("model backend exploded");
          if (session.mode === "exit")
            throw new GjcReviewSessionExitError(
              `GJC review session exited with code 1: ${JSON.stringify({ stderrBytes: 5, stderrDigest: "d".repeat(64) })}`,
            );
          if (session.mode === "overflow") throw new CommandExecutionError("stdout_overflow");
          if (session.mode === "invalid") return { stdout: "not a review result", stderr: "" };
          if (session.mode === "hang")
            await new Promise<never>((_, reject) => {
              const signal = input.signal;
              if (signal === undefined) return;
              if (signal.aborted) reject(signal.reason);
              signal.addEventListener("abort", () => reject(signal.reason), { once: true });
            });
          return { stdout: analysisOutput(input.headSha, input.baseSha), stderr: "" };
        },
      },
    });
    const api = createProductionRepositoryCliApi({ config, repositories, gateway, webhookUrl: "", webhookSecret: "" });
    const controls = createDashboardControls(
      repositories,
      api,
      createReviewIngress(repositories, w.control, gjcReviewPolicyDigest()),
    );
    w.handler = createDashboardHandler({ controls });
    w.service = createControlService(controls, api, createControlReviewReader(database));
  };
  await w.rebuild();

  w.observeRequest = (requestedAt = live.requestedAt) =>
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: live.headSha,
      requestAuthority: "assignment",
      source: "poll",
      requestedAt,
    });
  w.http = async (path, body) => {
    const response = await w.handler(
      new Request(
        `http://localhost${path}`,
        body === undefined
          ? {}
          : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
      ),
    );
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  w.cli = async (argv) => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const exit = await runCli([...argv, "--json"], {
      control: w.service,
      io: { writeStdout: (value) => stdout.push(value), writeStderr: (value) => stderr.push(value) },
    });
    const parse = (chunks: string[]): unknown => (chunks.length === 0 ? undefined : JSON.parse(chunks.join("")));
    return { exit, out: parse(stdout), err: parse(stderr) };
  };
  w.work = async () => {
    markLocalReady(repositories);
    try {
      const ran = await runOneReview(repositories, async (job) => {
        if (!job.claimToken) throw new Error("Expected a claimed review");
        if (job.publicationOnly) return w.worker.executeReview(job);
        if (remote !== undefined) {
          expect(job.environmentId).not.toBe("local");
          try {
            return await w.worker.executeReview(job);
          } finally {
            expect(repositories.computeEnvironments.releaseReservation(job.claimToken, "drained")).toBeTrue();
          }
        }
        if (job.environmentId !== "local") throw new Error("Expected a claimed local review");
        const descriptorDigest = sha256Hex(
          canonicalizeJson({
            jobId: job.id,
            claimToken: job.claimToken,
            environmentId: "local",
            agentIncarnation: job.environmentIncarnation ?? "",
            evidenceEpoch: job.evidenceEpoch ?? "",
          }),
        );
        expect(
          repositories.computeEnvironments.transitionReservation(job.claimToken, "RESERVED", "DISPATCHING", {
            descriptorDigest,
          }),
        ).toBeTrue();
        expect(
          repositories.computeEnvironments.transitionReservation(job.claimToken, "DISPATCHING", "RUNNING"),
        ).toBeTrue();
        try {
          return await w.worker.executeReview(job);
        } finally {
          // The simulated executor has settled, not merely been cancelled or lost its lease.
          expect(repositories.computeEnvironments.releaseReservation(job.claimToken, "drained")).toBeTrue();
        }
      });
      return { ran };
    } catch (error) {
      return { ran: true, threw: error instanceof Error ? error.message : String(error) };
    }
  };
  // Mirrors refreshPendingCi -> applyCiObservation in src/cli/daemon/lifecycle.ts (see pollPendingCiOnce in
  // test/production-review-session.test.ts).
  w.poll = async () => {
    const dispatchPassedReview = createProductionPassedReviewDispatcher(repositories, gjcReviewPolicyDigest());
    for (const pending of repositories.listPendingCiObservations(4, true)) {
      const observation = await w.control.refreshCi(
        configured,
        pending.pullRequestNumber,
        pending.headSha,
        pending.requestAuthority === "manual",
      );
      if (!observation) continue;
      const projected = repositories
        .listOpenReviewRequests(pending.repositoryId)
        .find(
          (request) =>
            request.pullRequestNumber === pending.pullRequestNumber &&
            request.headSha.toLowerCase() === pending.headSha.toLowerCase(),
        );
      const admissionEpoch = pending.reviewRequestAt ?? projected?.requestEpoch ?? projected?.requestedAt;
      const effective: CiObservation =
        observation.reviewRequestAt !== undefined || admissionEpoch === undefined
          ? observation
          : { ...observation, reviewRequestAt: admissionEpoch };
      if (effective.status === "PASSED" && !effective.running) await dispatchPassedReview(effective);
      else processCiObservation(repositories, effective);
    }
  };
  w.controlPass = async () => {
    const stop = startDaemonLifecycle(
      repositories,
      { ...w.control, diagnose: () => {}, reconciliationIntervalMs: 600_000 },
      createProductionPassedReviewDispatcher(repositories, gjcReviewPolicyDigest()),
    );
    await stop.startupReady;
    await stop();
  };
  w.card = async () => {
    const status = await w.http("/dashboard/api/status");
    return (status.body.cards as (CardView & { pullRequestNumber?: number })[]).find(
      (card) => card.pullRequestNumber === 7,
    );
  };
  return w;
}

type History = "passed-only" | "pending-then-passed";
interface Built {
  w: World;
  jobId: string;
}

/** An assigned review of required CI, admitted as the daemon admits it (refreshCi -> processCiObservation). */
async function assigned(
  history: History = "passed-only",
  options: { timeoutMs?: number; remote?: RemoteFixture; requirePassedCi?: boolean; notify?: boolean } = {},
): Promise<Built> {
  const w = await makeWorld(options);
  w.live.checks = history === "pending-then-passed" ? ciRollupChecks<Check>(null, []) : PASSED;
  w.observeRequest();
  if (history === "pending-then-passed") {
    const unproven = await w.control.refreshCi(w.configured, 7, HEAD_A);
    expect(unproven).toMatchObject({ status: "PENDING" });
    expect(processCiObservation(w.repositories, unproven!).job).toBeNull();
    w.live.checks = PASSED;
  }
  const observation = await w.control.refreshCi(w.configured, 7, HEAD_A);
  const admitted = processCiObservation(w.repositories, observation!);
  if (admitted.job === null) throw new Error("assigned exact head did not admit");
  return { w, jobId: admitted.job.id };
}

test(
  "CLI exact unknown acknowledgement reuses a dashboard-stopped drained job once",
  async () => {
    const { w, jobId } = await assigned();
    try {
      const job = w.repositories.claimNextReviewJob();
      if (!job?.claimToken) throw new Error("expected running claim");
      const timestamp = new Date().toISOString();
      w.database.sqlite
        .query(`INSERT INTO compute_environments
      (id,label,kind,enabled,lane_limit,priority,revision,connection_json,created_at,updated_at)
      VALUES ('remote','Remote','ssh',0,1,0,1,'{"host":"review-worker"}',?,?)`)
        .run(timestamp, timestamp);
      w.database.sqlite
        .query(`UPDATE compute_environment_reservations SET environment_id='remote',state='RUNNING',
      agent_id='agent',agent_incarnation='inc',descriptor_digest=? WHERE claim_token=?`)
        .run("a".repeat(64), job.claimToken);
      const target = { jobId, attempt: 1, pullRequestNumber: 7 };
      w.repositories.beginEnvironmentRequeue("cli-unknown", "remote", 1, [target]);
      expect(await w.http("/dashboard/api/cancel", { jobId, attempt: 1 })).toMatchObject({ status: 200 });
      const historical = w.database.sqlite.query("SELECT * FROM review_runs WHERE id=?").get(job.claimToken);
      expect(
        w.repositories.settleEnvironmentRequeue("cli-unknown", target, {
          claimToken: job.claimToken,
          attemptId: job.claimToken,
          jobId,
          environmentId: "remote",
          agentId: "agent",
          agentIncarnation: "inc",
          descriptorDigest: "a".repeat(64),
          evidence: "supervisor_drained",
          noResult: true,
          terminalUnknown: true,
        })?.items[0]?.reason,
      ).toBe("result_unknown");
      expect((await w.cli(["review", "retry", jobId])).exit).not.toBe(0);
      expect((await w.cli(["review", "retry", jobId, "--ack-unknown-result", "2"])).exit).not.toBe(0);
      expect(await w.cli(["review", "retry", jobId, "--ack-unknown-result", "1"])).toMatchObject({
        exit: 0,
        out: { ok: true, data: { outcome: "requeued" } },
      });
      expect((await w.cli(["review", "retry", jobId, "--ack-unknown-result", "1"])).exit).not.toBe(0);
      expect(w.database.sqlite.query("SELECT * FROM review_runs WHERE id=?").get(job.claimToken)).toEqual(historical);
      expect(w.database.sqlite.query("SELECT claim_token FROM local_unknown_result_acknowledgements_v1").all()).toEqual(
        [{ claim_token: job.claimToken }],
      );
      expect(w.repositories.claimNextReviewJob()?.id).toBe(jobId);
      expect(w.repositories.claimNextReviewJob()).toBeNull();
      expect(
        w.database.sqlite.query("SELECT attempt FROM review_runs WHERE job_id=? ORDER BY attempt").all(jobId),
      ).toEqual([{ attempt: 1 }, { attempt: 2 }]);
    } finally {
      w.close();
    }
  },
  T,
);

const latestCiApprovalWaiting = (w: World) =>
  w.database.sqlite
    .query<{ ci_approval_waiting: number }, []>(
      "SELECT ci_approval_waiting FROM ci_snapshots ORDER BY rowid DESC LIMIT 1",
    )
    .get()?.ci_approval_waiting;

test.each([
  ["coherent PR read", undefined],
  ["PR-checks-PR fallback", false],
] as const)("workflows awaiting approval show CI APPROVAL WAITING and admit once checks pass (%s)", async (_name, coherentObservation) => {
  const w = await makeWorld(coherentObservation === undefined ? {} : { coherentObservation });
  try {
    w.live.checks = ciRollupChecks<Check>(null, []);
    w.live.ciApprovalWaiting = true;
    w.observeRequest();
    const waiting = await w.control.refreshCi(w.configured, 7, HEAD_A);
    expect(waiting).toMatchObject({ status: "PENDING", running: false, ciApprovalWaiting: true });
    const batch = await w.control.refreshCiBatch!(w.configured, [{ pullRequestNumber: 7, headSha: HEAD_A }]);
    expect(batch.get(`7:${HEAD_A.toLowerCase()}`)).toMatchObject({
      status: "PENDING",
      running: false,
      ciApprovalWaiting: true,
    });
    expect(processCiObservation(w.repositories, waiting!).job).toBeNull();
    expect(latestCiApprovalWaiting(w)).toBe(1);
    expect(await w.card()).toMatchObject({
      kind: "REQUESTED_AWAITING_CI",
      lane: "Inactive",
      tag: "CI APPROVAL WAITING",
    });

    w.live.ciApprovalWaiting = false;
    w.live.checks = PASSED;
    const passed = await w.control.refreshCi(w.configured, 7, HEAD_A);
    expect(passed).toMatchObject({ status: "PASSED" });
    expect(passed).not.toHaveProperty("ciApprovalWaiting");
    expect(processCiObservation(w.repositories, passed!).job).toMatchObject({ state: "QUEUED" });
  } finally {
    w.close();
  }
});

test("an edited webhook re-records CI with the approval flag", async () => {
  const w = await makeWorld();
  try {
    w.live.checks = ciRollupChecks<Check>(null, []);
    w.live.ciApprovalWaiting = true;
    w.observeRequest();
    const head = w.repositories.captureDashboardHeadRead(repository.id, 7);
    expect(w.repositories.commitDashboardHeadRead(repository.id, 7, head, HEAD_A)).toBeTrue();
    const before = w.database.sqlite.query("SELECT COUNT(*) AS count FROM ci_snapshots").get();
    await deliverEditedWebhook(w, "edited-approval-waiting");
    expect(w.database.sqlite.query("SELECT COUNT(*) AS count FROM ci_snapshots").get()).not.toEqual(before);
    expect(latestCiApprovalWaiting(w)).toBe(1);
    expect(await w.card()).toMatchObject({ kind: "REQUESTED_AWAITING_CI", tag: "CI APPROVAL WAITING" });
  } finally {
    w.close();
  }
});

test.each([
  ["coherent PR read", undefined],
  ["PR-checks-PR fallback", false],
] as const)("an operator retry records the approval flag with its CI observation (%s)", async (_name, coherentObservation) => {
  const w = await makeWorld(coherentObservation === undefined ? {} : { coherentObservation });
  try {
    w.observeRequest();
    const observation = await w.control.refreshCi(w.configured, 7, HEAD_A);
    const admitted = processCiObservation(w.repositories, observation!);
    if (admitted.job === null) throw new Error("assigned exact head did not admit");
    w.session.mode = "throw";
    expect(await w.work()).toEqual({ ran: true, threw: "model backend exploded" });
    expect(w.job(admitted.job.id)).toMatchObject({ state: "FAILED" });
    w.session.mode = "ok";
    w.live.checks = ciRollupChecks<Check>(null, []);
    w.live.ciApprovalWaiting = true;
    expect(await w.http("/dashboard/api/retry", { jobId: admitted.job.id })).toEqual({
      status: 202,
      body: { status: "requeued", jobId: admitted.job.id },
    });
    expect(latestCiApprovalWaiting(w)).toBe(1);
  } finally {
    w.close();
  }
});

async function failedRuntime(history: History = "passed-only"): Promise<Built> {
  const built = await assigned(history);
  built.w.session.mode = "throw";
  expect(await built.w.work()).toEqual({ ran: true, threw: "model backend exploded" });
  expect(built.w.job(built.jobId)).toMatchObject({ state: "FAILED", completion_code: "runtime_failure" });
  return built;
}

/** A manual review of an unrequested pull request, submitted from the dashboard. */
async function manualSubmitted(): Promise<Built> {
  const w = await makeWorld({ requested: false });
  expect(await w.http("/dashboard/api/reviews", { pullRequestUrl: PR_URL })).toMatchObject({ status: 202 });
  const job = w.jobs()[0];
  if (job === undefined) throw new Error("manual submission did not admit");
  expect(job).toMatchObject({ state: "QUEUED", request_authority: "manual" });
  return { w, jobId: job.id };
}

/** The review POST is lost; reconciliation then proves it never landed. */
async function publicationAbsent(build: () => Promise<Built>): Promise<Built> {
  const built = await build();
  const { w } = built;
  w.live.failPost = true;
  expect(await w.work()).toEqual({ ran: true });
  expect(w.job(built.jobId)).toMatchObject({ state: "CANCELLED", completion_code: "publication_ambiguous" });
  w.live.failPost = false;
  for (let pass = 0; pass < 4 && w.job(built.jobId)?.completion_code !== "publication_absent"; pass += 1) {
    // The reconciliation quiescence window elapses (same clock fake as elapseReconciliationQuiescence).
    w.database.sqlite.exec(
      "UPDATE action_reservations SET updated_at = '2000-01-01T00:00:00.000Z' WHERE state IN ('AMBIGUOUS','RECONCILING')",
    );
    await w.controlPass();
  }
  expect(w.job(built.jobId)).toMatchObject({ state: "FAILED", completion_code: "publication_absent" });
  expect(w.actions()).toEqual(["ABSENT"]);
  return built;
}

test(
  "a review whose POST reconciliation proves absent is notified once",
  async () => {
    const { w, jobId } = await publicationAbsent(() => assigned("passed-only", { notify: true }));
    try {
      expect(w.database.sqlite.query("SELECT topic, payload_json FROM outbox").all()).toEqual([
        {
          topic: "review.failed",
          payload_json: JSON.stringify({
            jobId,
            code: "publication_absent",
            pullRequestUrl: "https://github.com/acme/widget/pull/7",
          }),
        },
      ]);
    } finally {
      w.close();
    }
  },
  T,
);

async function stoppedFromDashboard(history: History = "passed-only"): Promise<Built> {
  const built = await assigned(history);
  const { w, jobId } = built;
  w.session.hook = async () => {
    const attempt = (await w.card())?.cancellation?.attempt;
    expect(await w.http("/dashboard/api/cancel", { jobId, attempt })).toMatchObject({ status: 200 });
  };
  expect(await w.work()).toEqual({ ran: true });
  expect(w.job(jobId)).toMatchObject({ state: "CANCELLED", completion_code: "cancelled_by_dashboard" });
  return built;
}

/** The moment the 60 second deferral has elapsed. */
const elapseDeferral = (w: World): void => {
  w.database.sqlite.exec(
    "UPDATE review_jobs SET retry_not_before = '2000-01-01T00:00:00.000Z' WHERE state = 'QUEUED' AND retry_not_before IS NOT NULL",
  );
};

const retryable: Record<string, { build: () => Promise<Built>; state: string; code: string; event: string }> = {
  "runtime_failure after CI that passed directly": {
    build: () => failedRuntime("passed-only"),
    state: "FAILED",
    code: "runtime_failure",
    event: "APPROVE",
  },
  "runtime_failure after CI that was pending before it passed": {
    build: () => failedRuntime("pending-then-passed"),
    state: "FAILED",
    code: "runtime_failure",
    event: "APPROVE",
  },
  "a deadline expiry still waiting out its deferral": {
    build: async () => {
      const built = await assigned("passed-only", { timeoutMs: 300 });
      built.w.session.mode = "hang";
      expect(await built.w.work()).toEqual({ ran: true });
      expect(Date.parse(built.w.job(built.jobId)?.retry_not_before ?? "")).toBeGreaterThan(Date.now() + 30_000);
      return built;
    },
    state: "QUEUED",
    code: "review_session_stale",
    event: "APPROVE",
  },
  controller_policy_changed: {
    build: async () => {
      const built = await assigned();
      const { w } = built;
      // The durable policy digest moves while the worker is mid-analysis, and is this build's digest again afterwards.
      const reseed = (digest: string) =>
        w.repositories.reconcileRepositoryPolicy(repository.id, repository.reviewConfigId, digest);
      w.session.hook = () => {
        reseed("e".repeat(64));
      };
      expect(await w.work()).toEqual({ ran: true });
      reseed(gjcReviewPolicyDigest());
      return built;
    },
    state: "CANCELLED",
    code: "controller_policy_changed",
    event: "APPROVE",
  },
  "claim_cancelled by a revoked claim": {
    build: async () => {
      const built = await assigned("passed-only");
      const { w } = built;
      w.session.hook = () => {
        w.worker.abortReviewJob?.(latestClaim(w, built.jobId), "review claim revoked");
      };
      expect(await w.work()).toEqual({ ran: true });
      return built;
    },
    state: "CANCELLED",
    code: "claim_cancelled",
    event: "APPROVE",
  },
  publication_absent: {
    build: () => publicationAbsent(() => assigned()),
    state: "FAILED",
    code: "publication_absent",
    event: "APPROVE",
  },
  "pull_request_draft after a draft flip": {
    build: async () => {
      const built = await assigned();
      built.w.session.hook = () => {
        built.w.live.isDraft = true;
      };
      expect(await built.w.work()).toEqual({ ran: true });
      built.w.live.isDraft = false;
      return built;
    },
    state: "CANCELLED",
    code: "pull_request_draft",
    event: "APPROVE",
  },
  "operator_stopped without a stop event": {
    build: async () => {
      const built = await assigned();
      const { w } = built;
      // As a repository removal before removal stopped cancelling reviews left it; no dashboard or chat
      // stop was recorded.
      const stopped = w.repositories as unknown as {
        cancelLiveReviewJob(jobId: string, reason: string, completionCode: string): boolean;
      };
      expect(stopped.cancelLiveReviewJob(built.jobId, "operator_stopped", "operator_stopped")).toBeTrue();
      return built;
    },
    state: "CANCELLED",
    code: "operator_stopped",
    event: "APPROVE",
  },
  "a failed manual review": {
    build: async () => {
      const built = await manualSubmitted();
      built.w.session.mode = "throw";
      expect(await built.w.work()).toMatchObject({ ran: true, threw: "model backend exploded" });
      return built;
    },
    state: "FAILED",
    code: "runtime_failure",
    event: "COMMENT",
  },
};

for (const [name, scenario] of Object.entries(retryable))
  for (const via of ["dashboard", "cli"] as const)
    test(
      `${via} retry runs at once: ${name}`,
      async () => {
        const { w, jobId } = await scenario.build();
        try {
          expect(w.job(jobId)).toMatchObject({ state: scenario.state, completion_code: scenario.code });
          expect(w.jobs()).toHaveLength(1);
          const card = await w.card();
          expect(card).toMatchObject({ jobId, retryable: true });
          expect(offersRetry(card)).toBeTrue();
          // The model backend is healthy again.
          w.session.mode = "ok";
          const launches = w.counts.launches;
          const posts = w.posts.length;

          if (via === "dashboard")
            expect(await w.http("/dashboard/api/retry", { jobId })).toEqual({
              status: 202,
              body: { status: "requeued", jobId },
            });
          else
            expect(await w.cli(["review", "retry", jobId])).toEqual({
              exit: 0,
              out: { ok: true, data: { outcome: "requeued" } },
              err: undefined,
            });
          expect(w.jobs()).toMatchObject([{ id: jobId, state: "QUEUED", retry_not_before: null }]);

          expect(await w.work()).toEqual({ ran: true });
          expect(w.counts.launches - launches).toBe(1);
          expect(w.posts.slice(posts)).toEqual([scenario.event]);
          expect(w.job(jobId)).toMatchObject({ state: "COMPLETED", completion_code: "completed_publication" });

          // Nothing runs it again, and a published review is not retried.
          await w.controlPass();
          expect(await w.work()).toEqual({ ran: false });
          expect(offersRetry(await w.card())).toBeFalse();
          expect(await w.http("/dashboard/api/retry", { jobId })).toEqual({
            status: 409,
            body: {
              error: `The review of job ${jobId} is already published for its head and request (blocked_publication_committed)`,
              code: "blocked_publication_committed",
            },
          });
          expect(await w.work()).toEqual({ ran: false });
          expect(w.counts.launches - launches).toBe(1);
          expect(w.posts.slice(posts)).toHaveLength(1);
        } finally {
          w.close();
        }
      },
      T,
    );

test(
  "a retry of a closed pull request is refused and the closed pull request leaves the dashboard",
  async () => {
    const { w, jobId } = await failedRuntime();
    try {
      w.live.state = "CLOSED";
      w.session.mode = "ok";
      // Before the control plane sees the closure the card still offers Retry; the retry checks GitHub and refuses.
      expect(offersRetry(await w.card())).toBeTrue();
      expect(await w.http("/dashboard/api/retry", { jobId })).toEqual({
        status: 409,
        body: {
          error: `The pull request of review job ${jobId} is closed or merged (blocked_closed)`,
          code: "blocked_closed",
        },
      });
      await w.controlPass();
      expect(await w.card()).toBeUndefined();
      expect(await w.http("/dashboard/api/retry", { jobId })).toEqual({
        status: 409,
        body: {
          error: `The pull request of review job ${jobId} is closed or merged (blocked_closed)`,
          code: "blocked_closed",
        },
      });
      expect(await w.cli(["review", "retry", jobId])).toMatchObject({
        exit: 4,
        err: { ok: false, error: { code: "CONFLICT", message: expect.stringContaining("closed") } },
      });
      expect(await w.work()).toEqual({ ran: false });
      expect(w.job(jobId)).toMatchObject({ state: "FAILED", completion_code: "runtime_failure" });
    } finally {
      w.close();
    }
  },
  T,
);

test(
  "a retry is refused while the review POST of the head it would review is unresolved",
  async () => {
    const { w, jobId } = await assigned();
    try {
      w.live.failPost = true;
      expect(await w.work()).toEqual({ ran: true });
      w.live.failPost = false;
      expect(w.job(jobId)).toMatchObject({ state: "CANCELLED", completion_code: "publication_ambiguous" });
      expect(w.actions()).toEqual(["AMBIGUOUS"]);
      expect(offersRetry(await w.card())).toBeFalse();
      const receipts = () => w.database.sqlite.query("SELECT COUNT(*) AS count FROM review_ingress").get();
      const before = receipts();
      expect(await w.http("/dashboard/api/retry", { jobId })).toEqual({
        status: 409,
        body: { error: expect.stringContaining("is unresolved"), code: "blocked_publication_unresolved" },
      });
      // The refusal is not recorded as an admitted request.
      expect(receipts()).toEqual(before);
      expect(await w.cli(["review", "retry", jobId])).toMatchObject({
        exit: 4,
        err: { ok: false, error: { code: "CONFLICT", message: expect.stringContaining("unresolved") } },
      });
      expect(await w.work()).toEqual({ ran: false });
      expect(w.posts).toHaveLength(1);
      expect(w.actions()).toEqual(["AMBIGUOUS"]);
    } finally {
      w.close();
    }
  },
  T,
);

test(
  "a retry is refused once the reviewer's own review has answered the request of the failed attempt",
  async () => {
    const { w, jobId } = await failedRuntime();
    try {
      // The reviewer submits the review by hand on GitHub, which consumes the request; discovery records it.
      w.live.requested = false;
      w.live.reviews.push({
        id: 900,
        state: "APPROVED",
        commitId: HEAD_A,
        login: "reviewer",
        submittedAt: new Date().toISOString(),
        body: "Reviewed by hand.",
      });
      await w.controlPass();
      expect(offersRetry(await w.card())).toBeFalse();
      w.session.mode = "ok";
      expect(await w.http("/dashboard/api/retry", { jobId })).toEqual({
        status: 409,
        body: { error: expect.stringContaining("already published"), code: "blocked_publication_committed" },
      });
      expect(await w.work()).toEqual({ ran: false });
      await w.controlPass();
      expect(await w.work()).toEqual({ ran: false });
      expect(w.posts).toEqual([]);
      expect(w.counts.launches).toBe(1);
    } finally {
      w.close();
    }
  },
  T,
);

for (const press of ["concurrently", "one after the other"] as const)
  test(
    `retry pressed twice ${press} queues one job, runs it once and publishes one review`,
    async () => {
      const { w, jobId } = await failedRuntime();
      try {
        w.session.mode = "ok";
        const retry = () => w.http("/dashboard/api/retry", { jobId });
        const responses =
          press === "concurrently" ? await Promise.all([retry(), retry()]) : [await retry(), await retry()];
        expect(responses.map((response) => response.status).sort()).toEqual([202, 409]);
        expect(w.jobs()).toMatchObject([{ id: jobId, state: "QUEUED" }]);
        expect(w.repositories.queuedReviewDepth()).toBe(1);
        expect(await w.work()).toEqual({ ran: true });
        expect(await w.work()).toEqual({ ran: false });
        expect(w.counts.launches).toBe(2);
        expect(w.posts).toEqual(["APPROVE"]);
      } finally {
        w.close();
      }
    },
    T,
  );

for (const build of [failedRuntime, stoppedFromDashboard] as const)
  test(
    `a retry does not wait for required CI that is no longer passed (${build.name})`,
    async () => {
      const { w, jobId } = await build();
      try {
        // CI went red after the attempt; the retried attempt is the operator's explicit request.
        w.live.checks = FAILED_CI;
        w.session.mode = "ok";
        expect(offersRetry(await w.card())).toBeTrue();
        const beforeRetry = new Date().toISOString();
        expect(await w.http("/dashboard/api/retry", { jobId })).toEqual({
          status: 202,
          body: { status: "requeued", jobId },
        });
        const latest = w.database.sqlite
          .query<{ status: string; display_ci_observed_at: string | null; observed_at: string }, []>(
            "SELECT status, display_ci_observed_at, observed_at FROM ci_snapshots ORDER BY rowid DESC LIMIT 1",
          )
          .get();
        expect(latest?.status).toBe("FAILED");
        if (!latest?.display_ci_observed_at) throw new Error("retry lost its CI read time");
        expect(
          latest.display_ci_observed_at >= beforeRetry && latest.display_ci_observed_at <= latest.observed_at,
        ).toBeTrue();
        expect(await w.work()).toEqual({ ran: true });
        expect(w.posts).toEqual(["APPROVE"]);
        expect(w.job(jobId)).toMatchObject({ state: "COMPLETED", completion_code: "completed_publication" });
      } finally {
        w.close();
      }
    },
    T,
  );

test(
  "a manual re-request is accepted for a manual review whose POST was proven absent",
  async () => {
    const { w, jobId } = await publicationAbsent(manualSubmitted);
    try {
      expect(await w.http("/dashboard/api/reviews", { pullRequestUrl: PR_URL })).toMatchObject({
        status: 202,
        body: { status: "accepted" },
      });
      expect(w.job(jobId)).toMatchObject({ state: "QUEUED", request_authority: "manual" });
      expect(await w.work()).toEqual({ ran: true });
      // The lost POST and exactly one landed review.
      expect(w.posts).toEqual(["COMMENT", "COMMENT"]);
      expect(w.live.reviews).toHaveLength(1);
      expect(w.job(jobId)).toMatchObject({ state: "COMPLETED", completion_code: "completed_publication" });
    } finally {
      w.close();
    }
  },
  T,
);

test(
  "a manual re-request is accepted after an earlier one when the latest attempt was cancelled as an assignment job",
  async () => {
    const { w, jobId } = await failedRuntime();
    try {
      // An earlier manual request for this head leaves its ingress receipt behind; its run fails too.
      expect(await w.http("/dashboard/api/reviews", { pullRequestUrl: PR_URL })).toMatchObject({ status: 202 });
      expect(await w.work()).toMatchObject({ ran: true, threw: "model backend exploded" });
      expect(w.job(jobId)).toMatchObject({ state: "FAILED", request_authority: "manual" });
      // The reviewer is requested again, so the head is an assignment job once more ...
      w.live.requestedAt = new Date(Date.now() + 1_000).toISOString();
      w.observeRequest();
      await w.poll();
      expect(w.job(jobId)).toMatchObject({ state: "QUEUED", request_authority: "assignment" });
      // ... and that attempt is cancelled: its claim is revoked mid-run.
      w.session.mode = "ok";
      w.session.hook = () => {
        w.worker.abortReviewJob?.(latestClaim(w, jobId), "review claim revoked");
      };
      expect(await w.work()).toEqual({ ran: true });
      expect(w.job(jobId)).toMatchObject({
        state: "CANCELLED",
        completion_code: "claim_cancelled",
        request_authority: "assignment",
      });

      expect(await w.http("/dashboard/api/reviews", { pullRequestUrl: PR_URL })).toMatchObject({
        status: 202,
        body: { status: "accepted" },
      });
      expect(w.job(jobId)).toMatchObject({ state: "QUEUED", request_authority: "manual" });
      expect(await w.work()).toEqual({ ran: true });
      expect(w.posts).toEqual(["APPROVE"]);
    } finally {
      w.close();
    }
  },
  T,
);

test(
  "a refused retry is an error on the CLI and an unknown job is not found on both surfaces",
  async () => {
    const { w, jobId } = await assigned();
    try {
      // A queued, claimable review is live: there is nothing to retry.
      const live = `A review of the pull request of job ${jobId} is already queued or running; there is nothing to retry (terminal)`;
      expect(await w.http("/dashboard/api/retry", { jobId })).toEqual({
        status: 409,
        body: { error: live, code: "terminal" },
      });
      const refused = await w.cli(["review", "retry", jobId]);
      expect(refused).toMatchObject({
        exit: 4,
        out: undefined,
        err: { ok: false, error: { code: "CONFLICT", message: live } },
      });
      expect(w.jobs()).toMatchObject([{ id: jobId, state: "QUEUED", request_authority: "assignment" }]);

      expect(await w.http("/dashboard/api/retry", { jobId: UNKNOWN_JOB })).toEqual({
        status: 404,
        body: { error: `Review job ${UNKNOWN_JOB} was not found`, code: "not_found" },
      });
      expect(await w.cli(["review", "retry", UNKNOWN_JOB])).toMatchObject({
        exit: 3,
        err: { ok: false, error: { code: "NOT_FOUND" } },
      });
    } finally {
      w.close();
    }
  },
  T,
);

for (const history of ["passed-only", "pending-then-passed"] as const)
  test(
    `the review deadline fails visibly after three attempts and is then retryable (${history})`,
    async () => {
      const { w, jobId } = await assigned(history, { timeoutMs: 300 });
      try {
        w.session.mode = "hang";
        for (const attempt of [1, 2]) {
          expect(await w.work()).toEqual({ ran: true });
          expect(w.job(jobId)).toMatchObject({
            state: "QUEUED",
            completion_code: "review_session_stale",
            runs: attempt,
          });
          // The control loop keeps polling the unchanged passed head while the deferral runs out.
          await w.controlPass();
          elapseDeferral(w);
          await w.controlPass();
        }
        expect(await w.work()).toEqual({ ran: true });
        expect(w.job(jobId)).toMatchObject({
          state: "FAILED",
          completion_code: "review_session_stale",
          retry_not_before: null,
          runs: 3,
        });
        expect(w.counts.launches).toBe(3);
        const card = await w.card();
        expect(card).toMatchObject({ kind: "INACTIVE", lane: "Inactive", tag: "FAILED", jobId, retryable: true });
        expect(
          w.database.sqlite
            .query("SELECT COUNT(*) AS count FROM audit_log WHERE event_type = 'review.runtime_failure'")
            .get(),
        ).toEqual({ count: 1 });

        // The failure is terminal: neither the worker nor the control loop runs it a fourth time.
        for (let pass = 0; pass < 3; pass += 1) {
          await w.controlPass();
          elapseDeferral(w);
          expect(await w.work()).toEqual({ ran: false });
        }
        expect(w.counts.launches).toBe(3);

        // The operator's retry runs at once and gets its own three attempts.
        w.session.mode = "ok";
        expect(await w.http("/dashboard/api/retry", { jobId })).toEqual({
          status: 202,
          body: { status: "requeued", jobId },
        });
        expect(await w.work()).toEqual({ ran: true });
        expect(w.posts).toEqual(["APPROVE"]);
        expect(w.job(jobId)).toMatchObject({ state: "COMPLETED", completion_code: "completed_publication", runs: 4 });
      } finally {
        w.close();
      }
    },
    T,
  );

const analysisRetryCount = (w: World, event: string): unknown =>
  w.database.sqlite.query("SELECT COUNT(*) AS count FROM audit_log WHERE event_type = ?").get(event);

for (const mode of ["exit", "overflow", "invalid"] as const)
  test(
    `a failed analysis (${mode}) runs again, three runs at most, then fails visibly; Retry starts a new series at once`,
    async () => {
      const { w, jobId } = await assigned();
      try {
        w.session.mode = mode;
        for (const attempt of [1, 2]) {
          expect(await w.work()).toEqual({ ran: true });
          expect(w.job(jobId)).toMatchObject({
            state: "QUEUED",
            completion_code: "review_analysis_failed",
            runs: attempt,
          });
          expect(Date.parse(w.job(jobId)?.retry_not_before ?? "")).toBeGreaterThan(Date.now() + 30_000);
          // A pending re-run is a queued review, not a failure, and the operator can still retry it.
          expect(await w.card()).toMatchObject({ kind: "QUEUED", lane: "Queued", jobId, retryable: true });
          // Not before its delay.
          expect(await w.work()).toEqual({ ran: false });
          await w.controlPass();
          elapseDeferral(w);
        }
        expect(await w.work()).toEqual({ ran: true });
        expect(w.job(jobId)).toMatchObject({
          state: "FAILED",
          completion_code: "review_analysis_failed",
          retry_not_before: null,
          runs: 3,
        });
        expect(runsOf(w, jobId)).toEqual([
          { attempt: 1, state: "CANCELLED", outcome_code: "review_analysis_failed" },
          { attempt: 2, state: "CANCELLED", outcome_code: "review_analysis_failed" },
          { attempt: 3, state: "FAILED", outcome_code: "review_analysis_failed" },
        ]);
        expect(w.counts.launches).toBe(3);
        expect(w.posts).toEqual([]);
        expect(analysisRetryCount(w, "review.runtime_failure")).toEqual({ count: 1 });
        const failed = await w.card();
        expect(failed).toMatchObject({
          kind: "INACTIVE",
          tag: "FAILED",
          reason: "review_analysis_failed",
          jobId,
          retryable: true,
        });
        expect(offersRetry(failed)).toBeTrue();
        // Only fixed text and digests are durable; the process's exit code stays visible per attempt.
        const executions = w.repositories.dashboardReviewExecutions().filter((run) => run.jobId === jobId);
        expect(executions.map((run) => run.outcomeCode)).toEqual(
          mode === "exit"
            ? ["gjc_exit_1", "gjc_exit_1", "gjc_exit_1"]
            : ["review_analysis_failed", "review_analysis_failed", "review_analysis_failed"],
        );
        expect(JSON.stringify(w.database.sqlite.query("SELECT * FROM review_runs").all())).not.toContain(
          "not a review result",
        );

        for (let pass = 0; pass < 3; pass += 1) {
          await w.controlPass();
          elapseDeferral(w);
          expect(await w.work()).toEqual({ ran: false });
        }
        expect(w.counts.launches).toBe(3);

        // The operator's retry runs at once and gets three runs of its own.
        expect(await w.http("/dashboard/api/retry", { jobId })).toEqual({
          status: 202,
          body: { status: "requeued", jobId },
        });
        for (const attempt of [4, 5]) {
          expect(await w.work()).toEqual({ ran: true });
          expect(w.job(jobId)).toMatchObject({
            state: "QUEUED",
            completion_code: "review_analysis_failed",
            runs: attempt,
          });
          elapseDeferral(w);
        }
        expect(await w.work()).toEqual({ ran: true });
        expect(w.job(jobId)).toMatchObject({ state: "FAILED", completion_code: "review_analysis_failed", runs: 6 });

        w.session.mode = "ok";
        expect(await w.cli(["review", "retry", jobId])).toMatchObject({ exit: 0 });
        expect(await w.work()).toEqual({ ran: true });
        expect(w.posts).toEqual(["APPROVE"]);
        expect(w.job(jobId)).toMatchObject({ state: "COMPLETED", completion_code: "completed_publication", runs: 7 });
      } finally {
        w.close();
      }
    },
    T,
  );

test(
  "a failed analysis that succeeds on its next run publishes once, with no failure recorded",
  async () => {
    const { w, jobId } = await assigned("passed-only", { notify: true });
    try {
      w.session.mode = "exit";
      expect(await w.work()).toEqual({ ran: true });
      w.session.mode = "ok";
      elapseDeferral(w);
      expect(await w.work()).toEqual({ ran: true });
      expect(w.posts).toEqual(["APPROVE"]);
      expect(w.job(jobId)).toMatchObject({ state: "COMPLETED", completion_code: "completed_publication", runs: 2 });
      expect(runsOf(w, jobId)).toEqual([
        { attempt: 1, state: "CANCELLED", outcome_code: "review_analysis_failed" },
        { attempt: 2, state: "COMPLETED", outcome_code: "publication_confirmed" },
      ]);
      expect(analysisRetryCount(w, "review.runtime_failure")).toEqual({ count: 0 });
      expect(
        w.database.sqlite.query("SELECT COUNT(*) AS count FROM outbox WHERE topic = 'review.failed'").get(),
      ).toEqual({ count: 0 });
    } finally {
      w.close();
    }
  },
  T,
);

test(
  "a review process that fails after its head moved is not run again for the old head",
  async () => {
    const { w, jobId } = await assigned();
    try {
      w.session.mode = "exit";
      w.session.hook = async () => {
        w.live.headSha = HEAD_D;
        w.observeRequest();
        await w.poll();
      };
      expect(await w.work()).toEqual({ ran: true });
      w.session.mode = "ok";
      for (let pass = 0; pass < 3; pass += 1) {
        await w.controlPass();
        elapseDeferral(w);
        await w.work();
      }
      expect(w.counts.launches).toBe(2);
      expect(w.posts).toEqual(["APPROVE"]);
      expect(w.jobs()).toMatchObject([
        { id: jobId, head_sha: HEAD_A, state: "CANCELLED", completion_code: "head_changed" },
        { head_sha: HEAD_D, state: "COMPLETED", completion_code: "completed_publication" },
      ]);
    } finally {
      w.close();
    }
  },
  T,
);

test(
  "a deadline overrun and a failed analysis share one budget of three runs",
  async () => {
    const { w, jobId } = await assigned("passed-only", { timeoutMs: 300 });
    try {
      for (const mode of ["hang", "exit"] as const) {
        w.session.mode = mode;
        expect(await w.work()).toEqual({ ran: true });
        expect(w.job(jobId)).toMatchObject({ state: "QUEUED" });
        elapseDeferral(w);
      }
      w.session.mode = "hang";
      expect(await w.work()).toEqual({ ran: true });
      expect(w.job(jobId)).toMatchObject({ state: "FAILED", completion_code: "review_session_stale", runs: 3 });
      expect(runsOf(w, jobId)).toEqual([
        { attempt: 1, state: "CANCELLED", outcome_code: "review_session_stale" },
        { attempt: 2, state: "CANCELLED", outcome_code: "review_analysis_failed" },
        { attempt: 3, state: "FAILED", outcome_code: "review_session_stale" },
      ]);
      expect(w.counts.launches).toBe(3);
    } finally {
      w.close();
    }
  },
  T,
);

test(
  "Retry of a failed analysis still waiting out its delay runs at once",
  async () => {
    const { w, jobId } = await assigned();
    try {
      w.session.mode = "invalid";
      expect(await w.work()).toEqual({ ran: true });
      expect(w.job(jobId)).toMatchObject({ state: "QUEUED", completion_code: "review_analysis_failed" });
      expect(await w.work()).toEqual({ ran: false });
      w.session.mode = "ok";
      expect(await w.http("/dashboard/api/retry", { jobId })).toEqual({
        status: 202,
        body: { status: "requeued", jobId },
      });
      expect(await w.work()).toEqual({ ran: true });
      expect(w.posts).toEqual(["APPROVE"]);
      expect(w.job(jobId)).toMatchObject({ state: "COMPLETED", completion_code: "completed_publication", runs: 2 });
    } finally {
      w.close();
    }
  },
  T,
);

test(
  "a review whose POST outcome is lost is not run again",
  async () => {
    const { w, jobId } = await assigned();
    try {
      w.live.failPost = true;
      expect(await w.work()).toEqual({ ran: true });
      expect(w.actions()).toEqual(["AMBIGUOUS"]);
      for (let pass = 0; pass < 3; pass += 1) {
        elapseDeferral(w);
        expect(await w.work()).toEqual({ ran: false });
      }
      expect(w.counts.launches).toBe(1);
      expect(w.job(jobId)).toMatchObject({ state: "CANCELLED", completion_code: "publication_ambiguous", runs: 1 });
    } finally {
      w.close();
    }
  },
  T,
);

for (const history of ["passed-only", "pending-then-passed"] as const)
  for (const build of [failedRuntime, stoppedFromDashboard] as const)
    test(
      `a retried run that fails again stays failed with a Retry button and is not run automatically (${build.name}, ${history})`,
      async () => {
        const { w, jobId } = await build(history);
        try {
          const launches = w.counts.launches;
          expect(await w.http("/dashboard/api/retry", { jobId })).toMatchObject({ status: 202 });
          w.session.mode = "throw";
          w.session.hook = undefined;
          expect(await w.work()).toMatchObject({ ran: true, threw: "model backend exploded" });
          const failedAgain = {
            id: jobId,
            state: "FAILED",
            completion_code: "runtime_failure",
            request_authority: "manual",
          };
          expect(w.jobs()).toMatchObject([failedAgain]);
          expect(await w.card()).toMatchObject({ kind: "INACTIVE", tag: "FAILED", jobId, retryable: true });

          // The control loop keeps polling the unchanged passed head of the still-open request.
          for (let pass = 0; pass < 4; pass += 1) {
            await w.controlPass();
            expect(await w.work()).toEqual({ ran: false });
            expect(w.jobs()).toMatchObject([failedAgain]);
          }
          expect(w.counts.launches - launches).toBe(1);
          expect(await w.card()).toMatchObject({ kind: "INACTIVE", tag: "FAILED", jobId, retryable: true });

          // The operator can retry it again, immediately.
          w.session.mode = "ok";
          expect(await w.http("/dashboard/api/retry", { jobId })).toMatchObject({ status: 202 });
          expect(await w.work()).toEqual({ ran: true });
          expect(w.posts).toEqual(["APPROVE"]);
        } finally {
          w.close();
        }
      },
      T,
    );

test(
  "a queued retry of a requested pull request is its card, with Stop and Retry",
  async () => {
    const { w, jobId } = await assigned("passed-only", { timeoutMs: 300 });
    try {
      w.session.mode = "throw";
      expect(await w.work()).toEqual({ ran: true, threw: "model backend exploded" });
      expect(await w.http("/dashboard/api/retry", { jobId })).toMatchObject({ status: 202 });
      // The retried attempt exceeds its deadline and waits out its deferral.
      w.session.mode = "hang";
      expect(await w.work()).toEqual({ ran: true });
      expect(w.jobs()).toMatchObject([
        { id: jobId, state: "QUEUED", completion_code: "review_session_stale", request_authority: "manual" },
      ]);
      const card = await w.card();
      expect(card).toMatchObject({
        kind: "QUEUED",
        lane: "Queued",
        tag: "RETRYING",
        copy: "Runs again after its retry time.",
        jobId,
        cancellation: { kind: "queued" },
        retryable: true,
      });
      expect(offersRetry(card)).toBeTrue();

      // Retry runs it at once.
      w.session.mode = "ok";
      expect(await w.http("/dashboard/api/retry", { jobId })).toEqual({
        status: 202,
        body: { status: "requeued", jobId },
      });
      expect(await w.work()).toEqual({ ran: true });
      expect(w.posts).toEqual(["APPROVE"]);
      expect(w.job(jobId)).toMatchObject({ state: "COMPLETED", completion_code: "completed_publication" });
    } finally {
      w.close();
    }
  },
  T,
);

test(
  "Stop on a queued retry of a requested pull request stops it",
  async () => {
    const { w, jobId } = await assigned("passed-only", { timeoutMs: 300 });
    try {
      w.session.mode = "throw";
      expect(await w.work()).toEqual({ ran: true, threw: "model backend exploded" });
      expect(await w.http("/dashboard/api/retry", { jobId })).toMatchObject({ status: 202 });
      w.session.mode = "hang";
      expect(await w.work()).toEqual({ ran: true });
      const cancellation = (await w.card())?.cancellation;
      expect(cancellation).toMatchObject({ kind: "queued" });
      expect(
        await w.http("/dashboard/api/cancel-queued", {
          jobId,
          queuedAt: cancellation?.queuedAt,
          afterAttempt: cancellation?.afterAttempt,
        }),
      ).toMatchObject({ status: 200 });
      expect(w.job(jobId)).toMatchObject({ state: "CANCELLED" });
      expect(await w.card()).toMatchObject({ kind: "INACTIVE", tag: "STOPPED", jobId, retryable: true });
      elapseDeferral(w);
      await w.controlPass();
      expect(await w.work()).toEqual({ ran: false });
    } finally {
      w.close();
    }
  },
  T,
);

for (const history of ["passed-only", "pending-then-passed"] as const)
  test(
    `a cancelled retry stays cancelled with a Retry button and is not run automatically (${history})`,
    async () => {
      const { w, jobId } = await failedRuntime(history);
      try {
        expect(await w.http("/dashboard/api/retry", { jobId })).toMatchObject({ status: 202 });
        w.session.mode = "ok";
        w.session.hook = () => {
          w.worker.abortReviewJob?.(latestClaim(w, jobId), "review claim revoked");
        };
        expect(await w.work()).toEqual({ ran: true });
        const cancelled = {
          id: jobId,
          state: "CANCELLED",
          completion_code: "claim_cancelled",
          request_authority: "manual",
        };
        expect(w.jobs()).toMatchObject([cancelled]);
        expect(await w.card()).toMatchObject({ kind: "INACTIVE", tag: "CANCELLED", jobId, retryable: true });
        const launches = w.counts.launches;

        // The control loop keeps polling the unchanged passed head of the still-open request.
        for (let pass = 0; pass < 4; pass += 1) {
          await w.controlPass();
          expect(await w.work()).toEqual({ ran: false });
          expect(w.jobs()).toMatchObject([cancelled]);
        }
        expect(w.counts.launches).toBe(launches);
        expect(await w.card()).toMatchObject({ kind: "INACTIVE", tag: "CANCELLED", jobId, retryable: true });

        expect(await w.http("/dashboard/api/retry", { jobId })).toMatchObject({ status: 202 });
        expect(await w.work()).toEqual({ ran: true });
        expect(w.posts).toEqual(["APPROVE"]);
      } finally {
        w.close();
      }
    },
    T,
  );

test(
  "a reviewer request made after a failed retry is still admitted once",
  async () => {
    const { w, jobId } = await failedRuntime("pending-then-passed");
    try {
      expect(await w.http("/dashboard/api/retry", { jobId })).toMatchObject({ status: 202 });
      expect(await w.work()).toMatchObject({ ran: true, threw: "model backend exploded" });
      await w.controlPass();
      expect(await w.work()).toEqual({ ran: false });

      // The reviewer is requested again on GitHub: a new request, later than the failed retry.
      w.live.requestedAt = new Date(Date.now() + 1_000).toISOString();
      w.observeRequest();
      w.session.mode = "ok";
      await w.controlPass();
      expect(w.job(jobId)).toMatchObject({ state: "QUEUED", request_authority: "assignment" });
      expect(await w.work()).toEqual({ ran: true });
      expect(w.posts).toEqual(["APPROVE"]);
      await w.controlPass();
      expect(await w.work()).toEqual({ ran: false });
      expect(w.counts.launches).toBe(3);
    } finally {
      w.close();
    }
  },
  T,
);

// A worker shutdown (a deploy, `systemctl stop`) interrupts the running review. The job goes back to the
// queue at once, as the same row, and the next worker start runs it. The interrupted run stays in the
// history as cancelled and is not an attempt.

/** The review runs of a job, oldest first. */
const runsOf = (w: World, jobId: string) =>
  w.database.sqlite
    .query<{ attempt: number; state: string; outcome_code: string | null }, [string]>(
      "SELECT attempt, state, outcome_code FROM review_runs WHERE job_id = ? ORDER BY attempt",
    )
    .all(jobId);
const SHUTDOWN_RUN = { state: "CANCELLED", outcome_code: "claim_cancelled" } as const;

/** The worker is stopped while it analyses the next claimed review; `beforeStop` runs first. */
const stopWorkerDuringAnalysis = (w: World, beforeStop: () => void = () => {}): void => {
  w.session.hook = async () => {
    beforeStop();
    await w.worker.stopReviewRuntime?.();
  };
};

for (const history of ["passed-only", "pending-then-passed"] as const)
  test(
    `a worker shutdown requeues the running review of required CI (${history}); the next worker publishes it once`,
    async () => {
      const { w, jobId } = await assigned(history);
      try {
        stopWorkerDuringAnalysis(w);
        expect(await w.work()).toEqual({ ran: true });
        expect(w.jobs()).toEqual([
          {
            id: jobId,
            head_sha: HEAD_A,
            state: "QUEUED",
            completion_code: null,
            retry_not_before: null,
            request_authority: "assignment",
            runs: 1,
          },
        ]);
        expect(runsOf(w, jobId)).toEqual([{ attempt: 1, ...SHUTDOWN_RUN }]);
        expect((await w.card()) as unknown).toMatchObject({ kind: "QUEUED", gate: { kind: "NONE", tag: "QUEUED" } });
        expect(
          w.database.sqlite
            .query("SELECT json_extract(detail_json, '$.reason') AS reason FROM review_runs WHERE job_id = ?")
            .all(jobId),
        ).toEqual([{ reason: "review worker shutdown" }]);
        expect(w.posts).toEqual([]);

        // The worker starts again; no discovery, CI poll or operator action happens in between.
        await w.rebuild();
        expect(await w.work()).toEqual({ ran: true });
        expect(w.counts.launches).toBe(2);
        expect(w.posts).toEqual(["APPROVE"]);
        expect(w.jobs()).toMatchObject([{ id: jobId, state: "COMPLETED", completion_code: "completed_publication" }]);

        await w.controlPass();
        expect(await w.work()).toEqual({ ran: false });
        expect(w.posts).toEqual(["APPROVE"]);
      } finally {
        w.close();
      }
    },
    T,
  );

test(
  "a worker shutdown requeues a running manual review; the next worker publishes it once",
  async () => {
    const { w, jobId } = await manualSubmitted();
    try {
      stopWorkerDuringAnalysis(w);
      expect(await w.work()).toEqual({ ran: true });
      expect(w.jobs()).toMatchObject([
        { id: jobId, state: "QUEUED", completion_code: null, request_authority: "manual", runs: 1 },
      ]);
      expect(runsOf(w, jobId)).toEqual([{ attempt: 1, ...SHUTDOWN_RUN }]);

      await w.rebuild();
      expect(await w.work()).toEqual({ ran: true });
      expect(w.posts).toEqual(["COMMENT"]);
      expect(w.job(jobId)).toMatchObject({ state: "COMPLETED", completion_code: "completed_publication" });
      expect(await w.work()).toEqual({ ran: false });
    } finally {
      w.close();
    }
  },
  T,
);

test(
  "a worker shutdown during a fenced review POST does not requeue the job; reconciliation settles it without a second POST",
  async () => {
    const { w, jobId } = await assigned();
    try {
      const claimToken = () =>
        w.database.sqlite
          .query<{ claim_token: string }, [string]>("SELECT claim_token FROM review_jobs WHERE id = ?")
          .get(jobId)!.claim_token;
      let whileFenced: unknown;
      // The POST is fenced and in flight when the deploy lands; its response is then lost.
      w.live.failPost = true;
      w.live.onPost = async () => {
        whileFenced = {
          actions: w.actions(),
          requeued: w.repositories.requeueInterruptedReviewJob(jobId, claimToken(), {
            phase: "operator",
            code: "claim_cancelled",
            reason: "review worker shutdown",
          }),
          job: w.job(jobId)?.state,
        };
        await w.worker.stopReviewRuntime?.();
      };
      expect(await w.work()).toEqual({ ran: true });
      expect(whileFenced).toEqual({ actions: ["POST_FENCED"], requeued: false, job: "RUNNING" });
      expect(w.job(jobId)).toMatchObject({ state: "CANCELLED", completion_code: "publication_ambiguous" });

      await w.rebuild();
      expect(await w.work()).toEqual({ ran: false });
      w.live.failPost = false;
      for (let pass = 0; pass < 4 && w.job(jobId)?.completion_code !== "publication_absent"; pass += 1) {
        w.database.sqlite.exec(
          "UPDATE action_reservations SET updated_at = '2000-01-01T00:00:00.000Z' WHERE state IN ('AMBIGUOUS','RECONCILING')",
        );
        await w.controlPass();
      }
      expect(w.job(jobId)).toMatchObject({ state: "FAILED", completion_code: "publication_absent" });
      expect(w.actions()).toEqual(["ABSENT"]);
      expect(await w.work()).toEqual({ ran: false });
      expect(w.posts).toEqual(["APPROVE"]);
      expect(w.counts.launches).toBe(1);
    } finally {
      w.close();
    }
  },
  T,
);

test(
  "a worker shutdown that lands after a review POST was fenced cancels the job as before instead of requeueing it",
  async () => {
    const { w, jobId } = await assigned();
    try {
      // The POST outcome is lost, and the shutdown surfaces only after publication returned.
      w.live.failPost = true;
      const ran = await runOneReview(w.repositories, async (job) => {
        await w.worker.executeReview(job);
        throw new DOMException("review worker shutdown", "AbortError");
      });
      expect(ran).toBeTrue();
      expect(w.actions()).toEqual(["AMBIGUOUS"]);
      expect(w.job(jobId)).toMatchObject({ state: "CANCELLED", completion_code: "claim_cancelled", runs: 1 });
      await w.rebuild();
      expect(await w.work()).toEqual({ ran: false });
      expect(w.posts).toEqual(["APPROVE"]);
    } finally {
      w.close();
    }
  },
  T,
);

test(
  "a worker shutdown does not use up the deadline bound: the review still gets its third deadline attempt",
  async () => {
    const { w, jobId } = await assigned("passed-only", { timeoutMs: 300 });
    try {
      w.session.mode = "hang";
      const deadlineRun = { state: "CANCELLED", outcome_code: "review_session_stale" };
      // First deadline expiry, then a deploy interrupts the retried analysis.
      expect(await w.work()).toEqual({ ran: true });
      expect(w.job(jobId)).toMatchObject({ state: "QUEUED", completion_code: "review_session_stale" });
      elapseDeferral(w);
      stopWorkerDuringAnalysis(w);
      expect(await w.work()).toEqual({ ran: true });
      expect(w.job(jobId)).toMatchObject({ state: "QUEUED", completion_code: null, retry_not_before: null });
      await w.rebuild();
      // The second expiry defers again: the interrupted run was not an attempt.
      expect(await w.work()).toEqual({ ran: true });
      expect(w.job(jobId)).toMatchObject({ state: "QUEUED", completion_code: "review_session_stale" });
      elapseDeferral(w);
      // Having hit the deadline twice, the review is interrupted again ...
      stopWorkerDuringAnalysis(w);
      expect(await w.work()).toEqual({ ran: true });
      expect(w.job(jobId)).toMatchObject({ state: "QUEUED", completion_code: null });
      await w.rebuild();
      // ... and still runs its third deadline attempt, which is the last.
      expect(await w.work()).toEqual({ ran: true });
      expect(w.job(jobId)).toMatchObject({ state: "FAILED", completion_code: "review_session_stale" });
      expect(runsOf(w, jobId)).toEqual([
        { attempt: 1, ...deadlineRun },
        { attempt: 2, ...SHUTDOWN_RUN },
        { attempt: 3, ...deadlineRun },
        { attempt: 4, ...SHUTDOWN_RUN },
        { attempt: 5, state: "FAILED", outcome_code: "review_session_stale" },
      ]);
      expect(w.counts.launches).toBe(5);
      expect(await w.work()).toEqual({ ran: false });
      expect(w.posts).toEqual([]);
    } finally {
      w.close();
    }
  },
  T,
);

// A queued review that is claimed after these changes ends with the same code, before any analysis.
for (const [change, code] of [
  ["the head moved", "head_changed"],
  ["the pull request closed", "pull_request_closed"],
] as const)
  test(
    `a review requeued by a worker shutdown after ${change} is claimed and ends ${code} without posting`,
    async () => {
      const { w, jobId } = await assigned();
      try {
        // GitHub changes during the analysis; the control plane has not observed it yet.
        stopWorkerDuringAnalysis(w, () => {
          if (change === "the head moved") w.live.headSha = "d".repeat(40);
          else w.live.state = "CLOSED";
        });
        expect(await w.work()).toEqual({ ran: true });
        expect(w.job(jobId)).toMatchObject({ state: "QUEUED", runs: 1 });

        await w.rebuild();
        expect(await w.work()).toEqual({ ran: true });
        expect(w.job(jobId)).toMatchObject({ state: "CANCELLED", completion_code: code, runs: 2 });
        expect(w.counts.launches).toBe(1);
        expect(w.posts).toEqual([]);
        expect(w.actions()).toEqual([]);

        // The control plane then observes GitHub: only a new head is reviewed, as its own job.
        await w.controlPass();
        expect(await w.work()).toEqual({ ran: change === "the head moved" });
        expect(w.jobs()).toMatchObject([
          { id: jobId, head_sha: HEAD_A, state: "CANCELLED", completion_code: code },
          ...(change === "the head moved" ? [{ head_sha: "d".repeat(40), state: "COMPLETED" }] : []),
        ]);
        expect(w.posts).toEqual(change === "the head moved" ? ["APPROVE"] : []);
      } finally {
        w.close();
      }
    },
    T,
  );

// Ordinary events while a review runs. A review is the analysis of one exact head: once claimed, a description
// edit or a CI change on that head neither cancels it, nor re-analyses it, nor refuses its POST. If the posted
// review turns out wrong, the operator presses Retry.
const HEAD_D = "d".repeat(40);
const EDITED_BODY = "Review body, edited while the review runs";
const RUNNING_CI = ciRollupChecks<Check>("PENDING", [
  { name: "CI", state: "in_progress", bucket: "pending", link: null, workflow: null, running: true },
]);
const LATE_CHECK: Check = {
  name: "lint",
  state: "success",
  bucket: "pass",
  link: null,
  workflow: null,
  running: false,
};

/** The `edited` pull_request webhook the daemon receives for a title or body change. */
async function deliverEditedWebhook(w: World, deliveryId: string): Promise<void> {
  w.repositories.upsertRepository({ ...w.configured, githubHost: "github.com", useWebhook: true });
  await dispatchDaemonWebhook(
    w.repositories,
    w.control,
    {
      deliveryId,
      event: "pull_request",
      payload: {
        action: "edited",
        number: 7,
        repository: { full_name: "acme/widget", html_url: "https://github.com/acme/widget" },
        pull_request: { number: 7, head: { sha: w.live.headSha }, base: { sha: BASE }, title: "ignored", body: "x" },
        sender: { login: "contributor" },
      },
    },
    createProductionPassedReviewDispatcher(w.repositories, gjcReviewPolicyDigest()),
  );
}

/** A passing observation of the head as GitHub shows it now, as discovery or a check webhook delivers it. */
async function observeHeadAgain(w: World): Promise<void> {
  const observation = await w.control.refreshCi(w.configured, 7, w.live.headSha);
  if (observation === undefined) throw new Error("expected a CI observation");
  await createProductionPassedReviewDispatcher(w.repositories, gjcReviewPolicyDigest())(observation);
}

/** Nothing reviews the pull request again: the control plane and the worker each get another turn. */
async function expectSettled(w: World, posts: readonly string[], launches: number): Promise<void> {
  await w.poll();
  expect(await w.work()).toEqual({ ran: false });
  await w.controlPass();
  expect(await w.work()).toEqual({ ran: false });
  expect(w.posts).toEqual([...posts]);
  expect(w.counts.launches).toBe(launches);
}

for (const via of ["CI poll", "edited webhook"] as const)
  test(
    `a description edit observed by the ${via} during an automatic review: the review is posted once, without a second analysis`,
    async () => {
      const { w, jobId } = await assigned();
      try {
        w.session.hook = async () => {
          w.live.body = EDITED_BODY;
          if (via === "edited webhook") await deliverEditedWebhook(w, "edited-mid-run");
          await w.poll();
          expect(w.jobs()).toMatchObject([{ id: jobId, state: "RUNNING" }]);
        };
        expect(await w.work()).toEqual({ ran: true });
        expect(w.jobs()).toMatchObject([
          { id: jobId, head_sha: HEAD_A, state: "COMPLETED", completion_code: "completed_publication", runs: 1 },
        ]);
        expect(w.actions()).toEqual(["CONFIRMED"]);
        await expectSettled(w, ["APPROVE"], 1);
        await observeHeadAgain(w);
        await expectSettled(w, ["APPROVE"], 1);
      } finally {
        w.close();
      }
    },
    T,
  );

test(
  "a description edit during a manual review: the review is posted once, without a second analysis",
  async () => {
    const { w, jobId } = await manualSubmitted();
    try {
      w.session.hook = async () => {
        w.live.body = EDITED_BODY;
        await w.poll();
      };
      expect(await w.work()).toEqual({ ran: true });
      expect(w.jobs()).toMatchObject([
        { id: jobId, state: "COMPLETED", completion_code: "completed_publication", request_authority: "manual" },
      ]);
      await expectSettled(w, ["COMMENT"], 1);
      // Nor does a later observation of the edited head queue it again.
      await observeHeadAgain(w);
      await expectSettled(w, ["COMMENT"], 1);
    } finally {
      w.close();
    }
  },
  T,
);

for (const [change, steps] of [
  ["a check re-runs (passing, pending, passing)", [RUNNING_CI, PASSED]],
  ["a late extra check appears", [ciRollupChecks<Check>("SUCCESS", [...PASSED, LATE_CHECK])]],
  ["required CI turns red", [FAILED_CI]],
] as const)
  test(
    `${change} during a review: the review is posted once for the analysed head, without a second analysis`,
    async () => {
      const { w, jobId } = await assigned();
      try {
        w.session.hook = async () => {
          for (const checks of steps) {
            w.live.checks = checks;
            await w.poll();
            expect(w.jobs()).toMatchObject([{ id: jobId, state: "RUNNING" }]);
          }
        };
        expect(await w.work()).toEqual({ ran: true });
        expect(w.jobs()).toMatchObject([
          { id: jobId, head_sha: HEAD_A, state: "COMPLETED", completion_code: "completed_publication", runs: 1 },
        ]);
        await expectSettled(w, ["APPROVE"], 1);
      } finally {
        w.close();
      }
    },
    T,
  );

for (const via of ["dashboard", "cli"] as const)
  test(
    `a manual submit from the ${via} while an assigned review runs on the same head returns that review; one review is posted`,
    async () => {
      const { w, jobId } = await assigned();
      try {
        w.session.hook = async () => {
          if (via === "dashboard")
            expect(await w.http("/dashboard/api/reviews", { pullRequestUrl: PR_URL })).toMatchObject({
              status: 200,
              body: { status: "live", jobId, jobState: "RUNNING" },
            });
          else
            expect(await w.cli(["review", "request", PR_URL])).toMatchObject({
              exit: 0,
              out: { ok: true, data: { outcome: "live", jobId } },
            });
          expect(w.jobs()).toMatchObject([{ id: jobId, state: "RUNNING", request_authority: "assignment", runs: 1 }]);
        };
        expect(await w.work()).toEqual({ ran: true });
        expect(w.jobs()).toMatchObject([
          { id: jobId, state: "COMPLETED", completion_code: "completed_publication", runs: 1 },
        ]);
        await expectSettled(w, ["APPROVE"], 1);
      } finally {
        w.close();
      }
    },
    T,
  );

test(
  "a head moved during a review: nothing is posted for the old head and the new head is reviewed once",
  async () => {
    const { w, jobId } = await assigned();
    try {
      w.session.hook = async () => {
        w.live.headSha = HEAD_D;
        w.observeRequest();
        await w.poll();
      };
      expect(await w.work()).toEqual({ ran: true });
      expect(w.posts).toEqual([]);
      expect(w.job(jobId)).toMatchObject({ head_sha: HEAD_A, state: "CANCELLED", completion_code: "head_changed" });
      await w.controlPass();
      expect(await w.work()).toEqual({ ran: true });
      expect(w.jobs()).toMatchObject([
        { id: jobId, head_sha: HEAD_A, state: "CANCELLED" },
        { head_sha: HEAD_D, state: "COMPLETED", completion_code: "completed_publication" },
      ]);
      await expectSettled(w, ["APPROVE"], 2);
    } finally {
      w.close();
    }
  },
  T,
);

for (const [change, requirePassedCi, apply] of [
  [
    "a description edit",
    true,
    (w: World) => {
      w.live.body = EDITED_BODY;
    },
  ],
  [
    "a check re-run",
    false,
    (w: World) => {
      w.live.checks = RUNNING_CI;
    },
  ],
  [
    "a check re-run",
    true,
    (w: World) => {
      w.live.checks = RUNNING_CI;
    },
  ],
  [
    "required CI turning red",
    true,
    (w: World) => {
      w.live.checks = FAILED_CI;
    },
  ],
] as const)
  test(
    `${change} while a review is queued${requirePassedCi ? " (required CI)" : ""}: the review is neither lost nor posted twice`,
    async () => {
      const { w } = await assigned("passed-only", { requirePassedCi });
      try {
        apply(w);
        await w.poll();
        // The review stays queued. With required CI its card shows the head's CI as observed; with CI off
        // PR-only reads create no CI observation and the card stays a plain queued card.
        const running = w.live.checks.some((check) => check.running);
        const failed = w.live.checks.some((check) => check.bucket === "fail");
        expect(w.jobs()).toMatchObject([{ state: "QUEUED", runs: 0 }]);
        const card = await w.card();
        expect(card).toMatchObject({
          kind: "QUEUED",
          tag: requirePassedCi ? (running ? "CI RUNNING" : failed ? "CI FAILED" : "QUEUED") : "QUEUED",
          ...(requirePassedCi
            ? { ciObservation: { status: running ? "PENDING" : failed ? "FAILED" : "PASSED" } }
            : { gate: { kind: "NONE" } }),
        });
        if (!requirePassedCi) expect(card).not.toHaveProperty("ciObservation");
        // CI passes again; the queued review is claimed only now.
        w.live.checks = PASSED;
        await w.poll();
        expect(await w.work()).toEqual({ ran: true });
        expect(w.jobs().filter((job) => job.state === "COMPLETED")).toHaveLength(1);
        await expectSettled(w, ["APPROVE"], 1);
      } finally {
        w.close();
      }
    },
    T,
  );

test(
  "a description edit and a CI re-run between the POST fence and its confirmation leave exactly one review",
  async () => {
    const { w, jobId } = await assigned();
    try {
      w.live.onPost = async () => {
        w.live.body = EDITED_BODY;
        w.live.checks = RUNNING_CI;
        await w.poll();
        w.live.checks = PASSED;
        await w.poll();
        expect(w.actions()).toEqual(["POST_FENCED"]);
      };
      expect(await w.work()).toEqual({ ran: true });
      expect(w.job(jobId)).toMatchObject({ state: "COMPLETED", completion_code: "completed_publication" });
      expect(w.actions()).toEqual(["CONFIRMED"]);
      await expectSettled(w, ["APPROVE"], 1);
    } finally {
      w.close();
    }
  },
  T,
);

// A dashboard Stop applies to the head that was stopped. That head is not run again until Retry; a new head
// of the same pull request is reviewed by the usual automatic path.
const HEAD_H2 = "e".repeat(40);

test(
  "a stopped head is not run again by polling or a restart, and Retry on its card runs it at once",
  async () => {
    const { w, jobId } = await stoppedFromDashboard();
    try {
      const launches = w.counts.launches;
      expect(await w.card()).toMatchObject({ tag: "STOPPED", jobId, retryable: true });
      for (let pass = 0; pass < 3; pass += 1) {
        await w.poll();
        await w.controlPass();
        expect(await w.work()).toEqual({ ran: false });
      }
      // A daemon restart: new control and worker runtimes over the same database.
      await w.rebuild();
      await w.controlPass();
      expect(await w.work()).toEqual({ ran: false });
      expect(w.counts.launches).toBe(launches);
      expect(w.posts).toEqual([]);
      expect(await w.card()).toMatchObject({ tag: "STOPPED", jobId, retryable: true });

      expect(await w.http("/dashboard/api/retry", { jobId })).toEqual({
        status: 202,
        body: { status: "requeued", jobId },
      });
      expect(await w.work()).toEqual({ ran: true });
      expect(w.counts.launches - launches).toBe(1);
      expect(w.posts).toEqual(["APPROVE"]);
      expect(w.job(jobId)).toMatchObject({ head_sha: HEAD_A, state: "COMPLETED" });
    } finally {
      w.close();
    }
  },
  T,
);

test(
  "after a Stop, a push with the review request still open is admitted and reviewed once; the stopped head is not",
  async () => {
    const { w, jobId } = await stoppedFromDashboard();
    try {
      const launches = w.counts.launches;
      expect(await w.card()).toMatchObject({ tag: "STOPPED", jobId });
      w.live.headSha = HEAD_H2;
      w.observeRequest();
      await w.controlPass();
      expect(await w.card()).toMatchObject({ headSha: HEAD_H2 });
      expect(await w.work()).toEqual({ ran: true });
      expect(w.counts.launches - launches).toBe(1);
      expect(w.posts).toEqual(["APPROVE"]);
      expect(w.jobs()).toMatchObject([
        { id: jobId, head_sha: HEAD_A, state: "CANCELLED", completion_code: "cancelled_by_dashboard" },
        { head_sha: HEAD_H2, state: "COMPLETED", completion_code: "completed_publication" },
      ]);
      // Neither polling nor a restart runs either head again.
      await w.rebuild();
      await expectSettled(w, ["APPROVE"], launches + 1);
      expect(w.job(jobId)).toMatchObject({ state: "CANCELLED", completion_code: "cancelled_by_dashboard" });
    } finally {
      w.close();
    }
  },
  T,
);

// A review POST left unresolved on an old head does not refuse a manual review of the current head; on its own
// head it still does, since a second review could then be posted.
test(
  "an unresolved POST on an old head: a manual review of the new head runs and publishes once; the old head is refused",
  async () => {
    const { w, jobId } = await assigned();
    try {
      w.live.failPost = true;
      expect(await w.work()).toEqual({ ran: true });
      w.live.failPost = false;
      expect(w.job(jobId)).toMatchObject({
        head_sha: HEAD_A,
        state: "CANCELLED",
        completion_code: "publication_ambiguous",
      });
      expect(w.actions()).toEqual(["AMBIGUOUS"]);

      // The old head itself is still refused while its POST is unresolved.
      expect(await w.http("/dashboard/api/reviews", { pullRequestUrl: PR_URL })).toMatchObject({
        status: 409,
        body: { status: "publication_unresolved" },
      });
      expect(w.jobs()).toHaveLength(1);
      expect(await w.work()).toEqual({ ran: false });

      // The pull request moves on; the operator asks for a review of the new head.
      w.live.headSha = HEAD_H2;
      w.live.requested = false;
      expect(await w.http("/dashboard/api/reviews", { pullRequestUrl: PR_URL })).toMatchObject({
        status: 202,
        body: { status: "accepted" },
      });
      expect(w.jobs()).toMatchObject([
        { id: jobId, head_sha: HEAD_A },
        { head_sha: HEAD_H2, state: "QUEUED", request_authority: "manual" },
      ]);
      expect(await w.work()).toEqual({ ran: true });
      expect(w.posts).toHaveLength(2);
      expect(w.jobs()[1]).toMatchObject({
        head_sha: HEAD_H2,
        state: "COMPLETED",
        completion_code: "completed_publication",
      });
      expect(w.live.reviews).toHaveLength(1);
      expect(w.live.reviews[0]).toMatchObject({ commitId: HEAD_H2 });
      expect(await w.work()).toEqual({ ran: false });
    } finally {
      w.close();
    }
  },
  T,
);

// A retry reviews the head GitHub reports now, so only an unresolved POST of that head refuses it; the old head's
// ambiguous POST does not.
test(
  "a retry after the head moved past an unresolved POST reviews the new head once and leaves the old head's POST alone",
  async () => {
    const { w, jobId } = await assigned();
    try {
      w.live.failPost = true;
      expect(await w.work()).toEqual({ ran: true });
      w.live.failPost = false;
      expect(w.job(jobId)).toMatchObject({ head_sha: HEAD_A, completion_code: "publication_ambiguous" });
      expect(w.actions()).toEqual(["AMBIGUOUS"]);

      // The pull request moves on; no review of the new head exists yet.
      w.live.headSha = HEAD_H2;
      w.live.requested = false;
      expect(await w.http("/dashboard/api/retry", { jobId })).toMatchObject({
        status: 202,
        body: { status: "requeued" },
      });
      expect(w.jobs()).toMatchObject([
        { id: jobId, head_sha: HEAD_A },
        { head_sha: HEAD_H2, state: "QUEUED", request_authority: "manual" },
      ]);
      expect(await w.work()).toEqual({ ran: true });
      expect(w.jobs()[1]).toMatchObject({
        head_sha: HEAD_H2,
        state: "COMPLETED",
        completion_code: "completed_publication",
      });
      expect(w.posts).toHaveLength(2);
      expect(w.live.reviews).toHaveLength(1);
      expect(w.live.reviews[0]).toMatchObject({ commitId: HEAD_H2 });
      expect(await w.work()).toEqual({ ran: false });
      expect(w.posts).toHaveLength(2);
    } finally {
      w.close();
    }
  },
  T,
);

test(
  "after a Stop, a manual review of a new head without a request takes over the card: QUEUED, then RUNNING",
  async () => {
    const { w, jobId } = await stoppedFromDashboard();
    try {
      const launches = w.counts.launches;
      expect(await w.card()).toMatchObject({ kind: "INACTIVE", tag: "STOPPED", jobId, headSha: HEAD_A });

      // The pull request moves on and nobody requests the reviewer; the operator queues the new head by hand.
      w.live.headSha = HEAD_H2;
      w.live.requested = false;
      // The next pass clears head A's review request; until then its request card would own the pull request.
      await w.controlPass();
      expect(w.jobs()).toHaveLength(1);
      expect(await w.card()).toMatchObject({ kind: "INACTIVE", tag: "STOPPED", jobId, headSha: HEAD_A });
      expect(await w.http("/dashboard/api/reviews", { pullRequestUrl: PR_URL })).toMatchObject({
        status: 202,
        body: { status: "accepted" },
      });
      const queued = w.jobs()[1];
      expect(queued).toMatchObject({ head_sha: HEAD_H2, state: "QUEUED", request_authority: "manual" });
      expect(await w.card()).toMatchObject({ kind: "QUEUED", jobId: queued!.id, headSha: HEAD_H2 });

      let running: CardView | undefined;
      w.session.hook = async () => {
        running = await w.card();
      };
      expect(await w.work()).toEqual({ ran: true });
      expect(running).toMatchObject({ kind: "RUNNING", jobId: queued!.id, headSha: HEAD_H2 });
      expect(w.counts.launches - launches).toBe(1);
      // An unrequested manual review posts a comment.
      expect(w.posts).toEqual(["COMMENT"]);
      expect(w.jobs()).toMatchObject([
        { id: jobId, head_sha: HEAD_A, state: "CANCELLED", completion_code: "cancelled_by_dashboard" },
        { id: queued!.id, head_sha: HEAD_H2, state: "COMPLETED", completion_code: "completed_publication" },
      ]);
    } finally {
      w.close();
    }
  },
  T,
);

// A change of a setting in the review identity moves queued and running reviews back to the queue under the new
// identity; a review whose POST is already fenced is left to publication reconciliation.

test(
  "a setting change leaves a review whose POST is unresolved to reconciliation; nothing is posted twice",
  async () => {
    const { w, jobId } = await assigned();
    try {
      // The POST reaches GitHub, but its response is lost.
      w.live.failPost = true;
      w.live.onPost = () => {
        const submittedAt = new Date().toISOString();
        w.live.requested = false;
        w.live.reviews.push({
          id: 456,
          state: "APPROVED",
          commitId: HEAD_A,
          login: "reviewer",
          submittedAt,
          body: w.live.postedBody!,
        });
        w.live.remoteReviews = [
          {
            id: 456,
            body: w.live.postedBody,
            user: { id: 101, login: "reviewer" },
            state: "APPROVED",
            commit_id: HEAD_A,
            submitted_at: submittedAt,
          },
        ];
      };
      const ran = await runOneReview(w.repositories, async (job) => {
        const result = await w.worker.executeReview(job);
        // The POST is AMBIGUOUS and the job still holds its claim when the operator changes a setting.
        expect(w.actions()).toEqual(["AMBIGUOUS"]);
        const before = w.job(jobId);
        expect(before).toMatchObject({ state: "RUNNING" });
        expect(
          await w.http("/dashboard/api/repositories/settings", { repositoryId: repository.id, requirePassedCi: false }),
        ).toMatchObject({ status: 200, body: { reviewsRequeued: false } });
        expect(w.job(jobId)).toEqual(before);
        expect(w.jobs()).toHaveLength(1);
        return result;
      });
      expect(ran).toBeTrue();
      w.live.failPost = false;
      expect(w.job(jobId)).toMatchObject({ state: "CANCELLED", completion_code: "publication_ambiguous" });
      for (let pass = 0; pass < 4 && w.actions()[0] !== "CONFIRMED"; pass += 1) {
        w.database.sqlite.exec(
          "UPDATE action_reservations SET updated_at = '2000-01-01T00:00:00.000Z' WHERE state IN ('AMBIGUOUS','RECONCILING')",
        );
        await w.controlPass();
      }
      expect(w.actions()).toEqual(["CONFIRMED"]);
      expect(w.job(jobId)).toMatchObject({ state: "COMPLETED", completion_code: "completed_publication" });
      await w.controlPass();
      expect(await w.work()).toEqual({ ran: false });
      expect(w.posts).toEqual(["APPROVE"]);
      expect(w.jobs()).toHaveLength(1);
    } finally {
      w.close();
    }
  },
  T,
);

test(
  "a review queued again by a setting change keeps every deadline attempt: the interrupted run is not one",
  async () => {
    const { w, jobId } = await assigned("passed-only", { timeoutMs: 300 });
    try {
      w.session.mode = "hang";
      const deadlineRun = { state: "CANCELLED", outcome_code: "review_session_stale" };
      // The first deadline expiry defers the review.
      expect(await w.work()).toEqual({ ran: true });
      expect(w.job(jobId)).toMatchObject({ state: "QUEUED", completion_code: "review_session_stale" });
      elapseDeferral(w);
      // The operator changes a setting while the retried analysis runs.
      w.session.hook = async () => {
        const claim = w.database.sqlite
          .query<{ claim_token: string }, [string]>("SELECT claim_token FROM review_jobs WHERE id = ?")
          .get(jobId)!;
        expect(
          await w.http("/dashboard/api/repositories/settings", {
            repositoryId: repository.id,
            requiredCiChecks: ["CI"],
          }),
        ).toMatchObject({ status: 200, body: { reviewsRequeued: true } });
        // What the review worker's heartbeat does when it finds its claim revoked (src/cli/daemon/review-worker.ts).
        expect(w.repositories.heartbeatReviewJob(jobId, claim.claim_token)).toBe("revoked");
        w.worker.abortReviewJob?.(latestClaim(w, jobId), "review claim revoked");
      };
      expect(await w.work()).toEqual({ ran: true });
      expect(w.job(jobId)).toMatchObject({ state: "CANCELLED", completion_code: "superseded_evidence_epoch" });
      expect(runsOf(w, jobId)).toEqual([
        { attempt: 1, ...deadlineRun },
        { attempt: 2, state: "CANCELLED", outcome_code: "superseded_evidence_epoch" },
      ]);
      const requeued = w.jobs()[1]!;
      expect(requeued).toMatchObject({ state: "QUEUED", request_authority: "assignment", runs: 0 });

      // Under the new settings the review has all its deadline attempts: two expiries defer it, the third fails it.
      await w.controlPass();
      expect(await w.work()).toEqual({ ran: true });
      expect(w.job(requeued.id)).toMatchObject({ state: "QUEUED", completion_code: "review_session_stale" });
      elapseDeferral(w);
      expect(await w.work()).toEqual({ ran: true });
      expect(w.job(requeued.id)).toMatchObject({ state: "QUEUED", completion_code: "review_session_stale" });
      elapseDeferral(w);
      expect(await w.work()).toEqual({ ran: true });
      expect(w.job(requeued.id)).toMatchObject({ state: "FAILED", completion_code: "review_session_stale" });
      expect(runsOf(w, requeued.id)).toEqual([
        { attempt: 1, ...deadlineRun },
        { attempt: 2, ...deadlineRun },
        { attempt: 3, state: "FAILED", outcome_code: "review_session_stale" },
      ]);
      expect(w.counts.launches).toBe(5);
      expect(w.posts).toEqual([]);
    } finally {
      w.close();
    }
  },
  T,
);

// A manual review that ends cancelled by an ordinary pull request event is shown in the Inactive lane with Retry,
// like a failed one. Both leave the dashboard once the control plane observes their pull request closed, when Retry
// is refused, and the closed pull request is not read again for them. After it is reopened, the operator runs the
// review again with `review retry` or a new request for the pull request.

for (const [ending, tag, code] of [
  ["cancelled because its pull request closed", "CANCELLED", "request_not_active"],
  ["failed before its pull request closed", "FAILED", "runtime_failure"],
] as const)
  for (const again of ["review retry", "a new request"] as const)
    test(
      `a manual review ${ending} leaves the dashboard while the pull request is closed; reopened, ${again} publishes it once`,
      async () => {
        const { w, jobId } = await manualSubmitted();
        try {
          if (tag === "FAILED") {
            w.session.mode = "throw";
            expect(await w.work()).toEqual({ ran: true, threw: "model backend exploded" });
            w.session.mode = "ok";
            expect(offersRetry(await w.card())).toBeTrue();
          }
          w.live.state = "CLOSED";
          await w.controlPass();
          expect(w.job(jobId)).toMatchObject({ state: tag, completion_code: code });
          expect(await w.card()).toBeUndefined();
          expect(await w.http("/dashboard/api/retry", { jobId })).toEqual({
            status: 409,
            body: { error: expect.stringContaining("is closed or merged"), code: "blocked_closed" },
          });
          expect(await w.work()).toEqual({ ran: false });
          // Later passes do not read the closed pull request for its ended review.
          const reads = w.counts.pullRequestReads;
          await w.controlPass();
          await w.controlPass();
          expect(w.counts.pullRequestReads).toBe(reads);

          w.live.state = "OPEN";
          if (again === "review retry")
            expect(await w.cli(["review", "retry", jobId])).toEqual({
              exit: 0,
              out: { ok: true, data: { outcome: "requeued" } },
              err: undefined,
            });
          else
            expect(await w.http("/dashboard/api/reviews", { pullRequestUrl: PR_URL })).toMatchObject({
              status: 202,
              body: { status: "accepted" },
            });
          expect(await w.work()).toEqual({ ran: true });
          expect(w.posts).toEqual(["COMMENT"]);
          await w.controlPass();
          expect(await w.work()).toEqual({ ran: false });
          expect(w.posts).toEqual(["COMMENT"]);
          expect(await w.card()).toMatchObject({ kind: "COMPLETED" });
        } finally {
          w.close();
        }
      },
      T,
    );

/** Runs pull request 7's review again after a reopen, as the operator does. */
async function runAgain(w: World, jobId: string, again: "review retry" | "a new request"): Promise<void> {
  if (again === "review retry")
    expect(await w.cli(["review", "retry", jobId])).toEqual({
      exit: 0,
      out: { ok: true, data: { outcome: "requeued" } },
      err: undefined,
    });
  else
    expect(await w.http("/dashboard/api/reviews", { pullRequestUrl: PR_URL })).toMatchObject({
      status: 202,
      body: { status: "accepted" },
    });
}

// The closure observed before a reopen does not hide the review the operator runs again afterwards: it has its card
// while queued (with Stop) and, when it fails, its Inactive card with Retry.
for (const [ending, again] of [
  ["CANCELLED", "review retry"],
  ["CANCELLED", "a new request"],
  ["FAILED", "review retry"],
] as const)
  test(
    `a manual review ${ending.toLowerCase()} around a closure and run again with ${again} after the reopen has its card; failing, it shows Retry`,
    async () => {
      const { w, jobId } = await manualSubmitted();
      try {
        if (ending === "FAILED") {
          w.session.mode = "throw";
          expect(await w.work()).toEqual({ ran: true, threw: "model backend exploded" });
        }
        w.live.state = "CLOSED";
        await w.controlPass();
        expect(w.job(jobId)).toMatchObject({ state: ending });
        expect(await w.card()).toBeUndefined();

        w.live.state = "OPEN";
        await runAgain(w, jobId, again);
        const [attempt, ...others] = w.jobs().filter((job) => job.state === "QUEUED");
        expect(others).toEqual([]);
        expect(await w.card()).toMatchObject({ kind: "QUEUED", jobId: attempt!.id, cancellation: { kind: "queued" } });

        w.session.mode = "throw";
        expect(await w.work()).toEqual({ ran: true, threw: "model backend exploded" });
        expect(w.job(attempt!.id)).toMatchObject({ state: "FAILED", completion_code: "runtime_failure" });
        for (let pass = 0; pass < 3; pass += 1) await w.controlPass();
        const card = await w.card();
        expect(card).toMatchObject({ kind: "INACTIVE", tag: "FAILED", jobId: attempt!.id });
        expect(offersRetry(card)).toBeTrue();
        w.session.mode = "ok";
        expect(await w.http("/dashboard/api/retry", { jobId: attempt!.id })).toMatchObject({ status: 202 });
        expect(await w.work()).toEqual({ ran: true });
        expect(w.posts).toEqual(["COMMENT"]);
        await w.controlPass();
        expect(await w.work()).toEqual({ ran: false });
        expect(w.posts).toEqual(["COMMENT"]);
      } finally {
        w.close();
      }
    },
    T,
  );

// A repository with automatic reviews off, or removed from the list, is not searched for completed reviews; the
// closure that cancels its manual review is recorded when the review is cancelled.
for (const repositoryState of ["automatic reviews off", "removed"] as const)
  for (const again of ["review retry", "a new request"] as const)
    test(
      `a manual review of a repository with ${repositoryState} cancelled by a closure leaves the dashboard; reopened, ${again} publishes it once`,
      async () => {
        const w = await makeWorld({ requested: false });
        try {
          if (repositoryState === "removed") expect(w.repositories.removeRepository(repository.id)).toBeTrue();
          else
            expect(
              await w.http("/dashboard/api/repositories/settings", { repositoryId: repository.id, enabled: false }),
            ).toMatchObject({ status: 200 });
          expect(await w.http("/dashboard/api/reviews", { pullRequestUrl: PR_URL })).toMatchObject({ status: 202 });
          const [job] = w.jobs();
          expect(job).toMatchObject({ state: "QUEUED", request_authority: "manual" });

          w.live.state = "CLOSED";
          await w.controlPass();
          expect(w.job(job!.id)).toMatchObject({ state: "CANCELLED", completion_code: "request_not_active" });
          expect(await w.card()).toBeUndefined();
          expect(await w.http("/dashboard/api/retry", { jobId: job!.id })).toEqual({
            status: 409,
            body: { error: expect.stringContaining("is closed or merged"), code: "blocked_closed" },
          });

          w.live.state = "OPEN";
          await runAgain(w, job!.id, again);
          expect(await w.work()).toEqual({ ran: true });
          expect(w.posts).toEqual(["COMMENT"]);
          await w.controlPass();
          expect(await w.work()).toEqual({ ran: false });
          expect(w.posts).toEqual(["COMMENT"]);
        } finally {
          w.close();
        }
      },
      T,
    );

// With Require passed CI off the control plane does not end a review of a closed pull request; the worker does when
// it claims it, and records the closure or merge as discovery would.
for (const ending of ["CLOSED", "MERGED"] as const)
  test(
    `a manual review of a repository with automatic reviews and required CI off, ${ending.toLowerCase()} before it is claimed, leaves the dashboard${ending === "CLOSED" ? "; reopened, review retry publishes it once" : " and is never posted"}`,
    async () => {
      const w = await makeWorld({ requested: false, requirePassedCi: false });
      try {
        expect(
          await w.http("/dashboard/api/repositories/settings", { repositoryId: repository.id, enabled: false }),
        ).toMatchObject({ status: 200 });
        expect(await w.http("/dashboard/api/reviews", { pullRequestUrl: PR_URL })).toMatchObject({ status: 202 });
        const [job] = w.jobs();
        expect(job).toMatchObject({ state: "QUEUED", request_authority: "manual" });

        w.live.state = ending;
        await w.controlPass();
        expect(await w.work()).toEqual({ ran: true });
        expect(w.job(job!.id)).toMatchObject({ state: "CANCELLED" });
        expect(w.counts.launches).toBe(0);
        await w.controlPass();
        expect(await w.card()).toBeUndefined();
        expect(await w.http("/dashboard/api/retry", { jobId: job!.id })).toEqual({
          status: 409,
          body: { error: expect.stringContaining("is closed or merged"), code: "blocked_closed" },
        });
        expect(await w.work()).toEqual({ ran: false });
        expect(w.posts).toEqual([]);

        if (ending === "CLOSED") {
          w.live.state = "OPEN";
          await runAgain(w, job!.id, "review retry");
          expect(await w.work()).toEqual({ ran: true });
          expect(w.posts).toEqual(["COMMENT"]);
          await w.controlPass();
          expect(await w.work()).toEqual({ ran: false });
          expect(w.posts).toEqual(["COMMENT"]);
        }
      } finally {
        w.close();
      }
    },
    T,
  );

/** Pull request 7's repository with automatic reviews off, or removed from the list. */
async function outsideTheList(w: World, repositoryState: "automatic reviews off" | "removed"): Promise<void> {
  if (repositoryState === "removed") expect(w.repositories.removeRepository(repository.id)).toBeTrue();
  else
    expect(
      await w.http("/dashboard/api/repositories/settings", { repositoryId: repository.id, enabled: false }),
    ).toMatchObject({ status: 200 });
}

// Completed-review discovery observes the closure or merge of a pull request whose ended manual review has a card,
// whether or not its repository has automatic reviews on or is in the list.
for (const repositoryState of ["automatic reviews off", "removed"] as const)
  for (const [ended, ending] of [
    ["queued", "MERGED"],
    ["failed", "CLOSED"],
    ["failed", "MERGED"],
  ] as const)
    test(
      `a manual review ${ended} in a repository with ${repositoryState} leaves the dashboard within one pass once its pull request is ${ending.toLowerCase()}`,
      async () => {
        const w = await makeWorld({ requested: false });
        try {
          await outsideTheList(w, repositoryState);
          expect(await w.http("/dashboard/api/reviews", { pullRequestUrl: PR_URL })).toMatchObject({ status: 202 });
          const [job] = w.jobs();
          if (ended === "failed") {
            w.session.mode = "throw";
            expect(await w.work()).toEqual({ ran: true, threw: "model backend exploded" });
            w.session.mode = "ok";
            expect(offersRetry(await w.card())).toBeTrue();
          }

          w.live.state = ending;
          await w.controlPass();
          expect(w.job(job!.id)).toMatchObject({ state: ended === "failed" ? "FAILED" : "CANCELLED" });
          expect(await w.card()).toBeUndefined();
          expect(await w.http("/dashboard/api/retry", { jobId: job!.id })).toEqual({
            status: 409,
            body: { error: expect.stringContaining("is closed or merged"), code: "blocked_closed" },
          });
          expect(await w.work()).toEqual({ ran: false });
          expect(w.posts).toEqual([]);

          if (ending === "CLOSED") {
            w.live.state = "OPEN";
            await runAgain(w, job!.id, "review retry");
            expect(await w.work()).toEqual({ ran: true });
            expect(w.posts).toEqual(["COMMENT"]);
          }
        } finally {
          w.close();
        }
      },
      T,
    );

test(
  "a failed manual review keeps its card and Retry after the account's latest review is dismissed; Retry publishes once",
  async () => {
    const { w, jobId } = await manualSubmitted();
    try {
      w.session.mode = "throw";
      expect(await w.work()).toEqual({ ran: true, threw: "model backend exploded" });
      w.session.mode = "ok";
      w.live.reviews.push({
        id: 99,
        state: "DISMISSED",
        commitId: HEAD_A,
        login: "reviewer",
        submittedAt: new Date().toISOString(),
      });
      await w.controlPass();
      expect(
        w.database.sqlite.query("SELECT status, stale_reason FROM completed_review_snapshots").all(),
      ).toContainEqual({ status: "STALE", stale_reason: "dismissed" });
      const card = await w.card();
      expect(card).toMatchObject({ kind: "INACTIVE", tag: "FAILED", jobId });
      expect(offersRetry(card)).toBeTrue();
      expect(await w.http("/dashboard/api/retry", { jobId })).toMatchObject({ status: 202 });
      expect(await w.work()).toEqual({ ran: true });
      expect(w.posts).toEqual(["COMMENT"]);
    } finally {
      w.close();
    }
  },
  T,
);

for (const tag of ["CANCELLED", "FAILED"] as const)
  test(
    `a manual review ${tag === "CANCELLED" ? "whose head moved while it ran" : "that failed before its head moved"} shows Retry; Retry reviews the current head once`,
    async () => {
      const { w, jobId } = await manualSubmitted();
      try {
        if (tag === "CANCELLED") {
          // The control plane observes GitHub while the review runs, and again after it ended.
          w.session.hook = async () => {
            w.live.headSha = HEAD_H2;
            await w.controlPass();
          };
          expect(await w.work()).toEqual({ ran: true });
          expect(w.job(jobId)).toMatchObject({ state: "CANCELLED", completion_code: "head_changed" });
        } else {
          w.session.mode = "throw";
          expect(await w.work()).toEqual({ ran: true, threw: "model backend exploded" });
          w.session.mode = "ok";
          expect(w.job(jobId)).toMatchObject({ state: "FAILED", completion_code: "runtime_failure" });
          w.live.headSha = HEAD_H2;
        }
        expect(w.posts).toEqual([]);
        await w.controlPass();
        const card = await w.card();
        expect(card).toMatchObject({ kind: "INACTIVE", lane: "Inactive", tag, jobId });
        expect(offersRetry(card)).toBeTrue();
        expect(await w.work()).toEqual({ ran: false });

        expect(await w.http("/dashboard/api/retry", { jobId })).toMatchObject({ status: 202 });
        expect(await w.work()).toEqual({ ran: true });
        expect(w.posts).toEqual(["COMMENT"]);
        expect(w.live.reviews).toMatchObject([{ commitId: HEAD_H2 }]);
        await w.controlPass();
        expect(await w.work()).toEqual({ ran: false });
        expect(w.posts).toEqual(["COMMENT"]);
        expect(await w.card()).toMatchObject({ kind: "COMPLETED", headSha: HEAD_H2 });
      } finally {
        w.close();
      }
    },
    T,
  );

// A setting changed and changed back while a manual review is live brings back the review's first row under its
// first identity; the row of the other identity stays superseded. When the review then ends without publishing, its
// card is the Inactive one with Retry, and Retry runs it.

/** A manual review of unrequested pull request 7, submitted under the identity the dashboard computes for the row. */
async function manualUnderComputedIdentity(options: { timeoutMs?: number } = {}): Promise<Built> {
  const w = await makeWorld({ requested: false, ...options });
  // Nothing is live, so nothing is queued again.
  for (const requirePassedCi of [false, true])
    expect(
      await w.http("/dashboard/api/repositories/settings", { repositoryId: repository.id, requirePassedCi }),
    ).toMatchObject({ status: 200, body: { reviewsRequeued: false } });
  expect(await w.http("/dashboard/api/reviews", { pullRequestUrl: PR_URL })).toMatchObject({ status: 202 });
  const [job] = w.jobs();
  expect(job).toMatchObject({ state: "QUEUED", request_authority: "manual" });
  return { w, jobId: job!.id };
}

/** requiredCiChecks changed and back: the identity goes A -> B -> A. */
async function changeSettingAndBack(w: World): Promise<void> {
  for (const requiredCiChecks of [["CI"], []] as const)
    expect(
      await w.http("/dashboard/api/repositories/settings", { repositoryId: repository.id, requiredCiChecks }),
    ).toMatchObject({ status: 200, body: { reviewsRequeued: true } });
}

/** The review is its first row again, queued; the row of the other identity is superseded. */
function expectFirstRowQueuedAgain(w: World, jobId: string): void {
  expect(w.jobs().map((job) => [job.id === jobId, job.state, job.completion_code])).toEqual([
    [true, "QUEUED", null],
    [false, "CANCELLED", "superseded_evidence_epoch"],
  ]);
}

/** The ended review's card is the Inactive one with Retry; Retry runs it and it publishes once. */
async function expectInactiveRetryPublishes(w: World, jobId: string, code: string): Promise<void> {
  expect(w.job(jobId)).toMatchObject({ state: "FAILED", completion_code: code });
  const card = await w.card();
  expect(card).toMatchObject({ kind: "INACTIVE", lane: "Inactive", tag: "FAILED", jobId });
  expect(offersRetry(card)).toBeTrue();
  w.session.mode = "ok";
  expect(await w.http("/dashboard/api/retry", { jobId })).toEqual({ status: 202, body: { status: "requeued", jobId } });
  expect(await w.work()).toEqual({ ran: true });
  expect(w.posts).toEqual(["COMMENT"]);
  await w.controlPass();
  expect(await w.work()).toEqual({ ran: false });
  expect(w.posts).toEqual(["COMMENT"]);
  expect(await w.card()).toMatchObject({ kind: "COMPLETED" });
}

test(
  "a manual review queued while a setting is changed and changed back, then failing, shows Retry; Retry publishes it",
  async () => {
    const { w, jobId } = await manualUnderComputedIdentity();
    try {
      await changeSettingAndBack(w);
      expectFirstRowQueuedAgain(w, jobId);
      await w.controlPass();
      w.session.mode = "throw";
      expect(await w.work()).toEqual({ ran: true, threw: "model backend exploded" });
      await expectInactiveRetryPublishes(w, jobId, "runtime_failure");
    } finally {
      w.close();
    }
  },
  T,
);

test(
  "a manual review running while a setting is changed and changed back, then failing, shows Retry; Retry publishes it",
  async () => {
    const { w, jobId } = await manualUnderComputedIdentity();
    try {
      w.session.hook = async () => {
        const claim = w.database.sqlite
          .query<{ claim_token: string }, [string]>("SELECT claim_token FROM review_jobs WHERE id = ?")
          .get(jobId)!;
        await changeSettingAndBack(w);
        // What the review worker's heartbeat does when it finds its claim revoked (src/cli/daemon/review-worker.ts).
        expect(w.repositories.heartbeatReviewJob(jobId, claim.claim_token)).toBe("revoked");
        w.worker.abortReviewJob?.(latestClaim(w, jobId), "review claim revoked");
      };
      expect(await w.work()).toEqual({ ran: true });
      expect(w.posts).toEqual([]);
      expectFirstRowQueuedAgain(w, jobId);
      await w.controlPass();
      w.session.mode = "throw";
      expect(await w.work()).toEqual({ ran: true, threw: "model backend exploded" });
      await expectInactiveRetryPublishes(w, jobId, "runtime_failure");
    } finally {
      w.close();
    }
  },
  T,
);

test(
  "a manual review queued while a setting is changed and changed back, then out of deadline attempts, shows Retry",
  async () => {
    const { w, jobId } = await manualUnderComputedIdentity({ timeoutMs: 300 });
    try {
      await changeSettingAndBack(w);
      expectFirstRowQueuedAgain(w, jobId);
      await w.controlPass();
      w.session.mode = "hang";
      for (let attempt = 0; attempt < 2; attempt += 1) {
        expect(await w.work()).toEqual({ ran: true });
        expect(w.job(jobId)).toMatchObject({ state: "QUEUED", completion_code: "review_session_stale" });
        elapseDeferral(w);
      }
      expect(await w.work()).toEqual({ ran: true });
      await expectInactiveRetryPublishes(w, jobId, "review_session_stale");
    } finally {
      w.close();
    }
  },
  T,
);

test(
  "a run stalled between reserving and fencing its POST while a setting is changed and changed back posts nothing; the review publishes once",
  async () => {
    const { w, jobId } = await manualUnderComputedIdentity();
    try {
      let reached!: () => void;
      let resume!: () => void;
      const reserved = new Promise<void>((resolve) => {
        reached = resolve;
      });
      w.live.onReserved = () => {
        reached();
        return new Promise<void>((resolve) => {
          resume = resolve;
        });
      };
      const stalled = w.work();
      await reserved;
      expect(w.actions()).toEqual(["RESERVED"]);
      await changeSettingAndBack(w);
      expectFirstRowQueuedAgain(w, jobId);

      // The review runs again under its first identity while the old run still holds its place before the fence.
      await w.controlPass();
      expect(await w.work()).toEqual({ ran: true });
      expect(w.job(jobId)).toMatchObject({ state: "COMPLETED", completion_code: "completed_publication" });
      expect(w.posts).toEqual(["COMMENT"]);

      // The old run resumes: its POST is refused at the fence.
      resume();
      await stalled;
      expect(w.posts).toEqual(["COMMENT"]);
      expect(w.job(jobId)).toMatchObject({ state: "COMPLETED", completion_code: "completed_publication" });
      await w.controlPass();
      expect(await w.work()).toEqual({ ran: false });
      expect(w.posts).toEqual(["COMMENT"]);
      expect(await w.card()).toMatchObject({ kind: "COMPLETED" });
    } finally {
      w.close();
    }
  },
  T,
);

// A manual request is an explicit operator action: it starts a new review unless a review of the pull request is
// queued or running, whatever became of earlier reviews of the head. It is refused only when the pull request is
// closed or merged, or when a review POST for the requested head is unresolved.

/** A manual request from the dashboard and its HTTP answer. */
const requestFromDashboard = (w: World) => w.http("/dashboard/api/reviews", { pullRequestUrl: PR_URL });

/** A manual review of pull request 7, published by the worker. */
async function manualPublished(): Promise<Built> {
  const built = await manualSubmitted();
  expect(await built.w.work()).toEqual({ ran: true });
  expect(built.w.job(built.jobId)).toMatchObject({ state: "COMPLETED", completion_code: "completed_publication" });
  expect(built.w.posts).toEqual(["COMMENT"]);
  return built;
}

/** An assigned review of pull request 7, published by the worker. */
async function assignedPublished(): Promise<Built> {
  const built = await assigned();
  expect(await built.w.work()).toEqual({ ran: true });
  expect(built.w.job(built.jobId)).toMatchObject({ state: "COMPLETED", completion_code: "completed_publication" });
  expect(built.w.posts).toEqual(["APPROVE"]);
  return built;
}

/** The request is accepted from the dashboard, a new review runs and posts once, and nothing runs after it. */
async function expectNewReviewPosted(w: World, postsBefore: number): Promise<string> {
  const response = await requestFromDashboard(w);
  expect(response.status).toBe(202);
  expect(response.body).toMatchObject({ status: "accepted" });
  const jobId = response.body.jobId as string;
  expect(response.body.message).toBe(`Review queued (job ${jobId}).`);
  expect(w.job(jobId)).toMatchObject({ state: "QUEUED", request_authority: "manual" });
  await w.controlPass();
  expect(await w.work()).toEqual({ ran: true });
  expect(w.job(jobId)).toMatchObject({ state: "COMPLETED", completion_code: "completed_publication" });
  expect(w.posts).toHaveLength(postsBefore + 1);
  await w.poll();
  await w.controlPass();
  expect(await w.work()).toEqual({ ran: false });
  expect(w.posts).toHaveLength(postsBefore + 1);
  return jobId;
}

for (const [origin, build] of [
  ["a manual", manualPublished],
  ["an assigned", assignedPublished],
] as const)
  test(
    `after ${origin} review is published, a manual request for the unchanged head runs a new review that posts once`,
    async () => {
      const { w } = await build();
      try {
        const launches = w.counts.launches;
        await expectNewReviewPosted(w, 1);
        expect(w.counts.launches).toBe(launches + 1);
        // The second review of the head is intended; a CLI request then starts a third.
        const cli = await w.cli(["review", "request", PR_URL]);
        expect(cli.exit).toBe(0);
        expect(cli.out).toMatchObject({ ok: true, data: { outcome: "accepted" } });
        expect(await w.work()).toEqual({ ran: true });
        expect(w.posts).toHaveLength(3);
      } finally {
        w.close();
      }
    },
    T,
  );

for (const change of ["base", "description"] as const)
  test(
    `after a manual review is published, a manual request after a ${change} change runs a new review that posts once`,
    async () => {
      const { w } = await manualPublished();
      try {
        if (change === "base") w.live.baseSha = "f".repeat(40);
        else w.live.body = "Review body, edited after the review was published";
        await expectNewReviewPosted(w, 1);
        expect(w.live.reviews.at(-1)).toMatchObject({ commitId: HEAD_A });
      } finally {
        w.close();
      }
    },
    T,
  );

test(
  "a manual request while a review of the pull request is queued answers with that review and queues nothing",
  async () => {
    const { w, jobId } = await manualSubmitted();
    try {
      const jobs = w.jobs();
      const response = await requestFromDashboard(w);
      expect(response).toMatchObject({ status: 200, body: { status: "live", jobId, jobState: "QUEUED" } });
      expect(response.body.message).toBe(
        `A review of this pull request is already queued (job ${jobId}); no second review was queued.`,
      );
      const cli = await w.cli(["review", "request", PR_URL]);
      expect(cli.exit).toBe(0);
      expect(cli.out).toMatchObject({ ok: true, data: { outcome: "live", jobId } });
      expect((cli.out as { data: { message: string } }).data.message).toContain(`already queued (job ${jobId})`);
      expect(w.jobs()).toEqual(jobs);
      expect(await w.work()).toEqual({ ran: true });
      expect(await w.work()).toEqual({ ran: false });
      expect(w.posts).toEqual(["COMMENT"]);
    } finally {
      w.close();
    }
  },
  T,
);

test(
  "a manual request while a review of the pull request is running answers with that review and queues nothing",
  async () => {
    const { w, jobId } = await assignedPublished();
    try {
      // A new manual review of the published head is queued and then running.
      const queuedId = (await requestFromDashboard(w)).body.jobId as string;
      w.session.hook = async () => {
        const response = await requestFromDashboard(w);
        expect(response).toMatchObject({
          status: 200,
          body: { status: "live", jobId: queuedId, jobState: "RUNNING" },
        });
        expect(response.body.message).toBe(
          `A review of this pull request is already running (job ${queuedId}); no second review was queued.`,
        );
        const cli = await w.cli(["review", "request", PR_URL]);
        expect(cli.exit).toBe(0);
        expect(cli.out).toMatchObject({ ok: true, data: { outcome: "live", jobId: queuedId } });
        expect(w.jobs()).toMatchObject([{ id: jobId, state: "RUNNING" }]);
      };
      expect(await w.work()).toEqual({ ran: true });
      expect(w.jobs()).toMatchObject([{ id: jobId, state: "COMPLETED", completion_code: "completed_publication" }]);
      expect(w.posts).toEqual(["APPROVE", "COMMENT"]);
      await expectSettled(w, ["APPROVE", "COMMENT"], 2);
    } finally {
      w.close();
    }
  },
  T,
);

test(
  "an explicit manual request discards stale CI but still queues after a newer current-policy PENDING snapshot",
  async () => {
    const w = await makeWorld({ requested: false });
    const refreshCi = w.control.refreshCi.bind(w.control);
    let fenceId: string | undefined;
    let snapshotsAfterFence: unknown[] = [];
    const refresh = spyOn(w.control, "refreshCi").mockImplementation(async (...args) => {
      const observation = await refreshCi(...args);
      expect(observation).toMatchObject({ status: "PASSED", ciSnapshotCursor: null });
      fenceId = w.repositories.recordCiSnapshot(
        repository.id,
        7,
        HEAD_A,
        "PENDING",
        undefined,
        false,
        undefined,
        w.configured,
      );
      snapshotsAfterFence = w.database.sqlite.query("SELECT * FROM ci_snapshots ORDER BY rowid").all();
      return observation;
    });
    try {
      const response = await requestFromDashboard(w);
      expect(fenceId).toBeString();
      expect(w.repositories.captureCiObservationCursor(repository.id, 7)).toBe(fenceId!);
      expect(w.database.sqlite.query("SELECT * FROM ci_snapshots ORDER BY rowid").all()).toEqual(snapshotsAfterFence);
      expect(response).toMatchObject({ status: 202, body: { status: "accepted" } });
      expect(w.jobs()).toMatchObject([{ id: response.body.jobId, state: "QUEUED", request_authority: "manual" }]);
      refresh.mockRestore();
      expect(await w.work()).toEqual({ ran: true });
      expect(await w.work()).toEqual({ ran: false });
      expect(w.posts).toEqual(["COMMENT"]);
    } finally {
      refresh.mockRestore();
      w.close();
    }
  },
  T,
);

test(
  "two manual requests in a row (a double click) queue one review that posts once",
  async () => {
    const { w } = await manualPublished();
    try {
      const [first, second] = await Promise.all([requestFromDashboard(w), requestFromDashboard(w)]);
      const answers = [first!, second!].sort((a, b) => b.status - a.status);
      expect(answers[0]).toMatchObject({ status: 202, body: { status: "accepted" } });
      const jobId = answers[0]!.body.jobId as string;
      expect(answers[1]).toMatchObject({ status: 200, body: { status: "live", jobId, jobState: "QUEUED" } });
      expect(w.jobs().filter((job) => job.state === "QUEUED")).toHaveLength(1);
      expect(await w.work()).toEqual({ ran: true });
      expect(await w.work()).toEqual({ ran: false });
      expect(w.posts).toEqual(["COMMENT", "COMMENT"]);
    } finally {
      w.close();
    }
  },
  T,
);

test(
  "a manual request for a closed pull request is refused as closed and queues nothing",
  async () => {
    const { w } = await manualPublished();
    try {
      w.live.state = "CLOSED";
      const jobs = w.jobs();
      const response = await requestFromDashboard(w);
      expect(response).toMatchObject({
        status: 409,
        body: {
          status: "closed",
          code: "closed",
          error: "The pull request is closed or merged; no review was queued.",
        },
      });
      const cli = await w.cli(["review", "request", PR_URL]);
      expect(cli.exit).toBe(4);
      expect(cli.err).toEqual({
        ok: false,
        error: { code: "CONFLICT", message: "The pull request is closed or merged; no review was queued. (closed)" },
      });
      expect(w.jobs()).toEqual(jobs);
      expect(await w.work()).toEqual({ ran: false });
      expect(w.posts).toEqual(["COMMENT"]);
    } finally {
      w.close();
    }
  },
  T,
);

test(
  "a manual request while a review POST of the head is unresolved is refused with that reason and queues nothing",
  async () => {
    const { w, jobId } = await manualSubmitted();
    try {
      w.live.failPost = true;
      expect(await w.work()).toEqual({ ran: true });
      w.live.failPost = false;
      expect(w.job(jobId)).toMatchObject({ state: "CANCELLED", completion_code: "publication_ambiguous" });
      expect(w.actions()).toEqual(["AMBIGUOUS"]);
      const message =
        "A review POST for the pull request's current head is unresolved; no review was queued. Request again after it is reconciled.";
      expect(await requestFromDashboard(w)).toMatchObject({
        status: 409,
        body: { status: "publication_unresolved", code: "publication_unresolved", error: message },
      });
      const cli = await w.cli(["review", "request", PR_URL]);
      expect(cli.exit).toBe(4);
      expect(cli.err).toEqual({
        ok: false,
        error: { code: "CONFLICT", message: `${message} (publication_unresolved)` },
      });
      expect(w.jobs()).toHaveLength(1);
      expect(await w.work()).toEqual({ ran: false });
    } finally {
      w.close();
    }
  },
  T,
);

test(
  "a manual request after a failed manual review of the head runs a new review that posts once",
  async () => {
    const { w, jobId } = await manualSubmitted();
    try {
      w.session.mode = "throw";
      expect(await w.work()).toEqual({ ran: true, threw: "model backend exploded" });
      expect(w.job(jobId)).toMatchObject({ state: "FAILED" });
      w.session.mode = "ok";
      expect(await expectNewReviewPosted(w, 0)).toBe(jobId);
    } finally {
      w.close();
    }
  },
  T,
);

test(
  "a manual request after a Stop releases the stop like Retry and runs a new review that posts once",
  async () => {
    const { w, jobId } = await stoppedFromDashboard();
    try {
      expect(await w.card()).toMatchObject({ tag: "STOPPED", jobId });
      expect(await expectNewReviewPosted(w, 0)).toBe(jobId);
      expect(await w.card()).toMatchObject({ kind: "COMPLETED" });
      // Neither polling nor a restart runs the head again.
      await w.rebuild();
      await expectSettled(w, ["APPROVE"], 2);
    } finally {
      w.close();
    }
  },
  T,
);

test(
  "a manual request while an automatic review of the head is queued takes it over as the same review; it posts once",
  async () => {
    const { w, jobId } = await assigned();
    try {
      // The queued automatic review becomes the manual one (it no longer waits for required CI).
      expect(await requestFromDashboard(w)).toMatchObject({ status: 202, body: { status: "accepted", jobId } });
      expect(w.jobs()).toMatchObject([{ id: jobId, state: "QUEUED", request_authority: "manual" }]);
      expect(await requestFromDashboard(w)).toMatchObject({
        status: 200,
        body: { status: "live", jobId, jobState: "QUEUED" },
      });
      expect(await w.work()).toEqual({ ran: true });
      expect(w.job(jobId)).toMatchObject({ state: "COMPLETED", completion_code: "completed_publication" });
      await expectSettled(w, ["APPROVE"], 1);
    } finally {
      w.close();
    }
  },
  T,
);

test(
  "a manual request after the head moved supersedes the queued review of the old head; the new head posts once",
  async () => {
    const { w, jobId } = await manualSubmitted();
    try {
      w.live.headSha = HEAD_H2;
      const response = await requestFromDashboard(w);
      expect(response).toMatchObject({ status: 202, body: { status: "accepted" } });
      const newId = response.body.jobId as string;
      expect(newId).not.toBe(jobId);
      expect(w.jobs()).toMatchObject([
        { id: jobId, head_sha: HEAD_A, state: "CANCELLED" },
        { id: newId, head_sha: HEAD_H2, state: "QUEUED", request_authority: "manual" },
      ]);
      expect(await w.work()).toEqual({ ran: true });
      expect(w.job(newId)).toMatchObject({ state: "COMPLETED", completion_code: "completed_publication" });
      expect(w.live.reviews).toMatchObject([{ commitId: HEAD_H2 }]);
      await expectSettled(w, ["COMMENT"], 1);
    } finally {
      w.close();
    }
  },
  T,
);

test(
  "a manual request after a Stop whose admission then fails keeps the stop",
  async () => {
    const { w, jobId } = await stoppedFromDashboard();
    try {
      const refuse = spyOn(w.repositories, "enqueueReviewForPassedHead").mockReturnValue(null);
      try {
        expect(await requestFromDashboard(w)).toMatchObject({ status: 409, body: { status: "stale" } });
      } finally {
        refuse.mockRestore();
      }
      expect(await w.card()).toMatchObject({ tag: "STOPPED", jobId });
      await w.controlPass();
      expect(await w.work()).toEqual({ ran: false });
      expect(await w.card()).toMatchObject({ tag: "STOPPED", jobId });
      expect(w.posts).toEqual([]);
    } finally {
      w.close();
    }
  },
  T,
);

// A completion (a confirmed publication, a remote formal review) no longer decides the pull request's card once
// its newest attempt was requested after it: a manual request that runs a published head again shows that attempt.

/** The card of a review queued again on a published head: QUEUED, with its job and Stop. */
async function expectQueuedCardOf(w: World, jobId: string): Promise<void> {
  for (const pass of [false, true]) {
    if (pass) await w.controlPass();
    const card = await w.card();
    expect(card).toMatchObject({ kind: "QUEUED", jobId, cancellation: { kind: "queued" } });
  }
}

/** The run fails: the card offers Retry, and Retry posts once; the new publication then has the card. */
async function expectFailedRunRetried(w: World, jobId: string, postsBefore: readonly string[]): Promise<void> {
  w.session.mode = "throw";
  expect(await w.work()).toEqual({ ran: true, threw: "model backend exploded" });
  expect(w.job(jobId)).toMatchObject({ state: "FAILED", completion_code: "runtime_failure" });
  for (let pass = 0; pass < 2; pass += 1) await w.controlPass();
  const failed = await w.card();
  expect(failed).toMatchObject({ kind: "INACTIVE", tag: "FAILED", jobId });
  expect(offersRetry(failed)).toBeTrue();
  w.session.mode = "ok";
  expect(await w.http("/dashboard/api/retry", { jobId })).toMatchObject({ status: 202 });
  expect(await w.card()).toMatchObject({ kind: "QUEUED", jobId, cancellation: { kind: "queued" } });
  expect(await w.work()).toEqual({ ran: true });
  expect(w.posts).toEqual([...postsBefore, "COMMENT"]);
  await w.controlPass();
  expect(await w.work()).toEqual({ ran: false });
  expect(w.posts).toEqual([...postsBefore, "COMMENT"]);
  expect(await w.card()).toMatchObject({ kind: "COMPLETED", submittedAt: w.live.reviews.at(-1)!.submittedAt });
}

for (const [origin, build] of [
  ["a manual", manualPublished],
  ["an assigned", assignedPublished],
] as const)
  for (const discovered of [true, false])
    test(
      `after ${origin} review is published (${discovered ? "discovered" : "not yet discovered"}), a manual request's run has its card while queued and, failing, shows Retry`,
      async () => {
        const { w, jobId } = await build();
        try {
          if (discovered) await w.controlPass();
          expect(await w.card()).toMatchObject({ kind: "COMPLETED" });
          const postsBefore = [...w.posts];
          const response = await requestFromDashboard(w);
          expect(response).toMatchObject({ status: 202, body: { status: "accepted", jobId } });
          await expectQueuedCardOf(w, jobId);
          await expectFailedRunRetried(w, jobId, postsBefore);
        } finally {
          w.close();
        }
      },
      T,
    );

test(
  "after a manual review is published, a manual request's run that publishes shows the new publication's card",
  async () => {
    const { w, jobId } = await manualPublished();
    try {
      await w.controlPass();
      const first = await w.card();
      expect(first).toMatchObject({ kind: "COMPLETED", submittedAt: w.live.reviews[0]!.submittedAt });
      expect(await requestFromDashboard(w)).toMatchObject({ status: 202, body: { jobId } });
      await expectQueuedCardOf(w, jobId);
      expect(await w.work()).toEqual({ ran: true });
      expect(w.posts).toEqual(["COMMENT", "COMMENT"]);
      for (const pass of [false, true]) {
        if (pass) await w.controlPass();
        expect(await w.card()).toMatchObject({ kind: "COMPLETED", submittedAt: w.live.reviews[1]!.submittedAt });
      }
    } finally {
      w.close();
    }
  },
  T,
);

test(
  "a published review, a closure and a reopen: a manual request's run has its card while queued and, failing, shows Retry",
  async () => {
    const { w, jobId } = await manualPublished();
    try {
      await w.controlPass();
      w.live.state = "CLOSED";
      await w.controlPass();
      w.live.state = "OPEN";
      await w.controlPass();
      const postsBefore = [...w.posts];
      expect(await requestFromDashboard(w)).toMatchObject({ status: 202, body: { status: "accepted", jobId } });
      await expectQueuedCardOf(w, jobId);
      await expectFailedRunRetried(w, jobId, postsBefore);
    } finally {
      w.close();
    }
  },
  T,
);

// A newer attempt that has no card of its own (an automatic one whose review request was removed) does not hide
// the published review: the completion it superseded stays the card.
for (const phase of ["queued", "failed"] as const)
  test(
    `an assigned review is published, re-requested and the request removed while the new attempt is ${phase}: the published review keeps its card`,
    async () => {
      const { w, jobId } = await assignedPublished();
      try {
        await w.controlPass();
        expect(await w.card()).toMatchObject({ kind: "COMPLETED" });
        // The author requests the review again on the same head: a new automatic attempt is admitted.
        w.live.requested = true;
        w.live.requestedAt = new Date(Date.now() + 1_000).toISOString();
        w.observeRequest();
        await w.controlPass();
        expect(w.job(jobId)).toMatchObject({ state: "QUEUED", request_authority: "assignment" });
        expect(await w.card()).toMatchObject({ kind: "QUEUED", jobId });
        if (phase === "failed") {
          w.session.mode = "throw";
          expect(await w.work()).toEqual({ ran: true, threw: "model backend exploded" });
          expect(w.job(jobId)).toMatchObject({ state: "FAILED" });
        }
        // The author removes the request again.
        w.live.requested = false;
        for (let pass = 0; pass < 2; pass += 1) {
          await w.controlPass();
          expect(await w.card()).toMatchObject({ kind: "COMPLETED" });
        }
      } finally {
        w.close();
      }
    },
    T,
  );

const LINT: Check = { name: "lint", state: "success", bucket: "pass", link: null, workflow: null, running: false };
/** The newest review job row, with the columns a requeue would move. */
const newestJobRow = (w: World) =>
  w.database.sqlite
    .query<{ id: string; state: string; requested_at: string; evidence_epoch: string }, []>(
      "SELECT id, state, requested_at, evidence_epoch FROM review_jobs ORDER BY rowid DESC LIMIT 1",
    )
    .get();

/** One light-pass CI refresh as refreshPendingCi does it (src/cli/daemon/lifecycle.ts): refreshCiBatch, then admission. */
async function pollBatch(w: World): Promise<void> {
  const dispatchPassedReview = createProductionPassedReviewDispatcher(w.repositories, gjcReviewPolicyDigest());
  const pending = w.repositories.listPendingCiObservations(4, true);
  const refreshed = await w.control.refreshCiBatch!(
    w.configured,
    pending.map((entry) => ({ pullRequestNumber: entry.pullRequestNumber, headSha: entry.headSha })),
  );
  for (const entry of pending) {
    const observation = refreshed.get(`${entry.pullRequestNumber}:${entry.headSha.toLowerCase()}`);
    if (observation === undefined) continue;
    const effective: CiObservation =
      entry.reviewRequestAt === undefined ? observation : { ...observation, reviewRequestAt: entry.reviewRequestAt };
    if (effective.status === "PASSED" && !effective.running) await dispatchPassedReview(effective);
    else processCiObservation(w.repositories, effective);
  }
}

test(
  "with required checks and another check, the CI refresh paths agree: a failed automatic review stays failed",
  async () => {
    const w = await makeWorld({ requiredCiChecks: ["CI"] });
    try {
      w.live.checks = ciRollupChecks<Check>("SUCCESS", [...PASSED, LINT]);
      await w.controlPass();
      expect(newestJobRow(w)).toMatchObject({ state: "QUEUED" });
      w.session.mode = "throw";
      expect(await w.work()).toEqual({ ran: true, threw: "model backend exploded" });
      const failed = newestJobRow(w)!;
      expect(failed.state).toBe("FAILED");
      // Many cadences of both CI refresh paths: the single-head refresh and the lifecycle's batch refresh.
      for (let cadence = 0; cadence < 4; cadence += 1) {
        await w.poll();
        await pollBatch(w);
        await w.controlPass();
        expect(newestJobRow(w)).toEqual(failed);
        expect(await w.work()).toEqual({ ran: false });
      }
      expect(w.counts.launches).toBe(1);
    } finally {
      w.close();
    }
  },
  T,
);

test(
  "with required checks and another check, a queued automatic review keeps its place across CI refreshes",
  async () => {
    const w = await makeWorld({ requiredCiChecks: ["CI"] });
    try {
      w.live.checks = ciRollupChecks<Check>("SUCCESS", [...PASSED, LINT]);
      await w.controlPass();
      const queued = newestJobRow(w)!;
      expect(queued.state).toBe("QUEUED");
      for (let cadence = 0; cadence < 4; cadence += 1) {
        await Bun.sleep(5);
        await w.poll();
        await Bun.sleep(5);
        await pollBatch(w);
        await w.controlPass();
        expect(newestJobRow(w)).toEqual(queued);
      }
    } finally {
      w.close();
    }
  },
  T,
);

test(
  "merged at the head this account requested changes on, after a later comment reply by the account: merged without fix",
  async () => {
    const w = await makeWorld();
    try {
      w.live.reviews.push(
        {
          id: 200,
          state: "CHANGES_REQUESTED",
          commitId: HEAD_A,
          login: "reviewer",
          submittedAt: "2026-09-03T01:00:00Z",
          body: "Please fix.",
        },
        {
          id: 201,
          state: "COMMENTED",
          commitId: HEAD_A,
          login: "reviewer",
          submittedAt: "2026-09-03T02:00:00Z",
          body: "A reply in the thread.",
        },
      );
      w.live.state = "MERGED";
      const observation = await w.control.refreshCi(w.configured, 7, HEAD_A);
      expect(observation?.endedPullRequest).toMatchObject({ status: "MERGED", reviewState: "CHANGES_REQUESTED" });
      w.repositories.recordCompletedReviewSnapshot(observation!.endedPullRequest!);
      expect(await w.card()).toMatchObject({ kind: "COMPLETED", tag: "MERGED WITHOUT FIX" });
    } finally {
      w.close();
    }
  },
  T,
);

test(
  "a publication preflight that keeps failing before the intent ends FAILED after three runs, and Retry runs it at once",
  async () => {
    const w = await makeWorld({ loginPin: "reviewer" });
    try {
      w.live.checks = PASSED;
      w.observeRequest();
      const admitted = processCiObservation(w.repositories, (await w.control.refreshCi(w.configured, 7, HEAD_A))!);
      const jobId = admitted.job!.id;
      const states: string[] = [];
      for (let run = 0; run < 6 && w.job(jobId)?.state !== "FAILED"; run += 1) {
        // Keep pre-checkout authentication valid; fail each attempt only after
        // analysis, at the publication preflight this scenario exercises.
        w.live.account = { ...w.live.account, login: "reviewer" };
        w.session.hook = () => {
          w.live.account = { ...w.live.account, login: "renamed-reviewer" };
        };
        elapseDeferral(w);
        expect(await w.work()).toEqual({ ran: true });
        states.push(`${w.job(jobId)?.state}:${w.job(jobId)?.completion_code}`);
      }
      expect(states).toEqual([
        "QUEUED:publication_prepost_transient",
        "QUEUED:publication_prepost_transient",
        "FAILED:publication_prepost_transient",
      ]);
      expect(w.counts.launches).toBe(3);
      expect(w.posts).toEqual([]);
      elapseDeferral(w);
      expect(await w.work()).toEqual({ ran: false });
      const card = await w.card();
      expect(card).toMatchObject({ jobId, retryable: true });
      expect(offersRetry(card)).toBeTrue();

      // The operator sets the account's login back and retries.
      w.live.account = { ...w.live.account, login: "reviewer" };
      expect(await w.cli(["review", "retry", jobId])).toEqual({
        exit: 0,
        out: { ok: true, data: { outcome: "requeued" } },
        err: undefined,
      });
      expect(await w.work()).toEqual({ ran: true });
      expect(w.counts.launches).toBe(4);
      expect(w.posts).toEqual(["APPROVE"]);
      expect(w.job(jobId)).toMatchObject({ state: "COMPLETED", completion_code: "completed_publication" });
    } finally {
      w.close();
    }
  },
  T,
);

test(
  "a manual review of an unrequested pull request carrying a deleted account's review publishes once",
  async () => {
    const { w, jobId } = await manualSubmitted();
    try {
      w.live.deletedAccountReview = true;
      for (let run = 0; run < 4 && w.job(jobId)?.state === "QUEUED"; run += 1) {
        elapseDeferral(w);
        expect(await w.work()).toEqual({ ran: true });
      }
      expect(w.job(jobId)).toMatchObject({ state: "COMPLETED", completion_code: "completed_publication" });
      expect(w.counts.launches).toBe(1);
      expect(w.posts).toEqual(["COMMENT"]);
    } finally {
      w.close();
    }
  },
  T,
);

/** The review POST is lost and did not land on GitHub: its action is AMBIGUOUS. */
async function postLost(): Promise<Built> {
  const built = await assigned();
  const { w, jobId } = built;
  w.live.failPost = true;
  expect(await w.work()).toEqual({ ran: true });
  w.live.failPost = false;
  expect(w.job(jobId)).toMatchObject({ state: "CANCELLED", completion_code: "publication_ambiguous" });
  expect(w.actions()).toEqual(["AMBIGUOUS"]);
  return built;
}

/** Reconciliation passes with the absence quiescence window elapsed each time. */
async function reconcile(w: World, passes: number): Promise<void> {
  for (let pass = 0; pass < passes; pass += 1) {
    w.database.sqlite.exec(
      "UPDATE action_reservations SET updated_at = '2000-01-01T00:00:00.000Z' WHERE state IN ('AMBIGUOUS','RECONCILING')",
    );
    await w.controlPass();
  }
}

test(
  "a deleted account's review on the pull request does not keep a lost review POST from being found absent",
  async () => {
    const { w, jobId } = await postLost();
    try {
      w.live.deletedAccountReview = true;
      await reconcile(w, 3);
      expect(w.actions()).toEqual(["ABSENT"]);
      expect(w.job(jobId)).toMatchObject({ state: "FAILED", completion_code: "publication_absent" });
      expect(offersRetry(await w.card())).toBeTrue();
      expect(await w.http("/dashboard/api/retry", { jobId })).toEqual({
        status: 202,
        body: { status: "requeued", jobId },
      });
      expect(await w.work()).toEqual({ ran: true });
      expect(w.posts).toEqual(["APPROVE", "APPROVE"]);
      expect(w.job(jobId)).toMatchObject({ state: "COMPLETED", completion_code: "completed_publication" });
    } finally {
      w.close();
    }
  },
  T,
);

for (const via of ["dashboard", "cli"] as const)
  test(
    `${via}: a lost review POST that cannot reconcile after an account change is retried once the operator confirms it`,
    async () => {
      const { w, jobId } = await postLost();
      try {
        // The operator switches the token to another account and restarts the services.
        w.live.account = { login: "other-account", id: "202" };
        await w.rebuild();
        await reconcile(w, 3);
        expect(w.actions()).toEqual(["AMBIGUOUS"]);
        expect(await w.work()).toEqual({ ran: false });

        // The card offers Retry behind a confirmation; a plain retry is still refused and says how to confirm.
        const card = await w.card();
        expect(card).toMatchObject({ jobId, unresolvedPost: true });
        expect(offersRetry(card)).toBeFalse();
        expect(await w.http("/dashboard/api/retry", { jobId })).toEqual({
          status: 409,
          body: { error: expect.stringContaining("--unresolved-post"), code: "blocked_publication_unresolved" },
        });
        expect(await w.cli(["review", "retry", jobId])).toMatchObject({
          exit: 4,
          err: { ok: false, error: { code: "CONFLICT", message: expect.stringContaining("--unresolved-post") } },
        });
        expect(w.actions()).toEqual(["AMBIGUOUS"]);

        if (via === "dashboard") {
          // The confirmation names the head on the card.
          expect((await w.http("/dashboard/api/retry", { jobId, unresolvedPost: true })).status).toBe(400);
          expect(await w.http("/dashboard/api/retry", { jobId, unresolvedPost: true, headSha: HEAD_A })).toEqual({
            status: 202,
            body: { status: "requeued", jobId },
          });
        } else
          expect(await w.cli(["review", "retry", jobId, "--unresolved-post"])).toEqual({
            exit: 0,
            out: { ok: true, data: { outcome: "requeued" } },
            err: undefined,
          });
        expect(w.actions()).toEqual(["ABSENT"]);
        expect(
          w.database.sqlite
            .query<{ subject: string }, []>(
              "SELECT subject FROM audit_log WHERE event_type = 'publication.absent_confirmed_by_operator'",
            )
            .all(),
        ).toHaveLength(1);
        expect(w.jobs()).toMatchObject([{ id: jobId, state: "QUEUED" }]);

        expect(await w.work()).toEqual({ ran: true });
        expect(w.posts).toHaveLength(2);
        expect(w.job(jobId)).toMatchObject({ state: "COMPLETED", completion_code: "completed_publication" });
        await w.controlPass();
        expect(await w.work()).toEqual({ ran: false });
        expect(w.posts).toHaveLength(2);
      } finally {
        w.close();
      }
    },
    T,
  );

for (const via of ["dashboard", "cli"] as const)
  test(
    `${via}: a confirmed unresolved-POST retry is refused when GitHub's head is no longer the confirmed one`,
    async () => {
      const { w, jobId } = await postLost();
      try {
        w.live.account = { login: "other-account", id: "202" };
        await w.rebuild();
        await reconcile(w, 3);
        expect(w.actions()).toEqual(["AMBIGUOUS"]);
        // The pull request moved on after the operator looked at it.
        const moved = "9".repeat(40);
        w.live.headSha = moved;
        if (via === "dashboard")
          expect(await w.http("/dashboard/api/retry", { jobId, unresolvedPost: true, headSha: HEAD_A })).toEqual({
            status: 409,
            body: { error: expect.stringContaining("has a new head"), code: "blocked_head_changed" },
          });
        else
          expect(await w.cli(["review", "retry", jobId, "--unresolved-post"])).toMatchObject({
            exit: 4,
            err: { ok: false, error: { code: "CONFLICT", message: expect.stringContaining("has a new head") } },
          });
        expect(w.actions()).toEqual(["AMBIGUOUS"]);
        expect(
          w.database.sqlite
            .query(
              "SELECT COUNT(*) AS count FROM audit_log WHERE event_type = 'publication.absent_confirmed_by_operator'",
            )
            .get(),
        ).toEqual({ count: 0 });
      } finally {
        w.close();
      }
    },
    T,
  );

test(
  "the CLI's --unresolved-post on an older job of the pull request confirms the head of the newest attempt",
  async () => {
    const { w, jobId: older } = await assigned("passed-only", { notify: true });
    try {
      w.session.mode = "throw";
      expect(await w.work()).toEqual({ ran: true, threw: "model backend exploded" });
      // The pull request gets a new head; its review's POST is lost and cannot reconcile.
      const newHead = "4".repeat(40);
      w.live.headSha = newHead;
      w.live.requestedAt = new Date(Date.now() + 1_000).toISOString();
      w.observeRequest();
      await w.controlPass();
      const newest = w.jobs().find((job) => job.head_sha === newHead);
      expect(newest).toBeDefined();
      expect(newest!.id).not.toBe(older);
      w.session.mode = "ok";
      w.live.failPost = true;
      expect(await w.work()).toEqual({ ran: true });
      w.live.failPost = false;
      w.live.account = { login: "other-account", id: "202" };
      await w.rebuild();
      await reconcile(w, 3);
      expect(w.actions()).toEqual(["AMBIGUOUS"]);
      // The operator retries the older job id from a "Review failed" message; GitHub's head did not move.
      expect(await w.cli(["review", "retry", older, "--unresolved-post"])).toEqual({
        exit: 0,
        out: { ok: true, data: { outcome: "requeued" } },
        err: undefined,
      });
      expect(w.actions()).toEqual(["ABSENT"]);
      // The confirmation queues the retry; it is not a failed review (only the first run's failure was notified).
      expect(
        w.database.sqlite
          .query<{ payload_json: string }, []>("SELECT payload_json FROM outbox WHERE topic = 'review.failed'")
          .all()
          .map((row) => (JSON.parse(row.payload_json) as { code: string }).code),
      ).toEqual(["runtime_failure"]);
    } finally {
      w.close();
    }
  },
  T,
);

test(
  "a head-changed refusal says to retry plainly for the new head",
  async () => {
    const { w, jobId } = await postLost();
    try {
      w.live.account = { login: "other-account", id: "202" };
      await w.rebuild();
      await reconcile(w, 3);
      w.live.headSha = "9".repeat(40);
      expect(await w.http("/dashboard/api/retry", { jobId, unresolvedPost: true, headSha: HEAD_A })).toEqual({
        status: 409,
        body: {
          error: `The pull request of review job ${jobId} has a new head since the unresolved review POST was confirmed; nothing was settled or queued. Queue review, or run parang review retry ${jobId}, to review the new head (blocked_head_changed)`,
          code: "blocked_head_changed",
        },
      });
    } finally {
      w.close();
    }
  },
  T,
);

test(
  "review show reports the completion code of a review ended because its pull request was merged",
  async () => {
    const { w, jobId } = await assigned();
    try {
      w.live.state = "MERGED";
      await w.control.reconcileClosedPullRequest!(w.configured, 7, "MERGED", HEAD_A);
      expect(w.job(jobId)).toMatchObject({ state: "CANCELLED", completion_code: "pull_request_closed" });
      expect(await w.cli(["review", "show", jobId])).toMatchObject({
        exit: 0,
        out: { ok: true, data: { id: jobId, state: "CANCELLED", completionCode: "pull_request_closed" } },
      });
    } finally {
      w.close();
    }
  },
  T,
);

for (const code of [
  "superseded_evidence_epoch",
  "pull_request_closed",
  "publication_confirmed",
  "publication_authority_mismatch",
  "publication_marker_absent",
  "owner_confirmation_required",
  "github_rate_limited",
  "github_identity_unavailable",
])
  test(
    `review show reports the produced completion code ${code}`,
    async () => {
      const { w, jobId } = await assigned();
      try {
        w.database.sqlite.query("UPDATE review_jobs SET completion_code = ? WHERE id = ?").run(code, jobId);
        expect(await w.cli(["review", "show", jobId])).toMatchObject({
          exit: 0,
          out: { ok: true, data: { id: jobId, completionCode: code } },
        });
      } finally {
        w.close();
      }
    },
    T,
  );

test(
  "review show does not report a cancellation reason as a completion code",
  async () => {
    const { w, jobId } = await assigned();
    try {
      w.database.sqlite.query("UPDATE review_jobs SET completion_code = 'superseded_live_job' WHERE id = ?").run(jobId);
      const shown = await w.cli(["review", "show", jobId]);
      expect(shown).toMatchObject({ exit: 0, out: { ok: true, data: { id: jobId } } });
      expect((shown.out as { data: Record<string, unknown> }).data).not.toHaveProperty("completionCode");
    } finally {
      w.close();
    }
  },
  T,
);

// Issue #106, invariant 9: `parang update --rollback` restores a database from before reviews the
// new version published. The restored database queues those reviews again and knows nothing of the
// posts; for a manual review GitHub does not stop a second one either.
for (const kind of ["manual", "automatic"] as const)
  test(
    `a rollback after ${kind === "manual" ? "a manual" : "an automatic"} review was published never posts it again`,
    async () => {
      const directory = await mkdtemp(join(tmpdir(), "parang-rollback-"));
      const { w, jobId } = kind === "manual" ? await manualSubmitted() : await assigned();
      const restoredWorlds: World[] = [];
      try {
        // The update's backup, taken while the review was still queued.
        const backup = join(directory, "backup.sqlite");
        w.database.sqlite.exec(`VACUUM INTO '${backup}'`);
        const backupAt = new Date().toISOString();
        await Bun.sleep(5);
        // The new version runs the review and publishes it.
        expect(await w.work()).toEqual({ ran: true });
        expect(w.posts).toHaveLength(1);
        expect(w.actions()).toEqual(["CONFIRMED"]);
        const heads = publishedHeadsSince(w.database.sqlite, backupAt);
        expect(heads).toEqual([
          {
            repositoryId: "repo-1",
            pullRequestNumber: 7,
            headSha: HEAD_A,
            publishedAt: expect.any(String),
            state: "CONFIRMED",
          },
        ]);
        const restore = async (cancel: boolean): Promise<World> => {
          const path = join(directory, `restored-${cancel}.sqlite`);
          copyFileSync(backup, path);
          const database = new ParangDatabase(path);
          if (cancel)
            expect(cancelJobsOfHeads(database.sqlite, heads).map((job) => [job.id, job.requestAuthority])).toEqual([
              [jobId, kind === "manual" ? "manual" : "assignment"],
            ]);
          const restored = await makeWorld({ database, requested: kind !== "manual" });
          restoredWorlds.push(restored);
          // GitHub is as the new version left it: the review is posted.
          const cloned = structuredClone({ ...w.live, onPost: undefined, onReserved: undefined });
          Object.assign(restored.live, {
            ...cloned,
            checks: ciRollupChecks<Check>(w.live.checks.rollupState ?? null, cloned.checks),
          });
          return restored;
        };
        const rolledBack = await restore(true);
        expect(rolledBack.job(jobId)).toMatchObject({ state: "CANCELLED", completion_code: ROLLBACK_CANCEL_CODE });
        // Before discovery records the review posted before the rollback, nothing else in the restored
        // database knows of it: Retry is not offered and is refused, as for a published head.
        expect(offersRetry(await rolledBack.card())).toBeFalse();
        const refusal = `A review was already published for the head of job ${jobId} before a rollback; use Queue review to review it again (blocked_published_before_rollback)`;
        expect(await rolledBack.http("/dashboard/api/retry", { jobId })).toEqual({
          status: 409,
          body: { error: refusal, code: "blocked_published_before_rollback" },
        });
        expect(await rolledBack.cli(["review", "retry", jobId])).toMatchObject({
          exit: 4,
          err: { ok: false, error: { code: "CONFLICT", message: refusal } },
        });
        for (let pass = 0; pass < 2; pass += 1) {
          await rolledBack.controlPass();
          await rolledBack.poll();
          await rolledBack.work();
        }
        expect(rolledBack.posts).toEqual([]);
        expect(rolledBack.jobs().filter((job) => job.state === "QUEUED" || job.state === "RUNNING")).toEqual([]);
        // Queue review is the operator's way to review it again: a new manual request.
        expect(await rolledBack.http("/dashboard/api/reviews", { pullRequestUrl: PR_URL })).toMatchObject({
          status: 202,
        });
        expect(await rolledBack.work()).toEqual({ ran: true });
        expect(rolledBack.posts).toHaveLength(1);
        // Without the cancellation the restored manual review runs and posts a second review.
        if (kind === "manual") {
          const unprotected = await restore(false);
          expect(await unprotected.work()).toEqual({ ran: true });
          expect(unprotected.posts).toHaveLength(1);
        }
      } finally {
        for (const restored of restoredWorlds) restored.close();
        w.close();
        await rm(directory, { recursive: true, force: true });
      }
    },
    T,
  );

// The same job row claimed again while its previous run is still draining: the previous run's heartbeat finds
// its own claim revoked and must abort that run only, never the run of the new claim.
async function until(condition: () => boolean, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("condition not reached");
    await Bun.sleep(5);
  }
}

test(
  "local requeue keeps unproven fake admission checking after unwind",
  async () => {
    const { w, jobId } = await assigned();
    let entered = false;
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    w.onPullRequestRead = async () => {
      entered = true;
      await held;
    };
    let aborted = false;
    const stop = startReviewWorkerLifecycle(w.repositories, {
      ...w.worker,
      abortReviewJob: (claim, reason) => {
        w.worker.abortReviewJob?.(claim, reason);
        if (reason === "environment requeue requested") aborted = true;
      },
      reviewHeartbeatIntervalMs: 20,
      reviewPollIntervalMs: 5,
    });
    try {
      await stop.startupReady;
      await until(() => entered);
      w.database.sqlite.query("UPDATE compute_environments SET enabled=0,revision=revision+1 WHERE id='local'").run();
      const revision = w.repositories.computeEnvironments.get("local")!.revision;
      const targets = w.repositories.listEnvironmentRequeueTargets("local");
      expect(targets).toEqual([{ jobId, attempt: 1, pullRequestNumber: 7 }]);
      expect(w.repositories.beginEnvironmentRequeue("held-local", "local", revision, targets).items[0]?.state).toBe(
        "checking",
      );
      // The injected session omits the native producer registration. An absent
      // handoff must not authorize an abort; OPEN is not proof of a result-free exit.
      const run = w.database.sqlite
        .query<{ id: string }, [string]>("SELECT id FROM review_runs WHERE job_id=? AND state='RUNNING'")
        .get(jobId);
      if (!run) throw new Error("Expected the held local run");
      expect(w.repositories.shouldAbortLocalEnvironmentRequeue(jobId, run.id)).toBeFalse();
      expect(w.repositories.openLocalResultHandoff(jobId, run.id)).toBeTrue();
      expect(w.repositories.shouldAbortLocalEnvironmentRequeue(jobId, run.id)).toBeTrue();
      await until(() => aborted);
      expect(w.repositories.getEnvironmentRequeue("held-local")?.items[0]?.state).toBe("checking");
      release();
      await until(
        () =>
          w.database.sqlite
            .query<{ state: string }, [string]>("SELECT state FROM local_command_attempts_v1 WHERE job_id=?")
            .get(jobId)?.state === "CLOSED",
      );
      await stop();
      // The injected gateway and session cannot attest that all result
      // producers closed without handoff, even though the seam has returned.
      expect(w.repositories.getEnvironmentRequeue("held-local")?.items[0]?.state).toBe("checking");
      expect(w.counts.launches).toBe(0);
      expect(w.repositories.computeEnvironments.get("local")).toMatchObject({ running: 1, reserved: 0 });
      expect(w.database.sqlite.query("SELECT attempt FROM review_runs WHERE job_id=?").all(jobId)).toEqual([
        { attempt: 1 },
      ]);
      expect(w.posts).toEqual([]);
    } finally {
      release();
      await stop();
      w.close();
    }
  },
  T,
);

for (const sequence of ["Stop then Retry", "a setting changed and changed back"] as const)
  test(
    `${sequence} within one heartbeat: the earlier run is aborted, the new run of the same job publishes once`,
    async () => {
      const { w, jobId } = await assigned();
      // The first run's analysis hangs until it is aborted; the next one returns at once.
      w.session.mode = "hang";
      const stop = startReviewWorkerLifecycle(w.repositories, {
        ...w.worker,
        reviewHeartbeatIntervalMs: 200,
        reviewPollIntervalMs: 5,
      });
      try {
        await stop.startupReady;
        await until(() => w.counts.launches === 1);
        w.session.mode = "ok";
        if (sequence === "Stop then Retry") {
          const attempt = (await w.card())?.cancellation?.attempt;
          expect(await w.http("/dashboard/api/cancel", { jobId, attempt })).toMatchObject({ status: 200 });
          expect(await w.http("/dashboard/api/retry", { jobId })).toEqual({
            status: 202,
            body: { status: "requeued", jobId },
          });
        } else {
          expect(w.repositories.reconcileRepositoryPolicy(repository.id, "d".repeat(64))).toBeTrue();
          expect(w.repositories.reconcileRepositoryPolicy(repository.id, repository.reviewConfigId)).toBeTrue();
        }
        await until(() => w.posts.length === 1);
        // Several heartbeats of both runs pass.
        await Bun.sleep(800);
        expect(w.counts.launches).toBe(2);
        // The earlier run was aborted by its own heartbeat, before the worker stops.
        expect(w.sessionSignals.map((signal) => signal?.aborted)).toEqual([true, false]);
        expect(w.repositories.computeEnvironments.get("local")).toMatchObject({
          running: 0,
          reserved: 0,
          unresolved: 0,
        });
        expect(w.posts).toEqual(["APPROVE"]);
        expect(w.job(jobId)).toMatchObject({ state: "COMPLETED", completion_code: "completed_publication" });
        expect(
          w.jobs().filter((job) => job.state === "QUEUED" || job.state === "RUNNING" || job.state === "FAILED"),
        ).toEqual([]);
      } finally {
        await stop();
        w.close();
      }
    },
    T,
  );

// GitHub reads the worker cannot do without, outside the publication: a rate limit waits out its gate and is not
// counted; another transient GitHub failure is deferred 60 seconds and fails visibly on its third run.
const badGateway = () => new GhApiError(1, "HTTP 502: Bad Gateway");
const rateLimited = () => new GhRateLimitedError("rest_primary", Date.now() + 120_000);
const jobError = (w: World, jobId: string) =>
  w.database.sqlite.query<{ error: string | null }, [string]>("SELECT error FROM review_jobs WHERE id = ?").get(jobId)
    ?.error;
const failureNotices = (w: World) =>
  w.database.sqlite
    .query<{ count: number }, []>("SELECT COUNT(*) AS count FROM outbox WHERE topic = 'review.failed'")
    .get()?.count;

// Capture only fixture timers. Driving callbacks by hand orders reads and settlement without wall-clock sleeps.
function captureReviewTimers(matches: (ms: number) => boolean) {
  const timers: { delay: number; expire: () => void }[] = [];
  const original = globalThis.setTimeout;
  const spy = spyOn(globalThis, "setTimeout").mockImplementation(((
    callback: (...args: unknown[]) => void,
    delay?: number,
    ...args: unknown[]
  ) => {
    if (delay !== undefined && matches(delay)) {
      timers.push({ delay, expire: () => callback(...args) });
      return original(() => {}, 0);
    }
    return original(callback, delay, ...args);
  }) as typeof setTimeout);
  return { timers, restore: () => spy.mockRestore() };
}

const flushReviewCallbacks = () => new Promise<void>((resolve) => setImmediate(resolve));

test.each(["direct publication", "sealed publication retry", "post-analysis 502"] as const)(
  "fast remote analysis skips the redundant PR read (%s)",
  async (route) => {
    const preparing = Promise.withResolvers<void>();
    const dispatch = Promise.withResolvers<void>();
    const { w, jobId } = await assigned("passed-only", {
      remote: {
        beforeDispatch: async () => {
          preparing.resolve();
          await dispatch.promise;
        },
        analyze: async () => {
          if (route === "post-analysis 502") w.live.failPullRequestReads.push(badGateway());
        },
        acknowledge: async () => {
          if (route === "sealed publication retry") throw new Error("fixture lost the remote acknowledgement");
        },
      },
    });
    const clock = captureReviewTimers((ms) => ms === 60_000 || ms === 120_000);
    const reads = w.counts.pullRequestReads;
    const pending = w.work();
    try {
      await Promise.race([preparing.promise, pending]);
      expect(clock.timers).toEqual([]);
      expect(w.counts.pullRequestReads - reads).toBe(2); // admission + coherent snapshot
      dispatch.resolve();
      expect(await pending).toEqual({ ran: true });
      // Admission, post-analysis, and (when direct) both publication preflights. Previously one more read each.
      expect(w.counts.pullRequestReads - reads).toBe(route === "direct publication" ? 5 : 3);
      expect(clock.timers.map(({ delay }) => delay)).toEqual([120_000]);
      // Even a callback already queued for the old attempt must not read after settlement.
      const settledReads = w.counts.pullRequestReads;
      clock.timers[0]!.expire();
      if (route === "sealed publication retry") {
        expect(w.job(jobId)).toMatchObject({ state: "QUEUED", completion_code: "publication_prepost_transient" });
        expect(w.posts).toEqual([]);
        elapseDeferral(w);
        expect(await w.work()).toEqual({ ran: true });
        expect(w.counts.pullRequestReads - settledReads).toBe(4); // admission plus both publication preflights
      } else {
        await flushReviewCallbacks();
        expect(w.counts.pullRequestReads).toBe(settledReads);
      }
      expect(clock.timers.map(({ delay }) => delay)).toEqual([120_000]);
      expect(w.counts.launches).toBe(1);
      if (route === "post-analysis 502") {
        expect(w.job(jobId)).toMatchObject({ state: "QUEUED", completion_code: "github_unavailable" });
        expect(w.live.failPullRequestReads).toEqual([]);
        expect(w.actions()).toEqual([]);
        expect(w.posts).toEqual([]);
        return;
      }
      expect(w.posts).toEqual(["APPROVE"]);
      expect(w.job(jobId)).toMatchObject({ state: "COMPLETED", completion_code: "completed_publication" });
    } finally {
      dispatch.resolve();
      await pending;
      clock.restore();
      w.close();
    }
  },
  T,
);

test(
  "an active remote analysis polls at its configured interval, tolerates a 502 and cancels on closure",
  async () => {
    const entered = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const intervalMs = 1371;
    const { w, jobId } = await assigned("passed-only", {
      remote: {
        intervalMs,
        analyze: async (input) => {
          input.signal.addEventListener("abort", () => finish.resolve(), { once: true });
          entered.resolve();
          await finish.promise;
        },
      },
    });
    const clock = captureReviewTimers((ms) => ms === intervalMs);
    const reads = w.counts.pullRequestReads;
    const pending = w.work();
    try {
      await Promise.race([entered.promise, pending]);
      expect(w.counts.pullRequestReads - reads).toBe(2);
      expect(clock.timers.map(({ delay }) => delay)).toEqual([intervalMs]);
      w.live.failPullRequestReads.push(badGateway());
      clock.timers[0]!.expire();
      await flushReviewCallbacks();
      expect(w.counts.pullRequestReads - reads).toBe(3);
      expect(w.live.failPullRequestReads).toEqual([]);
      expect(w.sessionSignals[0]?.aborted).toBeFalse();
      expect(clock.timers.map(({ delay }) => delay)).toEqual([intervalMs, intervalMs]);

      w.live.state = "CLOSED";
      clock.timers[1]!.expire();
      expect(await pending).toEqual({ ran: true });
      expect(w.counts.pullRequestReads - reads).toBe(4);
      expect(w.sessionSignals[0]?.aborted).toBeTrue();
      expect(w.job(jobId)).toMatchObject({ state: "CANCELLED", completion_code: "pull_request_closed" });
      expect(w.posts).toEqual([]);
      expect(clock.timers).toHaveLength(2);
    } finally {
      finish.resolve();
      await pending;
      clock.restore();
      w.close();
    }
  },
  T,
);

for (const observation of ["OPEN", "CLOSED"] as const)
  test(
    `a late remote ${observation} observation cannot restart polling or change the last POST fence`,
    async () => {
      const entered = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      const reading = Promise.withResolvers<void>();
      const returnRead = Promise.withResolvers<void>();
      const reserved = Promise.withResolvers<void>();
      const allowPreflight = Promise.withResolvers<void>();
      const intervalMs = 1371;
      const { w, jobId } = await assigned("passed-only", {
        remote: {
          intervalMs,
          analyze: async () => {
            entered.resolve();
            await finish.promise;
          },
        },
      });
      const clock = captureReviewTimers((ms) => ms === intervalMs);
      const reads = w.counts.pullRequestReads;
      const pending = w.work();
      try {
        await Promise.race([entered.promise, pending]);
        w.live.state = observation;
        w.onPullRequestRead = async () => {
          w.live.state = "OPEN";
          reading.resolve();
          await returnRead.promise;
        };
        clock.timers[0]!.expire();
        await Promise.race([reading.promise, pending]);
        expect(w.counts.pullRequestReads - reads).toBe(3);
        w.live.onReserved = async () => {
          reserved.resolve();
          await allowPreflight.promise;
          w.live.isDraft = true;
        };
        finish.resolve();
        await Promise.race([reserved.promise, pending]);
        expect(w.counts.pullRequestReads - reads).toBe(5); // includes fresh post-analysis and initial publication reads
        returnRead.resolve();
        await flushReviewCallbacks();
        expect(clock.timers).toHaveLength(1);
        expect(w.counts.pullRequestReads - reads).toBe(5);
        expect(w.sessionSignals[0]?.aborted).toBeFalse();

        allowPreflight.resolve();
        expect(await pending).toEqual({ ran: true });
        expect(w.counts.pullRequestReads - reads).toBe(6); // last POST fence still reads the draft
        expect(w.job(jobId)).toMatchObject({ state: "CANCELLED", completion_code: "pull_request_draft" });
        expect(
          w.database.sqlite.query("SELECT 1 FROM completed_review_snapshots WHERE stale_reason = 'closed'").get(),
        ).toBeNull();
        expect(w.posts).toEqual([]);
      } finally {
        returnRead.resolve();
        allowPreflight.resolve();
        finish.resolve();
        await pending;
        clock.restore();
        w.close();
      }
    },
    T,
  );

for (const settlement of ["deadline", "cancellation"] as const)
  test(
    `remote ${settlement} prevents an already-expired observation timer from starting a read`,
    async () => {
      const entered = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      const intervalMs = 1371;
      const timeoutMs = 10_000;
      const { w, jobId } = await assigned("passed-only", {
        timeoutMs,
        remote: {
          intervalMs,
          analyze: async (input) => {
            input.signal.addEventListener("abort", () => finish.resolve(), { once: true });
            entered.resolve();
            await finish.promise;
          },
        },
      });
      const clock = captureReviewTimers((ms) => ms === intervalMs || (ms > timeoutMs - 100 && ms <= timeoutMs));
      const reads = w.counts.pullRequestReads;
      const pending = w.work();
      try {
        await Promise.race([entered.promise, pending]);
        expect(clock.timers).toHaveLength(2);
        expect(clock.timers[0]?.delay).toBe(intervalMs);
        expect(clock.timers[1]?.delay).toBeGreaterThan(timeoutMs - 100);
        // Closure monitoring begins at dispatch, before execution admission.
        clock.timers[0]!.expire();
        if (settlement === "deadline") clock.timers[1]!.expire();
        else w.worker.abortReviewJob?.(latestClaim(w, jobId), "cancelled by fixture");
        expect(await pending).toEqual({ ran: true });
        expect(w.sessionSignals[0]?.aborted).toBeTrue();
        expect(w.counts.pullRequestReads - reads).toBe(settlement === "deadline" ? 3 : 2);
        expect(w.job(jobId)).toMatchObject(
          settlement === "deadline"
            ? { state: "QUEUED", completion_code: "review_session_stale" }
            : { state: "CANCELLED", completion_code: "claim_cancelled" },
        );
        expect(w.posts).toEqual([]);
        expect(clock.timers).toHaveLength(2);
      } finally {
        finish.resolve();
        await pending;
        clock.restore();
        w.close();
      }
    },
    T,
  );

for (const read of ["admission", "coherent observation"] as const)
  test(
    `a transient GitHub error on the ${read} read is deferred, three times at most, and then fails visibly`,
    async () => {
      const { w, jobId } = await assigned("passed-only", { notify: true });
      try {
        const failures = read === "admission" ? w.live.failPullRequestReads : w.live.failCoherentReads;
        for (let run = 1; run <= 2; run += 1) {
          failures.push(badGateway());
          expect(await w.work()).toEqual({ ran: true });
          const job = w.job(jobId)!;
          expect(job).toMatchObject({ state: "QUEUED", completion_code: "github_unavailable", runs: run });
          // It waits about a minute, as a pre-intent publication failure does.
          expect(Date.parse(job.retry_not_before!) - Date.now()).toBeGreaterThan(50_000);
          expect(await w.work()).toEqual({ ran: false });
          elapseDeferral(w);
        }
        failures.push(badGateway());
        expect(await w.work()).toEqual({ ran: true });
        expect(w.job(jobId)).toMatchObject({ state: "FAILED", completion_code: "github_unavailable", runs: 3 });
        // The card names the code; each run keeps GitHub's own error.
        expect(await w.card()).toMatchObject({ tag: "FAILED", reason: "github_unavailable", retryable: true });
        expect(
          w.database.sqlite
            .query<{ detail_json: string }, []>("SELECT detail_json FROM review_runs")
            .all()
            .map((run) => JSON.parse(run.detail_json).error),
        ).toEqual(Array(3).fill("gh failed (1): HTTP 502: Bad Gateway"));
        expect(failureNotices(w)).toBe(1);
        expect(w.counts.launches).toBe(0);
        expect(offersRetry(await w.card())).toBeTrue();
        expect(await w.http("/dashboard/api/retry", { jobId })).toMatchObject({ status: 202 });
        expect(await w.work()).toEqual({ ran: true });
        expect(w.posts).toEqual(["APPROVE"]);
      } finally {
        w.close();
      }
    },
    T,
  );

test(
  "a rate limit on the admission read waits out the gate and is not counted against the bound",
  async () => {
    const { w, jobId } = await assigned("passed-only", { notify: true });
    try {
      for (let run = 1; run <= 4; run += 1) {
        w.live.failPullRequestReads.push(rateLimited());
        expect(await w.work()).toEqual({ ran: true });
        const job = w.job(jobId)!;
        expect(job).toMatchObject({ state: "QUEUED", completion_code: "github_rate_limited", runs: run });
        expect(Date.parse(job.retry_not_before!) - Date.now()).toBeGreaterThan(100_000);
        expect(w.worker.rateLimitGate?.isBlocked()).toBeTrue();
        elapseDeferral(w);
      }
      expect(failureNotices(w)).toBe(0);
      expect(await w.work()).toEqual({ ran: true });
      expect(w.posts).toEqual(["APPROVE"]);
    } finally {
      w.close();
    }
  },
  T,
);

for (const failure of ["rate limit", "502"] as const)
  test(
    `a ${failure} on the read after a finished analysis defers the review instead of failing it`,
    async () => {
      const { w, jobId } = await assigned("passed-only", { notify: true });
      try {
        w.session.hook = async () => {
          // The remote observation's first read has happened; the next read is the one after the analysis.
          await Bun.sleep(20);
          w.live.failPullRequestReads.push(failure === "502" ? badGateway() : rateLimited());
        };
        expect(await w.work()).toEqual({ ran: true });
        expect(w.counts.launches).toBe(1);
        expect(w.job(jobId)).toMatchObject({
          state: "QUEUED",
          completion_code: failure === "502" ? "github_unavailable" : "github_rate_limited",
        });
        expect(failureNotices(w)).toBe(0);
        elapseDeferral(w);
        expect(await w.work()).toEqual({ ran: true });
        expect(w.posts).toEqual(["APPROVE"]);
        expect(w.job(jobId)).toMatchObject({ state: "COMPLETED", completion_code: "completed_publication" });
      } finally {
        w.close();
      }
    },
    T,
  );

test(
  "a pull request read refused as not found fails the review at once and leaves the rate-limit gate open, whatever the repository is called",
  async () => {
    const { w, jobId } = await assigned("passed-only", { notify: true });
    try {
      w.live.failPullRequestReads.push(
        new GhApiError(
          1,
          "GraphQL: Could not resolve to a Repository with the name 'acme/express-rate-limit'. (repository)",
        ),
      );
      expect(await w.work()).toMatchObject({ ran: true });
      expect(w.job(jobId)).toMatchObject({ state: "FAILED", runs: 1 });
      expect(w.worker.rateLimitGate?.isBlocked()).toBeFalse();
      expect(failureNotices(w)).toBe(1);
    } finally {
      w.close();
    }
  },
  T,
);

test(
  "a failed analysis reports its own error, not a GitHub read error after it",
  async () => {
    const { w, jobId } = await assigned("passed-only", { notify: true });
    try {
      w.session.mode = "throw";
      w.session.hook = async () => {
        await Bun.sleep(20);
        w.live.failPullRequestReads.push(new Error("GitHub read failed after the analysis"));
      };
      expect(await w.work()).toEqual({ ran: true, threw: "model backend exploded" });
      expect(w.job(jobId)).toMatchObject({ state: "FAILED", completion_code: "runtime_failure" });
      expect(jobError(w, jobId)).toBe("model backend exploded");
      expect(failureNotices(w)).toBe(1);
    } finally {
      w.close();
    }
  },
  T,
);

test(
  "a review process that exits non-zero runs again even when a GitHub read after it fails too",
  async () => {
    const { w, jobId } = await assigned("passed-only", { notify: true });
    try {
      w.session.mode = "exit";
      w.session.hook = async () => {
        await Bun.sleep(20);
        w.live.failPullRequestReads.push(new Error("GitHub read failed after the analysis"));
      };
      expect(await w.work()).toEqual({ ran: true });
      expect(w.job(jobId)).toMatchObject({ state: "QUEUED", completion_code: "review_analysis_failed" });
      expect(failureNotices(w)).toBe(0);
    } finally {
      w.close();
    }
  },
  T,
);

for (const code of [
  "claim_cancelled",
  "publication_authority_mismatch",
  "pull_request_draft",
  "pull_request_closed",
] as const)
  test(
    `an automatic review ended ${code} is listed with Retry`,
    async () => {
      const { w, jobId } = await assigned();
      try {
        if (code === "claim_cancelled") {
          w.session.hook = () => {
            w.worker.abortReviewJob?.(latestClaim(w, jobId), "review claim revoked");
          };
          expect(await w.work()).toEqual({ ran: true });
        } else {
          // As the worker ends a review for that reason; the request is still open.
          w.database.sqlite
            .query("UPDATE review_jobs SET state = 'CANCELLED', completion_code = ?, error = ? WHERE id = ?")
            .run(code, code, jobId);
        }
        expect(w.job(jobId)).toMatchObject({ state: "CANCELLED", completion_code: code });
        expect(w.repositories.dashboardStatus().jobs).toMatchObject([{ id: jobId, retryable: true }]);
        expect(await w.card()).toMatchObject({ kind: "INACTIVE", jobId, reason: code, retryable: true });
        expect((await w.cli(["status"])).out).toMatchObject({
          data: { jobs: [{ id: jobId, completionCode: code, retryable: true }] },
        });
      } finally {
        w.close();
      }
    },
    T,
  );

// Never drop work: a review cancelled because its pull request became a draft or was closed runs again once the
// pull request is ready and open again on the same head with the request still open, on every path and setting.
/** A pull_request webhook of `action` for the head GitHub shows now. */
async function deliverPullRequestWebhook(w: World, action: string, deliveryId: string): Promise<void> {
  await dispatchDaemonWebhook(
    w.repositories,
    w.control,
    {
      deliveryId,
      event: "pull_request",
      payload: {
        action,
        number: 7,
        repository: { full_name: "acme/widget", html_url: "https://github.com/acme/widget" },
        pull_request: {
          number: 7,
          head: { sha: w.live.headSha },
          base: { sha: BASE },
          state: w.live.state === "OPEN" ? "open" : "closed",
          draft: w.live.isDraft,
        },
        sender: { login: "contributor" },
      },
    },
    createProductionPassedReviewDispatcher(w.repositories, gjcReviewPolicyDigest()),
  );
}

for (const via of ["polling", "webhook"] as const)
  for (const requirePassedCi of [true, false])
    for (const change of ["draft then ready", "closed then reopened"] as const)
      test(
        `${change}, observed by ${via}, Require passed CI ${requirePassedCi ? "on" : "off"}: the review is posted once`,
        async () => {
          const { w, jobId } = await assigned("passed-only", { requirePassedCi });
          try {
            if (via === "webhook")
              w.repositories.upsertRepository({ ...w.configured, githubHost: "github.com", useWebhook: true });
            const away = async () => {
              if (change === "draft then ready") w.live.isDraft = true;
              else w.live.state = "CLOSED";
              if (via === "webhook")
                await deliverPullRequestWebhook(
                  w,
                  change === "draft then ready" ? "converted_to_draft" : "closed",
                  "away",
                );
              else await w.controlPass();
              await w.work();
            };
            await away();
            expect(w.job(jobId)?.state).toBe("CANCELLED");
            // Nothing runs it while the pull request is a draft or closed.
            await w.controlPass();
            await w.poll();
            expect(await w.work()).toEqual({ ran: false });
            expect(w.counts.launches).toBe(0);

            if (change === "draft then ready") w.live.isDraft = false;
            else w.live.state = "OPEN";
            if (via === "webhook")
              await deliverPullRequestWebhook(
                w,
                change === "draft then ready" ? "ready_for_review" : "reopened",
                "back",
              );
            else await w.controlPass();
            expect(await w.work()).toEqual({ ran: true });
            expect(w.posts).toEqual(["APPROVE"]);
            expect(w.jobs().filter((job) => job.state === "COMPLETED")).toHaveLength(1);
            await expectSettled(w, ["APPROVE"], 1);
          } finally {
            w.close();
          }
        },
        T,
      );

test(
  "a review whose lease expires during its POST waits for reconciliation without a notice, and is notified once when the POST proves absent",
  async () => {
    const { w, jobId } = await assigned("passed-only", { notify: true });
    try {
      w.live.failPost = true;
      w.live.onPost = () => {
        // The worker stalls past its lease while the POST is in flight; lease recovery runs.
        w.database.sqlite.exec(
          "UPDATE review_jobs SET lease_expires_at = '2000-01-01T00:00:00.000Z' WHERE state = 'RUNNING'",
        );
        w.repositories.reconcileExpiredLeases();
      };
      expect(await w.work()).toEqual({ ran: true });
      w.live.failPost = false;
      expect(w.job(jobId)).toMatchObject({ state: "FAILED", completion_code: "publication_reconciliation" });
      // It may still turn out published: no failure notice yet.
      expect(failureNotices(w)).toBe(0);
      for (let pass = 0; pass < 4 && w.job(jobId)?.completion_code !== "publication_absent"; pass += 1) {
        w.database.sqlite.exec(
          "UPDATE action_reservations SET updated_at = '2000-01-01T00:00:00.000Z' WHERE state IN ('POST_FENCED','AMBIGUOUS','RECONCILING')",
        );
        await w.controlPass();
      }
      expect(w.job(jobId)).toMatchObject({ state: "FAILED", completion_code: "publication_absent" });
      expect(failureNotices(w)).toBe(1);
      await w.controlPass();
      expect(failureNotices(w)).toBe(1);
    } finally {
      w.close();
    }
  },
  T,
);

// The same, for a review the pull request's change cancels while it runs: once it is ready and open again, the
// review is posted once and its earlier run leaves no publication behind.
for (const change of [
  "closed during the analysis",
  "made a draft after the publication was reserved",
  "made a draft by webhook during the analysis",
] as const)
  test(
    `a running review ${change} is posted once after the pull request is open and ready again`,
    async () => {
      const { w, jobId } = await assigned();
      try {
        if (change === "closed during the analysis")
          w.session.hook = () => {
            w.live.state = "CLOSED";
          };
        else if (change === "made a draft after the publication was reserved")
          w.live.onReserved = () => {
            w.live.isDraft = true;
          };
        else {
          w.repositories.upsertRepository({ ...w.configured, githubHost: "github.com", useWebhook: true });
          w.session.hook = async () => {
            w.live.isDraft = true;
            await deliverPullRequestWebhook(w, "converted_to_draft", "draft-mid-run");
          };
        }
        await w.work();
        expect(w.job(jobId)?.state).toBe("CANCELLED");
        expect(w.posts).toEqual([]);
        await w.controlPass();
        expect(await w.work()).toEqual({ ran: false });

        w.live.state = "OPEN";
        w.live.isDraft = false;
        if (change === "made a draft by webhook during the analysis")
          await deliverPullRequestWebhook(w, "ready_for_review", "ready");
        else await w.controlPass();
        expect(await w.work()).toEqual({ ran: true });
        expect(w.posts).toEqual(["APPROVE"]);
        expect(w.actions().filter((state) => state !== "RELEASED")).toEqual(["CONFIRMED"]);
        // A run cancelled after its publication was sealed leaves the analysis for the next run to publish.
        const launches = change === "made a draft after the publication was reserved" ? 1 : 2;
        expect(w.counts.launches).toBe(launches);
        await expectSettled(w, ["APPROVE"], launches);
      } finally {
        w.close();
      }
    },
    T,
  );
