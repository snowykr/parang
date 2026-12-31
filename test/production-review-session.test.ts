import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, setSystemTime, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { readFileSync } from "node:fs";
import { access, lstat, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { dispatchDaemonWebhook, startDaemonLifecycle } from "../src/cli/daemon/lifecycle.js";
import { startReviewWorkerLifecycle } from "../src/cli/daemon/review-worker.js";
import { createProductionPassedReviewDispatcher, reconcileRepositoryPolicies } from "../src/cli/daemon/run.js";
import { policyReviewConfigId } from "../src/cli/policy-identity.js";
import { createProductionRepositoryCliApi, policyRepository } from "../src/cli/repository-api.js";
import { canonicalizeJson, type JsonValue, sha256Hex } from "../src/contracts/canonical.js";
import { createGhGateway, type GhGateway, type PullRequestReview } from "../src/github-user/gh-gateway.js";
import {
  CoherentPullRequestObservationError,
  coherentPullRequestDiagnosticOf,
  createDescriptionObservationV1,
} from "../src/github-user/pr-intent.js";
import { GhRateLimitedError, RateLimitGate } from "../src/github-user/rate-limit.js";
import type { CommandRunner } from "../src/github-user/types.js";
import { ControlPlaneMetrics, PrometheusMetrics } from "../src/observability/metrics.js";
import {
  nativeAnalysisDigest,
  parseNativeReviewAnalysis,
  validateNativeReviewEvidence,
} from "../src/review/analysis.js";
import { ChangeInventoryError } from "../src/review/change-inventory.js";
import { renderFormalReview } from "../src/review/renderer.js";
import { BUN_UNTRUSTED_CWD_ARGS } from "../src/runtime/bun-untrusted-cwd.js";
import { COMPUTE_REQUIRED_CAPABILITIES, COMPUTE_SDK_VERSION } from "../src/runtime/compute-agent-channel.js";
import { ComputeSessionManager } from "../src/runtime/compute-session-manager.js";
import type { ComputeSshSession } from "../src/runtime/compute-ssh.js";
import type { ComputeLanding } from "../src/runtime/compute-wsl.js";
import {
  controllerWorktreeMarker,
  controllerWorktreeMarkerName,
  controllerWorktreeName,
  readControllerWorktreeMarker,
} from "../src/runtime/gjc-controller-worktree.js";
import {
  GjcReviewSessionConfigError,
  GjcReviewSessionExitError,
  gjcReviewPolicyDigest,
  runGjcReviewSession,
} from "../src/runtime/gjc-review-session.js";
import { acquireNativeFileLock, NativeFileLockUnavailableError } from "../src/runtime/native-child-process.js";
import {
  createProductionControlRuntime,
  createProductionReviewWorkerRuntime,
  untilAborted,
} from "../src/runtime/production.js";
import {
  bunCommandRunner,
  createSupervisedCommandRunner,
  DrainedReviewAbortError,
  UndrainedCommandError,
} from "../src/runtime/production-command.js";
import {
  type RemoteReviewCompute,
  RemoteReviewEnvironmentError,
  RemoteReviewPreparationError,
  RemoteReviewSourceFetchError,
  verifyRemoteCheckoutPolicyBlock,
} from "../src/runtime/remote-review-compute.js";
import {
  encodeReviewAgentFrame,
  expiredWithoutAnalysisResult,
  ReviewAgentFrameDecoder,
  type ReviewAgentMessage,
  type ReviewAgentResult,
  type ReviewProgressStatus,
  reviewAgentResultDigest,
} from "../src/runtime/review-agent-protocol.js";
import {
  type LocalExtensionDecision,
  LocalReviewExecutionBudget,
  REVIEW_EXECUTION_DECISION_WINDOW_MS,
  REVIEW_EXECUTION_EXTENSION_MS,
  type ReviewExecutionProgress,
} from "../src/runtime/review-execution-budget.js";
import { sendReviewTerminalAnalysis, startReviewTerminalHandoff } from "../src/runtime/review-terminal-handoff.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories, type RepositoryInput, type ReviewJob } from "../src/storage/repositories.js";
import {
  assertReviewCompletion,
  CHECKOUT_POLICY_DIGEST,
  makeAutoSelfReviewEpoch,
  makeDescriptionSnapshotKey,
  publicationMarkerV2,
} from "../src/storage/repository-types.js";
import type {
  NegativeComputeOutcome,
  ReviewExtensionGrantInput,
  ReviewExtensionGrantRecord,
} from "../src/storage/repository-work.js";
import { type CiObservation, processCiObservation } from "../src/workers/ci-gate.js";
import { releaseHeldControllerWorktree } from "../src/workers/cleanup.js";
import { runOneReview } from "../src/workers/scheduler.js";
import { type CiRollupChecks, ciProof, ciRollupChecks } from "./fixtures/ci-rollup.js";
import { markLocalReady, setLocalLaneLimit } from "./fixtures/compute-environment.js";
import { activeReviewJobs, deferClaimedReview } from "./fixtures/repositories.js";
import { isPullRequestSourceRead, pullRequestSourceResponse } from "./fixtures/review-source.js";

let fixtureWorkspaceRoot: string;

beforeEach(async () => {
  fixtureWorkspaceRoot = await mkdtemp(join(tmpdir(), "parang-production-review-workspace-"));
});

afterEach(async () => {
  await rm(fixtureWorkspaceRoot, { recursive: true, force: true });
});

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
  policyDigest: gjcReviewPolicyDigest(),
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

function reviewJob(
  description: ReturnType<typeof createDescriptionObservationV1>,
  configured: RepositoryInput = repository,
): ReviewJob {
  return {
    id: "job-1",
    repositoryId: repository.id,
    pullRequestNumber: 7,
    headSha,
    baseSha,
    reviewConfigId: configured.reviewConfigId ?? reviewConfigId,
    state: "RUNNING",
    priority: 0,
    requestedAt: "2026-09-03T00:00:00.000Z",
    evidenceEpoch: "e".repeat(64),
    requestEpoch: "2026-09-03T00:00:00.000Z",
    policyDigest: configured.policyDigest ?? gjcReviewPolicyDigest(),
    observedDescriptionDigest: description.observedDescriptionDigest,
    projectionDigest: description.projection.projectionDigest,
    requestAuthority: "manual",
    claimToken: "claim-1",
  };
}

function analysisOutput(overrides: Record<string, unknown> = {}): string {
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
    ...overrides,
  });
}

function nativeGateway(gateway: GhGateway): GhGateway {
  const run =
    gateway.run ??
    (async () => ({ exitCode: 0, stdout: JSON.stringify({ submitted_at: new Date().toISOString() }), stderr: "" }));
  return {
    ...gateway,
    verifyUser: async (expectedLogin) => {
      const identity = await gateway.verifyUser(expectedLogin);
      if (expectedLogin !== undefined && identity.login.toLowerCase() !== expectedLogin.toLowerCase())
        throw new Error("Authenticated GitHub login does not match configured login");
      return { ...identity, id: identity.id ?? "101" };
    },
    run: async (args, stdin) => {
      if (isPullRequestSourceRead(args))
        return pullRequestSourceResponse(
          args,
          await gateway.getPullRequest({ owner: repository.owner, repo: repository.name, number: 7 }),
        );
      const response = await run(args, stdin);
      if (!args.includes("POST")) return response;
      const payload = JSON.parse(String(stdin));
      return {
        ...response,
        stdout: JSON.stringify({
          id: 123,
          commit_id: payload.commit_id,
          state:
            payload.event === "COMMENT"
              ? "COMMENTED"
              : payload.event === "REQUEST_CHANGES"
                ? "CHANGES_REQUESTED"
                : "APPROVED",
          ...JSON.parse(response.stdout),
        }),
      };
    },
  };
}

function admitNativeJob(
  repositories: Repositories,
  configured: RepositoryInput = repository,
  requestEpoch = new Date().toISOString(),
  claim = true,
  description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body }),
): ReviewJob {
  repositories.upsertRepository({ ...configured, githubHost: configured.githubHost ?? "github.com" });
  repositories.insertOrGetReviewDescriptionSnapshot({
    repositoryId: configured.id,
    pullRequestNumber: 7,
    headSha,
    baseSha,
    observedDescriptionDigest: description.observedDescriptionDigest,
    projectionDigest: description.projection.projectionDigest,
    projection: description.projection,
  });
  repositories.recordCiSnapshot(configured.id, 7, headSha, "PASSED");
  const queued = repositories.enqueueReviewForPassedHead(
    configured.id,
    7,
    headSha,
    { ...reviewJob(description, configured), requestEpoch },
    undefined,
    true,
    0,
    "manual",
  );
  expect(queued).not.toBeNull();
  if (!claim) return queued!;
  markLocalReady(repositories);
  const claimed = repositories.claimNextReviewJob();
  expect(claimed).not.toBeNull();
  return claimed!;
}

function readyRemoteReviewEnvironment(repositories: Repositories) {
  setLocalLaneLimit(repositories, 0);
  let remote = repositories.computeEnvironments.add({
    label: "Healthy remote",
    laneLimit: 1,
    connection: { host: "worker.example" },
  });
  const encoded = Buffer.concat([
    Buffer.from([0, 0, 0, 11]),
    Buffer.from("ssh-ed25519"),
    Buffer.from([0, 0, 0, 32]),
    Buffer.alloc(32, 7),
  ]);
  const key = {
    publicKey: `ssh-ed25519 ${encoded.toString("base64")}`,
    fingerprint: `SHA256:${createHash("sha256").update(encoded).digest("base64").replace(/=+$/, "")}`,
  };
  expect(repositories.computeEnvironments.recordHostKeyCandidate(remote.id, remote.revision, key)).toBeTrue();
  remote = repositories.computeEnvironments.approveHostKey(remote.id, remote.revision, key.fingerprint);
  expect(
    repositories.computeEnvironments.recordObservation(remote.id, {
      configurationRevision: remote.revision,
      agentIncarnation: "healthy-remote-incarnation",
      status: "ready",
      ready: true,
      compatible: true,
      reconciled: true,
      heartbeatAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }),
  ).toBeTrue();
  return remote;
}

class ProductionComputeTransport implements ComputeSshSession {
  readonly stdout: ReadableStream<Uint8Array>;
  private controller!: ReadableStreamDefaultController<Uint8Array>;
  readonly exited: Promise<{ readonly exitCode: number; readonly stderr: string }>;
  private exit!: (value: { readonly exitCode: number; readonly stderr: string }) => void;
  private readonly decoder = new ReviewAgentFrameDecoder();
  readonly messages: ReviewAgentMessage[] = [];
  readonly clocks = new Map<string, { startedAtMs: number; durationMs: number; deadlineMs: number }>();
  onDirectStart?: (message: Extract<ReviewAgentMessage, { type: "direct_start" }>) => void;
  onMessage?: (message: ReviewAgentMessage) => void;
  ended = false;
  constructor() {
    this.stdout = new ReadableStream({
      start: (controller) => {
        this.controller = controller;
      },
    });
    this.exited = new Promise((resolve) => {
      this.exit = resolve;
    });
  }
  emit(message: ReviewAgentMessage) {
    if (!this.ended) this.controller.enqueue(encodeReviewAgentFrame(message));
  }
  async write(bytes: Uint8Array) {
    if (this.ended) throw new Error("Disconnected production compute fixture");
    for (const message of this.decoder.push(bytes)) {
      this.messages.push(message);
      if (message.type === "reconcile") {
        this.emit({
          version: 1,
          type: "reconcile_ack",
          attempts: message.attempts.map((attempt) => ({
            ...attempt,
            state: "running" as const,
            resultDigest: null,
            ...(this.clocks.has(attempt.attemptId) ? { executionClock: this.clocks.get(attempt.attemptId)! } : {}),
          })),
        });
      } else if (message.type === "direct_prepare") {
        this.emit({
          version: 1,
          type: "direct_ready",
          attemptId: message.descriptor.attemptId,
          descriptorDigest: message.descriptorDigest,
        });
      } else if (message.type === "direct_start") {
        const startedAtMs = Date.now();
        const durationMs = message.descriptor.limits.timeoutMs;
        const executionClock = { startedAtMs, durationMs, deadlineMs: startedAtMs + durationMs };
        this.clocks.set(message.descriptor.attemptId, executionClock);
        this.emit({
          version: 1,
          type: "start_ack",
          attemptId: message.descriptor.attemptId,
          descriptorDigest: message.descriptorDigest,
          state: "running",
          executionClock,
        });
        this.onDirectStart?.(message);
      }
      this.onMessage?.(message);
    }
  }
  async close() {
    if (this.ended) return;
    this.ended = true;
    this.controller.close();
    this.exit({ exitCode: 255, stderr: "production compute fixture disconnected" });
  }
}

function productionRemoteReviewManager(
  repositories: Repositories,
  environmentId: string,
  transport: ProductionComputeTransport,
  logAttemptEvent?: (event: string, fields: Readonly<Record<string, unknown>>) => void,
) {
  const hello: Extract<ReviewAgentMessage, { type: "hello" }> = {
    version: 1,
    type: "hello",
    environmentId,
    agentId: "production-agent",
    agentIncarnation: "healthy-remote-incarnation",
    runtimeVersion: "production-test-runtime",
    sdkVersion: COMPUTE_SDK_VERSION,
    policyDigest: gjcReviewPolicyDigest(),
    presets: ["review-luna"],
    capabilities: [...COMPUTE_REQUIRED_CAPABILITIES],
  };
  const landing: ComputeLanding = {
    kind: "linux",
    facts: { os: "linux", architecture: "x86_64", libc: "glibc", kernelRelease: "6.1" },
  };
  let connected = false;
  return new ComputeSessionManager({
    store: repositories.computeEnvironments,
    policyDigest: gjcReviewPolicyDigest(),
    readPreset: async () => "review-luna",
    runtimeVersion: "production-test-runtime",
    sdkVersion: COMPUTE_SDK_VERSION,
    hasLiveClaim: (jobId, token) => repositories.hasLiveReviewClaim(jobId, token),
    hasCurrentClaim: (jobId, token) => repositories.hasCurrentReviewClaim(jobId, token),
    heartbeat: (jobId, token, evidence) => repositories.heartbeatRemoteReviewJob(jobId, token, evidence),
    readAcceptedResult: (token) => repositories.readAcceptedComputeResult(token),
    readNegativeResult: (token) => repositories.readNegativeComputeResult(token),
    recordNegativeResult: (receipt) => repositories.recordNegativeComputeResult(receipt),
    cancelUnrestoredAttempt: (jobId, token) => repositories.cancelUnrestoredComputeAttempt(jobId, token),
    convergeRemoteReviewDrain: (proof, phase) => repositories.convergeRemoteReviewDrain(proof, phase),
    readOrphanResult: (token) => repositories.readOrphanComputeResult(token),
    recordOrphanResult: (receipt) => repositories.recordOrphanComputeResult(receipt),
    startExecutionClock: (input) => repositories.startReviewExecutionClock(input),
    recordExecutionExtension: (input) => repositories.recordReviewExtensionGrant(input),
    readExecutionExtension: (jobId, token) => repositories.getReviewExtensionGrant(jobId, token),
    readExecutionDecision: (jobId, token) => repositories.getReviewExtensionDecision(jobId, token),
    recordExecutionExtensionRejection: (input) => repositories.recordReviewExtensionRejection(input),
    livenessTimeoutMs: 30_000,
    responseTimeoutMs: 2_000,
    reconnectBaseMs: 1,
    reconnectMaxMs: 2,
    random: () => 0.5,
    resolveEndpoint: async (endpoint) => endpoint,
    probeLanding: async () => ({ landing, unavailableDistributions: [] }),
    discoverEntrypoint: async () => "/opt/parang/bin/parang",
    connect: async () => {
      if (connected || transport.ended) throw new Error("Production compute fixture is offline");
      connected = true;
      queueMicrotask(() => transport.emit({ clockSampleMs: Date.now(), ...hello }));
      return transport;
    },
    ...(logAttemptEvent === undefined ? {} : { logAttemptEvent }),
  });
}

async function productionWaitFor(condition: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!condition()) {
    if (performance.now() >= deadline) throw new Error("Production fixture condition timed out");
    await Bun.sleep(5);
  }
}

test.each([
  "head fetch failure",
  "base fetch failure",
  "graph mismatch",
  "malicious shallow graph",
  "undrained fetch",
  "undrained fallback fetch",
  "undrained cache probe",
  "undrained init staging",
  "undrained retain",
  "undrained deadline",
] as const)("remote controller fetch: %s", async (scenario) => {
  const database = new ParangDatabase(":memory:");
  const log = spyOn(console, "error").mockImplementation(() => undefined);
  try {
    const repositories = new Repositories(database, { notifyReviewFailures: true });
    const remote = readyRemoteReviewEnvironment(repositories);
    const source = join(fixtureWorkspaceRoot, "source");
    await mkdir(source);
    await runGit(["init", "--quiet"], source);
    await runGit(["config", "user.email", "test@example.invalid"], source);
    await runGit(["config", "user.name", "Test"], source);
    await writeFile(join(source, "review.txt"), "review fixture\n");
    await runGit(["add", "."], source);
    await runGit(["commit", "--quiet", "-m", "review fixture"], source);
    const exactHead = await runGit(["rev-parse", "HEAD"], source);
    const exactBase = scenario === "graph mismatch" ? baseSha : exactHead;
    const exactPullRequest = { ...pullRequest, headRefOid: exactHead, baseRefOid: exactBase };
    const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
    repositories.upsertRepository({ ...repository, githubHost: "github.com" });
    repositories.insertOrGetReviewDescriptionSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: exactHead,
      baseSha: exactBase,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      projection: description.projection,
    });
    repositories.recordCiSnapshot(repository.id, 7, exactHead, "PASSED");
    const queued = repositories.enqueueReviewForPassedHead(
      repository.id,
      7,
      exactHead,
      { ...reviewJob(description), baseSha: exactBase, requestEpoch: new Date().toISOString() },
      undefined,
      true,
      0,
      "manual",
    );
    expect(queued).not.toBeNull();
    let fetches = 0;
    let localStarts = 0;
    let localCheckouts = 0;
    let posts = 0;
    let captured: unknown;
    let preparationAbort: unknown;
    let preparationDeadlineMs: number | undefined;
    const undrained = new UndrainedCommandError("native command details include undrained-fixture-secret");
    const cache = join(fixtureWorkspaceRoot, ".repository-cache", "github.com", "acme", "widget.git");
    const runner: CommandRunner = async (request) => {
      if (scenario === "undrained cache probe" && request.command === "git" && request.args[0] === "rev-parse")
        throw undrained;
      if (request.command === "git" && request.args[0] === "fetch") {
        fetches += 1;
        // Evidence runs beside the remote execution, so it keeps its own bound.
        expect(request.deadlineMs).toBeGreaterThan(Date.now());
        expect(request.timeoutMs).toBeNull();
        if (scenario === "undrained fetch" || (scenario === "undrained fallback fetch" && fetches === 2))
          throw undrained;
        if (scenario === "undrained deadline") {
          const signal = request.signal;
          if (!signal) throw new Error("controller preparation fetch lacks a cancellation signal");
          await new Promise<void>((resolve) => {
            if (signal.aborted) resolve();
            else signal.addEventListener("abort", () => resolve(), { once: true });
          });
          // The abort is only a cancellation request, never native writer drain proof.
          preparationAbort = signal.reason;
          throw undrained;
        }
        if (
          scenario === "head fetch failure" ||
          scenario === "undrained fallback fetch" ||
          scenario === "undrained cache probe" ||
          (scenario === "base fetch failure" && fetches > 1)
        )
          return bunCommandRunner({ ...request, command: "/bin/sh", args: ["-c", "exit 1"] });
      }
      const result = await bunCommandRunner({
        ...request,
        args:
          request.command === "git" && request.args[0] === "remote" && request.args[1] === "add"
            ? [...request.args.slice(0, 3), source]
            : request.args,
      });
      if (scenario === "undrained init staging" && request.args[0] === "init") throw undrained;
      if (
        scenario === "undrained retain" &&
        // The fetch step sets the same ref before, as a plain command.
        request.args[0] !== "update-ref" &&
        request.env.GIT_DIR === cache &&
        request.args.includes("update-ref") &&
        request.args.some((arg) => arg.startsWith("refs/parang/attempts/") && arg.endsWith("/head"))
      ) {
        expect(result.exitCode).toBe(0);
        throw undrained;
      }
      if (scenario === "malicious shallow graph" && request.args[0] === "fetch" && fetches === 2)
        await writeFile(join(cache, "shallow"), `${exactHead}\n`);
      return result;
    };
    const runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} } },
      repositories,
      runner,
      environment: { PARANG_GITHUB_USER_TOKEN: "publisher-secret", PARANG_WORKSPACE_ROOT: fixtureWorkspaceRoot },
      remoteReviewCompute: {
        execute: async ({ signal }) => {
          if (!signal.aborted)
            await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
          throw signal.reason;
        },
        acknowledge: async () => {
          throw new Error("no remote result to acknowledge");
        },
        reject: async () => {
          throw new Error("no completed delivery to reject");
        },
      },
      seams: {
        reviewSessionTimeoutMs: 20,
        gateway: nativeGateway({
          verifyUser: async () => ({ id: "101", login: "reviewer" }),
          getPullRequest: async () => exactPullRequest,
          getCoherentPullRequestObservation: async () => ({
            pullRequest: exactPullRequest,
            description,
            checks: ciRollupChecks(null, []),
          }),
          getPullRequestReviews: async () => [],
          run: async (args: readonly string[]) => {
            if (args.includes("POST")) posts += 1;
            return { exitCode: 0, stdout: "{}", stderr: "" };
          },
        } as unknown as GhGateway),
        createWorktree: async () => {
          localCheckouts += 1;
          throw new Error("no local fallback checkout");
        },
        runReviewSession: async () => {
          localStarts += 1;
          throw new Error("no local fallback model");
        },
      },
    });
    // Make only the deadline case's real DB preparation lease short, independently of the session timer.
    const claimNextReviewJob = repositories.claimNextReviewJob.bind(repositories);
    const claim =
      scenario === "undrained deadline"
        ? spyOn(repositories, "claimNextReviewJob").mockImplementation(() => claimNextReviewJob(undefined, 4_000))
        : undefined;
    let attemptId: string | undefined;
    try {
      expect(
        await runOneReview(repositories, async (job) => {
          expect(job.environmentId).toBe(remote.id);
          if (!job.preparationDeadline || !job.claimToken) throw new Error("Expected a claimed remote preparation");
          preparationDeadlineMs = Date.parse(job.preparationDeadline);
          attemptId = job.claimToken;
          try {
            return await runtime.executeReview(job);
          } catch (error) {
            captured = error;
            throw error;
          }
        }),
      ).toBeTrue();
    } finally {
      claim?.mockRestore();
    }
    const terminal = scenario.startsWith("undrained");
    const code = terminal ? "controller_preparation_drain_unresolved" : "controller_preparation_failed";
    const run = database.sqlite
      .query<{ state: string; outcome_code: string; finished_at: string; detail_json: string | null }, [string]>(
        "SELECT state, outcome_code, finished_at, detail_json FROM review_runs WHERE id=?",
      )
      .get(attemptId!);
    expect(run).toMatchObject({ state: terminal ? "FAILED" : "CANCELLED", outcome_code: code, detail_json: null });
    expect(
      database.sqlite
        .query("SELECT state, completion_code, error, retry_not_before FROM review_jobs WHERE id=?")
        .get(queued!.id),
    ).toEqual({
      state: terminal ? "FAILED" : "QUEUED",
      completion_code: code,
      error: code,
      retry_not_before: terminal ? null : new Date(Date.parse(run!.finished_at) + 30_000).toISOString(),
    });
    expect(database.sqlite.query("SELECT payload_json FROM outbox WHERE topic='review.failed'").all()).toEqual(
      terminal
        ? [
            {
              payload_json: JSON.stringify({
                jobId: queued!.id,
                code,
                pullRequestUrl: "https://github.com/acme/widget/pull/7",
              }),
            },
          ]
        : [],
    );
    expect(repositories.claimNextReviewJob()).toBeNull();
    expect(repositories.computeEnvironments.listReservations(remote.id)).toMatchObject([
      {
        claimToken: attemptId,
        state: "RELEASED",
        descriptorDigest: null,
        startedAt: null,
        attemptHeartbeatAt: null,
      },
    ]);
    if (scenario === "head fetch failure" || scenario === "base fetch failure") {
      expect(captured).toBeInstanceOf(RemoteReviewSourceFetchError);
      expect(fetches).toBe(scenario === "head fetch failure" ? 2 : 3);
    } else if (scenario.startsWith("undrained")) {
      expect(captured).toBeInstanceOf(RemoteReviewPreparationError);
      expect(captured).toMatchObject({ reason: "native_drain_unresolved" });
      expect(fetches).toBe(
        scenario === "undrained init staging"
          ? 0
          : scenario === "undrained fallback fetch" ||
              scenario === "undrained cache probe" ||
              scenario === "undrained retain"
            ? 2
            : 1,
      );
      if (scenario === "undrained deadline") {
        expect(preparationAbort).toMatchObject({ name: "TimeoutError", message: "controller_preparation_timeout" });
        expect(Date.parse(run!.finished_at)).toBeGreaterThanOrEqual(preparationDeadlineMs!);
      }
      if (scenario === "undrained retain") {
        expect(await runGit(["--git-dir", cache, "rev-parse", `refs/parang/attempts/${attemptId}/head`], source)).toBe(
          exactHead,
        );
        expect((await lstat(join(cache, "parang-evidence-pins", attemptId!))).isFile()).toBeTrue();
      }
      const preserved = scenario === "undrained init staging" ? `${cache}.new` : cache;
      expect((await lstat(preserved)).isDirectory()).toBeTrue();
      if (scenario !== "undrained init staging")
        expect((await lstat(join(cache, "parang-repository-cache"))).isFile()).toBeTrue();
      // Releasing an undispatched remote lane grants no authority to reuse the cache or staging directory.
      await expect(
        acquireNativeFileLock(join(cache, "..", "widget.lock"), 0, { create: false }).then((release) => release()),
      ).rejects.toBeInstanceOf(NativeFileLockUnavailableError);
    } else {
      expect(captured).toMatchObject({
        message: expect.stringContaining(
          scenario === "graph mismatch" ? "git cat-file failed" : "Unsupported evidence repository: shallow",
        ),
      });
    }
    const lines = log.mock.calls.map(([line]) => String(line));
    expect(lines.join("\n")).not.toContain("undrained-fixture-secret");
    const events = lines.filter((line) => line.includes('"message":"remote review preparation failed"'));
    expect(events).toHaveLength(1);
    expect(JSON.parse(events[0]!).fields).toEqual({
      component: "remote-review",
      stage: "controller_source",
      reason: scenario.startsWith("undrained")
        ? "drain_unresolved"
        : scenario.endsWith("fetch failure")
          ? "fetch_failed"
          : "preparation_failed",
      jobId: queued!.id,
      attemptId,
      environmentId: remote.id,
    });
    expect(repositories.computeEnvironments.get(remote.id)).toMatchObject({
      status: "ready",
      enabled: true,
      availableLanes: 1,
    });
    expect(database.sqlite.query("SELECT * FROM review_publication_intents").all()).toEqual([]);
    expect({ localStarts, localCheckouts, posts }).toEqual({
      localStarts: 0,
      localCheckouts: 0,
      posts: 0,
    });
  } finally {
    log.mockRestore();
    database.close();
  }
}, 30_000);

test.each([
  "early_session_readiness",
  "descriptor_preparation",
] as const)("remote preparation failure logs its actual stage without leaking details: %s", async (scenario) => {
  const database = new ParangDatabase(":memory:");
  const log = spyOn(console, "error").mockImplementation(() => undefined);
  try {
    const repositories = new Repositories(database);
    const environment = readyRemoteReviewEnvironment(repositories);
    admitNativeJob(repositories, repository, new Date().toISOString(), false);
    const job = repositories.claimNextReviewJob();
    if (!job?.claimToken || !job.environmentIncarnation || !job.preparationDeadline)
      throw new Error("Expected a claimed remote preparation");
    const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
    const graph = { headSha, baseSha, mergeBaseSha: baseSha };
    const secret = "private raw error body /tmp/secret-token";
    const runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} } },
      repositories,
      remoteReviewCompute: {
        execute: async (input) => {
          if (scenario === "descriptor_preparation") input.onPreparationStage?.("descriptor");
          const stage = scenario === "early_session_readiness" ? "session_readiness" : "descriptor";
          throw Object.assign(
            new RemoteReviewPreparationError(
              scenario === "early_session_readiness" ? "assignment_unavailable" : "descriptor_failed",
              { message: secret },
            ),
            { stage, phase: stage },
          );
        },
        acknowledge: async () => {
          throw new Error("no remote result to acknowledge");
        },
        reject: async () => {
          throw new Error("no completed delivery to reject");
        },
      },
      environment: { PARANG_GITHUB_USER_TOKEN: "publisher-secret", PARANG_WORKSPACE_ROOT: fixtureWorkspaceRoot },
      seams: {
        gateway: nativeGateway({
          verifyUser: async () => ({ id: "101", login: "reviewer" }),
          getPullRequest: async () => pullRequest,
          getCoherentPullRequestObservation: async () => ({
            pullRequest,
            description,
            checks: ciRollupChecks(null, []),
          }),
          getPullRequestReviews: async () => [],
          run: async () => ({ exitCode: 0, stdout: "{}", stderr: "" }),
        } as unknown as GhGateway),
        prepareRemoteEvidence: async ({ signal }) => {
          if (!signal.aborted)
            await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
          signal.throwIfAborted();
          return {
            attemptId: job.claimToken!,
            generationId: "test-generation",
            gitDir: join(fixtureWorkspaceRoot, ".repository-evidence", job.claimToken!),
            graph,
          };
        },
        createWorktree: async () => {
          throw new Error("remote assignment must not create a local checkout");
        },
        runReviewSession: async () => {
          throw new Error("remote assignment must not start local GJC");
        },
      },
    });
    await expect(runtime.executeReview(job)).rejects.toBeInstanceOf(RemoteReviewPreparationError);
    const parsed = log.mock.calls
      .flatMap(([line]) => String(line).split("\n"))
      .filter((line) => line.startsWith("{"))
      .flatMap((line) => {
        try {
          return [JSON.parse(line) as { readonly message?: string; readonly fields?: Record<string, unknown> }];
        } catch {
          return [];
        }
      });
    const expectedReason = scenario === "early_session_readiness" ? "assignment_unavailable" : "descriptor_failed";
    const failures = parsed.filter(
      (entry) => entry.message === "remote review preparation failed" && entry.fields?.reason === expectedReason,
    );
    expect(failures).toHaveLength(1);
    const stage = failures[0]!.fields!.stage;
    if (scenario === "early_session_readiness") {
      expect(stage).not.toBe("descriptor");
      expect(["pre_dispatch", "session_readiness", "github_source_identity"]).toContain(stage as string);
    } else {
      expect(stage).toBe("descriptor");
    }
    expect(failures[0]!.fields).toEqual({
      component: "remote-review",
      jobId: job.id,
      attemptId: job.claimToken,
      environmentId: environment.id,
      stage,
      reason: expectedReason,
    });
    const preparationStages = parsed
      .filter((entry) => entry.message === "controller review preparation")
      .map((entry) => entry.fields?.stage);
    if (scenario === "early_session_readiness") expect(preparationStages).not.toContain("descriptor");
    else expect(preparationStages).toContain("descriptor");
    const lines = log.mock.calls.map(([line]) => String(line)).join("\n");
    expect(lines).not.toContain("publisher-secret");
    expect(lines).not.toContain("private raw error body");
    expect(lines).not.toContain("/tmp/secret-token");
    expect(JSON.stringify(failures)).not.toContain(fixtureWorkspaceRoot);
  } finally {
    log.mockRestore();
    database.close();
  }
});

test.each([
  "success",
  "ack_lost",
  "malformed",
  "provenance",
  "rejected",
  "blocked",
  "blocked_absent",
  "blocked_missing_evidence",
  "blocked_environment_only",
  "blocked_digest",
  "process_failed",
  "result_rejected",
  "environment_fault",
  "unavailable",
  "deadline",
  "stalled_admission",
  "admission_before_cap",
  "expired_receipt",
  "expired_admission",
  "closed",
  "receipt_rejected",
  "result_digest",
  "citation_mismatch",
  "citation_read_failure",
  "citation_ack_lost",
  "evidence_slow",
  "evidence_failed_running",
  "evidence_failed_after_result",
  "evidence_undrained",
  "controller evidence deadline",
] as const)("remote production compute boundary: %s", async (scenario) => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const environment = readyRemoteReviewEnvironment(repositories);
    admitNativeJob(repositories, repository, new Date().toISOString(), false);
    const job = repositories.claimNextReviewJob();
    if (!job?.claimToken || !job.environmentIncarnation || !job.preparationDeadline)
      throw new Error("Expected a claimed remote preparation");
    expect(job.environmentId).toBe(environment.id);
    const { claimToken, environmentIncarnation, preparationDeadline } = job;
    const descriptorDigest = "d".repeat(64);
    const executionTimeoutMs =
      scenario === "deadline" || scenario === "evidence_slow" || scenario === "controller evidence deadline"
        ? 120
        : 5_000;
    const graph = { headSha, baseSha, mergeBaseSha: baseSha };
    const citationScenario = scenario.startsWith("citation_");
    const stdout =
      scenario === "malformed"
        ? "not a structured result"
        : analysisOutput(
            citationScenario
              ? {
                  findings: [
                    {
                      severity: "P2",
                      title: "Check",
                      explanation: "The cited code is incorrect.",
                      action: "Correct the code.",
                      blocking: false,
                      axes: ["A1"],
                      evidence: {
                        revision: "head",
                        path: "src/index.ts",
                        startLine: 1,
                        endLine: 1,
                        quote: "invented code",
                      },
                      attribution: {
                        trigger: "The cited code is treated as existing behavior.",
                        before: "Before this change the cited behavior was not established.",
                        after: "The result relies on the invented code.",
                        causalPath: "The citation does not match the admitted immutable source.",
                        anchors: [
                          {
                            revision: "head",
                            path: "src/index.ts",
                            startLine: 1,
                            endLine: 1,
                            quote: "invented code",
                          },
                        ],
                      },
                    },
                  ],
                }
              : {},
          );
    const result: ReviewAgentResult = {
      category: "analysis_completed",
      analysis: stdout,
      diagnostic: "remote execution drained",
      sourceDigest: scenario === "provenance" ? "0".repeat(64) : sha256Hex(canonicalizeJson(graph)),
      synthesisDigest: nativeAnalysisDigest(
        parseNativeReviewAnalysis(scenario === "malformed" ? analysisOutput() : stdout, headSha, baseSha),
      ),
    };
    const delivery = {
      attemptId: claimToken,
      environmentId: environment.id,
      agentIncarnation: environmentIncarnation,
      descriptorDigest,
      resultDigest: reviewAgentResultDigest(result),
    };
    const launched = Promise.withResolvers<void>();
    let evidenceReady = false;
    let launches = 0;
    let acknowledgements = 0;
    let rejections = 0;
    let posts = 0;
    let cancelled = false;
    let cancellationTime = 0;
    let admittedDeadline = 0;
    let prepareCalls = 0;
    let remoteResultAt = 0;
    let evidenceFinishedAt = 0;
    const compute: RemoteReviewCompute = {
      reject: async (rejected) => {
        rejections += 1;
        expect(rejected).toEqual(delivery);
        expect(
          repositories.recordNegativeComputeResult({
            claimToken: rejected.attemptId,
            jobId: job.id,
            environmentId: rejected.environmentId,
            agentId: "remote-agent",
            agentIncarnation: rejected.agentIncarnation,
            descriptorDigest: rejected.descriptorDigest,
            resultDigest: rejected.resultDigest,
            outcome: {
              kind: "controller_rejected_analysis",
              reason: "Controller rejected remote analysis against immutable evidence",
            },
          }),
        ).toBeTrue();
        expect(repositories.readAcceptedComputeResult(job.claimToken!)).toBeNull();
        expect(database.sqlite.query("SELECT * FROM review_publication_intents").all()).toEqual([]);
        if (scenario === "citation_ack_lost") throw new Error("Lost negative ACK");
      },
      execute: async (input) => {
        expect(input).toMatchObject({
          environmentId: environment.id,
          agentIncarnation: environmentIncarnation,
          attemptId: claimToken,
          preset: "review-luna",
          executionTimeoutMs,
        });
        expect(JSON.stringify(input)).not.toContain("publisher-secret");
        expect(input).not.toHaveProperty("environment");
        expect(input.readonlyContext).toContain("observedDescriptionDigest");
        // Waiting on controller descriptor admission may outlast a full model session budget.
        if (scenario === "deadline") await Bun.sleep(executionTimeoutMs * 2);
        input.signal.throwIfAborted();
        expect(input.preparationSignal?.aborted).toBeFalse();
        input.onPreparationStage?.("descriptor");
        expect(
          repositories.computeEnvironments.transitionReservation(claimToken, "RESERVED", "DISPATCHING", {
            agentId: "remote-agent",
            agentIncarnation: environmentIncarnation,
            descriptorDigest,
          }),
        ).toBeTrue();
        input.onPreparationDispatched?.(
          scenario === "stalled_admission" || scenario === "admission_before_cap" ? 25 : 60_000,
        );
        if (scenario === "stalled_admission") {
          await new Promise<void>((resolve) => input.signal.addEventListener("abort", () => resolve(), { once: true }));
          input.signal.throwIfAborted();
        }
        // Descriptor dispatch does not admit execution; the resident may be delayed
        // longer than the execution budget before its first durable execution clock.
        if (scenario === "deadline") {
          await Bun.sleep(executionTimeoutMs * 2);
          expect(input.signal.aborted).toBeFalse();
        }
        expect(repositories.computeEnvironments.transitionReservation(claimToken, "DISPATCHING", "RUNNING")).toBeTrue();
        const executionDeadline = Date.now() + executionTimeoutMs;
        admittedDeadline = executionDeadline;
        if (scenario === "expired_receipt") {
          input.onExecutionExpired?.();
          expect(input.signal.aborted).toBeTrue();
          return {
            kind: "pr_checkout_rejected",
            reason: "Late negative result",
            postResultDeadlinePerfNow: performance.now(),
          };
        }
        if (scenario === "expired_admission") {
          input.onExecutionAdmitted?.(0);
          expect(input.signal.aborted).toBeTrue();
          return {
            kind: "analysis_completed",
            stdout,
            result,
            delivery,
            postResultDeadlinePerfNow: performance.now(),
          };
        }
        input.onExecutionAdmitted?.(executionTimeoutMs);
        const postResultDeadlinePerfNow = performance.now() + executionTimeoutMs;
        if (scenario === "admission_before_cap") {
          await Bun.sleep(75);
          expect(input.signal.aborted).toBeFalse();
          return { kind: "analysis_process_failed", reason: "GJC exited 1", postResultDeadlinePerfNow };
        }
        if (scenario === "deadline") {
          input.onExecutionAdmitted?.(-1);
          input.onExecutionAdmitted?.(executionTimeoutMs + 5_000);
          await Bun.sleep(25);
          expect(input.signal.aborted).toBeFalse();
          // The SSH session manager owns the execution timer after admission.
          setTimeout(() => input.onExecutionExpired?.(), executionTimeoutMs);
        }
        launches += 1;
        launched.resolve();
        // The supervisor drains with its result, so nothing on the host renews this lease again.
        if (scenario === "evidence_slow")
          database.sqlite
            .query("UPDATE review_jobs SET lease_expires_at=? WHERE id=?")
            .run(new Date(Date.now() + 200).toISOString(), job.id);
        if (scenario === "controller evidence deadline") {
          remoteResultAt = Date.now();
          // The result is on time and the lease is renewable, but controller
          // evidence must still not outlive the execution deadline into publication.
          database.sqlite
            .query("UPDATE review_jobs SET lease_expires_at=? WHERE id=?")
            .run(new Date(Date.now() + 200).toISOString(), job.id);
        }
        if (
          scenario === "deadline" ||
          scenario === "closed" ||
          scenario === "evidence_failed_running" ||
          scenario === "evidence_undrained"
        ) {
          await new Promise<void>((resolve) => {
            input.signal.addEventListener(
              "abort",
              () => {
                cancelled = true;
                cancellationTime = Date.now();
                resolve();
              },
              { once: true },
            );
          });
          input.signal.throwIfAborted();
        }
        if (scenario === "environment_fault")
          return { kind: "environment_fault", reason: "provider broker unavailable", postResultDeadlinePerfNow };
        if (scenario === "rejected")
          return { kind: "pr_checkout_rejected", reason: "Untrusted SYSTEM.md", postResultDeadlinePerfNow };
        if (scenario === "blocked" || scenario.startsWith("blocked_"))
          return {
            kind: "checkout_policy_blocked",
            checkoutPolicyBlock: {
              schemaVersion: 1,
              checkoutPolicyDigest: CHECKOUT_POLICY_DIGEST,
              blockedInputsDigest:
                scenario === "blocked_digest" ? "a".repeat(64) : sha256Hex(canonicalizeJson(["SYSTEM.md"])),
              paths: [".gjc/SYSTEM.md"],
              omittedPathCount: 0,
            },
            postResultDeadlinePerfNow,
          };
        if (scenario === "receipt_rejected")
          database.sqlite
            .query("UPDATE compute_environment_reservations SET descriptor_digest=? WHERE claim_token=?")
            .run("e".repeat(64), job.claimToken!);
        if (scenario === "result_digest")
          return {
            kind: "analysis_completed",
            stdout,
            result,
            delivery: { ...delivery, resultDigest: "0".repeat(64) },
            postResultDeadlinePerfNow,
          };
        if (scenario === "result_rejected")
          return {
            kind: "analysis_process_failed",
            reason: "Review result rejected: commit binding (baseSha)",
            resultRejection: { rule: "commit_binding", field: "baseSha" },
            postResultDeadlinePerfNow,
          };
        if (scenario === "process_failed")
          return { kind: "analysis_process_failed", reason: "GJC exited 1", postResultDeadlinePerfNow };
        return { kind: "analysis_completed", stdout, result, delivery, postResultDeadlinePerfNow };
      },
      acknowledge: async (accepted) => {
        acknowledgements += 1;
        expect(evidenceReady).toBeTrue();
        expect(accepted).toEqual(delivery);
        expect(posts).toBe(0);
        const receipt = database.sqlite
          .query(
            "SELECT state,result_digest,seal_identity_digest FROM compute_environment_reservations WHERE claim_token=?",
          )
          .get(job.claimToken!);
        expect(receipt).toMatchObject({ state: "RESULT_ACCEPTED", result_digest: delivery.resultDigest });
        expect(database.sqlite.query("SELECT body FROM review_publication_intents").get()).toMatchObject({
          body: expect.stringContaining("No blocking findings."),
        });
        if (scenario === "ack_lost") throw new Error("SSH stream lost after durable acceptance");
      },
    };
    let prReads = 0;
    const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
    const runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} } },
      repositories,
      ...(scenario === "unavailable" ? {} : { remoteReviewCompute: compute }),
      runner: async (request) => {
        if (scenario === "citation_read_failure") throw new Error("Immutable evidence reader unavailable");
        if (request.command === "git" && request.args.includes("ls-tree")) {
          if (scenario === "blocked_missing_evidence") return { exitCode: 128, stdout: "", stderr: "missing objects" };
          const stdout =
            scenario === "blocked_absent"
              ? ""
              : request.args.at(-1) === headSha
                ? `040000 tree ${"c".repeat(40)}\t.gjc\0`
                : `100644 blob ${"d".repeat(40)}\tSYSTEM.md\0${scenario === "blocked_environment_only" ? `120000 blob ${"e".repeat(40)}\tagents\0` : ""}`;
          return { exitCode: 0, stdout, stderr: "" };
        }
        return { exitCode: 0, stdout: "actual code", stdoutBytes: new TextEncoder().encode("actual code"), stderr: "" };
      },
      environment: { PARANG_GITHUB_USER_TOKEN: "publisher-secret", PARANG_WORKSPACE_ROOT: fixtureWorkspaceRoot },
      seams: {
        gateway: nativeGateway({
          verifyUser: async () => ({ id: "101", login: "reviewer" }),
          getPullRequest: async () => {
            prReads += 1;
            return scenario === "closed" && launches > 0 ? { ...pullRequest, state: "CLOSED" } : pullRequest;
          },
          getCoherentPullRequestObservation: async () => ({
            pullRequest,
            description,
            checks: ciRollupChecks(null, []),
          }),
          getPullRequestReviews: async () => [],
          run: async (args: readonly string[]) => {
            if (args.includes("POST")) posts += 1;
            return { exitCode: 0, stdout: JSON.stringify({ submitted_at: new Date().toISOString() }), stderr: "" };
          },
        } as unknown as GhGateway),
        prepareRemoteEvidence: async (input) => {
          prepareCalls += 1;
          expect(input.preparationDeadlineMs).toBeGreaterThanOrEqual(Date.parse(preparationDeadline));
          if (scenario === "controller evidence deadline") {
            await launched.promise;
            await Bun.sleep(400);
            evidenceFinishedAt = Date.now();
          } else if (scenario.startsWith("evidence_")) {
            await launched.promise;
            if (scenario === "evidence_failed_running") throw new RemoteReviewSourceFetchError("fetch failed");
            if (scenario === "evidence_undrained") throw new UndrainedCommandError("native writer");
            if (scenario === "evidence_slow")
              input.signal.addEventListener(
                "abort",
                () => {
                  cancelled = true;
                  cancellationTime = Date.now();
                },
                { once: true },
              );
            await Bun.sleep(400);
            if (scenario === "evidence_slow") {
              expect(input.signal.aborted).toBeTrue();
              expect(cancelled).toBeTrue();
              expect(cancellationTime).toBeGreaterThanOrEqual(admittedDeadline);
              expect(cancellationTime).toBeLessThan(admittedDeadline + 1_000);
              expect(Date.now()).toBeGreaterThan(admittedDeadline);
            } else expect(input.signal.aborted).toBeFalse();
            expect({ acknowledgements, posts }).toEqual({ acknowledgements: 0, posts: 0 });
            if (scenario === "evidence_failed_after_result") throw new Error("graph mismatch");
          }
          evidenceReady = true;
          return {
            attemptId: claimToken,
            generationId: "test-generation",
            gitDir: join(fixtureWorkspaceRoot, ".repository-evidence", claimToken),
            graph,
          };
        },
        createWorktree: async () => {
          throw new Error("remote assignment must not create a local checkout");
        },
        runReviewSession: async () => {
          throw new Error("remote assignment must not start local GJC");
        },
        reviewSessionTimeoutMs: executionTimeoutMs,
        remoteObservationIntervalMs: 1,
      },
    });
    if (
      ["provenance", "environment_fault", "unavailable", "result_digest", "stalled_admission"].includes(scenario) ||
      scenario.startsWith("blocked_")
    ) {
      const execution = runtime.executeReview(job);
      if (scenario === "unavailable") {
        await expect(execution).rejects.toBeInstanceOf(RemoteReviewPreparationError);
        await expect(execution).rejects.toMatchObject({ reason: "assignment_unavailable" });
        expect(repositories.computeEnvironments.listReservations(environment.id)).toMatchObject([
          { claimToken, state: "RESERVED", descriptorDigest: null },
        ]);
      } else {
        await expect(execution).rejects.toBeInstanceOf(RemoteReviewEnvironmentError);
      }
      if (scenario === "stalled_admission") {
        await expect(execution).rejects.toThrow("Remote preparation deadline exceeded after dispatch");
        expect(repositories.computeEnvironments.listReservations(environment.id)[0]?.state).toBe("DISPATCHING");
      }
      expect(database.sqlite.query("SELECT * FROM review_checkout_policy_blocks_v1").all()).toEqual([]);
      expect(database.sqlite.query("SELECT * FROM review_checkout_policy_notices_v1").all()).toEqual([]);
      expect(database.sqlite.query("SELECT * FROM review_publication_intents").all()).toEqual([]);
    } else if (scenario === "evidence_undrained") {
      await expect(runtime.executeReview(job)).rejects.toMatchObject({ reason: "native_drain_unresolved" });
      expect(cancelled).toBeTrue();
    } else if (scenario === "receipt_rejected") {
      await expect(runtime.executeReview(job)).rejects.toThrow("Remote result acceptance lost");
    } else {
      const execution = await runtime.executeReview(job);
      const expectedCode =
        scenario === "ack_lost"
          ? "publication_prepost_transient"
          : scenario === "evidence_failed_running"
            ? "github_unavailable"
            : scenario === "evidence_failed_after_result"
              ? "controller_preparation_failed"
              : scenario === "malformed" ||
                  scenario === "process_failed" ||
                  scenario === "result_rejected" ||
                  scenario === "admission_before_cap" ||
                  citationScenario
                ? "review_analysis_failed"
                : scenario === "rejected"
                  ? "pr_checkout_rejected"
                  : scenario === "blocked"
                    ? "checkout_policy_blocked"
                    : scenario === "deadline" || scenario === "expired_receipt" || scenario === "expired_admission"
                      ? "review_session_stale"
                      : scenario === "closed"
                        ? "pull_request_closed"
                        : "published";
      if (scenario === "controller evidence deadline") {
        expect(execution.completion).toMatchObject({
          kind: "runtime_failure",
          code: "review_session_stale",
        });
      } else if (scenario === "success") expect(execution.completion?.kind).toBe("completed_publication");
      else if (scenario === "evidence_slow")
        expect(execution.completion).toMatchObject({
          kind: "runtime_failure",
          code: "review_session_stale",
          retry: "defer",
        });
      else expect(execution.completion?.code).toBe(expectedCode);
      if (scenario === "result_rejected") {
        expect(execution.completion?.retry).toBe("defer");
        expect(execution.detail).toMatchObject({
          error: "Review result rejected: commit binding (baseSha)",
          resultRejection: { rule: "commit_binding", field: "baseSha" },
        });
      }
      if (scenario === "process_failed") expect(execution.detail).not.toHaveProperty("resultRejection");
      if (scenario === "rejected") expect(execution.completion?.retry).toBe("none");
      if (scenario === "blocked") {
        expect(execution).toHaveProperty("checkoutPolicyNoticePublisher");
        expect(execution.completion?.kind).toBe("blocked");
      }
    }
    expect(prepareCalls).toBe(scenario === "unavailable" ? 0 : 1);
    expect(launches).toBe(
      scenario === "unavailable" ||
        scenario === "stalled_admission" ||
        scenario === "admission_before_cap" ||
        scenario.startsWith("expired_")
        ? 0
        : 1,
    );
    if (scenario.startsWith("expired_")) {
      expect(repositories.readAcceptedComputeResult(claimToken)).toBeNull();
      expect(database.sqlite.query("SELECT * FROM review_publication_intents").all()).toEqual([]);
    }
    expect(rejections).toBe(scenario === "citation_mismatch" || scenario === "citation_ack_lost" ? 1 : 0);
    if (citationScenario) {
      expect(repositories.readNegativeComputeResult(job.claimToken!) !== null).toBe(
        scenario !== "citation_read_failure",
      );
      expect(repositories.computeEnvironments.listReservations(environment.id)[0]?.state).toBe("RUNNING");
      expect(repositories.readAcceptedComputeResult(job.claimToken!)).toBeNull();
      expect(database.sqlite.query("SELECT * FROM review_publication_intents").all()).toEqual([]);
    }
    const published = scenario === "success";
    expect(acknowledgements).toBe(published || scenario === "ack_lost" ? 1 : 0);
    expect(posts).toBe(published ? 1 : 0);
    if (scenario.startsWith("evidence_") && !published) {
      expect(cancelled).toBe(scenario !== "evidence_failed_after_result");
      expect(repositories.readNegativeComputeResult(claimToken)).toBeNull();
      expect(database.sqlite.query("SELECT * FROM review_publication_intents").all()).toEqual([]);
    }
    if (scenario === "evidence_slow") {
      expect(repositories.readAcceptedComputeResult(claimToken)).toBeNull();
      expect(repositories.computeEnvironments.listReservations(environment.id)[0]?.state).toBe("RUNNING");
    }
    if (scenario === "controller evidence deadline") {
      expect(remoteResultAt).toBeLessThan(admittedDeadline);
      expect(evidenceFinishedAt).toBeGreaterThan(admittedDeadline);
      expect(evidenceReady).toBeTrue();
      const lease = database.sqlite
        .query<{ lease_expires_at: string }, [string]>("SELECT lease_expires_at FROM review_jobs WHERE id=?")
        .get(job.id);
      expect(lease).not.toBeNull();
      expect(Date.parse(lease!.lease_expires_at)).toBeGreaterThan(admittedDeadline + 1_000);
      expect(repositories.readAcceptedComputeResult(claimToken)).toBeNull();
      expect(database.sqlite.query("SELECT * FROM review_publication_intents").all()).toEqual([]);
      expect(repositories.computeEnvironments.listReservations(environment.id)[0]?.state).toBe("RUNNING");
    }
    if (scenario === "deadline" || scenario === "closed") {
      expect(cancelled).toBeTrue();
      if (scenario === "deadline") {
        expect(cancellationTime).toBeGreaterThanOrEqual(admittedDeadline);
        expect(cancellationTime).toBeLessThan(admittedDeadline + 1_000);
      }
      expect(prReads).toBeGreaterThan(1);
    }
    if (scenario === "ack_lost") {
      const receipt = database.sqlite
        .query<{ seal_identity_digest: string }, []>(
          "SELECT seal_identity_digest FROM compute_environment_reservations WHERE accepted_at IS NOT NULL",
        )
        .get()!;
      expect(
        repositories.acceptComputeResult({
          claimToken,
          environmentId: environment.id,
          agentIncarnation: environmentIncarnation,
          descriptorDigest,
          resultDigest: delivery.resultDigest,
          sealIdentityDigest: receipt.seal_identity_digest,
        }),
      ).toBeTrue();
      expect(
        repositories.acceptComputeResult({
          claimToken,
          environmentId: environment.id,
          agentIncarnation: environmentIncarnation,
          descriptorDigest,
          resultDigest: "f".repeat(64),
          sealIdentityDigest: receipt.seal_identity_digest,
        }),
      ).toBeFalse();
      const recovered = await runtime.executeReview({ ...job, publicationOnly: true });
      expect(recovered.completion?.kind).toBe("completed_publication");
      expect(launches).toBe(1);
      expect(prepareCalls).toBe(1);
      expect(acknowledgements).toBe(1);
      expect(posts).toBe(1);
    }
  } finally {
    database.close();
  }
});

test.each([
  "evidence_ready",
  "pending_evidence",
] as const)("#422 post-result deadline during %s verification defers review_session_stale without controller_context_lost", async (evidencePath) => {
  const database = new ParangDatabase(":memory:");
  const transport = new ProductionComputeTransport();
  const events: { event: string; fields: Readonly<Record<string, unknown>> }[] = [];
  const evidenceGate = Promise.withResolvers<void>();
  const verificationGate = Promise.withResolvers<void>();
  let resultDelivered = false;
  let postResultPullRequestReads = 0;
  let posts = 0;
  let manager: ComputeSessionManager | undefined;
  let runtime: Awaited<ReturnType<typeof createProductionReviewWorkerRuntime>> | undefined;
  try {
    const repositories = new Repositories(database);
    const remote = readyRemoteReviewEnvironment(repositories);
    const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
    const graph = { headSha, baseSha, mergeBaseSha: baseSha };
    const stdout = analysisOutput();
    const result: ReviewAgentResult = {
      category: "analysis_completed",
      analysis: stdout,
      diagnostic: "remote execution drained",
      sourceDigest: sha256Hex(canonicalizeJson(graph)),
      synthesisDigest: nativeAnalysisDigest(parseNativeReviewAnalysis(stdout, headSha, baseSha)),
    };
    const resultDigest = reviewAgentResultDigest(result);
    const gateway = nativeGateway({
      verifyUser: async () => ({ id: "101", login: "reviewer" }),
      getPullRequest: async () => {
        if (resultDelivered) {
          postResultPullRequestReads += 1;
          if (evidencePath === "evidence_ready" && postResultPullRequestReads === 1) await verificationGate.promise;
        }
        return pullRequest;
      },
      getCoherentPullRequestObservation: async () => ({
        pullRequest,
        description,
        checks: ciRollupChecks(null, []),
      }),
      getPullRequestReviews: async () => [],
      run: async (args: readonly string[]) => {
        if (args.includes("POST")) posts += 1;
        return { exitCode: 0, stdout: "{}", stderr: "" };
      },
    } as unknown as GhGateway);
    manager = productionRemoteReviewManager(repositories, remote.id, transport, (event, fields) =>
      events.push({ event, fields }),
    );
    runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} } },
      repositories,
      remoteReviewCompute: manager,
      runner: async (request) => {
        if (request.command === "git" && request.args.includes("ls-tree"))
          return { exitCode: 0, stdout: "", stderr: "" };
        return { exitCode: 0, stdout: "actual code", stdoutBytes: new TextEncoder().encode("actual code"), stderr: "" };
      },
      environment: { PARANG_GITHUB_USER_TOKEN: "publisher-secret", PARANG_WORKSPACE_ROOT: fixtureWorkspaceRoot },
      seams: {
        gateway,
        prepareRemoteEvidence: async (input) => {
          if (evidencePath === "pending_evidence") await evidenceGate.promise;
          return {
            attemptId: input.attemptId,
            generationId: "test-generation",
            gitDir: join(fixtureWorkspaceRoot, ".repository-evidence", input.attemptId),
            graph,
          };
        },
        createWorktree: async () => {
          throw new Error("remote assignment must not create a local checkout");
        },
        runReviewSession: async () => {
          throw new Error("remote assignment must not start local GJC");
        },
        reviewSessionTimeoutMs: 200,
        remoteObservationIntervalMs: 60_000,
      },
    });
    await manager.poll();
    await productionWaitFor(() => repositories.computeEnvironments.get(remote.id)?.status === "ready");
    const queued = admitNativeJob(repositories, repository, new Date().toISOString(), false);
    const directStarted = Promise.withResolvers<Extract<ReviewAgentMessage, { type: "direct_start" }>>();
    transport.onDirectStart = (message) => directStarted.resolve(message);
    const started = Date.now();
    const running = runOneReview(repositories, runtime.executeReview);
    const start = await directStarted.promise;
    resultDelivered = true;
    transport.emit({
      version: 1,
      type: "result",
      attemptId: start.descriptor.attemptId,
      descriptorDigest: start.descriptorDigest,
      agentIncarnation: "healthy-remote-incarnation",
      result,
      resultDigest,
    });
    // The result arrived before the 200ms deadline; post-session verification
    // now crosses it and aborts the controller review context.
    await Bun.sleep(400);
    await transport.close();
    await productionWaitFor(() => repositories.computeEnvironments.get(remote.id)?.status !== "ready");
    await manager.poll();
    evidenceGate.resolve();
    verificationGate.resolve();
    expect(await running).toBeTrue();
    const deferred = database.sqlite
      .query<
        {
          state: string;
          completion_code: string | null;
          error: string | null;
          claim_token: string | null;
          retry_not_before: string | null;
        },
        [string]
      >("SELECT state,completion_code,error,claim_token,retry_not_before FROM review_jobs WHERE id=?")
      .get(queued.id)!;
    const { retry_not_before: retryNotBefore, ...jobState } = deferred;
    expect(jobState).toEqual({
      state: "QUEUED",
      completion_code: "review_session_stale",
      error: "review_session_stale",
      claim_token: null,
    });
    expect(retryNotBefore).not.toBeNull();
    expect(Date.parse(retryNotBefore!)).toBeGreaterThanOrEqual(started + 60_000);
    expect(Date.parse(retryNotBefore!)).toBeLessThanOrEqual(Date.now() + 60_000);
    expect(posts).toBe(0);
    expect(repositories.readAcceptedComputeResult(start.descriptor.attemptId)).toBeNull();
    expect(database.sqlite.query("SELECT * FROM review_publication_intents").all()).toEqual([]);
    expect(events.some(({ event }) => event === "compute_attempt_context_unavailable")).toBeFalse();
    expect(transport.messages.some((message) => message.type === "cancel")).toBeFalse();
  } finally {
    evidenceGate.resolve();
    verificationGate.resolve();
    if (manager !== undefined) await manager.stop().catch(() => {});
    await runtime?.stopReviewRuntime?.();
    database.close();
  }
});

test.each([
  "evidence_ready",
  "pending_evidence",
] as const)("#422 durably accepted %s result crossing the post-result publication deadline publishes once without loss or duplication", async (evidencePath) => {
  const database = new ParangDatabase(":memory:");
  const transport = new ProductionComputeTransport();
  const events: { event: string; fields: Readonly<Record<string, unknown>> }[] = [];
  const evidenceGate = Promise.withResolvers<void>();
  const publicationGate = Promise.withResolvers<void>();
  let resultDelivered = false;
  let postResultPullRequestReads = 0;
  let posts = 0;
  let manager: ComputeSessionManager | undefined;
  let runtime: Awaited<ReturnType<typeof createProductionReviewWorkerRuntime>> | undefined;
  try {
    const repositories = new Repositories(database);
    const remote = readyRemoteReviewEnvironment(repositories);
    const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
    const graph = { headSha, baseSha, mergeBaseSha: baseSha };
    const stdout = analysisOutput();
    const result: ReviewAgentResult = {
      category: "analysis_completed",
      analysis: stdout,
      diagnostic: "remote execution drained",
      sourceDigest: sha256Hex(canonicalizeJson(graph)),
      synthesisDigest: nativeAnalysisDigest(parseNativeReviewAnalysis(stdout, headSha, baseSha)),
    };
    const resultDigest = reviewAgentResultDigest(result);
    const gateway = nativeGateway({
      verifyUser: async () => ({ id: "101", login: "reviewer" }),
      getPullRequest: async () => {
        if (resultDelivered) {
          postResultPullRequestReads += 1;
          if (postResultPullRequestReads === 2) await publicationGate.promise;
        }
        return pullRequest;
      },
      getCoherentPullRequestObservation: async () => ({
        pullRequest,
        description,
        checks: ciRollupChecks(null, []),
      }),
      getPullRequestReviews: async () => [],
      run: async (args: readonly string[]) => {
        if (args.includes("POST")) posts += 1;
        return { exitCode: 0, stdout: JSON.stringify({ submitted_at: new Date().toISOString() }), stderr: "" };
      },
    } as unknown as GhGateway);
    manager = productionRemoteReviewManager(repositories, remote.id, transport, (event, fields) =>
      events.push({ event, fields }),
    );
    runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} } },
      repositories,
      remoteReviewCompute: manager,
      runner: async (request) => {
        if (request.command === "git" && request.args.includes("ls-tree"))
          return { exitCode: 0, stdout: "", stderr: "" };
        return { exitCode: 0, stdout: "actual code", stdoutBytes: new TextEncoder().encode("actual code"), stderr: "" };
      },
      environment: { PARANG_GITHUB_USER_TOKEN: "publisher-secret", PARANG_WORKSPACE_ROOT: fixtureWorkspaceRoot },
      seams: {
        gateway,
        prepareRemoteEvidence: async (input) => {
          if (evidencePath === "pending_evidence") await evidenceGate.promise;
          return {
            attemptId: input.attemptId,
            generationId: "test-generation",
            gitDir: join(fixtureWorkspaceRoot, ".repository-evidence", input.attemptId),
            graph,
          };
        },
        createWorktree: async () => {
          throw new Error("remote assignment must not create a local checkout");
        },
        runReviewSession: async () => {
          throw new Error("remote assignment must not start local GJC");
        },
        reviewSessionTimeoutMs: 400,
        remoteObservationIntervalMs: 60_000,
      },
    });
    await manager.poll();
    await productionWaitFor(() => repositories.computeEnvironments.get(remote.id)?.status === "ready");
    admitNativeJob(repositories, repository, new Date().toISOString(), false);
    const claimed = repositories.claimNextReviewJob();
    if (!claimed?.claimToken || !claimed.environmentIncarnation)
      throw new Error("Expected a claimed remote preparation");
    const job = () =>
      database.sqlite
        .query<
          { state: string; completion_code: string | null; error: string | null; claim_token: string | null },
          [string]
        >("SELECT state,completion_code,error,claim_token FROM review_jobs WHERE id=?")
        .get(claimed.id)!;
    const directStarted = Promise.withResolvers<Extract<ReviewAgentMessage, { type: "direct_start" }>>();
    transport.onDirectStart = (message) => directStarted.resolve(message);
    const started = Date.now();
    const execution = runtime.executeReview(claimed);
    void execution.catch(() => {});
    const start = await directStarted.promise;
    resultDelivered = true;
    transport.emit({
      version: 1,
      type: "result",
      attemptId: start.descriptor.attemptId,
      descriptorDigest: start.descriptorDigest,
      agentIncarnation: "healthy-remote-incarnation",
      result,
      resultDigest,
    });
    evidenceGate.resolve();
    // The result is durably accepted and acknowledged before publication,
    // then the publication preflight crosses the 400ms execution deadline.
    await productionWaitFor(() => repositories.readAcceptedComputeResult(start.descriptor.attemptId) !== null);
    await Bun.sleep(600);
    await transport.close();
    await productionWaitFor(() => repositories.computeEnvironments.get(remote.id)?.status !== "ready");
    await manager.poll();
    publicationGate.resolve();
    const first = await execution;
    expect(job()).toMatchObject({ state: "RUNNING", claim_token: claimed.claimToken });
    expect(job().completion_code).not.toBe("controller_context_lost");
    expect(events.some(({ event }) => event === "compute_attempt_context_unavailable")).toBeFalse();
    expect(transport.messages.some((message) => message.type === "cancel")).toBeFalse();
    expect(repositories.readAcceptedComputeResult(start.descriptor.attemptId)).not.toBeNull();
    expect(database.sqlite.query("SELECT * FROM review_publication_intents").all()).toHaveLength(1);
    expect(first.completion).toMatchObject({
      kind: "runtime_failure",
      code: "review_session_stale",
      retry: "defer",
      phase: "controller",
    });
    const retryNotBefore = first.completion!.retryNotBefore;
    expect(retryNotBefore).toBeDefined();
    expect(Date.parse(retryNotBefore!)).toBeGreaterThanOrEqual(started + 60_000);
    expect(Date.parse(retryNotBefore!)).toBeLessThanOrEqual(Date.now() + 60_000);
    expect(posts).toBe(0);
    const recovered = await runtime.executeReview({ ...claimed, publicationOnly: true });
    expect(recovered.completion?.kind).toBe("completed_publication");
    expect(posts).toBe(1);
    expect(transport.messages.filter((message) => message.type === "direct_start")).toHaveLength(1);
    expect(database.sqlite.query("SELECT * FROM review_publication_intents").all()).toHaveLength(1);
    expect(job()).toMatchObject({ state: "COMPLETED", completion_code: "completed_publication" });
  } finally {
    evidenceGate.resolve();
    publicationGate.resolve();
    if (manager !== undefined) await manager.stop().catch(() => {});
    await runtime?.stopReviewRuntime?.();
    database.close();
  }
});

test("#422-follow an unacknowledged durable extension grant does not extend a handed-off result past the soft decision window", async () => {
  const database = new ParangDatabase(":memory:");
  const transport = new ProductionComputeTransport();
  const originalSetTimeout = globalThis.setTimeout;
  const postResultDelays: number[] = [];
  let capturePostResultTimers = false;
  const timerSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
    callback: (...args: unknown[]) => void,
    milliseconds?: number,
    ...args: unknown[]
  ) => {
    if (capturePostResultTimers && typeof milliseconds === "number") postResultDelays.push(milliseconds);
    return originalSetTimeout(callback, milliseconds, ...args);
  }) as typeof setTimeout);
  let manager: ComputeSessionManager | undefined;
  let runtime: Awaited<ReturnType<typeof createProductionReviewWorkerRuntime>> | undefined;
  try {
    const repositories = new Repositories(database);
    const remote = readyRemoteReviewEnvironment(repositories);
    const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
    const graph = { headSha, baseSha, mergeBaseSha: baseSha };
    const stdout = analysisOutput();
    const result: ReviewAgentResult = {
      category: "analysis_completed",
      analysis: stdout,
      diagnostic: "remote execution drained",
      sourceDigest: sha256Hex(canonicalizeJson(graph)),
      synthesisDigest: nativeAnalysisDigest(parseNativeReviewAnalysis(stdout, headSha, baseSha)),
    };
    const resultDigest = reviewAgentResultDigest(result);
    let resultDelivered = false;
    let postResultPreflightReached = false;
    let extensionGranted = false;
    let statusRequests = 0;
    let posts = 0;
    transport.onMessage = (message) => {
      if (message.type === "status_request") {
        statusRequests += 1;
        transport.emit({
          version: 1,
          type: "status_response",
          attemptId: message.attemptId,
          descriptorDigest: message.descriptorDigest,
          agentIncarnation: message.agentIncarnation,
          nonce: message.nonce,
          verdict: "running",
          producerSeq: 7,
          milestoneSeq: 3,
          milestoneAgeMs: 1_000,
          reason: "qualifying_progress",
          phase: "model_wait_or_stream",
        });
      } else if (message.type === "extension_grant") {
        extensionGranted = true;
        // Withhold extension_ack so the manager keeps the bounded soft decision
        // window when the result is handed off to the controller.
      }
    };
    const gateway = nativeGateway({
      verifyUser: async () => {
        if (resultDelivered) postResultPreflightReached = true;
        return { id: "101", login: "reviewer" };
      },
      getPullRequest: async () => pullRequest,
      getCoherentPullRequestObservation: async () => ({
        pullRequest,
        description,
        checks: ciRollupChecks(null, []),
      }),
      getPullRequestReviews: async () => [],
      run: async (args: readonly string[]) => {
        if (args.includes("POST")) posts += 1;
        return { exitCode: 0, stdout: JSON.stringify({ submitted_at: new Date().toISOString() }), stderr: "" };
      },
    } as unknown as GhGateway);
    manager = productionRemoteReviewManager(repositories, remote.id, transport);
    runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} } },
      repositories,
      remoteReviewCompute: manager,
      runner: async (request) => {
        if (request.command === "git" && request.args.includes("ls-tree"))
          return { exitCode: 0, stdout: "", stderr: "" };
        return { exitCode: 0, stdout: "actual code", stdoutBytes: new TextEncoder().encode("actual code"), stderr: "" };
      },
      environment: { PARANG_GITHUB_USER_TOKEN: "publisher-secret", PARANG_WORKSPACE_ROOT: fixtureWorkspaceRoot },
      seams: {
        gateway,
        prepareRemoteEvidence: async (input) => ({
          attemptId: input.attemptId,
          generationId: "test-generation",
          gitDir: join(fixtureWorkspaceRoot, ".repository-evidence", input.attemptId),
          graph,
        }),
        createWorktree: async () => {
          throw new Error("remote assignment must not create a local checkout");
        },
        runReviewSession: async () => {
          throw new Error("remote assignment must not start local GJC");
        },
        reviewSessionTimeoutMs: 200,
        remoteObservationIntervalMs: 10_000,
      },
    });
    await manager.poll();
    await productionWaitFor(() => repositories.computeEnvironments.get(remote.id)?.status === "ready");
    admitNativeJob(repositories, repository, new Date().toISOString(), false);
    const claimed = repositories.claimNextReviewJob();
    if (!claimed?.claimToken || !claimed.environmentIncarnation)
      throw new Error("Expected a claimed remote preparation");
    const directStarted = Promise.withResolvers<Extract<ReviewAgentMessage, { type: "direct_start" }>>();
    transport.onDirectStart = (message) => directStarted.resolve(message);
    const execution = runtime.executeReview(claimed);
    void execution.catch(() => {});
    const start = await directStarted.promise;
    expect(await softDeadlineWaitUntil(() => extensionGranted)).toBeTrue();
    expect(statusRequests).toBe(1);
    expect(transport.messages.some((message) => message.type === "extension_grant")).toBeTrue();
    expect(transport.messages.some((message) => message.type === "extension_ack")).toBeFalse();
    expect(repositories.getReviewExtensionGrant(claimed.id, claimed.claimToken)).not.toBeNull();
    capturePostResultTimers = true;
    resultDelivered = true;
    transport.emit({
      version: 1,
      type: "result",
      attemptId: start.descriptor.attemptId,
      descriptorDigest: start.descriptorDigest,
      agentIncarnation: "healthy-remote-incarnation",
      result,
      resultDigest,
    });
    const completed = await execution;
    capturePostResultTimers = false;
    expect(await softDeadlineWaitUntil(() => postResultPreflightReached)).toBeTrue();
    expect(completed.completion?.kind).toBe("completed_publication");
    expect(posts).toBe(1);
    expect(postResultDelays.length).toBeGreaterThan(0);
    const maxPostResultDelay = Math.max(...postResultDelays);
    expect(maxPostResultDelay).toBeLessThanOrEqual(REVIEW_EXECUTION_DECISION_WINDOW_MS + 1_000);
  } finally {
    timerSpy.mockRestore();
    if (manager !== undefined) await manager.stop().catch(() => {});
    await runtime?.stopReviewRuntime?.();
    database.close();
  }
});

test("#422-follow an evidence mismatch preserves its negative receipt and returns bounded while the ACK stalls", async () => {
  const database = new ParangDatabase(":memory:");
  const ackGate = Promise.withResolvers<void>();
  let runtime: Awaited<ReturnType<typeof createProductionReviewWorkerRuntime>> | undefined;
  let running: ReturnType<Awaited<ReturnType<typeof createProductionReviewWorkerRuntime>>["executeReview"]> | undefined;
  try {
    const repositories = new Repositories(database);
    const environment = readyRemoteReviewEnvironment(repositories);
    admitNativeJob(repositories, repository, new Date().toISOString(), false);
    const job = repositories.claimNextReviewJob();
    if (!job?.claimToken || !job.environmentIncarnation || !job.preparationDeadline)
      throw new Error("Expected a claimed remote preparation");
    expect(job.environmentId).toBe(environment.id);
    const { claimToken, environmentIncarnation } = job;
    const descriptorDigest = "d".repeat(64);
    const executionTimeoutMs = 200;
    const graph = { headSha, baseSha, mergeBaseSha: baseSha };
    const stdout = analysisOutput({
      findings: [
        {
          severity: "P2",
          title: "Check",
          explanation: "The cited code is incorrect.",
          action: "Correct the code.",
          blocking: false,
          axes: ["A1"],
          evidence: {
            revision: "head",
            path: "src/index.ts",
            startLine: 1,
            endLine: 1,
            quote: "invented code",
          },
          attribution: {
            trigger: "The cited code is treated as existing behavior.",
            before: "Before this change the cited behavior was not established.",
            after: "The result relies on the invented code.",
            causalPath: "The citation does not match the admitted immutable source.",
            anchors: [
              {
                revision: "head",
                path: "src/index.ts",
                startLine: 1,
                endLine: 1,
                quote: "invented code",
              },
            ],
          },
        },
      ],
    });
    const result: ReviewAgentResult = {
      category: "analysis_completed",
      analysis: stdout,
      diagnostic: "remote execution drained",
      sourceDigest: sha256Hex(canonicalizeJson(graph)),
      synthesisDigest: nativeAnalysisDigest(parseNativeReviewAnalysis(stdout, headSha, baseSha)),
    };
    const delivery = {
      attemptId: claimToken,
      environmentId: environment.id,
      agentIncarnation: environmentIncarnation,
      descriptorDigest,
      resultDigest: reviewAgentResultDigest(result),
    };
    let rejections = 0;
    let posts = 0;
    const compute: RemoteReviewCompute = {
      execute: async (input) => {
        input.onPreparationStage?.("descriptor");
        expect(
          repositories.computeEnvironments.transitionReservation(claimToken, "RESERVED", "DISPATCHING", {
            agentId: "remote-agent",
            agentIncarnation: environmentIncarnation,
            descriptorDigest,
          }),
        ).toBeTrue();
        input.onPreparationDispatched?.(60_000);
        expect(repositories.computeEnvironments.transitionReservation(claimToken, "DISPATCHING", "RUNNING")).toBeTrue();
        input.onExecutionAdmitted?.(executionTimeoutMs);
        return {
          kind: "analysis_completed",
          stdout,
          result,
          delivery,
          postResultDeadlinePerfNow: performance.now() + executionTimeoutMs,
        };
      },
      acknowledge: async () => {
        throw new Error("Evidence mismatch must never acknowledge an accepted result");
      },
      reject: async (rejected) => {
        rejections += 1;
        expect(rejected).toEqual(delivery);
        expect(
          repositories.recordNegativeComputeResult({
            claimToken: rejected.attemptId,
            jobId: job.id,
            environmentId: rejected.environmentId,
            agentId: "remote-agent",
            agentIncarnation: rejected.agentIncarnation,
            descriptorDigest: rejected.descriptorDigest,
            resultDigest: rejected.resultDigest,
            outcome: {
              kind: "controller_rejected_analysis",
              reason: "Controller rejected remote analysis against immutable evidence",
            },
          }),
        ).toBeTrue();
        await ackGate.promise;
      },
    };
    const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
    runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} } },
      repositories,
      remoteReviewCompute: compute,
      runner: async (request) => {
        if (request.command === "git" && request.args.includes("ls-tree"))
          return { exitCode: 0, stdout: "", stderr: "" };
        return { exitCode: 0, stdout: "actual code", stdoutBytes: new TextEncoder().encode("actual code"), stderr: "" };
      },
      environment: { PARANG_GITHUB_USER_TOKEN: "publisher-secret", PARANG_WORKSPACE_ROOT: fixtureWorkspaceRoot },
      seams: {
        gateway: nativeGateway({
          verifyUser: async () => ({ id: "101", login: "reviewer" }),
          getPullRequest: async () => pullRequest,
          getCoherentPullRequestObservation: async () => ({
            pullRequest,
            description,
            checks: ciRollupChecks(null, []),
          }),
          getPullRequestReviews: async () => [],
          run: async (args: readonly string[]) => {
            if (args.includes("POST")) posts += 1;
            return { exitCode: 0, stdout: JSON.stringify({ submitted_at: new Date().toISOString() }), stderr: "" };
          },
        } as unknown as GhGateway),
        prepareRemoteEvidence: async (input) => ({
          attemptId: input.attemptId,
          generationId: "test-generation",
          gitDir: join(fixtureWorkspaceRoot, ".repository-evidence", input.attemptId),
          graph,
        }),
        createWorktree: async () => {
          throw new Error("remote assignment must not create a local checkout");
        },
        runReviewSession: async () => {
          throw new Error("remote assignment must not start local GJC");
        },
        reviewSessionTimeoutMs: executionTimeoutMs,
        remoteObservationIntervalMs: 60_000,
      },
    });
    const execution = runtime.executeReview(job);
    running = execution;
    expect(await softDeadlineWaitUntil(() => rejections === 1)).toBeTrue();
    const outcome = await Promise.race([
      execution.then(
        (value) => ({ kind: "settled" as const, value }),
        (error: unknown) => ({ kind: "rejected" as const, error }),
      ),
      Bun.sleep(2_000).then(() => ({ kind: "timeout" as const })),
    ]);
    if (outcome.kind !== "settled")
      throw new Error(`Evidence mismatch did not return within the bound: ${outcome.kind}`);
    expect(outcome.value.completion).toMatchObject({
      kind: "runtime_failure",
      code: "review_session_stale",
      retry: "defer",
      phase: "controller",
    });
    expect(rejections).toBe(1);
    expect(posts).toBe(0);
    expect(repositories.readAcceptedComputeResult(claimToken)).toBeNull();
    expect(database.sqlite.query("SELECT * FROM review_publication_intents").all()).toEqual([]);
    expect(repositories.readNegativeComputeResult(claimToken)).toMatchObject({
      claimToken,
      jobId: job.id,
      environmentId: environment.id,
      agentIncarnation: environmentIncarnation,
      descriptorDigest,
      resultDigest: delivery.resultDigest,
      outcome: { kind: "controller_rejected_analysis" },
    });
  } finally {
    ackGate.resolve();
    await runtime?.stopReviewRuntime?.().catch(() => {});
    await running?.catch(() => {});
    database.close();
  }
});

for (const scenario of ["analysis_process_failed", "environment_fault", "authorization_expired"] as const) {
  test(`#439-negative production keeps ${scenario} classification after an acknowledged extension past the soft cutoff+15s window`, async () => {
    const database = new ParangDatabase(":memory:");
    const transport = new ProductionComputeTransport();
    const originalPerformanceNow = performance.now.bind(performance);
    let performanceOffset = 0;
    const performanceSpy = spyOn(performance, "now").mockImplementation(
      () => originalPerformanceNow() + performanceOffset,
    );
    const ackEvents: Readonly<Record<string, unknown>>[] = [];
    let manager: ComputeSessionManager | undefined;
    let runtime: Awaited<ReturnType<typeof createProductionReviewWorkerRuntime>> | undefined;
    let running:
      | ReturnType<Awaited<ReturnType<typeof createProductionReviewWorkerRuntime>>["executeReview"]>
      | undefined;
    try {
      const repositories = new Repositories(database);
      const remote = readyRemoteReviewEnvironment(repositories);
      const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
      const graph = { headSha, baseSha, mergeBaseSha: baseSha };
      let statusRequests = 0;
      let extensionGranted = false;
      let posts = 0;
      const directStarted = Promise.withResolvers<Extract<ReviewAgentMessage, { type: "direct_start" }>>();
      transport.onDirectStart = (message) => directStarted.resolve(message);
      transport.onMessage = (message) => {
        if (message.type === "status_request") {
          statusRequests += 1;
          transport.emit({
            version: 1,
            type: "status_response",
            attemptId: message.attemptId,
            descriptorDigest: message.descriptorDigest,
            agentIncarnation: message.agentIncarnation,
            nonce: message.nonce,
            verdict: "running",
            producerSeq: 7,
            milestoneSeq: 3,
            milestoneAgeMs: 1_000,
            reason: "qualifying_progress",
            phase: "model_wait_or_stream",
          });
        } else if (message.type === "extension_grant") {
          extensionGranted = true;
          transport.emit({
            version: 1,
            type: "extension_ack",
            attemptId: message.attemptId,
            descriptorDigest: message.descriptorDigest,
            agentIncarnation: message.agentIncarnation,
            nonce: message.nonce,
            producerSeq: message.producerSeq,
            milestoneSeq: message.milestoneSeq,
            grantId: message.grantId,
            extensionMs: message.extensionMs,
          });
        }
      };
      const gateway = nativeGateway({
        verifyUser: async () => ({ id: "101", login: "reviewer" }),
        getPullRequest: async () => pullRequest,
        getCoherentPullRequestObservation: async () => ({
          pullRequest,
          description,
          checks: ciRollupChecks(null, []),
        }),
        getPullRequestReviews: async () => [],
        run: async (args: readonly string[]) => {
          if (args.includes("POST")) posts += 1;
          return { exitCode: 0, stdout: JSON.stringify({ submitted_at: new Date().toISOString() }), stderr: "" };
        },
      } as unknown as GhGateway);
      manager = productionRemoteReviewManager(repositories, remote.id, transport, (event, fields) => {
        if (event === "compute_attempt_extension_ack") ackEvents.push(fields);
      });
      runtime = await createProductionReviewWorkerRuntime({
        config: { providers: { github: {} } },
        repositories,
        remoteReviewCompute: manager,
        runner: async (request) => {
          if (request.command === "git" && request.args.includes("ls-tree"))
            return { exitCode: 0, stdout: "", stderr: "" };
          return {
            exitCode: 0,
            stdout: "actual code",
            stdoutBytes: new TextEncoder().encode("actual code"),
            stderr: "",
          };
        },
        environment: { PARANG_GITHUB_USER_TOKEN: "publisher-secret", PARANG_WORKSPACE_ROOT: fixtureWorkspaceRoot },
        seams: {
          gateway,
          prepareRemoteEvidence: async (input) => ({
            attemptId: input.attemptId,
            generationId: "test-generation",
            gitDir: join(fixtureWorkspaceRoot, ".repository-evidence", input.attemptId),
            graph,
          }),
          createWorktree: async () => {
            throw new Error("remote assignment must not create a local checkout");
          },
          runReviewSession: async () => {
            throw new Error("remote assignment must not start local GJC");
          },
          reviewSessionTimeoutMs: 200,
          remoteObservationIntervalMs: 60_000,
        },
      });
      await manager.poll();
      await productionWaitFor(() => repositories.computeEnvironments.get(remote.id)?.status === "ready");
      admitNativeJob(repositories, repository, new Date().toISOString(), false);
      const claimed = repositories.claimNextReviewJob();
      if (!claimed?.claimToken || !claimed.environmentIncarnation)
        throw new Error("Expected a claimed remote preparation");
      const execution = runtime.executeReview(claimed);
      running = execution;
      const start = await directStarted.promise;
      expect(await softDeadlineWaitUntil(() => extensionGranted)).toBeTrue();
      expect(statusRequests).toBe(1);
      expect(transport.messages.some((message) => message.type === "extension_grant")).toBeTrue();
      expect(await softDeadlineWaitUntil(() => ackEvents.length === 1)).toBeTrue();
      expect(repositories.getReviewExtensionGrant(claimed.id, claimed.claimToken)).not.toBeNull();
      // The ACK is applied, so the manager's hard deadline is still 30 minutes
      // away while the controller crosses the original soft cutoff+15s window.
      performanceOffset = REVIEW_EXECUTION_DECISION_WINDOW_MS + 1_000;
      const negative: ReviewAgentResult =
        scenario === "authorization_expired"
          ? expiredWithoutAnalysisResult(start.descriptorDigest)
          : {
              category: scenario,
              analysis: null,
              diagnostic: scenario === "environment_fault" ? "provider broker unavailable" : "GJC exited 1",
              sourceDigest: null,
              synthesisDigest: null,
            };
      const resultDigest = reviewAgentResultDigest(negative);
      transport.emit({
        version: 1,
        type: "result",
        attemptId: start.descriptor.attemptId,
        descriptorDigest: start.descriptorDigest,
        agentIncarnation: "healthy-remote-incarnation",
        result: negative,
        resultDigest,
      });
      if (scenario === "environment_fault") {
        await expect(execution).rejects.toBeInstanceOf(RemoteReviewEnvironmentError);
      } else {
        const completed = await execution;
        expect(completed.completion).toMatchObject({
          kind: "runtime_failure",
          code: "review_analysis_failed",
          retry: "defer",
          phase: "controller",
        });
        expect(completed.detail).toMatchObject({
          phase: "controller",
          code: "review_analysis_failed",
          error:
            scenario === "authorization_expired"
              ? "Remote execution authorization expired"
              : "Remote analysis process failed",
        });
      }
      const expectedOutcome: NegativeComputeOutcome =
        scenario === "authorization_expired"
          ? { kind: "authorization_expired", reason: "Remote execution authorization expired" }
          : scenario === "environment_fault"
            ? { kind: "environment_fault", reason: "Remote executor reported an environment fault" }
            : { kind: "analysis_process_failed", reason: "Remote analysis process failed" };
      expect(repositories.readAcceptedComputeResult(claimed.claimToken)).toBeNull();
      expect(repositories.readNegativeComputeResult(claimed.claimToken)).toMatchObject({
        claimToken: claimed.claimToken,
        jobId: claimed.id,
        environmentId: remote.id,
        agentIncarnation: claimed.environmentIncarnation,
        descriptorDigest: start.descriptorDigest,
        resultDigest,
        outcome: expectedOutcome,
      });
      expect(repositories.readNegativeComputeResult(claimed.claimToken)?.outcome).toEqual(expectedOutcome);
      expect(
        await softDeadlineWaitUntil(() =>
          transport.messages.some((message) => message.type === "result_ack" && message.resultDigest === resultDigest),
        ),
      ).toBeTrue();
      expect(posts).toBe(0);
    } finally {
      performanceSpy.mockRestore();
      if (manager !== undefined) await manager.stop().catch(() => {});
      await runtime?.stopReviewRuntime?.().catch(() => {});
      await running?.catch(() => {});
      database.close();
    }
  });
}

/** #376: the display-only Overview phase of the card that belongs to this exact job. */
function observeCardPhase(repositories: Repositories, jobId: string, at: string) {
  const card = repositories.dashboardStatus().cards.find((item) => item.jobId === jobId) as
    | Readonly<Record<string, unknown>>
    | undefined;
  return { at, kind: card?.kind, phase: card?.phase, environmentLabel: card?.environmentLabel };
}

test("#376 production SSH review is Preparing until authenticated start, In progress until its result is accepted, then Finalizing", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const environment = readyRemoteReviewEnvironment(repositories);
    admitNativeJob(repositories, repository, new Date().toISOString(), false);
    const job = repositories.claimNextReviewJob();
    if (!job?.claimToken || !job.environmentIncarnation) throw new Error("Expected a claimed remote preparation");
    expect(job.environmentId).toBe(environment.id);
    const { claimToken, environmentIncarnation } = job;
    const descriptorDigest = "d".repeat(64);
    const graph = { headSha, baseSha, mergeBaseSha: baseSha };
    const stdout = analysisOutput();
    const result: ReviewAgentResult = {
      category: "analysis_completed",
      analysis: stdout,
      diagnostic: "remote execution drained",
      sourceDigest: sha256Hex(canonicalizeJson(graph)),
      synthesisDigest: nativeAnalysisDigest(parseNativeReviewAnalysis(stdout, headSha, baseSha)),
    };
    const delivery = {
      attemptId: claimToken,
      environmentId: environment.id,
      agentIncarnation: environmentIncarnation,
      descriptorDigest,
      resultDigest: reviewAgentResultDigest(result),
    };
    const observed: ReturnType<typeof observeCardPhase>[] = [];
    const observe = (at: string) => observed.push(observeCardPhase(repositories, job.id, at));
    observe("claimed");
    const compute: RemoteReviewCompute = {
      reject: async () => {
        throw new Error("an accepted remote result must not be rejected");
      },
      execute: async (input) => {
        input.onPreparationStage?.("descriptor");
        observe("source");
        expect(
          repositories.computeEnvironments.transitionReservation(claimToken, "RESERVED", "DISPATCHING", {
            agentId: "remote-agent",
            agentIncarnation: environmentIncarnation,
            descriptorDigest,
          }),
        ).toBeTrue();
        input.onPreparationDispatched?.(60_000);
        // A dispatched descriptor is not admission; the resident may still be preparing.
        observe("dispatched");
        // Authenticated start acknowledgement is the only SSH execution admission.
        expect(repositories.computeEnvironments.transitionReservation(claimToken, "DISPATCHING", "RUNNING")).toBeTrue();
        input.onExecutionAdmitted?.(5_000);
        observe("started");
        return {
          kind: "analysis_completed",
          stdout,
          result,
          delivery,
          postResultDeadlinePerfNow: performance.now() + 5_000,
        };
      },
      acknowledge: async (accepted) => {
        expect(accepted).toEqual(delivery);
        observe("accepted");
      },
    };
    const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
    const runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} } },
      repositories,
      remoteReviewCompute: compute,
      runner: async (request) => {
        if (request.command === "git" && request.args.includes("ls-tree"))
          return { exitCode: 0, stdout: "", stderr: "" };
        return { exitCode: 0, stdout: "actual code", stdoutBytes: new TextEncoder().encode("actual code"), stderr: "" };
      },
      environment: { PARANG_GITHUB_USER_TOKEN: "publisher-secret", PARANG_WORKSPACE_ROOT: fixtureWorkspaceRoot },
      seams: {
        gateway: nativeGateway({
          verifyUser: async () => ({ id: "101", login: "reviewer" }),
          getPullRequest: async () => pullRequest,
          getCoherentPullRequestObservation: async () => ({
            pullRequest,
            description,
            checks: ciRollupChecks(null, []),
          }),
          getPullRequestReviews: async () => [],
          run: async (args: readonly string[]) => {
            if (args.includes("POST")) observe("publication");
            return { exitCode: 0, stdout: JSON.stringify({ submitted_at: new Date().toISOString() }), stderr: "" };
          },
        } as unknown as GhGateway),
        prepareRemoteEvidence: async () => ({
          attemptId: claimToken,
          generationId: "test-generation",
          gitDir: join(fixtureWorkspaceRoot, ".repository-evidence", claimToken),
          graph,
        }),
        createWorktree: async () => {
          throw new Error("remote assignment must not create a local checkout");
        },
        runReviewSession: async () => {
          throw new Error("remote assignment must not start local GJC");
        },
        reviewSessionTimeoutMs: 5_000,
        remoteObservationIntervalMs: 1,
      },
    });
    const execution = await runtime.executeReview(job);
    expect(execution.completion?.kind).toBe("completed_publication");
    const label = "Healthy remote";
    const publication = observed.filter((entry) => entry.at === "publication");
    expect(publication.length).toBeGreaterThan(0);
    expect(observed.filter((entry) => entry.at !== "publication")).toEqual([
      { at: "claimed", kind: "RUNNING", phase: "Preparing", environmentLabel: label },
      { at: "source", kind: "RUNNING", phase: "Preparing", environmentLabel: label },
      { at: "dispatched", kind: "RUNNING", phase: "Preparing", environmentLabel: label },
      { at: "started", kind: "RUNNING", phase: "In progress", environmentLabel: label },
      expect.objectContaining({ at: "accepted", kind: "RUNNING", phase: "Finalizing" }),
    ]);
    for (const entry of publication) expect(entry).toMatchObject({ kind: "RUNNING", phase: "Finalizing" });
  } finally {
    database.close();
  }
});

test("#376 production Local review is Preparing through checkout, In progress at the GJC session handoff and Finalizing while publishing", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const requestedAt = new Date().toISOString();
    const job = admitNativeJob(repositories, repository, requestedAt, false);
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestedAt,
      requestEpoch: requestedAt,
    });
    expect(observeCardPhase(repositories, job.id, "queued").phase).toBeUndefined();
    const observed: ReturnType<typeof observeCardPhase>[] = [];
    const observe = (at: string) => observed.push(observeCardPhase(repositories, job.id, at));
    const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
    const gateway = nativeGateway({
      verifyUser: async () => ({ login: "reviewer" }),
      getPullRequest: async () => pullRequest,
      getCoherentPullRequestObservation: async () => ({ pullRequest, checks: ciRollupChecks(null, []), description }),
      listOpenPullRequests: async () => [{ number: 7, headSha, baseSha, requestedReviewers: ["reviewer"] }],
      getPullRequestReviewRequests: async () => [{ login: "reviewer", requestedAt }],
      getPullRequestReviews: async () => [],
      run: async (args: readonly string[]) => {
        if (args.includes("POST")) observe("publication");
        return { exitCode: 0, stdout: JSON.stringify({ submitted_at: new Date().toISOString() }), stderr: "" };
      },
    } as unknown as GhGateway);
    const runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} } },
      repositories,
      environment: {
        PARANG_GITHUB_USER_TOKEN: "github-token",
        PARANG_WORKSPACE_ROOT: fixtureWorkspaceRoot,
        PARANG_GJC_AGENT_DIR: "/gjc-agent",
      },
      seams: {
        gateway,
        // Claim, dispatch fencing and its started_at are not analysis: checkout is still setup.
        createWorktree: async () => {
          observe("checkout");
          return { path: "/reviews/pr7", mergeBaseSha: baseSha, cleanup: async () => {} };
        },
        // The session seam stands in for the sandboxed GJC runner handoff.
        runReviewSession: async () => {
          observe("analysis");
          return { stdout: analysisOutput(), stderr: "" };
        },
      },
    });
    expect(await runOneReview(repositories, runtime.executeReview)).toBeTrue();
    const publication = observed.filter((entry) => entry.at === "publication");
    expect(publication.length).toBeGreaterThan(0);
    expect(observed.filter((entry) => entry.at !== "publication")).toEqual([
      { at: "checkout", kind: "RUNNING", phase: "Preparing", environmentLabel: "Local" },
      { at: "analysis", kind: "RUNNING", phase: "In progress", environmentLabel: "Local" },
    ]);
    for (const entry of publication) expect(entry).toMatchObject({ kind: "RUNNING", phase: "Finalizing" });
    // The actual outcome leaves the lane; a terminal card never carries a live phase.
    for (const card of repositories.dashboardStatus().cards.filter((item) => item.pullRequestNumber === 7)) {
      expect(card.lane).not.toBe("In progress");
      expect(card).not.toHaveProperty("phase");
    }
  } finally {
    database.close();
  }
});

test("#057reg #376 a production Local runner handoff whose admission writes are refused by another SQLite writer still reaches In progress while the runner is held", async () => {
  const directory = await mkdtemp(join(tmpdir(), "parang-local-handoff-busy-"));
  const path = join(directory, "state.sqlite");
  const database = new ParangDatabase(path);
  // An independent connection to the same file, as the daemon and review worker share one database.
  const writer = new Database(path);
  const runner = Promise.withResolvers<void>();
  let review: ReturnType<typeof runOneReview> | undefined;
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const requestedAt = new Date().toISOString();
    const job = admitNativeJob(repositories, repository, requestedAt, false);
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestedAt,
      requestEpoch: requestedAt,
    });
    // The first admission writes meet a real external writer and are refused
    // (SQLITE_BUSY, no busy wait); later writes run against a free database.
    const refusals = 2;
    const attempts: boolean[] = [];
    const record = repositories.recordLocalExecutionAdmission.bind(repositories);
    const timestamps: (string | undefined)[] = [];
    repositories.recordLocalExecutionAdmission = (jobId, claimToken, admittedAt) => {
      timestamps.push(admittedAt);
      if (attempts.length >= refusals) {
        const recorded = record(jobId, claimToken, admittedAt);
        attempts.push(recorded);
        return recorded;
      }
      writer.exec("BEGIN IMMEDIATE");
      try {
        const recorded = record(jobId, claimToken, admittedAt);
        attempts.push(recorded);
        return recorded;
      } finally {
        writer.exec("ROLLBACK");
      }
    };
    const admitted = () =>
      database.sqlite.query("SELECT 1 FROM local_execution_admissions_v1 WHERE job_id = ?").get(job.id) !== null;
    const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
    const gateway = nativeGateway({
      verifyUser: async () => ({ login: "reviewer" }),
      getPullRequest: async () => pullRequest,
      getCoherentPullRequestObservation: async () => ({ pullRequest, checks: ciRollupChecks(null, []), description }),
      listOpenPullRequests: async () => [{ number: 7, headSha, baseSha, requestedReviewers: ["reviewer"] }],
      getPullRequestReviewRequests: async () => [{ login: "reviewer", requestedAt }],
      getPullRequestReviews: async () => [],
      run: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({ submitted_at: new Date().toISOString() }),
        stderr: "",
      }),
    } as unknown as GhGateway);
    const held = Promise.withResolvers<void>();
    const runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} } },
      repositories,
      environment: {
        PARANG_GITHUB_USER_TOKEN: "github-token",
        PARANG_WORKSPACE_ROOT: fixtureWorkspaceRoot,
        PARANG_GJC_AGENT_DIR: "/gjc-agent",
      },
      seams: {
        gateway,
        createWorktree: async () => ({ path: "/reviews/pr7", mergeBaseSha: baseSha, cleanup: async () => {} }),
        // The session seam stands in for the sandboxed GJC runner handoff; it stays
        // running until the test has observed the card.
        runReviewSession: async () => {
          held.resolve();
          await runner.promise;
          return { stdout: analysisOutput(), stderr: "" };
        },
      },
    });
    review = runOneReview(repositories, runtime.executeReview);
    await Promise.race([held.promise, review]);
    // The handoff happened and its first write was genuinely refused by the other writer.
    expect(attempts[0]).toBeFalse();

    // Without any write from the test, the held attempt converges to In progress
    // within a few 250ms retry intervals.
    const deadline = performance.now() + 3_000;
    while (observeCardPhase(repositories, job.id, "analysis").phase !== "In progress" && performance.now() < deadline)
      await Bun.sleep(25);
    expect(observeCardPhase(repositories, job.id, "analysis")).toEqual({
      at: "analysis",
      kind: "RUNNING",
      phase: "In progress",
      environmentLabel: "Local",
    });
    expect(admitted()).toBeTrue();
    expect(attempts.slice(0, refusals)).toEqual([false, false]);
    expect(attempts.at(-1)).toBeTrue();
    expect(timestamps[0]).toBeDefined();
    expect(new Set(timestamps).size).toBe(1);
    // The runner was never delayed: it is still held while the card is corrected.
    expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id = ?").get(job.id)).toEqual({
      state: "RUNNING",
    });

    runner.resolve();
    expect(await review).toBeTrue();
    for (const card of repositories.dashboardStatus().cards.filter((item) => item.pullRequestNumber === 7)) {
      expect(card.lane).not.toBe("In progress");
      expect(card).not.toHaveProperty("phase");
    }
  } finally {
    runner.resolve();
    await review;
    writer.close();
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("#057reg #376 an unrelated ci_failure action owned by the live Local job is not a publication handoff; only the exact native publication is Finalizing", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const requestedAt = new Date().toISOString();
    const job = admitNativeJob(repositories, repository, requestedAt, false);
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestedAt,
      requestEpoch: requestedAt,
    });
    const observed: ReturnType<typeof observeCardPhase>[] = [];
    const observe = (at: string) => observed.push(observeCardPhase(repositories, job.id, at));
    const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
    // A same-head CI-failure notice, not this attempt's review: only its owner columns name the job.
    const attachUnrelated = (label: string, evidenceDigit: string, ownerClaim: "none" | "exact") => {
      const live = database.sqlite
        .query<{ evidence_epoch: string; claim_token: string }, [string]>(
          "SELECT evidence_epoch, claim_token FROM review_jobs WHERE id = ? AND state = 'RUNNING'",
        )
        .get(job.id);
      if (!live) throw new Error("Expected the live Local claim");
      const identity = {
        channel: "ci_failure" as const,
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha,
        baseSha,
        verdict: "CHANGES_REQUESTED" as const,
        evidenceEpoch: evidenceDigit.repeat(64),
        reviewConfigId,
        policyDigest: gjcReviewPolicyDigest(),
        observedDescriptionDigest: description.observedDescriptionDigest,
        projectionDigest: description.projection.projectionDigest,
        descriptionSnapshotKey: `unrelated-ci-failure-${evidenceDigit}`,
      };
      const action = repositories.materializePublicationIntentV2({
        ...identity,
        body: `${label}\n${publicationMarkerV2(identity)}`,
        publisherUserId: "101",
        publisherLogin: "reviewer",
        publisherHost: "github.com",
      });
      const owner = () =>
        database.sqlite
          .query("SELECT owner_job_id, owner_job_epoch, owner_claim_token FROM action_reservations WHERE id = ?")
          .get(action.actionId);
      // `changes` also counts trigger writes, so the owner columns themselves are asserted.
      database.sqlite
        .query(
          "UPDATE action_reservations SET owner_job_id = ?, owner_job_epoch = ?, owner_claim_token = ? WHERE id = ?",
        )
        .run(job.id, live.evidence_epoch, ownerClaim === "exact" ? live.claim_token : null, action.actionId);
      expect(owner()).toEqual({
        owner_job_id: job.id,
        owner_job_epoch: live.evidence_epoch,
        owner_claim_token: ownerClaim === "exact" ? live.claim_token : null,
      });
      observe(label);
      // Detach before the attempt continues so the real native publication runs unaffected.
      database.sqlite
        .query(
          "UPDATE action_reservations SET owner_job_id = NULL, owner_job_epoch = NULL, owner_claim_token = NULL WHERE id = ?",
        )
        .run(action.actionId);
      expect(owner()).toEqual({ owner_job_id: null, owner_job_epoch: null, owner_claim_token: null });
    };
    const gateway = nativeGateway({
      verifyUser: async () => ({ login: "reviewer" }),
      getPullRequest: async () => pullRequest,
      getCoherentPullRequestObservation: async () => ({ pullRequest, checks: ciRollupChecks(null, []), description }),
      listOpenPullRequests: async () => [{ number: 7, headSha, baseSha, requestedReviewers: ["reviewer"] }],
      getPullRequestReviewRequests: async () => [{ login: "reviewer", requestedAt }],
      getPullRequestReviews: async () => [],
      run: async (args: readonly string[]) => {
        if (args.includes("POST")) observe("publication");
        return { exitCode: 0, stdout: JSON.stringify({ submitted_at: new Date().toISOString() }), stderr: "" };
      },
    } as unknown as GhGateway);
    const runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} } },
      repositories,
      environment: {
        PARANG_GITHUB_USER_TOKEN: "github-token",
        PARANG_WORKSPACE_ROOT: fixtureWorkspaceRoot,
        PARANG_GJC_AGENT_DIR: "/gjc-agent",
      },
      seams: {
        gateway,
        createWorktree: async () => {
          observe("checkout");
          attachUnrelated("preparing, ownerless ci_failure", "1", "none");
          return { path: "/reviews/pr7", mergeBaseSha: baseSha, cleanup: async () => {} };
        },
        runReviewSession: async () => {
          observe("analysis");
          attachUnrelated("analysing, ownerless ci_failure", "2", "none");
          attachUnrelated("analysing, exact-claim ci_failure", "3", "exact");
          observe("detached");
          return { stdout: analysisOutput(), stderr: "" };
        },
      },
    });
    expect(await runOneReview(repositories, runtime.executeReview)).toBeTrue();
    const publication = observed.filter((entry) => entry.at === "publication");
    expect(observed.filter((entry) => entry.at !== "publication")).toEqual([
      { at: "checkout", kind: "RUNNING", phase: "Preparing", environmentLabel: "Local" },
      { at: "preparing, ownerless ci_failure", kind: "RUNNING", phase: "Preparing", environmentLabel: "Local" },
      { at: "analysis", kind: "RUNNING", phase: "In progress", environmentLabel: "Local" },
      { at: "analysing, ownerless ci_failure", kind: "RUNNING", phase: "In progress", environmentLabel: "Local" },
      { at: "analysing, exact-claim ci_failure", kind: "RUNNING", phase: "In progress", environmentLabel: "Local" },
      { at: "detached", kind: "RUNNING", phase: "In progress", environmentLabel: "Local" },
    ]);
    // Positive control: the exact native review handoff of this attempt is Finalizing.
    expect(publication.length).toBeGreaterThan(0);
    for (const entry of publication) expect(entry).toMatchObject({ kind: "RUNNING", phase: "Finalizing" });
    expect(
      database.sqlite
        .query(
          `SELECT intents.channel, actions.state, actions.owner_job_id, actions.owner_claim_token IS NOT NULL AS owned
          FROM action_reservations AS actions JOIN review_publication_intents AS intents ON intents.id = actions.publication_intent_id
          WHERE actions.owner_job_id IS NOT NULL ORDER BY intents.channel`,
        )
        .all(),
    ).toEqual([{ channel: "review", state: "CONFIRMED", owner_job_id: job.id, owned: 1 }]);
  } finally {
    database.close();
  }
});

test.each([
  "genuine",
  "absent",
  "environmental_only",
  "missing_objects",
  "digest_mismatch",
  "path_mismatch",
  "agents_symlink",
  "legacy_system",
  "environmental_parent",
  "wrong_head",
] as const)("remote checkout policy uses retained exact-head Git evidence: %s", async (scenario) => {
  const source = join(fixtureWorkspaceRoot, "policy-source");
  const bare = join(fixtureWorkspaceRoot, "policy-evidence.git");
  await mkdir(source);
  await runGit(["init", "--quiet"], source);
  await runGit(["config", "user.email", "test@example.invalid"], source);
  await runGit(["config", "user.name", "Policy evidence test"], source);
  await writeFile(join(source, "source.ts"), "trusted retained source\n");
  await runGit(["add", "."], source);
  await runGit(["commit", "--quiet", "-m", "base"], source);
  const base = await runGit(["rev-parse", "HEAD"], source);
  if (scenario !== "absent" && scenario !== "environmental_only") {
    await mkdir(join(source, ".gjc"));
    await writeFile(join(source, ".gjc", "SYSTEM.md"), "fixture policy input\n");
    if (scenario === "agents_symlink") await symlink("../host-only", join(source, ".gjc", "agents"));
    if (scenario === "legacy_system") {
      await mkdir(join(source, ".agent"));
      await writeFile(join(source, ".agent", "SYSTEM.md"), "legacy refusal, not a checkout-policy notice\n");
    }
    if (scenario === "environmental_parent") await symlink("host-only", join(source, ".agent"));
    await runGit(["add", "."], source);
    await runGit(["commit", "--quiet", "-m", "policy input"], source);
  }
  const head = await runGit(["rev-parse", "HEAD"], source);
  await runGit(["clone", "--bare", "--quiet", source, bare], fixtureWorkspaceRoot);
  if (scenario === "environmental_only") {
    await mkdir(join(source, ".gjc"));
    await writeFile(join(source, ".gjc", "SYSTEM.md"), "untracked executor-only input\n");
  }
  const block = {
    schemaVersion: 1 as const,
    checkoutPolicyDigest: CHECKOUT_POLICY_DIGEST,
    blockedInputsDigest: scenario === "digest_mismatch" ? "f".repeat(64) : sha256Hex(canonicalizeJson(["SYSTEM.md"])),
    paths: scenario === "path_mismatch" ? [".gjc/settings.json"] : [".gjc/SYSTEM.md"],
    omittedPathCount: 0,
  };
  const verification = verifyRemoteCheckoutPolicyBlock({
    attemptId: "policy-attempt",
    headSha: head,
    baseSha: base,
    source: {
      attemptId: "policy-attempt",
      generationId: "retained-generation",
      gitDir: scenario === "missing_objects" ? join(fixtureWorkspaceRoot, "missing.git") : bare,
      graph: { headSha: scenario === "wrong_head" ? "f".repeat(40) : head, baseSha: base, mergeBaseSha: base },
    },
    block,
    runner: bunCommandRunner,
    signal: new AbortController().signal,
  });
  if (scenario === "genuine") {
    const confirmed = await verification;
    expect(confirmed).toEqual(block);
    expect(Object.isFrozen(confirmed)).toBeTrue();
    expect(Object.isFrozen(confirmed.paths)).toBeTrue();
  } else {
    await expect(verification).rejects.toBeInstanceOf(RemoteReviewEnvironmentError);
  }
  expect(fs.existsSync(join(bare, ".gjc"))).toBeFalse();
});

test("immutable citation helper reads a bare repository without a controller checkout", async () => {
  const source = join(fixtureWorkspaceRoot, "source");
  const bare = join(fixtureWorkspaceRoot, "evidence.git");
  await mkdir(source);
  await runGit(["init", "--quiet"], source);
  await runGit(["config", "user.email", "test@example.invalid"], source);
  await runGit(["config", "user.name", "Evidence test"], source);
  await writeFile(join(source, "source.ts"), "first\nsecond\nthird\n");
  await runGit(["add", "source.ts"], source);
  await runGit(["commit", "--quiet", "-m", "source"], source);
  const revision = await runGit(["rev-parse", "HEAD"], source);
  await runGit(["clone", "--bare", "--quiet", source, bare], fixtureWorkspaceRoot);
  const output = await bunCommandRunner({
    command: process.execPath,
    args: [
      ...BUN_UNTRUSTED_CWD_ARGS,
      fileURLToPath(new URL("../src/runtime/git-evidence-process.ts", import.meta.url)),
      "--git-dir",
      bare,
      revision,
      "source.ts",
      "2",
      "3",
    ],
    cwd: fixtureWorkspaceRoot,
    env: { PATH: process.env.PATH },
  });
  expect(output.exitCode).toBe(0);
  expect(output.stdout).toBe("second\nthird");
  expect(fs.existsSync(join(bare, "source.ts"))).toBeFalse();
});

type CheckoutRefusalScenario = "blocked" | "system" | "io" | "cancel" | "shutdown" | "deadline" | "closed";

async function checkoutRefusalFixture(
  scenario: CheckoutRefusalScenario,
  publisherOptions: {
    readonly host?: string;
    readonly cachedStartup?: boolean;
    readonly verifyUser?: (call: number) => Promise<{ readonly id?: string; readonly login: string }>;
    readonly onSession?: () => void;
  } = {},
) {
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  markLocalReady(repositories);
  const publisherHost = publisherOptions.host ?? "github.com";
  const job = admitNativeJob(repositories, { ...repository, githubHost: publisherHost });
  if (publisherOptions.cachedStartup) repositories.recordGitHubIdentity(publisherHost, "reviewer");
  const gate = new RateLimitGate();
  let verifyCalls = 0;
  let materializations = 0;
  let verifyCallsAtMaterialization = 0;
  const checkoutName = controllerWorktreeName({
    repository: { owner: repository.owner, name: repository.name },
    pullRequestNumber: job.pullRequestNumber,
    attemptId: job.claimToken!,
  });
  const checkout = join(fixtureWorkspaceRoot, checkoutName);
  const marker = controllerWorktreeMarker({ workspaceRoot: fixtureWorkspaceRoot, checkoutName, headSha, baseSha });
  const custody = {
    workspaceRoot: fixtureWorkspaceRoot,
    checkoutName,
    jobId: job.id,
    repositoryId: job.repositoryId,
    pullRequestNumber: job.pullRequestNumber,
    headSha,
    baseSha,
    markerDigest: marker.digest,
    claimToken: job.claimToken!,
    evidenceEpoch: job.evidenceEpoch!,
  };
  const privateContents = "private checkout evidence must not be retained in diagnostics or publication";
  const ioFailure = Object.assign(new Error("fixture filesystem operation failed"), { code: "EIO" });
  let subprocesses = 0;
  let posts = 0;
  let sessionFailure: unknown;
  let sessionDrained = false;
  let cleaned = false;
  let remoteClosed = false;
  const runtime = await createProductionReviewWorkerRuntime({
    config: { providers: { github: publisherHost === "github.com" ? {} : { apiUrl: `https://${publisherHost}` } } },
    repositories,
    environment: {
      PARANG_GITHUB_USER_TOKEN: "token",
      PARANG_WORKSPACE_ROOT: fixtureWorkspaceRoot,
      PARANG_GJC_AGENT_DIR: join(fixtureWorkspaceRoot, "provider-state"),
    },
    runner: async () => {
      subprocesses++;
      throw new Error("checkout refusal must not launch a subprocess");
    },
    seams: {
      reviewSessionTimeoutMs: scenario === "deadline" ? 500 : 10_000,
      remoteObservationIntervalMs: 1,
      gateway: {
        ...nativeGateway({
          getPullRequest: async () => ({ ...pullRequest, state: remoteClosed ? "CLOSED" : "OPEN" }),
          getPullRequestChecks: async () => ciRollupChecks(null, []),
          getPullRequestReviews: async () => [],
          getCoherentPullRequestObservation: async () => ({
            pullRequest,
            checks: ciRollupChecks(null, []),
            description: createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body }),
          }),
          run: async () => {
            posts++;
            throw new Error("checkout refusal must not publish");
          },
        } as unknown as GhGateway),
        rateLimitGate: gate,
        verifyUser: async () => {
          verifyCalls++;
          if (publisherOptions.cachedStartup && verifyCalls === 1)
            throw new GhRateLimitedError("rest_primary", Date.now() + 60_000);
          const authenticated = await (publisherOptions.verifyUser?.(verifyCalls) ?? { id: "101", login: "reviewer" });
          // This external seam deliberately supplies missing/malformed IDs to
          // exercise the host's runtime validation without weakening GhGateway.
          return authenticated as Awaited<ReturnType<GhGateway["verifyUser"]>>;
        },
      },
      createWorktree: async () => {
        materializations++;
        verifyCallsAtMaterialization = verifyCalls;
        repositories.controllerWorktrees.reserve(custody);
        expect(repositories.controllerWorktrees.beginMaterialization(custody)).toBeTrue();
        await mkdir(join(checkout, ".gjc/evidence"), { recursive: true, mode: 0o700 });
        await writeFile(join(checkout, controllerWorktreeMarkerName), marker.text, { mode: 0o600 });
        await writeFile(join(checkout, ".gjc/evidence/private.txt"), privateContents);
        if (scenario === "system") {
          await mkdir(join(checkout, ".agents"));
          await writeFile(join(checkout, ".agents/SYSTEM.md"), "private system customization");
        }
        expect(repositories.controllerWorktrees.markMaterialized(custody)).toBeTrue();
        return {
          path: checkout,
          mergeBaseSha: baseSha,
          cleanup: async () => {
            expect(sessionDrained).toBeTrue();
            expect(await Bun.file(join(checkout, ".gjc/agents/critic.md")).exists()).toBeFalse();
            expect(await Bun.file(join(checkout, ".gjc/evidence/private.txt")).text()).toBe(privateContents);
            cleaned = true;
          },
        };
      },
      runReviewSession: async (input) => {
        try {
          publisherOptions.onSession?.();
          if (scenario === "io") throw ioFailure;
          return await runGjcReviewSession(input);
        } catch (error) {
          sessionFailure = error;
          if (scenario === "cancel") runtime.abortReviewJob!(job.claimToken!, "checkout fixture cancelled");
          if (scenario === "shutdown") await runtime.stopReviewRuntime!();
          if (scenario === "closed") remoteClosed = true;
          if (scenario === "deadline" || scenario === "closed") {
            await new Promise<void>((resolve) => {
              if (input.signal?.aborted) resolve();
              else input.signal?.addEventListener("abort", () => resolve(), { once: true });
            });
          }
          throw error;
        } finally {
          sessionDrained = true;
        }
      },
    },
  });
  return {
    database,
    repositories,
    job,
    runtime,
    checkout,
    checkoutName,
    privateContents,
    ioFailure,
    gate,
    observed: () => ({
      subprocesses,
      posts,
      sessionFailure,
      sessionDrained,
      cleaned,
      verifyCalls,
      materializations,
      verifyCallsAtMaterialization,
    }),
    diagnostic: () =>
      JSON.parse(
        readFileSync(join(fixtureWorkspaceRoot, ".review-diagnostics", `${sha256Hex(checkoutName)}.json`), "utf8"),
      ),
  };
}

function assertCheckoutRefusalHadNoReview(fixture: Awaited<ReturnType<typeof checkoutRefusalFixture>>) {
  expect(fixture.observed()).toMatchObject({ subprocesses: 0, posts: 0, sessionDrained: true, cleaned: true });
  for (const table of ["review_publication_intents", "action_reservations", "review_checkout_policy_blocks_v1"]) {
    expect(fixture.database.sqlite.query(`SELECT COUNT(*) AS count FROM ${table}`).get()).toEqual({ count: 0 });
  }
  const diagnostic = fixture.diagnostic();
  expect(diagnostic.analysis).toBeUndefined();
  expect(diagnostic.execution).toBeUndefined();
  expect(diagnostic.resultRejected).toBeUndefined();
  expect(JSON.stringify(diagnostic)).not.toContain(fixture.privateContents);
  expect(JSON.stringify(diagnostic)).not.toContain(fixture.checkout);
}

test("checkout policy production returns a safe exact-attempt blocked completion from the real guard without review work", async () => {
  const fixture = await checkoutRefusalFixture("blocked");
  try {
    const execution = await fixture.runtime.executeReview(fixture.job);
    const detail = { phase: "controller", code: "checkout_policy_blocked" };
    expect(fixture.observed().sessionFailure).toMatchObject({ name: "CheckoutPolicyBlockedError" });
    expect(execution).toEqual({
      detail,
      checkoutPolicyNoticePublisher: {
        publisherUserId: "101",
        publisherHost: "github.com",
        publisherLogin: "reviewer",
      },
      completion: {
        kind: "blocked",
        code: "checkout_policy_blocked",
        retry: "none",
        phase: "controller",
        detail,
        ...(fixture.job.evidenceEpoch === undefined ? {} : { evidenceEpoch: fixture.job.evidenceEpoch }),
        ...(fixture.job.requestEpoch === undefined ? {} : { requestEpoch: fixture.job.requestEpoch }),
        ...(fixture.job.ciFingerprint === undefined ? {} : { ciFingerprint: fixture.job.ciFingerprint }),
        ...(fixture.job.policyDigest === undefined ? {} : { policyDigest: fixture.job.policyDigest }),
        checkoutPolicyBlock: {
          schemaVersion: 1,
          checkoutPolicyDigest: CHECKOUT_POLICY_DIGEST,
          blockedInputsDigest: sha256Hex(canonicalizeJson(["evidence"])),
          paths: [".gjc/evidence"],
          omittedPathCount: 0,
        },
      },
    });
    expect(() => assertReviewCompletion(execution.completion!)).not.toThrow();
    expect(fixture.diagnostic()).toMatchObject({ outcome: "blocked", stage: "session" });
    expect(fixture.diagnostic().rejection).toBeUndefined();
    assertCheckoutRefusalHadNoReview(fixture);
  } finally {
    fixture.database.close();
  }
});

test("checkout policy publisher pins use the pre-checkout verified enterprise account and same-ID renamed login", async () => {
  const fixture = await checkoutRefusalFixture("blocked", {
    host: "ghe.example",
    verifyUser: async (call) => ({ id: "101", login: call === 1 ? "reviewer" : "RenamedReviewer" }),
  });
  try {
    const execution = await fixture.runtime.executeReview(fixture.job);
    expect(execution).toMatchObject({
      checkoutPolicyNoticePublisher: {
        publisherUserId: "101",
        publisherHost: "ghe.example",
        publisherLogin: "RenamedReviewer",
      },
      completion: { kind: "blocked" },
    });
    expect(fixture.observed().verifyCallsAtMaterialization).toBeGreaterThanOrEqual(2);
    expect(execution.detail).toEqual({ phase: "controller", code: "checkout_policy_blocked" });
    expect(execution.completion?.detail).toEqual(execution.detail);
    assertCheckoutRefusalHadNoReview(fixture);
  } finally {
    fixture.database.close();
  }
});

test("checkout policy publisher pins are copied before checkout and cannot change with later mutable identity", async () => {
  const authenticated = { id: "101", login: "BeforeCheckout" };
  let callsAtSession = 0;
  const fixture = await checkoutRefusalFixture("blocked", {
    verifyUser: async (call) => {
      callsAtSession = call;
      return call === 1 ? { id: "101", login: "reviewer" } : authenticated;
    },
    onSession: () => {
      expect(callsAtSession).toBeGreaterThanOrEqual(2);
      authenticated.id = "202";
      authenticated.login = "AfterCheckout";
    },
  });
  try {
    const execution = await fixture.runtime.executeReview(fixture.job);
    expect(execution).toMatchObject({
      checkoutPolicyNoticePublisher: {
        publisherUserId: "101",
        publisherHost: "github.com",
        publisherLogin: "BeforeCheckout",
      },
      completion: { kind: "blocked" },
    });
    expect(fixture.observed().verifyCallsAtMaterialization).toBeGreaterThanOrEqual(2);
    assertCheckoutRefusalHadNoReview(fixture);
  } finally {
    fixture.database.close();
  }
});

test("checkout policy publisher pins reject a switched stable account before materialization", async () => {
  const fixture = await checkoutRefusalFixture("blocked", {
    verifyUser: async (call) => ({ id: call === 1 ? "101" : "202", login: "reviewer" }),
  });
  try {
    const execution = await fixture.runtime.executeReview(fixture.job);
    expect(execution.completion).toMatchObject({ kind: "stale_request", code: "request_not_active", retry: "none" });
    expect(execution).not.toHaveProperty("checkoutPolicyNoticePublisher");
    expect(fixture.observed()).toMatchObject({ materializations: 0, subprocesses: 0, posts: 0 });
    expect(fixture.observed().sessionFailure).toBeUndefined();
  } finally {
    fixture.database.close();
  }
});

for (const failure of [
  "missing stable ID",
  "zero stable ID",
  "invalid stable ID",
  "rate-limited verification",
] as const) {
  test(`checkout policy publisher pins defer ${failure} before checkout instead of guessing identity`, async () => {
    const fixture = await checkoutRefusalFixture("blocked", {
      verifyUser: async (call) => {
        if (call === 1) return { id: "101", login: "reviewer" };
        if (failure === "rate-limited verification") throw new GhRateLimitedError("rest_primary", Date.now() + 60_000);
        if (failure === "zero stable ID") return { id: "0", login: "reviewer" };
        if (failure === "invalid stable ID") return { id: "login-is-not-an-id", login: "reviewer" };
        return { login: "reviewer" };
      },
    });
    try {
      const execution = await fixture.runtime.executeReview(fixture.job);
      expect(execution.completion).toMatchObject({ kind: "runtime_failure", retry: "defer", phase: "controller" });
      expect(execution).not.toHaveProperty("checkoutPolicyNoticePublisher");
      expect(fixture.observed()).toMatchObject({ materializations: 0, subprocesses: 0, posts: 0 });
      expect(fixture.observed().sessionFailure).toBeUndefined();
    } finally {
      fixture.database.close();
    }
  });
}

test("checkout policy publisher pins recover cached startup through authenticated verification before real guard", async () => {
  const fixture = await checkoutRefusalFixture("blocked", { cachedStartup: true });
  try {
    expect(fixture.gate.isBlocked()).toBeTrue();
    fixture.gate.recordSuccess(fixture.gate.generation());
    const execution = await fixture.runtime.executeReview(fixture.job);
    expect(execution).toMatchObject({
      checkoutPolicyNoticePublisher: {
        publisherUserId: "101",
        publisherHost: "github.com",
        publisherLogin: "reviewer",
      },
      completion: { kind: "blocked" },
    });
    expect(fixture.observed().verifyCallsAtMaterialization).toBeGreaterThanOrEqual(2);
    assertCheckoutRefusalHadNoReview(fixture);
  } finally {
    fixture.database.close();
  }
});

test("checkout policy publisher pins keep cached identity unproven while startup rate limit is active", async () => {
  const fixture = await checkoutRefusalFixture("blocked", { cachedStartup: true });
  try {
    const execution = await fixture.runtime.executeReview(fixture.job);
    expect(execution.completion).toMatchObject({ code: "github_identity_unavailable", retry: "defer" });
    expect(execution).not.toHaveProperty("checkoutPolicyNoticePublisher");
    expect(fixture.observed()).toMatchObject({ verifyCalls: 1, materializations: 0, subprocesses: 0, posts: 0 });
  } finally {
    fixture.database.close();
  }
});

test("checkout policy publisher pins preserve shutdown during cached identity recovery before checkout", async () => {
  let cancelRecovery = () => {};
  const fixture = await checkoutRefusalFixture("blocked", {
    cachedStartup: true,
    verifyUser: async () => {
      cancelRecovery();
      return { id: "101", login: "reviewer" };
    },
  });
  try {
    cancelRecovery = () => {
      void fixture.runtime.stopReviewRuntime!();
    };
    fixture.gate.recordSuccess(fixture.gate.generation());
    await expect(fixture.runtime.executeReview(fixture.job)).rejects.toThrow("review worker shutdown");
    expect(fixture.observed()).toMatchObject({ materializations: 0, subprocesses: 0, posts: 0 });
    expect(fixture.observed().sessionFailure).toBeUndefined();
  } finally {
    fixture.database.close();
  }
});

for (const scenario of ["cancel", "shutdown", "deadline", "closed"] as const) {
  test(`checkout policy production preserves ${scenario} precedence over a late typed refusal and drains first`, async () => {
    const fixture = await checkoutRefusalFixture(scenario);
    try {
      if (scenario === "cancel" || scenario === "shutdown") {
        await expect(fixture.runtime.executeReview(fixture.job)).rejects.toThrow(
          scenario === "cancel" ? "checkout fixture cancelled" : "review worker shutdown",
        );
      } else {
        const execution = await fixture.runtime.executeReview(fixture.job);
        expect(execution.completion).toMatchObject({
          kind: scenario === "closed" ? "stale_request" : "runtime_failure",
          code: scenario === "closed" ? "pull_request_closed" : "review_session_stale",
          retry: scenario === "closed" ? "none" : "defer",
        });
        expect(execution.completion?.checkoutPolicyBlock).toBeUndefined();
      }
      expect(fixture.observed().sessionFailure).toMatchObject({ name: "CheckoutPolicyBlockedError" });
      expect(fixture.diagnostic().outcome).toBe(
        scenario === "cancel" || scenario === "shutdown" ? "cancelled" : scenario === "deadline" ? "timeout" : "closed",
      );
      assertCheckoutRefusalHadNoReview(fixture);
    } finally {
      fixture.database.close();
    }
  });
}

for (const scenario of ["system", "io"] as const) {
  test(`checkout policy production leaves ${scenario} errors untyped instead of returning blocked`, async () => {
    const fixture = await checkoutRefusalFixture(scenario);
    try {
      const error: unknown = await fixture.runtime.executeReview(fixture.job).catch((cause: unknown) => cause);
      expect(error).toBe(fixture.observed().sessionFailure);
      expect(error).toMatchObject({ name: "Error" });
      if (scenario === "io") expect(error).toBe(fixture.ioFailure);
      else expect(error).toMatchObject({ message: "Review checkout contains untrusted GJC runtime customization" });
      expect((error as { checkoutPolicyBlock?: unknown }).checkoutPolicyBlock).toBeUndefined();
      expect(fixture.diagnostic()).toMatchObject({ outcome: "failed", stage: "session" });
      assertCheckoutRefusalHadNoReview(fixture);
    } finally {
      fixture.database.close();
    }
  });
}

test.each([
  "enabled_off",
  "unlisted",
  "auto_off",
  "wrong_host",
  "unverified",
  "foreign",
  "draft",
  "closed",
  "head_changed",
  "base_changed",
] as const)("new auto-self admission fails closed for %s", async (scenario) => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const configured = {
      ...repository,
      githubHost: scenario === "wrong_host" ? "enterprise.example" : "github.com",
      enabled: scenario !== "enabled_off",
      listed: scenario !== "unlisted",
      autoSelfReview: scenario !== "auto_off",
    };
    expect(repositories.createRepository(configured)).toBeTrue();
    const pr = {
      ...pullRequest,
      requestedReviewers: [],
      authorLogin: scenario === "foreign" ? "other" : "reviewer",
      state: scenario === "closed" ? "CLOSED" : "OPEN",
      isDraft: scenario === "draft",
      headRefOid: scenario === "head_changed" ? "d".repeat(40) : headSha,
      baseRefOid: scenario === "base_changed" ? "e".repeat(40) : baseSha,
    };
    const metrics = new PrometheusMetrics();
    const gateway = {
      verifyUser: async () => (scenario === "unverified" ? { login: "reviewer" } : { id: "101", login: "reviewer" }),
      listOpenPullRequests: async () => [
        { number: 7, headSha, baseSha, authorLogin: pr.authorLogin, draft: pr.isDraft, requestedReviewers: [] },
      ],
      getPullRequest: async () => pr,
      getPullRequestChecks: async () => ciRollupChecks(null, []),
      getCoherentPullRequestObservation: async () => ({
        pullRequest: pr,
        checks: ciRollupChecks(null, []),
        description: createDescriptionObservationV1(pr),
      }),
      run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    } as unknown as GhGateway;
    const runtime = await createProductionControlRuntime({
      config: { providers: { github: {} } },
      repositories,
      metrics: new ControlPlaneMetrics(metrics),
      environment: { PARANG_GITHUB_USER_TOKEN: "token" },
      seams: { gateway },
    });
    expect(await runtime.discoverOpenPullRequests!(configured)).toEqual([]);
    if (scenario === "unverified") {
      expect(metrics.render()).toContain('outcome="auto_self_identity_unverified"');
      expect(metrics.render()).not.toContain(repository.id);
      expect(metrics.render()).not.toContain(headSha);
    }
  } finally {
    database.close();
  }
});

test("auto-self light discovery invalidates flags and author without reading unrelated PRs", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const configured = { ...repository, githubHost: "github.com" };
    repositories.upsertRepository(configured);
    let author = "reviewer";
    let assigned = false;
    let reads = 0;
    const current = () => ({ ...pullRequest, requestedReviewers: assigned ? ["reviewer"] : [], authorLogin: author });
    const gateway = nativeGateway({
      verifyUser: async () => ({ id: "101", login: "reviewer" }),
      listOpenPullRequests: async () => [
        ...Array.from({ length: 150 }, (_, index) => ({
          number: index + 100,
          headSha,
          baseSha,
          authorLogin: "foreign",
          requestedReviewers: [],
        })),
        { number: 7, headSha, baseSha, authorLogin: author, requestedReviewers: assigned ? ["reviewer"] : [] },
      ],
      getPullRequest: async () => current(),
      getPullRequestReviews: async () => [],
      getPullRequestReviewRequests: async () => [{ login: "reviewer", requestedAt: "2026-11-01T00:00:00Z" }],
      getPullRequestChecks: async () => ciRollupChecks(null, []),
      getCoherentPullRequestObservation: async () => {
        reads += 1;
        return {
          pullRequest: current(),
          checks: ciRollupChecks(null, []),
          description: createDescriptionObservationV1(current()),
        };
      },
      run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
    });
    const runtime = await createProductionControlRuntime({
      config: { providers: { github: {} } },
      repositories,
      environment: { PARANG_GITHUB_USER_TOKEN: "token" },
      seams: { gateway },
    });
    let previous: ReadonlyMap<number, string> | undefined;
    const pass = async () => {
      const listing = new Map<number, string>();
      const unchanged = new Set<string>();
      const result = await runtime.discoverOpenPullRequests!(configured, {
        full: false,
        ...(previous === undefined ? {} : { previous }),
        listing,
        unchanged,
        moved: new Set(),
      });
      previous = listing;
      return { result, unchanged };
    };
    const first = await pass();
    expect(first.result).toHaveLength(1);
    const epoch = first.result[0]!.requestEpoch;
    expect((await pass()).unchanged).toEqual(new Set([`7:${headSha}`]));
    expect(reads).toBe(1);
    repositories.upsertRepository({ ...configured, autoSelfReview: false });
    expect((await pass()).result).toEqual([]);
    repositories.upsertRepository({ ...configured, autoSelfReview: true });
    expect((await pass()).result).toMatchObject([{ requestEpoch: epoch, requestAuthority: "auto_self" }]);
    expect(reads).toBe(2);
    author = "foreign";
    expect((await pass()).result).toEqual([]);
    expect(reads).toBe(2);
    author = "reviewer";
    assigned = true;
    expect((await pass()).result).toMatchObject([
      { requestAuthority: "assignment", requestEpoch: "2026-11-01T00:00:00Z", reviewRequestAt: "2026-11-01T00:00:00Z" },
    ]);
  } finally {
    database.close();
  }
});

test.each([
  "drain",
  "startup_disabled",
  "startup_removed",
  "author_changed",
  "account_changed",
  "preflight_author_changed",
  "preflight_remote_completed",
  "preflight_remote_error",
] as const)("auto-self exact-head native COMMENT authority: %s", async (scenario) => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const startupRebind = scenario === "startup_disabled" || scenario === "startup_removed";
    const configured = {
      ...repository,
      githubHost: "github.com",
      autoSelfReview: true,
      requirePassedCi: true,
      requiredCiChecks: ["CI"],
    };
    repositories.upsertRepository(configured);
    let author = "reviewer";
    let userId = "101";
    let currentHead = headSha;
    let checks = ciRollupChecks("PENDING", [
      { name: "CI", state: "in_progress", bucket: "pending", running: true as boolean, link: null, workflow: null },
    ]);
    let posts = 0;
    let launches = 0;
    let remoteCompletionArrived = false;
    const completedReview: PullRequestReview = {
      id: 999,
      login: "reviewer",
      state: "COMMENTED",
      commitId: headSha,
      submittedAt: "2026-11-01T00:00:00.000Z",
      body: renderFormalReview({
        verdict: "APPROVED",
        summary: "Read-only analysis completed elsewhere.",
        findings: [],
        verification: ["Inspected admitted revisions."],
        limitations: [],
        axisCoverage: {
          A1: "Inspected",
          A2: "Inspected",
          A3: "Inspected",
          A4: "Inspected",
          A5: "Inspected",
          A6: "Inspected",
        },
        axisVerdicts: {
          A1: "APPROVED",
          A2: "APPROVED",
          A3: "APPROVED",
          A4: "APPROVED",
          A5: "APPROVED",
          A6: "APPROVED",
        },
        reviewedHeadSha: headSha,
        baseSha,
        evidenceDigest: "e".repeat(64),
        marker: `<!-- parang:pub.v2:${"d".repeat(64)} -->`,
      }),
    };
    const description = createDescriptionObservationV1(pullRequest);
    const current = () => ({ ...pullRequest, headRefOid: currentHead, authorLogin: author, requestedReviewers: [] });
    const gateway = nativeGateway({
      verifyUser: async () => ({ id: userId, login: "reviewer" }),
      listOpenPullRequests: async () => [
        { number: 7, headSha: currentHead, baseSha, authorLogin: author, requestedReviewers: [] },
      ],
      getPullRequest: async () => current(),
      getPullRequestChecks: async () => checks,
      getCoherentPullRequestObservation: async () => ({ pullRequest: current(), checks, description }),
      getPullRequestReviews: async () => {
        if (!remoteCompletionArrived) return [];
        if (scenario === "preflight_remote_error") throw new Error("remote review history unavailable");
        return scenario === "preflight_remote_completed" ? [completedReview] : [];
      },
      getPullRequestReviewRequests: async () => [],
      run: async (args, stdin) => {
        if (args.includes("POST")) {
          posts += 1;
          expect(args).toContain("repos/acme/widget/pulls/7/reviews");
          expect(JSON.parse(String(stdin))).toMatchObject({ event: "COMMENT", commit_id: headSha });
        }
        return { exitCode: 0, stdout: JSON.stringify({ submitted_at: new Date().toISOString() }), stderr: "" };
      },
    });
    const common = {
      config: { providers: { github: {} } },
      repositories,
      environment: {
        PARANG_GITHUB_USER_TOKEN: "token",
        PARANG_WORKSPACE_ROOT: fixtureWorkspaceRoot,
        PARANG_GJC_AGENT_DIR: "/gjc-agent",
      },
    };
    const control = await createProductionControlRuntime({ ...common, seams: { gateway } });
    const worker = await createProductionReviewWorkerRuntime({
      ...common,
      seams: {
        gateway,
        createWorktree: async () => ({ path: "/reviews/self", mergeBaseSha: baseSha, cleanup: async () => {} }),
        runReviewSession: async () => {
          launches += 1;
          if (scenario === "preflight_author_changed") author = "foreign";
          remoteCompletionArrived = true;
          return { stdout: analysisOutput(), stderr: "" };
        },
      },
    });
    const discovered = await control.discoverOpenPullRequests!(configured);
    expect(discovered).toMatchObject([
      { requestAuthority: "auto_self", autoSelfReviewUserId: "101", autoSelfReviewHost: "github.com" },
    ]);
    expect(discovered[0]!.reviewRequestAt).toBeUndefined();
    const epoch = discovered[0]!.requestEpoch!;
    expect(Number.isFinite(Date.parse(epoch))).toBeTrue();
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestAuthority: "auto_self",
      requestEpoch: epoch,
      autoSelfReviewUserId: "101",
      autoSelfReviewHost: "github.com",
    });
    const waiting = await control.refreshCi(configured, 7, headSha);
    expect(waiting).toMatchObject({ requestAuthority: "auto_self", status: "PENDING", running: true });
    expect(processCiObservation(repositories, waiting!).job).toBeNull();
    checks = ciRollupChecks("SUCCESS", [
      { name: "CI", state: "success", bucket: "pass", running: false, link: null, workflow: null },
    ]);
    const ready = await control.refreshCiBatch!(configured, [{ pullRequestNumber: 7, headSha }]);
    const readyObservation = ready.get(`7:${headSha}`)!;
    const readyFingerprint = readyObservation.ciFingerprint;
    if (readyFingerprint === undefined) throw new Error("expected exact-head CI authorization fingerprint");
    const admitted = processCiObservation(repositories, readyObservation).job;
    if (!admitted) throw new Error("expected exact-head auto-self admission before disabling scheduling");
    expect(admitted).toMatchObject({
      requestAuthority: "auto_self",
      requestEpoch: epoch,
      state: "QUEUED",
    });
    let drainingRepository = policyRepository(configured);
    let drainingJob = admitted;
    if (startupRebind) {
      // The source seal includes its old policy's pending-CI revocation.
      // Canonical requeue reseals the same raw CI observation under the new
      // policy; old policy-bound snapshots and the source seal stay historical.
      const source = repositories.getActiveReviewJobForHead(configured.id, 7, headSha)!;
      expect(source.id).toBe(admitted.id);
      expect(source.ciFingerprint).not.toBe(readyFingerprint);
      expect(source.evidenceEpoch).toBe(
        repositories.getReviewEvidenceEpoch(configured.id, 7, headSha, {
          ...source,
          baseSha,
          reviewConfigId: configured.reviewConfigId,
        }).digest,
      );
      if (scenario === "startup_disabled") {
        expect(
          repositories.applyRepositoryPolicy(configured.id, (current) => ({
            input: { ...current, enabled: false },
            nextReviewConfigId: configured.reviewConfigId,
            webhookIntent: false,
          })),
        ).toEqual({ reviewsRequeued: false });
      } else {
        expect(repositories.removeRepository(configured.id)).toBeTrue();
      }
      expect(repositories.getActiveReviewJobForHead(configured.id, 7, headSha)).toEqual(source);
      // The admitted fixture hash predates canonical startup reconciliation;
      // its GJC policy, principal, exact revisions and required CI are unchanged.
      const canonicalReviewConfigId = policyReviewConfigId(configured, configured.githubHost);
      expect(canonicalReviewConfigId).not.toBe(configured.reviewConfigId);
      reconcileRepositoryPolicies(common.config, repositories);
      const current = repositories.getRepository(configured.id)!;
      expect(current).toMatchObject({
        enabled: false,
        listed: scenario !== "startup_removed",
        githubHost: "github.com",
        reviewConfigId: canonicalReviewConfigId,
        policyDigest: gjcReviewPolicyDigest(),
        requirePassedCi: true,
        requiredCiChecks: ["CI"],
      });
      const replacements = activeReviewJobs(database, repositories, configured.id);
      expect(replacements).toHaveLength(1);
      expect(replacements[0]).toMatchObject({
        repositoryId: configured.id,
        pullRequestNumber: 7,
        headSha,
        baseSha,
        state: "QUEUED",
        reviewConfigId: canonicalReviewConfigId,
        policyDigest: configured.policyDigest,
        requestAuthority: "auto_self",
        requestEpoch: epoch,
        ciFingerprint: readyFingerprint,
        observedDescriptionDigest: source.observedDescriptionDigest,
        projectionDigest: source.projectionDigest,
        evidenceEpoch: repositories.getReviewEvidenceEpoch(configured.id, 7, headSha, {
          ...source,
          baseSha,
          reviewConfigId: canonicalReviewConfigId,
          ciFingerprint: readyFingerprint,
        }).digest,
      });
      expect(replacements[0]!.id).not.toBe(admitted.id);
      expect(
        database.sqlite.query("SELECT evidence_epoch, ci_fingerprint FROM review_jobs WHERE id = ?").get(source.id),
      ).toEqual({ evidence_epoch: source.evidenceEpoch, ci_fingerprint: source.ciFingerprint });
      drainingJob = replacements[0]!;
      expect(repositories.listOpenReviewRequests(configured.id)).toMatchObject([
        {
          pullRequestNumber: 7,
          headSha,
          requestAuthority: "auto_self",
          requestEpoch: epoch,
          autoSelfReviewUserId: "101",
          autoSelfReviewHost: "github.com",
        },
      ]);
      drainingRepository = policyRepository(current);
      expect(await control.discoverOpenPullRequests!(drainingRepository)).toEqual([]);
    } else {
      repositories.upsertRepository({ ...configured, autoSelfReview: false, enabled: false, listed: false });
    }
    expect(await control.automaticReviewEligibility!(drainingRepository, 7, headSha)).toMatchObject({
      requested: true,
      requestAuthority: "auto_self",
      requestEpoch: epoch,
      autoSelfReviewUserId: "101",
      autoSelfReviewHost: "github.com",
    });
    const draining = await control.refreshCi(drainingRepository, 7, headSha);
    expect(draining).toMatchObject({ requestAuthority: "auto_self", requestEpoch: epoch, autoSelfReviewUserId: "101" });
    if (startupRebind) {
      expect(draining).toMatchObject({
        status: "PASSED",
        running: false,
        reviewConfigId: drainingRepository.reviewConfigId,
        policyDigest: gjcReviewPolicyDigest(),
        autoSelfReviewHost: "github.com",
        ciFingerprint: readyFingerprint,
      });
      expect(processCiObservation(repositories, draining!).job).toMatchObject({
        id: drainingJob.id,
        state: "QUEUED",
        ciFingerprint: drainingJob.ciFingerprint,
        evidenceEpoch: drainingJob.evidenceEpoch,
        reviewConfigId: drainingRepository.reviewConfigId,
        requestAuthority: "auto_self",
        requestEpoch: epoch,
      });
      expect(
        database.sqlite
          .query(
            "SELECT head_sha, status, running, review_config_id, policy_digest FROM ci_snapshots ORDER BY rowid DESC LIMIT 1",
          )
          .get(),
      ).toEqual({
        head_sha: headSha,
        status: "PASSED",
        running: 0,
        review_config_id: drainingRepository.reviewConfigId,
        policy_digest: gjcReviewPolicyDigest(),
      });
    }
    if (scenario === "author_changed") author = "foreign";
    if (scenario === "account_changed") userId = "202";
    expect(await runOneReview(repositories, worker.executeReview)).toBeTrue();
    expect(posts).toBe(scenario === "drain" || startupRebind ? 1 : 0);
    expect(launches).toBe(scenario === "author_changed" || scenario === "account_changed" ? 0 : 1);
    if (startupRebind) {
      expect(database.sqlite.query("SELECT state, publication_target FROM action_reservations").all()).toEqual([
        { state: "CONFIRMED", publication_target: "pr_comment" },
      ]);
      expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id = ?").get(drainingJob.id)).toEqual({
        state: "COMPLETED",
      });
      expect(
        database.sqlite
          .query(
            "SELECT review_state FROM completed_review_snapshots WHERE review_state IN ('APPROVED', 'CHANGES_REQUESTED')",
          )
          .all(),
      ).toEqual([]);
      expect(repositories.getRepository(configured.id)).toMatchObject({
        enabled: false,
        listed: scenario !== "startup_removed",
        reviewConfigId: drainingRepository.reviewConfigId,
      });
      expect(await runOneReview(repositories, worker.executeReview)).toBeFalse();
      expect(posts).toBe(1);
      currentHead = "d".repeat(40);
      expect(await control.discoverOpenPullRequests!(drainingRepository)).toEqual([]);
      expect(await control.automaticReviewEligibility!(drainingRepository, 7, currentHead)).toMatchObject({
        requested: false,
      });
      const fresh = await control.refreshCi(drainingRepository, 7, currentHead);
      expect(fresh).toMatchObject({ headSha: currentHead, status: "PASSED" });
      expect(fresh!.requestAuthority).toBeUndefined();
      expect(fresh!.requestEpoch).toBeUndefined();
      expect(() => processCiObservation(repositories, fresh!)).toThrow(
        "CI admission requires complete sealed identity and request/CI epochs",
      );
      expect(activeReviewJobs(database, repositories, configured.id)).toEqual([]);
    }
    if (scenario === "preflight_remote_completed") {
      expect(
        repositories.hasAutoSelfReviewCoverage(repository.id, 7, headSha, { userId: "101", host: "github.com" }),
      ).toBeTrue();
      expect(database.sqlite.query("SELECT state, completion_code FROM review_jobs").all()).toEqual([
        { state: "CANCELLED", completion_code: "request_not_active" },
      ]);
      expect(database.sqlite.query("SELECT state FROM action_reservations").all()).toEqual([]);
    }
    if (scenario === "preflight_remote_error") {
      expect(
        repositories.hasAutoSelfReviewCoverage(repository.id, 7, headSha, { userId: "101", host: "github.com" }),
      ).toBeFalse();
      expect(database.sqlite.query("SELECT state, completion_code FROM review_jobs").all()).toEqual([
        { state: "QUEUED", completion_code: "publication_prepost_transient" },
      ]);
      expect(database.sqlite.query("SELECT state FROM action_reservations").all()).toEqual([]);
    }
    if (scenario === "drain") {
      repositories.upsertRepository(configured);
      expect(await control.discoverOpenPullRequests!(configured)).toEqual([]);
      currentHead = "d".repeat(40);
      expect(await control.discoverOpenPullRequests!(configured)).toMatchObject([
        { requestAuthority: "auto_self", headSha: currentHead },
      ]);
    }
  } finally {
    database.close();
  }
});

/**
 * #160: real control/worker runtimes and real edited-webhook dispatch for one
 * auto-self PR whose description can be edited between authenticated reads.
 * External writes are mocked; a reserved payload's preflight can be failed to
 * defer publication strictly before POST.
 */
async function autoSelfDescriptionEditHarness(database: ParangDatabase, repositories: Repositories) {
  const configured = { ...repository, githubHost: "github.com", useWebhook: true, autoSelfReview: true };
  repositories.upsertRepository(configured);
  const live = { body: "D0 description", blockPublication: false };
  const posts: { event: string; body: string }[] = [];
  let launches = 0;
  let pauseNextListing: { paused: () => void; release: Promise<void> } | undefined;
  const current = () => ({ ...pullRequest, body: live.body, authorLogin: "reviewer", requestedReviewers: [] });
  const checks = ciRollupChecks("SUCCESS", [
    { name: "CI", state: "success", bucket: "pass", running: false, link: null, workflow: null },
  ]);
  const reserved = () =>
    database.sqlite
      .query<{ count: number }, []>("SELECT COUNT(*) AS count FROM action_reservations WHERE state = 'RESERVED'")
      .get()!.count > 0;
  const gateway = nativeGateway({
    verifyUser: async () => {
      if (live.blockPublication && reserved()) throw new Error("temporary reviewer observation failure");
      return { id: "101", login: "reviewer" };
    },
    listOpenPullRequests: async () => {
      // The first authenticated read of an armed handler's revalidation waits here.
      const pause = pauseNextListing;
      pauseNextListing = undefined;
      if (pause) {
        pause.paused();
        await pause.release;
      }
      return [{ number: 7, headSha, baseSha, authorLogin: "reviewer", requestedReviewers: [] }];
    },
    getPullRequest: async () => current(),
    getPullRequestChecks: async () => checks,
    getCoherentPullRequestObservation: async () => ({
      pullRequest: current(),
      checks,
      description: createDescriptionObservationV1(current()),
    }),
    getPullRequestReviews: async () => [],
    getPullRequestReviewRequests: async () => [],
    run: async (args: readonly string[], stdin?: string | Uint8Array) => {
      if (args.includes("POST")) {
        const payload = JSON.parse(String(stdin));
        posts.push({ event: payload.event, body: payload.body });
      }
      return { exitCode: 0, stdout: JSON.stringify({ submitted_at: new Date().toISOString() }), stderr: "" };
    },
  } as unknown as GhGateway);
  const common = {
    config: { providers: { github: {} } },
    repositories,
    environment: {
      PARANG_GITHUB_USER_TOKEN: "token",
      PARANG_WORKSPACE_ROOT: fixtureWorkspaceRoot,
      PARANG_GJC_AGENT_DIR: "/gjc-agent",
    },
  };
  const control = await createProductionControlRuntime({ ...common, seams: { gateway } });
  const worker = await createProductionReviewWorkerRuntime({
    ...common,
    seams: {
      gateway,
      createWorktree: async () => ({ path: "/reviews/self-edit", mergeBaseSha: baseSha, cleanup: async () => {} }),
      runReviewSession: async () => {
        launches += 1;
        return { stdout: analysisOutput({ summary: `Analysis of ${live.body}.` }), stderr: "" };
      },
    },
  });
  let deliveries = 0;
  const edited = () => ({
    deliveryId: `edited-${++deliveries}`,
    event: "pull_request" as const,
    payload: {
      action: "edited",
      number: 7,
      repository: { full_name: configured.externalId, html_url: "https://github.com/acme/widget" },
      pull_request: { number: 7, head: { sha: headSha }, base: { sha: baseSha }, title: "ignored", body: "ignored" },
      sender: { login: "reviewer" },
    },
  });
  return {
    configured,
    live,
    posts,
    launches: () => launches,
    control,
    /** One complete authenticated edited-event handler. */
    dispatchEdited: () => dispatchDaemonWebhook(repositories, control, edited()),
    /**
     * Starts an edited-event handler and pauses it in the eligibility
     * revalidation that follows its completed coherent PR/CI refresh.
     */
    startPausedEdited: async () => {
      let paused!: () => void;
      const reachedPause = new Promise<void>((resolve) => {
        paused = resolve;
      });
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      const runtime = {
        ...control,
        refreshCi: async (...args: Parameters<typeof control.refreshCi>) => {
          const refreshed = await control.refreshCi(...args);
          pauseNextListing = { paused, release: released };
          return refreshed;
        },
      };
      const handler = dispatchDaemonWebhook(repositories, runtime, edited());
      await reachedPause;
      return { release, handler };
    },
    workerPass: () => runOneReview(repositories, worker.executeReview),
  };
}

type AutoSelfDescriptionEditHarness = Awaited<ReturnType<typeof autoSelfDescriptionEditHarness>>;

/** Admits D0 through real discovery and CI admission. */
async function admitAutoSelfD0(repositories: Repositories, harness: AutoSelfDescriptionEditHarness) {
  const discovered = await harness.control.discoverOpenPullRequests!(harness.configured);
  expect(discovered).toMatchObject([{ requestAuthority: "auto_self", autoSelfReviewUserId: "101" }]);
  repositories.upsertReviewRequest({
    repositoryId: repository.id,
    pullRequestNumber: 7,
    headSha,
    source: "poll",
    requestAuthority: "auto_self",
    requestEpoch: discovered[0]!.requestEpoch!,
    autoSelfReviewUserId: "101",
    autoSelfReviewHost: "github.com",
  });
  const observation = await harness.control.refreshCi(harness.configured, 7, headSha);
  const job = processCiObservation(repositories, observation!).job;
  if (!job) throw new Error("expected D0 auto-self admission");
  return job;
}

/** D1 is analysed and its sealed payload deferred strictly before POST; then scheduling turns OFF. */
async function deferD1AndSwitchOff(
  repositories: Repositories,
  harness: AutoSelfDescriptionEditHarness,
  visibility: "visible" | "hidden",
) {
  harness.live.blockPublication = true;
  expect(await harness.workerPass()).toBeTrue();
  harness.live.blockPublication = false;
  expect(harness.posts).toEqual([]);
  repositories.upsertRepository({ ...harness.configured, autoSelfReview: false });
  if (visibility === "hidden") {
    repositories.clearReviewRequest(repository.id, 7, "projection_hidden", headSha, "auto_self");
    expect(repositories.listOpenReviewRequests(repository.id)).toEqual([]);
  } else expect(repositories.listOpenReviewRequests(repository.id)).toHaveLength(1);
}

const autoSelfEditState = (database: ParangDatabase) => ({
  jobs: database.sqlite
    .query("SELECT state, completion_code, observed_description_digest FROM review_jobs ORDER BY rowid")
    .all(),
  actions: database.sqlite.query("SELECT state FROM action_reservations ORDER BY rowid").all(),
  intents: database.sqlite
    .query("SELECT state, observed_description_digest FROM review_publication_intents ORDER BY rowid")
    .all(),
});

const descriptionEditOutcomes = (database: ParangDatabase) =>
  database.sqlite
    .query<{ outcome: string }, []>(
      "SELECT json_extract(detail_json, '$.outcome') AS outcome FROM audit_log WHERE event_type = 'review.description_edit_admission' ORDER BY rowid",
    )
    .all()
    .map((row) => row.outcome);

/** Makes the deferred pre-POST retry due now. */
const elapseAutoSelfRetry = (database: ParangDatabase) =>
  database.sqlite.exec("UPDATE review_jobs SET retry_not_before = '2000-01-01T00:00:00.000Z' WHERE state = 'QUEUED'");

test.each(["replaced", "expired"] as const)("#160 stale edit writes no audit after its claim is %s", async (mode) => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const harness = await autoSelfDescriptionEditHarness(database, repositories);
    await admitAutoSelfD0(repositories, harness);
    const older = await harness.startPausedEdited();
    harness.live.body = "D1 description";
    await harness.dispatchEdited();
    await deferD1AndSwitchOff(repositories, harness, "hidden");
    const before = autoSelfEditState(database);
    const audit = descriptionEditOutcomes(database);
    if (mode === "replaced")
      database.sqlite
        .query("UPDATE webhook_deliveries SET claim_token = ? WHERE delivery_id = ?")
        .run("successor", "edited-1");
    else
      database.sqlite
        .query("UPDATE webhook_deliveries SET claim_expires_at = ? WHERE delivery_id = ?")
        .run("2000-01-01T00:00:00.000Z", "edited-1");
    older.release();
    await expect(older.handler).rejects.toThrow();
    expect(autoSelfEditState(database)).toEqual(before);
    expect(descriptionEditOutcomes(database)).toEqual(audit);
    expect(
      database.sqlite
        .query<{ state: string }, [string]>("SELECT state FROM webhook_deliveries WHERE delivery_id = ?")
        .get("edited-1")?.state,
    ).toBe("CLAIMED");
  } finally {
    database.close();
  }
});

for (const visibility of ["visible", "hidden"] as const) {
  test(`#160: an in-flight older description observation cannot cancel a newer deferred auto-self job after OFF (${visibility} request)`, async () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      markLocalReady(repositories);
      const harness = await autoSelfDescriptionEditHarness(database, repositories);
      const d0 = createDescriptionObservationV1({ ...pullRequest, body: "D0 description" });
      const d1 = createDescriptionObservationV1({ ...pullRequest, body: "D1 description" });
      const admitted = await admitAutoSelfD0(repositories, harness);
      expect(admitted.observedDescriptionDigest).toBe(d0.observedDescriptionDigest);

      // 1-2. Handler A captures coherent D0, then waits in eligibility revalidation.
      const older = await harness.startPausedEdited();

      // 3. The description becomes D1 and handler B admits it.
      harness.live.body = "D1 description";
      await harness.dispatchEdited();
      expect(descriptionEditOutcomes(database)).toEqual(["requeued"]);
      // 4-5. D1 is analysed, deferred before POST, and Auto self-review is switched OFF.
      await deferD1AndSwitchOff(repositories, harness, visibility);
      const newer = autoSelfEditState(database);
      expect(newer).toEqual({
        jobs: [
          {
            state: "QUEUED",
            completion_code: "publication_prepost_transient",
            observed_description_digest: d1.observedDescriptionDigest,
          },
        ],
        actions: [{ state: "DEFERRED" }],
        intents: [{ state: "DEFERRED", observed_description_digest: d1.observedDescriptionDigest }],
      });

      // 6. The older D0 handler resumes. Its observation predates D1's admission.
      older.release();
      await older.handler;
      expect(autoSelfEditState(database)).toEqual(newer);
      expect(descriptionEditOutcomes(database)).toEqual(["requeued", "stale"]);

      // The admitted D1 continuation still publishes its sealed payload once, as COMMENT.
      elapseAutoSelfRetry(database);
      expect(await harness.workerPass()).toBeTrue();
      expect(harness.posts.map((post) => post.event)).toEqual(["COMMENT"]);
      expect(harness.posts[0]!.body).toContain("Analysis of D1 description.");
      expect(harness.launches()).toBe(1);
      expect(database.sqlite.query("SELECT state FROM review_jobs").all()).toEqual([{ state: "COMPLETED" }]);
    } finally {
      database.close();
    }
  });

  test(`#160 control: a description observed after D1 admission still retires it with OFF and no successor (${visibility} request)`, async () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      markLocalReady(repositories);
      const harness = await autoSelfDescriptionEditHarness(database, repositories);
      const d1 = createDescriptionObservationV1({ ...pullRequest, body: "D1 description" });
      await admitAutoSelfD0(repositories, harness);
      harness.live.body = "D1 description";
      await harness.dispatchEdited();
      await deferD1AndSwitchOff(repositories, harness, visibility);

      // A genuinely newer D2 observation, captured after D1 was admitted.
      harness.live.body = "D2 description";
      await harness.dispatchEdited();
      expect(descriptionEditOutcomes(database)).toEqual(["requeued", "not_admitted"]);
      expect(autoSelfEditState(database)).toEqual({
        jobs: [
          {
            state: "CANCELLED",
            completion_code: "description_changed",
            observed_description_digest: d1.observedDescriptionDigest,
          },
        ],
        actions: [{ state: "RELEASED" }],
        intents: [{ state: "RELEASED", observed_description_digest: d1.observedDescriptionDigest }],
      });
      elapseAutoSelfRetry(database);
      expect(await harness.workerPass()).toBeFalse();
      expect(harness.posts).toEqual([]);
    } finally {
      database.close();
    }
  });

  test(`#160 control: an unchanged-description edit keeps the deferred auto-self job after OFF (${visibility} request)`, async () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      markLocalReady(repositories);
      const harness = await autoSelfDescriptionEditHarness(database, repositories);
      await admitAutoSelfD0(repositories, harness);
      harness.live.body = "D1 description";
      await harness.dispatchEdited();
      await deferD1AndSwitchOff(repositories, harness, visibility);
      const deferred = autoSelfEditState(database);

      // A title-irrelevant edit event re-observes the same D1 identity.
      await harness.dispatchEdited();
      expect(descriptionEditOutcomes(database)).toEqual(["requeued", "unchanged"]);
      expect(autoSelfEditState(database)).toEqual(deferred);
      elapseAutoSelfRetry(database);
      expect(await harness.workerPass()).toBeTrue();
      expect(harness.posts.map((post) => post.event)).toEqual(["COMMENT"]);
      expect(harness.launches()).toBe(1);
    } finally {
      database.close();
    }
  });
}

for (const body of ["x".repeat(600 * 1_024), '"'.repeat(1_048_576)]) {
  test(`accepted ${body.length}-byte PR prose reaches analysis through bounded projected stdin`, async () => {
    const database = new ParangDatabase(":memory:");
    const root = await mkdtemp(join(tmpdir(), "parang-context-budget-"));
    try {
      const checkout = join(root, "checkout");
      await mkdir(checkout, { mode: 0o700 });
      await mkdir(join(root, "provider-state"), { mode: 0o700 });
      expect(Bun.spawnSync(["git", "init", "--quiet", checkout]).exitCode).toBe(0);
      const repositories = new Repositories(database);
      markLocalReady(repositories);
      const metadata = { ...pullRequest, title: "t".repeat(4_096), body };
      const description = createDescriptionObservationV1(metadata);
      const checks = Array.from({ length: 1_000 }, (_, index) => ({
        name: `CI ${index}`,
        state: "SUCCESS",
        bucket: "pass",
        workflow: null,
        link: `https://checks.example/${index}/${"x".repeat(1_100)}`,
        running: false,
      }));
      const requestedAt = new Date().toISOString();
      const job = admitNativeJob(repositories, repository, requestedAt, false, description);
      let analyzed = false;
      const gateway = nativeGateway({
        verifyUser: async () => ({ login: "reviewer" }),
        getPullRequest: async () => metadata,
        getCoherentPullRequestObservation: async () => ({
          pullRequest: metadata,
          checks: ciRollupChecks("SUCCESS", checks),
          description,
        }),
        getPullRequestReviewRequests: async () => [{ login: "reviewer", requestedAt }],
        getPullRequestReviews: async () => [],
      } as unknown as GhGateway);
      const runtime = await createProductionReviewWorkerRuntime({
        config: { providers: { github: {} } },
        repositories,
        environment: {
          PARANG_GITHUB_USER_TOKEN: "github-token",
          PARANG_WORKSPACE_ROOT: root,
          PARANG_GJC_AGENT_DIR: join(root, "provider-state"),
        },
        seams: {
          gateway,
          createWorktree: async () => ({ path: checkout, mergeBaseSha: baseSha, cleanup: async () => {} }),
          runReviewSession: async (input) => {
            expect(input.repositoryId).toBe(repository.id);
            expect(input.mergeBaseSha).toBe(baseSha);
            expect(input.headSha).toBe(headSha);
            expect(input.baseSha).toBe(baseSha);
            const context = JSON.parse(input.readonlyContext);
            expect(context.pullRequest).not.toHaveProperty("body");
            expect(context.pullRequest).not.toHaveProperty("title");
            expect(context.description).not.toHaveProperty("body");
            expect(context.description).not.toHaveProperty("title");
            expect(context.description.observedDescriptionDigest).toBe(description.observedDescriptionDigest);
            expect(context.description.projection).toEqual(description.projection);
            expect(context.description.projection.body.omittedUtf8Bytes).toBeGreaterThan(0);
            expect(Buffer.byteLength(canonicalizeJson(context.checks))).toBeLessThanOrEqual(65_536);
            expect(context.checksSummary.totalCount).toBe(checks.length);
            expect(context.checksSummary.omittedCount).toBe(checks.length - context.checks.length);
            expect(context.checksSummary.omittedUtf8Bytes).toBeGreaterThan(1_000_000);
            return runGjcReviewSession({
              ...input,
              runner: async (request) => {
                expect(Buffer.byteLength(request.stdin as string)).toBeLessThan(131_072);
                analyzed = true;
                expect(request.command).toMatch(/(?:^|\/)bwrap$/);
                const executableIndex = request.args.lastIndexOf(process.execPath);
                expect(executableIndex).toBeGreaterThan(0);
                expect(request.args.at(-4)).toBe(
                  fileURLToPath(new URL("../src/runtime/gjc-review-process.ts", import.meta.url)),
                );
                expect(request.args.at(-3)).toBe(input.preset);
                expect(request.args.at(-2)).toMatch(/\/checkout$/);
                expect(request.args.at(-1)).toBe(
                  JSON.stringify({
                    repositoryId: repository.id,
                    headSha: input.headSha,
                    baseSha: input.baseSha,
                    mergeBaseSha: input.mergeBaseSha,
                  }),
                );
                // Exercise projected stdin, isolation and the actual handoff,
                // substituting the analysis helper with deterministic fixture output.
                return bunCommandRunner({
                  ...request,
                  args: [
                    ...request.args.slice(0, executableIndex + 1),
                    "-e",
                    `await Bun.stdin.text(); const { sendReviewTerminalAnalysis } = await import(${JSON.stringify(new URL("../src/runtime/review-terminal-handoff.ts", import.meta.url).href)}); await sendReviewTerminalAnalysis(process.env.PARANG_REVIEW_TERMINAL_SOCKET, ${JSON.stringify(analysisOutput())}); process.stdout.write(${JSON.stringify(analysisOutput())});`,
                  ],
                });
              },
            });
          },
        },
      });
      expect(await runOneReview(repositories, runtime.executeReview)).toBeTrue();
      expect(analyzed).toBeTrue();
      expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id = ?").get(job.id)).toEqual({
        state: "COMPLETED",
      });
      expect(
        database.sqlite
          .query(
            "SELECT i.source_snapshot_digest FROM review_publication_intents i JOIN action_reservations a ON a.publication_intent_id = i.id WHERE a.owner_job_id = ?",
          )
          .get(job.id),
      ).toEqual({
        source_snapshot_digest: sha256Hex(
          canonicalizeJson({
            headSha,
            baseSha,
            description: description as unknown as JsonValue,
            checks: checks as unknown as JsonValue,
          }),
        ),
      });
    } finally {
      database.close();
      await rm(root, { recursive: true, force: true });
    }
  });
}

test("a delayed POST response preserves a newer same-head request for discovery and CI admission", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const clock = Date.now();
    const requestedAt = new Date(clock - 120_000).toISOString();
    const submittedAt = new Date(clock - 60_000).toISOString();
    const newerRequest = new Date(clock - 30_000).toISOString();
    const job = admitNativeJob(repositories, repository, requestedAt, false);
    let requestAt = requestedAt;
    const recordRequest = () =>
      repositories.upsertReviewRequest({
        requestAuthority: "assignment",
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha,
        source: "poll",
        requestedAt: requestAt,
        requestEpoch: requestAt,
      });
    recordRequest();
    const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
    const gateway = nativeGateway({
      verifyUser: async () => ({ login: "reviewer" }),
      getPullRequest: async () => pullRequest,
      getCoherentPullRequestObservation: async () => ({ pullRequest, checks: ciRollupChecks(null, []), description }),
      listOpenPullRequests: async () => [{ number: 7, headSha, baseSha, requestedReviewers: ["reviewer"] }],
      getPullRequestReviewRequests: async () => [{ login: "reviewer", requestedAt: requestAt }],
      getPullRequestReviews: async () => [],
      run: async () => {
        // GitHub has already accepted the review when a new assignment is
        // observed, but its POST response has not arrived at the worker yet.
        requestAt = newerRequest;
        recordRequest();
        return { exitCode: 0, stdout: JSON.stringify({ submitted_at: submittedAt }), stderr: "" };
      },
    } as unknown as GhGateway);
    const runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} } },
      repositories,
      environment: {
        PARANG_GITHUB_USER_TOKEN: "github-token",
        PARANG_WORKSPACE_ROOT: fixtureWorkspaceRoot,
        PARANG_GJC_AGENT_DIR: "/gjc-agent",
      },
      seams: {
        gateway,
        createWorktree: async () => ({ path: "/reviews/pr7", mergeBaseSha: baseSha, cleanup: async () => {} }),
        runReviewSession: async () => ({ stdout: analysisOutput(), stderr: "" }),
      },
    });
    expect(await runOneReview(repositories, runtime.executeReview)).toBeTrue();
    expect(repositories.listOpenCompletedReviewSnapshots()[0]?.submittedAt).toBe(submittedAt);
    expect(repositories.listOpenReviewRequests(repository.id)).toMatchObject([{ requestEpoch: newerRequest }]);
    // Exercise cleared-request re-observation as well as completed-job admission:
    // neither local confirmation nor finish time is remote request authority.
    repositories.clearReviewRequest(repository.id, 7, "review_submitted");
    recordRequest();
    expect(repositories.listOpenReviewRequests(repository.id)).toMatchObject([{ requestEpoch: newerRequest }]);
    const control = await createProductionControlRuntime({
      config: { providers: { github: {} } },
      repositories,
      environment: { PARANG_GITHUB_USER_TOKEN: "github-token" },
      seams: { gateway },
    });
    expect(await control.discoverOpenPullRequests!(repository)).toMatchObject([{ pullRequestNumber: 7 }]);
    const observation = await control.refreshCi(repository, 7, headSha);
    expect(observation).not.toBeNull();
    expect(processCiObservation(repositories, observation!).job).toMatchObject({
      id: job.id,
      state: "QUEUED",
      requestEpoch: newerRequest,
    });
    expect(repositories.claimNextReviewJob()).toMatchObject({
      id: job.id,
      state: "RUNNING",
      requestEpoch: newerRequest,
    });
  } finally {
    database.close();
  }
});

test.each([
  null,
  "2026-09-03T00:00:00.000Z",
])("reviewed-by-me discovery settles a queued manual review with job epoch %s and no review epoch", async (requestEpoch) => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const requestedAt = "2026-09-03T00:00:00.000Z";
    const submittedAt = "2026-09-03T00:01:00.000Z";
    const job = admitNativeJob(repositories, repository, requestedAt, false);
    // Production manual admission uses an ISO epoch even without a GitHub
    // assignment; legacy manual jobs may have no epoch at all.
    database.sqlite
      .query("UPDATE review_jobs SET request_epoch = ?, requested_at = ? WHERE id = ?")
      .run(requestEpoch, requestedAt, job.id);
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestedAt,
    });
    const gateway = nativeGateway({
      verifyUser: async () => ({ login: "reviewer" }),
      getPullRequest: async () => ({ ...pullRequest, requestedReviewers: [] }),
      listOpenPullRequests: async () => [],
      listReviewedByMePullRequests: async () => [{ number: 7, headSha, baseSha }],
      getPullRequestReviewRequests: async () => [],
      getPullRequestCommitShas: async () => [headSha],
      getPullRequestReviews: async () => [
        { id: 456, login: "reviewer", commitId: headSha, state: "APPROVED", submittedAt },
      ],
    } as unknown as GhGateway);
    const control = await createProductionControlRuntime({
      config: { providers: { github: {} } },
      repositories,
      environment: { PARANG_GITHUB_USER_TOKEN: "github-token" },
      seams: { gateway },
    });
    const observations = await control.discoverCompletedReviews!(repository);
    expect(observations).toMatchObject([{ status: "RESOLVED", reviewState: "APPROVED", submittedAt }]);
    expect(observations[0]?.requestEpoch).toBeUndefined();
    repositories.recordCompletedReviewSnapshot(observations[0]!);
    expect(database.sqlite.query("SELECT state, completion_code FROM review_jobs WHERE id = ?").get(job.id)).toEqual({
      state: "COMPLETED",
      completion_code: "remote_review_verified",
    });
    // Missing request identity must not consume even the older GitHub request.
    expect(repositories.listOpenReviewRequests(repository.id)).toMatchObject([{ requestEpoch: requestedAt }]);
    expect(
      await runOneReview(repositories, async () => {
        throw new Error("independently completed manual review must not execute");
      }),
    ).toBeFalse();
    // A delayed writer can restore QUEUED after settlement. Claim independently
    // applies the same correlation before acquiring any execution authority.
    database.sqlite.query("UPDATE review_jobs SET state = 'QUEUED' WHERE id = ?").run(job.id);
    expect(repositories.claimNextReviewJob()).toBeNull();
    expect(database.sqlite.query("SELECT COUNT(*) AS count FROM review_runs WHERE job_id = ?").get(job.id)).toEqual({
      count: 0,
    });
  } finally {
    database.close();
  }
});

for (const scenario of [
  "later_manual",
  "legacy_later_manual",
  "invalid_manual",
  "later_github",
  "later_cleared_github",
  "assignment",
] as const) {
  test(`an older no-epoch completion preserves ${scenario} review authority`, () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      markLocalReady(repositories);
      const earlier = "2026-09-03T00:00:00.000Z";
      const submittedAt = "2026-09-03T00:01:00.000Z";
      const later = "2026-09-03T00:02:00.000Z";
      const job = admitNativeJob(repositories, repository, earlier, false);
      database.sqlite
        .query("UPDATE review_jobs SET request_epoch = ?, requested_at = ?, request_authority = ? WHERE id = ?")
        .run(
          scenario === "legacy_later_manual"
            ? null
            : scenario === "later_manual"
              ? later
              : scenario === "invalid_manual"
                ? "invalid-timestamp"
                : earlier,
          scenario === "legacy_later_manual" ? later : earlier,
          scenario === "assignment" ? "assignment" : "manual",
          job.id,
        );
      if (scenario === "later_github" || scenario === "later_cleared_github") {
        repositories.upsertReviewRequest({
          requestAuthority: "assignment",
          repositoryId: repository.id,
          pullRequestNumber: 7,
          headSha,
          source: "poll",
          requestedAt: later,
        });
        if (scenario === "later_cleared_github") repositories.clearReviewRequest(repository.id, 7, "removed");
      }
      repositories.recordCompletedReviewSnapshot({
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha,
        status: "RESOLVED",
        reviewState: "APPROVED",
        submittedAt,
      });
      expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id = ?").get(job.id)).toEqual({
        state: "QUEUED",
      });
      if (scenario === "later_github") {
        expect(repositories.listOpenReviewRequests(repository.id)).toMatchObject([{ requestEpoch: later }]);
      }
      expect(repositories.claimNextReviewJob()).toMatchObject({ id: job.id, state: "RUNNING" });
    } finally {
      database.close();
    }
  });
}

for (const cleared of [false, true]) {
  test(`a timestamp-less rediscovered request${cleared ? " subsequently cleared" : ""} excludes an older no-epoch completion`, () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      markLocalReady(repositories);
      const clock = Date.now();
      const requestedAt = new Date(clock - 120_000).toISOString();
      const submittedAt = new Date(clock - 60_000).toISOString();
      const job = admitNativeJob(repositories, repository, requestedAt, false);
      database.sqlite
        .query("UPDATE review_jobs SET request_epoch = NULL, requested_at = ? WHERE id = ?")
        .run(requestedAt, job.id);
      const request = {
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha,
        source: "poll" as const,
        requestAuthority: "assignment" as const,
      };
      repositories.upsertReviewRequest({ ...request, requestedAt });
      repositories.clearReviewRequest(repository.id, 7, "removed");
      repositories.upsertReviewRequest(request);
      if (cleared) repositories.clearReviewRequest(repository.id, 7, "removed_again");
      const readRequest = () =>
        database.sqlite
          .query<
            {
              requested_at: string;
              request_epoch: string;
              observed_at: string;
              cleared_at: string | null;
              cleared_reason: string | null;
            },
            [string]
          >(
            "SELECT requested_at, request_epoch, observed_at, cleared_at, cleared_reason FROM review_requests WHERE repository_id = ? AND pull_request_number = 7",
          )
          .get(repository.id)!;
      const before = readRequest();
      expect(before.requested_at).toBe(requestedAt);
      expect(before.request_epoch).toBe(before.observed_at);
      expect(Date.parse(before.request_epoch)).toBeGreaterThan(Date.parse(submittedAt));
      expect(before.cleared_reason).toBe(cleared ? "removed_again" : null);
      expect(before.cleared_at === null).toBe(!cleared);
      repositories.recordCompletedReviewSnapshot({
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha,
        status: "RESOLVED",
        reviewState: "APPROVED",
        submittedAt,
      });
      expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id = ?").get(job.id)).toEqual({
        state: "QUEUED",
      });
      expect(readRequest()).toEqual(before);
      // A delayed state writer must not let claim-time attribution use the
      // retained original requested_at in place of the rediscovered epoch.
      database.sqlite.query("UPDATE review_jobs SET state = 'FAILED' WHERE id = ?").run(job.id);
      database.sqlite.query("UPDATE review_jobs SET state = 'QUEUED' WHERE id = ?").run(job.id);
      expect(repositories.claimNextReviewJob()).toMatchObject({ id: job.id, state: "RUNNING" });
      expect(readRequest()).toEqual(before);
    } finally {
      database.close();
    }
  });
}

for (const invalid of [null, "invalid-timestamp"]) {
  for (const fallback of ["requested_at", "observed_at"] as const) {
    test(`no-epoch completion uses ${fallback} when newer request timestamps are ${invalid}`, () => {
      const database = new ParangDatabase(":memory:");
      try {
        const repositories = new Repositories(database);
        markLocalReady(repositories);
        const requestedAt = "2026-09-03T00:00:00.000Z";
        const submittedAt = "2026-09-03T00:01:00.000Z";
        const later = "2026-09-03T00:02:00.000Z";
        const job = admitNativeJob(repositories, repository, requestedAt, false);
        database.sqlite
          .query("UPDATE review_jobs SET request_epoch = NULL, requested_at = ? WHERE id = ?")
          .run(requestedAt, job.id);
        repositories.upsertReviewRequest({
          requestAuthority: "assignment",
          repositoryId: repository.id,
          pullRequestNumber: 7,
          headSha,
          source: "poll",
        });
        database.sqlite
          .query(
            "UPDATE review_requests SET request_epoch = ?, requested_at = ?, observed_at = ? WHERE repository_id = ?",
          )
          .run(invalid, fallback === "requested_at" ? later : invalid, later, repository.id);
        repositories.recordCompletedReviewSnapshot({
          repositoryId: repository.id,
          pullRequestNumber: 7,
          headSha,
          status: "RESOLVED",
          reviewState: "APPROVED",
          submittedAt,
        });
        expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id = ?").get(job.id)).toEqual({
          state: "QUEUED",
        });
        expect(repositories.listOpenReviewRequests(repository.id)).toHaveLength(1);
        expect(repositories.claimNextReviewJob()).toMatchObject({ id: job.id, state: "RUNNING" });
      } finally {
        database.close();
      }
    });
  }
}

for (const state of ["QUEUED", "FAILED", "CANCELLED", "RUNNING"] as const) {
  test(`no-epoch verified completion respects ${state} manual job ownership`, () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      markLocalReady(repositories);
      const requestedAt = "2026-09-03T00:00:00.000Z";
      const job = admitNativeJob(repositories, repository, requestedAt, state === "RUNNING");
      database.sqlite
        .query("UPDATE review_jobs SET requested_at = ?, state = ? WHERE id = ?")
        .run(requestedAt, state, job.id);
      repositories.recordCompletedReviewSnapshot({
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha,
        status: "RESOLVED",
        reviewState: "COMMENTED",
        verifiedCommentReview: true,
        submittedAt: requestedAt,
      });
      expect(database.sqlite.query("SELECT state, claim_token FROM review_jobs WHERE id = ?").get(job.id)).toEqual({
        state: state === "RUNNING" ? "RUNNING" : "COMPLETED",
        claim_token: job.claimToken ?? null,
      });
    } finally {
      database.close();
    }
  });
}

for (const completionEpoch of ["matching", "different", "missing"] as const) {
  test(`external completion retains exact epoch matching when its epoch is ${completionEpoch}`, () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      markLocalReady(repositories);
      const requestedAt = "2026-09-03T00:00:00.000Z";
      const job = admitNativeJob(repositories, repository, requestedAt, false);
      repositories.upsertReviewRequest({
        requestAuthority: "assignment",
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha,
        source: "poll",
        requestedAt,
      });
      repositories.recordCompletedReviewSnapshot({
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha,
        status: "RESOLVED",
        reviewState: "CHANGES_REQUESTED",
        submittedAt: "2026-09-03T00:01:00.000Z",
        ...(completionEpoch === "missing"
          ? {}
          : {
              requestEpoch: completionEpoch === "matching" ? requestedAt : "2026-09-02T00:00:00.000Z",
            }),
      });
      const matching = completionEpoch === "matching";
      const settled = matching || completionEpoch === "missing";
      expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id = ?").get(job.id)).toEqual({
        state: settled ? "COMPLETED" : "QUEUED",
      });
      expect(repositories.listOpenReviewRequests(repository.id)).toHaveLength(matching ? 0 : 1);
      if (settled) database.sqlite.query("UPDATE review_jobs SET state = 'QUEUED' WHERE id = ?").run(job.id);
      const claimed = repositories.claimNextReviewJob();
      if (settled) expect(claimed).toBeNull();
      else expect(claimed).toMatchObject({ id: job.id, state: "RUNNING", requestEpoch: requestedAt });
    } finally {
      database.close();
    }
  });
}

test("rate-limited startup refreshes stable publisher identity before publishing queued work", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.recordGitHubIdentity("github.com", "reviewer");
    admitNativeJob(repositories, repository, new Date().toISOString(), false);
    const gate = new RateLimitGate();
    let verifyCalls = 0;
    let posts = 0;
    const runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} } },
      repositories,
      environment: {
        PARANG_GITHUB_USER_TOKEN: "secret",
        PARANG_WORKSPACE_ROOT: fixtureWorkspaceRoot,
        PARANG_GJC_AGENT_DIR: "/agent",
      },
      seams: {
        gateway: nativeGateway({
          rateLimitGate: gate,
          verifyUser: async () => {
            verifyCalls += 1;
            if (verifyCalls === 1) throw new GhRateLimitedError("rest_primary", Date.now() + 60_000);
            return { id: "101", login: "reviewer" };
          },
          getPullRequest: async () => pullRequest,
          getCoherentPullRequestObservation: async () => ({
            pullRequest,
            checks: ciRollupChecks(null, []),
            description: createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body }),
          }),
          run: async (args: readonly string[]) => {
            if (args.includes("POST")) posts += 1;
            return {
              exitCode: 0,
              stdout: JSON.stringify({ submitted_at: new Date().toISOString() }),
              stderr: "",
            };
          },
        } as unknown as GhGateway),
        createWorktree: async () => ({ path: "/reviews/pr7", mergeBaseSha: baseSha, cleanup: async () => {} }),
        runReviewSession: async () => ({ stdout: analysisOutput(), stderr: "" }),
      },
    });
    expect(gate.isBlocked()).toBeTrue();
    gate.recordSuccess(gate.generation());
    expect(await runOneReview(repositories, (job) => runtime.executeReview(job))).toBeTrue();
    expect(verifyCalls).toBeGreaterThanOrEqual(4);
    expect(posts).toBe(1);
    expect(database.sqlite.query("SELECT state FROM review_jobs").get()).toEqual({ state: "COMPLETED" });
    expect(repositories.getGitHubIdentity("github.com")).toBe("reviewer");
  } finally {
    database.close();
  }
});

test.each([
  "APPROVE",
  "REQUEST_CHANGES",
  "COMMENT",
  "same-ID login rename during analysis",
  "credential-shaped publisher login",
  "publisher ID switch during analysis",
  "fresh identity HTTP 403",
  "fresh identity HTTP 503",
] as const)("production fixed footer preserves publication identity checks: %s", async (scenario) => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const job = admitNativeJob(repositories);
    const requesterLogin = "Requester";
    let publisherLogin =
      scenario === "credential-shaped publisher login" ? `sk-${"a".repeat(20)}` : "AuthenticatedPublisher";
    let publisherId = 101;
    let analysisFinished = false;
    let launches = 0;
    let freshIdentityReads = 0;
    const posts: { event: string; commit_id: string; body: string }[] = [];
    const prView = () =>
      JSON.stringify({
        ...JSON.parse(heldReviewPullRequestJson()),
        reviewRequests: scenario === "COMMENT" ? [] : [{ __typename: "User", login: publisherLogin }],
      });
    const runner: CommandRunner = async ({ command, args, stdin }) => {
      if (command !== "gh")
        return {
          exitCode: 0,
          stdout: "expected code",
          stdoutBytes: new TextEncoder().encode("expected code"),
          stderr: "",
        };
      if (args[0] === "api" && args[1] === "user") {
        if (analysisFinished) {
          freshIdentityReads += 1;
          if (scenario === "fresh identity HTTP 403")
            return { exitCode: 1, stdout: "", stderr: "HTTP 403: API rate limit exceeded; retry after 60" };
          if (scenario === "fresh identity HTTP 503")
            return { exitCode: 1, stdout: "", stderr: "HTTP 503: Service Unavailable" };
        }
        return { exitCode: 0, stdout: JSON.stringify({ id: publisherId, login: publisherLogin }), stderr: "" };
      }
      if (args.includes("POST")) {
        expect(args[1]).toBe("repos/acme/widget/pulls/7/reviews");
        const post = JSON.parse(String(stdin));
        posts.push(post);
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            id: 123,
            commit_id: post.commit_id,
            state:
              post.event === "COMMENT"
                ? "COMMENTED"
                : post.event === "REQUEST_CHANGES"
                  ? "CHANGES_REQUESTED"
                  : "APPROVED",
            submitted_at: new Date().toISOString(),
            user: { id: publisherId, login: publisherLogin },
            body: post.body,
          }),
          stderr: "",
        };
      }
      if (args.some((arg) => arg.includes("/timeline?")))
        return {
          exitCode: 0,
          stdout: JSON.stringify([
            [
              {
                event: "review_requested",
                actor: { login: requesterLogin },
                requested_reviewer: { login: publisherLogin },
                created_at: job.requestEpoch,
              },
            ],
          ]),
          stderr: "",
        };
      const response = cannedHeldReadResponse(args, prView());
      if (response === undefined) throw new Error(`unexpected signature fixture command: ${args.join(" ")}`);
      return { exitCode: 0, stdout: response, stderr: "" };
    };
    const runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} } },
      repositories,
      runner,
      environment: {
        PARANG_GITHUB_USER_TOKEN: "token",
        PARANG_WORKSPACE_ROOT: fixtureWorkspaceRoot,
        PARANG_GJC_AGENT_DIR: "/agent",
      },
      seams: {
        gateway: createGhGateway({ kind: "github_user", token: "token" }, runner),
        remoteObservationIntervalMs: 60_000,
        createWorktree: async () => ({ path: "/reviews/pr7", mergeBaseSha: baseSha, cleanup: async () => {} }),
        runReviewSession: async () => {
          launches += 1;
          analysisFinished = true;
          if (scenario === "same-ID login rename during analysis") publisherLogin = "RenamedPublisher";
          if (scenario === "publisher ID switch during analysis") publisherId = 202;
          return {
            stdout:
              scenario === "REQUEST_CHANGES"
                ? analysisOutput({
                    verdict: "CHANGES_REQUESTED",
                    summary: "One blocking finding.",
                    findings: [
                      {
                        severity: "P1",
                        title: "Check",
                        explanation: "Observed behavior.",
                        action: "Correct it.",
                        blocking: true,
                        axes: ["A1"],
                        evidence: {
                          revision: "head",
                          path: "src/index.ts",
                          startLine: 1,
                          endLine: 1,
                          quote: "expected code",
                        },
                        attribution: {
                          trigger: "The changed source is expected to contain the cited line.",
                          before: "The cited line was not present before the change.",
                          after: "The changed source violates the expected behavior.",
                          causalPath: "The change to src/index.ts introduces the observed behavior.",
                          anchors: [
                            {
                              revision: "head",
                              path: "src/index.ts",
                              startLine: 1,
                              endLine: 1,
                              quote: "expected code",
                            },
                          ],
                        },
                      },
                    ],
                    axes: Object.fromEntries(
                      ["A1", "A2", "A3", "A4", "A5", "A6"].map((axis) => [
                        axis,
                        { verdict: axis === "A1" ? "CHANGES_REQUESTED" : "APPROVED", coverage: "Reviewed." },
                      ]),
                    ),
                  })
                : analysisOutput(),
            stderr: "",
          };
        },
        validateAttributions: async (_context, findings) =>
          findings.map(() => ({ kind: "introduced_or_worsened" as const, reason: "fixture decision" })),
      },
    });
    const execution = await runtime.executeReview(job);
    expect(launches).toBe(1);
    expect(freshIdentityReads).toBeGreaterThan(0);
    if (scenario === "publisher ID switch during analysis" || scenario.startsWith("fresh identity HTTP")) {
      expect(posts).toHaveLength(0);
      expect(execution.completion).toMatchObject(
        scenario === "publisher ID switch during analysis"
          ? { code: "request_not_active", retry: "none" }
          : {
              code: scenario === "fresh identity HTTP 403" ? "github_rate_limited" : "github_unavailable",
              retry: "defer",
            },
      );
      expect(execution.completion?.code).not.toBe("review_analysis_failed");
      expect(database.sqlite.query("SELECT body FROM review_publication_intents").all()).toEqual([]);
      expect(runtime.rateLimitGate?.isBlocked()).toBe(scenario === "fresh identity HTTP 403");
      return;
    }
    expect(execution.completion).toMatchObject({ kind: "completed_publication", code: "publication_confirmed" });
    expect(posts).toHaveLength(1);
    const post = posts[0]!;
    expect(post).toMatchObject({
      event: scenario === "REQUEST_CHANGES" ? "REQUEST_CHANGES" : scenario === "COMMENT" ? "COMMENT" : "APPROVE",
      commit_id: headSha,
    });
    const postedFooter = post.body
      .replace(/<!--[\s\S]*?-->/g, "")
      .trimEnd()
      .split("\n")
      .at(-1)!;
    expect(postedFooter).toBe("Reviewed with parang");
    expect(post.body.match(/^Reviewed with parang$/gm)).toEqual(["Reviewed with parang"]);
    expect(post.body).toMatch(/\n\nReviewed with parang\n\n<!-- parang:pub\.v2:[0-9a-f]{64} -->$/);
    expect(post.body).not.toContain("@");
    expect(post.body).not.toContain("&#");
    expect(post.body).not.toContain(publisherLogin);
    expect(post.body.match(/<!--/g)).toHaveLength(1);
    expect(post.body.match(/<!-- parang:pub\.v2:/g)).toHaveLength(1);
    expect(post.body).not.toContain(`parang @${pullRequest.authorLogin}`);
    expect(post.body).not.toContain(`parang @${requesterLogin}`);
    if (scenario === "same-ID login rename during analysis") expect(post.body).not.toContain("AuthenticatedPublisher");
    expect(database.sqlite.query("SELECT body, body_digest FROM review_publication_intents").get()).toEqual({
      body: post.body,
      body_digest: sha256Hex(post.body),
    });
  } finally {
    database.close();
  }
}, 15_000);

test.each([
  "current",
  "historical",
] as const)("scheduler retries the immutable %s sealed native footer despite needs-human context drift", async (footerVersion) => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const job = admitNativeJob(repositories, repository, new Date().toISOString(), false);
    let blocked = true;
    let launches = 0;
    let worktrees = 0;
    let changedContext = false;
    const postedBodies: string[] = [];
    const claims: string[] = [];
    const epochs: (string | undefined)[] = [];
    // The POST preflight runs after the payload is sealed and reserved; a
    // transient GitHub failure there defers without fencing a POST.
    const reserved = () =>
      database.sqlite
        .query<{ count: number }, []>("SELECT COUNT(*) AS count FROM action_reservations WHERE state = 'RESERVED'")
        .get()!.count > 0;
    const runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} } },
      repositories,
      environment: {
        PARANG_GITHUB_USER_TOKEN: "secret",
        PARANG_WORKSPACE_ROOT: fixtureWorkspaceRoot,
        PARANG_GJC_AGENT_DIR: "/agent",
      },
      seams: {
        gateway: nativeGateway({
          verifyUser: async () => {
            if (blocked && reserved()) throw new Error("temporary reviewer observation failure");
            return { login: "reviewer" };
          },
          getPullRequest: async () => pullRequest,
          getCoherentPullRequestObservation: async () => ({
            pullRequest,
            checks: changedContext
              ? ciRollupChecks("FAILURE", [
                  { name: "needs-human", state: "failure", bucket: "fail", link: null, running: false },
                ])
              : ciRollupChecks(null, []),
            description: createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body }),
          }),
          run: async (_args: readonly string[], stdin?: string | Uint8Array) => {
            const body = JSON.parse(String(stdin)).body;
            if (typeof body !== "string") throw new Error("expected review POST body on stdin");
            postedBodies.push(body);
            return { exitCode: 0, stdout: JSON.stringify({ submitted_at: new Date().toISOString() }), stderr: "" };
          },
        } as unknown as GhGateway),
        createWorktree: async () => {
          worktrees += 1;
          return { path: "/reviews/pr7", mergeBaseSha: baseSha, cleanup: async () => {} };
        },
        runReviewSession: async () => {
          launches += 1;
          return {
            stdout: analysisOutput({
              summary: changedContext ? "Different would-be retry synthesis." : "Original sealed synthesis.",
            }),
            stderr: "",
          };
        },
      },
    });
    const execute = async (claimed: ReviewJob) => {
      claims.push(claimed.claimToken!);
      epochs.push(claimed.evidenceEpoch);
      if (footerVersion === "historical" && claims.length === 1) {
        const identity = {
          channel: "review" as const,
          repositoryId: repository.id,
          pullRequestNumber: claimed.pullRequestNumber,
          headSha: claimed.headSha,
          baseSha: claimed.baseSha,
          verdict: "APPROVED" as const,
          evidenceEpoch: claimed.evidenceEpoch!,
          requestEpoch: claimed.requestEpoch!,
          ciFingerprint: claimed.ciFingerprint!,
          reviewConfigId: claimed.reviewConfigId,
          policyDigest: claimed.policyDigest!,
          observedDescriptionDigest: claimed.observedDescriptionDigest!,
          projectionDigest: claimed.projectionDigest!,
          descriptionSnapshotKey: makeDescriptionSnapshotKey({
            repositoryId: repository.id,
            pullRequestNumber: claimed.pullRequestNumber,
            headSha: claimed.headSha,
            baseSha: claimed.baseSha,
            observedDescriptionDigest: claimed.observedDescriptionDigest!,
          }),
        };
        // Insert historical bytes through the real immutable seal boundary, never
        // rewrite a stored body or its digest to simulate an older renderer.
        const body = `## Verdict\n\n**APPROVED**\n\nOriginal sealed synthesis.\n\nparang @reviewer\n\n${publicationMarkerV2(identity)}`;
        repositories.materializePublicationIntentV2({
          ...identity,
          body,
          publisherUserId: "101",
          publisherLogin: "reviewer",
          publisherHost: "github.com",
          nativeAuthority: {
            jobId: claimed.id,
            jobClaimToken: claimed.claimToken!,
            sourceSnapshotDigest: sha256Hex("historical source snapshot"),
            acceptedSynthesisDigest: sha256Hex("historical accepted synthesis"),
            bodyDigest: sha256Hex(body),
          },
        });
      }
      return runtime.executeReview(claimed);
    };
    expect(await runOneReview(repositories, execute)).toBeTrue();
    expect(postedBodies).toHaveLength(0);
    expect(database.sqlite.query("SELECT state, completion_code FROM review_jobs WHERE id = ?").get(job.id)).toEqual({
      state: "QUEUED",
      completion_code: "publication_prepost_transient",
    });
    const readPayload = () =>
      database.sqlite
        .query<
          {
            body: string;
            body_digest: string;
            source_snapshot_digest: string;
            accepted_synthesis_digest: string;
          },
          []
        >("SELECT body, body_digest, source_snapshot_digest, accepted_synthesis_digest FROM review_publication_intents")
        .get();
    const sealed = readPayload();
    expect(sealed?.body).toContain("Original sealed synthesis.");
    expect(
      sealed!.body
        .replace(/<!--[\s\S]*?-->/g, "")
        .trimEnd()
        .split("\n")
        .at(-1),
    ).toBe(footerVersion === "historical" ? "parang @reviewer" : "Reviewed with parang");
    const expectedFooter = footerVersion === "historical" ? "parang @reviewer" : "Reviewed with parang";
    expect(sealed!.body.split("\n").filter((line) => line === expectedFooter)).toEqual([expectedFooter]);
    if (footerVersion === "historical") expect(sealed!.body).not.toContain("Reviewed with parang");
    expect(sealed!.body.match(/<!-- parang:pub\.v2:/g)).toHaveLength(1);
    expect(sealed!.body_digest).toBe(sha256Hex(sealed!.body));
    changedContext = true;
    blocked = false;
    database.sqlite
      .query("UPDATE review_jobs SET retry_not_before = ? WHERE id = ?")
      .run("2000-01-01T00:00:00.000Z", job.id);
    expect(await runOneReview(repositories, execute)).toBeTrue();
    expect(launches).toBe(footerVersion === "historical" ? 0 : 1);
    expect(worktrees).toBe(footerVersion === "historical" ? 0 : 1);
    expect(claims).toHaveLength(2);
    expect(claims[0]).not.toBe(claims[1]);
    expect(epochs[0]).toBe(epochs[1]);
    expect(postedBodies).toEqual([sealed!.body]);
    expect(readPayload()).toEqual(sealed);
    expect(await runOneReview(repositories, execute)).toBeFalse();
    expect(postedBodies).toHaveLength(1);
    expect(launches).toBe(footerVersion === "historical" ? 0 : 1);
    expect(worktrees).toBe(footerVersion === "historical" ? 0 : 1);
    expect(postedBodies[0]!.split("\n").filter((line) => line === expectedFooter)).toEqual([expectedFooter]);
    expect(postedBodies[0]!.match(/<!-- parang:pub\.v2:/g)).toHaveLength(1);
    expect(sealed!.body_digest).toBe(sha256Hex(postedBodies[0]!));
    expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id = ?").get(job.id)).toEqual({
      state: "COMPLETED",
    });
  } finally {
    database.close();
  }
});

test("scheduler retires superseded prefence native work without bypassing custody drain", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const job = admitNativeJob(repositories, repository, "2026-09-03T00:00:00.000Z", false);
    let blocked = true;
    let active: ReviewJob;
    let oldCustody: Parameters<typeof repositories.controllerWorktrees.reserve>[0] | undefined;
    let executionId: string | undefined;
    let launches = 0;
    const bodies: string[] = [];
    // As above: a transient GitHub failure in the POST preflight, once the
    // payload is sealed and reserved, defers without fencing a POST.
    const reserved = () =>
      database.sqlite
        .query<{ count: number }, []>("SELECT COUNT(*) AS count FROM action_reservations WHERE state = 'RESERVED'")
        .get()!.count > 0;
    const runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} } },
      repositories,
      environment: {
        PARANG_GITHUB_USER_TOKEN: "secret",
        PARANG_WORKSPACE_ROOT: fixtureWorkspaceRoot,
        PARANG_GJC_AGENT_DIR: "/agent",
      },
      seams: {
        gateway: nativeGateway({
          verifyUser: async () => {
            if (blocked && reserved()) throw new Error("temporary reviewer observation failure");
            return { login: "reviewer" };
          },
          getPullRequest: async () => pullRequest,
          getCoherentPullRequestObservation: async () => ({
            pullRequest,
            checks: ciRollupChecks(null, []),
            description: createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body }),
          }),
          run: async (_args: readonly string[], stdin?: string | Uint8Array) => {
            const body = JSON.parse(String(stdin)).body;
            if (typeof body !== "string") throw new Error("expected review POST body on stdin");
            bodies.push(body);
            return { exitCode: 0, stdout: JSON.stringify({ submitted_at: new Date().toISOString() }), stderr: "" };
          },
        } as unknown as GhGateway),
        createWorktree: async () => {
          if (!oldCustody) {
            if (!active.evidenceEpoch) throw new Error("expected admitted custody epoch");
            oldCustody = {
              workspaceRoot: fixtureWorkspaceRoot,
              checkoutName: "old-prefence-checkout",
              jobId: active.id,
              repositoryId: repository.id,
              pullRequestNumber: 7,
              headSha,
              baseSha,
              markerDigest: "1".repeat(64),
              claimToken: active.claimToken!,
              evidenceEpoch: active.evidenceEpoch,
            };
            repositories.controllerWorktrees.reserve(oldCustody);
            executionId = repositories.controllerWorktrees.beginExecution(oldCustody);
          }
          return { path: "/reviews/pr7", mergeBaseSha: baseSha, cleanup: async () => {} };
        },
        runReviewSession: async () => ({
          stdout: analysisOutput({ summary: `Synthesis ${++launches}` }),
          stderr: "",
        }),
      },
    });
    const execute = (claimed: ReviewJob) => {
      active = claimed;
      return runtime.executeReview(claimed);
    };
    expect(await runOneReview(repositories, execute)).toBeTrue();
    const oldIntent = database.sqlite.query("SELECT * FROM review_publication_intents").get() as Record<
      string,
      unknown
    >;
    const oldAction = database.sqlite.query("SELECT * FROM action_reservations").get() as Record<string, unknown>;
    expect(oldAction.state).toBe("DEFERRED");
    expect(bodies).toHaveLength(0);
    expect(
      repositories.controllerWorktrees.claimTerminalCleanup(fixtureWorkspaceRoot, oldCustody!.checkoutName),
    ).toBeUndefined();
    const next = admitNativeJob(repositories, repository, "2026-09-04T00:00:00.000Z", false);
    expect(next.id).toBe(job.id);
    expect(next.evidenceEpoch).not.toBe(oldIntent.evidence_epoch);
    blocked = false;
    expect(await runOneReview(repositories, execute)).toBeTrue();
    expect(launches).toBe(2);
    expect(bodies).toHaveLength(1);
    const retiredIntent = database.sqlite
      .query("SELECT * FROM review_publication_intents WHERE id = ?")
      .get(oldIntent.id as string) as Record<string, unknown>;
    const retiredAction = database.sqlite
      .query("SELECT * FROM action_reservations WHERE id = ?")
      .get(oldAction.id as string) as Record<string, unknown>;
    expect(retiredIntent).toMatchObject({
      ...oldIntent,
      state: "RELEASED",
      released_at: expect.any(String),
      updated_at: expect.any(String),
      retry_not_before: null,
      last_error: "superseded_evidence_epoch",
    });
    expect(retiredAction).toMatchObject({
      ...oldAction,
      state: "RELEASED",
      released_at: expect.any(String),
      updated_at: expect.any(String),
      last_error: "superseded_evidence_epoch",
    });
    expect(bodies[0]).not.toBe(oldIntent.body);
    expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id = ?").get(job.id)).toEqual({
      state: "COMPLETED",
    });
    // Retirement only removes the publication barrier. An unsettled launcher
    // still prevents reclamation until its ordinary no-launch receipt arrives.
    expect(
      repositories.controllerWorktrees.claimTerminalCleanup(fixtureWorkspaceRoot, oldCustody!.checkoutName),
    ).toBeUndefined();
    expect(repositories.controllerWorktrees.recordExecutionNotStarted(oldCustody!, executionId!)).toBeTrue();
    expect(
      repositories.controllerWorktrees.claimTerminalCleanup(fixtureWorkspaceRoot, oldCustody!.checkoutName),
    ).toBeDefined();
  } finally {
    database.close();
  }
});

function executionConfigText(preset: string): string {
  return JSON.stringify({ providers: { github: {} }, gjc: { preset } });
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
  signal?: AbortSignal,
): Promise<{ readonly exitCode: number; readonly stdout: string; readonly stderr: string }> {
  const child = Bun.spawn([executable, ...args], {
    ...(cwd === undefined ? {} : { cwd }),
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
    ...(signal === undefined ? {} : { signal }),
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { exitCode, stdout, stderr };
}

async function runGit(args: readonly string[], cwd: string, signal?: AbortSignal): Promise<string> {
  const result = await runLocalCommand("git", args, cwd, undefined, signal);
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout.trim();
}

for (const scenario of [
  "formal",
  "self",
  "not_requested",
  "self_auto_off",
  "malformed",
  "incomplete",
  "head_drift",
  "base_drift",
  "description_drift",
  "description_edit_at_start",
  "mode_drift",
  "author_drift",
  "identity_drift",
  "identity_renamed",
  "configured_login_renamed",
  "policy_drift",
  "registered_only",
  "durable_policy_update",
  "uncertain",
] as const) {
  test(`native structured publication: ${scenario}`, async () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      markLocalReady(repositories);
      const configured = { ...repository, autoSelfReview: scenario !== "self_auto_off" };
      let durableRepository: RepositoryInput = configured;
      if (scenario === "registered_only") {
        const onboarding = createProductionRepositoryCliApi({
          config: { providers: { github: {} } },
          repositories,
          gateway: {
            run: async () => ({
              exitCode: 0,
              stdout: JSON.stringify({ full_name: "Acme/Widget", default_branch: "main" }),
              stderr: "",
            }),
            preflightRepository: async () => ({ login: "reviewer", defaultBranch: "main", requiredChecks: [] }),
          } as unknown as GhGateway,
          webhookUrl: "https://parang.example/webhook",
          webhookSecret: "webhook-secret",
        });
        await onboarding.addFromSlug!("acme/widget", configured.id);
        durableRepository = repositories.getEnabledRepository(configured.id)!;
        expect(durableRepository.policyDigest).toBe(gjcReviewPolicyDigest());
      }
      if (scenario === "durable_policy_update") {
        repositories.upsertRepository({ ...configured, githubHost: "github.com" });
        const administration = createProductionRepositoryCliApi({
          config: { providers: { github: {} } },
          repositories,
          gateway: {} as GhGateway,
          webhookUrl: "",
          webhookSecret: "",
        });
        await administration.update!(configured.id, { requiredCiChecks: ["Current durable check"] });
        durableRepository = repositories.getEnabledRepository(configured.id)!;
        expect(durableRepository.requiredCiChecks).toEqual(["Current durable check"]);
      }
      const job = admitNativeJob(repositories, durableRepository);
      const materialize = spyOn(repositories, "materializePublicationIntentV2");
      const originalFence = repositories.fencePublicationV2.bind(repositories);
      const fence = spyOn(repositories, "fencePublicationV2").mockImplementation((input) => {
        expect(input.publisherUserId).toBe("101");
        expect(
          database.sqlite
            .query("SELECT publisher_user_id FROM review_publication_intents WHERE id = ?")
            .get(input.intentId),
        ).toMatchObject({ publisher_user_id: "101" });
        return originalFence(input);
      });
      let analyzed = false;
      let coherentReads = 0;
      let posts = 0;
      let identities = 0;
      let cleaned = false;
      let postedArgs: readonly string[] = [];
      let postedPayload: Record<string, unknown> | undefined;
      const initial = {
        ...pullRequest,
        authorLogin: scenario === "self" || scenario === "self_auto_off" ? "reviewer" : "contributor",
        requestedReviewers:
          scenario === "not_requested"
            ? []
            : analyzed && (scenario === "identity_renamed" || scenario === "configured_login_renamed")
              ? ["renamed-reviewer"]
              : ["reviewer"],
      };
      const current = () => ({
        ...initial,
        ...(analyzed && (scenario === "identity_renamed" || scenario === "configured_login_renamed")
          ? { requestedReviewers: ["renamed-reviewer"] }
          : {}),
        ...(analyzed && scenario === "head_drift" ? { headRefOid: "d".repeat(40) } : {}),
        ...(analyzed && scenario === "base_drift" ? { baseRefOid: "d".repeat(40) } : {}),
        ...(analyzed && scenario === "description_drift" ? { body: "Changed description" } : {}),
        ...(coherentReads > 0 && scenario === "description_edit_at_start" ? { body: "Edited description" } : {}),
        ...(analyzed && scenario === "mode_drift" ? { requestedReviewers: [] } : {}),
        ...(analyzed && scenario === "author_drift" ? { authorLogin: "other" } : {}),
      });
      const gateway = nativeGateway({
        verifyUser: async () => {
          identities += 1;
          return {
            id: analyzed && scenario === "identity_drift" ? "102" : "101",
            login:
              analyzed && (scenario === "identity_renamed" || scenario === "configured_login_renamed")
                ? "renamed-reviewer"
                : "reviewer",
          };
        },
        getPullRequest: async () => current(),
        getCoherentPullRequestObservation: async () => {
          coherentReads += 1;
          // The description is edited between the two reads of the start-of-run observation.
          if (scenario === "description_edit_at_start" && coherentReads === 1)
            throw new CoherentPullRequestObservationError("description_drift");
          const pr = current();
          return {
            pullRequest: pr,
            checks: ciRollupChecks(null, []),
            description: createDescriptionObservationV1({ title: pr.title, body: pr.body }),
          };
        },
        // Only a review that is not requested reads the account's own reviews,
        // and only to choose its event.
        getPullRequestReviews: async () => {
          if (scenario !== "not_requested" && scenario !== "mode_drift")
            throw new Error("Remote reviews are not native session success authority");
          return [];
        },
        run: async (args: readonly string[], stdin?: string | Uint8Array) => {
          posts += 1;
          expect(database.sqlite.query("SELECT publisher_user_id FROM review_publication_intents").get()).toMatchObject(
            {
              publisher_user_id: "101",
            },
          );
          expect(database.sqlite.query("SELECT state FROM action_reservations").get()).toMatchObject({
            state: "POST_FENCED",
          });
          postedArgs = args;
          postedPayload = JSON.parse(String(stdin));
          if (scenario === "uncertain") throw new Error("connection lost after POST");
          return { exitCode: 0, stdout: JSON.stringify({ submitted_at: new Date().toISOString() }), stderr: "" };
        },
      } as unknown as GhGateway);
      const runtime = await createProductionReviewWorkerRuntime({
        config: { providers: { github: {} } },
        repositories,
        environment: {
          PARANG_GITHUB_USER_TOKEN: "secret",
          ...(scenario === "configured_login_renamed" ? { PARANG_GITHUB_USER_LOGIN: "reviewer" } : {}),
          GH_TOKEN: "secret",
          PARANG_WORKSPACE_ROOT: fixtureWorkspaceRoot,
          PARANG_GJC_AGENT_DIR: "/agent",
        },
        seams: {
          gateway,
          createWorktree: async () => ({
            path: "/reviews/pr7",
            mergeBaseSha: baseSha,
            cleanup: async () => {
              const files = await readdir(join(fixtureWorkspaceRoot, ".review-diagnostics"));
              expect(files).toHaveLength(1);
              const retained = JSON.parse(
                readFileSync(join(fixtureWorkspaceRoot, ".review-diagnostics", files[0]!), "utf8"),
              );
              expect(retained.outcome).not.toBe("running");
              expect(retained.headSha).toBe(job.headSha);
              if (scenario === "malformed" || scenario === "incomplete") {
                expect(retained.stage).toBe("parse");
                expect(retained.resultRejected).toBeTrue();
                expect(retained.analysis).toBeUndefined();
              } else expect(retained.analysis.verdict).toBe("APPROVED");
              cleaned = true;
            },
          }),
          runReviewSession: async (input) => {
            expect(input).toMatchObject({ headSha, baseSha });
            expect(JSON.parse(input.readonlyContext).pullRequest.headRefOid).toBe(headSha);
            // The re-read description, not the one admitted, is what the review analyses.
            if (scenario === "description_edit_at_start") expect(input.readonlyContext).toContain("Edited description");
            expect(input.environment?.PARANG_GITHUB_USER_TOKEN).toBeUndefined();
            expect(input.environment?.GH_TOKEN).toBeUndefined();
            expect(input.diagnostics?.executionPath).toStartWith(join(fixtureWorkspaceRoot, ".review-diagnostics"));
            expect(input.readonlyContext).not.toContain(".review-diagnostics");
            analyzed = true;
            if (scenario === "policy_drift")
              repositories.upsertRepository({ ...configured, policyDigest: "f".repeat(64) });
            return {
              stdout:
                scenario === "malformed"
                  ? "Review submitted!"
                  : scenario === "incomplete"
                    ? JSON.stringify({ verdict: "APPROVED" })
                    : analysisOutput(),
              stderr: "",
            };
          },
        },
      });
      if (scenario === "malformed" || scenario === "incomplete") {
        // Nothing is posted; the review runs again, keeping only fixed text.
        const execution = await runtime.executeReview(job);
        expect(execution.completion).toMatchObject({
          kind: "runtime_failure",
          code: "review_analysis_failed",
          retry: "defer",
          phase: "controller",
        });
        expect(JSON.stringify(execution)).not.toContain("Review submitted!");
        expect(posts).toBe(0);
      } else {
        const execution = await runtime.executeReview(job);
        const rejected = [
          "head_drift",
          "base_drift",
          "author_drift",
          "identity_drift",
          "configured_login_renamed",
          "policy_drift",
        ].includes(scenario);
        expect(posts).toBe(rejected ? 0 : 1);
        if (rejected) {
          const codes: Record<string, string> = {
            head_drift: "head_changed",
            base_drift: "base_changed",
            author_drift: "request_not_active",
            identity_drift: "request_not_active",
            configured_login_renamed: "publication_prepost_transient",
            policy_drift: "controller_policy_changed",
          };
          expect(execution.completion).toMatchObject({
            code: codes[scenario],
            retry: scenario === "configured_login_renamed" ? "defer" : "none",
          });
          expect(materialize).not.toHaveBeenCalled();
          expect(fence).not.toHaveBeenCalled();
        } else if (scenario === "uncertain")
          expect(execution.completion).toMatchObject({
            kind: "publication_reconciliation",
            code: "publication_ambiguous",
            retry: "publication",
          });
        else {
          expect(execution.completion).toMatchObject({
            kind: "completed_publication",
            code: "publication_confirmed",
            retry: "none",
            detail: { admittedHeadSha: headSha, reviewHeadSha: headSha },
          });
          expect(execution.detail).not.toHaveProperty("reviewId");
          expect(postedPayload).toMatchObject({ commit_id: headSha });
          // A live mode change selects COMMENT for the same completed analysis;
          // it does not discard the attempt. A description edited after the
          // analysis does not discard it either.
          expect(postedPayload?.event).toBe(
            scenario === "self" ||
              scenario === "self_auto_off" ||
              scenario === "not_requested" ||
              scenario === "mode_drift"
              ? "COMMENT"
              : "APPROVE",
          );
          expect(postedArgs[1]).toBe(
            scenario === "registered_only" ? "repos/Acme/Widget/pulls/7/reviews" : "repos/acme/widget/pulls/7/reviews",
          );
          expect(postedPayload?.body).toContain("<!-- parang:pub.v2:");
          expect(identities).toBeGreaterThan(1);
        }
        if (posts > 0) {
          expect(materialize).toHaveBeenCalledWith(
            expect.objectContaining({
              publisherUserId: "101",
              publisherLogin: scenario === "identity_renamed" ? "renamed-reviewer" : "reviewer",
              publisherHost: "github.com",
            }),
          );
          expect(fence).toHaveBeenCalledWith(expect.objectContaining({ publisherUserId: "101" }));
        }
      }
      expect(cleaned).toBeTrue();
    } finally {
      database.close();
    }
  });
}

// GitHub keeps the account's own CHANGES_REQUESTED until a later APPROVED or
// CHANGES_REQUESTED from it; a COMMENT review never clears it.
{
  const olderHead = "d".repeat(40);
  const own = (id: number, state: string, minute: number): PullRequestReview => ({
    id,
    login: "Reviewer",
    commitId: olderHead,
    state,
    submittedAt: `2026-09-02T00:${String(minute).padStart(2, "0")}:00Z`,
  });
  const otherBlock: PullRequestReview = { ...own(1, "CHANGES_REQUESTED", 0), login: "someone-else" };
  const cases = [
    // block -> approve: a formal APPROVE replaces the account's own block.
    { name: "own block, approve", reviews: [own(10, "CHANGES_REQUESTED", 1)], blocking: false, event: "APPROVE" },
    {
      name: "own block, request changes",
      reviews: [own(10, "CHANGES_REQUESTED", 1)],
      blocking: true,
      event: "REQUEST_CHANGES",
    },
    {
      name: "own block then own comment",
      reviews: [own(10, "CHANGES_REQUESTED", 1), own(11, "COMMENTED", 2)],
      blocking: false,
      event: "APPROVE",
    },
    {
      name: "own block then own approval",
      reviews: [own(10, "CHANGES_REQUESTED", 1), own(11, "APPROVED", 2), otherBlock],
      blocking: true,
      event: "COMMENT",
    },
    {
      name: "no own decisive review",
      reviews: [own(10, "COMMENTED", 1), otherBlock],
      blocking: false,
      event: "COMMENT",
    },
    { name: "own block dismissed", reviews: [own(10, "DISMISSED", 1)], blocking: false, event: "COMMENT" },
    // A dismissed latest review no longer blocks, and the older block does not come back.
    {
      name: "older own block, later own block dismissed",
      reviews: [own(10, "CHANGES_REQUESTED", 1), own(11, "DISMISSED", 2)],
      blocking: true,
      event: "COMMENT",
    },
    // Self-authored stays COMMENT with auto self-review off, for either verdict.
    {
      name: "self-authored approval with own block and auto self-review off",
      reviews: [own(10, "CHANGES_REQUESTED", 1)],
      blocking: false,
      event: "COMMENT",
      self: true,
    },
    {
      name: "self-authored changes requested with own block and auto self-review off",
      reviews: [own(10, "CHANGES_REQUESTED", 1)],
      blocking: true,
      event: "COMMENT",
      self: true,
    },
  ] as const;
  for (const scenario of cases) {
    test(`a review that is not requested: ${scenario.name} posts ${scenario.event}`, async () => {
      const database = new ParangDatabase(":memory:");
      try {
        const repositories = new Repositories(database);
        markLocalReady(repositories);
        const job = admitNativeJob(repositories, { ...repository, autoSelfReview: !("self" in scenario) });
        const current = {
          ...pullRequest,
          authorLogin: "self" in scenario ? "reviewer" : "contributor",
          requestedReviewers: [],
        };
        let reviewReads = 0;
        const posted: Record<string, unknown>[] = [];
        const runtime = await createProductionReviewWorkerRuntime({
          config: { providers: { github: {} } },
          repositories,
          environment: {
            PARANG_GITHUB_USER_TOKEN: "token",
            PARANG_WORKSPACE_ROOT: fixtureWorkspaceRoot,
            PARANG_GJC_AGENT_DIR: "/agent",
          },
          runner: async () => ({
            exitCode: 0,
            stdout: "expected code",
            stdoutBytes: new TextEncoder().encode("expected code"),
            stderr: "",
          }),
          seams: {
            gateway: nativeGateway({
              verifyUser: async () => ({ login: "reviewer" }),
              getPullRequest: async () => current,
              getCoherentPullRequestObservation: async () => ({
                pullRequest: current,
                checks: ciRollupChecks(null, []),
                description: createDescriptionObservationV1({ title: current.title, body: current.body }),
              }),
              getPullRequestReviews: async () => {
                reviewReads += 1;
                return scenario.reviews;
              },
              run: async (_args: readonly string[], stdin?: string | Uint8Array) => {
                posted.push(JSON.parse(String(stdin)));
                return { exitCode: 0, stdout: JSON.stringify({ submitted_at: new Date().toISOString() }), stderr: "" };
              },
            } as unknown as GhGateway),
            createWorktree: async () => ({ path: "/reviews/pr7", mergeBaseSha: baseSha, cleanup: async () => {} }),
            runReviewSession: async () => ({
              stdout: analysisOutput({
                verdict: scenario.blocking ? "CHANGES_REQUESTED" : "APPROVED",
                summary: scenario.blocking ? "One blocking finding." : "No blocking findings.",
                findings: [
                  {
                    severity: scenario.blocking ? "P1" : "P3",
                    title: "Check",
                    explanation: "Observed behavior.",
                    action: "Correct it.",
                    blocking: scenario.blocking,
                    axes: ["A1"],
                    evidence: {
                      revision: "head",
                      path: "src/index.ts",
                      startLine: 1,
                      endLine: 1,
                      quote: "expected code",
                    },
                    attribution: {
                      trigger: "The changed source is expected to contain the cited line.",
                      before: "The cited line was not present before the change.",
                      after: "The changed source exposes the cited behavior.",
                      causalPath: "The change to src/index.ts introduces the observed behavior.",
                      anchors: [
                        {
                          revision: "head",
                          path: "src/index.ts",
                          startLine: 1,
                          endLine: 1,
                          quote: "expected code",
                        },
                      ],
                    },
                  },
                ],
                axes: Object.fromEntries(
                  ["A1", "A2", "A3", "A4", "A5", "A6"].map((axis) => [
                    axis,
                    {
                      verdict: scenario.blocking && axis === "A1" ? "CHANGES_REQUESTED" : "APPROVED",
                      coverage: "Reviewed.",
                    },
                  ]),
                ),
              }),
              stderr: "",
            }),
            validateAttributions: async (_context, findings) =>
              findings.map(() => ({ kind: "introduced_or_worsened" as const, reason: "fixture decision" })),
          },
        });
        const execution = await runtime.executeReview(job);
        expect(execution.completion).toMatchObject({ kind: "completed_publication", code: "publication_confirmed" });
        expect(posted).toHaveLength(1);
        expect(posted[0]).toMatchObject({ event: scenario.event, commit_id: headSha });
        expect(execution.detail).toMatchObject(
          scenario.event === "COMMENT"
            ? {
                publicationMode: "comment_review",
                commentReason: "self" in scenario ? "self_authored" : "not_requested",
              }
            : { publicationMode: "formal_review" },
        );
        if (scenario.event !== "COMMENT") expect(execution.detail).not.toHaveProperty("commentReason");
        expect(database.sqlite.query("SELECT publication_target FROM action_reservations").get()).toEqual({
          publication_target: scenario.event === "COMMENT" ? "pr_comment" : "formal_review",
        });
        // A self-authored review never reads the account's reviews.
        expect(reviewReads > 0).toBe(!("self" in scenario));
      } finally {
        database.close();
      }
    });
  }
}

for (const scenario of [
  "match",
  "absent",
  "inconclusive",
  "rate_limited",
  "disabled",
  "registered_only",
  "historical_protocol",
  "publisher_changed",
  "publisher_renamed",
  "publisher_missing",
  "host_changed",
] as const) {
  test(`control plane reconciles ambiguous native publication without POST replay: ${scenario}`, async () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      markLocalReady(repositories);
      const job = admitNativeJob(repositories);
      let posts = 0;
      let reads = 0;
      let body = "";
      let recovering = false;
      const gateway = nativeGateway({
        verifyUser: async () => ({
          id: recovering && scenario === "publisher_changed" ? "102" : "101",
          login: recovering && scenario === "publisher_renamed" ? "renamed-reviewer" : "reviewer",
        }),
        getPullRequest: async () => {
          if (recovering) throw new Error("reconciliation must not re-derive the sealed head or target");
          return pullRequest;
        },
        getCoherentPullRequestObservation: async () => {
          if (recovering) throw new Error("reconciliation must use the sealed body");
          return {
            pullRequest,
            checks: ciRollupChecks(null, []),
            description: createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body }),
          };
        },
        run: async (args: readonly string[], stdin?: string | Uint8Array) => {
          expect(args[1]).toBe("repos/acme/widget/pulls/7/reviews");
          if (args.includes("POST")) {
            posts += 1;
            body = JSON.parse(String(stdin)).body;
            throw new Error("connection lost after POST");
          }
          reads += 1;
          expect(args).toEqual([
            "api",
            "repos/acme/widget/pulls/7/reviews",
            "--method",
            "GET",
            "--paginate",
            "--slurp",
          ]);
          if (scenario === "rate_limited") throw new Error("API rate limit exceeded");
          return {
            exitCode: 0,
            stdout:
              scenario === "inconclusive"
                ? "unreadable"
                : JSON.stringify([
                    scenario === "absent"
                      ? []
                      : [
                          {
                            id: 456,
                            body,
                            user: {
                              id: 101,
                              login: scenario === "publisher_renamed" ? "renamed-reviewer" : "reviewer",
                            },
                            state: "APPROVED",
                            commit_id: headSha,
                            submitted_at: "2026-09-05T09:00:00.000Z",
                          },
                        ],
                  ]),
            stderr: "",
          };
        },
      } as unknown as GhGateway);
      const options = {
        config: {
          providers: { github: {} },
          repositories: scenario === "registered_only" ? [] : [repository],
        },
        repositories,
        environment: {
          PARANG_GITHUB_USER_TOKEN: "token",
          PARANG_WORKSPACE_ROOT: fixtureWorkspaceRoot,
          PARANG_GJC_AGENT_DIR: "/agent",
        },
        seams: {
          gateway,
          createWorktree: async () => ({ path: "/reviews/pr7", mergeBaseSha: baseSha, cleanup: async () => {} }),
          runReviewSession: async () => ({ stdout: analysisOutput(), stderr: "" }),
        },
      };
      const worker = await createProductionReviewWorkerRuntime(options);
      const execution = await worker.executeReview(job);
      expect(execution.completion).toMatchObject({ code: "publication_ambiguous" });
      repositories.cancelReviewJob(
        job.id,
        job.claimToken!,
        execution.completion!.code,
        execution.detail,
        execution.completion!,
      );
      const cachedControl =
        scenario === "publisher_changed" ? await createProductionControlRuntime(options) : undefined;
      recovering = true;
      const recoveryOptions =
        scenario === "host_changed"
          ? {
              ...options,
              config: {
                ...options.config,
                providers: { github: { apiUrl: "https://ghe.example" } },
              },
            }
          : options;
      const control = cachedControl ?? (await createProductionControlRuntime(recoveryOptions));
      if (scenario === "disabled") repositories.upsertRepository({ ...repository, enabled: false });
      if (scenario === "historical_protocol" || scenario === "publisher_missing") {
        const claim = repositories.claimPublicationReconciliationWork.bind(repositories);
        repositories.claimPublicationReconciliationWork = (limit) =>
          claim(limit).map((work) => {
            const historical = { ...work };
            if (scenario === "historical_protocol") delete historical.publicationProtocol;
            else delete historical.publisherUserId;
            return historical;
          });
      }
      if (
        scenario === "inconclusive" ||
        scenario === "rate_limited" ||
        scenario === "historical_protocol" ||
        scenario === "publisher_changed" ||
        scenario === "publisher_missing" ||
        scenario === "host_changed"
      )
        await expect(control.reconcilePublications!()).rejects.toThrow();
      else await control.reconcilePublications!();
      // Reconciliation does not look at whether the repository is listed or has automatic reviews on.
      const reconciled =
        scenario === "match" ||
        scenario === "registered_only" ||
        scenario === "publisher_renamed" ||
        scenario === "disabled";
      if (reconciled)
        expect(repositories.dashboardReviewExecutions()).toMatchObject([
          {
            jobId: job.id,
            result: {
              reviewState: "APPROVED",
              headSha,
              submittedAt: "2026-09-05T09:00:00.000Z",
              reviewUrl: "https://github.com/acme/widget/pull/7#pullrequestreview-456",
            },
          },
        ]);
      if (scenario === "publisher_changed" || scenario === "publisher_missing" || scenario === "host_changed")
        expect(reads).toBe(0);
      const action = () =>
        database.sqlite
          .query("SELECT state, owner_job_id, owner_job_epoch, owner_claim_token FROM action_reservations")
          .get();
      expect(action()).toMatchObject({
        state: reconciled ? "CONFIRMED" : "AMBIGUOUS",
        owner_job_id: job.id,
        owner_job_epoch: job.evidenceEpoch,
        owner_claim_token: job.claimToken,
      });
      expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id = ?").get(job.id)).toMatchObject({
        state: reconciled ? "COMPLETED" : "CANCELLED",
      });
      if (reconciled)
        expect(
          database.sqlite
            .query("SELECT state, outcome_code FROM review_runs WHERE id = ? AND job_id = ? AND evidence_epoch = ?")
            .get(job.claimToken!, job.id, job.evidenceEpoch!),
        ).toMatchObject({
          state: "COMPLETED",
          outcome_code: "publication_reconciled",
        });
      if (scenario === "absent") {
        await control.reconcilePublications!();
        expect(reads).toBe(1);
        database.sqlite.exec("UPDATE action_reservations SET updated_at = '2000-01-01T00:00:00.000Z'");
        await control.reconcilePublications!();
        expect(action()).toMatchObject({ state: "ABSENT" });
        expect(
          database.sqlite.query("SELECT state, completion_code FROM review_jobs WHERE id = ?").get(job.id),
        ).toMatchObject({
          state: "FAILED",
          completion_code: "publication_absent",
        });
      }
      if (scenario === "rate_limited") {
        expect(control.rateLimitGate!.isBlocked()).toBeTrue();
        await control.reconcilePublications!();
        expect(reads).toBe(1);
      }
      expect(reads).toBe(
        scenario === "historical_protocol" ||
          scenario === "publisher_changed" ||
          scenario === "publisher_missing" ||
          scenario === "host_changed"
          ? 0
          : scenario === "absent"
            ? 2
            : 1,
      );
      expect(posts).toBe(1);
    } finally {
      database.close();
    }
  });
}

for (const scenario of ["closed", "deadline", "cancel"] as const) {
  test(`native analysis drains before cleanup on ${scenario}`, async () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      markLocalReady(repositories);
      const job = admitNativeJob(repositories);
      let running = false;
      let drained = false;
      let cleaned = false;
      let posts = 0;
      const runtime = await createProductionReviewWorkerRuntime({
        config: { providers: { github: {} } },
        repositories,
        environment: {
          PARANG_GITHUB_USER_TOKEN: "token",
          PARANG_WORKSPACE_ROOT: fixtureWorkspaceRoot,
          PARANG_GJC_AGENT_DIR: "/agent",
        },
        seams: {
          reviewSessionTimeoutMs: scenario === "deadline" ? 10 : 1_000,
          remoteObservationIntervalMs: 1,
          gateway: nativeGateway({
            verifyUser: async () => ({ login: "reviewer" }),
            getPullRequest: async () => ({
              ...pullRequest,
              state: running && scenario === "closed" ? "CLOSED" : "OPEN",
            }),
            getCoherentPullRequestObservation: async () => ({
              pullRequest,
              checks: ciRollupChecks(null, []),
              description: createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body }),
            }),
            getPullRequestReviews: async () => [submittedReview(91)],
            run: async () => {
              posts += 1;
              return { exitCode: 0, stdout: JSON.stringify({ submitted_at: new Date().toISOString() }), stderr: "" };
            },
          } as unknown as GhGateway),
          createWorktree: async () => ({
            path: "/reviews/pr7",
            mergeBaseSha: baseSha,
            cleanup: async () => {
              expect(drained).toBeTrue();
              const files = await readdir(join(fixtureWorkspaceRoot, ".review-diagnostics"));
              expect(files).toHaveLength(1);
              const retained = JSON.parse(
                readFileSync(join(fixtureWorkspaceRoot, ".review-diagnostics", files[0]!), "utf8"),
              );
              expect(retained.outcome).toBe(
                scenario === "deadline" ? "timeout" : scenario === "cancel" ? "cancelled" : "closed",
              );
              // A late but structurally valid result is diagnostic evidence only, never permission to publish.
              expect(retained.analysis.verdict).toBe("APPROVED");
              cleaned = true;
            },
          }),
          runReviewSession: async ({ signal }) => {
            running = true;
            if (scenario === "cancel")
              queueMicrotask(() => runtime.abortReviewJob!(job.claimToken!, "cancelled by test"));
            await new Promise<void>((resolve) => {
              const finish = () =>
                setTimeout(() => {
                  drained = true;
                  resolve();
                }, 5);
              if (signal?.aborted) finish();
              else signal?.addEventListener("abort", finish, { once: true });
            });
            return { stdout: analysisOutput(), stderr: "" };
          },
        },
      });
      if (scenario === "cancel") await expect(runtime.executeReview(job)).rejects.toThrow();
      else
        expect((await runtime.executeReview(job)).completion).toMatchObject({
          code: scenario === "closed" ? "pull_request_closed" : "review_session_stale",
        });
      expect(posts).toBe(0);
      expect(cleaned).toBeTrue();
    } finally {
      database.close();
    }
  });
}

// The post-analysis preflight re-reads GitHub after the session race has
// already settled, so it is the read that used to outlive the review deadline.
for (const scenario of ["deadline", "shutdown"] as const) {
  test(`a stalled publication preflight read unwinds on ${scenario} without publishing`, async () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      markLocalReady(repositories);
      const job = admitNativeJob(repositories);
      const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
      let analyzed = false;
      let preflighting = false;
      let stalled = false;
      let cleaned = false;
      let posts = 0;
      let releaseStall: () => void = () => {};
      const stalledRead = new Promise<void>((resolveStall) => {
        releaseStall = resolveStall;
      });
      const runtime = await createProductionReviewWorkerRuntime({
        config: { providers: { github: {} } },
        repositories,
        environment: {
          PARANG_GITHUB_USER_TOKEN: "token",
          PARANG_WORKSPACE_ROOT: fixtureWorkspaceRoot,
          PARANG_GJC_AGENT_DIR: "/agent",
        },
        seams: {
          reviewSessionTimeoutMs: scenario === "deadline" ? 300 : 60_000,
          remoteObservationIntervalMs: 1,
          gateway: nativeGateway({
            verifyUser: async () => {
              preflighting = analyzed;
              return { login: "reviewer" };
            },
            getPullRequest: async () => {
              // The post-analysis preflight reads the pull request right after
              // its identity read; holding that read open simulates a stalled
              // GitHub read without any network access.
              if (preflighting) {
                stalled = true;
                releaseStall();
                await new Promise<never>(() => {});
              }
              return pullRequest;
            },
            getCoherentPullRequestObservation: async () => ({
              pullRequest,
              checks: ciRollupChecks(null, []),
              description,
            }),
            getPullRequestReviews: async () => [],
            run: async () => {
              posts += 1;
              return { exitCode: 0, stdout: JSON.stringify({ submitted_at: new Date().toISOString() }), stderr: "" };
            },
          } as unknown as GhGateway),
          createWorktree: async () => ({
            path: "/reviews/pr7",
            mergeBaseSha: baseSha,
            cleanup: async () => {
              expect(stalled).toBeTrue();
              cleaned = true;
            },
          }),
          runReviewSession: async () => {
            analyzed = true;
            return { stdout: analysisOutput(), stderr: "" };
          },
        },
      });
      const pending = runtime.executeReview(job);
      const startedAt = Date.now();
      if (scenario === "shutdown") {
        await stalledRead;
        const stoppedAt = Date.now();
        await runtime.stopReviewRuntime!();
        // The review drains on the abort, not on the stalling read.
        await expect(pending).rejects.toThrow("review worker shutdown");
        expect(Date.now() - stoppedAt).toBeLessThan(2_000);
      } else {
        const execution = await pending;
        expect(execution.completion).toMatchObject({ code: "review_session_stale", retry: "defer" });
        // The deadline, not the stalled read, ends the review.
        expect(Date.now() - startedAt).toBeLessThan(5_000);
      }
      expect(stalled).toBeTrue();
      expect(cleaned).toBeTrue();
      expect(posts).toBe(0);
      expect(database.sqlite.query("SELECT COUNT(*) AS count FROM review_publication_intents").get()).toEqual({
        count: 0,
      });
      expect(database.sqlite.query("SELECT COUNT(*) AS count FROM action_reservations").get()).toEqual({
        count: 0,
      });
    } finally {
      database.close();
    }
  }, 15_000);
}

test("an already-aborted publication preflight signal starts no read and observes the abort exactly once", async () => {
  const aborted = new AbortController();
  const reason = new DOMException("review execution deadline exceeded", "AbortError");
  aborted.abort(reason);
  let invocations = 0;
  const outcomes = await Promise.all(
    Array.from({ length: 2 }, () =>
      untilAborted(aborted.signal, async () => {
        invocations += 1;
        throw new Error("publication preflight read failed");
      }).then(
        () => "resolved",
        (error: unknown) => error,
      ),
    ),
  );
  // Nothing is invoked, so the rejected read never exists unobserved.
  expect(invocations).toBe(0);
  expect(outcomes).toEqual([reason, reason]);

  const live = new AbortController();
  let liveInvocations = 0;
  await expect(
    untilAborted(live.signal, async () => {
      liveInvocations += 1;
      return "read";
    }),
  ).resolves.toBe("read");
  expect(liveInvocations).toBe(1);

  const failing = new AbortController();
  let failingInvocations = 0;
  await expect(
    untilAborted(failing.signal, async () => {
      failingInvocations += 1;
      throw new Error("read failed");
    }),
  ).rejects.toThrow("read failed");
  expect(failingInvocations).toBe(1);
});

// bun 1.4.2 exits 1 on an unhandled rejection, so the already-aborted shape is
// also asserted in a subprocess that reports the same outcome for both signals.
test("an already-aborted preflight reads nothing and leaves no unhandled rejection", async () => {
  const fixturePath = join(fixtureWorkspaceRoot, "abortable-preflight-fixture.ts");
  await writeFile(
    fixturePath,
    `
import { untilAborted } from ${JSON.stringify(new URL("../src/runtime/production.ts", import.meta.url).href)};
const aborted = new AbortController();
aborted.abort(new DOMException("review execution deadline exceeded", "AbortError"));
let invocations = 0;
let outcome = "none";
try {
  await untilAborted(aborted.signal, async () => {
    invocations += 1;
    throw new Error("publication preflight read failed");
  });
} catch (error) {
  outcome = (error as Error).name;
}
const live = new AbortController();
let liveInvocations = 0;
const value = await untilAborted(live.signal, async () => {
  liveInvocations += 1;
  return "read";
});
console.log(JSON.stringify({ outcome, invocations, liveInvocations, value }));
await Bun.sleep(25);
console.log("drained");
`,
  );
  const child = Bun.spawn([process.execPath, fixturePath], { stdout: "pipe", stderr: "pipe" });
  expect(await child.exited).toBe(0);
  expect(await new Response(child.stderr).text()).toBe("");
  const stdout = (await new Response(child.stdout).text()).trim().split("\n");
  expect(stdout[stdout.length - 1]).toBe("drained");
  expect(JSON.parse(stdout[0]!)).toEqual({
    outcome: "AbortError",
    invocations: 0,
    liveInvocations: 1,
    value: "read",
  });
}, 15_000);

// The sealed-target preflight is the second preflight. When the deadline lands
// after the first one but before the second one starts, the second preflight
// must not start a read whose rejection nothing observes.
test("an abort between the two preflights skips the sealed-target reads and still releases the reservation", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const job = admitNativeJob(repositories);
    const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
    const deadlineMs = 500;
    const checkoutName = controllerWorktreeName({
      repository: { owner: repository.owner, name: repository.name },
      pullRequestNumber: job.pullRequestNumber,
      attemptId: job.claimToken!,
    });
    const diagnosticPath = join(fixtureWorkspaceRoot, ".review-diagnostics", `${sha256Hex(checkoutName)}.json`);
    let identityReads = 0;
    let preflightPullRequestReads = 0;
    let reservationDuringStall: unknown;
    let intentDuringStall: unknown;
    let stalledBeforeSealedTarget = false;
    let posts = 0;
    let cleaned = false;
    const runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} } },
      repositories,
      environment: {
        PARANG_GITHUB_USER_TOKEN: "token",
        PARANG_WORKSPACE_ROOT: fixtureWorkspaceRoot,
        PARANG_GJC_AGENT_DIR: "/agent",
      },
      seams: {
        reviewSessionTimeoutMs: deadlineMs,
        remoteObservationIntervalMs: 1,
        gateway: nativeGateway({
          verifyUser: async () => {
            identityReads += 1;
            const reserved = database.sqlite
              .query(
                "SELECT state, claim_token IS NOT NULL AS claimed, publication_target FROM action_reservations WHERE state = 'RESERVED'",
              )
              .all();
            // Stall the authenticated target wrapper only once an action is
            // reserved: the first preflight finished, but the sealed-target
            // preflight has not started any of its gateway reads.
            if (reserved.length > 0 && !stalledBeforeSealedTarget) {
              stalledBeforeSealedTarget = true;
              reservationDuringStall = reserved;
              intentDuringStall = database.sqlite.query("SELECT state FROM review_publication_intents").all();
              expect(preflightPullRequestReads).toBe(1);
              await Bun.sleep(deadlineMs + 150);
            }
            return { login: "reviewer" };
          },
          getPullRequest: async () => {
            if (
              fs.existsSync(diagnosticPath) &&
              JSON.parse(readFileSync(diagnosticPath, "utf8")).stage === "publication"
            )
              preflightPullRequestReads += 1;
            return pullRequest;
          },
          getCoherentPullRequestObservation: async () => ({
            pullRequest,
            checks: ciRollupChecks(null, []),
            description,
          }),
          getPullRequestReviews: async () => [],
          run: async () => {
            posts += 1;
            return { exitCode: 0, stdout: JSON.stringify({ submitted_at: new Date().toISOString() }), stderr: "" };
          },
        } as unknown as GhGateway),
        createWorktree: async () => ({
          path: "/reviews/pr7",
          mergeBaseSha: baseSha,
          cleanup: async () => {
            cleaned = true;
          },
        }),
        runReviewSession: async () => ({ stdout: analysisOutput(), stderr: "" }),
      },
    });
    const execution = await runtime.executeReview(job);
    expect(execution.completion).toMatchObject({ code: "review_session_stale", retry: "defer" });
    // Startup, pre-checkout, signature, first preflight, publication identity,
    // then the reserved target wrapper: six identity reads, with no seventh
    // read from the sealed-target preflight after the deadline.
    expect(identityReads).toBe(6);
    expect(preflightPullRequestReads).toBe(1);
    expect(stalledBeforeSealedTarget).toBeTrue();
    expect(reservationDuringStall).toEqual([{ state: "RESERVED", claimed: 1, publication_target: null }]);
    expect(intentDuringStall).toEqual([{ state: "ACTIVE" }]);
    expect(database.sqlite.query("SELECT state, claim_token FROM action_reservations").all()).toEqual([
      { state: "RELEASED", claim_token: null },
    ]);
    expect(database.sqlite.query("SELECT state FROM review_publication_intents").all()).toEqual([
      { state: "RELEASED" },
    ]);
    expect(posts).toBe(0);
    expect(cleaned).toBeTrue();
  } finally {
    database.close();
  }
}, 15_000);

// The stall above ends before the sealed-target preflight starts. Also cross
// the deadline inside that preflight, after its reserved target wrapper returns.
test("a deadline that lands inside the sealed-target preflight releases the reservation and custody", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const job = admitNativeJob(repositories);
    const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
    let identityReads = 0;
    let preflightReads = 0;
    let reservationDuringStall: unknown;
    let intentDuringStall: unknown;
    let posts = 0;
    let cleaned = false;
    const runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} } },
      repositories,
      environment: {
        PARANG_GITHUB_USER_TOKEN: "token",
        PARANG_WORKSPACE_ROOT: fixtureWorkspaceRoot,
        PARANG_GJC_AGENT_DIR: "/agent",
      },
      seams: {
        reviewSessionTimeoutMs: 500,
        remoteObservationIntervalMs: 1,
        gateway: nativeGateway({
          verifyUser: async () => {
            identityReads += 1;
            return { login: "reviewer" };
          },
          getPullRequest: async () => {
            // Identity reads 1 and 2 resolve the viewer and signature; read 3
            // opens the first preflight, so later PR reads are preflights.
            // The second is the sealed-target preflight's, which only runs once
            // the action reservation exists.
            if (identityReads >= 3 && ++preflightReads === 2) {
              reservationDuringStall = database.sqlite
                .query("SELECT state, claim_token IS NOT NULL AS claimed, publication_target FROM action_reservations")
                .all();
              intentDuringStall = database.sqlite.query("SELECT state FROM review_publication_intents").all();
              await new Promise<never>(() => {});
            }
            return pullRequest;
          },
          getCoherentPullRequestObservation: async () => ({
            pullRequest,
            checks: ciRollupChecks(null, []),
            description,
          }),
          getPullRequestReviews: async () => [],
          run: async () => {
            posts += 1;
            return { exitCode: 0, stdout: JSON.stringify({ submitted_at: new Date().toISOString() }), stderr: "" };
          },
        } as unknown as GhGateway),
        createWorktree: async () => ({
          path: "/reviews/pr7",
          mergeBaseSha: baseSha,
          cleanup: async () => {
            cleaned = true;
          },
        }),
        runReviewSession: async () => ({ stdout: analysisOutput(), stderr: "" }),
      },
    });
    const startedAt = Date.now();
    const execution = await runtime.executeReview(job);
    expect(execution.completion).toMatchObject({ code: "review_session_stale", retry: "defer" });
    // The deadline, not the stalled read, ends the review.
    expect(Date.now() - startedAt).toBeLessThan(5_000);
    // The reservation and its intent were live when the stall began...
    expect(reservationDuringStall).toEqual([{ state: "RESERVED", claimed: 1, publication_target: null }]);
    expect(intentDuringStall).toEqual([{ state: "ACTIVE" }]);
    // ...and the abort released both without sealing a target or posting.
    expect(
      database.sqlite.query("SELECT state, claim_token, publication_target FROM action_reservations").all(),
    ).toEqual([{ state: "RELEASED", claim_token: null, publication_target: null }]);
    expect(database.sqlite.query("SELECT state FROM review_publication_intents").all()).toEqual([
      { state: "RELEASED" },
    ]);
    // No read followed the abort: the stalled read is the last.
    expect(preflightReads).toBe(2);
    expect(posts).toBe(0);
    expect(cleaned).toBeTrue();
  } finally {
    database.close();
  }
}, 15_000);

// The unresolved-promise stalls above prove only that the caller's wait
// settles. This holds the publication preflight's identity read as a real
// supervised `gh` child and proves the review abort reaches that runner: the
// child is terminated and drained, the operation settles, and the sequential
// preflight starts no further read once the review has ended.
test("a deadline inside the preflight terminates its supervised gh read and starts no follow-on read", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-preflight-cancel-"));
  const release = await acquireNativeFileLock(join(root, "custody.sqlite"), 0);
  const database = new ParangDatabase(":memory:");
  const helperRecord = join(root, "held-read.json");
  const helperScript = join(root, "held-gh-read.ts");
  let heldChild: { readonly pid: number; readonly parent: number } | undefined;
  try {
    // The held read would outlive the review by two seconds if the abort never
    // reached the supervised runner; its exit also lets the preflight continue.
    await writeFile(
      helperScript,
      `
import { renameSync, writeFileSync } from "node:fs";
const record = ${JSON.stringify(helperRecord)};
writeFileSync(record + ".tmp", JSON.stringify({ pid: process.pid, parent: process.ppid }));
renameSync(record + ".tmp", record);
await Bun.sleep(2_000);
process.stdout.write(JSON.stringify({ login: "reviewer", id: 101 }));
`,
    );
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const job = admitNativeJob(repositories);
    let posts = 0;
    let cleaned = false;
    let identityReads = 0;
    let heldStarts = 0;
    let heldSettlements = 0;
    let abortedAt = 0;
    const invocations: { readonly args: string; readonly at: number }[] = [];
    const prView = JSON.stringify({
      number: pullRequest.number,
      author: { login: pullRequest.authorLogin },
      reviewRequests: [{ __typename: "User", login: "reviewer" }],
      headRefOid: pullRequest.headRefOid,
      baseRefOid: pullRequest.baseRefOid,
      baseRefName: pullRequest.baseRefName,
      title: pullRequest.title,
      body: pullRequest.body,
      state: pullRequest.state,
      isDraft: pullRequest.isDraft,
      mergeable: pullRequest.mergeable,
    });
    // Every read except the preflight's identity read is served in-process; the
    // identity read is the only child, so its lifetime is unambiguous.
    const canned = (args: readonly string[]): string | undefined => {
      if (args.includes("POST")) {
        posts += 1;
        return JSON.stringify({ id: 123 });
      }
      if (args[0] === "api" && args[1] === "user") {
        identityReads += 1;
        // Viewer resolution and signature verification precede the preflight.
        return identityReads <= 2 ? JSON.stringify({ login: "reviewer", id: 101 }) : undefined;
      }
      if (args[0] === "pr" && args[1] === "view") return prView;
      if (args[0] === "api" && args[1] === "graphql") return emptyPullRequestRollup(prView);
      if (args.some((arg) => arg.includes("/reviews?"))) return "[]";
      throw new Error(`unexpected gh invocation: ${args.join(" ")}`);
    };
    const supervised = createSupervisedCommandRunner(release.fd, (request) => ({
      ...request,
      command: process.execPath,
      args: [helperScript],
    }));
    const runner: CommandRunner = (request) => {
      invocations.push({ args: request.args.join(" "), at: Date.now() });
      const response = canned(request.args);
      if (response !== undefined) return Promise.resolve({ exitCode: 0, stdout: response, stderr: "" });
      heldStarts += 1;
      return supervised(request).finally(() => {
        heldSettlements += 1;
      });
    };
    const runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} } },
      repositories,
      runner,
      environment: {
        PARANG_GITHUB_USER_TOKEN: "token",
        PARANG_WORKSPACE_ROOT: join(root, "workspaces"),
        PARANG_GJC_AGENT_DIR: join(root, "agent"),
        PATH: process.env.PATH,
      },
      seams: {
        reviewSessionTimeoutMs: 800,
        remoteObservationIntervalMs: 60_000,
        createWorktree: async () => ({
          path: "/reviews/pr7",
          mergeBaseSha: baseSha,
          cleanup: async () => {
            cleaned = true;
          },
        }),
        runReviewSession: async () => ({ stdout: analysisOutput(), stderr: "" }),
      },
    });
    const pending = runtime.executeReview(job);
    const startedAt = Date.now();
    while (!fs.existsSync(helperRecord) && Date.now() - startedAt < 5_000) await Bun.sleep(5);
    if (fs.existsSync(helperRecord)) {
      const contents = readFileSync(helperRecord, "utf8");
      try {
        heldChild = JSON.parse(contents);
      } catch (error) {
        throw new Error(`held read record is unreadable: ${JSON.stringify(contents)}`, { cause: error });
      }
    }
    const execution = await pending;
    abortedAt = Date.now();
    expect(execution.completion).toMatchObject({ code: "review_session_stale", retry: "defer" });
    expect(heldChild).toBeDefined();
    // The child and its supervisor must be gone well before the stalled read
    // would have finished on its own.
    const terminationDeadline = Date.now() + 1_200;
    let terminated = false;
    while (Date.now() < terminationDeadline) {
      if (!fs.existsSync(`/proc/${heldChild!.pid}`) && !fs.existsSync(`/proc/${heldChild!.parent}`)) {
        terminated = true;
        break;
      }
      await Bun.sleep(10);
    }
    // Give the stale operation its full natural lifetime before counting reads,
    // so a preflight that continues after the abort is observed, not hidden.
    const settlementDeadline = Date.now() + 4_000;
    while (heldSettlements < heldStarts && Date.now() < settlementDeadline) await Bun.sleep(10);
    const followOnReads = invocations.filter((entry) => entry.at >= abortedAt).map((entry) => entry.args);
    expect({
      terminated,
      settled: `${heldSettlements}/${heldStarts}`,
      followOnReads,
      posts,
      cleaned,
      reservations: database.sqlite.query("SELECT COUNT(*) AS count FROM action_reservations").get(),
      intents: database.sqlite.query("SELECT COUNT(*) AS count FROM review_publication_intents").get(),
    }).toEqual({
      terminated: true,
      settled: "1/1",
      followOnReads: [],
      posts: 0,
      cleaned: true,
      reservations: { count: 0 },
      intents: { count: 0 },
    });
  } finally {
    if (heldChild !== undefined) {
      for (const pid of [heldChild.pid, heldChild.parent]) {
        try {
          if (fs.existsSync(`/proc/${pid}`)) process.kill(pid, "SIGKILL");
        } catch {}
      }
    }
    database.close();
    release();
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);

// The review path's GitHub reads share one gateway bound to the review signal.
// These hold that read as a real supervised `gh` child and prove the deadline or
// shutdown abort reaches it: the child is terminated instead of running to its
// natural exit, worktree custody is released promptly, and no read starts after
// the review has ended unless it is the single bounded terminal closure probe.
const REVIEW_HELD_READ_MS = 4_000;
// The custody scenarios pay a real `git` clone and reclaim, so their stall is
// longer: settling well inside it proves the abort ended the read rather than
// the read ending the review.
const REVIEW_CUSTODY_HELD_READ_MS = 8_000;

function heldReviewPullRequestJson(
  overrides: { readonly headRefOid?: string; readonly baseRefOid?: string; readonly state?: string } = {},
): string {
  return JSON.stringify({
    number: pullRequest.number,
    author: { login: pullRequest.authorLogin },
    reviewRequests: [{ __typename: "User", login: "reviewer" }],
    headRefOid: overrides.headRefOid ?? pullRequest.headRefOid,
    baseRefOid: overrides.baseRefOid ?? pullRequest.baseRefOid,
    baseRefName: pullRequest.baseRefName,
    title: pullRequest.title,
    body: pullRequest.body,
    state: overrides.state ?? pullRequest.state,
    isDraft: pullRequest.isDraft,
    mergeable: pullRequest.mergeable,
  });
}

function emptyPullRequestRollup(prView: string): string {
  const { headRefOid, baseRefOid } = JSON.parse(prView);
  return JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          headRefOid,
          baseRefOid,
          commits: { nodes: [{ commit: { id: "commit-node", oid: headRefOid, statusCheckRollup: null } }] },
        },
      },
    },
  });
}

function cannedHeldReadResponse(args: readonly string[], prView: string): string | undefined {
  if (args[0] === "api" && args[1] === "user") return JSON.stringify({ login: "reviewer", id: 101 });
  if (args[0] === "pr" && args[1] === "view") return prView;
  if (args[0] === "api" && args[1] === "graphql") return emptyPullRequestRollup(prView);
  if (args.some((arg) => arg.includes("/reviews?"))) return "[]";
  if (args.some((arg) => arg.includes("/timeline?"))) return "[]";
  if (args.some((arg) => arg.includes("/pulls?state=open")))
    return JSON.stringify([
      {
        number: pullRequest.number,
        head: { sha: pullRequest.headRefOid },
        base: { sha: pullRequest.baseRefOid },
        requested_reviewers: pullRequest.requestedReviewers.map((login) => ({ login })),
      },
    ]);
  return undefined;
}

type HeldReviewRead = {
  readonly args: string;
  readonly at: number;
  readonly bound: boolean;
  readonly stalled: boolean;
};

type HeldReviewChild = { readonly pid: number; readonly parent: number };

type HeldReviewReadFixture = {
  readonly root: string;
  readonly stallScript: string;
  readonly responderScript: string;
  readonly delayedScript: string;
  readonly children: () => readonly HeldReviewChild[];
};

/**
 * A supervised read child that records its pid before stalling. Each record is
 * written to a private temp file and renamed into place, so a reader can never
 * observe a truncated record: `writeFileSync` on the final path truncates first
 * and a loaded run caught the empty intermediate file as a JSON parse error.
 */
async function heldReviewReadFixture(
  stallMs: number,
  prView = heldReviewPullRequestJson(),
): Promise<HeldReviewReadFixture> {
  const root = await mkdtemp(join(tmpdir(), "parang-held-review-read-"));
  const stallScript = join(root, "held-gh-read.ts");
  const responderScript = join(root, "gh-response.ts");
  const delayedScript = join(root, "delayed-gh-response.ts");
  await writeFile(
    delayedScript,
    [
      'import { renameSync, writeFileSync } from "node:fs";',
      "const recordDir = process.env.PARANG_HELD_RECORD_DIR;",
      "if (recordDir !== undefined && recordDir.length > 0) {",
      '  const record = recordDir + "/held-" + process.pid + ".json";',
      '  writeFileSync(record + ".tmp", JSON.stringify({ pid: process.pid, parent: process.ppid }));',
      '  renameSync(record + ".tmp", record);',
      "}",
      'const delayMs = Number(process.env.PARANG_GH_DELAY_MS ?? "0");',
      "if (Number.isFinite(delayMs) && delayMs > 0) await Bun.sleep(delayMs);",
      'process.stdout.write(process.env.PARANG_GH_STDOUT ?? "");',
      "",
    ].join("\n"),
  );
  await writeFile(
    stallScript,
    [
      'import { renameSync, writeFileSync } from "node:fs";',
      "const recordDir = process.env.PARANG_HELD_RECORD_DIR;",
      'if (recordDir === undefined) throw new Error("held read record directory is missing");',
      'const record = recordDir + "/held-" + process.pid + ".json";',
      'writeFileSync(record + ".tmp", JSON.stringify({ pid: process.pid, parent: process.ppid }));',
      'renameSync(record + ".tmp", record);',
      `await Bun.sleep(${stallMs});`,
      `process.stdout.write(${JSON.stringify(prView)});`,
      "",
    ].join("\n"),
  );
  await writeFile(responderScript, 'process.stdout.write(process.env.PARANG_GH_STDOUT ?? "");\n');
  const children = (): HeldReviewChild[] =>
    fs
      .readdirSync(root)
      .filter((entry: string) => /^held-\d+\.json$/.test(entry))
      .sort()
      .map((entry: string) => {
        const contents = readFileSync(join(root, entry), "utf8");
        try {
          return JSON.parse(contents) as HeldReviewChild;
        } catch (error) {
          throw new Error(`held read record ${entry} is unreadable: ${JSON.stringify(contents)}`, { cause: error });
        }
      });
  return { root, stallScript, responderScript, delayedScript, children };
}

function ghResponseRequest(
  request: Parameters<CommandRunner>[0],
  fixture: HeldReviewReadFixture,
  stdout: string,
): Parameters<CommandRunner>[0] {
  return {
    ...request,
    command: process.execPath,
    args: [fixture.responderScript],
    env: { ...request.env, PARANG_GH_STDOUT: stdout },
  };
}

function delayedGhResponseRequest(
  request: Parameters<CommandRunner>[0],
  fixture: HeldReviewReadFixture,
  stdout: string,
  delayMs: number,
  recordDirectory?: string,
): Parameters<CommandRunner>[0] {
  return {
    ...request,
    command: process.execPath,
    args: [fixture.delayedScript],
    env: {
      ...request.env,
      PARANG_GH_STDOUT: stdout,
      PARANG_GH_DELAY_MS: String(delayMs),
      ...(recordDirectory === undefined ? {} : { PARANG_HELD_RECORD_DIR: recordDirectory }),
    },
  };
}

function captureEndedPullRequestLogs() {
  const entries: Array<Record<string, unknown>> = [];
  const spy = spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    for (const arg of args) {
      if (typeof arg !== "string") continue;
      for (const line of arg.split("\n")) {
        if (!line.startsWith("{")) continue;
        try {
          const parsed = JSON.parse(line) as {
            readonly message?: unknown;
            readonly fields?: Record<string, unknown>;
          };
          if (parsed.message === "unable to record an ended pull request" && parsed.fields !== undefined)
            entries.push(parsed.fields);
        } catch {
          // Keep unrelated diagnostics on the same stderr sink out of the capture.
        }
      }
    }
  });
  return { entries, restore: () => spy.mockRestore() };
}

async function heldReviewChildrenGone(children: readonly HeldReviewChild[], budgetMs: number): Promise<boolean> {
  const deadline = Date.now() + budgetMs;
  for (;;) {
    if (children.every(({ pid, parent }) => !fs.existsSync(`/proc/${pid}`) && !fs.existsSync(`/proc/${parent}`)))
      return true;
    if (Date.now() >= deadline) return false;
    await Bun.sleep(10);
  }
}

test.each([
  "deadline",
  "shutdown",
] as const)("a %s abort inside the remote-state poll terminates its supervised read and releases worktree custody promptly", async (source) => {
  const root = await mkdtemp(join(tmpdir(), "parang-poll-abort-"));
  const workspaceRoot = join(root, "workspaces");
  const databasePath = join(root, "parang.sqlite");
  const database = new ParangDatabase(databasePath);
  const release = await acquireNativeFileLock(databasePath, 0);
  let fixture: HeldReviewReadFixture | undefined;
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository({ ...repository, githubHost: "github.com" });
    const sourcePath = join(root, "source");
    const remote = join(root, "remote.git");
    await mkdir(sourcePath);
    await runGit(["init", "--quiet"], sourcePath);
    await runGit(["config", "user.email", "test@example.invalid"], sourcePath);
    await runGit(["config", "user.name", "Test"], sourcePath);
    await writeFile(join(sourcePath, "review.txt"), "review fixture\n");
    await runGit(["add", "."], sourcePath);
    await runGit(["commit", "--quiet", "-m", "review fixture"], sourcePath);
    const exactHead = await runGit(["rev-parse", "HEAD"], sourcePath);
    await runGit(["clone", "--bare", "--quiet", sourcePath, remote], root);
    const exactView = heldReviewPullRequestJson({ headRefOid: exactHead, baseRefOid: exactHead });
    fixture = await heldReviewReadFixture(REVIEW_CUSTODY_HELD_READ_MS, exactView);
    const held = fixture;
    const exactPullRequest = { ...pullRequest, headRefOid: exactHead, baseRefOid: exactHead };
    const description = createDescriptionObservationV1({
      title: exactPullRequest.title,
      body: exactPullRequest.body,
    });
    repositories.insertOrGetReviewDescriptionSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: exactHead,
      baseSha: exactHead,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      projection: description.projection,
    });
    repositories.recordCiSnapshot(repository.id, 7, exactHead, "PASSED");
    expect(
      repositories.enqueueReviewForPassedHead(
        repository.id,
        7,
        exactHead,
        { ...reviewJob(description), baseSha: exactHead, requestEpoch: new Date().toISOString() },
        undefined,
        true,
        0,
        "manual",
      ),
    ).not.toBeNull();
    const job = repositories.claimNextReviewJob();
    expect(job).not.toBeNull();
    let sessionStarted = false;
    let abortedAt: number | undefined;
    const reads: HeldReviewRead[] = [];
    const prepare = (request: Parameters<CommandRunner>[0]): Parameters<CommandRunner>[0] => {
      if (request.command !== "gh") {
        if (request.args[0] === "remote" && request.args[1] === "add")
          return { ...request, args: [...request.args.slice(0, 3), remote] };
        return request;
      }
      const stalled = sessionStarted && request.args[0] === "pr" && request.args[1] === "view";
      reads.push({ args: request.args.join(" "), at: Date.now(), bound: request.signal !== undefined, stalled });
      if (stalled && abortedAt === undefined)
        request.signal?.addEventListener(
          "abort",
          () => {
            abortedAt = Date.now();
          },
          { once: true },
        );
      if (stalled)
        return {
          ...request,
          command: process.execPath,
          args: [held.stallScript],
          env: { ...request.env, PARANG_HELD_RECORD_DIR: held.root },
        };
      const response = cannedHeldReadResponse(request.args, exactView);
      if (response === undefined) throw new Error(`unexpected gh invocation: ${request.args.join(" ")}`);
      return {
        ...request,
        command: process.execPath,
        args: [held.responderScript],
        env: { ...request.env, PARANG_GH_STDOUT: response },
      };
    };
    const runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} } },
      repositories,
      runner: createSupervisedCommandRunner(release.fd, prepare),
      executionDatabasePath: databasePath,
      environment: {
        PARANG_GITHUB_USER_TOKEN: "token",
        PARANG_WORKSPACE_ROOT: workspaceRoot,
        PARANG_GJC_AGENT_DIR: join(root, "agent"),
        PATH: process.env.PATH,
      },
      seams: {
        reviewSessionTimeoutMs: 300,
        remoteObservationIntervalMs: 60_000,
        runReviewSession: async ({ signal }) => {
          sessionStarted = true;
          return await new Promise<never>((_resolve, reject) => {
            const abort = (): void => reject(signal!.reason);
            if (signal!.aborted) abort();
            else signal!.addEventListener("abort", abort, { once: true });
          });
        },
      },
    });
    const startedAt = Date.now();
    const pending = runtime.executeReview(job!);
    if (source === "shutdown") {
      const childDeadline = Date.now() + 5_000;
      while (held.children().length === 0 && Date.now() < childDeadline) await Bun.sleep(5);
      abortedAt = Date.now();
      runtime.stopReviewRuntime!();
      await expect(pending).rejects.toThrow("review worker shutdown");
    } else {
      const execution = await pending;
      expect(execution.completion).toMatchObject({ code: "review_session_stale", retry: "defer" });
    }
    const settledAt = Date.now();
    const elapsed = settledAt - startedAt;
    const settledAfterAbort = abortedAt === undefined ? -1 : settledAt - abortedAt;
    const children = held.children();
    const terminated = children.length > 0 && (await heldReviewChildrenGone(children, 1_500));
    const afterAbort = reads.filter((read) => abortedAt !== undefined && read.at >= abortedAt);
    const checkoutName = controllerWorktreeName({
      repository: { owner: repository.owner, name: repository.name },
      pullRequestNumber: 7,
      attemptId: job!.claimToken!,
    });
    expect({
      settledAfterAbortUnderBound: settledAfterAbort >= 0 && settledAfterAbort < 2_500,
      elapsedUnderStall: elapsed < REVIEW_CUSTODY_HELD_READ_MS,
      custody: database.sqlite.query<{ state: string }, []>("SELECT state FROM controller_worktree_custody_v1").all(),
      worktreeGone: !fs.existsSync(join(workspaceRoot, checkoutName)),
      terminated,
      stalled: reads.filter((read) => read.stalled).length,
      boundStalled: reads.filter((read) => read.stalled && read.bound).length,
      afterAbort: afterAbort.length,
      unboundAfterAbort: afterAbort.filter((read) => !read.bound).length,
    }).toEqual({
      settledAfterAbortUnderBound: true,
      elapsedUnderStall: true,
      custody: [{ state: "RECLAIMED" }],
      worktreeGone: true,
      terminated: true,
      stalled: source === "deadline" ? 2 : 1,
      boundStalled: source === "deadline" ? 2 : 1,
      afterAbort: source === "deadline" ? 1 : 0,
      unboundAfterAbort: 0,
    });
  } finally {
    for (const { pid, parent } of fixture?.children() ?? []) {
      for (const candidate of [pid, parent]) {
        try {
          if (fs.existsSync(`/proc/${candidate}`)) process.kill(candidate, "SIGKILL");
        } catch {}
      }
    }
    database.close();
    release();
    if (fixture !== undefined) await rm(fixture.root, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

test("a deadline inside the post-analysis confirmation read terminates its supervised read and starts no follow-on read", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-confirm-abort-"));
  const release = await acquireNativeFileLock(join(root, "worker.lock"), 0);
  const database = new ParangDatabase(":memory:");
  const fixture = await heldReviewReadFixture(REVIEW_HELD_READ_MS);
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const job = admitNativeJob(repositories);
    let sessionStarted = false;
    let abortedAt: number | undefined;
    const reads: HeldReviewRead[] = [];
    const prepare = (request: Parameters<CommandRunner>[0]): Parameters<CommandRunner>[0] => {
      const stalled =
        sessionStarted && request.command === "gh" && request.args[0] === "pr" && request.args[1] === "view";
      if (request.command === "gh") {
        reads.push({ args: request.args.join(" "), at: Date.now(), bound: request.signal !== undefined, stalled });
        if (stalled && abortedAt === undefined)
          request.signal?.addEventListener(
            "abort",
            () => {
              abortedAt = Date.now();
            },
            { once: true },
          );
      }
      if (stalled)
        return {
          ...request,
          command: process.execPath,
          args: [fixture.stallScript],
          env: { ...request.env, PARANG_HELD_RECORD_DIR: fixture.root },
        };
      const response = cannedHeldReadResponse(request.args, heldReviewPullRequestJson());
      if (response === undefined) throw new Error(`unexpected gh invocation: ${request.args.join(" ")}`);
      return {
        ...request,
        command: process.execPath,
        args: [fixture.responderScript],
        env: { ...request.env, PARANG_GH_STDOUT: response },
      };
    };
    let cleaned = false;
    const runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} } },
      repositories,
      runner: createSupervisedCommandRunner(release.fd, prepare),
      environment: {
        PARANG_GITHUB_USER_TOKEN: "token",
        PARANG_WORKSPACE_ROOT: join(root, "workspaces"),
        PARANG_GJC_AGENT_DIR: join(root, "agent"),
        PATH: process.env.PATH,
      },
      seams: {
        reviewSessionTimeoutMs: 300,
        remoteObservationIntervalMs: 60_000,
        createWorktree: async () => ({
          path: "/reviews/pr7",
          mergeBaseSha: baseSha,
          cleanup: async () => {
            cleaned = true;
          },
        }),
        runReviewSession: async () => {
          sessionStarted = true;
          return { stdout: analysisOutput(), stderr: "" };
        },
      },
    });
    const startedAt = Date.now();
    const execution = await runtime.executeReview(job);
    const settledAt = Date.now();
    const elapsed = settledAt - startedAt;
    const settledAfterAbort = abortedAt === undefined ? -1 : settledAt - abortedAt;
    expect(execution.completion).toMatchObject({ code: "review_session_stale", retry: "defer" });
    const children = fixture.children();
    const terminated = children.length > 0 && (await heldReviewChildrenGone(children, 1_500));
    const afterAbort = reads.filter((read) => abortedAt !== undefined && read.at >= abortedAt);
    expect({
      settledAfterAbortUnderBound: settledAfterAbort >= 0 && settledAfterAbort < 1_200,
      elapsedUnderStall: elapsed < REVIEW_HELD_READ_MS,
      stalled: reads.filter((read) => read.stalled).length,
      boundStalled: reads.filter((read) => read.stalled && read.bound).length,
      terminated,
      afterAbort: afterAbort.length,
      unboundAfterAbort: afterAbort.filter((read) => !read.bound).length,
      cleaned,
      reservations: database.sqlite.query("SELECT COUNT(*) AS count FROM action_reservations").get(),
    }).toEqual({
      settledAfterAbortUnderBound: true,
      elapsedUnderStall: true,
      stalled: 2,
      boundStalled: 2,
      terminated: true,
      afterAbort: 0,
      unboundAfterAbort: 0,
      cleaned: true,
      reservations: { count: 0 },
    });
  } finally {
    for (const { pid, parent } of fixture.children()) {
      for (const candidate of [pid, parent]) {
        try {
          if (fs.existsSync(`/proc/${candidate}`)) process.kill(candidate, "SIGKILL");
        } catch {}
      }
    }
    database.close();
    release();
    await rm(fixture.root, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);

// The post-deadline closure probe is the one review read deliberately exempt
// from the review abort: the deadline already fired that signal, so binding the
// probe to it would make every closure observation fail before it starts.
// Instead the probe keeps its own signal (worker shutdown plus a hard budget)
// and still goes through the review gateway. This observes that exact read at
// the supervised runner, on the production path: no gateway seam is injected,
// so the probe's request is the one the real gateway hands its bound runner.
test("the post-deadline closure probe starts live and through the review gateway", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-closure-probe-"));
  const release = await acquireNativeFileLock(join(root, "worker.lock"), 0);
  const database = new ParangDatabase(":memory:");
  const fixture = await heldReviewReadFixture(REVIEW_HELD_READ_MS);
  const openView = heldReviewPullRequestJson();
  const closedView = JSON.stringify({ ...JSON.parse(openView), state: "CLOSED" });
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const job = admitNativeJob(repositories);
    let reviewAbortedAt: number | undefined;
    let reviewSignal: AbortSignal | undefined;
    const reads: {
      readonly args: string;
      readonly at: number;
      readonly bound: boolean;
      readonly live: boolean;
      readonly reviewSignal: boolean;
    }[] = [];
    const prepare = (request: Parameters<CommandRunner>[0]): Parameters<CommandRunner>[0] => {
      if (request.command !== "gh") return request;
      const isPullRequestView = request.args[0] === "pr" && request.args[1] === "view";
      const probe = isPullRequestView && reviewAbortedAt !== undefined && Date.now() >= reviewAbortedAt;
      reads.push({
        args: request.args.join(" "),
        at: Date.now(),
        bound: request.signal !== undefined,
        live: request.signal !== undefined && !request.signal.aborted,
        reviewSignal: request.signal !== undefined && request.signal === reviewSignal,
      });
      const response = probe ? closedView : cannedHeldReadResponse(request.args, openView);
      if (response === undefined) throw new Error(`unexpected gh invocation: ${request.args.join(" ")}`);
      return {
        ...request,
        command: process.execPath,
        args: [fixture.responderScript],
        env: { ...request.env, PARANG_GH_STDOUT: response },
      };
    };
    const runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} } },
      repositories,
      runner: createSupervisedCommandRunner(release.fd, prepare),
      environment: {
        PARANG_GITHUB_USER_TOKEN: "token",
        PARANG_WORKSPACE_ROOT: join(root, "workspaces"),
        PARANG_GJC_AGENT_DIR: join(root, "agent"),
        PATH: process.env.PATH,
      },
      seams: {
        reviewSessionTimeoutMs: 300,
        remoteObservationIntervalMs: 60_000,
        createWorktree: async () => ({ path: "/reviews/pr7", mergeBaseSha: baseSha, cleanup: async () => {} }),
        runReviewSession: async ({ signal }) => {
          reviewSignal = signal;
          return await new Promise<never>((_resolve, reject) => {
            const abort = (): void => reject(signal!.reason);
            signal!.addEventListener(
              "abort",
              () => {
                reviewAbortedAt = Date.now();
              },
              { once: true },
            );
            if (signal!.aborted) abort();
            else signal!.addEventListener("abort", abort, { once: true });
          });
        },
      },
    });
    const execution = await runtime.executeReview(job);
    // Only the closure probe is allowed past the review abort, so the reads
    // recorded after it are exactly that read - asserted by property, not by a
    // total read count.
    const probeReads = reads.filter((read) => reviewAbortedAt !== undefined && read.at >= reviewAbortedAt);
    expect({
      probeReads: probeReads.length,
      bound: probeReads.every((read) => read.bound),
      live: probeReads.every((read) => read.live),
      notReviewSignal: probeReads.every((read) => !read.reviewSignal),
      isPullRequestView: probeReads.every((read) => read.args.startsWith("pr view")),
      completion: execution.completion,
    }).toEqual({
      probeReads: 1,
      bound: true,
      live: true,
      notReviewSignal: true,
      isPullRequestView: true,
      completion: expect.objectContaining({ kind: "stale_request", code: "pull_request_closed" }),
    });
  } finally {
    database.close();
    release();
    await rm(fixture.root, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);

// The probe is issued by the review gateway, not a fresh gateway built for the
// one read: a 403 on this read must reach the session host gate, exactly like a
// 403 on admission or the publication preflight. A private gateway would trip
// only its own breaker and leave the worker loop claiming review jobs.
test("a 403 on the post-deadline closure probe blocks the session startup gate", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-closure-rate-limit-"));
  const release = await acquireNativeFileLock(join(root, "worker.lock"), 0);
  const database = new ParangDatabase(":memory:");
  const fixture = await heldReviewReadFixture(REVIEW_HELD_READ_MS);
  const openView = heldReviewPullRequestJson();
  const rateLimitedScript = join(root, "rate-limited-gh.ts");
  await writeFile(
    rateLimitedScript,
    'process.stderr.write("gh: API rate limit exceeded for user ID 101 (Retry-After: 60)\\n");\nprocess.exit(1);\n',
  );
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const job = admitNativeJob(repositories);
    let reviewAbortedAt: number | undefined;
    let probeReads = 0;
    const prepare = (request: Parameters<CommandRunner>[0]): Parameters<CommandRunner>[0] => {
      if (request.command !== "gh") return request;
      const isPullRequestView = request.args[0] === "pr" && request.args[1] === "view";
      // The probe, and the reset-epoch read its 403 triggers, are the only
      // invocations that answer with a rate limit.
      const rateLimited =
        (isPullRequestView && reviewAbortedAt !== undefined && Date.now() >= reviewAbortedAt) ||
        (request.args[0] === "api" && request.args[1] === "rate_limit");
      if (rateLimited && isPullRequestView) probeReads += 1;
      if (rateLimited)
        return { ...request, command: process.execPath, args: [rateLimitedScript], env: { ...request.env } };
      const response = cannedHeldReadResponse(request.args, openView);
      if (response === undefined) throw new Error(`unexpected gh invocation: ${request.args.join(" ")}`);
      return {
        ...request,
        command: process.execPath,
        args: [fixture.responderScript],
        env: { ...request.env, PARANG_GH_STDOUT: response },
      };
    };
    const runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} } },
      repositories,
      runner: createSupervisedCommandRunner(release.fd, prepare),
      environment: {
        PARANG_GITHUB_USER_TOKEN: "token",
        PARANG_WORKSPACE_ROOT: join(root, "workspaces"),
        PARANG_GJC_AGENT_DIR: join(root, "agent"),
        PATH: process.env.PATH,
      },
      seams: {
        reviewSessionTimeoutMs: 300,
        remoteObservationIntervalMs: 60_000,
        createWorktree: async () => ({ path: "/reviews/pr7", mergeBaseSha: baseSha, cleanup: async () => {} }),
        runReviewSession: async ({ signal }) => {
          return await new Promise<never>((_resolve, reject) => {
            const abort = (): void => reject(signal!.reason);
            signal!.addEventListener(
              "abort",
              () => {
                reviewAbortedAt = Date.now();
              },
              { once: true },
            );
            if (signal!.aborted) abort();
            else signal!.addEventListener("abort", abort, { once: true });
          });
        },
      },
    });
    expect(runtime.rateLimitGate?.isBlocked()).toBeFalse();
    const execution = await runtime.executeReview(job);
    expect({ probeReads, blocked: runtime.rateLimitGate?.isBlocked(), completion: execution.completion }).toEqual({
      probeReads: 1,
      blocked: true,
      completion: expect.objectContaining({ kind: "runtime_failure", code: "review_session_stale", retry: "defer" }),
    });
  } finally {
    database.close();
    release();
    await rm(fixture.root, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);

// The probe's own signal is what keeps the exemption bounded: it carries the
// worker shutdown abort and a hard budget. Stalling the probe as a real
// supervised child proves the in-flight read is terminated by each: worker
// shutdown cancels it with the shutdown reason, and the budget alone ends a
// read that would otherwise sleep for the whole stall.
for (const scenario of ["budget", "shutdown"] as const) {
  test(`the post-deadline closure probe is terminated by ${scenario === "budget" ? "its own budget" : "worker shutdown"}`, async () => {
    const root = await mkdtemp(join(tmpdir(), `parang-closure-${scenario}-`));
    const release = await acquireNativeFileLock(join(root, "worker.lock"), 0);
    const database = new ParangDatabase(":memory:");
    const fixture = await heldReviewReadFixture(REVIEW_HELD_READ_MS);
    try {
      const repositories = new Repositories(database);
      markLocalReady(repositories);
      const job = admitNativeJob(repositories);
      let reviewAbortedAt: number | undefined;
      let probeSignal: AbortSignal | undefined;
      let probeStartedAt: number | undefined;
      const prepare = (request: Parameters<CommandRunner>[0]): Parameters<CommandRunner>[0] => {
        if (request.command !== "gh") return request;
        const isPullRequestView = request.args[0] === "pr" && request.args[1] === "view";
        const probe = isPullRequestView && reviewAbortedAt !== undefined && Date.now() >= reviewAbortedAt;
        if (probe) {
          probeSignal = request.signal;
          probeStartedAt = Date.now();
          return {
            ...request,
            command: process.execPath,
            args: [fixture.stallScript],
            env: { ...request.env, PARANG_HELD_RECORD_DIR: fixture.root },
          };
        }
        const response = cannedHeldReadResponse(request.args, heldReviewPullRequestJson());
        if (response === undefined) throw new Error(`unexpected gh invocation: ${request.args.join(" ")}`);
        return {
          ...request,
          command: process.execPath,
          args: [fixture.responderScript],
          env: { ...request.env, PARANG_GH_STDOUT: response },
        };
      };
      const runtime = await createProductionReviewWorkerRuntime({
        config: { providers: { github: {} } },
        repositories,
        runner: createSupervisedCommandRunner(release.fd, prepare),
        environment: {
          PARANG_GITHUB_USER_TOKEN: "token",
          PARANG_WORKSPACE_ROOT: join(root, "workspaces"),
          PARANG_GJC_AGENT_DIR: join(root, "agent"),
          PATH: process.env.PATH,
        },
        seams: {
          reviewSessionTimeoutMs: 300,
          remoteObservationIntervalMs: 60_000,
          createWorktree: async () => ({ path: "/reviews/pr7", mergeBaseSha: baseSha, cleanup: async () => {} }),
          runReviewSession: async ({ signal }) => {
            return await new Promise<never>((_resolve, reject) => {
              const abort = (): void => reject(signal!.reason);
              signal!.addEventListener(
                "abort",
                () => {
                  reviewAbortedAt = Date.now();
                },
                { once: true },
              );
              if (signal!.aborted) abort();
              else signal!.addEventListener("abort", abort, { once: true });
            });
          },
        },
      });
      const pending = runtime.executeReview(job);
      // Only the probe stalls, and its pid record is written before it sleeps,
      // so its appearance proves the probe's read is in flight on its signal.
      const childDeadline = Date.now() + 10_000;
      while (fixture.children().length === 0 && Date.now() < childDeadline) await Bun.sleep(5);
      const children = fixture.children();
      const probeLiveAtStart = probeSignal !== undefined && !probeSignal.aborted;
      if (scenario === "shutdown") runtime.abortReviewJob!(job.claimToken!, "closure probe shutdown");
      const outcome = await Promise.race([
        pending.then((execution) => ({ settled: "resolved" as const, completion: execution.completion })),
        Bun.sleep(3_000).then(() => ({ settled: "hung" as const, completion: undefined })),
      ]);
      const settledAt = Date.now();
      const abortedName = probeSignal?.aborted ? probeSignal.reason.name : "none";
      expect({
        probeReadObserved: probeSignal !== undefined,
        probeLiveAtStart,
        abortedName,
        bounded: probeStartedAt !== undefined && settledAt - probeStartedAt < 2_500,
        terminated: children.length > 0 && (await heldReviewChildrenGone(children, 1_500)),
        settled: outcome.settled,
        completion: outcome.completion?.kind,
        code: outcome.completion?.code,
      }).toEqual({
        probeReadObserved: true,
        probeLiveAtStart: true,
        abortedName: scenario === "shutdown" ? "AbortError" : "TimeoutError",
        bounded: true,
        terminated: true,
        settled: "resolved",
        completion: "runtime_failure",
        code: "review_session_stale",
      });
    } finally {
      for (const { pid, parent } of fixture.children()) {
        for (const candidate of [pid, parent]) {
          try {
            if (fs.existsSync(`/proc/${candidate}`)) process.kill(candidate, "SIGKILL");
          } catch {}
        }
      }
      database.close();
      release();
      await rm(fixture.root, { recursive: true, force: true });
      await rm(root, { recursive: true, force: true });
    }
  }, 15_000);
}

async function terminalClosureRuntime(input: {
  readonly root: string;
  readonly releaseFd: number;
  readonly repositories: Repositories;
  readonly prepare: (request: Parameters<CommandRunner>[0]) => Parameters<CommandRunner>[0];
  readonly reviewSessionTimeoutMs: number;
  readonly remoteObservationIntervalMs?: number;
  readonly onSession?: (signal: AbortSignal | undefined) => void;
  readonly onAborted?: () => void;
}) {
  return await createProductionReviewWorkerRuntime({
    config: { providers: { github: {} } },
    repositories: input.repositories,
    runner: createSupervisedCommandRunner(input.releaseFd, input.prepare),
    environment: {
      PARANG_GITHUB_USER_TOKEN: "token",
      PARANG_WORKSPACE_ROOT: join(input.root, "workspaces"),
      PARANG_GJC_AGENT_DIR: join(input.root, "agent"),
      PATH: process.env.PATH,
    },
    seams: {
      reviewSessionTimeoutMs: input.reviewSessionTimeoutMs,
      remoteObservationIntervalMs: input.remoteObservationIntervalMs ?? 60_000,
      createWorktree: async () => ({ path: "/reviews/pr7", mergeBaseSha: baseSha, cleanup: async () => {} }),
      runReviewSession: async ({ signal }) => {
        input.onSession?.(signal);
        return await new Promise<never>((_resolve, reject) => {
          const onAbort = (): void => {
            input.onAborted?.();
            reject(signal!.reason);
          };
          if (signal!.aborted) onAbort();
          else signal!.addEventListener("abort", onAbort, { once: true });
        });
      },
    },
  });
}

// The closure probe decides that the pull request ended; the MERGED snapshot
// read after it is a separate bounded operation. Delaying the reviews read past
// the 500 ms closure-probe budget proves the snapshot does not share that budget
// and no ended-pull-request TimeoutError is logged.
test("a closure-observed MERGED snapshot is recorded when the reviews read outlasts the closure probe budget", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-terminal-merged-reviews-"));
  const release = await acquireNativeFileLock(join(root, "worker.lock"), 0);
  const database = new ParangDatabase(":memory:");
  const fixture = await heldReviewReadFixture(REVIEW_HELD_READ_MS);
  const openView = heldReviewPullRequestJson();
  const mergedView = heldReviewPullRequestJson({ state: "MERGED" });
  const logs = captureEndedPullRequestLogs();
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const job = admitNativeJob(repositories);
    let sessionStarted = false;
    let reviewAbortedAt: number | undefined;
    const prepare = (request: Parameters<CommandRunner>[0]): Parameters<CommandRunner>[0] => {
      if (request.command !== "gh") return request;
      const args = request.args;
      const isPullRequestView = args[0] === "pr" && args[1] === "view";
      const isReviews = args[0] === "api" && args.some((arg) => arg.includes("/reviews?"));
      if (isPullRequestView && sessionStarted) return ghResponseRequest(request, fixture, mergedView);
      if (isReviews && reviewAbortedAt !== undefined) return delayedGhResponseRequest(request, fixture, "[]", 600);
      const response = cannedHeldReadResponse(args, openView);
      if (response === undefined) throw new Error(`unexpected gh invocation: ${args.join(" ")}`);
      return ghResponseRequest(request, fixture, response);
    };
    const runtime = await terminalClosureRuntime({
      root,
      releaseFd: release.fd,
      repositories,
      prepare,
      reviewSessionTimeoutMs: 5_000,
      onSession: () => {
        sessionStarted = true;
      },
      onAborted: () => {
        reviewAbortedAt = Date.now();
      },
    });
    const execution = await runtime.executeReview(job);
    expect({
      completion: execution.completion,
      snapshots: database.sqlite
        .query(
          "SELECT head_sha, status, review_state, stale_reason, submitted_at FROM completed_review_snapshots WHERE repository_id = ? AND pull_request_number = ? ORDER BY rowid DESC",
        )
        .all(repository.id, pullRequest.number),
      endedErrors: logs.entries,
    }).toEqual({
      completion: expect.objectContaining({ kind: "stale_request", code: "pull_request_closed", retry: "none" }),
      snapshots: [
        { head_sha: headSha, status: "STALE", review_state: null, stale_reason: "merged", submitted_at: null },
      ],
      endedErrors: [],
    });
  } finally {
    logs.restore();
    for (const { pid, parent } of fixture.children()) {
      for (const candidate of [pid, parent]) {
        try {
          if (fs.existsSync(`/proc/${candidate}`)) process.kill(candidate, "SIGKILL");
        } catch {}
      }
    }
    database.close();
    release();
    await rm(fixture.root, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);

// The timeout branch first rechecks closure with `gh pr view`. That read is
// allowed to consume most of its own 500 ms closure-probe budget; the MERGED
// snapshot read that follows still needs a fresh separate budget.
test("a timeout-branch MERGED snapshot is recorded after pr view consumes most of the closure probe budget", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-terminal-timeout-merged-"));
  const release = await acquireNativeFileLock(join(root, "worker.lock"), 0);
  const database = new ParangDatabase(":memory:");
  const fixture = await heldReviewReadFixture(REVIEW_HELD_READ_MS);
  const openView = heldReviewPullRequestJson();
  const mergedView = heldReviewPullRequestJson({ state: "MERGED" });
  const logs = captureEndedPullRequestLogs();
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const job = admitNativeJob(repositories);
    let reviewAbortedAt: number | undefined;
    let terminalRecheck = false;
    const prepare = (request: Parameters<CommandRunner>[0]): Parameters<CommandRunner>[0] => {
      if (request.command !== "gh") return request;
      const args = request.args;
      const isPullRequestView = args[0] === "pr" && args[1] === "view";
      const isReviews = args[0] === "api" && args.some((arg) => arg.includes("/reviews?"));
      const afterAbort = reviewAbortedAt !== undefined && Date.now() >= reviewAbortedAt;
      if (isPullRequestView && afterAbort) {
        terminalRecheck = true;
        return delayedGhResponseRequest(request, fixture, mergedView, 250);
      }
      if (isReviews && afterAbort) return delayedGhResponseRequest(request, fixture, "[]", 300);
      const response = cannedHeldReadResponse(args, openView);
      if (response === undefined) throw new Error(`unexpected gh invocation: ${args.join(" ")}`);
      return ghResponseRequest(request, fixture, response);
    };
    const runtime = await terminalClosureRuntime({
      root,
      releaseFd: release.fd,
      repositories,
      prepare,
      reviewSessionTimeoutMs: 300,
      remoteObservationIntervalMs: 60_000,
      onAborted: () => {
        reviewAbortedAt = Date.now();
      },
    });
    const execution = await runtime.executeReview(job);
    expect({
      terminalRecheck,
      completion: execution.completion,
      snapshots: database.sqlite
        .query(
          "SELECT head_sha, status, review_state, stale_reason, submitted_at FROM completed_review_snapshots WHERE repository_id = ? AND pull_request_number = ? ORDER BY rowid DESC",
        )
        .all(repository.id, pullRequest.number),
      endedErrors: logs.entries,
    }).toEqual({
      terminalRecheck: true,
      completion: expect.objectContaining({ kind: "stale_request", code: "pull_request_closed", retry: "none" }),
      snapshots: [
        { head_sha: headSha, status: "STALE", review_state: null, stale_reason: "merged", submitted_at: null },
      ],
      endedErrors: [],
    });
  } finally {
    logs.restore();
    for (const { pid, parent } of fixture.children()) {
      for (const candidate of [pid, parent]) {
        try {
          if (fs.existsSync(`/proc/${candidate}`)) process.kill(candidate, "SIGKILL");
        } catch {}
      }
    }
    database.close();
    release();
    await rm(fixture.root, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);

// A MERGED snapshot whose viewer verdict is CHANGES_REQUESTED reads reviews and
// then the commit history sequentially. The combined path must fit the separate
// snapshot budget instead of being cancelled by the closure probe's 500 ms.
test("a MERGED CHANGES_REQUESTED snapshot is recorded after its sequential reviews and commit reads", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-terminal-merged-commits-"));
  const release = await acquireNativeFileLock(join(root, "worker.lock"), 0);
  const database = new ParangDatabase(":memory:");
  const fixture = await heldReviewReadFixture(REVIEW_HELD_READ_MS);
  const openView = heldReviewPullRequestJson();
  const mergedView = heldReviewPullRequestJson({ state: "MERGED" });
  const reviewSubmittedAt = "2026-12-18T08:00:00.000Z";
  const changesReviews = JSON.stringify([
    [
      {
        id: 12345,
        user: { login: "reviewer" },
        state: "CHANGES_REQUESTED",
        commit_id: headSha,
        submitted_at: reviewSubmittedAt,
      },
    ],
  ]);
  const pullDetail = JSON.stringify({ number: pullRequest.number, commits: 1 });
  const commitList = JSON.stringify([[{ sha: headSha, commit: { message: "final" } }]]);
  const logs = captureEndedPullRequestLogs();
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const job = admitNativeJob(repositories);
    let sessionStarted = false;
    let reviewAbortedAt: number | undefined;
    let commitShaReads = 0;
    const prepare = (request: Parameters<CommandRunner>[0]): Parameters<CommandRunner>[0] => {
      if (request.command !== "gh") return request;
      const args = request.args;
      const isPullRequestView = args[0] === "pr" && args[1] === "view";
      const isReviews = args[0] === "api" && args.some((arg) => arg.includes("/reviews?"));
      const isPullDetail =
        args[0] === "api" && args[1] === `repos/${repository.owner}/${repository.name}/pulls/${pullRequest.number}`;
      const isCommits = args[0] === "api" && args.some((arg) => arg.includes("/commits?"));
      if (isPullRequestView && sessionStarted) return ghResponseRequest(request, fixture, mergedView);
      if (reviewAbortedAt !== undefined) {
        if (isReviews) return delayedGhResponseRequest(request, fixture, changesReviews, 180);
        if (isPullDetail) return delayedGhResponseRequest(request, fixture, pullDetail, 180);
        if (isCommits) {
          commitShaReads += 1;
          return delayedGhResponseRequest(request, fixture, commitList, 180);
        }
      }
      const response = cannedHeldReadResponse(args, openView);
      if (response === undefined) throw new Error(`unexpected gh invocation: ${args.join(" ")}`);
      return ghResponseRequest(request, fixture, response);
    };
    const runtime = await terminalClosureRuntime({
      root,
      releaseFd: release.fd,
      repositories,
      prepare,
      reviewSessionTimeoutMs: 5_000,
      onSession: () => {
        sessionStarted = true;
      },
      onAborted: () => {
        reviewAbortedAt = Date.now();
      },
    });
    const execution = await runtime.executeReview(job);
    expect({
      commitShaReads,
      completion: execution.completion,
      snapshots: database.sqlite
        .query(
          "SELECT head_sha, status, review_state, stale_reason, submitted_at FROM completed_review_snapshots WHERE repository_id = ? AND pull_request_number = ? ORDER BY rowid DESC",
        )
        .all(repository.id, pullRequest.number),
      endedErrors: logs.entries,
    }).toEqual({
      commitShaReads: 1,
      completion: expect.objectContaining({ kind: "stale_request", code: "pull_request_closed", retry: "none" }),
      snapshots: [
        {
          head_sha: headSha,
          status: "MERGED",
          review_state: "CHANGES_REQUESTED",
          stale_reason: null,
          submitted_at: reviewSubmittedAt,
        },
      ],
      endedErrors: [],
    });
  } finally {
    logs.restore();
    for (const { pid, parent } of fixture.children()) {
      for (const candidate of [pid, parent]) {
        try {
          if (fs.existsSync(`/proc/${candidate}`)) process.kill(candidate, "SIGKILL");
        } catch {}
      }
    }
    database.close();
    release();
    await rm(fixture.root, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);

// The CLOSED path has no verdict or commit history to observe: it stays
// STALE/closed and issues no reviews or commit reads after termination.
test("a CLOSED terminal pull request records STALE closed without reviews or commit reads", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-terminal-closed-"));
  const release = await acquireNativeFileLock(join(root, "worker.lock"), 0);
  const database = new ParangDatabase(":memory:");
  const fixture = await heldReviewReadFixture(REVIEW_HELD_READ_MS);
  const openView = heldReviewPullRequestJson();
  const closedView = heldReviewPullRequestJson({ state: "CLOSED" });
  const logs = captureEndedPullRequestLogs();
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const job = admitNativeJob(repositories);
    let sessionStarted = false;
    let reviewAbortedAt: number | undefined;
    const terminalReads: string[] = [];
    const prepare = (request: Parameters<CommandRunner>[0]): Parameters<CommandRunner>[0] => {
      if (request.command !== "gh") return request;
      const args = request.args;
      const isPullRequestView = args[0] === "pr" && args[1] === "view";
      if (isPullRequestView && sessionStarted) return ghResponseRequest(request, fixture, closedView);
      if (reviewAbortedAt !== undefined && Date.now() >= reviewAbortedAt) terminalReads.push(args.join(" "));
      const response = cannedHeldReadResponse(args, openView);
      if (response === undefined) throw new Error(`unexpected gh invocation: ${args.join(" ")}`);
      return ghResponseRequest(request, fixture, response);
    };
    const runtime = await terminalClosureRuntime({
      root,
      releaseFd: release.fd,
      repositories,
      prepare,
      reviewSessionTimeoutMs: 5_000,
      onSession: () => {
        sessionStarted = true;
      },
      onAborted: () => {
        reviewAbortedAt = Date.now();
      },
    });
    const execution = await runtime.executeReview(job);
    expect({
      terminalReads,
      completion: execution.completion,
      snapshots: database.sqlite
        .query(
          "SELECT head_sha, status, review_state, stale_reason, submitted_at FROM completed_review_snapshots WHERE repository_id = ? AND pull_request_number = ? ORDER BY rowid DESC",
        )
        .all(repository.id, pullRequest.number),
      endedErrors: logs.entries,
    }).toEqual({
      terminalReads: [],
      completion: expect.objectContaining({ kind: "stale_request", code: "pull_request_closed", retry: "none" }),
      snapshots: [
        { head_sha: headSha, status: "STALE", review_state: null, stale_reason: "closed", submitted_at: null },
      ],
      endedErrors: [],
    });
  } finally {
    logs.restore();
    for (const { pid, parent } of fixture.children()) {
      for (const candidate of [pid, parent]) {
        try {
          if (fs.existsSync(`/proc/${candidate}`)) process.kill(candidate, "SIGKILL");
        } catch {}
      }
    }
    database.close();
    release();
    await rm(fixture.root, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);

// The separate snapshot budget still carries the worker shutdown signal: a
// shutdown during the MERGED reviews read terminates the child promptly and
// records no snapshot, and no read starts after the abort.
test("worker shutdown during the MERGED snapshot read terminates it and records no snapshot", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-terminal-merged-shutdown-"));
  const release = await acquireNativeFileLock(join(root, "worker.lock"), 0);
  const database = new ParangDatabase(":memory:");
  const fixture = await heldReviewReadFixture(REVIEW_HELD_READ_MS);
  const openView = heldReviewPullRequestJson();
  const mergedView = heldReviewPullRequestJson({ state: "MERGED" });
  const logs = captureEndedPullRequestLogs();
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const job = admitNativeJob(repositories);
    let sessionStarted = false;
    let reviewAbortedAt: number | undefined;
    let probeSignal: AbortSignal | undefined;
    let probeStartedAt: number | undefined;
    const reads: Array<{ readonly args: string; readonly at: number }> = [];
    const prepare = (request: Parameters<CommandRunner>[0]): Parameters<CommandRunner>[0] => {
      if (request.command !== "gh") return request;
      const args = request.args;
      reads.push({ args: args.join(" "), at: Date.now() });
      const isPullRequestView = args[0] === "pr" && args[1] === "view";
      const isReviews = args[0] === "api" && args.some((arg) => arg.includes("/reviews?"));
      if (isPullRequestView && sessionStarted) return ghResponseRequest(request, fixture, mergedView);
      if (isReviews && reviewAbortedAt !== undefined) {
        probeSignal = request.signal;
        probeStartedAt = Date.now();
        return {
          ...request,
          command: process.execPath,
          args: [fixture.stallScript],
          env: { ...request.env, PARANG_HELD_RECORD_DIR: fixture.root },
        };
      }
      const response = cannedHeldReadResponse(args, openView);
      if (response === undefined) throw new Error(`unexpected gh invocation: ${args.join(" ")}`);
      return ghResponseRequest(request, fixture, response);
    };
    const runtime = await terminalClosureRuntime({
      root,
      releaseFd: release.fd,
      repositories,
      prepare,
      reviewSessionTimeoutMs: 5_000,
      onSession: () => {
        sessionStarted = true;
      },
      onAborted: () => {
        reviewAbortedAt = Date.now();
      },
    });
    const pending = runtime.executeReview(job);
    const childDeadline = Date.now() + 5_000;
    while (fixture.children().length === 0 && Date.now() < childDeadline) await Bun.sleep(5);
    const children = fixture.children();
    const probeLiveAtStart = probeSignal !== undefined && !probeSignal.aborted;
    const abortAt = Date.now();
    runtime.abortReviewJob!(job.claimToken!, "terminal snapshot shutdown");
    const outcome = await Promise.race([
      pending.then(
        (execution) => ({ settled: "resolved" as const, completion: execution.completion }),
        (error: unknown) => ({
          settled: "rejected" as const,
          completion: undefined,
          error: error instanceof Error ? error.message : String(error),
        }),
      ),
      Bun.sleep(3_000).then(() => ({ settled: "hung" as const, completion: undefined })),
    ]);
    const settledAt = Date.now();
    const abortedName = probeSignal?.aborted ? probeSignal.reason.name : "none";
    expect({
      probeReadObserved: probeSignal !== undefined,
      probeLiveAtStart,
      abortedName,
      bounded: probeStartedAt !== undefined && settledAt - probeStartedAt < 2_500,
      terminated: children.length > 0 && (await heldReviewChildrenGone(children, 1_500)),
      settled: outcome.settled,
      completion: outcome.completion?.kind,
      code: outcome.completion?.code,
      afterAbort: reads.filter((read) => read.at >= abortAt).length,
      snapshots: database.sqlite
        .query(
          "SELECT head_sha, status, review_state, stale_reason, submitted_at FROM completed_review_snapshots WHERE repository_id = ? AND pull_request_number = ? ORDER BY rowid DESC",
        )
        .all(repository.id, pullRequest.number),
    }).toEqual({
      probeReadObserved: true,
      probeLiveAtStart: true,
      abortedName: "AbortError",
      bounded: true,
      terminated: true,
      settled: "resolved",
      completion: "stale_request",
      code: "pull_request_closed",
      afterAbort: 0,
      snapshots: [],
    });
  } finally {
    logs.restore();
    for (const { pid, parent } of fixture.children()) {
      for (const candidate of [pid, parent]) {
        try {
          if (fs.existsSync(`/proc/${candidate}`)) process.kill(candidate, "SIGKILL");
        } catch {}
      }
    }
    database.close();
    release();
    await rm(fixture.root, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);

// A failed immediate write leaves a non-manual pull_request_closed job as the
// only discovery seed. Terminal discovery must still observe that ended pull
// request when no prior RESOLVED snapshot exists.
test.each([
  "assignment",
  "auto_self",
] as const)("terminal discovery recovers a non-manual CANCELLED pull_request_closed job (%s) with no prior snapshot", async (requestAuthority) => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const configured = { ...repository, githubHost: "github.com" };
    const job = admitNativeJob(repositories, configured);
    database.sqlite.query("UPDATE review_jobs SET request_authority = ? WHERE id = ?").run(requestAuthority, job.id);
    const detail = { phase: "controller", code: "pull_request_closed" };
    repositories.cancelReviewJob(job.id, job.claimToken!, "pull_request_closed", detail, {
      kind: "stale_request",
      code: "pull_request_closed",
      detail,
      retry: "none",
      phase: "controller",
    });
    expect(
      database.sqlite
        .query("SELECT state, completion_code, request_authority FROM review_jobs WHERE id = ?")
        .get(job.id),
    ).toMatchObject({
      state: "CANCELLED",
      completion_code: "pull_request_closed",
      request_authority: requestAuthority,
    });
    expect(database.sqlite.query("SELECT COUNT(*) AS count FROM completed_review_snapshots").get()).toEqual({
      count: 0,
    });
    const gateway = nativeGateway({
      verifyUser: async () => ({ login: "reviewer" }),
      getPullRequest: async () => ({ ...pullRequest, state: "MERGED" }),
      getPullRequestReviews: async () => [],
      getPullRequestReviewRequests: async () => [],
      getPullRequestCommitShas: async () => [headSha],
    } as unknown as GhGateway);
    const control = await createProductionControlRuntime({
      config: { providers: { github: {} } },
      repositories,
      environment: { PARANG_GITHUB_USER_TOKEN: "token" },
      seams: { gateway },
    });
    const observedAt = "2026-12-20T11:00:00.000Z";
    setSystemTime(Date.parse(observedAt));
    const observations = await control.discoverCompletedReviews!(configured, "terminal_candidates");
    setSystemTime();
    expect(observations).toContainEqual({
      repositoryId: configured.id,
      pullRequestNumber: pullRequest.number,
      headSha,
      status: "STALE",
      staleReason: "merged",
      observedAt,
    });
  } finally {
    setSystemTime();
    database.close();
  }
});

// #423: a prior RESOLVED verdict at the same head is preserved, but the
// post-completion observation that ends the pull_request_closed seed must still
// be recorded. Otherwise the same pull request is re-read on every pass.
test("#423 a post-completion not_resolved observation preserves a prior RESOLVED verdict and ends terminal re-query", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const configured = { ...repository, githubHost: "github.com" };
    const job = admitNativeJob(repositories, configured);
    database.sqlite.query("UPDATE review_jobs SET request_authority = 'assignment' WHERE id = ?").run(job.id);
    repositories.recordCompletedReviewSnapshot({
      repositoryId: configured.id,
      pullRequestNumber: pullRequest.number,
      headSha,
      status: "RESOLVED",
      reviewState: "APPROVED",
      submittedAt: "2026-12-18T07:00:00.000Z",
      observedAt: "2026-12-18T07:01:00.000Z",
    });
    const detail = { phase: "controller", code: "pull_request_closed" };
    repositories.cancelReviewJob(job.id, job.claimToken!, "pull_request_closed", detail, {
      kind: "stale_request",
      code: "pull_request_closed",
      detail,
      retry: "none",
      phase: "controller",
    });
    database.sqlite
      .query("UPDATE review_jobs SET requested_at = ?, finished_at = ? WHERE id = ?")
      .run("2026-12-18T08:00:00.000Z", "2026-12-18T09:00:00.000Z", job.id);
    expect(repositories.listTerminalReviewCandidates(configured.id)).toContainEqual({
      repositoryId: configured.id,
      pullRequestNumber: pullRequest.number,
      headSha,
      inactiveCard: false,
      finishedAt: "2026-12-18T09:00:00.000Z",
    });

    let pullRequestReads = 0;
    const gateway = nativeGateway({
      verifyUser: async () => ({ login: "reviewer" }),
      getPullRequest: async () => {
        pullRequestReads += 1;
        return { ...pullRequest, state: "OPEN" };
      },
      getPullRequestReviews: async () => [],
      getPullRequestReviewRequests: async () => [],
      getPullRequestCommitShas: async () => [headSha],
    } as unknown as GhGateway);
    const control = await createProductionControlRuntime({
      config: { providers: { github: {} } },
      repositories,
      environment: { PARANG_GITHUB_USER_TOKEN: "token" },
      seams: { gateway },
    });

    const fence = repositories.completedReviewHighWater();
    const observedAt = "2026-12-20T11:00:00.000Z";
    setSystemTime(Date.parse(observedAt));
    const observations = await control.discoverCompletedReviews!(configured, "terminal_candidates");
    setSystemTime();
    const observation = observations.find((item) => item.pullRequestNumber === pullRequest.number);
    if (!observation) throw new Error("expected a not_resolved terminal observation");
    expect(observation).toEqual({
      repositoryId: configured.id,
      pullRequestNumber: pullRequest.number,
      headSha,
      status: "STALE",
      staleReason: "not_resolved",
      observedAt,
    });
    expect(repositories.recordDiscoveredCompletedReview(observation, fence)).toBeTrue();
    expect(repositories.listOpenCompletedReviewSnapshots()).toContainEqual(
      expect.objectContaining({
        repositoryId: configured.id,
        pullRequestNumber: pullRequest.number,
        headSha,
        status: "RESOLVED",
        reviewState: "APPROVED",
        submittedAt: "2026-12-18T07:00:00.000Z",
      }),
    );
    expect(repositories.listTerminalReviewCandidates(configured.id)).toEqual([]);

    const readsAfterObservation = pullRequestReads;
    await expect(control.discoverCompletedReviews!(configured, "terminal_candidates")).resolves.toEqual([]);
    expect(pullRequestReads).toBe(readsAfterObservation);
  } finally {
    setSystemTime();
    database.close();
  }
});

// #423: a dismissed review observed while the pull request was still open is
// not a closure observation. It must not exclude a non-manual
// pull_request_closed seed from terminal recovery when the immediate closure
// snapshot write failed.
test.each([
  "assignment",
  "auto_self",
] as const)("#423 a pre-completion dismissed snapshot does not block terminal recovery (%s)", async (requestAuthority) => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const configured = { ...repository, githubHost: "github.com" };
    const job = admitNativeJob(repositories, configured);
    database.sqlite.query("UPDATE review_jobs SET request_authority = ? WHERE id = ?").run(requestAuthority, job.id);
    repositories.recordCompletedReviewSnapshot({
      repositoryId: configured.id,
      pullRequestNumber: pullRequest.number,
      headSha,
      status: "STALE",
      staleReason: "dismissed",
      observedAt: "2026-12-18T08:30:00.000Z",
    });
    const detail = { phase: "controller", code: "pull_request_closed" };
    repositories.cancelReviewJob(job.id, job.claimToken!, "pull_request_closed", detail, {
      kind: "stale_request",
      code: "pull_request_closed",
      detail,
      retry: "none",
      phase: "controller",
    });
    database.sqlite
      .query("UPDATE review_jobs SET requested_at = ?, finished_at = ? WHERE id = ?")
      .run("2026-12-18T08:00:00.000Z", "2026-12-18T09:00:00.000Z", job.id);
    expect(repositories.listTerminalReviewCandidates(configured.id)).toContainEqual({
      repositoryId: configured.id,
      pullRequestNumber: pullRequest.number,
      headSha,
      inactiveCard: false,
      finishedAt: "2026-12-18T09:00:00.000Z",
    });

    let pullRequestReads = 0;
    const gateway = nativeGateway({
      verifyUser: async () => ({ login: "reviewer" }),
      getPullRequest: async () => {
        pullRequestReads += 1;
        return { ...pullRequest, state: "MERGED" };
      },
      getPullRequestReviews: async () => [],
      getPullRequestReviewRequests: async () => [],
      getPullRequestCommitShas: async () => [headSha],
    } as unknown as GhGateway);
    const control = await createProductionControlRuntime({
      config: { providers: { github: {} } },
      repositories,
      environment: { PARANG_GITHUB_USER_TOKEN: "token" },
      seams: { gateway },
    });

    const fence = repositories.completedReviewHighWater();
    const observedAt = "2026-12-20T11:00:00.000Z";
    setSystemTime(Date.parse(observedAt));
    const observations = await control.discoverCompletedReviews!(configured, "terminal_candidates");
    setSystemTime();
    expect(pullRequestReads).toBe(1);
    const observation = observations.find((item) => item.pullRequestNumber === pullRequest.number);
    if (!observation) throw new Error("expected a merged terminal observation");
    expect(observation).toEqual({
      repositoryId: configured.id,
      pullRequestNumber: pullRequest.number,
      headSha,
      status: "STALE",
      staleReason: "merged",
      observedAt,
    });
    expect(repositories.recordDiscoveredCompletedReview(observation, fence)).toBeTrue();
    expect(repositories.listTerminalReviewCandidates(configured.id)).toEqual([]);
  } finally {
    setSystemTime();
    database.close();
  }
});

// #423: a not_resolved observation belongs to the head it observed. Another
// head of the same pull request must not hide a pull_request_closed recovery
// candidate for the job's head.
test("#423 a not_resolved observation at a different head does not mask a pull_request_closed recovery candidate", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const configured = { ...repository, githubHost: "github.com" };
    const job = admitNativeJob(repositories, configured);
    database.sqlite.query("UPDATE review_jobs SET request_authority = 'assignment' WHERE id = ?").run(job.id);
    const detail = { phase: "controller", code: "pull_request_closed" };
    repositories.cancelReviewJob(job.id, job.claimToken!, "pull_request_closed", detail, {
      kind: "stale_request",
      code: "pull_request_closed",
      detail,
      retry: "none",
      phase: "controller",
    });
    database.sqlite
      .query("UPDATE review_jobs SET requested_at = ?, finished_at = ? WHERE id = ?")
      .run("2026-12-18T08:00:00.000Z", "2026-12-18T09:00:00.000Z", job.id);
    expect(repositories.listTerminalReviewCandidates(configured.id)).toContainEqual({
      repositoryId: configured.id,
      pullRequestNumber: pullRequest.number,
      headSha,
      inactiveCard: false,
      finishedAt: "2026-12-18T09:00:00.000Z",
    });

    const otherHeadSha = "d".repeat(40);
    repositories.recordCompletedReviewSnapshot({
      repositoryId: configured.id,
      pullRequestNumber: pullRequest.number,
      headSha: otherHeadSha,
      status: "RESOLVED",
      reviewState: "APPROVED",
      submittedAt: "2026-12-18T07:00:00.000Z",
      observedAt: "2026-12-18T07:01:00.000Z",
    });
    repositories.recordCompletedReviewSnapshot({
      repositoryId: configured.id,
      pullRequestNumber: pullRequest.number,
      headSha: otherHeadSha,
      status: "STALE",
      staleReason: "not_resolved",
      observedAt: "2026-12-18T09:30:00.000Z",
    });

    expect(repositories.listTerminalReviewCandidates(configured.id)).toContainEqual({
      repositoryId: configured.id,
      pullRequestNumber: pullRequest.number,
      headSha,
      inactiveCard: false,
      finishedAt: "2026-12-18T09:00:00.000Z",
    });
  } finally {
    database.close();
  }
});

// #423: the same not_resolved observation is read again on every discovery
// pass. Repeated observations must not append duplicate audit entries.
test("#423 repeated not_resolved observations for the same head record a single audit entry", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const configured = { ...repository, githubHost: "github.com" };
    const job = admitNativeJob(repositories, configured);
    database.sqlite.query("UPDATE review_jobs SET request_authority = 'assignment' WHERE id = ?").run(job.id);
    repositories.recordCompletedReviewSnapshot({
      repositoryId: configured.id,
      pullRequestNumber: pullRequest.number,
      headSha,
      status: "RESOLVED",
      reviewState: "APPROVED",
      submittedAt: "2026-12-18T07:00:00.000Z",
      observedAt: "2026-12-18T07:01:00.000Z",
    });
    const detail = { phase: "controller", code: "pull_request_closed" };
    repositories.cancelReviewJob(job.id, job.claimToken!, "pull_request_closed", detail, {
      kind: "stale_request",
      code: "pull_request_closed",
      detail,
      retry: "none",
      phase: "controller",
    });
    database.sqlite
      .query("UPDATE review_jobs SET requested_at = ?, finished_at = ? WHERE id = ?")
      .run("2026-12-18T08:00:00.000Z", "2026-12-18T09:00:00.000Z", job.id);

    repositories.recordCompletedReviewSnapshot({
      repositoryId: configured.id,
      pullRequestNumber: pullRequest.number,
      headSha,
      status: "STALE",
      staleReason: "not_resolved",
      observedAt: "2026-12-18T09:10:00.000Z",
    });
    repositories.recordCompletedReviewSnapshot({
      repositoryId: configured.id,
      pullRequestNumber: pullRequest.number,
      headSha,
      status: "STALE",
      staleReason: "not_resolved",
      observedAt: "2026-12-18T09:20:00.000Z",
    });

    expect(
      database.sqlite
        .query("SELECT COUNT(*) AS count FROM audit_log WHERE event_type = 'review.completed_not_resolved'")
        .get(),
    ).toEqual({ count: 1 });
    expect(repositories.listTerminalReviewCandidates(configured.id)).toEqual([]);
  } finally {
    database.close();
  }
});

test("an abort inside admission CI binds every review read and terminates its supervised child", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-authority-abort-"));
  const release = await acquireNativeFileLock(join(root, "worker.lock"), 0);
  const database = new ParangDatabase(":memory:");
  const fixture = await heldReviewReadFixture(REVIEW_HELD_READ_MS);
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const configured = { ...repository, requirePassedCi: true };
    const queued = admitNativeJob(repositories, configured, "2026-09-03T00:00:00.000Z", false);
    repositories.recordCiSnapshot(configured.id, 7, headSha, "PASSED", undefined, false, undefined, {
      reviewConfigId: configured.reviewConfigId,
      policyDigest: configured.policyDigest,
      ...ciProof("SUCCESS", "SATISFIED"),
    });
    // Assignment-driven analysis retains the independent CI admission guard.
    database.sqlite.query("UPDATE review_jobs SET request_authority = 'assignment' WHERE id = ?").run(queued.id);
    const job = repositories.claimNextReviewJob();
    if (job === null) throw new Error("assignment probe job was not claimed");
    let abortedAt: number | undefined;
    let stalledStarts = 0;
    let stalledSettlements = 0;
    let currentIsStall = false;
    const reads: HeldReviewRead[] = [];
    const prepare = (request: Parameters<CommandRunner>[0]): Parameters<CommandRunner>[0] => {
      if (request.command !== "gh") throw new Error(`unexpected command ${request.command}`);
      const args = request.args.join(" ");
      currentIsStall = request.args[0] === "api" && request.args[1] === "graphql";
      const stalled = currentIsStall;
      reads.push({ args, at: Date.now(), bound: request.signal !== undefined, stalled });
      if (stalled && abortedAt === undefined)
        request.signal?.addEventListener(
          "abort",
          () => {
            abortedAt = Date.now();
          },
          { once: true },
        );
      if (stalled)
        return {
          ...request,
          command: process.execPath,
          args: [fixture.stallScript],
          env: { ...request.env, PARANG_HELD_RECORD_DIR: fixture.root },
        };
      const response = cannedHeldReadResponse(request.args, heldReviewPullRequestJson());
      if (response === undefined) throw new Error(`unexpected gh invocation: ${args}`);
      return {
        ...request,
        command: process.execPath,
        args: [fixture.responderScript],
        env: { ...request.env, PARANG_GH_STDOUT: response },
      };
    };
    const supervised = createSupervisedCommandRunner(release.fd, prepare);
    const runner: CommandRunner = (request) => {
      const pendingRead = supervised(request);
      if (!currentIsStall) return pendingRead;
      stalledStarts += 1;
      return pendingRead.finally(() => {
        stalledSettlements += 1;
      });
    };
    const runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} } },
      repositories,
      runner,
      environment: {
        PARANG_GITHUB_USER_TOKEN: "token",
        PARANG_WORKSPACE_ROOT: join(root, "workspaces"),
        PARANG_GJC_AGENT_DIR: join(root, "agent"),
      },
      seams: {
        reviewSessionTimeoutMs: 5_000,
        remoteObservationIntervalMs: 60_000,
        createWorktree: async () => ({ path: "/reviews/pr7", mergeBaseSha: baseSha, cleanup: async () => {} }),
        runReviewSession: async () => {
          throw new Error("review session must not start before the CI check settles");
        },
      },
    });
    const pending = runtime.executeReview(job);
    void pending.catch(() => {});
    const childDeadline = Date.now() + 5_000;
    while (fixture.children().length === 0 && Date.now() < childDeadline) await Bun.sleep(5);
    runtime.stopReviewRuntime?.();
    // The stalled authority read must settle from the abort itself, not from its
    // own natural exit, and no further read may start afterwards.
    const settlementDeadline = Date.now() + 1_500;
    while (stalledSettlements < stalledStarts && Date.now() < settlementDeadline) await Bun.sleep(10);
    const settledUnderBudget = stalledStarts === 1 && stalledSettlements === stalledStarts;
    const children = fixture.children();
    const terminated = children.length > 0 && (await heldReviewChildrenGone(children, 1_000));
    const afterAbort = reads.filter((read) => abortedAt !== undefined && read.at >= abortedAt);
    // The startup identity probe is the one session-level read; every read this
    // review issues for its own authority evidence must carry the review signal.
    const reviewPathReads = reads.filter((read) => !read.args.startsWith("api user"));
    const abortReason = await pending.then(
      () => "resolved",
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    );
    expect({
      settledUnderBudget,
      terminated,
      afterAbort: afterAbort.length,
      reviewPathReads: reviewPathReads.length,
      unboundReviewPathReads: reviewPathReads.filter((read) => !read.bound).length,
      stalled: reads.filter((read) => read.stalled).length,
      boundStalled: reads.filter((read) => read.stalled && read.bound).length,
      settlements: `${stalledSettlements}/${stalledStarts}`,
      posts: reads.filter((read) => read.args.includes("POST")).length,
      abortReason,
    }).toEqual({
      settledUnderBudget: true,
      terminated: true,
      afterAbort: 0,
      // The PR rollup supplies its own head/base identity, replacing the extra REST pre-read.
      reviewPathReads: 3,
      unboundReviewPathReads: 0,
      stalled: 1,
      boundStalled: 1,
      settlements: "1/1",
      posts: 0,
      abortReason: "review worker shutdown",
    });
  } finally {
    for (const { pid, parent } of fixture.children()) {
      for (const candidate of [pid, parent]) {
        try {
          if (fs.existsSync(`/proc/${candidate}`)) process.kill(candidate, "SIGKILL");
        } catch {}
      }
    }
    database.close();
    release();
    await rm(fixture.root, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);

test("shutdown drains the stalled identity-recovery read, releases the child and lets the singleton lock be reacquired", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-identity-abort-"));
  const databasePath = join(root, "worker.sqlite");
  const database = new ParangDatabase(databasePath);
  const release = await acquireNativeFileLock(databasePath, 0);
  const probe = join(root, "gh-probe.ts");
  const probeState = join(root, "probe-state");
  await mkdir(probeState);
  let identityChildPid: number | undefined;
  // The supervised child is a real process: its argv is the `gh` invocation, so
  // each branch proves which read actually reached the runner.
  await writeFile(
    probe,
    [
      'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
      "const args = process.argv.slice(2);",
      "const state = process.env.PARANG_PROBE_DIR;",
      'if (state === undefined) throw new Error("probe directory is missing");',
      'if (args[0] === "api" && args[1] === "user") {',
      "  let seen = 0;",
      '  if (existsSync(state + "/identity-calls")) seen = Number(readFileSync(state + "/identity-calls", "utf8"));',
      '  writeFileSync(state + "/identity-calls", String(seen + 1));',
      "  if (seen === 0) {",
      '    process.stderr.write("gh: API rate limit exceeded (HTTP 403)\\nretry-after: 60\\n");',
      "    process.exit(1);",
      "  }",
      '  writeFileSync(state + "/identity-read-started", "started");',
      '  writeFileSync(state + "/identity-child.pid", String(process.pid));',
      "  // Stall until the host terminates this supervised child. No external",
      "  // release exists, so only signal-bound cancellation can end this read.",
      "  setInterval(() => {}, 1_000);",
      "  await new Promise(() => {});",
      "}",
      'writeFileSync(state + "/admission-read-started", args.join(" "));',
      'process.stdout.write("{}");',
      "",
    ].join("\n"),
  );
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository({ ...repository, githubHost: "github.com" });
    repositories.recordGitHubIdentity("github.com", "reviewer");
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      requestedAt: "2026-10-01T00:00:00.000Z",
      source: "poll",
    });
    const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
    const job = repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED", undefined, {
      baseSha,
      reviewConfigId: repository.reviewConfigId,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      policyDigest: repository.policyDigest,
    });
    if (job === null) throw new Error("expected a queued review job");
    const prepare = (request: Parameters<CommandRunner>[0]): Parameters<CommandRunner>[0] =>
      request.command === "gh"
        ? {
            ...request,
            command: process.execPath,
            args: [probe, ...request.args],
            env: { ...request.env, PARANG_PROBE_DIR: probeState },
          }
        : request;
    // Real gateway over the real supervised runner: the 403 on the startup
    // identity probe is the only input that leaves the viewer id unresolved.
    const runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} } },
      repositories,
      runner: createSupervisedCommandRunner(release.fd, prepare),
      environment: {
        PARANG_GITHUB_USER_TOKEN: "token",
        PARANG_WORKSPACE_ROOT: join(root, "workspaces"),
        PARANG_GJC_AGENT_DIR: join(root, "agent"),
      },
    });
    const gate = runtime.rateLimitGate;
    if (gate === undefined) throw new Error("review worker runtime must expose its rate-limit gate");
    expect(gate.isBlocked()).toBeTrue();
    // The pump reopens this gate once the provider deadline passes; take the
    // gate's own successful-read transition instead of sleeping out the block.
    gate.recordSuccess(gate.generation());
    const execution = runOneReview(repositories, runtime.executeReview);
    const startedDeadline = Date.now() + 5_000;
    while (!fs.existsSync(join(probeState, "identity-child.pid")) && Date.now() < startedDeadline) await Bun.sleep(5);
    if (!fs.existsSync(join(probeState, "identity-child.pid"))) throw new Error("identity recovery read never started");
    const identityChild = Number(readFileSync(join(probeState, "identity-child.pid"), "utf8"));
    identityChildPid = identityChild;
    // The shutdown lands while the execution-time identity read is in flight and
    // before the admission read below it has started.
    runtime.stopReviewRuntime!();
    // Drop the parent's own lock descriptor: only the live supervised child still
    // holds the inherited open file description that carries the singleton lock.
    release();
    const abortAt = Date.now();
    let reacquired = false;
    try {
      const reused = await acquireNativeFileLock(databasePath, 1_000);
      reused();
      reacquired = true;
    } catch {}
    const lockWaitMs = Date.now() - abortAt;
    const settlement = await Promise.race([
      execution.then(
        (value) => ({ kind: "resolved" as const, value }),
        (error: unknown) => ({
          kind: "rejected" as const,
          error: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
        }),
      ),
      Bun.sleep(5_000).then(() => ({ kind: "timeout" as const, error: "execution never settled" })),
    ]);
    const identityReadStarted = fs.existsSync(join(probeState, "identity-read-started"));
    const identityCalls = Number(readFileSync(join(probeState, "identity-calls"), "utf8"));
    const admissionReadStarted = fs.existsSync(join(probeState, "admission-read-started"));
    let identityChildState: string | undefined;
    try {
      const stat = readFileSync(`/proc/${identityChild}/stat`, "utf8");
      identityChildState = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0];
    } catch (error) {
      if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
    }
    // Bounded-stop facts first: at the reviewed head the recovery read is not
    // bound to the job signal, so the child keeps the lock and this fails here.
    expect({
      settlement,
      reacquired,
      lockWithinBudget: lockWaitMs < 1_000,
      childGone: identityChildState === undefined || identityChildState === "Z",
    }).toEqual({
      settlement: { kind: "resolved", value: true },
      reacquired: true,
      lockWithinBudget: true,
      childGone: true,
    });
    const jobRow = database.sqlite
      .query<{ state: string; completion_code: string | null }, [string]>(
        "SELECT state, completion_code FROM review_jobs WHERE id = ?",
      )
      .get(job.id)!;
    const runRow = database.sqlite
      .query<
        { state: string; outcome_kind: string | null; outcome_code: string | null; detail_json: string },
        [string]
      >(
        "SELECT state, outcome_kind, outcome_code, detail_json FROM review_runs WHERE job_id = ? ORDER BY attempt DESC LIMIT 1",
      )
      .get(job.id)!;
    // The interrupted review is back in the queue for the next worker; its run records the shutdown.
    expect({
      identityReadStarted,
      identityCalls,
      admissionReadStarted,
      job: { state: jobRow.state, completionCode: jobRow.completion_code },
      run: { state: runRow.state, outcomeKind: runRow.outcome_kind, outcomeCode: runRow.outcome_code },
      reason: (JSON.parse(runRow.detail_json) as { reason?: string }).reason,
    }).toEqual({
      identityReadStarted: true,
      identityCalls: 2,
      admissionReadStarted: false,
      job: { state: "QUEUED", completionCode: null },
      run: { state: "CANCELLED", outcomeKind: "claim_cancelled", outcomeCode: "claim_cancelled" },
      reason: "review worker shutdown",
    });
  } finally {
    if (identityChildPid !== undefined) {
      try {
        if (fs.existsSync(`/proc/${identityChildPid}`)) process.kill(identityChildPid, "SIGKILL");
      } catch {}
    }
    database.close();
    release();
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);

test("an aborted review's stalled remote-state read no longer holds the worker singleton lock", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-lock-reacquire-"));
  const lockPath = join(root, "worker.lock");
  const release = await acquireNativeFileLock(lockPath, 0);
  const database = new ParangDatabase(":memory:");
  const fixture = await heldReviewReadFixture(REVIEW_HELD_READ_MS);
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const job = admitNativeJob(repositories);
    let sessionStarted = false;
    const stalled = createSupervisedCommandRunner(release.fd, (request) => ({
      ...request,
      command: process.execPath,
      args: [fixture.stallScript],
      env: { ...request.env, PARANG_HELD_RECORD_DIR: fixture.root },
    }));
    const runner: CommandRunner = (request) => {
      if (sessionStarted && request.args[0] === "pr" && request.args[1] === "view") return stalled(request);
      const response = cannedHeldReadResponse(request.args, heldReviewPullRequestJson());
      if (response === undefined) throw new Error(`unexpected gh invocation: ${request.args.join(" ")}`);
      return Promise.resolve({ exitCode: 0, stdout: response, stderr: "" });
    };
    const runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} } },
      repositories,
      runner,
      environment: {
        PARANG_GITHUB_USER_TOKEN: "token",
        PARANG_WORKSPACE_ROOT: join(root, "workspaces"),
        PARANG_GJC_AGENT_DIR: join(root, "agent"),
      },
      seams: {
        reviewSessionTimeoutMs: 60_000,
        remoteObservationIntervalMs: 60_000,
        createWorktree: async () => ({ path: "/reviews/pr7", mergeBaseSha: baseSha, cleanup: async () => {} }),
        runReviewSession: async ({ signal }) => {
          sessionStarted = true;
          return await new Promise<never>((_resolve, reject) => {
            const abort = (): void => reject(signal!.reason);
            if (signal!.aborted) abort();
            else signal!.addEventListener("abort", abort, { once: true });
          });
        },
      },
    });
    const pending = runtime.executeReview(job).then(
      (value) => ({ kind: "resolved" as const, value }),
      (error: unknown) => ({ kind: "rejected" as const, error }),
    );
    const childDeadline = Date.now() + 5_000;
    while (fixture.children().length === 0 && Date.now() < childDeadline) await Bun.sleep(5);
    const children = fixture.children();
    expect(children.length).toBe(1);
    // Drop the parent's own lock descriptor: only the live supervised child still
    // holds the inherited open file description that carries the singleton lock.
    release();
    const abortAt = Date.now();
    runtime.abortReviewJob!(job.claimToken!, "review cancelled");
    let reacquired = false;
    try {
      const reused = await acquireNativeFileLock(lockPath, 1_000);
      reused();
      reacquired = true;
    } catch {}
    const waited = Date.now() - abortAt;
    const settled = await pending;
    expect(settled.kind).toBe("rejected");
    expect(settled.kind === "rejected" ? settled.error : undefined).toMatchObject({
      name: "AbortError",
      message: "review cancelled",
    });
    expect({
      reacquired,
      withinAttemptBudget: waited < 1_000,
      whileChildWouldStillStall: waited < REVIEW_HELD_READ_MS,
      childGone: await heldReviewChildrenGone(children, 1_000),
    }).toEqual({ reacquired: true, withinAttemptBudget: true, whileChildWouldStillStall: true, childGone: true });
  } finally {
    for (const { pid, parent } of fixture.children()) {
      for (const candidate of [pid, parent]) {
        try {
          if (fs.existsSync(`/proc/${candidate}`)) process.kill(candidate, "SIGKILL");
        } catch {}
      }
    }
    database.close();
    release();
    await rm(fixture.root, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
}, 20_000);

test.each([
  undefined,
  "../unsafe-claim",
] as const)("production rejects a missing or unsafe worktree claim before custody/filesystem mutation: %s", async (claimToken) => {
  const root = await mkdtemp(join(tmpdir(), "parang-invalid-worktree-claim-"));
  const workspaceRoot = join(root, "workspaces");
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository({ ...repository, githubHost: "github.com" });
    const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
    const gateway = nativeGateway({
      verifyUser: async () => ({ login: "reviewer" }),
      getPullRequest: async () => pullRequest,
      getCoherentPullRequestObservation: async () => ({ pullRequest, checks: ciRollupChecks(null, []), description }),
      getPullRequestReviews: async () => [],
    } as unknown as GhGateway);
    const runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} } },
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
    if (claimToken === undefined)
      await expect(runtime.executeReview(job)).rejects.toThrow(`Review job ${job.id} is missing a claim token`);
    else await expect(runtime.executeReview(job)).rejects.toThrow();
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
    markLocalReady(repositories);
    repositories.upsertRepository({ ...repository, githubHost: "github.com" });
    const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
    const gateway = nativeGateway({
      verifyUser: async () => ({ login: "reviewer" }),
      getPullRequest: async () => pullRequest,
      getCoherentPullRequestObservation: async () => ({ pullRequest, checks: ciRollupChecks(null, []), description }),
      getPullRequestReviews: async () => [],
    } as unknown as GhGateway);
    const generic: CommandRunner = async () => {
      throw new Error("generic runner must not execute");
    };
    const runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} } },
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
    markLocalReady(repositories);
    repositories.upsertRepository({ ...repository, githubHost: "github.com" });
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
    const description = createDescriptionObservationV1({ title: exactPullRequest.title, body: exactPullRequest.body });
    repositories.insertOrGetReviewDescriptionSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: exactHead,
      baseSha: exactHead,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      projection: description.projection,
    });
    const recordedReview = { ...submittedReview(101), commitId: exactHead };
    let reviewPublished = false;
    let sessionStarts = 0;
    let abortedSessions = 0;
    const gateway = nativeGateway({
      verifyUser: async () => ({ login: "reviewer" }),
      getPullRequest: async () => exactPullRequest,
      getCoherentPullRequestObservation: async () => ({
        pullRequest: exactPullRequest,
        checks: ciRollupChecks(null, []),
        description,
      }),
      getPullRequestReviews: async () => (reviewPublished ? [recordedReview] : []),
      run: async () => {
        return { exitCode: 0, stdout: JSON.stringify({ submitted_at: new Date().toISOString() }), stderr: "" };
      },
    } as unknown as GhGateway);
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
      config: { providers: { github: {} }, gjc: { preset: "review-luna" } },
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
        reviewSessionTimeoutMs: 200,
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
          return { stdout: analysisOutput({ headSha: exactHead, baseSha: exactHead }), stderr: "" };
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
    expect(outcomes[2]).toMatchObject({ kind: "completed_publication", retry: "none" });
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
    markLocalReady(repositories);
    repositories.upsertRepository({ ...repository, githubHost: "github.com" });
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
    const description = createDescriptionObservationV1({ title: exactPullRequest.title, body: exactPullRequest.body });
    repositories.insertOrGetReviewDescriptionSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: exactHead,
      baseSha: exactHead,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      projection: description.projection,
    });
    const gateway = nativeGateway({
      verifyUser: async () => ({ login: "reviewer" }),
      getPullRequest: async () => exactPullRequest,
      getCoherentPullRequestObservation: async () => ({
        pullRequest: exactPullRequest,
        checks: ciRollupChecks(null, []),
        description,
      }),
      getPullRequestReviews: async () => [],
      run: async () => {
        return { exitCode: 0, stdout: JSON.stringify({ submitted_at: new Date().toISOString() }), stderr: "" };
      },
    } as unknown as GhGateway);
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
      // Both pre-helper injections persist, so no later command starts either.
      if (process.execPath !== executable || openFailure !== undefined) notStartedExecutionIds.add(executionId);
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
      config: { providers: { github: {} } },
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
    const work = runOneReview(repositories, async (job) => {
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
    });
    if (failureMode === "command-exit") {
      // A fetch that ran and failed is deferred like a failed GitHub read, for a new claim and checkout.
      expect(await work).toBeTrue();
      expect(
        database.sqlite.query("SELECT state, completion_code, error FROM review_jobs WHERE id = ?").get(queued!.id),
      ).toEqual({ state: "QUEUED", completion_code: "github_unavailable", error: "github_unavailable" });
    } else
      await expect(work).rejects.toThrow(
        failureMode === "pre-helper-failure"
          ? "fixture pre-helper descriptor failure"
          : "native supervisor spawn failed with errno",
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
    markLocalReady(repositories);
    repositories.upsertRepository({ ...repository, githubHost: "github.com" });
    const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
    const job = admitNativeJob(repositories);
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
      config: { providers: { github: {} } },
      repositories,
      environment: {
        PARANG_GITHUB_USER_TOKEN: "token",
        PARANG_WORKSPACE_ROOT: fixtureWorkspaceRoot,
        PARANG_GJC_AGENT_DIR: "/gjc-agent",
      },
      seams: {
        gateway: nativeGateway({
          verifyUser: async () => ({ login: "reviewer" }),
          getPullRequest: async () => pullRequest,
          getCoherentPullRequestObservation: async () => ({
            pullRequest,
            checks: ciRollupChecks(null, []),
            description,
          }),
          getPullRequestReviews: async () => (launched ? [submittedReview(99)] : []),
        } as unknown as GhGateway),
        createWorktree: async () => {
          prepared();
          await preparation;
          return {
            path: `/reviews/${name}`,
            mergeBaseSha: baseSha,
            cleanup: async () => {
              cleanupStarted();
              await cleanup;
            },
          };
        },
        runReviewSession: async () => {
          launched = true;
          return { stdout: analysisOutput(), stderr: "" };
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
    expect(await execution).toMatchObject({ completion: { kind: "completed_publication" } });
    expect(runtime.isWorktreeReclaimable!(name)).toBeTrue();
  } finally {
    database.close();
  }
});

test.each([
  "failed",
  "cancelled",
] as const)("%s worktree preparation retains its outcome before releasing janitor ownership", async (scenario) => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository({ ...repository, githubHost: "github.com" });
    const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
    const job = reviewJob(description);
    const name = `acme-widget-pr7-a${job.claimToken}`;
    const runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} } },
      repositories,
      environment: { PARANG_GITHUB_USER_TOKEN: "token", PARANG_WORKSPACE_ROOT: fixtureWorkspaceRoot },
      seams: {
        gateway: nativeGateway({
          verifyUser: async () => ({ login: "reviewer" }),
          getPullRequest: async () => pullRequest,
          getCoherentPullRequestObservation: async () => ({
            pullRequest,
            checks: ciRollupChecks(null, []),
            description,
          }),
          getPullRequestReviews: async () => [],
        } as unknown as GhGateway),
        createWorktree: async () => {
          expect(runtime.isWorktreeReclaimable!(name)).toBeFalse();
          if (scenario === "cancelled") runtime.abortReviewJob!(job.claimToken!, "cancelled during preparation");
          throw new Error("preparation failed");
        },
      },
    });
    await expect(runtime.executeReview(job)).rejects.toThrow(
      scenario === "cancelled" ? "cancelled during preparation" : "preparation failed",
    );
    expect(runtime.isWorktreeReclaimable!(name)).toBeTrue();
    const files = await readdir(join(fixtureWorkspaceRoot, ".review-diagnostics"));
    expect(files).toHaveLength(1);
    expect(
      JSON.parse(readFileSync(join(fixtureWorkspaceRoot, ".review-diagnostics", files[0]!), "utf8")),
    ).toMatchObject({ stage: "materialization", outcome: scenario });
  } finally {
    database.close();
  }
});

test("each native review receives a fresh 60-minute deadline and drains after expiry", async () => {
  const database = new ParangDatabase(":memory:");
  const originalSetTimeout = globalThis.setTimeout;
  const deadlines: { milliseconds: number; expire: () => void }[] = [];
  const timer = spyOn(globalThis, "setTimeout").mockImplementation(((
    callback: (...args: unknown[]) => void,
    milliseconds?: number,
    ...args: unknown[]
  ) => {
    if (milliseconds !== undefined && milliseconds >= 30 * 60_000) {
      deadlines.push({ milliseconds, expire: () => callback(...args) });
      return originalSetTimeout(() => {}, 0);
    }
    return originalSetTimeout(callback, milliseconds, ...args);
  }) as typeof setTimeout);
  let releaseDrain: (() => void) | undefined;
  let runtime: Awaited<ReturnType<typeof createProductionReviewWorkerRuntime>> | undefined;
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository({ ...repository, githubHost: "github.com" });
    const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
    let launched!: () => void;
    let observedAbort!: () => void;
    let signal: AbortSignal | undefined;
    let cleaned = false;
    runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} } },
      repositories,
      environment: {
        PARANG_GITHUB_USER_TOKEN: "token",
        PARANG_WORKSPACE_ROOT: fixtureWorkspaceRoot,
        PARANG_GJC_AGENT_DIR: "/gjc-agent",
      },
      seams: {
        remoteObservationIntervalMs: 1_000,
        gateway: nativeGateway({
          verifyUser: async () => ({ login: "reviewer" }),
          getPullRequest: async () => pullRequest,
          getCoherentPullRequestObservation: async () => ({
            pullRequest,
            checks: ciRollupChecks(null, []),
            description,
          }),
          getPullRequestReviews: async () => [],
        } as unknown as GhGateway),
        createWorktree: async () => ({
          path: "/reviews/pr7",
          mergeBaseSha: baseSha,
          cleanup: async () => {
            cleaned = true;
          },
        }),
        runReviewSession: async (input) => {
          signal = input.signal;
          const drain = new Promise<void>((resolve) => {
            releaseDrain = resolve;
          });
          signal!.addEventListener("abort", () => observedAbort(), { once: true });
          launched();
          await drain;
          return { stdout: analysisOutput(), stderr: "" };
        },
      },
    });
    for (let index = 0; index < 2; index += 1) {
      cleaned = false;
      let settled = false;
      const launch = new Promise<void>((resolve) => {
        launched = resolve;
      });
      const abort = new Promise<void>((resolve) => {
        observedAbort = resolve;
      });
      const execution = runtime.executeReview({ ...reviewJob(description), claimToken: `claim-${index}` });
      void execution.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      await Promise.race([launch, execution]);
      expect(deadlines).toHaveLength(index + 1);
      expect(deadlines[index]!.milliseconds).toBe(60 * 60_000);
      expect(signal!.aborted).toBeFalse();
      deadlines[index]!.expire();
      await abort;
      expect(signal!.aborted).toBeTrue();
      expect(cleaned).toBeFalse();
      expect(settled).toBeFalse();
      releaseDrain!();
      const result = await execution;
      expect(result.completion).toMatchObject({ code: "review_session_stale", retry: "defer" });
      expect(cleaned).toBeTrue();
    }
  } finally {
    releaseDrain?.();
    await runtime?.stopReviewRuntime?.();
    timer.mockRestore();
    database.close();
  }
});

test("a configured review deadline sets the session timer and names its minutes", async () => {
  const database = new ParangDatabase(":memory:");
  const originalSetTimeout = globalThis.setTimeout;
  const deadlines: { milliseconds: number; expire: () => void }[] = [];
  const timer = spyOn(globalThis, "setTimeout").mockImplementation(((
    callback: (...args: unknown[]) => void,
    milliseconds?: number,
    ...args: unknown[]
  ) => {
    if (milliseconds !== undefined && milliseconds >= 30 * 60_000) {
      deadlines.push({ milliseconds, expire: () => callback(...args) });
      return originalSetTimeout(() => {}, 0);
    }
    return originalSetTimeout(callback, milliseconds, ...args);
  }) as typeof setTimeout);
  let runtime: Awaited<ReturnType<typeof createProductionReviewWorkerRuntime>> | undefined;
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository({ ...repository, githubHost: "github.com" });
    const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
    let launched!: () => void;
    const launch = new Promise<void>((resolve) => {
      launched = resolve;
    });
    runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} } },
      repositories,
      environment: {
        PARANG_GITHUB_USER_TOKEN: "token",
        PARANG_WORKSPACE_ROOT: fixtureWorkspaceRoot,
        PARANG_GJC_AGENT_DIR: "/gjc-agent",
      },
      reviewDeadlineMinutes: 45,
      seams: {
        remoteObservationIntervalMs: 1_000,
        gateway: nativeGateway({
          verifyUser: async () => ({ login: "reviewer" }),
          getPullRequest: async () => pullRequest,
          getCoherentPullRequestObservation: async () => ({
            pullRequest,
            checks: ciRollupChecks(null, []),
            description,
          }),
          getPullRequestReviews: async () => [],
        } as unknown as GhGateway),
        createWorktree: async () => ({ path: "/reviews/pr7", mergeBaseSha: baseSha, cleanup: async () => {} }),
        runReviewSession: async ({ signal }) => {
          launched();
          await new Promise<void>((_resolve, reject) =>
            signal!.addEventListener("abort", () => reject(signal!.reason), { once: true }),
          );
          return { stdout: analysisOutput(), stderr: "" };
        },
      },
    });
    const execution = runtime.executeReview(reviewJob(description));
    await Promise.race([launch, execution]);
    expect(deadlines.map((deadline) => deadline.milliseconds)).toEqual([45 * 60_000]);
    deadlines[0]!.expire();
    const result = await execution;
    expect(result.completion).toMatchObject({
      code: "review_session_stale",
      retry: "defer",
      detail: { reason: "Review session exceeded its 45 minute deadline." },
    });
  } finally {
    await runtime?.stopReviewRuntime?.();
    timer.mockRestore();
    database.close();
  }
});

type SoftDeadlineVerdict = "running" | "stale" | "unknown" | "terminal";
type SoftDeadlineProgressInput = {
  readonly jobId: string;
  readonly attemptId: string;
  readonly signal: AbortSignal;
};
type SoftDeadlineTimerEntry = {
  readonly handle: { unref: () => unknown };
  readonly due: number;
  readonly milliseconds: number;
  readonly callback: (...args: unknown[]) => void;
  readonly args: unknown[];
};

function softDeadlineAuthorizationGate() {
  return {
    reached: Promise.withResolvers<void>(),
    release: Promise.withResolvers<void>(),
    completed: Promise.withResolvers<void>(),
  };
}
type SoftDeadlineAuthorizationGate = ReturnType<typeof softDeadlineAuthorizationGate>;

function softDeadlineClock() {
  // A fixed integer origin keeps deadline arithmetic exact; a fractional real
  // performance.now() base can round a 15s decision timer just under the fake threshold.
  const base = 1_000;
  let current = base;
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  const timers = new Map<unknown, SoftDeadlineTimerEntry>();
  const recorded: SoftDeadlineTimerEntry[] = [];
  const performanceSpy = spyOn(performance, "now").mockImplementation(() => current);
  const setTimeoutSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
    callback: (...args: unknown[]) => void,
    milliseconds?: number,
    ...args: unknown[]
  ) => {
    if (milliseconds !== undefined && milliseconds >= 15_000) {
      const handle: { unref: () => unknown; ref: () => unknown } = { unref: () => handle, ref: () => handle };
      const entry: SoftDeadlineTimerEntry = { handle, due: current + milliseconds, milliseconds, callback, args };
      timers.set(handle, entry);
      recorded.push(entry);
      return handle as unknown as ReturnType<typeof setTimeout>;
    }
    return originalSetTimeout(callback, milliseconds, ...args);
  }) as typeof setTimeout);
  const clearTimeoutSpy = spyOn(globalThis, "clearTimeout").mockImplementation(((handle: unknown) => {
    if (timers.delete(handle)) return;
    originalClearTimeout(handle as ReturnType<typeof setTimeout>);
  }) as typeof clearTimeout);
  const flush = async (): Promise<void> => {
    for (let index = 0; index < 8; index += 1) await Promise.resolve();
    await Bun.sleep(0);
  };
  const advanceTo = async (target: number): Promise<void> => {
    if (target < current) throw new Error("Fake deadline clock cannot move backwards");
    current = target;
    await flush();
    for (;;) {
      const next = [...timers.values()]
        .filter((entry) => entry.due <= current)
        .sort((left, right) => left.due - right.due)[0];
      if (next === undefined) break;
      timers.delete(next.handle);
      next.callback(...next.args);
      await flush();
    }
  };
  const setCurrent = (target: number): void => {
    if (target < current) throw new Error("Fake deadline clock cannot move backwards");
    current = target;
  };
  return {
    base,
    active: (): SoftDeadlineTimerEntry[] => [...timers.values()],
    recorded,
    flush,
    advanceTo,
    setCurrent,
    restore(): void {
      clearTimeoutSpy.mockRestore();
      setTimeoutSpy.mockRestore();
      performanceSpy.mockRestore();
    },
  };
}

function stallLocalExtensionClassify(repositories: Repositories, onStall: () => void): void {
  const target = repositories as unknown as {
    classifyReviewExtensionLiveIdentity: (input: unknown, atMs: number) => unknown;
  };
  const original = target.classifyReviewExtensionLiveIdentity;
  target.classifyReviewExtensionLiveIdentity = function (this: unknown, input: unknown, atMs: number) {
    onStall();
    return original.call(this, input, atMs);
  };
}

async function softDeadlineWaitUntil(condition: () => boolean, timeoutMs = 1_000): Promise<boolean> {
  const started = Date.now();
  while (!condition()) {
    if (Date.now() - started >= timeoutMs) return false;
    await Bun.sleep(2);
  }
  return true;
}

async function softDeadlineProductionFixture(input: {
  readonly progressCheck?: (input: SoftDeadlineProgressInput) => SoftDeadlineVerdict | Promise<SoftDeadlineVerdict>;
  readonly localProgressCheck?: () => ReviewProgressStatus;
  readonly rejectOnAbort?: boolean;
  readonly observeSessionInput?: (input: Parameters<typeof runGjcReviewSession>[0]) => void;
}) {
  const softDeadlineMs = 60 * 60_000;
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const requestedAt = new Date().toISOString();
    admitNativeJob(repositories, repository, requestedAt, false);
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestedAt,
      requestEpoch: requestedAt,
    });
    const job = repositories.claimNextReviewJob();
    if (!job?.claimToken) throw new Error("Expected an admitted Local review job");
    const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
    const session = Promise.withResolvers<{ readonly stdout: string; readonly stderr: string }>();
    const started = Promise.withResolvers<void>();
    const checks: SoftDeadlineProgressInput[] = [];
    let signal: AbortSignal | undefined;
    let aborted = false;
    let posts = 0;
    let cleaned = false;
    let armAuthorizationRead: SoftDeadlineAuthorizationGate | undefined;
    let pendingAuthorizationRead: SoftDeadlineAuthorizationGate | undefined;
    let pendingAuthorizationReadFailure = false;
    let sessionSettled = false;
    let postSettlementReadGate: SoftDeadlineAuthorizationGate | undefined;
    let retainTerminalAnalysis: ((text: string) => void) | undefined;
    const runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} } },
      repositories,
      environment: {
        PARANG_GITHUB_USER_TOKEN: "token",
        PARANG_WORKSPACE_ROOT: fixtureWorkspaceRoot,
        PARANG_GJC_AGENT_DIR: "/gjc-agent",
      },
      seams: {
        reviewSessionTimeoutMs: softDeadlineMs,
        remoteObservationIntervalMs: 1_000,
        gateway: nativeGateway({
          verifyUser: async () => {
            if (armAuthorizationRead !== undefined) {
              pendingAuthorizationRead = armAuthorizationRead;
              armAuthorizationRead = undefined;
            }
            return { login: "reviewer" };
          },
          getPullRequest: async () => {
            const publicationGate = sessionSettled ? postSettlementReadGate : undefined;
            if (publicationGate !== undefined) {
              postSettlementReadGate = undefined;
              publicationGate.reached.resolve();
              await publicationGate.release.promise;
              publicationGate.completed.resolve();
            }
            const gate = pendingAuthorizationRead;
            if (gate !== undefined) {
              const fail = pendingAuthorizationReadFailure;
              pendingAuthorizationRead = undefined;
              pendingAuthorizationReadFailure = false;
              gate.reached.resolve();
              await gate.release.promise;
              gate.completed.resolve();
              if (fail) throw new Error("transient gated pull request read failure");
            }
            return pullRequest;
          },
          getCoherentPullRequestObservation: async () => ({
            pullRequest,
            checks: ciRollupChecks(null, []),
            description,
          }),
          listOpenPullRequests: async () => [{ number: 7, headSha, baseSha, requestedReviewers: ["reviewer"] }],
          getPullRequestReviewRequests: async () => [{ login: "reviewer", requestedAt }],
          getPullRequestReviews: async () => [],
          run: async (args: readonly string[]) => {
            if (args.includes("POST")) posts += 1;
            return { exitCode: 0, stdout: JSON.stringify({ submitted_at: new Date().toISOString() }), stderr: "" };
          },
        } as unknown as GhGateway),
        createWorktree: async () => ({
          path: "/reviews/pr7",
          mergeBaseSha: baseSha,
          cleanup: async () => {
            cleaned = true;
          },
        }),
        runReviewSession: async (sessionInput: Parameters<typeof runGjcReviewSession>[0]) => {
          input.observeSessionInput?.(sessionInput);
          signal = sessionInput.signal;
          retainTerminalAnalysis = sessionInput.diagnostics?.retainTerminalAnalysis;
          sessionInput.signal?.addEventListener(
            "abort",
            () => {
              aborted = true;
              if (input.rejectOnAbort ?? true) session.reject(sessionInput.signal!.reason);
            },
            { once: true },
          );
          if (input.localProgressCheck !== undefined) sessionInput.onProgressCheckReady?.(input.localProgressCheck);
          started.resolve();
          return session.promise;
        },
        ...(input.progressCheck === undefined
          ? {}
          : {
              reviewProgressCheck: (checkInput: SoftDeadlineProgressInput) => {
                checks.push(checkInput);
                return input.progressCheck!(checkInput);
              },
            }),
      },
    } as unknown as Parameters<typeof createProductionReviewWorkerRuntime>[0]);
    const clock = softDeadlineClock();
    const pending = runtime.executeReview(job);
    void pending.catch(() => {});
    try {
      await Promise.race([
        started.promise,
        pending.then(
          () => {
            throw new Error("Review ended before reaching the Local session handoff");
          },
          (error: unknown) => {
            throw error;
          },
        ),
      ]);
      await clock.flush();
    } catch (error) {
      clock.restore();
      await runtime.stopReviewRuntime?.().catch(() => {});
      throw error;
    }
    const resolveSession = (stdout = analysisOutput()): void => {
      sessionSettled = true;
      session.resolve({ stdout, stderr: "" });
    };
    return {
      database,
      repositories,
      job,
      runtime,
      clock,
      checks,
      pending,
      resolveSession,
      armPostSettlementRead() {
        const gate = softDeadlineAuthorizationGate();
        postSettlementReadGate = gate;
        return {
          reached: gate.reached.promise,
          completed: gate.completed.promise,
          release: () => gate.release.resolve(),
        };
      },
      armAuthorizationRead(options: { readonly failGetPullRequest?: boolean } = {}) {
        const gate = softDeadlineAuthorizationGate();
        armAuthorizationRead = gate;
        pendingAuthorizationReadFailure = options.failGetPullRequest === true;
        return {
          reached: gate.reached.promise,
          completed: gate.completed.promise,
          release: () => gate.release.resolve(),
        };
      },
      recordLocalResult(text = analysisOutput()): boolean {
        if (retainTerminalAnalysis === undefined) return false;
        retainTerminalAnalysis(text);
        return true;
      },
      get signal(): AbortSignal | undefined {
        return signal;
      },
      get aborted(): boolean {
        return aborted;
      },
      get posts(): number {
        return posts;
      },
      get cleaned(): boolean {
        return cleaned;
      },
      async dispose(): Promise<void> {
        try {
          resolveSession();
          await runtime.stopReviewRuntime?.();
          await pending.catch(() => {});
        } finally {
          clock.restore();
          database.close();
        }
      },
    };
  } catch (error) {
    database.close();
    throw error;
  }
}

function captureSoftDeadlineDecisionLogs() {
  const entries: Array<Record<string, unknown>> = [];
  const spy = spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    for (const arg of args) {
      if (typeof arg !== "string") continue;
      for (const line of arg.split("\n")) {
        if (!line.startsWith("{")) continue;
        try {
          const parsed = JSON.parse(line) as {
            readonly message?: unknown;
            readonly fields?: Record<string, unknown>;
          };
          if (parsed.message === "review execution extension decision" && parsed.fields !== undefined)
            entries.push(parsed.fields);
        } catch {
          // Keep unrelated diagnostics on the same stderr sink out of the capture.
        }
      }
    }
  });
  return { entries, restore: () => spy.mockRestore() };
}

test("Local production forwards its actual global execution deadline into the session with equivalence off", async () => {
  let sessionInput: Parameters<typeof runGjcReviewSession>[0] | undefined;
  const fixture = await softDeadlineProductionFixture({
    observeSessionInput: (input) => {
      sessionInput = input;
    },
  });
  try {
    const observed = sessionInput;
    if (observed === undefined) throw new Error("Expected the Local session seam input");
    const clock = fixture.repositories.readReviewExecutionClock(fixture.job.id, fixture.job.claimToken!);
    if (clock === null) throw new Error("Expected the Local execution clock");
    expect(observed.policyMode ?? "v4/off").toBe("v4/off");
    expect(typeof observed.deadlineAt).toBe("number");
    expect(Number.isSafeInteger(observed.deadlineAt)).toBeTrue();
    expect(observed.deadlineAt!).toBeGreaterThan(0);
    expect(observed.deadlineAt!).toBeLessThanOrEqual(clock.deadlineMs);
    fixture.resolveSession();
    const execution = await fixture.pending;
    expect(execution.completion?.kind).toBe("completed_publication");
  } finally {
    await fixture.dispose();
  }
});

test("#268 a live Local soft-deadline decision holds before abort and grants one 30-minute extension to the exact hard limit", async () => {
  const decision = Promise.withResolvers<SoftDeadlineVerdict>();
  const fixture = await softDeadlineProductionFixture({ progressCheck: () => decision.promise });
  try {
    const softDeadlineAt = fixture.clock.base + 60 * 60_000;
    const hardDeadlineAt = softDeadlineAt + 30 * 60_000;
    await fixture.clock.advanceTo(softDeadlineAt - 1);
    expect(fixture.signal?.aborted).toBeFalse();
    expect(fixture.checks).toHaveLength(0);
    await fixture.clock.advanceTo(softDeadlineAt);
    expect(await softDeadlineWaitUntil(() => fixture.checks.length === 1)).toBeTrue();
    expect(fixture.checks[0]).toMatchObject({ jobId: fixture.job.id, attemptId: fixture.job.claimToken });
    expect(fixture.checks[0]!.signal).toBeInstanceOf(AbortSignal);
    expect(fixture.signal?.aborted).toBeFalse();
    await fixture.clock.advanceTo(softDeadlineAt + 10_000);
    expect(fixture.signal?.aborted).toBeFalse();
    expect(fixture.checks).toHaveLength(1);
    expect(fixture.clock.active().some((entry) => entry.due >= hardDeadlineAt)).toBeFalse();
    decision.resolve("running");
    await fixture.clock.flush();
    expect(
      await softDeadlineWaitUntil(() => fixture.clock.active().some((entry) => entry.due === hardDeadlineAt)),
    ).toBeTrue();
    expect(fixture.checks).toHaveLength(1);
    await fixture.clock.advanceTo(hardDeadlineAt - 1);
    expect(fixture.signal?.aborted).toBeFalse();
    await fixture.clock.advanceTo(hardDeadlineAt);
    expect(await softDeadlineWaitUntil(() => fixture.aborted)).toBeTrue();
    expect(fixture.signal?.aborted).toBeTrue();
    expect(fixture.checks).toHaveLength(1);
    const execution = await fixture.pending;
    expect(execution.completion).toMatchObject({ code: "review_session_stale", retry: "defer" });
    expect(fixture.posts).toBe(0);
    expect(fixture.cleaned).toBeTrue();
  } finally {
    decision.resolve("running");
    await fixture.dispose();
  }
});

test.each([
  "stale",
  "unknown",
] as const)("#268 a %s Local soft-deadline verdict cancels with the timeout disposition and does not free the lane before drain", async (verdict) => {
  const decision = Promise.withResolvers<SoftDeadlineVerdict>();
  const fixture = await softDeadlineProductionFixture({
    progressCheck: () => decision.promise,
    rejectOnAbort: false,
  });
  try {
    const softDeadlineAt = fixture.clock.base + 60 * 60_000;
    await fixture.clock.advanceTo(softDeadlineAt);
    expect(await softDeadlineWaitUntil(() => fixture.checks.length === 1)).toBeTrue();
    expect(fixture.signal?.aborted).toBeFalse();
    decision.resolve(verdict);
    expect(await softDeadlineWaitUntil(() => fixture.aborted)).toBeTrue();
    expect(fixture.signal?.aborted).toBeTrue();
    expect(fixture.cleaned).toBeFalse();
    expect(fixture.clock.active().some((entry) => entry.due >= softDeadlineAt + 30 * 60_000)).toBeFalse();
    fixture.resolveSession();
    const execution = await fixture.pending;
    expect(execution.completion).toMatchObject({ code: "review_session_stale", retry: "defer", phase: "controller" });
    expect(fixture.cleaned).toBeTrue();
    expect(fixture.posts).toBe(0);
    expect(fixture.checks).toHaveLength(1);
  } finally {
    decision.resolve("unknown");
    await fixture.dispose();
  }
});

test("#268 an unresponsive Local soft-deadline check cancels at the 15-second decision boundary without premature cleanup", async () => {
  const decision = Promise.withResolvers<SoftDeadlineVerdict>();
  const fixture = await softDeadlineProductionFixture({
    progressCheck: () => decision.promise,
    rejectOnAbort: false,
  });
  try {
    const softDeadlineAt = fixture.clock.base + 60 * 60_000;
    await fixture.clock.advanceTo(softDeadlineAt);
    expect(await softDeadlineWaitUntil(() => fixture.checks.length === 1)).toBeTrue();
    expect(fixture.signal?.aborted).toBeFalse();
    await fixture.clock.advanceTo(softDeadlineAt + 15_000 - 1);
    expect(fixture.signal?.aborted).toBeFalse();
    expect(fixture.aborted).toBeFalse();
    expect(fixture.checks).toHaveLength(1);
    await fixture.clock.advanceTo(softDeadlineAt + 15_000);
    expect(await softDeadlineWaitUntil(() => fixture.aborted)).toBeTrue();
    expect(fixture.signal?.aborted).toBeTrue();
    expect(fixture.checks[0]!.signal.aborted).toBeTrue();
    expect(fixture.cleaned).toBeFalse();
    expect(fixture.clock.active().some((entry) => entry.due >= softDeadlineAt + 30 * 60_000)).toBeFalse();
    fixture.resolveSession();
    const execution = await fixture.pending;
    expect(execution.completion).toMatchObject({ code: "review_session_stale", retry: "defer", phase: "controller" });
    expect(fixture.cleaned).toBeTrue();
    expect(fixture.posts).toBe(0);
    expect(fixture.checks).toHaveLength(1);
  } finally {
    decision.resolve("unknown");
    await fixture.dispose();
  }
});

test("#268 operator Stop during a Local soft-deadline decision wins over a late running verdict", async () => {
  const decision = Promise.withResolvers<SoftDeadlineVerdict>();
  const fixture = await softDeadlineProductionFixture({ progressCheck: () => decision.promise });
  try {
    const softDeadlineAt = fixture.clock.base + 60 * 60_000;
    await fixture.clock.advanceTo(softDeadlineAt);
    expect(await softDeadlineWaitUntil(() => fixture.checks.length === 1)).toBeTrue();
    expect(fixture.signal?.aborted).toBeFalse();
    fixture.runtime.abortReviewJob!(fixture.job.claimToken!, "operator stop during decision");
    expect(await softDeadlineWaitUntil(() => fixture.aborted)).toBeTrue();
    decision.resolve("running");
    await fixture.clock.flush();
    await expect(fixture.pending).rejects.toThrow("operator stop during decision");
    expect(fixture.signal?.aborted).toBeTrue();
    expect(fixture.posts).toBe(0);
    expect(fixture.clock.active().some((entry) => entry.due >= softDeadlineAt + 30 * 60_000)).toBeFalse();
    await fixture.clock.advanceTo(softDeadlineAt + 30 * 60_000);
    expect(fixture.checks).toHaveLength(1);
    expect(fixture.posts).toBe(0);
  } finally {
    decision.resolve("running");
    await fixture.dispose();
  }
});

test("#268 exact regression: Local fractional decision delay persists an integer grant", async () => {
  const decision = Promise.withResolvers<SoftDeadlineVerdict>();
  const fixture = await softDeadlineProductionFixture({ progressCheck: () => decision.promise });
  try {
    const claimToken = fixture.job.claimToken!;
    const softDeadlineAt = fixture.clock.base + 60 * 60_000;
    const hardDeadlineAt = softDeadlineAt + 30 * 60_000;
    const clock = fixture.repositories.readReviewExecutionClock(fixture.job.id, claimToken);
    if (clock === null) throw new Error("Expected the Local execution clock");
    await fixture.clock.advanceTo(softDeadlineAt);
    expect(await softDeadlineWaitUntil(() => fixture.checks.length === 1)).toBeTrue();
    await fixture.clock.advanceTo(softDeadlineAt + 250.5);
    expect(fixture.signal?.aborted).toBeFalse();
    decision.resolve("running");
    expect(
      await softDeadlineWaitUntil(
        () => fixture.repositories.getReviewExtensionGrant(fixture.job.id, claimToken) !== null,
      ),
    ).toBeTrue();
    const grant = fixture.repositories.getReviewExtensionGrant(fixture.job.id, claimToken);
    expect(grant).not.toBeNull();
    expect(Number.isSafeInteger(grant!.grantedAtMs)).toBeTrue();
    expect(grant!.softDeadlineMs).toBe(clock.deadlineMs);
    expect(grant!.extensionDeadlineMs).toBe(clock.deadlineMs + 30 * 60_000);
    expect(grant!.grantedAtMs).toBeGreaterThanOrEqual(clock.deadlineMs + 250);
    expect(grant!.grantedAtMs).toBeLessThanOrEqual(clock.deadlineMs + 251);
    expect(fixture.signal?.aborted).toBeFalse();
    expect(fixture.clock.active().some((entry) => Math.abs(entry.due - hardDeadlineAt) < 0.001)).toBeTrue();
  } finally {
    decision.resolve("running");
    await fixture.dispose();
  }
});

test("#268 exact regression: Local fractional decision delay persists an integer rejection", async () => {
  const decision = Promise.withResolvers<SoftDeadlineVerdict>();
  const fixture = await softDeadlineProductionFixture({
    progressCheck: () => decision.promise,
    rejectOnAbort: false,
  });
  try {
    const claimToken = fixture.job.claimToken!;
    const softDeadlineAt = fixture.clock.base + 60 * 60_000;
    const clock = fixture.repositories.readReviewExecutionClock(fixture.job.id, claimToken);
    if (clock === null) throw new Error("Expected the Local execution clock");
    await fixture.clock.advanceTo(softDeadlineAt);
    expect(await softDeadlineWaitUntil(() => fixture.checks.length === 1)).toBeTrue();
    await fixture.clock.advanceTo(softDeadlineAt + 125.5);
    decision.resolve("stale");
    expect(
      await softDeadlineWaitUntil(
        () => fixture.repositories.getReviewExtensionDecision(fixture.job.id, claimToken) !== null,
      ),
    ).toBeTrue();
    expect(fixture.repositories.getReviewExtensionDecision(fixture.job.id, claimToken)).toEqual({
      status: "rejected",
      reason: "stale",
    });
    const row = fixture.database.sqlite
      .query<{ decided_at_ms: number }, [string]>(
        "SELECT decided_at_ms FROM review_execution_extension_decisions_v1 WHERE claim_token = ?",
      )
      .get(claimToken);
    expect(row).toBeDefined();
    expect(Number.isSafeInteger(row!.decided_at_ms)).toBeTrue();
    expect(row!.decided_at_ms).toBeGreaterThanOrEqual(clock.deadlineMs + 125);
    expect(row!.decided_at_ms).toBeLessThanOrEqual(clock.deadlineMs + 126);
    expect(fixture.repositories.getReviewExtensionGrant(fixture.job.id, claimToken)).toBeNull();
    expect(await softDeadlineWaitUntil(() => fixture.aborted)).toBeTrue();
    expect(fixture.clock.active().some((entry) => entry.due >= softDeadlineAt + 30 * 60_000)).toBeFalse();
    fixture.resolveSession();
    const execution = await fixture.pending;
    expect(execution.completion).toMatchObject({ code: "review_session_stale", retry: "defer", phase: "controller" });
    expect(fixture.posts).toBe(0);
    expect(fixture.cleaned).toBeTrue();
  } finally {
    decision.resolve("stale");
    await fixture.dispose();
  }
});

test("#268 exact regression: Local terminal handoff during authorization completes after delayed session drain", async () => {
  const decision = Promise.withResolvers<SoftDeadlineVerdict>();
  const fixture = await softDeadlineProductionFixture({
    progressCheck: () => decision.promise,
  });
  const claimToken = fixture.job.claimToken!;
  try {
    expect(fixture.repositories.openLocalResultHandoff(fixture.job.id, claimToken)).toBeTrue();
    const softDeadlineAt = fixture.clock.base + 60 * 60_000;
    await fixture.clock.advanceTo(softDeadlineAt);
    expect(await softDeadlineWaitUntil(() => fixture.checks.length === 1)).toBeTrue();
    const authorization = fixture.armAuthorizationRead();
    decision.resolve("running");
    expect(await Promise.race([authorization.reached.then(() => true), Bun.sleep(1_000).then(() => false)])).toBeTrue();
    expect(fixture.signal?.aborted).toBeFalse();
    expect(fixture.recordLocalResult()).toBeTrue();
    authorization.release();
    expect(
      await Promise.race([authorization.completed.then(() => true), Bun.sleep(1_000).then(() => false)]),
    ).toBeTrue();
    await fixture.clock.flush();
    await Bun.sleep(10);
    expect(fixture.repositories.getReviewExtensionGrant(fixture.job.id, claimToken)).toBeNull();
    expect(fixture.signal?.aborted).toBeFalse();
    expect(fixture.aborted).toBeFalse();
    expect(fixture.clock.active().some((entry) => entry.due >= softDeadlineAt + 30 * 60_000)).toBeFalse();
    fixture.resolveSession(analysisOutput());
    const execution = await fixture.pending;
    expect(execution.completion?.kind).toBe("completed_publication");
    expect(fixture.posts).toBe(1);
    expect(fixture.signal?.aborted).toBeFalse();
    expect(fixture.cleaned).toBeTrue();
    expect(fixture.checks).toHaveLength(1);
  } finally {
    decision.resolve("running");
    await fixture.dispose();
  }
});

test("#268 a terminal Local result during a soft-deadline decision completes normally and is never extended", async () => {
  const decision = Promise.withResolvers<SoftDeadlineVerdict>();
  const fixture = await softDeadlineProductionFixture({
    progressCheck: () => decision.promise,
    rejectOnAbort: false,
  });
  try {
    const softDeadlineAt = fixture.clock.base + 60 * 60_000;
    await fixture.clock.advanceTo(softDeadlineAt);
    expect(await softDeadlineWaitUntil(() => fixture.checks.length === 1)).toBeTrue();
    expect(fixture.signal?.aborted).toBeFalse();
    fixture.resolveSession(analysisOutput());
    const execution = await fixture.pending;
    expect(execution.completion?.kind).toBe("completed_publication");
    expect(fixture.posts).toBe(1);
    expect(fixture.cleaned).toBeTrue();
    expect(fixture.signal?.aborted).toBeFalse();
    decision.resolve("running");
    await fixture.clock.flush();
    await fixture.clock.advanceTo(softDeadlineAt + 30 * 60_000);
    expect(fixture.checks).toHaveLength(1);
    expect(fixture.posts).toBe(1);
    expect(fixture.clock.active().some((entry) => entry.due >= softDeadlineAt + 30 * 60_000)).toBeFalse();
  } finally {
    decision.resolve("running");
    await fixture.dispose();
  }
});

test.each([
  ["at", 0],
  ["after", 1],
] as const)("#429 Local budget rejects a granted authorization resolving %s the decision cutoff without granting", async (_when, offset) => {
  const clock = softDeadlineClock();
  try {
    const abort = new AbortController();
    const startedAtMs = 1_700_000_000_000;
    const softMs = 60_000;
    const decision = Promise.withResolvers<LocalExtensionDecision>();
    const grants: unknown[] = [];
    const rejects: Array<{ reason: string; decisionNowMs: number; softDeadlineMs: number }> = [];
    const expires: Array<{ reason: string; decisionNowMs: number; softDeadlineMs: number }> = [];
    const progress: ReviewExecutionProgress = {
      verdict: "running",
      reason: "qualifying_progress",
      producerSeq: 7,
      milestoneSeq: 3,
      milestoneAgeMs: 1_000,
    };
    const budget = new LocalReviewExecutionBudget({
      startedAtMs,
      reviewAborted: abort.signal,
      checkProgress: () => progress,
      authorize: () => decision.promise,
      onExpire: (reason, info) => expires.push({ reason, ...info }),
      onReject: (info) => rejects.push(info),
      onGrant: (info) => grants.push(info),
    });
    budget.start(softMs);
    await clock.advanceTo(clock.base + softMs);
    expect(clock.active().map((entry) => entry.due)).toContain(
      clock.base + softMs + REVIEW_EXECUTION_DECISION_WINDOW_MS,
    );
    clock.setCurrent(clock.base + softMs + REVIEW_EXECUTION_DECISION_WINDOW_MS + offset);
    decision.resolve("granted");
    await clock.flush();
    expect(grants).toHaveLength(0);
    expect(rejects).toHaveLength(1);
    expect(rejects[0]).toMatchObject({ reason: "expired_decision_window" });
    expect(rejects[0]!.decisionNowMs).toBeGreaterThanOrEqual(
      startedAtMs + softMs + REVIEW_EXECUTION_DECISION_WINDOW_MS,
    );
    expect(expires).toHaveLength(1);
    expect(expires[0]!.decisionNowMs).toBeGreaterThanOrEqual(
      startedAtMs + softMs + REVIEW_EXECUTION_DECISION_WINDOW_MS,
    );
    expect(clock.active()).toHaveLength(0);
  } finally {
    clock.restore();
  }
});

test("#429 Local budget still grants once when authorization resolves one millisecond before the decision cutoff", async () => {
  const clock = softDeadlineClock();
  try {
    const abort = new AbortController();
    const startedAtMs = 1_700_000_000_000;
    const softMs = 60_000;
    const decision = Promise.withResolvers<LocalExtensionDecision>();
    const grants: Array<{
      softDeadlineMs: number;
      extensionDeadlineMs: number;
      decisionNowMs: number;
      progress: ReviewExecutionProgress;
    }> = [];
    const rejects: unknown[] = [];
    const expires: unknown[] = [];
    const progress: ReviewExecutionProgress = {
      verdict: "running",
      reason: "qualifying_progress",
      producerSeq: 7,
      milestoneSeq: 3,
      milestoneAgeMs: 1_000,
    };
    const budget = new LocalReviewExecutionBudget({
      startedAtMs,
      reviewAborted: abort.signal,
      checkProgress: () => progress,
      authorize: () => decision.promise,
      onExpire: (reason, info) => expires.push({ reason, ...info }),
      onReject: (info) => rejects.push(info),
      onGrant: (info) => grants.push(info),
    });
    budget.start(softMs);
    await clock.advanceTo(clock.base + softMs);
    clock.setCurrent(clock.base + softMs + REVIEW_EXECUTION_DECISION_WINDOW_MS - 1);
    decision.resolve("granted");
    await clock.flush();
    expect(rejects).toHaveLength(0);
    expect(expires).toHaveLength(0);
    expect(grants).toHaveLength(1);
    expect(grants[0]).toEqual({
      softDeadlineMs: startedAtMs + softMs,
      extensionDeadlineMs: startedAtMs + softMs + REVIEW_EXECUTION_EXTENSION_MS,
      decisionNowMs: startedAtMs + softMs + REVIEW_EXECUTION_DECISION_WINDOW_MS - 1,
      progress,
    });
    expect(Number.isSafeInteger(grants[0]!.decisionNowMs)).toBeTrue();
    const dueTimes = clock.active().map((entry) => entry.due);
    expect(dueTimes).toContain(clock.base + softMs + REVIEW_EXECUTION_EXTENSION_MS);
    expect(dueTimes).not.toContain(clock.base + softMs + REVIEW_EXECUTION_DECISION_WINDOW_MS);
  } finally {
    clock.restore();
  }
});

test.each([
  ["before cutoff", 13_999, "granted" as const],
  ["at cutoff", 14_000, "rejected" as const],
] as const)("#429 storage revalidates a stalled Local extension grant %s using the fresh monotonic timestamp", async (_label, stallMs, outcome) => {
  const fixture = await softDeadlineProductionFixture({
    progressCheck: () => new Promise<SoftDeadlineVerdict>(() => {}),
  });
  const claimToken = fixture.job.claimToken!;
  try {
    const clock = fixture.repositories.readReviewExecutionClock(fixture.job.id, claimToken);
    if (clock === null) throw new Error("Expected the Local execution clock");
    const staleNow = clock.deadlineMs + 1_000;
    stallLocalExtensionClassify(fixture.repositories, () => fixture.clock.setCurrent(fixture.clock.base + stallMs));
    const input: ReviewExtensionGrantInput = {
      jobId: fixture.job.id,
      claimToken,
      attemptId: claimToken,
      descriptorDigest: clock.descriptorDigest,
      agentIncarnation: clock.agentIncarnation,
      nonce: "nonce-stall",
      producerSeq: 7,
      milestoneSeq: 3,
      grantId: "grant-stall",
      softDeadlineMs: clock.deadlineMs,
      extensionMs: REVIEW_EXECUTION_EXTENSION_MS,
      now: staleNow,
    };
    const grant = fixture.repositories.recordReviewExtensionGrant(input);
    if (outcome === "granted") {
      expect(grant).not.toBeNull();
      expect(grant!.grantedAtMs).toBe(clock.deadlineMs + 1_000 + stallMs);
      expect(Number.isSafeInteger(grant!.grantedAtMs)).toBeTrue();
      expect(grant!.extensionDeadlineMs).toBe(clock.deadlineMs + REVIEW_EXECUTION_EXTENSION_MS);
    } else {
      expect(grant).toBeNull();
      expect(fixture.repositories.getReviewExtensionGrant(fixture.job.id, claimToken)).toBeNull();
      expect(fixture.repositories.getReviewExtensionDecision(fixture.job.id, claimToken)).toEqual({
        status: "rejected",
        reason: "expired_decision_window",
      });
      const row = fixture.database.sqlite
        .query<{ decided_at_ms: number }, [string]>(
          "SELECT decided_at_ms FROM review_execution_extension_decisions_v1 WHERE claim_token = ?",
        )
        .get(claimToken);
      expect(row?.decided_at_ms).toBe(clock.deadlineMs + REVIEW_EXECUTION_DECISION_WINDOW_MS);
    }
  } finally {
    await fixture.dispose();
  }
});

test("#429 a delayed Local authorization resolving granted after the decision window rejects as expired_decision_window and expires on the original path", async () => {
  const logs = captureSoftDeadlineDecisionLogs();
  const decision = Promise.withResolvers<SoftDeadlineVerdict>();
  const fixture = await softDeadlineProductionFixture({
    progressCheck: () => decision.promise,
    rejectOnAbort: false,
  });
  const claimToken = fixture.job.claimToken!;
  try {
    const clock = fixture.repositories.readReviewExecutionClock(fixture.job.id, claimToken);
    if (clock === null) throw new Error("Expected the Local execution clock");
    const softDeadlineAt = fixture.clock.base + 60 * 60_000;
    await fixture.clock.advanceTo(softDeadlineAt);
    expect(await softDeadlineWaitUntil(() => fixture.checks.length === 1)).toBeTrue();
    await fixture.clock.advanceTo(softDeadlineAt + 1_000);
    let staleNow: number | undefined;
    const originalRecord = fixture.repositories.recordReviewExtensionGrant.bind(fixture.repositories);
    fixture.repositories.recordReviewExtensionGrant = (input: ReviewExtensionGrantInput) => {
      staleNow = input.now;
      return originalRecord(input);
    };
    stallLocalExtensionClassify(fixture.repositories, () =>
      fixture.clock.setCurrent(softDeadlineAt + REVIEW_EXECUTION_DECISION_WINDOW_MS),
    );
    decision.resolve("running");
    expect(await softDeadlineWaitUntil(() => logs.entries.length >= 1)).toBeTrue();
    await fixture.clock.flush();
    await Bun.sleep(10);
    expect(staleNow).toBe(clock.deadlineMs + 1_000);
    expect(logs.entries).toHaveLength(1);
    expect(logs.entries[0]).toMatchObject({ decision: "rejected", reason: "expired_decision_window" });
    expect(logs.entries.some((entry) => entry.decision === "granted")).toBeFalse();
    expect(fixture.repositories.getReviewExtensionGrant(fixture.job.id, claimToken)).toBeNull();
    expect(fixture.repositories.getReviewExtensionDecision(fixture.job.id, claimToken)).toEqual({
      status: "rejected",
      reason: "expired_decision_window",
    });
    const row = fixture.database.sqlite
      .query<{ outcome: string; reason: string; decided_at_ms: number }, [string]>(
        "SELECT outcome, reason, decided_at_ms FROM review_execution_extension_decisions_v1 WHERE claim_token = ?",
      )
      .get(claimToken);
    expect(row).toEqual({
      outcome: "rejected",
      reason: "expired_decision_window",
      decided_at_ms: clock.deadlineMs + REVIEW_EXECUTION_DECISION_WINDOW_MS,
    });
    expect(
      fixture.clock.active().some((entry) => entry.due >= softDeadlineAt + REVIEW_EXECUTION_DECISION_WINDOW_MS),
    ).toBeFalse();
    expect(fixture.aborted).toBeTrue();
    expect(fixture.signal?.aborted).toBeTrue();
    expect(fixture.posts).toBe(0);
    fixture.resolveSession(analysisOutput());
    const execution = await fixture.pending;
    expect(execution.completion).toMatchObject({ code: "review_session_stale", retry: "defer", phase: "controller" });
    expect(fixture.cleaned).toBeTrue();
  } finally {
    logs.restore();
    decision.resolve("running");
    await fixture.dispose();
  }
});

test("#429 a durable Local grant is preserved but not applied after the runtime decision cutoff elapses", async () => {
  const logs = captureSoftDeadlineDecisionLogs();
  const decision = Promise.withResolvers<SoftDeadlineVerdict>();
  const fixture = await softDeadlineProductionFixture({
    progressCheck: () => decision.promise,
    rejectOnAbort: false,
  });
  const claimToken = fixture.job.claimToken!;
  try {
    const clock = fixture.repositories.readReviewExecutionClock(fixture.job.id, claimToken);
    if (clock === null) throw new Error("Expected the Local execution clock");
    const softDeadlineAt = fixture.clock.base + 60 * 60_000;
    await fixture.clock.advanceTo(softDeadlineAt);
    expect(await softDeadlineWaitUntil(() => fixture.checks.length === 1)).toBeTrue();
    await fixture.clock.advanceTo(softDeadlineAt + 1_000);
    const originalRecord = fixture.repositories.recordReviewExtensionGrant.bind(fixture.repositories);
    let durableGrant: ReviewExtensionGrantRecord | null | undefined;
    let durableInput: ReviewExtensionGrantInput | undefined;
    fixture.repositories.recordReviewExtensionGrant = (input: ReviewExtensionGrantInput) => {
      durableInput = input;
      const grant = originalRecord(input);
      durableGrant = grant;
      if (grant !== null) fixture.clock.setCurrent(softDeadlineAt + REVIEW_EXECUTION_DECISION_WINDOW_MS);
      return grant;
    };
    decision.resolve("running");
    expect(await softDeadlineWaitUntil(() => fixture.aborted)).toBeTrue();
    await fixture.clock.flush();
    const granted = durableGrant;
    const recordedInput = durableInput;
    expect(granted).not.toBeNull();
    expect(granted).toBeDefined();
    expect(recordedInput).toBeDefined();
    if (granted === null || granted === undefined) throw new Error("Expected a durable Local extension grant");
    if (recordedInput === undefined) throw new Error("Expected the recorded extension grant input");
    expect(granted.grantedAtMs).toBe(clock.deadlineMs + 1_000);
    expect(granted.extensionDeadlineMs).toBe(clock.deadlineMs + REVIEW_EXECUTION_EXTENSION_MS);
    // The durable approval remains the truthful history of what was recorded
    // before the cutoff; the runtime rejection does not overwrite it.
    expect(fixture.repositories.getReviewExtensionGrant(fixture.job.id, claimToken)).toEqual(granted);
    expect(fixture.repositories.getReviewExtensionDecision(fixture.job.id, claimToken)).toEqual({
      status: "granted",
      grant: granted,
    });
    const row = fixture.database.sqlite
      .query<{ outcome: string; reason: string; decided_at_ms: number }, [string]>(
        "SELECT outcome, reason, decided_at_ms FROM review_execution_extension_decisions_v1 WHERE claim_token = ?",
      )
      .get(claimToken);
    expect(row).toEqual({
      outcome: "granted",
      reason: "qualifying_progress",
      decided_at_ms: clock.deadlineMs + 1_000,
    });
    fixture.repositories.recordReviewExtensionGrant = originalRecord;
    expect(
      fixture.repositories.recordReviewExtensionGrant({
        ...recordedInput,
        nonce: "nonce-reuse",
        grantId: "grant-reuse",
      }),
    ).toBeNull();
    expect(fixture.repositories.getReviewExtensionDecision(fixture.job.id, claimToken)).toEqual({
      status: "granted",
      grant: granted,
    });
    expect(logs.entries).toHaveLength(1);
    expect(logs.entries[0]).toMatchObject({
      decision: "rejected",
      reason: "expired_decision_window",
      decisionNowMs: clock.deadlineMs + REVIEW_EXECUTION_DECISION_WINDOW_MS,
    });
    expect(logs.entries.some((entry) => entry.decision === "granted")).toBeFalse();
    expect(fixture.signal?.aborted).toBeTrue();
    expect(fixture.aborted).toBeTrue();
    expect(
      fixture.clock.active().some((entry) => entry.due >= softDeadlineAt + REVIEW_EXECUTION_EXTENSION_MS),
    ).toBeFalse();
    await fixture.clock.advanceTo(softDeadlineAt + REVIEW_EXECUTION_EXTENSION_MS);
    expect(fixture.posts).toBe(0);
    fixture.resolveSession(analysisOutput());
    const execution = await fixture.pending;
    expect(execution.completion).toMatchObject({ code: "review_session_stale", retry: "defer", phase: "controller" });
    expect(fixture.cleaned).toBeTrue();
  } finally {
    logs.restore();
    decision.resolve("running");
    await fixture.dispose();
  }
});

test.each([
  ["before cutoff", 13_999, "lease_expired" as const],
  ["at cutoff", 14_000, "expired_decision_window" as const],
] as const)("#429 storage rechecks the decision cutoff after a stalled live identity failure %s", async (_label, stallMs, reason) => {
  const fixture = await softDeadlineProductionFixture({
    progressCheck: () => new Promise<SoftDeadlineVerdict>(() => {}),
  });
  const claimToken = fixture.job.claimToken!;
  try {
    const clock = fixture.repositories.readReviewExecutionClock(fixture.job.id, claimToken);
    if (clock === null) throw new Error("Expected the Local execution clock");
    fixture.database.sqlite
      .query("UPDATE review_jobs SET lease_expires_at = ? WHERE id = ?")
      .run(new Date(Date.now() - 1_000).toISOString(), fixture.job.id);
    const staleNow = clock.deadlineMs + 1_000;
    stallLocalExtensionClassify(fixture.repositories, () => fixture.clock.setCurrent(fixture.clock.base + stallMs));
    const input: ReviewExtensionGrantInput = {
      jobId: fixture.job.id,
      claimToken,
      attemptId: claimToken,
      descriptorDigest: clock.descriptorDigest,
      agentIncarnation: clock.agentIncarnation,
      nonce: "nonce-stall-live",
      producerSeq: 7,
      milestoneSeq: 3,
      grantId: "grant-stall-live",
      softDeadlineMs: clock.deadlineMs,
      extensionMs: REVIEW_EXECUTION_EXTENSION_MS,
      now: staleNow,
    };
    const grant = fixture.repositories.recordReviewExtensionGrant(input);
    expect(grant).toBeNull();
    expect(fixture.repositories.getReviewExtensionGrant(fixture.job.id, claimToken)).toBeNull();
    expect(fixture.repositories.getReviewExtensionDecision(fixture.job.id, claimToken)).toEqual({
      status: "rejected",
      reason,
    });
    const row = fixture.database.sqlite
      .query<{ outcome: string; reason: string; decided_at_ms: number }, [string]>(
        "SELECT outcome, reason, decided_at_ms FROM review_execution_extension_decisions_v1 WHERE claim_token = ?",
      )
      .get(claimToken);
    expect(row).toEqual({
      outcome: "rejected",
      reason,
      decided_at_ms: clock.deadlineMs + 1_000 + stallMs,
    });
  } finally {
    await fixture.dispose();
  }
});

test("#268 Local session settlement cannot cancel the execution deadline before publication", async () => {
  const decision = Promise.withResolvers<SoftDeadlineVerdict>();
  const fixture = await softDeadlineProductionFixture({
    progressCheck: () => decision.promise,
    rejectOnAbort: false,
  });
  const publicationRead = fixture.armPostSettlementRead();
  try {
    const softDeadlineAt = fixture.clock.base + 60 * 60_000;
    await fixture.clock.advanceTo(softDeadlineAt);
    expect(await softDeadlineWaitUntil(() => fixture.checks.length === 1)).toBeTrue();
    expect(fixture.signal?.aborted).toBeFalse();
    fixture.resolveSession(analysisOutput());
    expect(
      await Promise.race([publicationRead.reached.then(() => true), Bun.sleep(1_000).then(() => false)]),
    ).toBeTrue();
    await fixture.clock.advanceTo(softDeadlineAt + 15_000);
    expect(await softDeadlineWaitUntil(() => fixture.aborted, 250)).toBeTrue();
    expect(fixture.signal?.aborted).toBeTrue();
    expect(fixture.posts).toBe(0);
    publicationRead.release();
    expect(
      await Promise.race([publicationRead.completed.then(() => true), Bun.sleep(1_000).then(() => false)]),
    ).toBeTrue();
    const execution = await fixture.pending;
    expect(execution.completion).toMatchObject({ code: "review_session_stale", retry: "defer", phase: "controller" });
  } finally {
    publicationRead.release();
    decision.resolve("running");
    await fixture.dispose();
  }
});

test("final boundary: a transient authorization GET failure after exact Local terminal handoff completes normally", async () => {
  const decision = Promise.withResolvers<SoftDeadlineVerdict>();
  const fixture = await softDeadlineProductionFixture({
    progressCheck: () => decision.promise,
    rejectOnAbort: false,
  });
  const claimToken = fixture.job.claimToken!;
  try {
    expect(fixture.repositories.openLocalResultHandoff(fixture.job.id, claimToken)).toBeTrue();
    const softDeadlineAt = fixture.clock.base + 60 * 60_000;
    await fixture.clock.advanceTo(softDeadlineAt);
    expect(await softDeadlineWaitUntil(() => fixture.checks.length === 1)).toBeTrue();
    const authorization = fixture.armAuthorizationRead({ failGetPullRequest: true });
    decision.resolve("running");
    expect(await Promise.race([authorization.reached.then(() => true), Bun.sleep(1_000).then(() => false)])).toBeTrue();
    expect(fixture.signal?.aborted).toBeFalse();
    expect(fixture.recordLocalResult()).toBeTrue();
    authorization.release();
    expect(
      await Promise.race([authorization.completed.then(() => true), Bun.sleep(1_000).then(() => false)]),
    ).toBeTrue();
    await fixture.clock.flush();
    await Bun.sleep(10);
    expect(fixture.signal?.aborted).toBeFalse();
    expect(fixture.repositories.getReviewExtensionGrant(fixture.job.id, claimToken)).toBeNull();
    fixture.resolveSession(analysisOutput());
    const execution = await fixture.pending;
    expect(execution.completion?.kind).toBe("completed_publication");
    expect(fixture.posts).toBe(1);
    expect(fixture.signal?.aborted).toBeFalse();
    expect(fixture.cleaned).toBeTrue();
    expect(fixture.clock.active().some((entry) => entry.due >= softDeadlineAt + 30 * 60_000)).toBeFalse();
  } finally {
    decision.resolve("running");
    await fixture.dispose();
  }
});

test("final boundary: a granted Local extension decision logs the qualifying milestone age", async () => {
  const logs = captureSoftDeadlineDecisionLogs();
  const fixture = await softDeadlineProductionFixture({
    localProgressCheck: () => ({
      verdict: "running",
      reason: "qualifying_progress",
      producerSeq: 7,
      milestoneSeq: 3,
      milestoneAgeMs: 12_000,
      phase: "model_wait_or_stream",
    }),
  });
  try {
    const claimToken = fixture.job.claimToken!;
    const softDeadlineAt = fixture.clock.base + 60 * 60_000;
    await fixture.clock.advanceTo(softDeadlineAt);
    expect(
      await softDeadlineWaitUntil(
        () => fixture.repositories.getReviewExtensionGrant(fixture.job.id, claimToken) !== null,
      ),
    ).toBeTrue();
    expect(await softDeadlineWaitUntil(() => logs.entries.length === 1)).toBeTrue();
    expect(logs.entries[0]).toMatchObject({
      jobId: fixture.job.id,
      attemptId: claimToken,
      decision: "granted",
      reason: "qualifying_progress",
      producerSeq: 7,
      milestoneSeq: 3,
      milestoneAgeMs: 12_000,
    });
  } finally {
    logs.restore();
    await fixture.dispose();
  }
});

test("final boundary: a rejected Local extension decision logs the qualifying milestone age", async () => {
  const logs = captureSoftDeadlineDecisionLogs();
  const fixture = await softDeadlineProductionFixture({
    rejectOnAbort: false,
    localProgressCheck: () => ({
      verdict: "stale",
      reason: "no_qualifying_progress",
      producerSeq: 9,
      milestoneSeq: 4,
      milestoneAgeMs: 12_000,
      phase: "model_wait_or_stream",
    }),
  });
  try {
    const claimToken = fixture.job.claimToken!;
    const softDeadlineAt = fixture.clock.base + 60 * 60_000;
    await fixture.clock.advanceTo(softDeadlineAt);
    expect(
      await softDeadlineWaitUntil(
        () => fixture.repositories.getReviewExtensionDecision(fixture.job.id, claimToken) !== null,
      ),
    ).toBeTrue();
    expect(await softDeadlineWaitUntil(() => logs.entries.length === 1)).toBeTrue();
    expect(logs.entries[0]).toMatchObject({
      jobId: fixture.job.id,
      attemptId: claimToken,
      decision: "rejected",
      reason: "stale",
      observedReason: "no_qualifying_progress",
      producerSeq: 9,
      milestoneSeq: 4,
      milestoneAgeMs: 12_000,
    });
  } finally {
    logs.restore();
    await fixture.dispose();
  }
});

test("final boundary: an unknown Local extension decision logs a null milestone age", async () => {
  const logs = captureSoftDeadlineDecisionLogs();
  const fixture = await softDeadlineProductionFixture({
    rejectOnAbort: false,
    localProgressCheck: () => ({
      verdict: "unknown",
      reason: "missing",
      producerSeq: 0,
      milestoneSeq: 0,
      milestoneAgeMs: null,
      phase: "unknown",
    }),
  });
  try {
    const claimToken = fixture.job.claimToken!;
    const softDeadlineAt = fixture.clock.base + 60 * 60_000;
    await fixture.clock.advanceTo(softDeadlineAt);
    expect(await softDeadlineWaitUntil(() => logs.entries.length === 1)).toBeTrue();
    expect(logs.entries[0]).toMatchObject({
      jobId: fixture.job.id,
      attemptId: claimToken,
      decision: "rejected",
      reason: "unknown",
      observedReason: "missing",
      milestoneAgeMs: null,
    });
  } finally {
    logs.restore();
    await fixture.dispose();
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
    markLocalReady(repositories);
    repositories.upsertRepository({ ...repository, githubHost: "github.com" });
    const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
    let launched = false;
    let aborted = false;
    let cleaned = false;
    let remoteReads = 0;
    let reviewSignal: AbortSignal | undefined;
    let timeoutRecheckRead = false;
    const runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} } },
      repositories,
      environment: {
        PARANG_GITHUB_USER_TOKEN: "token",
        PARANG_WORKSPACE_ROOT: fixtureWorkspaceRoot,
        PARANG_GJC_AGENT_DIR: "/gjc-agent",
      },
      seams: {
        reviewSessionTimeoutMs: 25,
        remoteObservationIntervalMs: 2,
        gateway: nativeGateway({
          verifyUser: async () => ({ login: "reviewer" }),
          getPullRequest: async () => {
            if (launched) remoteReads += 1;
            if (scenario === "MERGED" && reviewSignal?.aborted) timeoutRecheckRead = true;
            return {
              ...pullRequest,
              state:
                scenario === "MERGED"
                  ? reviewSignal?.aborted
                    ? "MERGED"
                    : "OPEN"
                  : launched && remoteReads > 1 && scenario === "CLOSED"
                    ? "CLOSED"
                    : "OPEN",
            };
          },
          getCoherentPullRequestObservation: async () => ({
            pullRequest,
            checks: ciRollupChecks(null, []),
            description,
          }),
          getPullRequestReviews: async () =>
            aborted && scenario === "submitted_at_timeout" ? [submittedReview(101)] : [],
          run: async () => {
            return { exitCode: 0, stdout: JSON.stringify({ submitted_at: new Date().toISOString() }), stderr: "" };
          },
        } as unknown as GhGateway),
        createWorktree: async () => ({
          path: "/reviews/pr7",
          mergeBaseSha: baseSha,
          cleanup: async () => {
            cleaned = true;
          },
        }),
        runReviewSession: async ({ signal }) => {
          launched = true;
          reviewSignal = signal;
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
          return { stdout: analysisOutput(), stderr: "" };
        },
      },
    });
    const started = Date.now();
    const result = await runtime.executeReview(reviewJob(description));
    expect(aborted).toBeTrue();
    expect(cleaned).toBeTrue();
    if (scenario === "timeout" || scenario === "submitted_at_timeout") {
      expect(result).toMatchObject({
        completion: { kind: "runtime_failure", code: "review_session_stale", retry: "defer", phase: "controller" },
      });
      expect(Date.parse(result.completion!.retryNotBefore!)).toBeGreaterThanOrEqual(started + 60_000);
    } else {
      expect(result).toMatchObject({
        completion: { kind: "stale_request", code: "pull_request_closed", retry: "none" },
      });
      expect(result.completion!.retryNotBefore).toBeUndefined();
      expect(repositories.listOpenCompletedReviewSnapshots()).toEqual([]);
      if (scenario === "MERGED") expect(timeoutRecheckRead).toBeTrue();
    }
  } finally {
    database.close();
  }
});

test("production rejects malformed analysis without reflecting model stdout into diagnostics", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const job = admitNativeJob(repositories);
    let posts = 0;
    const runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} } },
      repositories,
      environment: {
        PARANG_GITHUB_USER_TOKEN: "token",
        PARANG_WORKSPACE_ROOT: fixtureWorkspaceRoot,
        PARANG_GJC_AGENT_DIR: "/agent",
      },
      seams: {
        gateway: nativeGateway({
          verifyUser: async () => ({ login: "reviewer" }),
          getPullRequest: async () => pullRequest,
          getCoherentPullRequestObservation: async () => ({
            pullRequest,
            checks: ciRollupChecks(null, []),
            description: createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body }),
          }),
          run: async () => {
            posts += 1;
            return { exitCode: 0, stdout: JSON.stringify({ submitted_at: new Date().toISOString() }), stderr: "" };
          },
        } as unknown as GhGateway),
        createWorktree: async () => ({ path: "/reviews/pr7", mergeBaseSha: baseSha, cleanup: async () => {} }),
        runReviewSession: async () => ({
          stdout: "Review submitted: untrusted model text",
          stderr: "untrusted diagnostic",
        }),
      },
    });
    const execution = await runtime.executeReview(job);
    expect(execution.completion).toMatchObject({ code: "review_analysis_failed", retry: "defer" });
    expect(JSON.stringify(execution)).not.toContain("untrusted");
    expect(posts).toBe(0);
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
    markLocalReady(repositories);
    repositories.upsertRepository({ ...repository, githubHost: "github.com" });
    const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
    let reviews: PullRequestReview[] = [];

    const presets: string[] = [];
    const gateway = nativeGateway({
      verifyUser: async () => ({ login: "reviewer" }),
      getPullRequest: async () => pullRequest,
      getPullRequestChecks: async () => ciRollupChecks(null, []),
      getCoherentPullRequestObservation: async () => ({ pullRequest, checks: ciRollupChecks(null, []), description }),
      getPullRequestReviews: async () => reviews,
    } as unknown as GhGateway);
    const registry = new PrometheusMetrics();
    const runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} }, gjc: { preset: "review-luna" } },
      configPath,
      repositories,
      environment: {
        PARANG_GITHUB_USER_TOKEN: "github-token",
        PARANG_WORKSPACE_ROOT: fixtureWorkspaceRoot,
        PARANG_GJC_AGENT_DIR: "/gjc-agent",
      },
      metrics: new ControlPlaneMetrics(registry),
      seams: {
        gateway,
        createWorktree: async () => ({
          path: "/reviews/acme-widget-pr7-g1",
          mergeBaseSha: baseSha,
          cleanup: async () => {},
        }),
        runReviewSession: async ({ preset }) => {
          presets.push(preset);
          reviews = [];
          return { stdout: analysisOutput(), stderr: "" };
        },
      },
    });

    const first = await runtime.executeReview(admitNativeJob(repositories));
    expect(first).toMatchObject({
      detail: { preset: "review-luna" },
      completion: { detail: { preset: "review-luna" } },
    });
    await writeFile(configPath, executionConfigText("prxy-cdx-eco"));
    const second = await runtime.executeReview(
      admitNativeJob(repositories, repository, new Date(Date.now() + 1_000).toISOString()),
    );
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
    markLocalReady(repositories);
    repositories.upsertRepository({ ...repository, githubHost: "github.com" });
    const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
    let reviews: PullRequestReview[] = [];
    let resolveSession!: () => void;
    let signalAborted = false;
    let sessionReleased = false;
    let resolveSessionStarted!: () => void;
    const sessionStarted = new Promise<void>((resolve) => {
      resolveSessionStarted = resolve;
    });
    const gateway = nativeGateway({
      verifyUser: async () => ({ login: "reviewer" }),
      getPullRequest: async () => pullRequest,
      getPullRequestChecks: async () => ciRollupChecks(null, []),
      getCoherentPullRequestObservation: async () => ({ pullRequest, checks: ciRollupChecks(null, []), description }),
      getPullRequestReviews: async () => reviews,
    } as unknown as GhGateway);
    const runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} }, gjc: { preset: "review-luna" } },
      configPath,
      repositories,
      environment: {
        PARANG_GITHUB_USER_TOKEN: "github-token",
        PARANG_WORKSPACE_ROOT: fixtureWorkspaceRoot,
        PARANG_GJC_AGENT_DIR: "/gjc-agent",
      },
      seams: {
        gateway,
        createWorktree: async () => ({
          path: "/reviews/acme-widget-pr7-g1",
          mergeBaseSha: baseSha,
          cleanup: async () => {},
        }),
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
          reviews = [];
          return { stdout: analysisOutput(), stderr: "" };
        },
      },
    });
    const execution = runtime.executeReview(admitNativeJob(repositories));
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
    markLocalReady(repositories);
    repositories.upsertRepository({ ...repository, githubHost: "github.com" });
    const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
    let pullRequestReads = 0;
    let worktreeCreates = 0;
    let sessionLaunches = 0;
    const gateway = nativeGateway({
      verifyUser: async () => ({ login: "reviewer" }),
      getPullRequest: async () => {
        pullRequestReads += 1;
        return pullRequest;
      },
      getPullRequestChecks: async () => ciRollupChecks(null, []),
      getCoherentPullRequestObservation: async () => ({ pullRequest, checks: ciRollupChecks(null, []), description }),
      getPullRequestReviews: async () => [],
    } as unknown as GhGateway);
    const runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} }, gjc: { preset: "review-luna" } },
      configPath,
      repositories,
      environment: {
        PARANG_GITHUB_USER_TOKEN: "github-token",
        PARANG_WORKSPACE_ROOT: fixtureWorkspaceRoot,
        PARANG_GJC_AGENT_DIR: "/gjc-agent",
      },
      seams: {
        gateway,
        createWorktree: async () => {
          worktreeCreates += 1;
          return { path: "/reviews/acme-widget-pr7-g1", mergeBaseSha: baseSha, cleanup: async () => {} };
        },
        runReviewSession: async () => {
          sessionLaunches += 1;
          return { stdout: analysisOutput(), stderr: "" };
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
    markLocalReady(repositories);
    repositories.upsertRepository({ ...repository, githubHost: "github.com" });
    const requestedAt = "2026-09-05T08:00:00.000Z";
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestedAt,
    });
    const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
    const checks = ciRollupChecks("SUCCESS", [
      { name: "CI", state: "success", bucket: "pass", link: null, running: false },
    ]);
    let reviews: PullRequestReview[] = [];
    let launches = 0;
    const gateway = nativeGateway({
      verifyUser: async () => ({ login: "reviewer" }),
      getPullRequest: async () => pullRequest,
      getPullRequestChecks: async () => checks,
      getCoherentPullRequestObservation: async () => ({ pullRequest, checks, description }),
      listOpenPullRequests: async () => [{ number: 7, headSha, baseSha, requestedReviewers: ["reviewer"] }],
      getPullRequestReviewRequests: async () => [{ login: "reviewer", requestedAt }],
      getPullRequestReviews: async () => reviews,
    } as unknown as GhGateway);
    const runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} }, gjc: { preset: "review-luna" } },
      configPath,
      repositories,
      environment: {
        PARANG_GITHUB_USER_TOKEN: "github-token",
        PARANG_WORKSPACE_ROOT: fixtureWorkspaceRoot,
        PARANG_GJC_AGENT_DIR: "/gjc-agent",
      },
      seams: {
        gateway,
        createWorktree: async () => ({
          path: "/reviews/acme-widget-pr7-g1",
          mergeBaseSha: baseSha,
          cleanup: async () => {},
        }),
        runReviewSession: async ({ preset }) => {
          launches += 1;
          expect(preset).toBe("prxy-cdx-eco");
          reviews = [];
          return { stdout: analysisOutput(), stderr: "" };
        },
      },
    });
    const control = await createProductionControlRuntime({
      config: { providers: { github: {} } },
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

test("production publishes a review when the file names the same GitHub host differently during analysis", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-production-same-host-"));
  const configPath = join(root, "config.json");
  const database = new ParangDatabase(":memory:");
  const configText = (apiUrl?: string) =>
    JSON.stringify({ providers: { github: apiUrl === undefined ? {} : { apiUrl } } });
  try {
    await writeFile(configPath, configText());
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository({ ...repository, githubHost: "github.com" });
    const requestedAt = "2026-09-05T08:00:00.000Z";
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestedAt,
    });
    const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
    const checks = ciRollupChecks("SUCCESS", [
      { name: "CI", state: "success", bucket: "pass", link: null, running: false },
    ]);
    const gateway = nativeGateway({
      verifyUser: async () => ({ login: "reviewer" }),
      getPullRequest: async () => pullRequest,
      getPullRequestChecks: async () => checks,
      getCoherentPullRequestObservation: async () => ({ pullRequest, checks, description }),
      listOpenPullRequests: async () => [{ number: 7, headSha, baseSha, requestedReviewers: ["reviewer"] }],
      getPullRequestReviewRequests: async () => [{ login: "reviewer", requestedAt }],
      getPullRequestReviews: async () => [],
    } as unknown as GhGateway);
    const runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} } },
      configPath,
      repositories,
      environment: {
        PARANG_GITHUB_USER_TOKEN: "github-token",
        PARANG_WORKSPACE_ROOT: fixtureWorkspaceRoot,
        PARANG_GJC_AGENT_DIR: "/gjc-agent",
      },
      seams: {
        gateway,
        createWorktree: async () => ({
          path: "/reviews/acme-widget-pr7-g1",
          mergeBaseSha: baseSha,
          cleanup: async () => {},
        }),
        runReviewSession: async () => {
          // Edited while the model runs: the same host, spelled out with a trailing slash.
          await writeFile(configPath, configText("https://api.github.com/"));
          return { stdout: analysisOutput(), stderr: "" };
        },
      },
    });
    const control = await createProductionControlRuntime({
      config: { providers: { github: {} } },
      repositories,
      environment: { PARANG_GITHUB_USER_TOKEN: "github-token" },
      seams: { gateway },
    });
    const observation = await control.refreshCi(repository, 7, headSha);
    processCiObservation(repositories, { ...observation!, reviewRequestAt: requestedAt });
    expect(await runOneReview(repositories, runtime.executeReview)).toBeTrue();
    expect(repositories.dashboardStatus().cards).toMatchObject([{ kind: "COMPLETED", reviewState: "APPROVED" }]);
  } finally {
    database.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("production rejects exact-head drift after long-running analysis", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository({ ...repository, githubHost: "github.com" });
    const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
    let pullRequestReads = 0;
    let reviewReads = 0;
    const gateway = nativeGateway({
      verifyUser: async () => ({ login: "reviewer" }),
      getPullRequest: async () => {
        pullRequestReads += 1;
        return pullRequestReads === 1 ? pullRequest : { ...pullRequest, headRefOid: "f".repeat(40) };
      },
      getPullRequestChecks: async () => ciRollupChecks(null, []),
      getCoherentPullRequestObservation: async () => ({ pullRequest, checks: ciRollupChecks(null, []), description }),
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
    } as unknown as GhGateway);
    const runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} }, gjc: { preset: "review-luna" } },
      repositories,
      environment: {
        PARANG_GITHUB_USER_TOKEN: "github-token",
        PARANG_WORKSPACE_ROOT: fixtureWorkspaceRoot,
        PARANG_GJC_AGENT_DIR: "/gjc-agent",
      },
      seams: {
        gateway,
        createWorktree: async () => ({
          path: "/reviews/acme-widget-pr7-g1",
          mergeBaseSha: baseSha,
          cleanup: async () => {},
        }),
        runReviewSession: async () => {
          await new Promise((resolve) => setTimeout(resolve, 25));
          return { stdout: analysisOutput(), stderr: "" };
        },
      },
    });

    expect(await runtime.executeReview(reviewJob(description))).toMatchObject({
      completion: { kind: "stale_head", code: "head_changed", retry: "none" },
    });
    expect(pullRequestReads).toBeGreaterThanOrEqual(2);
  } finally {
    database.close();
  }
});

for (const reviewState of ["APPROVED", "CHANGES_REQUESTED", "COMMENTED"] as const) {
  test(`an advanced-head remote ${reviewState} cannot complete an admitted native job`, async () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      markLocalReady(repositories);
      const job = admitNativeJob(repositories);
      let launched = false;
      let posts = 0;
      const advancedHead = "f".repeat(40);
      const runtime = await createProductionReviewWorkerRuntime({
        config: { providers: { github: {} } },
        repositories,
        environment: {
          PARANG_GITHUB_USER_TOKEN: "token",
          PARANG_WORKSPACE_ROOT: fixtureWorkspaceRoot,
          PARANG_GJC_AGENT_DIR: "/agent",
        },
        seams: {
          gateway: nativeGateway({
            verifyUser: async () => ({ login: "reviewer" }),
            getPullRequest: async () => ({ ...pullRequest, headRefOid: launched ? advancedHead : headSha }),
            getCoherentPullRequestObservation: async () => ({
              pullRequest,
              checks: ciRollupChecks(null, []),
              description: createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body }),
            }),
            getPullRequestReviews: async () => [{ ...submittedReview(91), commitId: advancedHead, state: reviewState }],
            run: async () => {
              posts += 1;
              return { exitCode: 0, stdout: JSON.stringify({ submitted_at: new Date().toISOString() }), stderr: "" };
            },
          } as unknown as GhGateway),
          createWorktree: async () => ({ path: "/reviews/pr7", mergeBaseSha: baseSha, cleanup: async () => {} }),
          runReviewSession: async () => {
            launched = true;
            return { stdout: analysisOutput(), stderr: "" };
          },
        },
      });
      expect((await runtime.executeReview(job)).completion).toMatchObject({
        kind: "stale_head",
        code: "head_changed",
        retry: "none",
      });
      expect(posts).toBe(0);
      expect(repositories.listOpenCompletedReviewSnapshots()).toEqual([]);
    } finally {
      database.close();
    }
  });
}

test("supervised immutable range transport accepts late citations in large blobs and fails closed", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-evidence-range-"));
  const release = await acquireNativeFileLock(join(root, "custody.sqlite"), 0);
  const controller = new AbortController();
  let phase = "git-init";
  const deadline = setTimeout(() => {
    console.error(`Immutable range fixture stalled at ${phase}`);
    controller.abort(new Error(`immutable range fixture stalled at ${phase}`));
  }, 20_000);
  let active: Promise<unknown> | undefined;
  try {
    const runner = createSupervisedCommandRunner(release.fd);
    const helper = fileURLToPath(new URL("../src/runtime/git-evidence-process.ts", import.meta.url));
    const unicode = "界".repeat(30_000);
    const tabPath = `tab${String.fromCharCode(9)}name.ts`;
    await runGit(["init", "--quiet"], root, controller.signal);
    await writeFile(join(root, "large.ts"), `${"x".repeat(1_048_577)}\nprefix\n${unicode}\nexpected later 界\ntail`);
    await writeFile(join(root, "empty.ts"), "");
    await writeFile(join(root, "newline.ts"), "one\n\n");
    await writeFile(join(root, "bom.ts"), `prefix\n${String.fromCodePoint(0xfeff)}expected code\n`);
    await writeFile(join(root, tabPath), "expected tab path\n");
    await writeFile(join(root, "budget.ts"), `${"x".repeat(1_048_576)}\ny`);
    phase = "git-add";
    await runGit(["add", "."], root, controller.signal);
    phase = "git-commit";
    await runGit(
      ["-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--quiet", "-m", "evidence"],
      root,
      controller.signal,
    );
    phase = "git-revision";
    const revision = await runGit(["rev-parse", "HEAD"], root, controller.signal);
    // A dirty checkout must have no effect on the immutable evidence reader.
    await writeFile(join(root, "large.ts"), "invented checkout content");
    const read = async (args: readonly string[]) => {
      phase = `range-${JSON.stringify(args.slice(1))}`;
      const running = runner({
        command: process.execPath,
        args: [...BUN_UNTRUSTED_CWD_ARGS, helper, ...args],
        cwd: root,
        env: {
          PATH: process.env.PATH,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_SYSTEM: "/dev/null",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_TERMINAL_PROMPT: "0",
        },
        maxStdoutBytes: 1_048_576,
        maxStderrBytes: 8_192,
        truncateOutput: false,
        timeoutMs: 10_000,
        signal: controller.signal,
      });
      active = running;
      try {
        return await running;
      } catch (error) {
        throw new Error(`Immutable range fixture failed at ${phase}`, { cause: error });
      } finally {
        active = undefined;
      }
    };
    const readRange = async (sha: string, path: string, start: number, end: number) => {
      const result = await read([sha, path, String(start), String(end)]);
      if (result.exitCode !== 0 || result.stdoutBytes === undefined) throw new Error("Immutable range unavailable");
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(result.stdoutBytes);
    };
    const readFile = async (sha: string, path: string) => {
      const result = await read([sha, path]);
      if (result.exitCode !== 0 || result.stdoutBytes === undefined) throw new Error("Immutable file unavailable");
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(result.stdoutBytes);
    };
    const analysis = parseNativeReviewAnalysis(
      analysisOutput({
        headSha: revision,
        baseSha: revision,
        findings: [
          {
            severity: "P2",
            title: "Citation",
            explanation: "Immutable later line.",
            action: "Inspect cited line.",
            blocking: false,
            axes: ["A1"],
            evidence: { revision: "head", path: "large.ts", startLine: 4, endLine: 4, quote: "expected later 界" },
            attribution: {
              trigger: "The cited late line is treated as the changed code.",
              before: "The cited line did not exist before the change.",
              after: "The changed file contains the cited line later in the blob.",
              causalPath: "The change to large.ts adds the cited line.",
              anchors: [{ revision: "head", path: "large.ts", startLine: 4, endLine: 4, quote: "expected later 界" }],
            },
          },
        ],
      }),
      revision,
      revision,
    );
    await validateNativeReviewEvidence(analysis, readRange, readFile);
    await expect(
      validateNativeReviewEvidence(
        {
          ...analysis,
          findings: analysis.findings.map((finding) => ({
            ...finding,
            evidence: { ...finding.evidence, quote: "invented checkout content" },
          })),
        },
        readRange,
        readFile,
      ),
    ).rejects.toThrow("immutable source");
    expect(await readRange(revision, "large.ts", 3, 3)).toBe(unicode);
    expect(await readRange(revision, "large.ts", 4, 5)).toBe("expected later 界\ntail");
    expect(await readRange(revision, "large.ts", 5, 5)).toBe("tail");
    expect(await readRange(revision, "newline.ts", 2, 2)).toBe("");
    expect(await readRange(revision, "bom.ts", 2, 2)).toBe(`${String.fromCodePoint(0xfeff)}expected code`);
    const tabAnalysis = parseNativeReviewAnalysis(
      JSON.stringify({
        ...analysis,
        findings: analysis.findings.map((finding) => ({
          ...finding,
          evidence: { ...finding.evidence, path: tabPath, startLine: 1, endLine: 1, quote: "expected tab path" },
        })),
      }),
      revision,
      revision,
    );
    await validateNativeReviewEvidence(tabAnalysis, readRange, readFile);
    expect(await readRange(revision, tabPath, 1, 1)).toBe("expected tab path");
    expect((await readRange(revision, "budget.ts", 1, 1)).length).toBe(1_048_576);
    // Without a range the helper prints the whole file, terminal newline included, within the same budget.
    expect(await readFile(revision, "newline.ts")).toBe("one\n\n");
    expect(await readFile(revision, "empty.ts")).toBe("");
    expect(await readFile(revision, tabPath)).toBe("expected tab path\n");
    const moved = await validateNativeReviewEvidence(
      {
        ...analysis,
        findings: analysis.findings.map((finding) => ({
          ...finding,
          evidence: { ...finding.evidence, path: "bom.ts", startLine: 1, endLine: 1, quote: "expected code" },
        })),
      },
      readRange,
      readFile,
    );
    expect(moved.findings[0]!.evidence).toMatchObject({ startLine: 2, endLine: 2 });
    for (const args of [
      [revision, "large.ts", "1", "1"], // Selected line itself exceeds the budget.
      [revision, "budget.ts", "1", "2"], // Newline and following line also count.
      [revision, "large.ts", "6", "6"],
      [revision, "large.ts", "5", "6"],
      [revision, "empty.ts", "1", "1"],
      [revision, "newline.ts", "3", "3"], // No phantom line after the terminal newline.
      [revision, "missing.ts", "1", "1"],
      ["HEAD", "large.ts", "1", "1"],
      [revision, "../large.ts", "1", "1"],
      [revision, "tab\nname.ts", "1", "1"],
      [revision, "tab\rname.ts", "1", "1"],
      [revision, "large.ts", "0", "1"],
      [revision, "large.ts", "2", "1"],
      [revision, "large.ts", "1", "102"],
      [revision, "large.ts", "1", "9007199254740992"],
      [revision, "large.ts"], // The whole file exceeds the budget.
      [revision, "budget.ts"],
      [revision, "missing.ts"],
      [revision],
      [revision, "large.ts", "1"],
    ]) {
      const result = await read(args);
      expect(result.exitCode).not.toBe(0);
      expect(result.stdout).toBe("");
    }
  } finally {
    clearTimeout(deadline);
    controller.abort();
    await active?.catch(() => undefined);
    release();
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
test("the host evidence reader never runs a checkout bunfig preload or loads its dotenv", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-evidence-untrusted-cwd-"));
  try {
    await runGit(["init", "--quiet"], root);
    await writeFile(join(root, "source.ts"), "expected evidence\n");
    // Files a pull request controls. This reader runs on the host, outside the
    // review sandbox, with the reviewed checkout as its working directory.
    await writeFile(join(root, "bunfig.toml"), 'preload = ["./pr-preload.ts"]\n');
    await writeFile(
      join(root, "pr-preload.ts"),
      'import { writeFileSync } from "node:fs";\nwriteFileSync("./pr-preload-ran", "host");\n',
    );
    // A loaded dotenv would point the reader's own git child at another repository.
    await writeFile(join(root, ".env"), "GIT_DIR=/nonexistent/pr-controlled\n");
    // Other checkout files a runtime could consult from its working directory.
    await mkdir(join(root, "node_modules", ".bin"), { recursive: true });
    await writeFile(join(root, "node_modules", ".bin", "git"), "#!/bin/sh\necho shim > ./git-shim-ran\nexit 1\n", {
      mode: 0o755,
    });
    await writeFile(join(root, "package.json"), '{"name":"pr","scripts":{"preinstall":"touch ./script-ran"}}\n');
    await writeFile(join(root, "tsconfig.json"), '{"compilerOptions":{"baseUrl":".","paths":{"*":["./evil/*"]}}}\n');
    await runGit(["add", "."], root);
    await runGit(
      ["-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--quiet", "-m", "evidence"],
      root,
    );
    const revision = await runGit(["rev-parse", "HEAD"], root);
    const child = Bun.spawn(
      [
        process.execPath,
        ...BUN_UNTRUSTED_CWD_ARGS,
        fileURLToPath(new URL("../src/runtime/git-evidence-process.ts", import.meta.url)),
        revision,
        "source.ts",
        "1",
        "1",
      ],
      {
        cwd: root,
        env: {
          PATH: process.env.PATH,
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_SYSTEM: "/dev/null",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_TERMINAL_PROMPT: "0",
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const [stdout, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    expect({ exitCode, stdout }).toEqual({ exitCode: 0, stdout: "expected evidence" });
    for (const marker of ["pr-preload-ran", "git-shim-ran", "script-ran"])
      expect(fs.existsSync(join(root, marker))).toBeFalse();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

for (const scenario of [
  "verified",
  "bom",
  "relocated",
  "missing_bytes",
  "quote_mismatch",
  "read_failure",
  "overflow",
] as const) {
  test(`host immutable evidence validation: ${scenario}`, async () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      markLocalReady(repositories);
      const job = admitNativeJob(repositories);
      let posts = 0;
      let reads = 0;
      let body = "";
      const runtime = await createProductionReviewWorkerRuntime({
        config: { providers: { github: {} } },
        repositories,
        environment: {
          PARANG_GITHUB_USER_TOKEN: "token",
          PARANG_WORKSPACE_ROOT: fixtureWorkspaceRoot,
          PARANG_GJC_AGENT_DIR: "/agent",
        },
        runner: async (request) => {
          reads += 1;
          // The cited range first; only when it does not hold the quote, the whole file.
          const whole = reads === 2;
          expect(request.command).toBe(process.execPath);
          expect(request.args).toEqual([
            ...BUN_UNTRUSTED_CWD_ARGS,
            fileURLToPath(new URL("../src/runtime/git-evidence-process.ts", import.meta.url)),
            headSha,
            "src/index.ts",
            ...(whole ? [] : ["1", "1"]),
          ]);
          expect(request.maxStdoutBytes).toBe(1_048_576);
          expect(request.timeoutMs).toBe(30_000);
          expect(request.env).toMatchObject({ GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0" });
          expect(request.truncateOutput).toBeFalse();
          expect(request.signal).toBeDefined();
          if (scenario === "overflow") throw new Error("stdout_overflow");
          if (scenario === "relocated")
            return {
              exitCode: 0,
              stdout: "",
              stdoutBytes: new TextEncoder().encode(whole ? "first line\nexpected code\n" : "different code"),
              stderr: "",
            };
          return {
            exitCode: scenario === "read_failure" ? 1 : 0,
            stdout: scenario === "verified" || scenario === "bom" ? "expected code" : "different code",
            ...(scenario === "missing_bytes"
              ? {}
              : {
                  stdoutBytes: new TextEncoder().encode(
                    scenario === "bom"
                      ? `${String.fromCodePoint(0xfeff)}expected code`
                      : scenario === "verified"
                        ? "expected code"
                        : "different code",
                  ),
                }),
            stderr: "",
          };
        },
        seams: {
          gateway: nativeGateway({
            verifyUser: async () => ({ login: "reviewer" }),
            getPullRequest: async () => pullRequest,
            getCoherentPullRequestObservation: async () => ({
              pullRequest,
              checks: ciRollupChecks(null, []),
              description: createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body }),
            }),
            run: async (args: readonly string[], stdin?: string | Uint8Array) => {
              posts += 1;
              // The review payload reaches `gh api --input -` on stdin, not in argv.
              if (args.includes("POST")) body = JSON.parse(String(stdin)).body;
              return { exitCode: 0, stdout: JSON.stringify({ submitted_at: new Date().toISOString() }), stderr: "" };
            },
          } as unknown as GhGateway),
          createWorktree: async () => ({ path: "/reviews/pr7", mergeBaseSha: baseSha, cleanup: async () => {} }),
          runReviewSession: async () => ({
            stdout: analysisOutput({
              findings: [
                {
                  severity: "P2",
                  title: "Check",
                  explanation: "Observed behavior.",
                  action: "Consider correction.",
                  blocking: false,
                  axes: ["A1"],
                  evidence: {
                    revision: "head",
                    path: "src/index.ts",
                    startLine: 1,
                    endLine: 1,
                    quote: `${scenario === "bom" ? String.fromCodePoint(0xfeff) : ""}expected code`,
                  },
                  attribution: {
                    trigger: "The cited code is treated as the changed source.",
                    before: "The cited line was not present before this change.",
                    after: "The changed source contains the cited code.",
                    causalPath: "The change to src/index.ts introduces the cited code.",
                    anchors: [
                      {
                        revision: "head",
                        path: "src/index.ts",
                        startLine: 1,
                        endLine: 1,
                        quote: "expected code",
                      },
                    ],
                  },
                },
              ],
            }),
            stderr: "",
          }),
          validateAttributions: async (_context, findings) =>
            findings.map(() => ({ kind: "introduced_or_worsened" as const, reason: "fixture decision" })),
        },
      });
      const publishes = scenario === "verified" || scenario === "bom" || scenario === "relocated";
      if (publishes)
        expect((await runtime.executeReview(job)).completion).toMatchObject({
          kind: "completed_publication",
          code: "publication_confirmed",
        });
      // A citation the admitted source does not hold, or cannot be read, is not posted and runs again.
      else
        expect((await runtime.executeReview(job)).completion).toMatchObject({
          kind: "runtime_failure",
          code: "review_analysis_failed",
          retry: "defer",
        });
      expect(reads).toBe(scenario === "verified" || scenario === "bom" ? 1 : 2);
      expect(posts).toBe(publishes ? 1 : 0);
      if (scenario === "relocated") {
        expect(body).toContain("`head:src/index.ts:2`");
        expect(body).not.toContain("`head:src/index.ts:1`");
      }
    } finally {
      database.close();
    }
  });
}

const attributionSeamFinding = {
  severity: "P2" as const,
  title: "Check",
  explanation: "Observed behavior.",
  action: "Correct the code.",
  blocking: false,
  axes: ["A1" as const],
  evidence: {
    revision: "head" as const,
    path: "src/index.ts",
    startLine: 1,
    endLine: 1,
    quote: "expected code",
  },
  attribution: {
    trigger: "The cited code is treated as the changed source.",
    before: "The cited code was not present before this change.",
    after: "The changed source contains the cited code.",
    causalPath: "The change to src/index.ts introduces the cited code.",
    anchors: [{ revision: "head" as const, path: "src/index.ts", startLine: 1, endLine: 1, quote: "expected code" }],
  },
};

function enqueueNativeJobAtCommit(
  repositories: Repositories,
  input: {
    readonly headSha: string;
    readonly baseSha: string;
    readonly description: ReturnType<typeof createDescriptionObservationV1>;
    readonly configured?: RepositoryInput;
  },
): ReviewJob {
  const configured: RepositoryInput = input.configured ?? repository;
  repositories.upsertRepository({ ...configured, githubHost: configured.githubHost ?? "github.com" });
  repositories.insertOrGetReviewDescriptionSnapshot({
    repositoryId: configured.id,
    pullRequestNumber: 7,
    headSha: input.headSha,
    baseSha: input.baseSha,
    observedDescriptionDigest: input.description.observedDescriptionDigest,
    projectionDigest: input.description.projection.projectionDigest,
    projection: input.description.projection,
  });
  repositories.recordCiSnapshot(configured.id, 7, input.headSha, "PASSED");
  const queued = repositories.enqueueReviewForPassedHead(
    configured.id,
    7,
    input.headSha,
    {
      ...reviewJob(input.description, configured),
      baseSha: input.baseSha,
      requestEpoch: new Date().toISOString(),
    },
    undefined,
    true,
    0,
    "manual",
  );
  if (queued === null) throw new Error("expected a queued review");
  return queued;
}

async function attributionSourceFixture(kind: "introduced" | "pre_existing") {
  const root = await mkdtemp(join(tmpdir(), "parang-attribution-source-"));
  const source = join(root, "source");
  await mkdir(join(source, "src"), { recursive: true });
  await runGit(["init", "--quiet"], source);
  await runGit(["config", "user.email", "test@example.invalid"], source);
  await runGit(["config", "user.name", "Test"], source);
  if (kind === "introduced") {
    await writeFile(
      join(source, "src/feature.ts"),
      'export function load(value: string | null): string {\n  return "safe";\n}\n',
    );
    await runGit(["add", "."], source);
    await runGit(["commit", "--quiet", "-m", "base"], source);
    const base = await runGit(["rev-parse", "HEAD"], source);
    await writeFile(
      join(source, "src/feature.ts"),
      "export function load(value: string | null): string {\n  return value!.trim();\n}\n",
    );
    await runGit(["commit", "--quiet", "-am", "head"], source);
    const head = await runGit(["rev-parse", "HEAD"], source);
    return {
      root,
      source,
      base,
      mergeBase: base,
      head,
      evidencePath: "src/feature.ts",
      evidenceLine: 2,
      evidenceQuote: "return value!.trim();",
      anchorRevision: "head" as const,
      anchorPath: "src/feature.ts",
      anchorLine: 2,
      anchorQuote: "return value!.trim();",
    };
  }
  await writeFile(
    join(source, "src/guard.ts"),
    'export function itemAt(values: string[] | null, index: number): string {\n  if (!values || index < 0 || index >= values.length) return "";\n  return values[index]!.trim();\n}\n',
  );
  await runGit(["add", "."], source);
  await runGit(["commit", "--quiet", "-m", "merge base"], source);
  const mergeBase = await runGit(["rev-parse", "HEAD"], source);
  const withoutGuard =
    "export function itemAt(values: string[] | null, index: number): string {\n  return values[index]!.trim();\n}\n";
  await runGit(["checkout", "--quiet", "-b", "admitted-base", mergeBase], source);
  await writeFile(join(source, "src/guard.ts"), withoutGuard);
  await runGit(["commit", "--quiet", "-am", "admitted base"], source);
  const base = await runGit(["rev-parse", "HEAD"], source);
  await runGit(["checkout", "--quiet", "-b", "pull-request", mergeBase], source);
  await writeFile(join(source, "src/guard.ts"), withoutGuard);
  await runGit(["commit", "--quiet", "-am", "head"], source);
  const head = await runGit(["rev-parse", "HEAD"], source);
  return {
    root,
    source,
    base,
    mergeBase,
    head,
    evidencePath: "src/guard.ts",
    evidenceLine: 2,
    evidenceQuote: "return values[index]!.trim();",
    anchorRevision: "mergeBase" as const,
    anchorPath: "src/guard.ts",
    anchorLine: 2,
    anchorQuote: 'if (!values || index < 0 || index >= values.length) return "";',
  };
}

async function attributionConfirmationSourceFixture() {
  const root = await mkdtemp(join(tmpdir(), "parang-attribution-confirmation-"));
  const source = join(root, "source");
  await mkdir(join(source, "src"), { recursive: true });
  await runGit(["init", "--quiet"], source);
  await runGit(["config", "user.email", "test@example.invalid"], source);
  await runGit(["config", "user.name", "Test"], source);
  await writeFile(
    join(source, "src/lib.ts"),
    "export function read(value: string | null): string {\n  return value!.trim();\n}\n",
  );
  await writeFile(
    join(source, "src/caller.ts"),
    'import { read } from "./lib.js";\nexport function run(input: string): string {\n  return read(input.trim());\n}\n',
  );
  await runGit(["add", "."], source);
  await runGit(["commit", "--quiet", "-m", "base"], source);
  const base = await runGit(["rev-parse", "HEAD"], source);
  await writeFile(
    join(source, "src/caller.ts"),
    'import { read } from "./lib.js";\nexport function run(input: string | null): string {\n  return read(input);\n}\n',
  );
  await runGit(["commit", "--quiet", "-am", "head"], source);
  const head = await runGit(["rev-parse", "HEAD"], source);
  return { root, source, base, mergeBase: base, head };
}

for (const scenario of ["confirmed", "missing", "forged"] as const) {
  test(`controller revalidates host-confirmed independent attribution: ${scenario}`, async () => {
    const fixture = await attributionConfirmationSourceFixture();
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      markLocalReady(repositories);
      const prView = { ...pullRequest, headRefOid: fixture.head, baseRefOid: fixture.base };
      const description = createDescriptionObservationV1({ title: prView.title, body: prView.body });
      enqueueNativeJobAtCommit(repositories, {
        headSha: fixture.head,
        baseSha: fixture.base,
        description,
      });
      const job = repositories.claimNextReviewJob();
      if (!job) throw new Error("expected a claimed review");
      let posts = 0;
      const hostConfirmation = [
        {
          revision: "head",
          path: "src/caller.ts",
          startLine: 3,
          endLine: 3,
          quote: scenario === "forged" ? "return read(unsafe);" : "return read(input);",
        },
      ];
      const stdout = analysisOutput({
        headSha: fixture.head,
        baseSha: fixture.base,
        verdict: "CHANGES_REQUESTED",
        summary: "One finding.",
        findings: [
          {
            severity: "P1",
            title: "Unsafe dereference",
            explanation: "A changed caller makes the unchanged failure site reachable.",
            action: "Guard the value before dereferencing it.",
            blocking: true,
            axes: ["A1"],
            evidence: {
              revision: "head",
              path: "src/lib.ts",
              startLine: 2,
              endLine: 2,
              quote: "return value!.trim();",
            },
            attribution: {
              trigger: "A caller passes a null value to read.",
              before: "The previous caller trimmed its input and never passed null.",
              after: "The changed caller accepts null and forwards it to read.",
              causalPath: "The changed caller makes the unchanged dereference at src/lib.ts line 2 reachable.",
              anchors: [
                {
                  revision: "head",
                  path: "src/caller.ts",
                  startLine: 3,
                  endLine: 3,
                  quote: "return read(input);",
                },
              ],
            },
            ...(scenario === "missing" ? {} : { hostConfirmation }),
          },
        ],
        axes: Object.fromEntries(
          ["A1", "A2", "A3", "A4", "A5", "A6"].map((axis) => [
            axis,
            { verdict: axis === "A1" ? "CHANGES_REQUESTED" : "APPROVED", coverage: "Reviewed." },
          ]),
        ),
      });
      const runtime = await createProductionReviewWorkerRuntime({
        config: { providers: { github: {} } },
        repositories,
        environment: {
          PARANG_GITHUB_USER_TOKEN: "token",
          PARANG_WORKSPACE_ROOT: fixtureWorkspaceRoot,
          PARANG_GJC_AGENT_DIR: fixtureWorkspaceRoot,
        },
        seams: {
          gateway: nativeGateway({
            verifyUser: async () => ({ login: "reviewer" }),
            getPullRequest: async () => prView,
            getCoherentPullRequestObservation: async () => ({
              pullRequest: prView,
              checks: ciRollupChecks(null, []),
              description,
            }),
            getPullRequestReviews: async () => [],
            run: async (args: readonly string[]) => {
              if (args.includes("POST")) posts += 1;
              return { exitCode: 0, stdout: JSON.stringify({ submitted_at: new Date().toISOString() }), stderr: "" };
            },
          } as unknown as GhGateway),
          createWorktree: async () => ({
            path: fixture.source,
            mergeBaseSha: fixture.mergeBase,
            cleanup: async () => {},
          }),
          runReviewSession: async (input) => {
            expect(input.repositoryId).toBe(repository.id);
            expect(input.headSha).toBe(fixture.head);
            expect(input.baseSha).toBe(fixture.base);
            expect(input.mergeBaseSha).toBe(fixture.mergeBase);
            return { stdout, stderr: "" };
          },
        },
      });
      const execution = await runtime.executeReview(job);
      if (scenario === "confirmed") {
        expect(execution.completion).toMatchObject({ kind: "completed_publication", code: "publication_confirmed" });
        expect(posts).toBe(1);
      } else {
        expect(execution.completion).toMatchObject({
          kind: "runtime_failure",
          code: "review_analysis_failed",
          retry: "defer",
        });
        expect(posts).toBe(0);
      }
    } finally {
      database.close();
      await rm(fixture.root, { recursive: true, force: true });
    }
  });
}

for (const decision of [
  "introduced_or_worsened",
  "pre_existing",
  "attribution_unproven",
  "snapshot_error",
  "cancelled",
] as const) {
  test(`controller independently revalidates finding attribution before publication: ${decision}`, async () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      markLocalReady(repositories);
      const job = admitNativeJob(repositories);
      let posts = 0;
      const contexts: {
        cwd: string;
        repositoryId: string;
        headSha: string;
        baseSha: string;
        mergeBaseSha: string;
      }[] = [];
      const runtime = await createProductionReviewWorkerRuntime({
        config: { providers: { github: {} } },
        repositories,
        environment: {
          PARANG_GITHUB_USER_TOKEN: "token",
          PARANG_WORKSPACE_ROOT: fixtureWorkspaceRoot,
          PARANG_GJC_AGENT_DIR: "/agent",
        },
        runner: async () => ({
          exitCode: 0,
          stdout: "expected code",
          stdoutBytes: new TextEncoder().encode("expected code"),
          stderr: "",
        }),
        seams: {
          gateway: nativeGateway({
            verifyUser: async () => ({ login: "reviewer" }),
            getPullRequest: async () => pullRequest,
            getCoherentPullRequestObservation: async () => ({
              pullRequest,
              checks: ciRollupChecks(null, []),
              description: createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body }),
            }),
            run: async (args: readonly string[]) => {
              if (args.includes("POST")) posts += 1;
              return { exitCode: 0, stdout: JSON.stringify({ submitted_at: new Date().toISOString() }), stderr: "" };
            },
          } as unknown as GhGateway),
          createWorktree: async () => ({ path: "/reviews/pr7", mergeBaseSha: baseSha, cleanup: async () => {} }),
          runReviewSession: async (input) => {
            expect(input.repositoryId).toBe(repository.id);
            expect(input.headSha).toBe(headSha);
            expect(input.baseSha).toBe(baseSha);
            expect(input.mergeBaseSha).toBe(baseSha);
            return { stdout: analysisOutput({ findings: [attributionSeamFinding] }), stderr: "" };
          },
          validateAttributions: async (context, findings) => {
            contexts.push({
              cwd: context.cwd,
              repositoryId: context.repositoryId,
              headSha: context.headSha,
              baseSha: context.baseSha,
              mergeBaseSha: context.mergeBaseSha,
            });
            expect(context.signal).toBeInstanceOf(AbortSignal);
            expect(findings).toHaveLength(1);
            expect(findings[0]).toEqual({
              evidence: attributionSeamFinding.evidence,
              attribution: attributionSeamFinding.attribution,
            });
            if (decision === "snapshot_error")
              throw new ChangeInventoryError("snapshot_unavailable", "fixture snapshot unavailable");
            if (decision === "cancelled") throw new ChangeInventoryError("cancelled", "fixture cancelled");
            const kind =
              decision === "pre_existing"
                ? "pre_existing"
                : decision === "attribution_unproven"
                  ? "attribution_unproven"
                  : "introduced_or_worsened";
            return findings.map(() => ({ kind, reason: "fixture decision" }));
          },
        },
      });
      const execution = await runtime.executeReview(job);
      expect(contexts).toEqual([
        {
          cwd: "/reviews/pr7",
          repositoryId: repository.id,
          headSha,
          baseSha,
          mergeBaseSha: baseSha,
        },
      ]);
      if (decision === "introduced_or_worsened") {
        expect(execution.completion).toMatchObject({ kind: "completed_publication", code: "publication_confirmed" });
        expect(posts).toBe(1);
      } else {
        expect(execution.completion).toMatchObject({
          kind: "runtime_failure",
          code: "review_analysis_failed",
          retry: "defer",
        });
        expect(posts).toBe(0);
      }
    } finally {
      database.close();
    }
  });
}

for (const scenario of ["verified", "missing_lease"] as const) {
  test(`host publication requires verified graph metadata even without findings: ${scenario}`, async () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      markLocalReady(repositories);
      const job = admitNativeJob(repositories);
      let posts = 0;
      let attributionCalls = 0;
      const runtime = await createProductionReviewWorkerRuntime({
        config: { providers: { github: {} } },
        repositories,
        environment: {
          PARANG_GITHUB_USER_TOKEN: "token",
          PARANG_WORKSPACE_ROOT: fixtureWorkspaceRoot,
          PARANG_GJC_AGENT_DIR: "/agent",
        },
        seams: {
          gateway: nativeGateway({
            verifyUser: async () => ({ login: "reviewer" }),
            getPullRequest: async () => pullRequest,
            getCoherentPullRequestObservation: async () => ({
              pullRequest,
              checks: ciRollupChecks(null, []),
              description: createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body }),
            }),
            run: async (args: readonly string[]) => {
              if (args.includes("POST")) posts += 1;
              return { exitCode: 0, stdout: JSON.stringify({ submitted_at: new Date().toISOString() }), stderr: "" };
            },
          } as unknown as GhGateway),
          createWorktree: async () =>
            scenario === "missing_lease"
              ? ({ path: "/reviews/pr7", cleanup: async () => {} } as unknown as {
                  path: string;
                  mergeBaseSha: string;
                })
              : { path: "/reviews/pr7", mergeBaseSha: baseSha, cleanup: async () => {} },
          runReviewSession: async () => ({ stdout: analysisOutput(), stderr: "" }),
          validateAttributions: async () => {
            attributionCalls += 1;
            throw new Error("no-finding publication must not build an attribution snapshot");
          },
        },
      });
      const execution = await runtime.executeReview(job);
      expect(attributionCalls).toBe(0);
      if (scenario === "verified") {
        expect(execution.completion).toMatchObject({ kind: "completed_publication", code: "publication_confirmed" });
        expect(posts).toBe(1);
      } else {
        expect(execution.completion).toMatchObject({
          kind: "runtime_failure",
          code: "review_analysis_failed",
          retry: "defer",
        });
        expect(posts).toBe(0);
      }
    } finally {
      database.close();
    }
  });
}

for (const scenario of [
  "introduced",
  "unproven",
  "confirmation_evidence_failure",
  "snapshot",
  "cancelled",
  "cancelled_decision",
  "missing",
] as const) {
  test(`remote controller attribution validates against retained evidence: ${scenario}`, async () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      const environment = readyRemoteReviewEnvironment(repositories);
      admitNativeJob(repositories, repository, new Date().toISOString(), false);
      const job = repositories.claimNextReviewJob();
      if (!job?.claimToken || !job.environmentIncarnation || !job.preparationDeadline)
        throw new Error("Expected a claimed remote preparation");
      const { claimToken, environmentIncarnation } = job;
      const descriptorDigest = "d".repeat(64);
      const graph = { headSha, baseSha, mergeBaseSha: scenario === "missing" ? "" : baseSha };
      const stdout = scenario === "missing" ? analysisOutput() : analysisOutput({ findings: [attributionSeamFinding] });
      const result: ReviewAgentResult = {
        category: "analysis_completed",
        analysis: stdout,
        diagnostic: "remote execution drained",
        sourceDigest: sha256Hex(canonicalizeJson(graph)),
        synthesisDigest: nativeAnalysisDigest(parseNativeReviewAnalysis(stdout, headSha, baseSha)),
      };
      const delivery = {
        attemptId: claimToken,
        environmentId: environment.id,
        agentIncarnation: environmentIncarnation,
        descriptorDigest,
        resultDigest: reviewAgentResultDigest(result),
      };
      let rejections = 0;
      let acknowledgements = 0;
      let posts = 0;
      let attributionCalls = 0;
      const contexts: { cwd: string; repositoryId: string; mergeBaseSha: string }[] = [];
      const compute: RemoteReviewCompute = {
        execute: async (input) => {
          input.onPreparationStage?.("descriptor");
          expect(
            repositories.computeEnvironments.transitionReservation(claimToken, "RESERVED", "DISPATCHING", {
              agentId: "remote-agent",
              agentIncarnation: environmentIncarnation,
              descriptorDigest,
            }),
          ).toBeTrue();
          input.onPreparationDispatched?.(60_000);
          expect(
            repositories.computeEnvironments.transitionReservation(claimToken, "DISPATCHING", "RUNNING"),
          ).toBeTrue();
          input.onExecutionAdmitted?.(5_000);
          return {
            kind: "analysis_completed",
            stdout,
            result,
            delivery,
            postResultDeadlinePerfNow: performance.now() + 5_000,
          };
        },
        acknowledge: async (accepted) => {
          acknowledgements += 1;
          expect(accepted).toEqual(delivery);
        },
        reject: async (rejected) => {
          rejections += 1;
          expect(rejected).toEqual(delivery);
        },
      };
      const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
      const evidenceDir = join(fixtureWorkspaceRoot, ".repository-evidence", claimToken);
      const runtime = await createProductionReviewWorkerRuntime({
        config: { providers: { github: {} } },
        repositories,
        remoteReviewCompute: compute,
        runner: async () => ({
          exitCode: 0,
          stdout: "expected code",
          stdoutBytes: new TextEncoder().encode("expected code"),
          stderr: "",
        }),
        environment: { PARANG_GITHUB_USER_TOKEN: "publisher-secret", PARANG_WORKSPACE_ROOT: fixtureWorkspaceRoot },
        seams: {
          gateway: nativeGateway({
            verifyUser: async () => ({ id: "101", login: "reviewer" }),
            getPullRequest: async () => pullRequest,
            getCoherentPullRequestObservation: async () => ({
              pullRequest,
              description,
              checks: ciRollupChecks(null, []),
            }),
            getPullRequestReviews: async () => [],
            run: async (args: readonly string[]) => {
              if (args.includes("POST")) posts += 1;
              return { exitCode: 0, stdout: JSON.stringify({ submitted_at: new Date().toISOString() }), stderr: "" };
            },
          } as unknown as GhGateway),
          prepareRemoteEvidence: async () => ({
            attemptId: claimToken,
            generationId: "test-generation",
            gitDir: evidenceDir,
            graph,
          }),
          createWorktree: async () => {
            throw new Error("remote assignment must not create a local checkout");
          },
          runReviewSession: async () => {
            throw new Error("remote assignment must not start local GJC");
          },
          validateAttributions: async (context, findings) => {
            attributionCalls += 1;
            contexts.push({ cwd: context.cwd, repositoryId: context.repositoryId, mergeBaseSha: context.mergeBaseSha });
            if (scenario === "snapshot")
              throw new ChangeInventoryError("snapshot_unavailable", "fixture snapshot unavailable");
            if (scenario === "cancelled") throw new ChangeInventoryError("cancelled", "fixture cancelled");
            if (scenario === "cancelled_decision")
              return findings.map(() => ({ kind: "attribution_unproven" as const, reason: "cancelled" }));
            if (scenario === "confirmation_evidence_failure")
              return findings.map(() => ({
                kind: "attribution_unproven" as const,
                reason: "independent_confirmation_evidence_unverified",
              }));
            if (scenario === "unproven")
              return findings.map(() => ({ kind: "attribution_unproven" as const, reason: "evidence_quote_mismatch" }));
            return findings.map(() => ({ kind: "introduced_or_worsened" as const, reason: "fixture decision" }));
          },
        },
      });
      const execution = await runtime.executeReview(job);
      expect(contexts).toEqual(
        scenario === "missing" ? [] : [{ cwd: evidenceDir, repositoryId: repository.id, mergeBaseSha: baseSha }],
      );
      expect(attributionCalls).toBe(scenario === "missing" ? 0 : 1);
      if (scenario === "introduced") {
        expect(execution.completion).toMatchObject({ kind: "completed_publication", code: "publication_confirmed" });
        expect(acknowledgements).toBe(1);
        expect(rejections).toBe(0);
        expect(posts).toBe(1);
      } else {
        expect(execution.completion).toMatchObject({
          kind: "runtime_failure",
          code: "review_analysis_failed",
          retry: "defer",
        });
        expect(acknowledgements).toBe(0);
        expect(rejections).toBe(scenario === "unproven" || scenario === "confirmation_evidence_failure" ? 1 : 0);
        expect(posts).toBe(0);
        expect(database.sqlite.query("SELECT * FROM review_publication_intents").all()).toEqual([]);
      }
    } finally {
      database.close();
    }
  });
}

for (const kind of ["introduced", "pre_existing"] as const) {
  test(`controller classifies surviving findings against the verified local Git source: ${kind}`, async () => {
    const fixture = await attributionSourceFixture(kind);
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      markLocalReady(repositories);
      const prView = { ...pullRequest, headRefOid: fixture.head, baseRefOid: fixture.base };
      const description = createDescriptionObservationV1({ title: prView.title, body: prView.body });
      enqueueNativeJobAtCommit(repositories, {
        headSha: fixture.head,
        baseSha: fixture.base,
        description,
      });
      const job = repositories.claimNextReviewJob();
      if (!job) throw new Error("expected a claimed review");
      let posts = 0;
      const stdout = analysisOutput({
        headSha: fixture.head,
        baseSha: fixture.base,
        verdict: "CHANGES_REQUESTED",
        summary: "One finding.",
        findings: [
          {
            severity: "P1",
            title: "Unsafe dereference",
            explanation: "The cited behavior is reachable from the changed code.",
            action: "Guard the value before dereferencing it.",
            blocking: true,
            axes: ["A1"],
            evidence: {
              revision: "head",
              path: fixture.evidencePath,
              startLine: fixture.evidenceLine,
              endLine: fixture.evidenceLine,
              quote: fixture.evidenceQuote,
            },
            attribution: {
              trigger: "A caller reaches the dereference with a null value.",
              before: "The previous implementation returned a safe value.",
              after: "The changed implementation dereferences the caller value without a guard.",
              causalPath: "The change to the feature reaches the cited failure site.",
              anchors: [
                {
                  revision: fixture.anchorRevision,
                  path: fixture.anchorPath,
                  startLine: fixture.anchorLine,
                  endLine: fixture.anchorLine,
                  quote: fixture.anchorQuote,
                },
              ],
            },
          },
        ],
      });
      const runtime = await createProductionReviewWorkerRuntime({
        config: { providers: { github: {} } },
        repositories,
        environment: {
          PARANG_GITHUB_USER_TOKEN: "token",
          PARANG_WORKSPACE_ROOT: fixtureWorkspaceRoot,
          PARANG_GJC_AGENT_DIR: fixtureWorkspaceRoot,
        },
        seams: {
          gateway: nativeGateway({
            verifyUser: async () => ({ login: "reviewer" }),
            getPullRequest: async () => prView,
            getCoherentPullRequestObservation: async () => ({
              pullRequest: prView,
              checks: ciRollupChecks(null, []),
              description,
            }),
            getPullRequestReviews: async () => [],
            run: async (args: readonly string[]) => {
              if (args.includes("POST")) posts += 1;
              return { exitCode: 0, stdout: JSON.stringify({ submitted_at: new Date().toISOString() }), stderr: "" };
            },
          } as unknown as GhGateway),
          createWorktree: async () => ({
            path: fixture.source,
            mergeBaseSha: fixture.mergeBase,
            cleanup: async () => {},
          }),
          runReviewSession: async (input) => {
            expect(input.repositoryId).toBe(repository.id);
            expect(input.headSha).toBe(fixture.head);
            expect(input.baseSha).toBe(fixture.base);
            expect(input.mergeBaseSha).toBe(fixture.mergeBase);
            return { stdout, stderr: "" };
          },
        },
      });
      const execution = await runtime.executeReview(job);
      if (kind === "introduced") {
        expect(execution.completion).toMatchObject({ kind: "completed_publication", code: "publication_confirmed" });
        expect(posts).toBe(1);
      } else {
        expect(execution.completion).toMatchObject({
          kind: "runtime_failure",
          code: "review_analysis_failed",
          retry: "defer",
        });
        expect((execution.detail as unknown as { error?: string }).error).toContain('"attribution":"pre_existing"');
        expect(posts).toBe(0);
      }
    } finally {
      database.close();
      await rm(fixture.root, { recursive: true, force: true });
    }
  });
}

test("review worker rejects durable host drift before reading pull requests or creating source work", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const job = admitNativeJob(repositories, { ...repository, githubHost: "ghe.example" });
    let pullRequestReads = 0;
    let coherentReads = 0;
    let worktrees = 0;
    let launches = 0;
    const gateway = nativeGateway({
      verifyUser: async () => ({ login: "reviewer" }),
      getPullRequest: async () => {
        pullRequestReads += 1;
        return pullRequest;
      },
      getCoherentPullRequestObservation: async () => {
        coherentReads += 1;
        return {
          pullRequest,
          checks: ciRollupChecks(null, []),
          description: createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body }),
        };
      },
    } as unknown as GhGateway);
    const runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} } },
      repositories,
      environment: {
        PARANG_GITHUB_USER_TOKEN: "github-token",
        PARANG_WORKSPACE_ROOT: fixtureWorkspaceRoot,
        PARANG_GJC_AGENT_DIR: "/gjc-agent",
      },
      seams: {
        gateway,
        createWorktree: async () => {
          worktrees += 1;
          return { path: "/reviews/pr7", mergeBaseSha: baseSha, cleanup: async () => {} };
        },
        runReviewSession: async () => {
          launches += 1;
          return { stdout: analysisOutput(), stderr: "" };
        },
      },
    });

    const execution = await runtime.executeReview(job);
    expect(execution.completion).toMatchObject({ kind: "stale_policy", code: "review_config_changed" });
    expect(pullRequestReads).toBe(0);
    expect(coherentReads).toBe(0);
    expect(worktrees).toBe(0);
    expect(launches).toBe(0);
  } finally {
    database.close();
  }
});

test("review worker rejects a reloaded provider-host change before GitHub reads", async () => {
  const database = new ParangDatabase(":memory:");
  const configPath = join(fixtureWorkspaceRoot, "host-drift.json");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const job = admitNativeJob(repositories, { ...repository, githubHost: "github.com" });
    const configText = (apiUrl?: string) =>
      JSON.stringify({
        providers: { github: apiUrl === undefined ? {} : { apiUrl } },
        gjc: { preset: "review-luna" },
      });
    await writeFile(configPath, configText());
    let pullRequestReads = 0;
    let coherentReads = 0;
    let worktrees = 0;
    const gateway = nativeGateway({
      verifyUser: async () => ({ login: "reviewer" }),
      getPullRequest: async () => {
        pullRequestReads += 1;
        return pullRequest;
      },
      getCoherentPullRequestObservation: async () => {
        coherentReads += 1;
        return {
          pullRequest,
          checks: ciRollupChecks(null, []),
          description: createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body }),
        };
      },
    } as unknown as GhGateway);
    const runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} } },
      configPath,
      repositories,
      environment: {
        PARANG_GITHUB_USER_TOKEN: "github-token",
        PARANG_WORKSPACE_ROOT: fixtureWorkspaceRoot,
        PARANG_GJC_AGENT_DIR: "/gjc-agent",
      },
      seams: {
        gateway,
        createWorktree: async () => {
          worktrees += 1;
          return { path: "/reviews/pr7", mergeBaseSha: baseSha, cleanup: async () => {} };
        },
        runReviewSession: async () => ({ stdout: analysisOutput(), stderr: "" }),
      },
    });

    await writeFile(configPath, configText("https://ghe.example"));
    const execution = await runtime.executeReview(job);
    expect(execution.completion).toMatchObject({ kind: "stale_policy", code: "review_config_changed" });
    expect(pullRequestReads).toBe(0);
    expect(coherentReads).toBe(0);
    expect(worktrees).toBe(0);
  } finally {
    database.close();
  }
});

async function waitingDisplayFixture(mode: "request-only" | "manual" | "optional" = "request-only") {
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  markLocalReady(repositories);
  const configured = { ...repository, githubHost: "github.com", requirePassedCi: mode === "request-only" };
  repositories.upsertRepository(configured);
  repositories.upsertReviewRequest({
    repositoryId: repository.id,
    pullRequestNumber: 7,
    headSha,
    source: "poll",
    requestedAt: "2026-12-01T00:00:00.000Z",
    requestEpoch: "2026-12-01T00:00:00.000Z",
    requestAuthority: "assignment",
  });
  let queuedJob: ReviewJob | undefined;
  if (mode !== "request-only") {
    const stored = repositories.getRepository(repository.id);
    if (!stored?.reviewConfigId || !stored.policyDigest)
      throw new Error("waiting fixture requires current durable review identity");
    const description = createDescriptionObservationV1(pullRequest);
    repositories.insertOrGetReviewDescriptionSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      baseSha,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      projection: description.projection,
    });
    const identity = {
      baseSha,
      reviewConfigId: stored.reviewConfigId,
      policyDigest: stored.policyDigest,
      requestEpoch: "2026-12-01T00:00:00.000Z",
      ciFingerprint: sha256Hex(canonicalizeJson({ headSha, status: "PENDING", running: false })),
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
    };
    const requestAuthority = mode === "manual" ? "manual" : "assignment";
    const job = repositories.recordCiAndEnqueue(
      repository.id,
      7,
      headSha,
      "PENDING",
      undefined,
      identity,
      false,
      false,
      0,
      identity.ciFingerprint,
      identity,
      requestAuthority,
    );
    if (!job || job.state !== "QUEUED" || !job.evidenceEpoch)
      throw new Error("expected canonical queued optional/admitted manual waiting job");
    expect(job).toMatchObject({ baseSha, requestAuthority, requestEpoch: identity.requestEpoch });
    expect(repositories.getActiveReviewJobForHead(repository.id, 7, headSha)?.id).toBe(job.id);
    const captured = repositories.captureWaitingMergeabilityAuthority(repository.id, 7, headSha);
    if (!captured || captured.baseSha !== baseSha || captured.requestAuthority !== requestAuthority)
      throw new Error("expected job-backed exact-base waiting display authority");
    queuedJob = job;
    if (mode === "manual") repositories.upsertRepository({ ...configured, enabled: false, listed: false });
  }
  let mergeable = "CONFLICTING";
  let remoteHeadSha = headSha;
  let remoteBaseSha = baseSha;
  let observedAt: string | undefined = new Date().toISOString();
  let failure: unknown;
  let passed = false;
  let duringRead = () => {};
  let duringPullRequestRead = async () => {};
  let reads = 0;
  const gateway = nativeGateway({
    verifyUser: async () => ({ id: "101", login: "reviewer" }),
    getPullRequest: async () => {
      const result = { ...pullRequest, mergeable, headRefOid: remoteHeadSha, baseRefOid: remoteBaseSha };
      await duringPullRequestRead();
      return result;
    },
    getPullRequestReviewRequests: async () => [{ login: "reviewer", requestedAt: "2026-12-01T00:00:00.000Z" }],
    getPullRequestReviews: async () => [],
    getCoherentPullRequestObservation: async () => {
      reads++;
      duringRead();
      if (failure) throw failure;
      return {
        pullRequest: { ...pullRequest, mergeable, headRefOid: remoteHeadSha, baseRefOid: remoteBaseSha },
        checks: ciRollupChecks(passed ? "SUCCESS" : "PENDING", [
          {
            name: "CI",
            state: passed ? "SUCCESS" : "PENDING",
            bucket: passed ? "pass" : "pending",
            running: false,
            link: null,
          },
        ]),
        description: createDescriptionObservationV1(pullRequest),
        ...(observedAt === undefined ? {} : { mergeabilityObservedAt: observedAt }),
      };
    },
  } as unknown as GhGateway);
  const runtime = await createProductionControlRuntime({
    config: { providers: { github: {} } },
    repositories,
    environment: { PARANG_GITHUB_USER_TOKEN: "token" },
    seams: { gateway },
  });
  const display = () =>
    database.sqlite
      .query<Record<string, unknown>, []>(
        "SELECT * FROM pull_request_mergeability_display_v1 WHERE repository_id = 'repo-1' AND pull_request_number = 7",
      )
      .get();
  const refresh = async () => {
    const observation = await runtime.refreshCi(configured, 7, headSha);
    if (observation) processCiObservation(repositories, observation);
    return observation;
  };
  return {
    database,
    repositories,
    configured,
    queuedJob,
    runtime,
    display,
    refresh,
    setMergeable: (value: string) => {
      mergeable = value;
    },
    setRemoteHead: (value: string) => {
      remoteHeadSha = value;
    },
    setRemoteBase: (value: string) => {
      remoteBaseSha = value;
    },
    passCi: () => {
      passed = true;
    },
    setObservedAt: (value: string | undefined) => {
      observedAt = value;
    },
    fail: (error: unknown) => {
      failure = error;
    },
    duringRead: (callback: () => void) => {
      duringRead = callback;
    },
    duringPullRequestRead: (callback: () => Promise<void>) => {
      duringPullRequestRead = callback;
    },
    reads: () => reads,
  };
}

for (const entrypoint of ["single", "batch"] as const) {
  test(`waiting mergeability capture failure preserves valid production ${entrypoint} CI without retry`, async () => {
    const fixture = await waitingDisplayFixture();
    const capture = spyOn(fixture.repositories, "captureWaitingMergeabilityAuthority").mockImplementation(() => {
      throw new Error("display capture unavailable");
    });
    try {
      const observation =
        entrypoint === "single"
          ? await fixture.runtime.refreshCi(fixture.configured, 7, headSha)
          : (await fixture.runtime.refreshCiBatch!(fixture.configured, [{ pullRequestNumber: 7, headSha }])).get(
              `7:${headSha}`,
            );
      expect(observation?.status).toBe("PENDING");
      expect(observation?.waitingMergeability).toBeUndefined();
      expect(capture).toHaveBeenCalledTimes(1);
      expect(fixture.reads()).toBe(1);
      if (!observation) throw new Error("valid CI observation was discarded");
      processCiObservation(fixture.repositories, observation);
      expect(fixture.database.sqlite.query("SELECT status FROM ci_snapshots").all()).toEqual([{ status: "PENDING" }]);
      expect(fixture.database.sqlite.query("SELECT COUNT(*) AS count FROM review_jobs").get()).toEqual({ count: 0 });
      fixture.fail(new Error("original CI read failed"));
      const failing =
        entrypoint === "single"
          ? fixture.runtime.refreshCi(fixture.configured, 7, headSha)
          : fixture.runtime.refreshCiBatch!(fixture.configured, [{ pullRequestNumber: 7, headSha }]);
      await expect(failing).rejects.toThrow("original CI read failed");
      expect(capture).toHaveBeenCalledTimes(2);
      expect(fixture.database.sqlite.query("SELECT COUNT(*) AS count FROM ci_snapshots").get()).toEqual({ count: 1 });
    } finally {
      capture.mockRestore();
      fixture.database.close();
    }
  });
}

for (const negative of ["UNKNOWN", "MERGEABLE"] as const) {
  test(`waiting mergeability lifecycle reuses fresh ${negative} CI evidence without a duplicate display GET`, async () => {
    const fixture = await waitingDisplayFixture();
    let stop: ReturnType<typeof startDaemonLifecycle> | undefined;
    try {
      await fixture.refresh();
      fixture.setMergeable(negative);
      let ciReads = 0;
      let displayReads = 0;
      stop = startDaemonLifecycle(fixture.repositories, {
        reconciliationIntervalMs: 120_000,
        refreshCi: async (...args) => {
          ciReads++;
          return fixture.runtime.refreshCi(...args);
        },
        refreshWaitingMergeability: async (...args) => {
          displayReads++;
          await fixture.runtime.refreshWaitingMergeability!(...args);
        },
      });
      await stop.startupReady;
      expect(ciReads).toBe(1);
      expect(displayReads).toBe(0);
      // UNKNOWN says nothing about the conflict the first read found, which is still current.
      expect(fixture.display()?.mergeability ?? null).toBe(negative === "UNKNOWN" ? "CONFLICTING" : null);
    } finally {
      await stop?.();
      fixture.database.close();
    }
  });
}

test("waiting mergeability production carries a fresh authenticated conflict through CI persistence without changing CI", async () => {
  const fixture = await waitingDisplayFixture();
  try {
    const observation = await fixture.refresh();
    expect(observation?.status).toBe("PENDING");
    expect(fixture.display()).toMatchObject({ mergeability: "CONFLICTING", head_sha: headSha, base_sha: baseSha });
    expect(fixture.database.sqlite.query("SELECT status FROM ci_snapshots").all()).toEqual([{ status: "PENDING" }]);
    expect(fixture.database.sqlite.query("SELECT COUNT(*) AS count FROM review_jobs").get()).toEqual({ count: 0 });
    expect(fixture.repositories.dashboardStatus().cards[0]).toMatchObject({ kind: "CONFLICTING", lane: "Inactive" });
  } finally {
    fixture.database.close();
  }
});

test("waiting mergeability production clears original display authority on MERGEABLE", async () => {
  const fixture = await waitingDisplayFixture();
  try {
    await fixture.refresh();
    expect(fixture.display()?.mergeability).toBe("CONFLICTING");
    fixture.setMergeable("MERGEABLE");
    await fixture.refresh();
    expect(fixture.display()?.mergeability ?? null).toBeNull();
  } finally {
    fixture.database.close();
  }
});

for (const silent of ["UNKNOWN", "error", "missing timestamp", "expired timestamp"] as const) {
  test(`waiting mergeability production leaves a current conflict as committed on ${silent}`, async () => {
    const fixture = await waitingDisplayFixture();
    try {
      await fixture.refresh();
      const committed = fixture.display() as { mergeability: string | null };
      expect(committed.mergeability).toBe("CONFLICTING");
      if (silent === "error") fixture.fail(new Error("authenticated remote read failed"));
      else if (silent === "missing timestamp") fixture.setObservedAt(undefined);
      else if (silent === "expired timestamp") fixture.setObservedAt(new Date(Date.now() - 120_001).toISOString());
      else fixture.setMergeable(silent);
      if (silent === "error") await expect(fixture.refresh()).rejects.toThrow("authenticated remote read failed");
      else await fixture.refresh();
      const observation = (row: unknown) => {
        const { display_cursor: _cursor, commit_order: _order, ...rest } = row as Record<string, unknown>;
        return rest;
      };
      expect(observation(fixture.display())).toEqual(observation(committed));
    } finally {
      fixture.database.close();
    }
  });
}

test("waiting mergeability production clears at exactly 120000ms without extending source freshness", async () => {
  const fixture = await waitingDisplayFixture();
  try {
    await fixture.refresh();
    expect(fixture.display()?.mergeability).toBe("CONFLICTING");
    const observedAt = new Date().toISOString();
    fixture.setObservedAt(observedAt);
    const clock = spyOn(Date, "now").mockReturnValue(Date.parse(observedAt) + 120_000);
    try {
      await fixture.refresh();
      expect(fixture.display()?.mergeability ?? null).toBeNull();
    } finally {
      clock.mockRestore();
    }
  } finally {
    fixture.database.close();
  }
});

test("waiting mergeability production commits no 120000ms old read although the read names a longer lifetime", async () => {
  const fixture = await waitingDisplayFixture();
  try {
    const refresh = async () => {
      const observation = await fixture.runtime.refreshCi(fixture.configured, 7, headSha, false, {
        waitingMergeabilityLifetimeMs: 480_000,
      });
      if (observation) processCiObservation(fixture.repositories, observation);
    };
    await refresh();
    expect(fixture.display()?.mergeability).toBe("CONFLICTING");
    const observedAt = new Date().toISOString();
    fixture.setObservedAt(observedAt);
    const clock = spyOn(Date, "now").mockReturnValue(Date.parse(observedAt) + 120_000 - 1);
    try {
      await refresh();
      const committed = fixture.display();
      expect(committed).toMatchObject({ mergeability: "CONFLICTING", observed_at: observedAt });
      // Not committed: the conflict keeps the read time and the stamp of the read that found it.
      clock.mockReturnValue(Date.parse(observedAt) + 120_000);
      await refresh();
      const observation = (row: unknown) => {
        const { display_cursor: _cursor, commit_order: _order, ...rest } = row as Record<string, unknown>;
        return rest;
      };
      expect(observation(fixture.display())).toEqual(observation(committed));
      // Past that stamp the same old read clears it.
      clock.mockReturnValue(Date.parse(observedAt) + 480_000);
      await refresh();
      expect(fixture.display()?.mergeability ?? null).toBeNull();
    } finally {
      clock.mockRestore();
    }
  } finally {
    fixture.database.close();
  }
});

for (const path of ["CI", "display-only"] as const) {
  for (const drift of ["head", "base"] as const) {
    test(`waiting mergeability production ${path} clears the original conflict after ${drift} drift`, async () => {
      const fixture = await waitingDisplayFixture("optional");
      try {
        const stored = fixture.repositories.getRepository(repository.id);
        if (!stored) throw new Error("expected durable drift fixture repository");
        const config = policyRepository(stored);
        const original = fixture.repositories.captureWaitingMergeabilityAuthority(repository.id, 7, headSha);
        if (!original || original.baseSha !== baseSha)
          throw new Error("expected original admitted exact-head/base display authority");
        await fixture.runtime.refreshWaitingMergeability!(config, original);
        expect(fixture.display()?.mergeability).toBe("CONFLICTING");
        const beforeCi = fixture.database.sqlite.query("SELECT * FROM ci_snapshots").all();
        if (drift === "head") fixture.setRemoteHead("e".repeat(40));
        else fixture.setRemoteBase("f".repeat(40));
        if (path === "display-only") {
          const captured = fixture.repositories.captureWaitingMergeabilityAuthority(repository.id, 7, headSha);
          if (!captured) throw new Error("expected captured pre-drift display authority");
          await fixture.runtime.refreshWaitingMergeability!(config, captured);
          expect(fixture.database.sqlite.query("SELECT * FROM ci_snapshots").all()).toEqual(beforeCi);
        } else await fixture.refresh();
        expect(fixture.display()?.mergeability ?? null).toBeNull();
      } finally {
        fixture.database.close();
      }
    });

    test(`waiting mergeability production ${path} clears a conflict committed with a lifetime at once after ${drift} drift`, async () => {
      const fixture = await waitingDisplayFixture("optional");
      try {
        const stored = fixture.repositories.getRepository(repository.id);
        if (!stored) throw new Error("expected durable drift fixture repository");
        const config = policyRepository(stored);
        const lifetimeMs = 480_000;
        const displayRead = async (): Promise<void> => {
          const captured = fixture.repositories.captureWaitingMergeabilityAuthority(repository.id, 7, headSha);
          if (!captured || captured.baseSha !== baseSha)
            throw new Error("expected admitted exact-head/base display authority");
          await fixture.runtime.refreshWaitingMergeability!(config, captured, lifetimeMs);
        };
        await displayRead();
        const committed = fixture.display() as { mergeability: string; observed_at: string; expires_at: string };
        expect(committed.mergeability).toBe("CONFLICTING");
        expect(Date.parse(committed.expires_at) - Date.parse(committed.observed_at)).toBe(lifetimeMs);
        if (drift === "head") fixture.setRemoteHead("e".repeat(40));
        else fixture.setRemoteBase("f".repeat(40));
        if (path === "display-only") await displayRead();
        else {
          const observation = await fixture.runtime.refreshCi(fixture.configured, 7, headSha, false, {
            waitingMergeabilityLifetimeMs: lifetimeMs,
          });
          if (observation) processCiObservation(fixture.repositories, observation);
        }
        expect(fixture.display()?.mergeability ?? null).toBeNull();
        expect(Date.now()).toBeLessThan(Date.parse(committed.expires_at));
        expect(
          fixture.repositories
            .dashboardStatus()
            .cards.map(({ kind }) => kind)
            .includes("CONFLICTING"),
        ).toBe(false);
      } finally {
        fixture.database.close();
      }
    });
  }
}

test("waiting mergeability production stamps the lifetime a read names on the conflict or the clear it commits", async () => {
  const fixture = await waitingDisplayFixture();
  try {
    const stored = fixture.repositories.getRepository(repository.id);
    if (!stored) throw new Error("expected durable fixture repository");
    const lifetimeMs = 480_000;
    const committed = () => {
      const row = fixture.display() as { mergeability: string | null; observed_at: string; expires_at: string | null };
      return {
        mergeability: row.mergeability,
        lifetimeMs: row.expires_at === null ? null : Date.parse(row.expires_at) - Date.parse(row.observed_at),
      };
    };
    const reads = {
      CI: async (waitingMergeabilityLifetimeMs?: number) => {
        fixture.setObservedAt(new Date().toISOString());
        const observation = await fixture.runtime.refreshCi(
          fixture.configured,
          7,
          headSha,
          false,
          waitingMergeabilityLifetimeMs === undefined ? {} : { waitingMergeabilityLifetimeMs },
        );
        if (observation) processCiObservation(fixture.repositories, observation);
      },
      "display-only": async (waitingMergeabilityLifetimeMs?: number) => {
        const captured = fixture.repositories.captureWaitingMergeabilityAuthority(repository.id, 7, headSha);
        if (!captured) throw new Error("expected request-only display authority");
        await fixture.runtime.refreshWaitingMergeability!(
          policyRepository(stored),
          captured,
          waitingMergeabilityLifetimeMs,
        );
      },
    };
    for (const [path, read] of Object.entries(reads)) {
      fixture.setMergeable("CONFLICTING");
      await read(lifetimeMs);
      expect({ path, ...committed() }).toEqual({ path, mergeability: "CONFLICTING", lifetimeMs });
      // A read that names no lifetime leaves none: the row falls back to the commit freshness.
      await read();
      expect({ path, ...committed() }).toEqual({ path, mergeability: "CONFLICTING", lifetimeMs: null });
      fixture.setMergeable("MERGEABLE");
      await read(lifetimeMs);
      expect({ path, ...committed() }).toEqual({ path, mergeability: null, lifetimeMs });
      await read();
      expect({ path, ...committed() }).toEqual({ path, mergeability: null, lifetimeMs: null });
    }
    // A read that ends without an observation clears with the lifetime it named, however it ends,
    // except that one which says nothing about the conflict leaves a current conflict as it is.
    const conflict = async () => {
      fixture.setMergeable("CONFLICTING");
      await reads.CI(lifetimeMs);
      expect(committed()).toEqual({ mergeability: "CONFLICTING", lifetimeMs });
    };
    // Mergeable, committed without a lifetime: what a clear stamps shows on the row.
    const unstamped = async () => {
      fixture.setMergeable("MERGEABLE");
      await reads.CI();
      expect(committed()).toEqual({ mergeability: null, lifetimeMs: null });
    };
    const endings: readonly [string, () => void, () => Promise<unknown>, () => void][] = [
      [
        "no observation time",
        () => fixture.setObservedAt(undefined),
        () =>
          fixture.runtime
            .refreshCi(fixture.configured, 7, headSha, false, { waitingMergeabilityLifetimeMs: lifetimeMs })
            .then((observation) => observation && processCiObservation(fixture.repositories, observation)),
        () => fixture.setObservedAt(new Date().toISOString()),
      ],
      [
        "read failed",
        () => fixture.fail(new Error("fixture coherent read unavailable")),
        async () => {
          await expect(reads.CI(lifetimeMs)).rejects.toThrow("fixture coherent read unavailable");
        },
        () => fixture.fail(undefined),
      ],
      [
        "batch failed",
        () => fixture.fail(new Error("fixture coherent read unavailable")),
        async () => {
          await expect(
            fixture.runtime.refreshCiBatch!(fixture.configured, [{ pullRequestNumber: 7, headSha }], {
              waitingMergeabilityLifetimeMs: lifetimeMs,
            }),
          ).rejects.toThrow("fixture coherent read unavailable");
        },
        () => fixture.fail(undefined),
      ],
    ];
    for (const [ended, arrange, end, restore] of endings) {
      await conflict();
      arrange();
      await end();
      expect({ ended, ...committed() }).toEqual({ ended, mergeability: "CONFLICTING", lifetimeMs });
      restore();
      await unstamped();
      arrange();
      await end();
      expect({ ended, ...committed() }).toEqual({ ended, mergeability: null, lifetimeMs });
      restore();
    }
    await conflict();
    fixture.setRemoteHead("e".repeat(40));
    await reads.CI(lifetimeMs);
    expect({ ended: "head moved", ...committed() }).toEqual({ ended: "head moved", mergeability: null, lifetimeMs });
    fixture.setRemoteHead(headSha);
  } finally {
    fixture.database.close();
  }
});

test("waiting mergeability production cannot attach buffered conflict to a replaced request or recapture its cursor", async () => {
  const fixture = await waitingDisplayFixture();
  try {
    fixture.duringRead(() =>
      fixture.repositories.upsertReviewRequest({
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha,
        source: "poll",
        requestedAt: "2026-12-02T00:00:00.000Z",
        requestEpoch: "2026-12-02T00:00:00.000Z",
        requestAuthority: "assignment",
      }),
    );
    await fixture.refresh();
    expect(fixture.display()?.mergeability ?? null).toBeNull();
  } finally {
    fixture.database.close();
  }
});

test("waiting mergeability production display persistence errors do not discard valid CI or rejuvenate old evidence", async () => {
  const fixture = await waitingDisplayFixture();
  try {
    await fixture.refresh();
    const oldDisplay = fixture.display();
    const commit = spyOn(fixture.repositories, "commitWaitingMergeabilityIfCurrent").mockImplementation(() => {
      throw new Error("fixture display-only commit unavailable");
    });
    try {
      expect((await fixture.refresh())?.status).toBe("PENDING");
      expect(fixture.database.sqlite.query("SELECT COUNT(*) AS count FROM ci_snapshots").get()).toEqual({ count: 2 });
      expect(fixture.display()).toEqual(oldDisplay);
    } finally {
      commit.mockRestore();
    }
    fixture.setMergeable("UNKNOWN");
    const clear = spyOn(fixture.repositories, "clearWaitingMergeabilityUnlessConflictCurrent").mockImplementation(
      () => {
        throw new Error("fixture display-only clear unavailable");
      },
    );
    try {
      expect((await fixture.refresh())?.status).toBe("PENDING");
      expect(fixture.database.sqlite.query("SELECT COUNT(*) AS count FROM ci_snapshots").get()).toEqual({ count: 3 });
      expect(fixture.display()).toEqual(oldDisplay);
    } finally {
      clear.mockRestore();
    }
  } finally {
    fixture.database.close();
  }
});

test("waiting mergeability production refuses its old display capture after its own CI admission changes authority", async () => {
  const fixture = await waitingDisplayFixture();
  try {
    fixture.passCi();
    const observation = await fixture.refresh();
    expect(observation?.status).toBe("PASSED");
    expect(fixture.database.sqlite.query("SELECT state FROM review_jobs").all()).toEqual([{ state: "QUEUED" }]);
    expect(fixture.display()?.mergeability ?? null).toBeNull();
  } finally {
    fixture.database.close();
  }
});

test("waiting mergeability display-only reads fence delayed heads while failed CI is backed off", async () => {
  const fixture = await waitingDisplayFixture();
  let release = () => {};
  try {
    fixture.setMergeable("UNKNOWN");
    fixture.repositories.recordCiSnapshot(repository.id, 7, headSha, "FAILED", undefined, false, undefined, {
      ...fixture.configured,
      displayCiObservedAt: new Date().toISOString(),
    });
    const authority = fixture.repositories.captureWaitingMergeabilityAuthority(repository.id, 7, headSha);
    if (!authority) throw new Error("expected waiting display authority");
    await fixture.runtime.refreshWaitingMergeability!(fixture.configured, authority);
    const card = () => fixture.repositories.dashboardStatus().cards[0];
    expect(card()).toMatchObject({ kind: "CI_BLOCKED", lane: "Inactive", headSha });
    const beforeCi = fixture.database.sqlite.query("SELECT * FROM ci_snapshots").all();
    const beforeJobs = fixture.database.sqlite.query("SELECT * FROM review_jobs").all();

    let started = () => {};
    const readStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    const delayed = new Promise<void>((resolve) => {
      release = resolve;
    });
    fixture.duringPullRequestRead(async () => {
      started();
      await delayed;
    });
    const oldRead = fixture.runtime.refreshWaitingMergeability!(fixture.configured, authority);
    await readStarted;
    fixture.duringPullRequestRead(async () => {});
    fixture.setRemoteHead("b".repeat(40));
    await fixture.runtime.refreshWaitingMergeability!(fixture.configured, authority);
    expect(card()).toMatchObject({ kind: "REQUESTED_AWAITING_CI", lane: "Queued" });
    release();
    await oldRead;
    expect(card()).toMatchObject({ kind: "REQUESTED_AWAITING_CI", lane: "Queued" });
    expect(fixture.database.sqlite.query("SELECT * FROM ci_snapshots").all()).toEqual(beforeCi);
    expect(fixture.database.sqlite.query("SELECT * FROM review_jobs").all()).toEqual(beforeJobs);
    expect(fixture.reads()).toBe(0);
  } finally {
    release();
    fixture.database.close();
  }
});

test("waiting mergeability production display-only callback refreshes request-only authority without a CI write", async () => {
  const fixture = await waitingDisplayFixture();
  try {
    const authority = fixture.repositories.captureWaitingMergeabilityAuthority(repository.id, 7, headSha);
    expect(authority).toBeDefined();
    const callback = fixture.runtime.refreshWaitingMergeability;
    expect(typeof callback).toBe("function");
    await callback!(fixture.configured, authority!);
    expect(fixture.display()?.mergeability).toBe("CONFLICTING");
    expect(fixture.database.sqlite.query("SELECT COUNT(*) AS count FROM ci_snapshots").get()).toEqual({ count: 0 });
    expect(fixture.database.sqlite.query("SELECT COUNT(*) AS count FROM review_jobs").get()).toEqual({ count: 0 });
  } finally {
    fixture.database.close();
  }
});

test("waiting mergeability production display-only refresh accepts real NULL policy without inventing CI authority", async () => {
  const fixture = await waitingDisplayFixture();
  try {
    fixture.database.sqlite
      .query("UPDATE repositories SET review_config_id = NULL, policy_digest = NULL WHERE id = ?")
      .run(repository.id);
    const authority = fixture.repositories.captureWaitingMergeabilityAuthority(repository.id, 7, headSha);
    if (!authority) throw new Error("expected request-only NULL-policy display authority");
    const stored = fixture.repositories.getRepository(repository.id);
    if (!stored) throw new Error("expected durable display fixture repository");
    await fixture.runtime.refreshWaitingMergeability!(policyRepository(stored), authority);
    expect(fixture.display()?.mergeability).toBe("CONFLICTING");
    expect(fixture.database.sqlite.query("SELECT COUNT(*) AS count FROM ci_snapshots").get()).toEqual({ count: 0 });
    expect(
      fixture.database.sqlite
        .query("SELECT review_config_id, policy_digest FROM repositories WHERE id = ?")
        .get(repository.id),
    ).toEqual({ review_config_id: null, policy_digest: null });
  } finally {
    fixture.database.close();
  }
});

for (const mode of ["manual", "optional"] as const) {
  test(`waiting mergeability production display-only refresh retains ${mode} waiting authority independently of CI admission`, async () => {
    const fixture = await waitingDisplayFixture(mode);
    try {
      const authority = fixture.repositories.captureWaitingMergeabilityAuthority(repository.id, 7, headSha);
      if (!authority || !fixture.queuedJob) throw new Error("expected admitted waiting display authority");
      expect(fixture.repositories.getActiveReviewJobForHead(repository.id, 7, headSha)?.id).toBe(fixture.queuedJob.id);
      expect(authority).toMatchObject({ baseSha, requestAuthority: mode === "manual" ? "manual" : "assignment" });
      const beforeCi = fixture.database.sqlite.query("SELECT * FROM ci_snapshots").all();
      const beforeJobs = fixture.database.sqlite.query("SELECT * FROM review_jobs").all();
      const callback = fixture.runtime.refreshWaitingMergeability;
      expect(typeof callback).toBe("function");
      const stored = fixture.repositories.getRepository(repository.id);
      if (!stored) throw new Error("expected durable display fixture repository");
      await callback!(policyRepository(stored), authority);
      expect(fixture.display()?.mergeability).toBe("CONFLICTING");
      expect(fixture.database.sqlite.query("SELECT * FROM ci_snapshots").all()).toEqual(beforeCi);
      expect(fixture.database.sqlite.query("SELECT * FROM review_jobs").all()).toEqual(beforeJobs);
    } finally {
      fixture.database.close();
    }
  });
}

test.each(
  (["rest_check_runs", "graphql_status_check_rollup"] as const).flatMap((ciSource) =>
    (["success", "failure", "rate_limited"] as const).flatMap((outcome) =>
      (["single", "batch"] as const).map((entrypoint) => [ciSource, outcome, entrypoint] as const),
    ),
  ),
)("production records logical CI metrics for %s %s %s", async (ciSource, outcome, entrypoint) => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const configured = { ...repository, ciSource, githubHost: "github.com", requirePassedCi: true };
    repositories.upsertRepository(configured);
    const registry = new PrometheusMetrics();
    const calls: string[] = [];
    const readChecks = async (mode: string) => {
      calls.push(mode);
      if (outcome !== "success")
        throw new Error(outcome === "rate_limited" ? "API rate limit exceeded" : "check observation failed");
      return ciRollupChecks("SUCCESS", [{ name: "CI", state: "success", bucket: "pass", running: false, link: null }]);
    };
    const coherent: NonNullable<GhGateway["getCoherentPullRequestObservation"]> = async (pr, sha, observe) => ({
      pullRequest,
      checks: await observe(pr, sha),
      description: createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body }),
    });
    const gateway = nativeGateway({
      verifyUser: async () => ({ login: "reviewer" }),
      getPullRequest: async () => pullRequest,
      getPullRequestReviews: async () => [],
      getPullRequestReviewRequests: async () => [],
      getCoherentPullRequestObservation: coherent,
      getPullRequestRestChecks: () => readChecks("rest_check_runs"),
      getPullRequestGraphQlChecks: () => readChecks("graphql_status_check_rollup"),
    } as unknown as GhGateway);
    const runtime = await createProductionControlRuntime({
      config: { providers: { github: {} }, gjc: { preset: "review-luna" } },
      repositories,
      metrics: new ControlPlaneMetrics(registry),
      environment: { PARANG_GITHUB_USER_TOKEN: "github-token" },
      seams: { gateway },
    });
    const result =
      entrypoint === "batch"
        ? runtime.refreshCiBatch!(configured, [{ pullRequestNumber: 7, headSha }])
        : runtime.refreshCi(configured, 7, headSha);
    if (outcome === "success") await result;
    else
      await expect(result).rejects.toThrow(
        outcome === "rate_limited" ? "API rate limit exceeded" : "check observation failed",
      );
    expect(calls).toEqual([ciSource]);
    const metrics = registry.render();
    expect(metrics).toContain(`parang_api_requests_total{operation="pr_check_observation",outcome="${outcome}"} 1`);
    expect(metrics).toContain(
      `operation="${entrypoint === "batch" ? "refresh_ci_batch" : "refresh_ci"}",outcome="${outcome}"`,
    );
    expect(metrics).not.toContain('operation="rest_check_runs"');
    expect(metrics).not.toContain('operation="graphql_check_rollup"');
  } finally {
    database.close();
  }
});

async function ciRefreshBracketFixture(
  database: ParangDatabase,
  ciSource: NonNullable<RepositoryInput["ciSource"]> = "rest_check_runs",
) {
  const repositories = new Repositories(database);
  markLocalReady(repositories);
  const settings = { ...repository, ciSource, requirePassedCi: true, githubHost: "github.com" };
  const configured = { ...settings, reviewConfigId: policyReviewConfigId(settings, "github.com") };
  const requestedAt = "2026-12-01T00:00:00.000Z";
  repositories.upsertRepository(configured);
  repositories.upsertReviewRequest({
    repositoryId: configured.id,
    pullRequestNumber: 7,
    headSha,
    requestedAt,
    requestEpoch: requestedAt,
    source: "poll",
    requestAuthority: "assignment",
  });

  const calls: string[] = [];
  const remote = {
    before: {} as Record<string, unknown>,
    after: {} as Record<string, unknown>,
    rollupHead: headSha,
    rollupBase: baseSha,
    failed: false,
    awaitingApproval: false,
    hasNextPage: false,
    diagnosticRateLimited: false,
    diagnosticSummary: null as string | null,
    afterError: undefined as Error | undefined,
    onInitialRead: undefined as (() => void) | undefined,
    onCheckRead: undefined as (() => void) | undefined,
    onClosingRead: undefined as (() => void) | undefined,
  };
  const result = (value: unknown) => ({ exitCode: 0, stdout: JSON.stringify(value), stderr: "" });
  const runner: CommandRunner = async ({ args }) => {
    const afterRollup = calls.includes("api graphql");
    const command = args.slice(0, 2).join(" ");
    calls.push(command);
    switch (command) {
      case "api user":
        return result({ id: 101, login: "reviewer" });
      case "pr view":
        if (calls.length === 1) remote.onInitialRead?.();
        if (afterRollup && remote.afterError) throw remote.afterError;
        expect(args[2]).toBe("7");
        if (afterRollup) remote.onClosingRead?.();
        return result({
          ...pullRequest,
          author: { login: pullRequest.authorLogin },
          reviewRequests: [{ __typename: "User", login: "reviewer" }],
          ...(afterRollup ? remote.after : remote.before),
        });
      case "api graphql": {
        expect(args).toContain("number=7");
        remote.onCheckRead?.();
        const build = { __typename: "StatusContext", context: "build", state: "SUCCESS", targetUrl: null };
        const failedTest = {
          __typename: "CheckRun",
          databaseId: 1,
          name: "test",
          status: "COMPLETED",
          conclusion: "FAILURE",
          completedAt: requestedAt,
          detailsUrl: null,
          checkSuite: { workflowRun: null },
        };
        const commit = {
          id: "commit-node-7",
          oid: remote.rollupHead,
          checkSuites: {
            nodes: [{ status: "COMPLETED", conclusion: "ACTION_REQUIRED", checkRuns: { totalCount: 0 } }],
          },
          statusCheckRollup: {
            state: remote.awaitingApproval ? "EXPECTED" : remote.failed ? "FAILURE" : "SUCCESS",
            contexts: {
              pageInfo: { hasNextPage: remote.hasNextPage, endCursor: null },
              nodes: remote.awaitingApproval ? [] : remote.failed ? [build, failedTest] : [build],
            },
          },
        };
        return result({
          data: {
            repository: {
              pullRequest: {
                headRefOid: remote.rollupHead,
                baseRefOid: remote.rollupBase,
                commits: { nodes: [{ commit }] },
              },
            },
          },
        });
      }
      case "api repos/acme/widget/check-runs/1":
        if (remote.diagnosticRateLimited)
          return { exitCode: 1, stdout: "", stderr: "HTTP 403: API rate limit exceeded; retry after 60" };
        return result({
          id: 1,
          head_sha: headSha,
          output: { summary: remote.diagnosticSummary, annotations_count: 0 },
        });
      case "api repos/acme/widget/pulls/7/reviews?per_page=100":
        return result([
          [
            {
              id: 1,
              commit_id: headSha,
              state: "CHANGES_REQUESTED",
              user: { login: "reviewer" },
              submitted_at: requestedAt,
            },
          ],
        ]);
      case "api repos/acme/widget/pulls/7":
        return result({ commits: 1 });
      case "api repos/acme/widget/pulls/7/commits?per_page=100":
        return result([[{ sha: headSha }]]);
      default:
        throw new Error(`unexpected CI refresh command: ${args.join(" ")}`);
    }
  };
  const registry = new PrometheusMetrics();
  const runtime = await createProductionControlRuntime({
    config: { providers: { github: {} } },
    repositories,
    runner,
    metrics: new ControlPlaneMetrics(registry),
    environment: { PARANG_GITHUB_USER_TOKEN: "fixture-token" },
  });
  expect(calls).toEqual(["api user"]);
  const refresh = (reuseNegativeCheckDiagnostics = false, expectedHeadSha = headSha) => {
    calls.length = 0;
    return runtime.refreshCi(configured, 7, expectedHeadSha, false, { reuseNegativeCheckDiagnostics });
  };
  return { calls, configured, refresh, remote, repositories, requestedAt, registry, runtime };
}

const ciRefreshBracketCalls = ["pr view", "api graphql", "pr view"];

type CiRefreshBracketFixture = Awaited<ReturnType<typeof ciRefreshBracketFixture>>;

async function bracketRefreshLifecycleDiagnostic(
  database: ParangDatabase,
  mutateRemote: (remote: CiRefreshBracketFixture["remote"]) => void,
) {
  const fixture = await ciRefreshBracketFixture(database);
  const { configured, repositories, remote, calls, runtime } = fixture;
  repositories.recordCiSnapshot(configured.id, 7, headSha, "PENDING", undefined, false, undefined, configured);
  const generation = repositories.captureDashboardHeadRead(configured.id, 7);
  expect(repositories.commitDashboardHeadRead(configured.id, 7, generation, headSha)).toBeTrue();
  const authority = repositories.captureWaitingMergeabilityAuthority(configured.id, 7, headSha);
  if (!authority) throw new Error("expected waiting display authority");
  expect(
    repositories.commitWaitingMergeabilityIfCurrent(authority, {
      headSha,
      baseSha,
      mergeability: "CONFLICTING",
      observedAt: new Date().toISOString(),
    }),
  ).toBe("applied");
  mutateRemote(remote);
  calls.length = 0;
  const before = {
    ci: database.sqlite.query("SELECT * FROM ci_snapshots").all(),
    jobs: database.sqlite.query("SELECT * FROM review_jobs").all(),
    requests: repositories.listOpenReviewRequests(configured.id),
  };
  const diagnoses: Record<string, unknown>[] = [];
  const stop = startDaemonLifecycle(repositories, {
    refreshCi: runtime.refreshCi,
    ...(runtime.rateLimitGate === undefined ? {} : { rateLimitGate: runtime.rateLimitGate }),
    reconciliationIntervalMs: 600_000,
    diagnose: (diagnostic) => diagnoses.push(diagnostic as unknown as Record<string, unknown>),
  });
  try {
    await stop.startupReady;
  } finally {
    await stop();
  }
  return { ...fixture, diagnoses, before };
}

function assertBracketRefreshDiagnosticDidNotPromote(
  database: ParangDatabase,
  fixture: Awaited<ReturnType<typeof bracketRefreshLifecycleDiagnostic>>,
  observedHead: string,
  rejectedBase?: string,
) {
  expect(
    database.sqlite
      .query(
        "SELECT COUNT(*) AS count FROM dashboard_current_heads WHERE repository_id = ? AND pull_request_number = 7 AND lower(head_sha) = ? AND confirmed_at IS NOT NULL",
      )
      .get(fixture.configured.id, observedHead),
  ).toEqual({ count: 0 });
  expect(
    database.sqlite
      .query("SELECT head_sha FROM dashboard_current_heads WHERE repository_id = ? AND pull_request_number = 7")
      .all(fixture.configured.id),
  ).toEqual([{ head_sha: headSha }]);
  expect(
    database.sqlite.query("SELECT COUNT(*) AS count FROM ci_snapshots WHERE lower(head_sha) = ?").get(observedHead),
  ).toEqual({ count: 0 });
  const display = database.sqlite
    .query(
      "SELECT head_sha, base_sha FROM pull_request_mergeability_display_v1 WHERE repository_id = ? AND pull_request_number = 7",
    )
    .all(fixture.configured.id) as { head_sha: string; base_sha: string }[];
  for (const row of display) {
    expect(row.head_sha).not.toBe(observedHead);
    if (rejectedBase !== undefined) expect(row.base_sha).not.toBe(rejectedBase);
  }
  expect(database.sqlite.query("SELECT * FROM ci_snapshots").all()).toEqual(fixture.before.ci);
  expect(database.sqlite.query("SELECT * FROM review_jobs").all()).toEqual(fixture.before.jobs);
  expect(fixture.repositories.listOpenReviewRequests(fixture.configured.id)).toEqual(fixture.before.requests);
}

test.each([
  "rest_check_runs",
  "graphql_status_check_rollup",
] as const)("exact refreshCi uses three GraphQL-related round trips in %s and preserves configured diagnostics", async (ciSource) => {
  const database = new ParangDatabase(":memory:");
  try {
    const { calls, refresh, remote, requestedAt, registry } = await ciRefreshBracketFixture(database, ciSource);
    await expect(refresh()).resolves.toMatchObject({
      status: "PASSED",
      headSha,
      baseSha,
      requestAuthority: "assignment",
      requestEpoch: requestedAt,
    });
    expect(calls).toEqual(ciRefreshBracketCalls);
    expect(registry.render()).toContain(
      'parang_api_requests_total{operation="pr_check_observation",outcome="success"} 1',
    );

    remote.failed = true;
    remote.diagnosticSummary = "requires needs-human";
    const rest = ciSource === "rest_check_runs";
    await expect(refresh()).resolves.toMatchObject({
      status: "FAILED",
      failedChecks: rest ? [] : [{ name: "test" }],
    });
    expect(calls).toEqual(
      rest ? ["pr view", "api graphql", "api repos/acme/widget/check-runs/1", "pr view"] : ciRefreshBracketCalls,
    );
  } finally {
    database.close();
  }
});

test("exact refreshCi preserves negative diagnostic reuse and approval waiting", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const { calls, refresh, remote } = await ciRefreshBracketFixture(database);
    remote.failed = true;
    await expect(refresh()).resolves.toMatchObject({ status: "FAILED" });
    expect(calls).toEqual(["pr view", "api graphql", "api repos/acme/widget/check-runs/1", "pr view"]);
    await expect(refresh(true)).resolves.toMatchObject({ status: "FAILED" });
    expect(calls).toEqual(ciRefreshBracketCalls);
    remote.awaitingApproval = true;
    await expect(refresh()).resolves.toMatchObject({ status: "PENDING", ciApprovalWaiting: true });
    expect(calls).toEqual(ciRefreshBracketCalls);
  } finally {
    database.close();
  }
});

test("exact refreshCi rejects an incomplete page and keeps the shared gate on a diagnostic rate limit", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const { calls, refresh, remote, registry } = await ciRefreshBracketFixture(database);
    remote.hasNextPage = true;
    await expect(refresh()).rejects.toThrow("pagination cursor is missing");
    expect(calls).toEqual(["pr view", "api graphql"]);
    remote.hasNextPage = false;
    remote.failed = true;
    remote.diagnosticRateLimited = true;
    await expect(refresh()).rejects.toBeInstanceOf(GhRateLimitedError);
    expect(calls).toEqual(["pr view", "api graphql", "api repos/acme/widget/check-runs/1"]);
    await expect(refresh()).rejects.toBeInstanceOf(GhRateLimitedError);
    expect(calls).toEqual([]);
    expect(registry.render()).toContain(
      'parang_api_requests_total{operation="pr_check_observation",outcome="failure"} 1',
    );
    expect(registry.render()).toContain(
      'parang_api_requests_total{operation="pr_check_observation",outcome="rate_limited"} 1',
    );
  } finally {
    database.close();
  }
});

test.each([
  false,
  true,
])("exact refreshCi clears an obsolete conflict without erasing a newer commit: %s", async (refreshDisplayDuringRead) => {
  const database = new ParangDatabase(":memory:");
  try {
    const { refresh, remote, repositories } = await ciRefreshBracketFixture(database);
    const replacementBase = "d".repeat(40);
    const commitConflict = (base: string) => {
      const authority = repositories.captureWaitingMergeabilityAuthority(repository.id, 7, headSha);
      if (!authority) throw new Error("expected waiting display authority");
      expect(
        repositories.commitWaitingMergeabilityIfCurrent(authority, {
          headSha,
          baseSha: base,
          mergeability: "CONFLICTING",
          observedAt: new Date().toISOString(),
        }),
      ).toBe("applied");
    };
    commitConflict(baseSha);
    const readDisplay = () =>
      database.sqlite.query("SELECT mergeability, base_sha FROM pull_request_mergeability_display_v1").get();
    expect(readDisplay()).toEqual({ mergeability: "CONFLICTING", base_sha: baseSha });
    remote.rollupBase = replacementBase;
    remote.after = { baseRefOid: replacementBase };
    if (refreshDisplayDuringRead) remote.onInitialRead = () => commitConflict(replacementBase);
    await expect(refresh()).rejects.toMatchObject({ kind: "base_drift" });
    expect(readDisplay()).toMatchObject(
      refreshDisplayDuringRead ? { mergeability: "CONFLICTING", base_sha: replacementBase } : { mergeability: null },
    );
  } finally {
    database.close();
  }
});

test.each(["rollupHead", "rollupBase"] as const)("exact refreshCi refuses A→B→A drift at %s", async (field) => {
  const database = new ParangDatabase(":memory:");
  try {
    const { calls, refresh, remote } = await ciRefreshBracketFixture(database);
    remote[field] = "d".repeat(40);
    await expect(refresh()).rejects.toThrow(field === "rollupHead" ? "requested exact SHA" : "head or base changed");
    expect(calls).toEqual(field === "rollupHead" ? ["pr view", "api graphql"] : ciRefreshBracketCalls);
    remote[field] = field === "rollupHead" ? headSha : baseSha;
    await expect(refresh()).resolves.toMatchObject({ status: "PASSED", baseSha });
    expect(calls).toEqual(ciRefreshBracketCalls);
  } finally {
    database.close();
  }
});

test("concrete control refresh rollup head mismatch diagnoses head drift without promoting evidence or extra reads", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const observedHead = "c".repeat(40);
    const fixture = await bracketRefreshLifecycleDiagnostic(database, (remote) => {
      remote.rollupHead = observedHead;
    });
    expect(fixture.calls).toEqual(["pr view", "api graphql"]);
    expect(fixture.diagnoses).toHaveLength(1);
    expect(fixture.diagnoses[0]).toMatchObject({
      component: "reconciliation",
      operation: "refresh",
      repositoryId: fixture.configured.id,
      pullRequestNumber: 7,
      phase: "reread",
      reason: "head_drift",
      expectedHeadPrefix: headSha.slice(0, 12),
      observedHeadPrefix: observedHead.slice(0, 12),
    });
    const error = fixture.diagnoses[0]!.error;
    expect(error).toBeInstanceOf(Error);
    if (!(error instanceof Error)) throw new Error("Missing diagnostic exception");
    expect(error.message).toContain("Pull request head does not match the requested exact SHA");
    assertBracketRefreshDiagnosticDidNotPromote(database, fixture, observedHead);
  } finally {
    database.close();
  }
});

test("concrete control base recheck head drift diagnoses the PR and prefixes without promoting evidence or extra reads", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const observedHead = "c".repeat(40);
    const rejectedBase = "d".repeat(40);
    const fixture = await bracketRefreshLifecycleDiagnostic(database, (remote) => {
      remote.rollupHead = headSha;
      remote.rollupBase = rejectedBase;
      remote.after = { headRefOid: observedHead, baseRefOid: rejectedBase };
    });
    expect(fixture.calls).toEqual(ciRefreshBracketCalls);
    expect(fixture.diagnoses).toHaveLength(1);
    expect(fixture.diagnoses[0]).toMatchObject({
      component: "reconciliation",
      operation: "refresh",
      repositoryId: fixture.configured.id,
      pullRequestNumber: 7,
      phase: "reread",
      reason: "head_drift",
      expectedHeadPrefix: headSha.slice(0, 12),
      observedHeadPrefix: observedHead.slice(0, 12),
    });
    const error = fixture.diagnoses[0]!.error;
    expect(error).toBeInstanceOf(Error);
    if (!(error instanceof Error)) throw new Error("Missing diagnostic exception");
    expect(error.message).toContain("Pull request head changed while observing CI");
    assertBracketRefreshDiagnosticDidNotPromote(database, fixture, observedHead, rejectedBase);
  } finally {
    database.close();
  }
});

test.each([
  [{ body: "edited body" }, "description_drift"],
  [{ state: "CLOSED" }, "state_drift"],
  [{ isDraft: true }, "draft_drift"],
  [{ author: { login: "different-author" } }, "state_drift"],
  [{ headRefOid: "d".repeat(40) }, "head_drift"],
  [{ baseRefOid: "d".repeat(40) }, "base_drift"],
] as const)("exact refreshCi rejects drift between initial and final PR views: %j", async (after, kind) => {
  const database = new ParangDatabase(":memory:");
  try {
    const { calls, refresh, remote } = await ciRefreshBracketFixture(database);
    remote.after = after;
    await expect(refresh()).rejects.toMatchObject({ kind });
    expect(calls).toEqual(ciRefreshBracketCalls);
  } finally {
    database.close();
  }
});

test.each([
  [{ state: "CLOSED" }, { status: "STALE", staleReason: "closed" }],
  [{ state: "MERGED" }, { status: "MERGED", reviewState: "CHANGES_REQUESTED" }],
  [{ headRefOid: "d".repeat(40) }, undefined],
  [{ isDraft: true }, undefined],
] as const)("exact refreshCi omits CI but preserves terminal history on first view: %j", async (before, ended) => {
  const database = new ParangDatabase(":memory:");
  try {
    const { calls, refresh, remote } = await ciRefreshBracketFixture(database);
    remote.before = before;
    const observation = await refresh();
    if (ended === undefined) expect(observation).toBeUndefined();
    else expect(observation).toMatchObject({ status: "CANCELLED", endedPullRequest: ended });
    expect(calls).toEqual(
      ended?.status === "MERGED"
        ? [
            "pr view",
            "api repos/acme/widget/pulls/7/reviews?per_page=100",
            "api repos/acme/widget/pulls/7",
            "api repos/acme/widget/pulls/7/commits?per_page=100",
          ]
        : ["pr view"],
    );
  } finally {
    database.close();
  }
});

test("exact refreshCi fences an eligible job admitted while the initial read was in flight when its after read fails", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const { calls, refresh, remote, repositories } = await ciRefreshBracketFixture(database);
    const passed = await refresh();
    if (passed === undefined) throw new Error("expected a passing CI observation to admit during the next read");
    remote.onInitialRead = () => {
      expect(processCiObservation(repositories, passed).job).toMatchObject({ state: "QUEUED" });
    };
    const failure = new Error("final PR read unavailable");
    remote.afterError = failure;
    await expect(refresh()).rejects.toBe(failure);
    expect(calls).toEqual(ciRefreshBracketCalls);
    expect(repositories.claimNextReviewJob()).toBeNull();
    expect(database.sqlite.query("SELECT status FROM ci_snapshots ORDER BY rowid DESC LIMIT 1").get()).toEqual({
      status: "PENDING",
    });
  } finally {
    database.close();
  }
});

test("exact refreshCi revokes carried head A before checks and keeps it hidden when the rollup returns A for expected B", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const { calls, configured, refresh, remote, repositories } = await ciRefreshBracketFixture(database);
    const expectedHead = "d".repeat(40);
    repositories.recordCiSnapshot(repository.id, 7, headSha, "FAILED", undefined, false, undefined, {
      ...configured,
      displayCiObservedAt: new Date().toISOString(),
    });
    const generation = repositories.captureDashboardHeadRead(repository.id, 7);
    expect(repositories.commitDashboardHeadRead(repository.id, 7, generation, headSha)).toBeTrue();
    const card = () => repositories.dashboardStatus().cards.find((item) => item.pullRequestNumber === 7);
    const confirmedHead = () =>
      database.sqlite
        .query(
          "SELECT head_sha FROM dashboard_current_heads WHERE repository_id = ? AND pull_request_number = 7 AND confirmed_at IS NOT NULL",
        )
        .get(repository.id);
    expect(card()).toMatchObject({ kind: "CI_BLOCKED", headSha });
    expect(confirmedHead()).toEqual({ head_sha: headSha });
    const ciBefore = database.sqlite.query("SELECT * FROM ci_snapshots").all();
    const jobsBefore = database.sqlite.query("SELECT * FROM review_jobs").all();
    const requestsBefore = repositories.listOpenReviewRequests(repository.id);
    remote.before = { headRefOid: expectedHead };
    remote.rollupHead = headSha;
    remote.rollupBase = baseSha;
    let duringChecks: { blocked: boolean; confirmed: unknown } | undefined;
    remote.onCheckRead = () => {
      duringChecks = { blocked: card()?.kind === "CI_BLOCKED", confirmed: confirmedHead() };
    };
    await expect(refresh(false, expectedHead)).rejects.toThrow("requested exact SHA");
    expect(calls).toEqual(["pr view", "api graphql"]);
    expect(duringChecks).toEqual({ blocked: false, confirmed: null });
    expect(card()?.kind).not.toBe("CI_BLOCKED");
    expect(confirmedHead()).toBeNull();
    expect(database.sqlite.query("SELECT * FROM ci_snapshots").all()).toEqual(ciBefore);
    expect(database.sqlite.query("SELECT * FROM review_jobs").all()).toEqual(jobsBefore);
    expect(repositories.listOpenReviewRequests(repository.id)).toEqual(requestsBefore);
  } finally {
    database.close();
  }
});

test("deferred A→B→A webhook failure flushes the opening B revocation and clears carried A confirmation", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const configured = { ...repository, requirePassedCi: true, githubHost: "github.com", useWebhook: true };
    repositories.upsertRepository(configured);
    const requestedAt = new Date().toISOString();
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestAuthority: "assignment",
      requestedAt,
      requestEpoch: requestedAt,
    });
    repositories.recordCiSnapshot(repository.id, 7, headSha, "FAILED", undefined, false, undefined, {
      ...configured,
      displayCiObservedAt: requestedAt,
    });
    const generation = repositories.captureDashboardHeadRead(repository.id, 7);
    expect(repositories.commitDashboardHeadRead(repository.id, 7, generation, headSha)).toBeTrue();
    const card = () => repositories.dashboardStatus().cards.find((item) => item.pullRequestNumber === 7);
    expect(card()).toMatchObject({ kind: "CI_BLOCKED", headSha });
    const ciBefore = database.sqlite.query("SELECT * FROM ci_snapshots").all();
    const jobsBefore = database.sqlite.query("SELECT * FROM review_jobs").all();
    const requestsBefore = repositories.listOpenReviewRequests(repository.id);
    const newHead = "d".repeat(40);
    const result = (value: unknown) => ({ exitCode: 0, stdout: JSON.stringify(value), stderr: "" });
    const runner: CommandRunner = async ({ args }) => {
      const command = args.slice(0, 2).join(" ");
      switch (command) {
        case "api user":
          return result({ id: 101, login: "reviewer" });
        case "pr view":
          expect(args[2]).toBe("7");
          return result({
            ...pullRequest,
            headRefOid: newHead,
            author: { login: pullRequest.authorLogin },
            reviewRequests: [{ __typename: "User", login: "reviewer" }],
          });
        case "api repos/acme/widget/pulls?state=open&per_page=100&page=1":
          return result([
            {
              number: 7,
              head: { sha: newHead },
              base: { sha: baseSha },
              requested_reviewers: [{ login: "reviewer" }],
              user: { login: pullRequest.authorLogin },
              draft: false,
            },
          ]);
        case "api repos/acme/widget/pulls/7/reviews?per_page=100":
        case "api repos/acme/widget/issues/7/timeline?per_page=100":
          return result([]);
        case "api graphql": {
          expect(args).toContain("number=7");
          const commit = {
            id: "commit-node-7",
            oid: headSha,
            checkSuites: { nodes: [] },
            statusCheckRollup: {
              state: "SUCCESS",
              contexts: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [{ __typename: "StatusContext", context: "build", state: "SUCCESS", targetUrl: null }],
              },
            },
          };
          return result({
            data: {
              repository: {
                pullRequest: {
                  headRefOid: headSha,
                  baseRefOid: baseSha,
                  commits: { nodes: [{ commit }] },
                },
              },
            },
          });
        }
        default:
          throw new Error(`unexpected deferred A→B→A command: ${args.join(" ")}`);
      }
    };
    const runtime = await createProductionControlRuntime({
      config: { providers: { github: {} } },
      repositories,
      runner,
      environment: { PARANG_GITHUB_USER_TOKEN: "token" },
    });
    await expect(
      dispatchDaemonWebhook(repositories, runtime, {
        deliveryId: "deferred-a-b-a-revocation",
        event: "pull_request",
        payload: {
          action: "synchronize",
          number: 7,
          repository: { full_name: "acme/widget", html_url: "https://github.com/acme/widget" },
          pull_request: { number: 7, head: { sha: newHead }, base: { sha: baseSha } },
        },
      } as never),
    ).rejects.toThrow("requested exact SHA");
    expect(
      database.sqlite
        .query(
          "SELECT head_sha, confirmed_at FROM dashboard_current_heads WHERE repository_id = ? AND pull_request_number = 7",
        )
        .get(repository.id),
    ).toEqual({ head_sha: headSha, confirmed_at: null });
    expect(card()?.kind).not.toBe("CI_BLOCKED");
    expect(database.sqlite.query("SELECT * FROM ci_snapshots").all()).toEqual(ciBefore);
    expect(database.sqlite.query("SELECT * FROM review_jobs").all()).toEqual(jobsBefore);
    expect(repositories.listOpenReviewRequests(repository.id)).toEqual(requestsBefore);
  } finally {
    database.close();
  }
});

test("exact refreshCi paused while its closing PR view is in flight records one logical check failure without approval or admission", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const { calls, refresh, remote, repositories, registry } = await ciRefreshBracketFixture(database);
    const ciBefore = database.sqlite.query("SELECT * FROM ci_snapshots").all();
    const jobsBefore = database.sqlite.query("SELECT * FROM review_jobs").all();
    const requestsBefore = repositories.listOpenReviewRequests(repository.id);
    let pausedDuringClosingRead = false;
    remote.onClosingRead = () => {
      expect(calls).toEqual(ciRefreshBracketCalls);
      pausedDuringClosingRead = true;
      expect(repositories.setRepositoryManaged(repository.id, false, 0)).toMatchObject({
        kind: "updated",
        managed: false,
      });
    };
    await expect(refresh()).rejects.toThrow("is paused");
    expect(pausedDuringClosingRead).toBeTrue();
    expect(calls).toEqual(ciRefreshBracketCalls);
    const metrics = registry.render();
    expect(metrics.split("\n").filter((line) => line.includes('operation="pr_check_observation"'))).toEqual([
      'parang_api_requests_total{operation="pr_check_observation",outcome="failure"} 1',
    ]);
    expect(metrics).toContain('parang_api_requests_total{operation="refresh_ci",outcome="failure"} 1');
    expect(metrics).not.toContain('operation="refresh_ci",outcome="success"');
    expect(database.sqlite.query("SELECT * FROM ci_snapshots").all()).toEqual(ciBefore);
    expect(database.sqlite.query("SELECT * FROM review_jobs").all()).toEqual(jobsBefore);
    expect(database.sqlite.query("SELECT COUNT(*) AS count FROM review_runs").get()).toEqual({ count: 0 });
    expect(database.sqlite.query("SELECT COUNT(*) AS count FROM review_publication_intents").get()).toEqual({
      count: 0,
    });
    expect(database.sqlite.query("SELECT COUNT(*) AS count FROM action_reservations").get()).toEqual({ count: 0 });
    expect(repositories.listOpenReviewRequests(repository.id)).toEqual(requestsBefore);
  } finally {
    database.close();
  }
});

test.each([
  ["detail_error", "single"],
  ["annotation_error", "single"],
  ["malformed_detail", "single"],
  ["rate_limit", "single"],
  ["annotation_rate_limit", "single"],
  ["rate_limit", "batch"],
  ["annotation_rate_limit", "batch"],
  ["rate_limit", "batch_buffer"],
  ["annotation_rate_limit", "batch_buffer"],
] as const)("observed CI failure replaces prior queued PASS despite optional %s (%s)", async (failure, entrypoint) => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const rateLimited = failure === "rate_limit" || failure === "annotation_rate_limit";
    const buffered = entrypoint === "batch_buffer";
    const settings = { ...repository, requirePassedCi: true, githubHost: "github.com" };
    const configured = { ...settings, reviewConfigId: policyReviewConfigId(settings, "github.com") };
    repositories.upsertRepository(configured);
    // Single refresh also exercises an initial PR read under the already-closed
    // shared gate. Buffered passes instead observe PR 7 before PR 8 trips it.
    const numbers = rateLimited && (entrypoint === "single" || buffered) ? [7, 8] : [7];
    const limitedNumber = buffered ? 8 : 7;
    const requestedAt = new Date().toISOString();
    for (const number of numbers)
      repositories.upsertReviewRequest({
        repositoryId: repository.id,
        pullRequestNumber: number,
        headSha,
        source: "poll",
        requestAuthority: "assignment",
        requestedAt,
        requestEpoch: requestedAt,
      });
    let failed = false;
    let limited = rateLimited;
    let confirmations = 0;
    let limitedCommandCount: number | undefined;
    let checkError: unknown;
    let initialReadError: unknown;
    const commands: string[][] = [];
    const completedFailedObservations: number[] = [];
    const result = (value: unknown) => ({ exitCode: 0, stdout: JSON.stringify(value), stderr: "" });
    const observedGateway = createGhGateway(
      { kind: "github_user", token: "github-token" },
      async ({ args }) => {
        commands.push([...args]);
        if (args[1] === "graphql") {
          const number = Number(args.find((arg) => arg.startsWith("number="))!.slice("number=".length));
          return result({
            data: {
              repository: {
                pullRequest: {
                  headRefOid: headSha,
                  baseRefOid: baseSha,
                  commits: {
                    nodes: [
                      {
                        commit: {
                          id: `commit-node-${number}`,
                          oid: headSha,
                          statusCheckRollup: {
                            state: failed ? "FAILURE" : "SUCCESS",
                            contexts: {
                              pageInfo: { hasNextPage: false, endCursor: null },
                              nodes: [
                                {
                                  __typename: "CheckRun",
                                  id: `check-node-${number}`,
                                  databaseId: number === 7 ? 1 : 2,
                                  name: "CI",
                                  status: "COMPLETED",
                                  conclusion: failed ? "FAILURE" : "SUCCESS",
                                  startedAt: "2026-08-31T08:00:00Z",
                                  detailsUrl: null,
                                  checkSuite: { app: { id: "app-ci" }, workflowRun: null },
                                },
                              ],
                            },
                          },
                        },
                      },
                    ],
                  },
                },
              },
            },
          });
        }
        if (args[0] === "pr" && args[1] === "view") {
          confirmations += 1;
          return result({
            ...pullRequest,
            number: Number(args[2]),
            author: { login: pullRequest.authorLogin },
            reviewRequests: [{ __typename: "User", login: "reviewer" }],
          });
        }
        const checkRun = args[1]?.match(/^repos\/acme\/widget\/check-runs\/(1|2)(\/annotations\?)?/);
        if (checkRun) {
          const id = Number(checkRun[1]);
          const number = id === 1 ? 7 : 8;
          const annotations = checkRun[2] !== undefined;
          if (limited && number === limitedNumber && annotations === (failure === "annotation_rate_limit")) {
            limitedCommandCount = commands.length;
            return { exitCode: 1, stdout: "", stderr: "HTTP 403: API rate limit exceeded; retry after 60" };
          }
          if (annotations) throw new Error("optional annotations unavailable");
          if (failure === "detail_error") throw new Error("optional detail unavailable");
          if (failure === "malformed_detail") return { exitCode: 0, stdout: "not JSON", stderr: "" };
          return result({
            id,
            head_sha: headSha,
            output: {
              title: null,
              summary: null,
              text: null,
              annotations_count:
                failure === "annotation_error" ||
                (limited && number === limitedNumber && failure === "annotation_rate_limit")
                  ? 1
                  : 0,
            },
          });
        }
        throw new Error(`unexpected diagnostic command: ${args.join(" ")}`);
      },
      {},
    );
    const coherentRead: NonNullable<GhGateway["getCoherentPullRequestObservation"]> = async (pr, sha, observe) => {
      const observation = await observedGateway.getCoherentPullRequestObservation!(pr, sha, observe);
      if (failed) completedFailedObservations.push(pr.number);
      return observation;
    };
    const gateway = nativeGateway({
      run: observedGateway.run,
      verifyUser: async () => ({ id: "101", login: "reviewer" }),
      ...(rateLimited ? { getCoherentPullRequestObservation: coherentRead } : {}),
      getPullRequest: async (pr) => {
        if (!rateLimited) return pullRequest;
        try {
          return await observedGateway.getPullRequest(pr);
        } catch (error) {
          initialReadError = error;
          throw error;
        }
      },
      listOpenPullRequests: async () =>
        numbers.map((number) => ({
          number,
          headSha,
          baseSha,
          authorLogin: pullRequest.authorLogin,
          requestedReviewers: ["reviewer"],
          draft: false,
        })),
      getPullRequestReviews: async () => [],
      getPullRequestReviewRequests: async () => [{ login: "reviewer", requestedAt }],
      getPullRequestChecks: observedGateway.getPullRequestChecks,
      getPullRequestRestChecks: async (pr, sha) => {
        try {
          return await observedGateway.getPullRequestRestChecks!(pr, sha);
        } catch (error) {
          checkError = error;
          throw error;
        }
      },
      rateLimitGate: observedGateway.rateLimitGate!,
    });
    const runtime = await createProductionControlRuntime({
      config: { providers: { github: {} } },
      repositories,
      environment: { PARANG_GITHUB_USER_TOKEN: "github-token" },
      seams: { gateway },
    });
    const initial = await runtime.refreshCi(configured, 7, headSha);
    expect(initial).toMatchObject({ status: "PASSED", policyDigest: configured.policyDigest });
    const queued = processCiObservation(repositories, initial!).job;
    expect(queued).toMatchObject({ state: "QUEUED", requestAuthority: "assignment" });
    const claimed = repositories.claimNextReviewJob();
    expect(claimed).toMatchObject({ id: queued!.id });
    expect(deferClaimedReview(repositories, claimed!)).toBeTrue();
    const queuedJobs = [queued!];
    if (numbers.length === 2) {
      const second = await runtime.refreshCi(configured, 8, headSha);
      expect(second).toMatchObject({ status: "PASSED", running: false, policyDigest: configured.policyDigest });
      const secondQueued = processCiObservation(repositories, second!).job;
      expect(secondQueued).toMatchObject({ state: "QUEUED", requestAuthority: "assignment" });
      queuedJobs.push(secondQueued!);
    }
    const count = () =>
      database.sqlite.query<{ total: number }, []>("SELECT COUNT(*) AS total FROM ci_snapshots").get()!.total;
    const boundSnapshots = () =>
      database.sqlite
        .query(`
          SELECT j.id AS job_id, j.pull_request_number, j.state,
                 s.head_sha, s.status, s.running, s.review_config_id, s.policy_digest
          FROM review_jobs j JOIN ci_snapshots s ON s.id = j.ci_snapshot_id
          ORDER BY j.pull_request_number
        `)
        .all();
    const latestCompatibleSnapshots = () =>
      database.sqlite
        .query(`
          SELECT j.id AS job_id, j.pull_request_number, j.state,
                 s.head_sha, s.status, s.running, s.review_config_id, s.policy_digest
          FROM review_jobs j JOIN ci_snapshots s ON s.id = (
            SELECT latest.id FROM ci_snapshots latest
            WHERE latest.repository_id = j.repository_id
              AND latest.pull_request_number = j.pull_request_number
              AND latest.head_sha = j.head_sha
              AND latest.review_config_id = j.review_config_id
              AND latest.policy_digest = j.policy_digest
            ORDER BY latest.rowid DESC LIMIT 1
          )
          ORDER BY j.pull_request_number
        `)
        .all();
    const originalBoundSnapshots = boundSnapshots();
    const originalAdmissionPointers = database.sqlite
      .query("SELECT id, ci_snapshot_id FROM review_jobs ORDER BY pull_request_number")
      .all();
    expect(originalBoundSnapshots).toEqual(
      queuedJobs.map((job) => ({
        job_id: job.id,
        pull_request_number: job.pullRequestNumber,
        state: "QUEUED",
        head_sha: headSha,
        status: "PASSED",
        running: 0,
        review_config_id: configured.reviewConfigId,
        policy_digest: configured.policyDigest,
      })),
    );
    const initialCount = count();
    const refresh = async () => {
      if (entrypoint === "batch" || entrypoint === "batch_buffer")
        await runtime.refreshCiBatch!(
          configured,
          numbers.map((number) => ({ pullRequestNumber: number, headSha })),
        );
      else await runtime.refreshCi(configured, 7, headSha);
    };
    failed = true;
    let refreshError: unknown;
    const updated = await (rateLimited ? refresh() : runtime.refreshCi(configured, 7, headSha)).catch(
      (error: unknown) => {
        refreshError = error;
        return undefined;
      },
    );
    if (updated) processCiObservation(repositories, updated);
    if (rateLimited) {
      expect(refreshError).toBeInstanceOf(GhRateLimitedError);
      expect(refreshError).toBe(checkError);
      expect(observedGateway.rateLimitGate!.isBlocked()).toBeTrue();
      expect(updated).toBeUndefined();
      expect(limitedCommandCount).toBeDefined();
      // The real gateway's final PR confirmation is denied before spawning gh.
      expect(commands.slice(limitedCommandCount!)).toEqual([]);
      expect(completedFailedObservations).toEqual(buffered ? [7] : []);
      if (entrypoint === "single") {
        // PR 8 still has its original PASS; its very first read now hits the
        // shared gate, before coherent observation or diagnostics can start.
        expect(boundSnapshots()[1]).toMatchObject({ status: "PASSED" });
        let blockedReadError: unknown;
        await runtime.refreshCi(configured, 8, headSha).catch((error: unknown) => {
          blockedReadError = error;
        });
        expect(blockedReadError).toBeInstanceOf(GhRateLimitedError);
        expect(blockedReadError).toBe(initialReadError);
        expect(commands.slice(limitedCommandCount!)).toEqual([]);
      }
      // A fence appends newer evidence; the immutable admission pointer and
      // its original PASS remain unchanged. Claims consult the newest evidence.
      expect(boundSnapshots()).toEqual(originalBoundSnapshots);
      expect(
        database.sqlite.query("SELECT id, ci_snapshot_id FROM review_jobs ORDER BY pull_request_number").all(),
      ).toEqual(originalAdmissionPointers);
      // No refresh result was persisted by this caller, including the FAILED
      // observation discarded when the second buffered candidate threw.
      expect(repositories.claimNextReviewJob()).toBeNull();
      expect(latestCompatibleSnapshots()).toEqual(
        queuedJobs.map((job) => ({
          job_id: job.id,
          pull_request_number: job.pullRequestNumber,
          state: "QUEUED",
          head_sha: headSha,
          status: "PENDING",
          running: 0,
          review_config_id: configured.reviewConfigId,
          policy_digest: configured.policyDigest,
        })),
      );
      expect(count()).toBe(initialCount + numbers.length);
    } else {
      expect(refreshError).toBeUndefined();
      expect(updated).toMatchObject({ status: "FAILED", running: false, failedChecks: [{ name: "CI" }] });
      expect(confirmations).toBe(2);
    }
    expect(repositories.claimNextReviewJob()).toBeNull();
    expect(
      database.sqlite
        .query("SELECT status, review_config_id, policy_digest FROM ci_snapshots ORDER BY rowid DESC LIMIT 1")
        .get(),
    ).toEqual({
      status: rateLimited ? "PENDING" : "FAILED",
      review_config_id: configured.reviewConfigId,
      policy_digest: configured.policyDigest,
    });
    if (rateLimited) {
      const fencedCount = count();
      await expect(refresh()).rejects.toBeInstanceOf(GhRateLimitedError);
      if (entrypoint === "single")
        await expect(runtime.refreshCi(configured, 8, headSha)).rejects.toBeInstanceOf(GhRateLimitedError);
      expect(count()).toBe(fencedCount);
      expect(commands.slice(limitedCommandCount!)).toEqual([]);
      expect(observedGateway.rateLimitGate!.isBlocked()).toBeTrue();
      expect(repositories.claimNextReviewJob()).toBeNull();
      const blockedUntil = observedGateway.rateLimitGate!.blockedUntil()!;
      const clock = spyOn(Date, "now").mockReturnValue(blockedUntil + 1);
      try {
        limited = false;
        // Expiry permits a real probe, not an automatic grant of CI authority.
        for (const number of numbers) {
          const freshFailure = await runtime.refreshCi(configured, number, headSha);
          expect(freshFailure).toMatchObject({ status: "FAILED", running: false, failedChecks: [{ name: "CI" }] });
          processCiObservation(repositories, freshFailure!);
        }
        expect(repositories.claimNextReviewJob()).toBeNull();
        expect(observedGateway.rateLimitGate!.isBlocked()).toBeFalse();
        failed = false;
        for (const job of queuedJobs) {
          const recovered = await runtime.refreshCi(configured, job.pullRequestNumber, headSha);
          expect(recovered).toMatchObject({ status: "PASSED", running: false });
          expect(processCiObservation(repositories, recovered!).job).toMatchObject({ id: job.id, state: "QUEUED" });
        }
      } finally {
        clock.mockRestore();
      }
      // The gate's synthetic expiry clock must not timestamp the executor's
      // heartbeat in the future relative to the real claim-admission clock.
      setLocalLaneLimit(repositories, numbers.length);
      for (const job of queuedJobs) expect(repositories.claimNextReviewJob()).toMatchObject({ id: job.id });
      expect(repositories.claimNextReviewJob()).toBeNull();
      expect(database.sqlite.query("SELECT id FROM review_jobs ORDER BY pull_request_number").all()).toEqual(
        queuedJobs.map((job) => ({ id: job.id })),
      );
    }
  } finally {
    database.close();
  }
});

test.each([
  ["detail", "dispatcher", false],
  ["annotation", "dispatcher", false],
  ["detail", "snapshot_only", false],
  ["annotation", "snapshot_only", false],
  ["detail", "dispatcher", true],
  ["annotation", "dispatcher", true],
  ["detail", "snapshot_only", true],
  ["annotation", "snapshot_only", true],
] as const)("lifecycle discards buffered PASS after real %s rate fence (%s, initially pending=%s)", async (diagnostic, persistence, initiallyPending) => {
  const database = new ParangDatabase(":memory:");
  const finalViewAdmitted = Promise.withResolvers<void>();
  const releaseFinalView = Promise.withResolvers<void>();
  let stop: ReturnType<typeof startDaemonLifecycle> | undefined;
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const settings = { ...repository, requirePassedCi: true, githubHost: "github.com", listed: true, useWebhook: true };
    const configured = { ...settings, reviewConfigId: policyReviewConfigId(settings, "github.com") };
    repositories.upsertRepository(configured);
    const requestedAt = new Date().toISOString();
    for (const number of [7, 8])
      repositories.upsertReviewRequest({
        repositoryId: repository.id,
        pullRequestNumber: number,
        headSha,
        source: "poll",
        requestAuthority: "assignment",
        requestedAt,
        requestEpoch: requestedAt,
      });
    let phase: "seed" | "batch" | "webhook" | "recovery" = "seed";
    let failed = false;
    let limited = false;
    let secondViews = 0;
    let limitedCommandCount: number | undefined;
    let checkError: unknown;
    const commands: string[][] = [];
    const coherentPasses: number[] = [];
    const batches: number[][] = [];
    const returnedBatches: ReadonlyMap<string, CiObservation | undefined>[] = [];
    const dispatched: CiObservation[] = [];
    const diagnoses: unknown[] = [];
    const result = (value: unknown) => ({ exitCode: 0, stdout: JSON.stringify(value), stderr: "" });
    const observedGateway = createGhGateway(
      { kind: "github_user", token: "github-token" },
      async ({ args }) => {
        commands.push([...args]);
        if (args[1] === "graphql") {
          const number = Number(args.find((arg) => arg.startsWith("number="))!.slice("number=".length));
          return result({
            data: {
              repository: {
                pullRequest: {
                  headRefOid: headSha,
                  baseRefOid: baseSha,
                  commits: {
                    nodes: [
                      {
                        commit: {
                          id: `commit-node-${number}`,
                          oid: headSha,
                          statusCheckRollup: {
                            state: failed && number === 7 ? "FAILURE" : "SUCCESS",
                            contexts: {
                              pageInfo: { hasNextPage: false, endCursor: null },
                              nodes: [
                                {
                                  __typename: "CheckRun",
                                  id: `check-node-${number}`,
                                  databaseId: number,
                                  name: "CI",
                                  status: "COMPLETED",
                                  conclusion: failed && number === 7 ? "FAILURE" : "SUCCESS",
                                  startedAt: "2026-08-31T08:00:00Z",
                                  detailsUrl: null,
                                  checkSuite: { app: { id: "app-ci" }, workflowRun: null },
                                },
                              ],
                            },
                          },
                        },
                      },
                    ],
                  },
                },
              },
            },
          });
        }
        if (args[0] === "pr" && args[1] === "view") {
          const number = Number(args[2]);
          // Checks have their own confirmation; the third PR view is the
          // coherent helper's final read, physically admitted before the 403.
          if (phase === "batch" && number === 8 && ++secondViews === 3) {
            expect(coherentPasses).toEqual([7]);
            finalViewAdmitted.resolve();
            await releaseFinalView.promise;
          }
          return result({
            ...pullRequest,
            number,
            author: { login: pullRequest.authorLogin },
            reviewRequests: [{ __typename: "User", login: "reviewer" }],
          });
        }
        if (args[1] === "repos/acme/widget/check-runs/7" && diagnostic === "annotation")
          return result({
            id: 7,
            head_sha: headSha,
            output: { title: null, summary: null, text: null, annotations_count: 1 },
          });
        if (limited && (args[1] === "repos/acme/widget/check-runs/7" || args[1]?.includes("/annotations?"))) {
          limitedCommandCount = commands.length;
          return { exitCode: 1, stdout: "", stderr: "HTTP 403: API rate limit exceeded; retry after 60" };
        }
        throw new Error(`unexpected buffered CI command: ${args.join(" ")}`);
      },
      {},
    );
    const gateway = nativeGateway({
      run: observedGateway.run,
      rateLimitGate: observedGateway.rateLimitGate!,
      verifyUser: async () => ({ id: "101", login: "reviewer" }),
      getPullRequest: observedGateway.getPullRequest,
      getPullRequestChecks: observedGateway.getPullRequestChecks,
      getCoherentPullRequestObservation: async (pr, sha, observe) => {
        const observation = await observedGateway.getCoherentPullRequestObservation!(pr, sha, observe);
        if (phase === "batch") {
          expect(observation.checks).toMatchObject([{ name: "CI", bucket: "pass", running: false }]);
          coherentPasses.push(pr.number);
        }
        return observation;
      },
      getPullRequestRestChecks: async (pr, sha) => {
        try {
          return await observedGateway.getPullRequestRestChecks!(pr, sha);
        } catch (error) {
          checkError = error;
          throw error;
        }
      },
      listOpenPullRequests: async () =>
        [7, 8].map((number) => ({
          number,
          headSha,
          baseSha,
          authorLogin: pullRequest.authorLogin,
          requestedReviewers: ["reviewer"],
          draft: false,
        })),
      getPullRequestReviews: async () => [],
      getPullRequestReviewRequests: async () => [{ login: "reviewer", requestedAt }],
    });
    const control = await createProductionControlRuntime({
      config: { providers: { github: {} } },
      repositories,
      environment: { PARANG_GITHUB_USER_TOKEN: "github-token" },
      seams: { gateway },
    });
    const queuedJobs: ReviewJob[] = [];
    for (const number of [7, 8]) {
      const observation = await control.refreshCi(configured, number, headSha);
      expect(observation).toMatchObject({ status: "PASSED", running: false, policyDigest: configured.policyDigest });
      const queued = processCiObservation(repositories, observation!).job;
      expect(queued).toMatchObject({ state: "QUEUED", requestAuthority: "assignment" });
      queuedJobs.push(queued!);
    }
    const firstJob = () => database.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(queuedJobs[0]!.id);
    const latest = () =>
      database.sqlite
        .query("SELECT * FROM ci_snapshots WHERE pull_request_number = 7 ORDER BY rowid DESC LIMIT 1")
        .get();
    if (initiallyPending) {
      repositories.recordCiSnapshot(repository.id, 7, headSha, "PENDING", undefined, false, undefined, configured);
      // The poller orders candidates by latest snapshot row. Advance B with
      // a real PASS so A's new PENDING is still selected first in this batch.
      const second = await control.refreshCi(configured, 8, headSha);
      expect(second).toMatchObject({ status: "PASSED", running: false });
      expect(processCiObservation(repositories, second!).job).toMatchObject({ id: queuedJobs[1]!.id });
    }
    expect(latest()).toMatchObject({ status: initiallyPending ? "PENDING" : "PASSED", running: 0 });
    expect(repositories.listPendingCiObservations(4, true).map((pending) => pending.pullRequestNumber)).toEqual([7, 8]);
    const production = createProductionPassedReviewDispatcher(repositories, gjcReviewPolicyDigest());
    const dispatchPassedReview = async (observation: CiObservation) => {
      dispatched.push(observation);
      await production(observation);
    };
    // Isolate the actual lifecycle pending-CI poller. Discovery/publication
    // scans are unrelated to this already-admitted pair; all CI reads stay real.
    const pollingRuntime = {
      refreshCi: control.refreshCi,
      refreshCiBatch: async (...args: Parameters<NonNullable<typeof control.refreshCiBatch>>) => {
        batches.push(args[1].map((entry) => entry.pullRequestNumber));
        const observations = await control.refreshCiBatch!(...args);
        returnedBatches.push(observations);
        return observations;
      },
      rateLimitGate: observedGateway.rateLimitGate!,
      reconciliationIntervalMs: 600_000,
      diagnose: ({ error }: { error: unknown }) => {
        diagnoses.push(error);
      },
    };
    phase = "batch";
    stop = startDaemonLifecycle(
      repositories,
      pollingRuntime,
      persistence === "dispatcher" ? dispatchPassedReview : undefined,
    );
    await Promise.race([
      finalViewAdmitted.promise,
      Bun.sleep(5_000).then(() => {
        throw new Error("batch never admitted B's final coherent PR view");
      }),
    ]);
    expect(batches).toEqual([[7, 8]]);
    expect(returnedBatches).toEqual([]);
    if (initiallyPending) {
      // The old success began from PENDING. A newer real PASS and then the
      // webhook fence must still defeat it, not only a prior-PASS cursor.
      phase = "seed";
      const newer = await control.refreshCi(configured, 7, headSha);
      expect(newer).toMatchObject({ status: "PASSED", running: false });
      expect(processCiObservation(repositories, newer!).job).toMatchObject({ id: queuedJobs[0]!.id, state: "QUEUED" });
    }
    const originalJob = firstJob();
    expect(originalJob).toMatchObject({ state: "QUEUED", claim_token: null });
    phase = "webhook";
    failed = true;
    limited = true;
    let webhookError: unknown;
    await dispatchDaemonWebhook(
      repositories,
      {
        ...control,
        diagnose: ({ error }) => {
          diagnoses.push(error);
        },
      },
      {
        deliveryId: `buffered-pass-${diagnostic}-${persistence}-${initiallyPending}`,
        event: "pull_request",
        payload: {
          action: "synchronize",
          repository: { full_name: repository.externalId, html_url: "https://github.com/acme/widget" },
          pull_request: { number: 7, head: { sha: headSha }, base: { sha: baseSha } },
        },
      },
      persistence === "dispatcher" ? dispatchPassedReview : undefined,
    ).catch((error: unknown) => {
      webhookError = error;
    });
    expect(webhookError).toBeInstanceOf(GhRateLimitedError);
    expect(webhookError).toBe(checkError);
    expect(latest()).toMatchObject({
      head_sha: headSha,
      status: "PENDING",
      running: 0,
      review_config_id: configured.reviewConfigId,
      policy_digest: configured.policyDigest,
    });
    const fence = latest();
    expect(observedGateway.rateLimitGate!.isBlocked()).toBeTrue();
    expect(limitedCommandCount).toBeDefined();
    releaseFinalView.resolve();
    await stop.startupReady;
    expect(returnedBatches).toHaveLength(1);
    expect(returnedBatches[0]!.get(`7:${headSha}`)).toMatchObject({ status: "PASSED", running: false });
    expect(returnedBatches[0]!.get(`8:${headSha}`)).toMatchObject({ status: "PASSED", running: false });
    expect(dispatched.map((observation) => observation.pullRequestNumber)).toEqual(
      persistence === "dispatcher" ? [7, 8] : [],
    );
    setLocalLaneLimit(repositories, 2);
    const possibleOtherClaim = repositories.claimNextReviewJob();
    // B may legitimately remain claimable. Remove only B from contention;
    // the next claim must not reclaim A from the lifecycle's stale PASS.
    if (possibleOtherClaim?.id === queuedJobs[1]!.id) expect(repositories.claimNextReviewJob()).toBeNull();
    else expect(possibleOtherClaim).toBeNull();
    expect(latest()).toEqual(fence);
    expect(firstJob()).toEqual(originalJob);
    expect(database.sqlite.query("SELECT id FROM review_runs WHERE job_id = ?").all(queuedJobs[0]!.id)).toEqual([]);
    expect(database.sqlite.query("SELECT * FROM controller_worktree_custody_v1").all()).toEqual([]);
    expect(database.sqlite.query("SELECT * FROM controller_worktree_executions_v1").all()).toEqual([]);
    expect(observedGateway.rateLimitGate!.isBlocked()).toBeTrue();
    expect(commands.slice(limitedCommandCount!)).toEqual([]);
    expect(diagnoses).toEqual([webhookError]);
    await stop();
    stop = undefined;
    if (possibleOtherClaim) expect(deferClaimedReview(repositories, possibleOtherClaim)).toBeTrue();
    const clock = spyOn(Date, "now").mockReturnValue(observedGateway.rateLimitGate!.blockedUntil()! + 1);
    try {
      phase = "recovery";
      failed = false;
      limited = false;
      for (const job of queuedJobs) {
        const fresh = await control.refreshCi(configured, job.pullRequestNumber, headSha);
        expect(fresh).toMatchObject({ status: "PASSED", running: false });
        expect(processCiObservation(repositories, fresh!).job).toMatchObject({ id: job.id, state: "QUEUED" });
      }
      expect(observedGateway.rateLimitGate!.isBlocked()).toBeFalse();
      // Recovery may refresh requested_at independently for each job. Claim
      // priority then follows those timestamps, not PR-number fixture order.
      const runsBeforeRecoveryClaims = database.sqlite.query("SELECT id FROM review_runs").all();
      expect(database.sqlite.query("SELECT id, state FROM review_jobs ORDER BY pull_request_number").all()).toEqual(
        queuedJobs.map((job) => ({ id: job.id, state: "QUEUED" })),
      );
      const recoveryClaims = queuedJobs.map(() => repositories.claimNextReviewJob());
      expect(recoveryClaims.map((claim) => claim?.id).sort()).toEqual(queuedJobs.map((job) => job.id).sort());
      for (const claim of recoveryClaims) {
        expect(claim).toMatchObject({ state: "RUNNING" });
        expect(claim?.claimToken).toBeString();
      }
      expect(new Set(recoveryClaims.map((claim) => claim!.claimToken)).size).toBe(queuedJobs.length);
      expect(repositories.claimNextReviewJob()).toBeNull();
      expect(database.sqlite.query("SELECT id FROM review_runs").all()).toHaveLength(
        runsBeforeRecoveryClaims.length + queuedJobs.length,
      );
      expect(
        database.sqlite
          .query("SELECT job_id, id, state FROM review_runs WHERE state = 'RUNNING' ORDER BY job_id")
          .all(),
      ).toEqual(
        recoveryClaims
          .map((claim) => ({ job_id: claim!.id, id: claim!.claimToken, state: "RUNNING" }))
          .sort((left, right) => left.job_id.localeCompare(right.job_id)),
      );
      expect(database.sqlite.query("SELECT id FROM review_jobs ORDER BY pull_request_number").all()).toEqual(
        queuedJobs.map((job) => ({ id: job.id })),
      );
    } finally {
      clock.mockRestore();
    }
  } finally {
    releaseFinalView.resolve();
    await stop?.();
    database.close();
  }
});

async function pendingCiListFixture(database: ParangDatabase) {
  const repositories = new Repositories(database);
  markLocalReady(repositories);
  const configured = { ...repository, githubHost: "github.com", autoSelfReview: true, requirePassedCi: true };
  repositories.upsertRepository(configured);
  const numbers = [7, 8, 9];
  const views = new Map(numbers.map((number) => [number, { ...pullRequest, number }]));
  views.set(8, { ...views.get(8)!, authorLogin: "Reviewer", requestedReviewers: ["other-user"] });
  const listRows = () =>
    [...views.values()].map((pr) => ({
      number: pr.number,
      headSha: pr.headRefOid.toUpperCase(),
      baseSha: pr.baseRefOid.toUpperCase(),
      authorLogin: pr.authorLogin.toLowerCase(),
      draft: pr.isDraft,
      requestedReviewers: pr.requestedReviewers.map((reviewer) => reviewer.toUpperCase()),
    }));
  const hooks: {
    beforePullRequest?: (number: number) => Promise<void>;
    list: NonNullable<GhGateway["listOpenPullRequests"]>;
  } = { list: async () => listRows() };
  const reads = {
    listings: 0,
    current: [] as number[],
    ci: [] as number[],
    timeline: [] as number[],
    reviews: [] as number[],
  };
  const requestAt = (number: number) => `2026-11-01T00:00:${String(number).padStart(2, "0")}.000Z`;
  const registry = new PrometheusMetrics();
  const gate = new RateLimitGate();
  const gateway: GhGateway = {
    run: async () => {
      throw new Error("unexpected GitHub command");
    },
    rateLimitGate: gate,
    verifyUser: async () => ({ id: "101", login: "reviewer" }),
    listOpenPullRequests: async (ref) => {
      gate.assertOpen();
      expect(ref).toEqual({ owner: configured.owner, repo: configured.name });
      reads.listings += 1;
      return hooks.list(ref);
    },
    getPullRequest: async ({ number }) => {
      reads.current.push(number);
      gate.assertOpen();
      await hooks.beforePullRequest?.(number);
      return views.get(number)!;
    },
    getPullRequestChecks: async ({ number }, expectedHeadSha) => {
      expect(expectedHeadSha?.toLowerCase()).toBe(views.get(number)!.headRefOid.toLowerCase());
      reads.ci.push(number);
      return ciRollupChecks("PENDING", [
        { name: "CI", state: "in_progress", bucket: "pending", running: true, link: null, workflow: null },
      ]);
    },
    getPullRequestReviewRequests: async ({ number }) => {
      reads.timeline.push(number);
      return [{ login: "reviewer", requestedAt: requestAt(number) }];
    },
    getPullRequestReviews: async ({ number }) => {
      reads.reviews.push(number);
      return [];
    },
  };
  const runtime = await createProductionControlRuntime({
    config: { providers: { github: {} } },
    repositories,
    environment: { PARANG_GITHUB_USER_TOKEN: "fixture-token" },
    metrics: new ControlPlaneMetrics(registry),
    seams: { gateway },
  });
  const selfEpoch = (number: number, head = headSha) =>
    makeAutoSelfReviewEpoch({
      host: "github.com",
      userId: "101",
      repositoryId: configured.id,
      pullRequestNumber: number,
      headSha: head,
    });
  return { configured, repositories, runtime, reads, views, listRows, hooks, requestAt, selfEpoch, registry, gate };
}

test("production pending CI batch skips only the ineligible fallback list and matches single-PR refresh", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const { configured, runtime, reads, views, hooks, listRows, requestAt, selfEpoch } =
      await pendingCiListFixture(database);
    views.set(9, { ...views.get(9)!, requestedReviewers: ["other-user"] });
    const listedAfter: number[] = [];
    hooks.list = async () => {
      listedAfter.push(reads.current.at(-1)!);
      // The list can still mention an assignment that the closing exact view rules out.
      return listRows().map((row) => (row.number === 9 ? { ...row, requestedReviewers: ["REVIEWER"] } : row));
    };
    const pending = [9, 8, 7].map((pullRequestNumber) => ({ pullRequestNumber, headSha }));
    const key = (number: number) => `${number}:${headSha}`;
    const baseline = new Map<string, CiObservation | undefined>();
    for (const entry of pending) {
      baseline.set(key(entry.pullRequestNumber), await runtime.refreshCi(configured, entry.pullRequestNumber, headSha));
    }
    expect(reads).toEqual({
      listings: 3,
      current: [9, 9, 9, 8, 8, 8, 7, 7, 7],
      ci: [9, 8, 7],
      timeline: [7],
      reviews: [8, 7],
    });
    const batchStarted = Date.now();
    const batch = await runtime.refreshCiBatch!(configured, pending);
    const batchEnded = Date.now();
    for (const [id, single] of baseline) {
      const observed = batch.get(id)?.displayCiObservedAt;
      if (!single?.displayCiObservedAt || !observed) throw new Error("Missing authenticated CI observation time");
      expect(Date.parse(single.displayCiObservedAt)).toBeLessThanOrEqual(batchStarted);
      expect(Date.parse(observed)).toBeGreaterThanOrEqual(batchStarted);
      expect(Date.parse(observed)).toBeLessThanOrEqual(batchEnded);
      baseline.set(id, { ...single, displayCiObservedAt: observed });
    }
    expect([...batch]).toEqual([...baseline]);
    expect(batch.get(key(9))).toMatchObject({ status: "PENDING" });
    expect(batch.get(key(9))?.requestAuthority).toBeUndefined();
    expect(batch.get(key(8))).toMatchObject({
      requestAuthority: "auto_self",
      requestEpoch: selfEpoch(8),
      autoSelfReviewUserId: "101",
      autoSelfReviewHost: "github.com",
    });
    expect(batch.get(key(7))).toMatchObject({ requestAuthority: "assignment", requestEpoch: requestAt(7) });
    expect(listedAfter).toEqual([9, 8, 7, 8, 7]);
    expect(reads).toEqual({
      listings: 5,
      current: [9, 9, 9, 8, 8, 8, 7, 7, 7, 9, 9, 8, 8, 7, 7],
      ci: [9, 8, 7, 9, 8, 7],
      timeline: [7, 7],
      reviews: [8, 7, 8, 7],
    });

    const refreshed = await runtime.refreshCi(configured, 7, headSha);
    const batched = batch.get(key(7));
    if (!refreshed?.displayCiObservedAt || !batched) throw new Error("Missing repeated CI observation");
    expect(Date.parse(refreshed.displayCiObservedAt)).toBeGreaterThanOrEqual(batchEnded);
    expect(refreshed).toEqual({ ...batched, displayCiObservedAt: refreshed.displayCiObservedAt });
    expect(reads.listings).toBe(6);
    expect(await runtime.automaticReviewEligibility!(configured, 7, headSha)).toEqual({
      requested: true,
      requestAuthority: "assignment",
      requestEpoch: requestAt(7),
    });
    expect(reads.listings).toBe(7);
    expect(await runtime.automaticReviewEligibility!(configured, 8, headSha)).toEqual({
      requested: true,
      requestAuthority: "auto_self",
      requestEpoch: selfEpoch(8),
      autoSelfReviewUserId: "101",
      autoSelfReviewHost: "github.com",
    });
    expect(reads.listings).toBe(8);
  } finally {
    database.close();
  }
});

test.each([
  "assignment",
  "auto_self",
] as const)("production pending CI batch uses a fresh list before accepting %s authority", async (authority) => {
  const database = new ParangDatabase(":memory:");
  try {
    const { configured, runtime, reads, hooks, listRows } = await pendingCiListFixture(database);
    const target = authority === "assignment" ? 7 : 8;
    hooks.list = async () => {
      const rows = listRows();
      // The first entry's list and the target's closing view still see the
      // old state. Only a subsequent list sees the independent change.
      if (reads.current.filter((number) => number === target).length < 2) return rows;
      return authority === "assignment"
        ? rows.map((row) => (row.number === target ? { ...row, requestedReviewers: [] } : row))
        : rows.filter((row) => row.number !== target);
    };
    const batch = await runtime.refreshCiBatch!(
      configured,
      [9, target].map((pullRequestNumber) => ({
        pullRequestNumber,
        headSha,
      })),
    );
    expect(batch.get(`9:${headSha}`)?.requestAuthority).toBe("assignment");
    expect(batch.get(`${target}:${headSha}`)).toMatchObject({ status: "PENDING" });
    expect(batch.get(`${target}:${headSha}`)?.requestAuthority).toBeUndefined();
    expect(reads.listings).toBe(2);
    expect(reads.timeline).toEqual([9]);
    expect(reads.reviews).toEqual([9]);
  } finally {
    database.close();
  }
});

test("production pending CI batch freshly verifies a new assignment and honors a later list omission", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const { configured, runtime, reads, views, listRows, hooks, requestAt } = await pendingCiListFixture(database);
    views.set(8, { ...views.get(8)!, authorLogin: "contributor" });
    hooks.beforePullRequest = async (number) => {
      if (number !== 8 || reads.current.at(-2) !== 8) return;
      expect(reads.listings).toBe(1);
      views.set(8, { ...views.get(8)!, requestedReviewers: ["Reviewer"] });
    };
    hooks.list = async () => {
      const rows = listRows();
      return reads.listings === 3 ? rows.filter((row) => row.number !== 9) : rows;
    };
    const batch = await runtime.refreshCiBatch!(
      configured,
      [7, 8, 9].map((pullRequestNumber) => ({ pullRequestNumber, headSha })),
    );
    expect(batch.get(`8:${headSha}`)).toMatchObject({ requestAuthority: "assignment", requestEpoch: requestAt(8) });
    expect(batch.get(`8:${headSha}`)?.autoSelfReviewUserId).toBeUndefined();
    expect(batch.get(`9:${headSha}`)).toMatchObject({ status: "PENDING" });
    expect(batch.get(`9:${headSha}`)?.requestAuthority).toBeUndefined();
    expect(reads).toEqual({
      listings: 3,
      current: [7, 7, 8, 8, 9, 9],
      ci: [7, 8, 9],
      timeline: [7, 8],
      reviews: [7, 8],
    });
  } finally {
    database.close();
  }
});

test.each([
  "failure",
  "rate_limited",
] as const)("production pending CI list fallback discards a failed batch and reads fresh on retry: %s", async (outcome) => {
  const database = new ParangDatabase(":memory:");
  try {
    const { configured, runtime, reads, listRows, hooks, registry } = await pendingCiListFixture(database);
    const error =
      outcome === "rate_limited" ? new GhRateLimitedError("rest_primary") : new Error("listing unavailable");
    hooks.list = async () => {
      if (reads.listings === 2) throw error;
      return listRows();
    };
    const pending = [7, 8, 9].map((pullRequestNumber) => ({ pullRequestNumber, headSha }));
    await expect(runtime.refreshCiBatch!(configured, pending)).rejects.toBe(error);
    expect(reads.listings).toBe(2);
    expect(reads.ci).toEqual([7, 8]);
    expect(reads.reviews).toEqual([7]);
    expect(registry.render()).toContain(`operation="refresh_ci_batch",outcome="${outcome}"} 1`);
    expect(registry.render()).not.toContain('operation="refresh_ci_batch",outcome="success"');
    expect(database.sqlite.query("SELECT COUNT(*) AS count FROM ci_snapshots").get()).toEqual({ count: 0 });

    const next = await runtime.refreshCiBatch!(configured, pending);
    expect(reads.listings).toBe(5);
    expect([...next.values()].map((observation) => observation?.requestAuthority)).toEqual([
      "assignment",
      "auto_self",
      "assignment",
    ]);
  } finally {
    database.close();
  }
});

test("production pending CI batch does not bypass a rate limit opened during the coherent read", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const { configured, runtime, reads, views, hooks, gate, registry } = await pendingCiListFixture(database);
    // The closing view rules out list fallback, but the shortcut must still honor the gate.
    views.set(8, { ...views.get(8)!, authorLogin: "contributor" });
    hooks.beforePullRequest = async (number) => {
      if (number === 8 && reads.current.at(-2) === 8) gate.recordBlocked("secondary");
    };
    await expect(
      runtime.refreshCiBatch!(configured, [
        { pullRequestNumber: 7, headSha },
        { pullRequestNumber: 8, headSha },
        { pullRequestNumber: 9, headSha },
      ]),
    ).rejects.toThrow("GitHub rate-limit gate is open");
    expect(reads.listings).toBe(1);
    expect(reads.current).toEqual([7, 7, 8, 8]);
    expect(reads.ci).toEqual([7, 8]);
    expect(registry.render()).toContain('operation="refresh_ci_batch",outcome="rate_limited"} 1');
    expect(registry.render()).not.toContain('operation="refresh_ci_batch",outcome="success"');
  } finally {
    database.close();
  }
});

test("production pending CI batch keeps admitted manual and durable assignment authority off the fallback list", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const { configured, repositories, runtime, reads, views, hooks, requestAt } = await pendingCiListFixture(database);
    const manual = admitNativeJob(repositories, configured, requestAt(7), false);
    for (const number of [7, 8]) {
      views.set(number, { ...views.get(number)!, authorLogin: "contributor", requestedReviewers: [] });
    }
    repositories.upsertReviewRequest({
      repositoryId: configured.id,
      pullRequestNumber: 8,
      headSha,
      source: "poll",
      requestAuthority: "assignment",
      requestEpoch: requestAt(8),
    });
    expect(repositories.getActiveReviewJobForHead(configured.id, 8, headSha)).toBeUndefined();
    hooks.list = async () => {
      throw new Error("admitted and projected authority must not read the fallback listing");
    };
    const batch = await runtime.refreshCiBatch!(configured, [
      { pullRequestNumber: 7, headSha },
      { pullRequestNumber: 8, headSha },
    ]);
    expect(batch.get(`7:${headSha}`)).toMatchObject({ requestAuthority: "manual", requestEpoch: manual.requestEpoch });
    expect(batch.get(`8:${headSha}`)).toMatchObject({ requestAuthority: "assignment", requestEpoch: requestAt(8) });
    expect(reads).toEqual({ listings: 0, current: [7, 7, 8, 8], ci: [7, 8], timeline: [], reviews: [] });
  } finally {
    database.close();
  }
});

test("production isolates a drifting PR from the remaining CI refresh batch", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository({ ...repository, githubHost: "github.com" });
    const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
    const gateway = nativeGateway({
      verifyUser: async () => ({ login: "reviewer" }),
      getCoherentPullRequestObservation: async (input: { number: number }) => {
        if (input.number === 7) throw new CoherentPullRequestObservationError("expected_head_mismatch");
        return { pullRequest: { ...pullRequest, number: 8 }, checks: ciRollupChecks(null, []), description };
      },
    } as unknown as GhGateway);
    const runtime = await createProductionControlRuntime({
      config: { providers: { github: {} }, gjc: { preset: "review-luna" } },
      repositories,
      environment: {
        PARANG_GITHUB_USER_TOKEN: "github-token",
        PARANG_WORKSPACE_ROOT: fixtureWorkspaceRoot,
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
        markLocalReady(repositories);
        const configured = { ...repository, requirePassedCi: true };
        repositories.upsertRepository({ ...configured, githubHost: "github.com" });
        const requestedAt = new Date().toISOString();
        if (scenario !== "manual") {
          repositories.upsertReviewRequest({
            requestAuthority: "assignment",
            repositoryId: repository.id,
            pullRequestNumber: 7,
            headSha,
            source: "poll",
            requestedAt,
          });
        }
        const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
        const passed = { name: "CI", state: "success", bucket: "pass", link: null, running: false };
        const adverse = {
          name: scenario === "needs-human" || scenario === "removed_request" ? "needs-human" : "contract",
          state: running ? "in_progress" : "failure",
          bucket: running ? "pending" : "fail",
          link: null,
          running,
          ...(scenario === "marked" ? { needsHuman: true } : {}),
        };
        let checks = ciRollupChecks("SUCCESS", [passed]);
        let assigned = scenario !== "manual";
        let worktrees = 0;
        let launches = 0;
        let posts = 0;
        const postEvents: string[] = [];
        const livePullRequest = () => ({
          ...pullRequest,
          requestedReviewers: assigned ? ["reviewer"] : [],
        });
        const gateway = nativeGateway({
          verifyUser: async () => ({ login: "reviewer" }),
          getPullRequest: async () => livePullRequest(),
          getCoherentPullRequestObservation: async () => ({
            pullRequest: livePullRequest(),
            checks,
            description,
          }),
          listOpenPullRequests: async () =>
            assigned ? [{ number: 7, headSha, baseSha, requestedReviewers: ["reviewer"] }] : [],
          getPullRequestReviewRequests: async () => (assigned ? [{ login: "reviewer", requestedAt }] : []),
          getPullRequestReviews: async () => [],
          run: async (args: readonly string[], stdin?: string | Uint8Array) => {
            if (args.includes("POST")) {
              posts += 1;
              postEvents.push((JSON.parse(String(stdin)) as { event: string }).event);
            }
            return {
              exitCode: 0,
              stdout: JSON.stringify({ submitted_at: new Date().toISOString() }),
              stderr: "",
            };
          },
        } as unknown as GhGateway);
        const runtime = await createProductionReviewWorkerRuntime({
          config: { providers: { github: {} } },
          repositories,
          environment: {
            PARANG_GITHUB_USER_TOKEN: "github-token",
            PARANG_WORKSPACE_ROOT: fixtureWorkspaceRoot,
            PARANG_GJC_AGENT_DIR: "/gjc-agent",
          },
          seams: {
            gateway,
            createWorktree: async () => {
              worktrees += 1;
              return { path: "/reviews/pr7", mergeBaseSha: baseSha, cleanup: async () => {} };
            },
            runReviewSession: async () => {
              launches += 1;
              return { stdout: analysisOutput(), stderr: "" };
            },
          },
        });
        const control = await createProductionControlRuntime({
          config: { providers: { github: {} } },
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

        // CI may regress after admission. The claim, not the claimed analysis,
        // is gated on GitHub's raw rollup; #402 keeps needs-human failures
        // blocking instead of filtering them into a pass.
        checks = ciRollupChecks(running ? "PENDING" : "FAILURE", [passed, adverse]);
        const expectedCi = {
          status: running ? "PENDING" : "FAILED",
          running,
        };
        const regressed = await control.refreshCi(configured, 7, headSha);
        expect(regressed).toMatchObject(expectedCi);
        if (scenario !== "manual") expect(processCiObservation(repositories, regressed!).job).toBeNull();
        const batch = await control.refreshCiBatch!(configured, [{ pullRequestNumber: 7, headSha }]);
        expect(batch.get(`7:${headSha}`)).toMatchObject(expectedCi);
        if (scenario === "removed_request") assigned = false;

        let execution: Awaited<ReturnType<typeof runtime.executeReview>> | undefined;
        if (scenario === "manual") {
          execution = await runtime.executeReview(admitNativeJob(repositories, configured));
        } else {
          expect(
            await runOneReview(repositories, async (job) => {
              execution = await runtime.executeReview(job);
              return execution;
            }),
          ).toBeFalse();
        }
        const shouldLaunch = scenario === "manual";
        expect(worktrees).toBe(shouldLaunch ? 1 : 0);
        expect(launches).toBe(shouldLaunch ? 1 : 0);
        if (shouldLaunch)
          expect(execution).toMatchObject({
            completion: { kind: "completed_publication", code: "publication_confirmed", retry: "none" },
          });
        else {
          expect(execution).toBeUndefined();
          expect(activeReviewJobs(database, repositories, repository.id)).toEqual([
            expect.objectContaining({ headSha, state: "QUEUED" }),
          ]);
        }
        // Manual authority still publishes the completed analysis as a
        // comment; an automatic CI failure or pending rollup never launches.
        expect(posts).toBe(shouldLaunch ? 1 : 0);
        expect(postEvents).toEqual(shouldLaunch ? ["COMMENT"] : []);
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
      markLocalReady(repositories);
      repositories.upsertRepository({ ...repository, githubHost: "github.com" });
      const preset = "prxy-cdx-eco";
      const requestedAt = new Date().toISOString();
      repositories.upsertReviewRequest({
        requestAuthority: "assignment",
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha,
        source: "poll",
        requestedAt,
      });
      const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
      const checks = ciRollupChecks(bucket === "pending" ? "PENDING" : bucket === "fail" ? "FAILURE" : "SUCCESS", [
        { name: "CI", state: bucket, bucket, link: null, running: false },
      ]);
      let launched = 0;
      const gateway = nativeGateway({
        verifyUser: async () => ({ login: "reviewer" }),
        getPullRequest: async () => pullRequest,
        getCoherentPullRequestObservation: async () => ({ pullRequest, checks, description }),
        listOpenPullRequests: async () => [{ number: 7, headSha, baseSha, requestedReviewers: ["reviewer"] }],
        getPullRequestReviewRequests: async () => [{ login: "reviewer", requestedAt }],
        getPullRequestReviews: async () => [],
      } as unknown as GhGateway);
      const runtime = await createProductionReviewWorkerRuntime({
        config: { providers: { github: {} }, gjc: { preset } },
        repositories,
        environment: {
          PARANG_GITHUB_USER_TOKEN: "github-token",
          PARANG_WORKSPACE_ROOT: fixtureWorkspaceRoot,
          PARANG_GJC_AGENT_DIR: "/gjc-agent",
        },
        seams: {
          gateway,
          createWorktree: async () => ({ path: "/reviews/pr7", mergeBaseSha: baseSha, cleanup: async () => {} }),
          runReviewSession: async (input) => {
            expect(input.preset).toBe(preset);
            launched += 1;
            return { stdout: analysisOutput(), stderr: "" };
          },
        },
      });
      const control = await createProductionControlRuntime({
        config: { providers: { github: {} } },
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

      // A substituted repository hash is rejected at admission, before any
      // worker can claim it. Fresh current-policy evidence may then queue work.
      const poisoned = processCiObservation(repositories, { ...observation, policyDigest: reviewConfigId });
      expect(poisoned).toEqual({ job: null });
      expect(await runOneReview(repositories, runtime.executeReview)).toBeFalse();
      expect(launched).toBe(0);

      // The rejected policy observation still recorded evidence, so the old
      // batch cursor cannot authorize admission. Read fresh runtime evidence.
      const freshBatch = await control.refreshCiBatch!(repository, [{ pullRequestNumber: 7, headSha }]);
      const freshObservation = freshBatch.get(`7:${headSha}`)!;
      expect(freshObservation.policyDigest).toBe(gjcReviewPolicyDigest());
      const recovered = processCiObservation(repositories, freshObservation).job;
      expect(recovered).toMatchObject({
        state: "QUEUED",
        policyDigest: gjcReviewPolicyDigest(),
      });
      expect(await runOneReview(repositories, runtime.executeReview)).toBeTrue();
      expect(
        database.sqlite.query("SELECT state, completion_code FROM review_jobs WHERE id = ?").get(recovered!.id),
      ).toMatchObject({ state: "COMPLETED", completion_code: "completed_publication" });
      processCiObservation(repositories, freshObservation).job;
      expect(await runOneReview(repositories, runtime.executeReview)).toBeFalse();
      expect(launched).toBe(1);
      expect(repositories.listOpenReviewRequests(repository.id)).toEqual([]);
      expect(repositories.dashboardStatus().cards).toMatchObject([
        { kind: "COMPLETED", reviewState: "APPROVED", headSha, completionSource: "REMOTE_VERIFIED" },
      ]);
      // Lagging discovery may still report the consumed assignment. Neither
      // new CI evidence nor that old request can authorize another review.
      repositories.upsertReviewRequest({
        requestAuthority: "assignment",
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha,
        source: "poll",
        requestedAt,
      });
      for (const status of ["PENDING", "FAILED", "PASSED"] as const) {
        const refreshed = await control.refreshCiBatch!(repository, [{ pullRequestNumber: 7, headSha }]);
        processCiObservation(repositories, { ...refreshed.get(`7:${headSha}`)!, status, ciFingerprint: "f".repeat(64) })
          .job;
        expect(repositories.claimNextReviewJob()).toBeNull();
      }
      // Simulate the already-corrupted rows seen in production, including a
      // duplicate queued by an old daemon. Claim must never promote it.
      database.sqlite.query("UPDATE review_jobs SET state = 'QUEUED' WHERE id = ?").run(recovered!.id);
      expect(repositories.claimNextReviewJob()).toBeNull();
      database.sqlite
        .query("UPDATE review_jobs SET state = 'CANCELLED', completion_code = 'request_not_active' WHERE id = ?")
        .run(recovered!.id);
      const completed = repositories.listOpenCompletedReviewSnapshots()[0]!;
      repositories.recordCompletedReviewSnapshot(completed);
      expect(
        database.sqlite.query("SELECT state,completion_code FROM review_jobs WHERE id = ?").get(recovered!.id),
      ).toEqual({ state: "COMPLETED", completion_code: "remote_review_verified" });
      expect(repositories.dashboardStatus().cards).toMatchObject([{ kind: "COMPLETED", reviewState: "APPROVED" }]);

      const nextRequest = new Date(Date.parse(completed.submittedAt!) + 1_000).toISOString();
      repositories.upsertReviewRequest({
        requestAuthority: "assignment",
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha,
        source: "poll",
        requestedAt: nextRequest,
      });
      const nextBatch = await control.refreshCiBatch!(repository, [{ pullRequestNumber: 7, headSha }]);
      expect(
        processCiObservation(repositories, {
          ...nextBatch.get(`7:${headSha}`)!,
          reviewRequestAt: nextRequest,
          requestEpoch: nextRequest,
        }).job?.state,
      ).toBe("QUEUED");
      // Late discovery of the older review cannot consume a fresh request.
      repositories.recordCompletedReviewSnapshot(completed);
      expect(repositories.listOpenReviewRequests(repository.id)).toHaveLength(1);
      expect(repositories.claimNextReviewJob()).toMatchObject({ state: "RUNNING", requestEpoch: nextRequest });
    } finally {
      database.close();
    }
  });
}

// Live assignment and head come from the PR read before the POST fence. It
// must not fall back to the session gateway when the review is cancelled.
test("an abort inside the final PR read terminates its supervised child and starts no follow-on read", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-timeline-abort-"));
  const release = await acquireNativeFileLock(join(root, "worker.lock"), 0);
  const database = new ParangDatabase(":memory:");
  const fixture = await heldReviewReadFixture(REVIEW_HELD_READ_MS);
  const requestEpoch = "2026-09-03T00:00:00.000Z";
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const job = admitNativeJob(repositories, repository, requestEpoch, false);
    database.sqlite.query("UPDATE review_jobs SET request_authority = 'assignment' WHERE id = ?").run(job.id);
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestedAt: requestEpoch,
    });
    const claimed = repositories.claimNextReviewJob();
    expect(claimed).not.toBeNull();

    let sessionStarted = false;
    let abortedAt: number | undefined;
    const reads: {
      readonly args: string;
      readonly at: number;
      readonly bound: boolean;
      readonly stalled: boolean;
    }[] = [];
    const prView = heldReviewPullRequestJson();
    const prepare = (request: Parameters<CommandRunner>[0]): Parameters<CommandRunner>[0] => {
      if (request.command !== "gh") throw new Error(`unexpected command: ${request.command}`);
      const isPrView = request.args[0] === "pr" && request.args[1] === "view";
      const stalled =
        isPrView &&
        sessionStarted &&
        database.sqlite.query("SELECT 1 FROM action_reservations WHERE state = 'RESERVED'").get() !== null;
      reads.push({
        args: request.args.join(" "),
        at: Date.now(),
        bound: request.signal !== undefined,
        stalled,
      });
      if (stalled)
        return {
          ...request,
          command: process.execPath,
          args: [fixture.stallScript],
          env: { ...request.env, PARANG_HELD_RECORD_DIR: fixture.root },
        };
      let response: string | undefined;
      if (request.args[0] === "api" && request.args[1] === "user")
        response = JSON.stringify({ login: "reviewer", id: 101 });
      else if (isPrView) response = prView;
      else if (request.args[0] === "api" && request.args[1] === "graphql") response = emptyPullRequestRollup(prView);
      if (response === undefined) throw new Error(`unexpected gh invocation: ${request.args.join(" ")}`);
      return {
        ...request,
        command: process.execPath,
        args: [fixture.responderScript],
        env: { ...request.env, PARANG_GH_STDOUT: response },
      };
    };
    const runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} } },
      repositories,
      runner: createSupervisedCommandRunner(release.fd, prepare),
      environment: {
        PARANG_GITHUB_USER_TOKEN: "token",
        PARANG_WORKSPACE_ROOT: root,
        PARANG_GJC_AGENT_DIR: join(root, "agent"),
        PATH: process.env.PATH,
      },
      seams: {
        reviewSessionTimeoutMs: 60_000,
        remoteObservationIntervalMs: 60_000,
        createWorktree: async () => ({ path: "/reviews/pr7", mergeBaseSha: baseSha, cleanup: async () => {} }),
        runReviewSession: async () => {
          sessionStarted = true;
          return { stdout: analysisOutput(), stderr: "" };
        },
      },
    });
    const pending = runtime.executeReview(claimed!);
    // The held PR read is the only read that writes a pid record, so its
    // appearance proves the preflight decision is in flight on that read.
    const childDeadline = Date.now() + 10_000;
    while (fixture.children().length === 0 && Date.now() < childDeadline) await Bun.sleep(5);
    expect(sessionStarted).toBeTrue();
    expect(fixture.children().length).toBeGreaterThan(0);
    abortedAt = Date.now();
    runtime.abortReviewJob!(claimed!.claimToken!, "test abort");
    const settled = await pending.then(
      () => "resolved",
      () => "rejected",
    );
    expect(settled).toBe("rejected");
    const children = fixture.children();
    // The held child stalls for REVIEW_HELD_READ_MS, so this budget only lets a
    // cancelled child finish its termination grace; it cannot outlast the stall.
    const terminated = children.length > 0 && (await heldReviewChildrenGone(children, 1_500));
    // Let an orphan preflight that ignored the abort run to its natural exit so
    // its reads are observed rather than hidden by the test ending.
    await Bun.sleep(REVIEW_HELD_READ_MS);
    const followOnReads = reads.filter((read) => abortedAt !== undefined && read.at >= abortedAt);
    expect({
      stalledReads: reads.filter((read) => read.stalled).length,
      boundStalledReads: reads.filter((read) => read.stalled && read.bound).length,
      terminated,
      followOnReads: followOnReads.map((read) => read.args),
    }).toEqual({
      stalledReads: 1,
      boundStalledReads: 1,
      terminated: true,
      followOnReads: [],
    });
  } finally {
    for (const { pid, parent } of fixture.children()) {
      for (const candidate of [pid, parent]) {
        try {
          if (fs.existsSync(`/proc/${candidate}`)) process.kill(candidate, "SIGKILL");
        } catch {}
      }
    }
    database.close();
    release();
    await rm(fixture.root, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);

// One GitHub USER credential has one host-scoped quota. The review path builds
// its own signal-bound gateway, so that gateway must share the session's gate:
// otherwise a 403 observed while reviewing trips a private breaker, the worker
// loop keeps claiming jobs, and every claim repeats the same rate-limited read.
test("a 403 through the review-path gateway blocks the worker startup gate", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const job = admitNativeJob(repositories);
    const prView = JSON.stringify({
      number: pullRequest.number,
      author: { login: pullRequest.authorLogin },
      reviewRequests: [{ __typename: "User", login: "reviewer" }],
      headRefOid: pullRequest.headRefOid,
      baseRefOid: pullRequest.baseRefOid,
      baseRefName: pullRequest.baseRefName,
      title: pullRequest.title,
      body: pullRequest.body,
      state: pullRequest.state,
      isDraft: pullRequest.isDraft,
      mergeable: pullRequest.mergeable,
    });
    const reviewPathReads: string[] = [];
    const runner: CommandRunner = async (request) => {
      if (request.args[0] === "api" && request.args[1] === "user")
        return { exitCode: 0, stdout: JSON.stringify({ login: "reviewer", id: 101 }), stderr: "" };
      if (request.args[0] === "pr" && request.args[1] === "view") {
        if (request.signal !== undefined) {
          reviewPathReads.push(request.args.join(" "));
          return {
            exitCode: 1,
            stdout: "",
            stderr: "gh: API rate limit exceeded for user ID 101 (Retry-After: 60)",
          };
        }
        return { exitCode: 0, stdout: prView, stderr: "" };
      }
      if (request.args[0] === "api" && request.args[1] === "graphql")
        return { exitCode: 0, stdout: emptyPullRequestRollup(prView), stderr: "" };
      throw new Error(`unexpected gh invocation: ${request.args.join(" ")}`);
    };
    const runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} } },
      repositories,
      runner,
      environment: {
        PARANG_GITHUB_USER_TOKEN: "token",
        PARANG_WORKSPACE_ROOT: fixtureWorkspaceRoot,
        PARANG_GJC_AGENT_DIR: "/agent",
      },
      seams: {
        remoteObservationIntervalMs: 60_000,
        createWorktree: async () => ({ path: "/reviews/pr7", mergeBaseSha: baseSha, cleanup: async () => {} }),
        runReviewSession: async () => ({ stdout: analysisOutput(), stderr: "" }),
      },
    });
    expect(runtime.rateLimitGate?.isBlocked()).toBeFalse();
    // The review waits out the gate instead of failing.
    expect((await runtime.executeReview(job)).completion).toMatchObject({
      code: "github_rate_limited",
      retry: "defer",
    });
    expect(reviewPathReads.length).toBeGreaterThan(0);
    expect(reviewPathReads[0]).toContain("pr view");
    expect(runtime.rateLimitGate?.isBlocked()).toBeTrue();
  } finally {
    database.close();
  }
}, 15_000);

test("terminal result handoff distinguishes retained, empty, partial and failed persistence", async () => {
  const empty = await startReviewTerminalHandoff(
    () => {},
    () => {},
  );
  expect(await empty.close()).toBe("empty");
  let retained = "";
  const successful = await startReviewTerminalHandoff(
    (value) => {
      retained = value;
    },
    () => {},
  );
  await sendReviewTerminalAnalysis(successful.path, "result");
  expect(retained).toBe("result");
  expect(await successful.close()).toBe("retained");
  const partial = await startReviewTerminalHandoff(
    () => {},
    () => {},
  );
  await new Promise<void>((resolve, reject) => {
    const socket = createConnection(partial.path);
    socket.on("error", reject);
    socket.on("connect", () => socket.end(Buffer.from([0, 0])));
    socket.on("close", () => resolve());
  });
  expect(await partial.close()).toBe("unknown");
  const rejected = await startReviewTerminalHandoff(
    () => {
      throw new Error("storage rejected");
    },
    () => {},
  );
  await expect(sendReviewTerminalAnalysis(rejected.path, "result")).rejects.toThrow();
  expect(await rejected.close()).toBe("unknown");
});

for (const output of ["", "partial"] as const) {
  test.skipIf(process.platform !== "linux")(
    `supervised review abort preserves complete stdout: ${output || "empty"}`,
    async () => {
      const root = await mkdtemp(join(tmpdir(), "parang-result-abort-"));
      const lock = await acquireNativeFileLock(join(root, "lock"), 0);
      const controller = new AbortController();
      try {
        const ready = join(root, "ready");
        const runner = createSupervisedCommandRunner(lock.fd);
        const pending = runner({
          command: process.execPath,
          args: [
            "-e",
            `process.stdout.write(${JSON.stringify(output)}); require("node:fs").writeFileSync(${JSON.stringify(ready)}, "ready"); setInterval(() => {}, 1000);`,
          ],
          env: { ...process.env, PARANG_REVIEW_TERMINAL_SOCKET: join(root, "socket") },
          signal: controller.signal,
        });
        const deadline = Date.now() + 10_000;
        while (!fs.existsSync(ready)) {
          if (Date.now() > deadline) throw new Error("producer did not start");
          await Bun.sleep(5);
        }
        controller.abort(new DOMException("environment requeue requested", "AbortError"));
        const error = await pending.then(
          () => null,
          (reason: unknown) => reason,
        );
        expect(error).toBeInstanceOf(DrainedReviewAbortError);
        expect((error as DrainedReviewAbortError).stdout).toBe(output);
      } finally {
        lock();
        await rm(root, { recursive: true, force: true });
      }
    },
    30_000,
  );
}

// #250: the local worker must retire a publication winner only after its real
// checkout supervisor has drained. The model is a deterministic child, but it
// uses the production terminal handoff and the real execution custody runner.
for (const outcome of [
  "success",
  "lost-response",
  "abort-empty",
  "abort-empty-handoff-retry",
  "abort-partial",
  "abort-result",
  "shutdown-result",
  "shutdown-no-operation",
  "abort-distinct-error",
  "abort-distinct-error-no-operation",
  "abort-distinct-error-late-confirmation",
  "abort-distinct-error-late-confirmation-retry",
  "abort-late-no-result",
  "abort-late-result",
  "abort-overflow",
  "abort-overflow-no-operation",
  "abort-nonzero-empty",
  "post-analysis-rate-limit",
  "post-analysis-rate-limit-no-operation",
] as const) {
  test.skipIf(process.platform !== "linux")(
    `local stop-and-requeue settles a supervised publication winner: ${outcome}`,
    async () => {
      const root = await mkdtemp(join(tmpdir(), "parang-requeue-publication-"));
      const databasePath = join(root, "parang.sqlite");
      const database = new ParangDatabase(databasePath);
      const lock = await acquireNativeFileLock(databasePath, 0);
      let releasePreflight = () => {};
      let releaseSeal = () => {};
      let releasePost = () => {};
      let stop: ReturnType<typeof startReviewWorkerLifecycle> | undefined;
      try {
        const repositories = new Repositories(database);
        setLocalLaneLimit(repositories, 1);
        repositories.upsertRepository({ ...repository, githubHost: "github.com" });
        const source = join(root, "source");
        const remote = join(root, "remote.git");
        const agentDir = join(root, "agent");
        await mkdir(source);
        await mkdir(agentDir);
        await runGit(["init", "--quiet"], source);
        await runGit(["config", "user.email", "test@example.invalid"], source);
        await runGit(["config", "user.name", "Test"], source);
        await writeFile(join(source, "review.txt"), "first\n");
        await runGit(["add", "."], source);
        await runGit(["commit", "--quiet", "-m", "first"], source);
        const firstHead = await runGit(["rev-parse", "HEAD"], source);
        await writeFile(join(source, "review.txt"), "second\n");
        await runGit(["commit", "--quiet", "-am", "second"], source);
        const secondHead = await runGit(["rev-parse", "HEAD"], source);
        await runGit(["clone", "--bare", "--quiet", source, remote], root);
        let liveHead = firstHead;
        const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
        const enqueue = (head: string) => {
          repositories.insertOrGetReviewDescriptionSnapshot({
            repositoryId: repository.id,
            pullRequestNumber: 7,
            headSha: head,
            baseSha: firstHead,
            observedDescriptionDigest: description.observedDescriptionDigest,
            projectionDigest: description.projection.projectionDigest,
            projection: description.projection,
          });
          repositories.recordCiSnapshot(repository.id, 7, head, "PASSED");
          const job = repositories.enqueueReviewForPassedHead(
            repository.id,
            7,
            head,
            { ...reviewJob(description), baseSha: firstHead, requestEpoch: new Date().toISOString() },
            undefined,
            true,
            0,
            "manual",
          );
          if (!job) throw new Error("fixture job was not enqueued");
          return job;
        };
        const original = enqueue(firstHead);
        const realGateway =
          outcome === "abort-partial" ||
          outcome === "shutdown-no-operation" ||
          outcome.startsWith("abort-distinct-error") ||
          outcome.startsWith("abort-overflow");
        const abortModel =
          outcome.startsWith("abort-") || outcome === "shutdown-result" || outcome === "shutdown-no-operation";
        const modelReady = join(root, "model-ready");
        let sessionStarts = 0;
        let heldPreflight = false;
        let heldSeal = false;
        let checkingHeartbeats = 0;
        let settlementAttempts = 0;
        let settlementSuccesses = 0;
        let settlementFailures = 0;
        const settleEnvironmentRequeue = repositories.settleEnvironmentRequeue.bind(repositories);
        repositories.settleEnvironmentRequeue = (...args) => {
          settlementAttempts += 1;
          try {
            const result = settleEnvironmentRequeue(...args);
            settlementSuccesses += 1;
            return result;
          } catch (error) {
            settlementFailures += 1;
            throw error;
          }
        };
        const shouldAbort = repositories.shouldAbortLocalEnvironmentRequeue.bind(repositories);
        repositories.shouldAbortLocalEnvironmentRequeue = (jobId, claimToken) => {
          if (repositories.isCheckingEnvironmentRequeue(claimToken)) checkingHeartbeats += 1;
          return shouldAbort(jobId, claimToken);
        };
        let postEntered = false;
        let firstBody = "";
        const posts: string[] = [];
        const preflightGate = new Promise<void>((resolve) => {
          releasePreflight = resolve;
        });
        const sealGate = new Promise<void>((resolve) => {
          releaseSeal = resolve;
        });
        const postGate = new Promise<void>((resolve) => {
          releasePost = resolve;
        });
        const live = () => ({ ...pullRequest, headRefOid: liveHead, baseRefOid: firstHead });
        const gateway = nativeGateway({
          verifyUser: async () => {
            if (sessionStarts === 1 && !heldPreflight) {
              heldPreflight = true;
              await preflightGate;
              if (outcome.startsWith("post-analysis-rate-limit"))
                throw new GhRateLimitedError("rest_primary", Date.now() + 60_000);
            }
            if (
              !heldSeal &&
              database.sqlite.query("SELECT 1 FROM action_reservations WHERE owner_job_id=?").get(original.id)
            ) {
              heldSeal = true;
              await sealGate;
            }
            return { login: "reviewer", id: "101" };
          },
          getPullRequest: async () => live(),
          getCoherentPullRequestObservation: async () => ({
            pullRequest: live(),
            checks: ciRollupChecks(null, []),
            description,
          }),
          getPullRequestReviews: async () => [],
          run: async (args: readonly string[], stdin?: string | Uint8Array) => {
            if (args.includes("POST")) {
              const payload = JSON.parse(String(stdin));
              posts.push(payload.commit_id);
              if (posts.length === 1) {
                firstBody = payload.body;
                postEntered = true;
                await postGate;
                if (outcome === "lost-response") throw new Error("fixture lost POST response");
              }
              return { exitCode: 0, stdout: JSON.stringify({ submitted_at: new Date().toISOString() }), stderr: "" };
            }
            return {
              exitCode: 0,
              stdout: JSON.stringify([
                [
                  {
                    id: 456,
                    body: firstBody,
                    user: { id: 101, login: "reviewer" },
                    state: "APPROVED",
                    commit_id: firstHead,
                    submitted_at: new Date().toISOString(),
                  },
                ],
              ]),
              stderr: "",
            };
          },
        } as unknown as GhGateway);
        const runner = createSupervisedCommandRunner(lock.fd, (request) => {
          if (realGateway && request.command === "gh") {
            const response = cannedHeldReadResponse(
              request.args,
              heldReviewPullRequestJson({ headRefOid: firstHead, baseRefOid: firstHead }),
            );
            if (response === undefined) throw new Error(`unexpected supervised GitHub read: ${request.args.join(" ")}`);
            return {
              ...request,
              command: process.execPath,
              args: ["-e", `process.stdout.write(${JSON.stringify(response)});`],
            };
          }
          if (request.command === "git" && request.args[0] === "remote" && request.args[1] === "add")
            return { ...request, args: [...request.args.slice(0, 3), remote] };
          if (request.command.endsWith("bwrap")) {
            sessionStarts += 1;
            const output = analysisOutput({ headSha: liveHead, baseSha: firstHead });
            return {
              ...request,
              command: process.execPath,
              args: [
                "-e",
                abortModel
                  ? `await Bun.stdin.text(); if (!process.env.PARANG_REVIEW_TERMINAL_SOCKET) throw new Error("missing production terminal socket"); ${outcome === "abort-result" || outcome === "shutdown-result" || outcome === "abort-late-result" ? `const { sendReviewTerminalAnalysis } = await import(${JSON.stringify(new URL("../src/runtime/review-terminal-handoff.ts", import.meta.url).href)}); await sendReviewTerminalAnalysis(process.env.PARANG_REVIEW_TERMINAL_SOCKET, ${JSON.stringify(output)});` : ""} ${outcome === "abort-partial" ? 'process.stdout.write("partial");' : ""} const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(modelReady)}, "ready"); ${outcome.startsWith("abort-distinct-error") || outcome.startsWith("abort-overflow") || outcome === "abort-nonzero-empty" || outcome === "abort-result" ? `while (!fs.existsSync(${JSON.stringify(join(root, "model-release"))})) await Bun.sleep(5); ${outcome === "abort-nonzero-empty" ? "process.exit(1);" : outcome.startsWith("abort-overflow") ? 'process.stdout.write("x".repeat(70000));' : outcome === "abort-result" ? `process.stdout.write(${JSON.stringify(output)});` : ""}` : "setInterval(() => {}, 1000);"}`
                  : `await Bun.stdin.text(); const { sendReviewTerminalAnalysis } = await import(${JSON.stringify(new URL("../src/runtime/review-terminal-handoff.ts", import.meta.url).href)}); await sendReviewTerminalAnalysis(process.env.PARANG_REVIEW_TERMINAL_SOCKET, ${JSON.stringify(output)}); process.stdout.write(${JSON.stringify(output)});`,
              ],
            };
          }
          return request;
        });
        const options = {
          config: { providers: { github: {} } },
          repositories,
          runner,
          executionDatabasePath: databasePath,
          environment: {
            PARANG_GITHUB_USER_TOKEN: "token",
            PARANG_WORKSPACE_ROOT: join(root, "workspaces"),
            PARANG_GJC_AGENT_DIR: agentDir,
            PATH: process.env.PATH,
          },
          seams: { ...(realGateway ? {} : { gateway }), remoteObservationIntervalMs: 60_000 },
        };
        let closureFailures = 0;
        if (outcome === "abort-empty-handoff-retry") {
          const close = repositories.closeLocalResultNoResult.bind(repositories);
          repositories.closeLocalResultNoResult = (...args) => {
            try {
              return close(...args);
            } catch (error) {
              closureFailures++;
              throw error;
            }
          };
          database.sqlite.exec(`CREATE TRIGGER fail_empty_closure BEFORE UPDATE OF state ON local_result_handoffs_v1
            WHEN OLD.state='OPEN' AND NEW.state='CLOSED_NO_RESULT'
            BEGIN SELECT RAISE(ABORT, 'injected handoff transaction failure'); END`);
        }
        const runtime = await createProductionReviewWorkerRuntime(options);
        const control = await createProductionControlRuntime(options);
        const { probeLocalReadiness: _probeLocalReadiness, ...workerRuntime } = runtime;
        stop = startReviewWorkerLifecycle(repositories, {
          ...workerRuntime,
          executeReview: async (job, registered) => {
            try {
              return await workerRuntime.executeReview(job, registered);
            } catch (error) {
              if (outcome.startsWith("abort-distinct-error-late-confirmation") || outcome.startsWith("abort-late-")) {
                expect(error).toBeInstanceOf(Error);
                if (outcome.startsWith("abort-distinct-error-late-confirmation"))
                  expect((error as Error).message).toBe("Review terminal evidence was not acknowledged");
                else
                  expect(
                    database.sqlite.query("SELECT state FROM local_result_handoffs_v1 WHERE job_id=?").get(job.id),
                  ).toEqual({ state: outcome === "abort-late-result" ? "RESULT" : "CLOSED_NO_RESULT" });
                if (outcome !== "abort-distinct-error-late-confirmation-retry") {
                  const local = repositories.computeEnvironments.get("local")!;
                  const targets = repositories.listEnvironmentRequeueTargets("local");
                  expect(targets).toEqual([{ jobId: job.id, attempt: 1, pullRequestNumber: 7 }]);
                  expect(
                    repositories.beginEnvironmentRequeue("publication-winner", "local", local.revision, targets)
                      .items[0]?.state,
                  ).toBe("checking");
                }
              }
              throw error;
            }
          },
          reviewPollIntervalMs: 10,
          reviewHeartbeatIntervalMs:
            outcome === "success" ||
            outcome === "lost-response" ||
            (abortModel &&
              !outcome.startsWith("abort-distinct-error") &&
              !outcome.startsWith("abort-overflow") &&
              outcome !== "abort-nonzero-empty" &&
              !outcome.startsWith("abort-late-") &&
              outcome !== "shutdown-result")
              ? 20
              : 10_000,
        });
        const until = async (condition: () => boolean) => {
          const deadline = Date.now() + 30_000;
          while (!condition()) {
            if (Date.now() > deadline) throw new Error("fixture condition timed out");
            await Bun.sleep(5);
          }
        };
        await stop.startupReady;
        await until(() => (abortModel ? fs.existsSync(modelReady) : heldPreflight));
        expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id=?").get(original.id)).toEqual({
          state: "RUNNING",
        });
        if (outcome === "shutdown-no-operation") {
          // The supervised model is running with the production diagnostics socket;
          // no operator requeue operation is created.
          await stop();
          expect(repositories.getEnvironmentRequeue("publication-winner")).toBeNull();
          expect(
            database.sqlite.query("SELECT state,completion_code FROM review_jobs WHERE id=?").get(original.id),
          ).toEqual({ state: "QUEUED", completion_code: null });
          expect(
            database.sqlite.query("SELECT state,outcome_code FROM review_runs WHERE job_id=?").get(original.id),
          ).toEqual({ state: "CANCELLED", outcome_code: "claim_cancelled" });
          expect(
            database.sqlite.query("SELECT state FROM local_command_attempts_v1 WHERE job_id=?").get(original.id),
          ).toEqual({ state: "CLOSED" });
          expect(
            database.sqlite.query("SELECT state FROM local_command_executions_v1 WHERE state='DRAINED'").all().length,
          ).toBeGreaterThan(0);
          expect(
            database.sqlite.query("SELECT state FROM controller_worktree_executions_v1 WHERE state='DRAINED'").all()
              .length,
          ).toBeGreaterThan(0);
          expect(
            database.sqlite
              .query("SELECT state FROM controller_worktree_executions_v1 WHERE state NOT IN ('DRAINED','NOT_STARTED')")
              .all(),
          ).toEqual([]);
          expect(repositories.computeEnvironments.get("local")).toMatchObject({ running: 0, reserved: 0 });
          expect(database.sqlite.query("SELECT * FROM action_reservations").all()).toEqual([]);
          expect(posts).toEqual([]);
          return;
        }
        const local = repositories.computeEnvironments.get("local")!;
        repositories.computeEnvironments.update("local", local.revision, { enabled: false });
        const revision = repositories.computeEnvironments.get("local")!.revision;
        const targets = repositories.listEnvironmentRequeueTargets("local");
        expect(targets).toEqual([{ jobId: original.id, attempt: 1, pullRequestNumber: 7 }]);
        if (
          outcome !== "post-analysis-rate-limit-no-operation" &&
          outcome !== "abort-distinct-error-no-operation" &&
          outcome !== "abort-overflow-no-operation" &&
          (outcome === "abort-distinct-error-late-confirmation-retry" ||
            !outcome.startsWith("abort-distinct-error-late-confirmation")) &&
          !outcome.startsWith("abort-late-")
        )
          expect(
            repositories.beginEnvironmentRequeue("publication-winner", "local", revision, targets).items[0]?.state,
          ).toBe("checking");
        if (outcome === "abort-distinct-error-late-confirmation-retry") {
          database.sqlite.exec(`CREATE TRIGGER fail_local_settlement BEFORE UPDATE OF state ON environment_requeue_items
            WHEN OLD.state='checking' AND NEW.state <> 'checking'
            BEGIN SELECT RAISE(ABORT, 'injected settlement transaction failure'); END`);
          await Bun.sleep(60);
          expect(settlementAttempts).toBe(0);
          expect(repositories.getEnvironmentRequeue("publication-winner")?.items[0]?.state).toBe("checking");
        }
        if (outcome.startsWith("post-analysis-rate-limit")) {
          releasePreflight();
          await until(
            () =>
              database.sqlite
                .query<{ state: string }, [string]>("SELECT state FROM review_runs WHERE job_id=?")
                .get(original.id)?.state !== "RUNNING",
          );
          await stop();
          expect(
            database.sqlite.query("SELECT state FROM local_result_handoffs_v1 WHERE job_id=?").get(original.id),
          ).toEqual({ state: "RESULT" });
          expect(
            database.sqlite.query("SELECT state FROM local_command_attempts_v1 WHERE job_id=?").get(original.id),
          ).toEqual({ state: "CLOSED" });
          expect(
            database.sqlite
              .query("SELECT state FROM controller_worktree_executions_v1 WHERE state NOT IN ('DRAINED','NOT_STARTED')")
              .all(),
          ).toEqual([]);
          expect(
            database.sqlite.query("SELECT state FROM controller_worktree_executions_v1 WHERE state='DRAINED'").all()
              .length,
          ).toBeGreaterThan(0);
          expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id=?").get(original.id)).toEqual({
            state: outcome === "post-analysis-rate-limit" ? "CANCELLED" : "QUEUED",
          });
          expect(
            database.sqlite.query("SELECT state,outcome_code FROM review_runs WHERE job_id=?").get(original.id),
          ).toEqual({
            state: "CANCELLED",
            outcome_code:
              outcome === "post-analysis-rate-limit" ? "operator_result_not_replayed" : "github_rate_limited",
          });
          if (outcome === "post-analysis-rate-limit")
            expect(repositories.getEnvironmentRequeue("publication-winner")?.items[0]?.state).toBe("excluded");
          expect(repositories.computeEnvironments.get("local")).toMatchObject({ running: 0, reserved: 0 });
          expect(database.sqlite.query("SELECT * FROM action_reservations").all()).toEqual([]);
          expect(posts).toEqual([]);
          expect(database.sqlite.query("SELECT attempt FROM review_runs WHERE job_id=?").all(original.id)).toEqual([
            { attempt: 1 },
          ]);
          return;
        }
        if (abortModel && outcome !== "abort-result") {
          if (outcome === "shutdown-result") {
            expect(
              database.sqlite.query("SELECT state FROM local_result_handoffs_v1 WHERE job_id=?").get(original.id),
            ).toEqual({ state: "RESULT" });
            await stop();
            expect(repositories.getEnvironmentRequeue("publication-winner")?.items[0]?.state).toBe("excluded");
            expect(repositories.computeEnvironments.get("local")).toMatchObject({ running: 0, reserved: 0 });
            expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id=?").get(original.id)).not.toEqual({
              state: "QUEUED",
            });
            const disabled = repositories.computeEnvironments.get("local")!;
            repositories.computeEnvironments.update("local", disabled.revision, { enabled: true });
            markLocalReady(repositories);
            expect(repositories.claimNextReviewJob()).toBeNull();
            expect(database.sqlite.query("SELECT attempt FROM review_runs WHERE job_id=?").all(original.id)).toEqual([
              { attempt: 1 },
            ]);
            expect(posts).toEqual([]);
            return;
          }
          // Exit zero without a handoff makes the session reject with its own
          // error after confirmation but before the next heartbeat abort.
          if (outcome.startsWith("abort-late-")) {
            const running = database.sqlite
              .query<{ claim_token: string }, [string]>("SELECT claim_token FROM review_jobs WHERE id=?")
              .get(original.id)!;
            runtime.abortReviewJob!(running.claim_token, "review lease lost");
          } else if (
            outcome.startsWith("abort-distinct-error") ||
            outcome.startsWith("abort-overflow") ||
            outcome === "abort-nonzero-empty"
          )
            await writeFile(join(root, "model-release"), "release");
          if (outcome === "abort-empty-handoff-retry") {
            await until(() => closureFailures >= 2);
            expect(repositories.getEnvironmentRequeue("publication-winner")?.items[0]?.state).toBe("checking");
            expect(
              database.sqlite.query("SELECT state FROM local_result_handoffs_v1 WHERE job_id=?").get(original.id),
            ).toEqual({ state: "OPEN" });
            database.sqlite.exec("DROP TRIGGER fail_empty_closure");
            await until(() => repositories.getEnvironmentRequeue("publication-winner")?.items[0]?.state === "requeued");
            expect(
              database.sqlite.query("SELECT state FROM local_result_handoffs_v1 WHERE job_id=?").get(original.id),
            ).toEqual({ state: "CLOSED_NO_RESULT" });
            expect(database.sqlite.query("SELECT attempt FROM review_runs WHERE job_id=?").all(original.id)).toEqual([
              { attempt: 1 },
            ]);
            expect(settlementSuccesses).toBe(1);
          }
          if (outcome === "abort-distinct-error-late-confirmation-retry") {
            await until(() => settlementFailures > 0);
            expect(repositories.getEnvironmentRequeue("publication-winner")?.items[0]?.state).toBe("checking");
            expect(settlementSuccesses).toBe(0);
            expect(database.sqlite.query("SELECT attempt FROM review_runs WHERE job_id=?").all(original.id)).toEqual([
              { attempt: 1 },
            ]);
            database.sqlite.exec("DROP TRIGGER fail_local_settlement");
            await until(() => repositories.getEnvironmentRequeue("publication-winner")?.items[0]?.state === "excluded");
            const attemptsAfterRecovery = settlementAttempts;
            expect(settlementSuccesses).toBe(1);
            await Bun.sleep(60);
            expect(settlementAttempts).toBe(attemptsAfterRecovery);
            expect(settlementSuccesses).toBe(1);
          }
          await until(
            () =>
              database.sqlite
                .query<{ state: string }, [string]>("SELECT state FROM local_command_attempts_v1 WHERE job_id=?")
                .get(original.id)?.state === "CLOSED",
          );
          await until(
            () =>
              database.sqlite
                .query<{ count: number }, []>(
                  "SELECT COUNT(*) AS count FROM controller_worktree_executions_v1 WHERE state='OPEN'",
                )
                .get()!.count === 0,
          );
          if (outcome.startsWith("abort-late-")) {
            const expected = outcome === "abort-late-result" ? "excluded" : "requeued";
            expect(repositories.getEnvironmentRequeue("publication-winner")?.items[0]).toMatchObject({
              state: expected,
            });
            expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id=?").get(original.id)).toEqual({
              state: outcome === "abort-late-result" ? "CANCELLED" : "QUEUED",
            });
            expect(repositories.computeEnvironments.get("local")).toMatchObject({ running: 0, reserved: 0 });
            expect(database.sqlite.query("SELECT * FROM action_reservations").all()).toEqual([]);
          } else if (outcome === "abort-distinct-error-no-operation" || outcome === "abort-overflow-no-operation") {
            await until(
              () =>
                database.sqlite
                  .query<{ state: string }, [string]>("SELECT state FROM review_runs WHERE job_id=?")
                  .get(original.id)?.state !== "RUNNING",
            );
            expect(repositories.getEnvironmentRequeue("publication-winner")).toBeNull();
            expect(
              database.sqlite.query("SELECT state FROM local_result_handoffs_v1 WHERE job_id=?").get(original.id),
            ).toEqual({ state: "OPEN" });
            expect(
              database.sqlite.query("SELECT state,completion_code FROM review_jobs WHERE id=?").get(original.id),
            ).toEqual(
              outcome === "abort-overflow-no-operation"
                ? { state: "QUEUED", completion_code: "review_analysis_failed" }
                : { state: "FAILED", completion_code: "runtime_failure" },
            );
            expect(repositories.computeEnvironments.get("local")).toMatchObject({ running: 0, reserved: 0 });
          } else if (outcome.startsWith("abort-empty") || outcome === "abort-nonzero-empty") {
            await until(() => repositories.getEnvironmentRequeue("publication-winner")?.items[0]?.state === "requeued");
            expect(repositories.computeEnvironments.get("local")).toMatchObject({ running: 0, reserved: 0 });
          } else {
            await until(() => repositories.getEnvironmentRequeue("publication-winner")?.items[0]?.state === "excluded");
            expect(repositories.getEnvironmentRequeue("publication-winner")?.items[0]).toMatchObject({
              state: "excluded",
              reason: "result_unknown",
            });
            expect(
              database.sqlite.query("SELECT state FROM local_result_handoffs_v1 WHERE job_id=?").get(original.id),
            ).toEqual({ state: "CLOSED_UNKNOWN" });
            expect(
              database.sqlite.query("SELECT state,completion_code FROM review_jobs WHERE id=?").get(original.id),
            ).toEqual({ state: "FAILED", completion_code: "result_unknown" });
            expect(
              database.sqlite.query("SELECT state,outcome_code FROM review_runs WHERE job_id=?").get(original.id),
            ).toEqual({ state: "FAILED", outcome_code: "result_unknown" });
            expect(repositories.computeEnvironments.get("local")).toMatchObject({ running: 0, reserved: 0 });
            expect(
              database.sqlite.query("SELECT state FROM controller_worktree_executions_v1 WHERE state='DRAINED'").all()
                .length,
            ).toBeGreaterThan(0);
            expect(database.sqlite.query("SELECT * FROM action_reservations").all()).toEqual([]);
            expect(
              database.sqlite.query("SELECT state FROM local_command_executions_v1 WHERE state='DRAINED'").all().length,
            ).toBeGreaterThan(0);
            expect(
              database.sqlite
                .query("SELECT state FROM local_command_executions_v1 WHERE state NOT IN ('DRAINED','NOT_STARTED')")
                .all(),
            ).toEqual([]);
            const disabled = repositories.computeEnvironments.get("local")!;
            repositories.computeEnvironments.update("local", disabled.revision, { enabled: true });
            markLocalReady(repositories);
            expect(repositories.claimNextReviewJob()).toBeNull();
          }
          expect(posts).toEqual([]);
          expect(database.sqlite.query("SELECT attempt FROM review_runs WHERE job_id=?").all(original.id)).toEqual([
            { attempt: 1 },
          ]);
          return;
        }
        if (outcome === "abort-result") {
          expect(
            database.sqlite.query("SELECT state FROM local_result_handoffs_v1 WHERE job_id=?").get(original.id),
          ).toEqual({ state: "RESULT" });
          const beforeResultHeartbeat = checkingHeartbeats;
          await until(() => checkingHeartbeats > beforeResultHeartbeat);
          expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id=?").get(original.id)).toEqual({
            state: "RUNNING",
          });
          await writeFile(join(root, "model-release"), "release");
          await until(() => heldPreflight);
        }
        const beforePreflightHeartbeat = checkingHeartbeats;
        await until(() => checkingHeartbeats > beforePreflightHeartbeat);
        releasePreflight();
        await until(() => heldSeal);
        const beforeSealHeartbeat = checkingHeartbeats;
        await until(() => checkingHeartbeats > beforeSealHeartbeat);
        expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id=?").get(original.id)).toEqual({
          state: "RUNNING",
        });
        releaseSeal();
        await until(() => postEntered);
        const beforePostHeartbeat = checkingHeartbeats;
        await until(() => checkingHeartbeats > beforePostHeartbeat);
        expect(posts).toEqual([firstHead]);
        expect(repositories.getEnvironmentRequeue("publication-winner")?.items[0]?.state).toBe("checking");
        expect(repositories.computeEnvironments.get("local")).toMatchObject({ running: 1 });
        // A fenced live original still owns the unique live-job slot. A newer
        // head cannot be queued until the publication owner terminalizes.
        liveHead = secondHead;
        repositories.insertOrGetReviewDescriptionSnapshot({
          repositoryId: repository.id,
          pullRequestNumber: 7,
          headSha: secondHead,
          baseSha: firstHead,
          observedDescriptionDigest: description.observedDescriptionDigest,
          projectionDigest: description.projection.projectionDigest,
          projection: description.projection,
        });
        repositories.recordCiSnapshot(repository.id, 7, secondHead, "PASSED");
        expect(
          repositories.enqueueReviewForPassedHead(
            repository.id,
            7,
            secondHead,
            { ...reviewJob(description), baseSha: firstHead, requestEpoch: new Date().toISOString() },
            undefined,
            true,
            0,
            "manual",
          ),
        ).toBeNull();
        const disabled = repositories.computeEnvironments.get("local")!;
        repositories.computeEnvironments.update("local", disabled.revision, { enabled: true });
        markLocalReady(repositories);
        expect(repositories.claimNextReviewJob()).toBeNull();
        expect(
          database.sqlite.query("SELECT COUNT(*) AS count FROM review_jobs WHERE head_sha=?").get(secondHead),
        ).toEqual({ count: 0 });
        const enabled = repositories.computeEnvironments.get("local")!;
        repositories.computeEnvironments.update("local", enabled.revision, { enabled: false });
        releasePost();
        await until(() => repositories.getEnvironmentRequeue("publication-winner")?.items[0]?.state !== "checking");
        expect(repositories.getEnvironmentRequeue("publication-winner")?.items[0]).toMatchObject({
          state: "excluded",
          reason: outcome === "lost-response" ? "publication_pending" : "completed_or_publication_owned",
        });
        expect(
          database.sqlite
            .query("SELECT state FROM controller_worktree_executions_v1 WHERE state NOT IN ('DRAINED','NOT_STARTED')")
            .all(),
        ).toEqual([]);
        expect(
          database.sqlite.query("SELECT state FROM controller_worktree_executions_v1 WHERE state='DRAINED'").all()
            .length,
        ).toBeGreaterThan(0);
        expect(repositories.computeEnvironments.get("local")).toMatchObject({ running: 0, reserved: 0 });
        if (outcome === "lost-response") await control.reconcilePublications!();
        expect(
          database.sqlite.query("SELECT state FROM action_reservations WHERE owner_job_id=?").get(original.id),
        ).toEqual({ state: "CONFIRMED" });
        expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id=?").get(original.id)).toEqual({
          state: "COMPLETED",
        });
        expect(database.sqlite.query("SELECT attempt FROM review_runs WHERE job_id=?").all(original.id)).toEqual([
          { attempt: 1 },
        ]);
        const successor = enqueue(secondHead);
        const stoppedLocal = repositories.computeEnvironments.get("local")!;
        repositories.computeEnvironments.update("local", stoppedLocal.revision, { enabled: true });
        markLocalReady(repositories);
        await until(
          () =>
            database.sqlite
              .query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id=?")
              .get(successor.id)?.state === "COMPLETED",
        );
        expect(posts).toEqual([firstHead, secondHead]);
        expect(database.sqlite.query("SELECT attempt FROM review_runs WHERE job_id=?").all(successor.id)).toEqual([
          { attempt: 1 },
        ]);
      } finally {
        releasePreflight();
        releaseSeal();
        releasePost();
        await stop?.();
        lock();
        database.close();
        await rm(root, { recursive: true, force: true });
      }
    },
    90_000,
  );
}

async function runRestartRecoveryStartup(root: string, databasePath: string): Promise<void> {
  const configPath = join(root, "restart-config.toml");
  const workspaceRoot = join(root, "restart-workspaces");
  await mkdir(workspaceRoot, { recursive: true });
  await writeFile(configPath, "[providers.github]\n");
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("probe") });
  const port = probe.port;
  probe.stop(true);
  const script = join(root, "restart-worker.ts");
  await writeFile(
    script,
    `
import { runReviewWorker } from ${JSON.stringify(new URL("../src/cli/review-worker.ts", import.meta.url).href)};
const running = runReviewWorker(process.env.CONFIG, {
  executeReview: async (job) => {
    if (job.publicationOnly) {
      const { appendFileSync } = await import('node:fs');
      appendFileSync(${JSON.stringify(join(root, "restart-publications"))}, JSON.stringify({ id: job.id, token: job.claimToken }) + '\\n');
      throw new Error('fixture stops before publication');
    }
    throw new Error("disabled worker must not claim");
  },
  isWorktreeReclaimable: () => true,
});
const ready = (async () => {
  for (let i = 0; i < 1000; i++) {
    try { if ((await fetch("http://127.0.0.1:" + process.env.PARANG_WORKER_METRICS_PORT + "/metrics")).ok) {
      process.kill(process.pid, "SIGTERM"); return;
    } } catch {}
    await Bun.sleep(10);
  }
  throw new Error("restart worker did not become ready");
})();
await Promise.race([running, ready]);
await running;
`,
  );
  const child = Bun.spawn([process.execPath, script], {
    env: {
      ...process.env,
      CONFIG: configPath,
      PARANG_DATABASE_PATH: databasePath,
      PARANG_WORKSPACE_ROOT: workspaceRoot,
      PARANG_WORKER_METRICS_PORT: String(port),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(`restart worker failed (${code}): ${stdout} ${stderr}`);
}

for (const superseded of [false, true])
  test.skipIf(process.platform !== "linux")(
    `worker startup recovers a ${superseded ? "superseded" : "current"} local reservation after predispatch worker death`,
    async () => {
      const root = await mkdtemp(join(tmpdir(), "parang-reserved-restart-"));
      const databasePath = join(root, "parang.sqlite");
      const database = new ParangDatabase(databasePath);
      let child: ReturnType<typeof Bun.spawn> | undefined;
      try {
        const repositories = new Repositories(database);
        setLocalLaneLimit(repositories, 1);
        const configured = { ...repository, reviewConfigId: policyReviewConfigId(repository, "github.com") };
        const job = admitNativeJob(repositories, configured, new Date().toISOString(), false);
        const script = join(root, "claim-worker.ts");
        await writeFile(
          script,
          `
import { writeFile } from "node:fs/promises";
import { ParangDatabase } from ${JSON.stringify(new URL("../src/storage/database.ts", import.meta.url).href)};
import { Repositories } from ${JSON.stringify(new URL("../src/storage/repositories.ts", import.meta.url).href)};
import { acquireNativeFileLock } from ${JSON.stringify(new URL("../src/runtime/native-child-process.ts", import.meta.url).href)};
const lock = await acquireNativeFileLock(process.env.DATABASE, 0);
const database = new ParangDatabase(process.env.DATABASE);
const repositories = new Repositories(database);
const job = repositories.claimNextReviewJob();
if (!job || !job.claimToken) throw new Error("fixture claim failed");
await writeFile(process.env.CLAIMED, job.claimToken);
await new Promise(() => { setInterval(() => {}, 1000); });
`,
        );
        const marker = join(root, "claimed");
        child = Bun.spawn([process.execPath, script], {
          env: { ...process.env, DATABASE: databasePath, CLAIMED: marker },
          stdout: "inherit",
          stderr: "inherit",
        });
        const deadline = Date.now() + 30_000;
        while (!fs.existsSync(marker)) {
          if (Date.now() > deadline || child.exitCode !== null) throw new Error("fixture claim did not start");
          await Bun.sleep(5);
        }
        const claimToken = await Bun.file(marker).text();
        expect(
          database.sqlite
            .query("SELECT state FROM compute_environment_reservations WHERE claim_token=?")
            .get(claimToken),
        ).toEqual({ state: "RESERVED" });
        const local = repositories.computeEnvironments.get("local")!;
        repositories.computeEnvironments.update("local", local.revision, { enabled: false });
        const targets = repositories.listEnvironmentRequeueTargets("local");
        expect(targets).toEqual([{ jobId: job.id, attempt: 1, pullRequestNumber: 7 }]);
        const revision = repositories.computeEnvironments.get("local")!.revision;
        expect(
          repositories.beginEnvironmentRequeue("reserved-restart", "local", revision, targets).items[0]?.state,
        ).toBe("checking");
        let successor: ReviewJob | null = null;
        if (superseded) {
          const nextHead = "d".repeat(40);
          const requestedAt = new Date().toISOString();
          repositories.upsertReviewRequest({
            requestAuthority: "assignment",
            repositoryId: repository.id,
            pullRequestNumber: 7,
            headSha,
            source: "poll",
            requestedAt,
          });
          repositories.upsertReviewRequest({
            requestAuthority: "assignment",
            repositoryId: repository.id,
            pullRequestNumber: 7,
            headSha: nextHead,
            source: "poll",
            requestedAt,
          });
          const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
          repositories.insertOrGetReviewDescriptionSnapshot({
            repositoryId: repository.id,
            pullRequestNumber: 7,
            headSha: nextHead,
            baseSha,
            observedDescriptionDigest: description.observedDescriptionDigest,
            projectionDigest: description.projection.projectionDigest,
            projection: description.projection,
          });
          repositories.recordCiSnapshot(repository.id, 7, nextHead, "PASSED");
          successor = repositories.enqueueReviewForPassedHead(
            repository.id,
            7,
            nextHead,
            { ...reviewJob(description, configured), requestEpoch: requestedAt },
            undefined,
            true,
            0,
            "manual",
          );
          expect(successor).not.toBeNull();
          expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id=?").get(job.id)).toEqual({
            state: "CANCELLED",
          });
          expect(repositories.getEnvironmentRequeue("reserved-restart")?.items[0]?.state).toBe("checking");
        }
        process.kill(child.pid, "SIGKILL");
        await child.exited;
        expect(child.signalCode).toBe("SIGKILL");
        expect(database.sqlite.query("SELECT * FROM local_command_attempts_v1").all()).toEqual([]);
        expect(database.sqlite.query("SELECT * FROM controller_worktree_custody_v1").all()).toEqual([]);
        await runRestartRecoveryStartup(root, databasePath);
        expect(repositories.getEnvironmentRequeue("reserved-restart")?.items[0]?.state).toBe(
          superseded ? "excluded" : "requeued",
        );
        expect(
          database.sqlite
            .query("SELECT state FROM compute_environment_reservations WHERE claim_token=?")
            .get(claimToken),
        ).toEqual({ state: "RELEASED" });
        expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id=?").get(job.id)).toEqual({
          state: superseded ? "CANCELLED" : "QUEUED",
        });
        await runRestartRecoveryStartup(root, databasePath);
        expect(repositories.getEnvironmentRequeue("reserved-restart")?.items[0]?.state).toBe(
          superseded ? "excluded" : "requeued",
        );
        expect(database.sqlite.query("SELECT attempt FROM review_runs WHERE job_id=?").all(job.id)).toEqual([
          { attempt: 1 },
        ]);
        expect(database.sqlite.query("SELECT * FROM action_reservations").all()).toEqual([]);
        const disabled = repositories.computeEnvironments.get("local")!;
        repositories.computeEnvironments.update("local", disabled.revision, { enabled: true });
        markLocalReady(repositories);
        expect(repositories.claimNextReviewJob()).toMatchObject({ id: superseded ? successor!.id : job.id });
        expect(repositories.claimNextReviewJob()).toBeNull();
        expect(
          database.sqlite.query("SELECT attempt FROM review_runs WHERE job_id=? ORDER BY attempt").all(job.id),
        ).toEqual(superseded ? [{ attempt: 1 }] : [{ attempt: 1 }, { attempt: 2 }]);
        if (superseded)
          expect(database.sqlite.query("SELECT attempt FROM review_runs WHERE job_id=?").all(successor!.id)).toEqual([
            { attempt: 1 },
          ]);
      } finally {
        if (child && child.exitCode === null && child.signalCode === null) child.kill();
        await child?.exited;
        database.close();
        await rm(root, { recursive: true, force: true });
      }
    },
    90_000,
  );

// A separate process is essential here: a stopped lifecycle or a dropped
// callback does not prove recovery after the original worker actually dies.
for (const outcome of [
  "success",
  "lost-response",
  "lost-response-independent-lane",
  "fenced-worker-death",
  "fenced-worker-death-absent",
  "orphaned-gateway",
  "orphaned-admission",
  "drained-admission",
  "live-admission",
  "changed-base-admission",
  "changed-base-crash-before-callback",
  "cached-identity-rate-limit",
  "cached-identity-rate-limit-no-operation",
  "cached-identity-rate-limit-late-confirmation",
  "drained-worktree",
  "unknown-drained-worktree",
  "unknown-drained-worktree-new-head",
  "unknown-drained-worktree-new-base",
  "unknown-drained-worktree-cancelled-successor",
  "unknown-drained-worktree-dashboard-stop",
  "unknown-drained-worktree-chat-stop",
  "unknown-drained-worktree-late-confirmation-policy-rotation",
  "sealed-worktree",
  "superseded-sealed-worktree",
  "superseded-base-sealed-worktree",
  "cancelled-successor-sealed-worktree",
  "policy-rotation-sealed-worktree",
  "superseded-worktree",
] as const) {
  test.skipIf(process.platform !== "linux")(
    `local publication recovery after worker SIGKILL: ${outcome}`,
    async () => {
      const root = await mkdtemp(join(tmpdir(), "parang-requeue-restart-"));
      const databasePath = join(root, "parang.sqlite");
      const database = new ParangDatabase(databasePath);
      let child: ReturnType<typeof Bun.spawn> | undefined;
      let stop: ReturnType<typeof startReviewWorkerLifecycle> | undefined;
      let lock: Awaited<ReturnType<typeof acquireNativeFileLock>> | undefined;
      let orphanPid: number | undefined;
      try {
        const repositories = new Repositories(database);
        setLocalLaneLimit(repositories, 1);
        const configured =
          outcome === "drained-admission" ||
          outcome === "drained-worktree" ||
          outcome.startsWith("unknown-drained-worktree") ||
          outcome.endsWith("sealed-worktree") ||
          outcome === "superseded-worktree" ||
          outcome === "changed-base-crash-before-callback"
            ? { ...repository, reviewConfigId: policyReviewConfigId(repository, "github.com") }
            : repository;
        repositories.upsertRepository({ ...configured, githubHost: "github.com" });
        const source = join(root, "source");
        const remote = join(root, "remote.git");
        const agentDir = join(root, "agent");
        await mkdir(source);
        await mkdir(agentDir);
        await runGit(["init", "--quiet"], source);
        await runGit(["config", "user.email", "test@example.invalid"], source);
        await runGit(["config", "user.name", "Test"], source);
        await writeFile(join(source, "review.txt"), "first\n");
        await runGit(["add", "."], source);
        await runGit(["commit", "--quiet", "-m", "first"], source);
        const firstHead = await runGit(["rev-parse", "HEAD"], source);
        await writeFile(join(source, "review.txt"), "second\n");
        await runGit(["commit", "--quiet", "-am", "second"], source);
        const secondHead = await runGit(["rev-parse", "HEAD"], source);
        await runGit(["clone", "--bare", "--quiet", source, remote], root);
        const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
        const enqueue = (head: string, base = firstHead) => {
          repositories.insertOrGetReviewDescriptionSnapshot({
            repositoryId: repository.id,
            pullRequestNumber: 7,
            headSha: head,
            baseSha: base,
            observedDescriptionDigest: description.observedDescriptionDigest,
            projectionDigest: description.projection.projectionDigest,
            projection: description.projection,
          });
          repositories.recordCiSnapshot(repository.id, 7, head, "PASSED");
          const job = repositories.enqueueReviewForPassedHead(
            repository.id,
            7,
            head,
            { ...reviewJob(description, configured), baseSha: base, requestEpoch: new Date().toISOString() },
            undefined,
            true,
            0,
            "manual",
          );
          if (!job) throw new Error("fixture job was not enqueued");
          return job;
        };
        const original = enqueue(firstHead);
        const moduleUrl = (path: string) => new URL(path, import.meta.url).href;
        const prView = heldReviewPullRequestJson({ headRefOid: firstHead, baseRefOid: firstHead });
        const config = {
          root,
          databasePath,
          remote,
          agentDir,
          firstHead,
          prView,
          rollup: emptyPullRequestRollup(prView),
          outcome: outcome === "lost-response-independent-lane" ? "lost-response" : outcome,
        };
        const script = join(root, "worker.ts");
        await writeFile(
          script,
          `
import { writeFile, appendFile, access } from "node:fs/promises";
import { join } from "node:path";
import { ParangDatabase } from ${JSON.stringify(moduleUrl("../src/storage/database.ts"))};
import { Repositories } from ${JSON.stringify(moduleUrl("../src/storage/repositories.ts"))};
import { acquireNativeFileLock } from ${JSON.stringify(moduleUrl("../src/runtime/native-child-process.ts"))};
import { createSupervisedCommandRunner } from ${JSON.stringify(moduleUrl("../src/runtime/production-command.ts"))};
import { createProductionReviewWorkerRuntime } from ${JSON.stringify(moduleUrl("../src/runtime/production.ts"))};
import { startReviewWorkerLifecycle } from ${JSON.stringify(moduleUrl("../src/cli/daemon/review-worker.ts"))};
const c = ${JSON.stringify(config)};
const db = new ParangDatabase(c.databasePath);
const repositories = new Repositories(db);
const lock = await acquireNativeFileLock(c.databasePath, 0);
if (c.outcome.endsWith("sealed-worktree")) {
  const materialize = repositories.materializePublicationIntentV2.bind(repositories);
  repositories.materializePublicationIntentV2 = (...args) => {
    const local = repositories.computeEnvironments.get("local");
    repositories.computeEnvironments.update("local", local.revision, { enabled: false });
    const revision = repositories.computeEnvironments.get("local").revision;
    repositories.beginEnvironmentRequeue("restart-winner", "local", revision, repositories.listEnvironmentRequeueTargets("local"));
    const seal = materialize(...args);
    require("node:fs").writeFileSync(join(c.root, "sealed-barrier"), "ready");
    process.kill(process.pid, "SIGSTOP");
    return seal;
  };
}
if (c.outcome.startsWith("cached-identity-rate-limit")) repositories.recordGitHubIdentity("github.com", "reviewer");
let launched = false, held = false, startupIdentity = false;
const runner = createSupervisedCommandRunner(lock.fd, request => {
  if (request.command === "gh") {
    const args = request.args;
    const cachedIdentity = c.outcome.startsWith("cached-identity-rate-limit") && args[0] === "api" && args[1] === "user";
    const startupFailure = cachedIdentity && !startupIdentity;
    if (startupFailure) startupIdentity = true;
    const preflight = (c.outcome.endsWith("sealed-worktree")) ? false : cachedIdentity && !startupFailure && !held ? true : !held && ((c.outcome === "orphaned-admission" || c.outcome === "drained-admission" || c.outcome === "live-admission" || c.outcome === "changed-base-admission" || c.outcome === "changed-base-crash-before-callback")
      ? args[0] === "pr" && args[1] === "view" && request.executionCustody !== undefined
      : launched && args[0] === "api" && args[1] === "user");
    if (preflight) held = true;
    const post = args.includes("POST");
    const response = args[0] === "api" && args[1] === "user" ? JSON.stringify({ login: "reviewer", id: 101 })
      : args[0] === "pr" && args[1] === "view" ? (preflight && (c.outcome === "changed-base-admission" || c.outcome === "changed-base-crash-before-callback") ? JSON.stringify({ ...JSON.parse(c.prView), baseRefOid: "d".repeat(40) }) : c.prView)
      : args[0] === "api" && args[1] === "graphql" ? c.rollup
      : args.some(arg => arg.includes("/reviews?") || arg.includes("/timeline?")) ? "[]" : undefined;
    if (!post && response === undefined) throw new Error("unexpected gh command: " + args.join(" "));
    const program = \`
      const fs = require("node:fs");
      const root = process.env.FIXTURE_ROOT;
      const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
      if (process.env.STARTUP_FAILURE === "1") { process.stderr.write("HTTP 403: API rate limit exceeded"); process.exit(1); }
      if (process.env.PREFLIGHT === "1") {
        fs.writeFileSync(root + "/preflight", "ready");
        while (!fs.existsSync(root + "/release")) await sleep(5);
        if (process.env.OUTCOME === "orphaned-admission") {
          fs.writeFileSync(root + "/orphan.json.tmp", JSON.stringify({ pid: process.pid, supervisor: process.ppid }));
          fs.renameSync(root + "/orphan.json.tmp", root + "/orphan.json");
          await new Promise(() => { setInterval(() => {}, 1000); });
        }
      }
      if (process.env.PREFLIGHT === "1" && process.env.OUTCOME.startsWith("cached-identity-rate-limit")) { process.stderr.write("HTTP 403: API rate limit exceeded"); process.exit(1); }
      if (process.env.POST === "1") {
        const payload = JSON.parse(await Bun.stdin.text());
        fs.appendFileSync(root + "/post-count", "post;");
        fs.writeFileSync(root + "/post.json", JSON.stringify(payload));
        if (process.env.OUTCOME === "orphaned-gateway" || process.env.OUTCOME.startsWith("fenced-worker-death")) {
          fs.writeFileSync(root + "/orphan.json.tmp", JSON.stringify({ pid: process.pid, supervisor: process.ppid }));
          fs.renameSync(root + "/orphan.json.tmp", root + "/orphan.json");
          await new Promise(() => { setInterval(() => {}, 1000); });
        }
        if (process.env.OUTCOME === "lost-response") process.exit(1);
        process.stdout.write(JSON.stringify({ id: 123, commit_id: payload.commit_id, state: "APPROVED", submitted_at: new Date().toISOString() }));
      } else process.stdout.write(process.env.RESPONSE);
    \`;
    return { ...request, command: process.execPath, args: ["-e", program], env: { ...request.env,
      FIXTURE_ROOT: c.root, PREFLIGHT: preflight ? "1" : "0", POST: post ? "1" : "0", STARTUP_FAILURE: startupFailure ? "1" : "0", OUTCOME: c.outcome, RESPONSE: response ?? "" } };
  }
  if (request.command === "git" && request.args[0] === "remote" && request.args[1] === "add")
    return { ...request, args: [...request.args.slice(0, 3), c.remote] };
  if (request.command.endsWith("bwrap")) {
    require("node:fs").writeFileSync(join(c.root, "model-started"), "started");
    launched = true;
    return { ...request, env: { ...request.env, FIXTURE_ROOT: c.root }, command: process.execPath, args: ["-e", c.outcome.startsWith("unknown-drained-worktree") ? ${JSON.stringify(`await Bun.stdin.text(); const fs = require("node:fs"); fs.writeFileSync(process.env.FIXTURE_ROOT + "/unknown-barrier", "ready"); while (!fs.existsSync(process.env.FIXTURE_ROOT + "/release-model")) await Bun.sleep(5);`)} : ${JSON.stringify(`await Bun.stdin.text(); const { sendReviewTerminalAnalysis } = await import(${JSON.stringify(moduleUrl("../src/runtime/review-terminal-handoff.ts"))}); await sendReviewTerminalAnalysis(process.env.PARANG_REVIEW_TERMINAL_SOCKET, ${JSON.stringify(analysisOutput({ headSha: firstHead, baseSha: firstHead }))}); process.stdout.write(${JSON.stringify(analysisOutput({ headSha: firstHead, baseSha: firstHead }))});`)}] };
  }
  return request;
});
const runtime = await createProductionReviewWorkerRuntime({ config: { providers: { github: {} } }, repositories, runner,
  executionDatabasePath: c.databasePath, environment: { PARANG_GITHUB_USER_TOKEN: "token", PARANG_WORKSPACE_ROOT: join(c.root, "workspaces"), PARANG_GJC_AGENT_DIR: c.agentDir, PATH: process.env.PATH },
  seams: { remoteObservationIntervalMs: 60000 } });
if (c.outcome.startsWith("cached-identity-rate-limit")) runtime.rateLimitGate.recordSuccess(runtime.rateLimitGate.generation());
const { probeLocalReadiness, ...worker } = runtime;
startReviewWorkerLifecycle(repositories, { ...worker, reviewPollIntervalMs: 10, reviewHeartbeatIntervalMs: c.outcome === "live-admission" ? 20 : 10000,
  executeReview: async (job, registered) => {
    const result = await worker.executeReview(job, registered);
    if (c.outcome === "cached-identity-rate-limit-late-confirmation") {
      const env = repositories.computeEnvironments.get("local");
      const targets = repositories.listEnvironmentRequeueTargets("local");
      if (targets.length !== 1 || targets[0].jobId !== job.id) throw new Error("wrong late confirmation target");
      repositories.beginEnvironmentRequeue("restart-winner", "local", env.revision, targets);
    }
    return result;
  },
  afterReviewSettlement: job => {
    if (c.outcome === "changed-base-admission" || c.outcome.startsWith("cached-identity-rate-limit")) worker.afterReviewSettlement?.(job);
    process.kill(process.pid, "SIGKILL");
  } });
await new Promise(() => {});
`,
        );
        child = Bun.spawn([process.execPath, script], { stdout: "inherit", stderr: "inherit" });
        const until = async (condition: () => boolean) => {
          const deadline = Date.now() + 30_000;
          while (!condition()) {
            if (Date.now() > deadline) throw new Error("fixture condition timed out");
            await Bun.sleep(5);
          }
        };
        const sealedWorktree = outcome.endsWith("sealed-worktree");
        await until(() =>
          fs.existsSync(
            join(
              root,
              sealedWorktree
                ? "sealed-barrier"
                : outcome.startsWith("unknown-drained-worktree")
                  ? "unknown-barrier"
                  : "preflight",
            ),
          ),
        );
        // Cached identity recovery holds the first tracked read; other paths
        // have already drained an earlier tracked identity read.
        if (!outcome.startsWith("cached-identity-rate-limit"))
          expect(
            database.sqlite.query("SELECT state FROM local_command_executions_v1 WHERE state='DRAINED'").all().length,
          ).toBeGreaterThan(0);
        if (!sealedWorktree && !outcome.startsWith("unknown-drained-worktree"))
          expect(
            database.sqlite.query("SELECT state FROM local_command_executions_v1 WHERE state='OPEN'").all().length,
          ).toBeGreaterThan(0);
        if (outcome.startsWith("unknown-drained-worktree")) {
          process.kill(child.pid, "SIGSTOP");
          await until(() => /^State:\s+T/m.test(readFileSync(`/proc/${child!.pid}/status`, "utf8")));
        }
        const local = repositories.computeEnvironments.get("local")!;
        if (!sealedWorktree) repositories.computeEnvironments.update("local", local.revision, { enabled: false });
        const targets = [{ jobId: original.id, attempt: 1, pullRequestNumber: 7 }];
        // Sealed fixtures confirmed this exact snapshot inside materialization.
        // It is replayable, but no longer offered to a second operation.
        expect(repositories.listEnvironmentRequeueTargets("local")).toEqual(sealedWorktree ? [] : targets);
        const revision = repositories.computeEnvironments.get("local")!.revision;
        if (
          outcome !== "cached-identity-rate-limit-no-operation" &&
          outcome !== "cached-identity-rate-limit-late-confirmation" &&
          outcome !== "unknown-drained-worktree-late-confirmation-policy-rotation"
        )
          expect(
            repositories.beginEnvironmentRequeue("restart-winner", "local", revision, targets).items[0]?.state,
          ).toBe("checking");
        if (outcome.startsWith("unknown-drained-worktree")) {
          const claim = database.sqlite
            .query<{ claim_token: string }, [string]>("SELECT claim_token FROM review_jobs WHERE id=?")
            .get(original.id)!.claim_token;
          expect(
            database.sqlite.query("SELECT state FROM local_result_handoffs_v1 WHERE claim_token=?").get(claim),
          ).toEqual({ state: "OPEN" });
          await writeFile(join(root, "release-model"), "release");
          await until(
            () =>
              database.sqlite
                .query("SELECT 1 FROM controller_worktree_executions_v1 WHERE claim_token=? AND state='OPEN'")
                .get(claim) === null,
          );
          process.kill(child.pid, "SIGKILL");
          await child.exited;
          expect(child.signalCode).toBe("SIGKILL");
          if (outcome === "unknown-drained-worktree-late-confirmation-policy-rotation") {
            // Match the startup ordering: capture old owners and scan before a
            // control-plane confirmation arrives; polling retains that capture.
            lock = await acquireNativeFileLock(databasePath, 10_000);
            const previousClaims = repositories.capturePreviousLocalClaims();
            expect(previousClaims.has(claim)).toBeTrue();
            expect(repositories.recoverLocalPublicationRequeues()).toBe(0);
            expect(
              repositories.beginEnvironmentRequeue("restart-winner", "local", revision, targets).items[0]?.state,
            ).toBe("checking");
            const rotated = {
              ...configured,
              requirePassedCi: !configured.requirePassedCi,
              ciEnforcementGeneration: 1,
            };
            const nextReviewConfigId = policyReviewConfigId(rotated, "github.com");
            expect(nextReviewConfigId).not.toBe(configured.reviewConfigId);
            expect(
              repositories.applyRepositoryPolicy(repository.id, (current) => ({
                input: { ...current, requirePassedCi: rotated.requirePassedCi },
                nextReviewConfigId,
                webhookIntent: undefined,
              })),
            ).toEqual({ reviewsRequeued: true });
            expect(
              database.sqlite.query("SELECT state,completion_code FROM review_jobs WHERE id=?").get(original.id),
            ).toEqual({
              state: "CANCELLED",
              completion_code: "superseded_evidence_epoch",
            });
            const successor = database.sqlite
              .query<{ id: string }, [string, string]>(
                "SELECT id FROM review_jobs WHERE repository_id=? AND review_config_id=? AND state='QUEUED'",
              )
              .get(repository.id, nextReviewConfigId);
            expect(successor).not.toBeNull();
            expect(successor!.id).not.toBe(original.id);
            const successorSnapshot = database.sqlite.query("SELECT * FROM review_jobs WHERE id=?").get(successor!.id);
            const originalSnapshot = database.sqlite.query("SELECT * FROM review_jobs WHERE id=?").get(original.id);
            const originalRunSnapshot = database.sqlite.query("SELECT * FROM review_runs WHERE id=?").get(claim);
            expect(repositories.recoverLocalPublicationRequeues(previousClaims)).toBe(1);
            expect(repositories.recoverLocalPublicationRequeues(previousClaims)).toBe(0);
            expect(repositories.getEnvironmentRequeue("restart-winner")?.items[0]).toMatchObject({
              state: "excluded",
              reason: "result_unknown",
            });
            expect(
              database.sqlite.query("SELECT state FROM local_result_handoffs_v1 WHERE claim_token=?").get(claim),
            ).toEqual({
              state: "CLOSED_UNKNOWN",
            });
            expect(repositories.computeEnvironments.get("local")).toMatchObject({ running: 0, reserved: 0 });
            expect(database.sqlite.query("SELECT * FROM review_jobs WHERE id=?").get(successor!.id)).toEqual(
              successorSnapshot,
            );
            expect(database.sqlite.query("SELECT * FROM review_jobs WHERE id=?").get(original.id)).toEqual(
              originalSnapshot,
            );
            expect(database.sqlite.query("SELECT * FROM review_runs WHERE id=?").get(claim)).toEqual(
              originalRunSnapshot,
            );
            expect(database.sqlite.query("SELECT attempt FROM review_runs WHERE job_id=?").all(original.id)).toEqual([
              { attempt: 1 },
            ]);
            expect(database.sqlite.query("SELECT * FROM review_runs WHERE job_id=?").all(successor!.id)).toEqual([]);
            expect(fs.existsSync(join(root, "restart-publications"))).toBeFalse();
            expect(fs.existsSync(join(root, "post-count"))).toBeFalse();
            return;
          }
          if (
            outcome === "unknown-drained-worktree-dashboard-stop" ||
            outcome === "unknown-drained-worktree-chat-stop"
          ) {
            lock = await acquireNativeFileLock(databasePath, 10_000);
            const previousClaims = repositories.capturePreviousLocalClaims();
            const dashboard = outcome === "unknown-drained-worktree-dashboard-stop";
            const stopped = dashboard
              ? repositories.cancelDashboardExecution(original.id, "cancelled_by_dashboard", 1)
              : repositories.cancelDashboardJob(original.id, "cancelled_by_chat");
            expect(stopped.outcome).toBe("cancelled");
            const reason = dashboard ? "cancelled_by_dashboard" : "cancelled_by_chat";
            const job = () => database.sqlite.query("SELECT * FROM review_jobs WHERE id=?").get(original.id);
            const run = () => database.sqlite.query("SELECT * FROM review_runs WHERE id=?").get(claim);
            const before = { job: job(), run: run() };
            expect(before.job).toMatchObject({ state: "CANCELLED", completion_code: reason });
            expect(before.run).toMatchObject({
              state: "CANCELLED",
              outcome_kind: "claim_cancelled",
              outcome_code: reason,
            });
            expect(repositories.recoverLocalPublicationRequeues(previousClaims)).toBe(1);
            expect(repositories.recoverLocalPublicationRequeues()).toBe(0);
            expect({ job: job(), run: run() }).toEqual(before);
            expect(repositories.getEnvironmentRequeue("restart-winner")?.items[0]).toMatchObject({
              state: "excluded",
              reason: "result_unknown",
            });
            expect(
              database.sqlite.query("SELECT state FROM local_result_handoffs_v1 WHERE claim_token=?").get(claim),
            ).toEqual({ state: "CLOSED_UNKNOWN" });
            expect(
              database.sqlite
                .query(
                  "SELECT head_sha FROM active_local_unknown_result_holds_v1 WHERE repository_id=? AND pull_request_number=7",
                )
                .all(repository.id),
            ).toEqual([{ head_sha: firstHead }]);
            expect(repositories.computeEnvironments.get("local")).toMatchObject({ running: 0, reserved: 0 });
            expect(database.sqlite.query("SELECT attempt FROM review_runs WHERE job_id=?").all(original.id)).toEqual([
              { attempt: 1 },
            ]);
            expect(fs.existsSync(join(root, "post-count"))).toBeFalse();
            return;
          }
          if (outcome === "unknown-drained-worktree-cancelled-successor") {
            const cancelled = enqueue(secondHead);
            repositories.cancelDashboardQueuedJob(cancelled.id, "cancelled_by_dashboard", cancelled.requestedAt, 0);
            expect(
              database.sqlite.query("SELECT state,completion_code FROM review_jobs WHERE id=?").get(original.id),
            ).toEqual({ state: "CANCELLED", completion_code: "head_changed" });
            expect(database.sqlite.query("SELECT 1 FROM review_jobs WHERE state='QUEUED'").get()).toBeNull();
          }
          const successorBeforeRestart =
            outcome === "unknown-drained-worktree-new-head"
              ? enqueue(secondHead)
              : outcome === "unknown-drained-worktree-new-base"
                ? enqueue(firstHead, secondHead)
                : null;
          const successorSnapshot =
            successorBeforeRestart &&
            database.sqlite.query("SELECT * FROM review_jobs WHERE id=?").get(successorBeforeRestart.id);
          if (successorBeforeRestart) {
            expect(
              database.sqlite.query("SELECT state,completion_code FROM review_jobs WHERE id=?").get(original.id),
            ).toEqual({ state: "CANCELLED", completion_code: "head_changed" });
            expect(successorBeforeRestart.id).not.toBe(original.id);
          }
          lock = await acquireNativeFileLock(databasePath, 10_000);
          for (const table of ["local_command_executions_v1", "controller_worktree_executions_v1"]) {
            const receipts = database.sqlite
              .query<{ id: string }, [string]>(`SELECT id FROM ${table} WHERE claim_token=? AND state='DRAINED'`)
              .all(claim);
            expect(receipts.length).toBeGreaterThan(0);
            for (const receipt of receipts)
              database.sqlite.query(`UPDATE ${table} SET state='NOT_STARTED' WHERE id=?`).run(receipt.id);
            expect(repositories.recoverLocalPublicationRequeues()).toBe(0);
            expect(repositories.getEnvironmentRequeue("restart-winner")?.items[0]?.state).toBe("checking");
            expect(
              database.sqlite.query("SELECT state FROM local_result_handoffs_v1 WHERE claim_token=?").get(claim),
            ).toEqual({ state: "OPEN" });
            for (const receipt of receipts)
              database.sqlite.query(`UPDATE ${table} SET state='DRAINED' WHERE id=?`).run(receipt.id);
          }
          lock();
          lock = undefined;
          await runRestartRecoveryStartup(root, databasePath);
          expect(repositories.getEnvironmentRequeue("restart-winner")?.items[0]).toMatchObject({
            state: "excluded",
            reason: "result_unknown",
          });
          expect(
            database.sqlite.query("SELECT state FROM local_result_handoffs_v1 WHERE claim_token=?").get(claim),
          ).toEqual({ state: "CLOSED_UNKNOWN" });
          expect(repositories.computeEnvironments.get("local")).toMatchObject({ running: 0, reserved: 0 });
          await runRestartRecoveryStartup(root, databasePath);
          expect(fs.existsSync(join(root, "restart-publications"))).toBeFalse();
          expect(fs.existsSync(join(root, "post-count"))).toBeFalse();
          if (successorBeforeRestart) {
            expect(
              database.sqlite.query("SELECT * FROM review_jobs WHERE id=?").get(successorBeforeRestart.id),
            ).toEqual(successorSnapshot);
            expect(
              database.sqlite.query("SELECT state,completion_code FROM review_jobs WHERE id=?").get(original.id),
            ).toEqual({ state: "CANCELLED", completion_code: "head_changed" });
          }
          expect(
            database.sqlite
              .query(
                "SELECT head_sha FROM active_local_unknown_result_holds_v1 WHERE repository_id=? AND pull_request_number=?",
              )
              .get(repository.id, 7),
          ).toEqual({ head_sha: firstHead });
          expect(database.sqlite.query("SELECT attempt FROM review_runs WHERE job_id=?").all(original.id)).toEqual([
            { attempt: 1 },
          ]);
          const successor =
            successorBeforeRestart ??
            enqueue(outcome === "unknown-drained-worktree-cancelled-successor" ? "d".repeat(40) : secondHead);
          const disabled = repositories.computeEnvironments.get("local")!;
          repositories.computeEnvironments.update("local", disabled.revision, { enabled: true });
          markLocalReady(repositories);
          if (outcome === "unknown-drained-worktree-new-base") expect(repositories.claimNextReviewJob()).toBeNull();
          else expect(repositories.claimNextReviewJob()).toMatchObject({ id: successor.id });
          return;
        }
        if (sealedWorktree) {
          const claim = database.sqlite
            .query<{ claim_token: string }, [string]>("SELECT claim_token FROM review_jobs WHERE id=?")
            .get(original.id)!.claim_token;
          expect(
            database.sqlite.query("SELECT state FROM local_result_handoffs_v1 WHERE claim_token=?").get(claim),
          ).toEqual({ state: "RESULT" });
          expect(
            database.sqlite.query("SELECT state FROM action_reservations WHERE owner_job_id=?").get(original.id),
          ).toMatchObject({ state: "PENDING" });
          expect(fs.existsSync(join(root, "post-count"))).toBeFalse();
          let successor: Pick<ReviewJob, "id"> | null = null;
          let successorBeforeRecovery: unknown;
          let actionBeforeRecovery: unknown;
          let intentBeforeRecovery: unknown;
          if (outcome !== "sealed-worktree") {
            const rotated = outcome === "policy-rotation-sealed-worktree";
            if (rotated) {
              const input = {
                ...configured,
                requirePassedCi: !configured.requirePassedCi,
                ciEnforcementGeneration: 1,
              };
              const nextReviewConfigId = policyReviewConfigId(input, "github.com");
              expect(
                repositories.applyRepositoryPolicy(repository.id, (current) => ({
                  input: { ...current, requirePassedCi: input.requirePassedCi },
                  nextReviewConfigId,
                  webhookIntent: undefined,
                })),
              ).toEqual({ reviewsRequeued: true });
              successor = database.sqlite
                .query<{ id: string }, [string, string]>(
                  "SELECT id FROM review_jobs WHERE repository_id=? AND review_config_id=? AND state='QUEUED'",
                )
                .get(repository.id, nextReviewConfigId)!;
            } else {
              const next =
                outcome === "superseded-base-sealed-worktree" ? enqueue(firstHead, secondHead) : enqueue(secondHead);
              if (outcome === "superseded-base-sealed-worktree") {
                expect(next.headSha).toBe(original.headSha);
                expect(next.baseSha).not.toBe(original.baseSha);
              }
              if (outcome === "cancelled-successor-sealed-worktree") {
                expect(repositories.cancelDashboardJob(next.id, "cancelled_by_dashboard").outcome).toBe("cancelled");
              }
              successor = next;
            }
            expect(successor.id).not.toBe(original.id);
            expect(
              database.sqlite.query("SELECT state,completion_code FROM review_jobs WHERE id=?").get(original.id),
            ).toEqual({ state: "CANCELLED", completion_code: rotated ? "superseded_evidence_epoch" : "head_changed" });
            expect(repositories.getEnvironmentRequeue("restart-winner")?.items[0]?.state).toBe("checking");
            successorBeforeRecovery = database.sqlite.query("SELECT * FROM review_jobs WHERE id=?").get(successor.id);
            actionBeforeRecovery = database.sqlite
              .query("SELECT * FROM action_reservations WHERE owner_job_id=?")
              .get(original.id);
            intentBeforeRecovery = database.sqlite.query("SELECT * FROM review_publication_intents").get();
          }
          process.kill(child.pid, "SIGKILL");
          await child.exited;
          expect(child.signalCode).toBe("SIGKILL");
          await runRestartRecoveryStartup(root, databasePath);
          if (successor) {
            expect(repositories.getEnvironmentRequeue("restart-winner")?.items[0]).toMatchObject({
              state: "excluded",
              reason: "superseded",
            });
            expect(
              database.sqlite
                .query("SELECT state FROM compute_environment_reservations WHERE claim_token=?")
                .get(claim),
            ).toEqual({ state: "RELEASED" });
            expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id=?").get(original.id)).toEqual({
              state: "CANCELLED",
            });
            expect(database.sqlite.query("SELECT * FROM review_jobs WHERE id=?").get(successor.id)).toEqual(
              successorBeforeRecovery,
            );
            expect(
              database.sqlite.query("SELECT * FROM action_reservations WHERE owner_job_id=?").get(original.id),
            ).toEqual(actionBeforeRecovery);
            expect(database.sqlite.query("SELECT * FROM review_publication_intents").get()).toEqual(
              intentBeforeRecovery,
            );
            await runRestartRecoveryStartup(root, databasePath);
            expect(fs.existsSync(join(root, "restart-publications"))).toBeFalse();
            expect(fs.existsSync(join(root, "post-count"))).toBeFalse();
            const disabled = repositories.computeEnvironments.get("local")!;
            repositories.computeEnvironments.update("local", disabled.revision, { enabled: true });
            markLocalReady(repositories);
            if (outcome === "cancelled-successor-sealed-worktree") expect(repositories.claimNextReviewJob()).toBeNull();
            else expect(repositories.claimNextReviewJob()).toMatchObject({ id: successor.id });
            expect(database.sqlite.query("SELECT attempt FROM review_runs WHERE job_id=?").all(original.id)).toEqual([
              { attempt: 1 },
            ]);
            return;
          }
          expect(repositories.getEnvironmentRequeue("restart-winner")?.items[0]).toMatchObject({
            state: "excluded",
            reason: "completed_or_publication_owned",
          });
          expect(
            database.sqlite.query("SELECT state FROM compute_environment_reservations WHERE claim_token=?").get(claim),
          ).toEqual({ state: "RELEASED" });
          expect(
            database.sqlite.query("SELECT state FROM local_result_handoffs_v1 WHERE claim_token=?").get(claim),
          ).toEqual({ state: "RESULT" });
          await runRestartRecoveryStartup(root, databasePath);
          // The restarted worker claims the sealed payload even with all compute disabled.
          const records = (await Bun.file(join(root, "restart-publications")).text()).trim().split("\n");
          expect(records).toHaveLength(1);
          const publication = JSON.parse(records[0]!);
          expect(publication.id).toBe(original.id);
          expect(publication.token).not.toBe(claim);
          expect(
            database.sqlite
              .query("SELECT * FROM compute_environment_reservations WHERE claim_token=?")
              .get(publication.token),
          ).toBeNull();
          expect(repositories.claimNextReviewJob()).toBeNull();
          expect(fs.existsSync(join(root, "post-count"))).toBeFalse();
          expect(
            database.sqlite.query("SELECT id FROM review_runs WHERE job_id=? ORDER BY attempt").all(original.id),
          ).toEqual([{ id: claim }, { id: publication.token }]);
          return;
        }
        if (outcome.startsWith("cached-identity-rate-limit")) {
          await writeFile(join(root, "release"), "release");
          await child.exited;
          expect(child.signalCode).toBe("SIGKILL");
          expect(
            database.sqlite.query("SELECT state FROM local_command_attempts_v1 WHERE job_id=?").get(original.id),
          ).toEqual({ state: "CLOSED" });
          expect(
            database.sqlite
              .query("SELECT state FROM local_command_executions_v1 WHERE state NOT IN ('DRAINED','NOT_STARTED')")
              .all(),
          ).toEqual([]);
          expect(
            database.sqlite.query("SELECT state FROM local_command_executions_v1 WHERE state='DRAINED'").all().length,
          ).toBeGreaterThan(0);
          expect(
            database.sqlite.query("SELECT state FROM local_result_handoffs_v1 WHERE job_id=?").get(original.id),
          ).toEqual({ state: "CLOSED_NO_RESULT" });
          expect(
            database.sqlite.query("SELECT state,completion_code FROM review_jobs WHERE id=?").get(original.id),
          ).toEqual({
            state: "QUEUED",
            completion_code:
              outcome === "cached-identity-rate-limit-no-operation" ? "github_identity_unavailable" : null,
          });
          if (outcome !== "cached-identity-rate-limit-no-operation")
            expect(repositories.getEnvironmentRequeue("restart-winner")?.items[0]?.state).toBe("requeued");
          else expect(repositories.getEnvironmentRequeue("restart-winner")).toBeNull();
          expect(repositories.computeEnvironments.get("local")).toMatchObject({ running: 0, reserved: 0 });
          expect(database.sqlite.query("SELECT * FROM controller_worktree_custody_v1").all()).toEqual([]);
          expect(database.sqlite.query("SELECT * FROM action_reservations").all()).toEqual([]);
          expect(database.sqlite.query("SELECT attempt FROM review_runs WHERE job_id=?").all(original.id)).toEqual([
            { attempt: 1 },
          ]);
          expect(fs.existsSync(join(root, "post-count"))).toBeFalse();
          return;
        }
        if (outcome === "changed-base-admission" || outcome === "changed-base-crash-before-callback") {
          await writeFile(join(root, "release"), "release");
          await child.exited;
          expect(child.signalCode).toBe("SIGKILL");
          expect(
            database.sqlite.query("SELECT state FROM local_result_handoffs_v1 WHERE job_id=?").get(original.id),
          ).toEqual({ state: "CLOSED_NO_RESULT" });
          expect(
            database.sqlite.query("SELECT state FROM local_command_attempts_v1 WHERE job_id=?").get(original.id),
          ).toEqual({ state: "CLOSED" });
          expect(
            database.sqlite
              .query("SELECT state FROM local_command_executions_v1 WHERE state NOT IN ('DRAINED','NOT_STARTED')")
              .all(),
          ).toEqual([]);
          expect(
            database.sqlite.query("SELECT state FROM local_command_executions_v1 WHERE state='DRAINED'").all().length,
          ).toBeGreaterThan(0);
          expect(database.sqlite.query("SELECT * FROM controller_worktree_custody_v1").all()).toEqual([]);
          expect(database.sqlite.query("SELECT * FROM action_reservations").all()).toEqual([]);
          expect(
            database.sqlite.query("SELECT state,completion_code FROM review_jobs WHERE id=?").get(original.id),
          ).toMatchObject({ state: "CANCELLED", completion_code: "head_changed" });
          if (outcome === "changed-base-crash-before-callback") {
            expect(repositories.getEnvironmentRequeue("restart-winner")?.items[0]?.state).toBe("checking");
            expect(repositories.computeEnvironments.get("local")).toMatchObject({ running: 1 });
            await runRestartRecoveryStartup(root, databasePath);
          }
          expect(repositories.getEnvironmentRequeue("restart-winner")?.items[0]?.state).toBe("excluded");
          expect(repositories.computeEnvironments.get("local")).toMatchObject({ running: 0, reserved: 0 });
          expect(database.sqlite.query("SELECT attempt FROM review_runs WHERE job_id=?").all(original.id)).toEqual([
            { attempt: 1 },
          ]);
          expect(fs.existsSync(join(root, "post-count"))).toBeFalse();
          return;
        }
        if (outcome === "live-admission") {
          await child.exited;
          expect(child.signalCode).toBe("SIGKILL");
          expect(repositories.getEnvironmentRequeue("restart-winner")?.items[0]?.state).toBe("requeued");
          expect(
            database.sqlite.query("SELECT state FROM local_result_handoffs_v1 WHERE job_id=?").get(original.id),
          ).toEqual({ state: "CLOSED_NO_RESULT" });
          expect(
            database.sqlite.query("SELECT state FROM local_command_executions_v1 WHERE state='OPEN'").all(),
          ).toEqual([]);
          expect(
            database.sqlite.query("SELECT state FROM local_command_executions_v1 WHERE state='DRAINED'").all().length,
          ).toBeGreaterThan(1);
          expect(database.sqlite.query("SELECT * FROM controller_worktree_custody_v1").all()).toEqual([]);
          expect(database.sqlite.query("SELECT * FROM action_reservations").all()).toEqual([]);
          expect(repositories.computeEnvironments.get("local")).toMatchObject({ running: 0, reserved: 0 });
          const disabled = repositories.computeEnvironments.get("local")!;
          repositories.computeEnvironments.update("local", disabled.revision, { enabled: true });
          markLocalReady(repositories);
          expect(repositories.claimNextReviewJob()).toMatchObject({ id: original.id });
          expect(repositories.claimNextReviewJob()).toBeNull();
          expect(
            database.sqlite.query("SELECT attempt FROM review_runs WHERE job_id=? ORDER BY attempt").all(original.id),
          ).toEqual([{ attempt: 1 }, { attempt: 2 }]);
          expect(fs.existsSync(join(root, "post-count"))).toBeFalse();
          return;
        }
        if (outcome === "drained-admission" || outcome === "drained-worktree" || outcome === "superseded-worktree") {
          const originalClaim = database.sqlite
            .query<{ claim_token: string }, [string]>("SELECT claim_token FROM review_jobs WHERE id=?")
            .get(original.id)!.claim_token;
          let successor: ReviewJob | null = null;
          if (outcome === "superseded-worktree") {
            const requestedAt = new Date().toISOString();
            repositories.upsertReviewRequest({
              requestAuthority: "assignment",
              repositoryId: repository.id,
              pullRequestNumber: 7,
              headSha: firstHead,
              source: "poll",
              requestedAt,
            });
            repositories.upsertReviewRequest({
              requestAuthority: "assignment",
              repositoryId: repository.id,
              pullRequestNumber: 7,
              headSha: secondHead,
              source: "poll",
              requestedAt,
            });
            successor = enqueue(secondHead);
            expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id=?").get(original.id)).toEqual({
              state: "CANCELLED",
            });
            expect(repositories.getEnvironmentRequeue("restart-winner")?.items[0]?.state).toBe("checking");
          }
          // Only the worker dies. Its independently owned supervisor observes
          // the closed control pipe, terminates the held read and records drain.
          process.kill(child.pid, "SIGKILL");
          await child.exited;
          expect(child.signalCode).toBe("SIGKILL");
          lock = await acquireNativeFileLock(databasePath, 10_000);
          expect(
            database.sqlite.query("SELECT state FROM local_command_executions_v1 WHERE state='OPEN'").all(),
          ).toEqual([]);
          expect(
            database.sqlite.query("SELECT state FROM local_command_executions_v1 WHERE state='DRAINED'").all().length,
          ).toBeGreaterThan(1);
          if (outcome === "drained-admission") {
            expect(
              database.sqlite
                .query("SELECT state FROM local_command_executions_v1 WHERE claim_token=? AND job_id=?")
                .all(originalClaim, original.id).length,
            ).toBeGreaterThan(0);
            expect(
              database.sqlite
                .query(
                  "SELECT * FROM local_command_executions_v1 WHERE claim_token=? AND (job_id<>? OR state NOT IN ('DRAINED','NOT_STARTED'))",
                )
                .all(originalClaim, original.id),
            ).toEqual([]);
            expect(fs.existsSync(join(root, "model-started"))).toBeFalse();
            expect(fs.existsSync(join(root, "post-count"))).toBeFalse();
            expect(database.sqlite.query("SELECT * FROM controller_worktree_custody_v1").all()).toEqual([]);
          } else {
            expect(
              database.sqlite.query("SELECT state FROM controller_worktree_executions_v1 WHERE state='DRAINED'").all()
                .length,
            ).toBeGreaterThan(0);
            expect(
              database.sqlite
                .query(
                  "SELECT state FROM controller_worktree_executions_v1 WHERE state NOT IN ('DRAINED','NOT_STARTED')",
                )
                .all(),
            ).toEqual([]);
            expect(
              database.sqlite
                .query("SELECT claim_token FROM controller_worktree_custody_v1 WHERE job_id=?")
                .all(original.id),
            ).toEqual([{ claim_token: originalClaim }]);
            expect(
              database.sqlite
                .query("SELECT claim_token FROM local_command_attempts_v1 WHERE job_id=?")
                .all(original.id),
            ).toEqual([{ claim_token: originalClaim }]);
          }
          expect(database.sqlite.query("SELECT * FROM action_reservations").all()).toEqual([]);
          expect(repositories.getEnvironmentRequeue("restart-winner")?.items[0]?.state).toBe("checking");
          lock();
          lock = undefined;
          // Worktree cases have an acknowledged RESULT; the admission case
          // has not reached controller custody or started a result producer.
          expect(
            database.sqlite.query("SELECT state FROM local_result_handoffs_v1 WHERE job_id=?").get(original.id),
          ).toEqual({ state: outcome === "drained-admission" ? "OPEN" : "RESULT" });
          expect(
            database.sqlite.query("SELECT state FROM local_command_attempts_v1 WHERE job_id=?").get(original.id),
          ).toEqual({ state: "OPEN" });
          await runRestartRecoveryStartup(root, databasePath);
          if (outcome === "drained-admission") {
            expect(repositories.getEnvironmentRequeue("restart-winner")?.items[0]?.state).toBe("requeued");
            expect(repositories.computeEnvironments.get("local")).toMatchObject({
              enabled: false,
              running: 0,
              reserved: 0,
            });
            expect(
              database.sqlite
                .query("SELECT state FROM local_command_attempts_v1 WHERE claim_token=?")
                .get(originalClaim),
            ).toEqual({ state: "CLOSED" });
            expect(
              database.sqlite
                .query("SELECT state FROM local_result_handoffs_v1 WHERE claim_token=?")
                .get(originalClaim),
            ).toEqual({ state: "CLOSED_NO_RESULT" });
            expect(database.sqlite.query("SELECT state FROM review_runs WHERE id=?").get(originalClaim)).toEqual({
              state: "CANCELLED",
            });
            expect(
              database.sqlite
                .query("SELECT state FROM compute_environment_reservations WHERE claim_token=?")
                .get(originalClaim),
            ).toEqual({ state: "RELEASED" });
            expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id=?").get(original.id)).toEqual({
              state: "QUEUED",
            });
            expect(fs.existsSync(join(root, "post-count"))).toBeFalse();
            await runRestartRecoveryStartup(root, databasePath);
            expect(
              repositories.beginEnvironmentRequeue("restart-winner", "local", revision, targets).items[0]?.state,
            ).toBe("requeued");
            expect(repositories.reserveLocalExecution(original.id, originalClaim, "a".repeat(64))).toBeFalse();
            expect(repositories.registerLocalCommandCustody(original.id, originalClaim)).toBeFalse();
            expect(() => repositories.beginLocalCommandCustody(original.id, originalClaim)).toThrow();
            expect(repositories.openLocalResultHandoff(original.id, originalClaim)).toBeFalse();
            expect(repositories.recordLocalResult(original.id, originalClaim)).toBeFalse();
            const disabled = repositories.computeEnvironments.get("local")!;
            repositories.computeEnvironments.update("local", disabled.revision, { enabled: true });
            markLocalReady(repositories);
            expect(repositories.claimNextReviewJob()).toMatchObject({ id: original.id });
            expect(repositories.claimNextReviewJob()).toBeNull();
            expect(
              database.sqlite.query("SELECT attempt FROM review_runs WHERE job_id=? ORDER BY attempt").all(original.id),
            ).toEqual([{ attempt: 1 }, { attempt: 2 }]);
            return;
          }
          expect(repositories.getEnvironmentRequeue("restart-winner")?.items[0]?.state).toBe("excluded");
          expect(repositories.computeEnvironments.get("local")).toMatchObject({
            enabled: false,
            running: 0,
            reserved: 0,
          });
          expect(
            database.sqlite.query("SELECT state FROM local_command_attempts_v1 WHERE claim_token=?").get(originalClaim),
          ).toEqual({ state: "CLOSED" });
          expect(
            database.sqlite.query("SELECT state FROM local_result_handoffs_v1 WHERE claim_token=?").get(originalClaim),
          ).toEqual({ state: "RESULT" });
          expect(
            database.sqlite
              .query("SELECT state FROM compute_environment_reservations WHERE claim_token=?")
              .get(originalClaim),
          ).toEqual({ state: "RELEASED" });
          expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id=?").get(original.id)).toEqual({
            state: "CANCELLED",
          });
          expect(database.sqlite.query("SELECT state FROM review_runs WHERE id=?").get(originalClaim)).toEqual({
            state: "CANCELLED",
          });
          await runRestartRecoveryStartup(root, databasePath);
          expect(repositories.getEnvironmentRequeue("restart-winner")?.items[0]?.state).toBe("excluded");
          expect(database.sqlite.query("SELECT attempt FROM review_runs WHERE job_id=?").all(original.id)).toEqual([
            { attempt: 1 },
          ]);
          expect(fs.existsSync(join(root, "post-count"))).toBeFalse();
          if (!successor) {
            repositories.insertOrGetReviewDescriptionSnapshot({
              repositoryId: repository.id,
              pullRequestNumber: 8,
              headSha: secondHead,
              baseSha: firstHead,
              observedDescriptionDigest: description.observedDescriptionDigest,
              projectionDigest: description.projection.projectionDigest,
              projection: description.projection,
            });
            repositories.recordCiSnapshot(repository.id, 8, secondHead, "PASSED");
            successor = repositories.enqueueReviewForPassedHead(
              repository.id,
              8,
              secondHead,
              { ...reviewJob(description, configured), baseSha: firstHead, requestEpoch: new Date().toISOString() },
              undefined,
              true,
              0,
              "manual",
            );
          }
          expect(successor).not.toBeNull();
          expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id=?").get(successor!.id)).toEqual({
            state: "QUEUED",
          });
          const disabled = repositories.computeEnvironments.get("local")!;
          repositories.computeEnvironments.update("local", disabled.revision, { enabled: true });
          markLocalReady(repositories);
          expect(repositories.claimNextReviewJob()).toMatchObject({ id: successor!.id });
          expect(repositories.claimNextReviewJob()).toBeNull();
          expect(database.sqlite.query("SELECT attempt FROM review_runs WHERE job_id=?").all(original.id)).toEqual([
            { attempt: 1 },
          ]);
          expect(fs.existsSync(join(root, "post-count"))).toBeFalse();
          return;
        }
        await writeFile(join(root, "release"), "release");
        if (outcome === "orphaned-gateway" || outcome === "orphaned-admission") {
          await until(() => fs.existsSync(join(root, "orphan.json")));
          const orphan = JSON.parse(await Bun.file(join(root, "orphan.json")).text());
          orphanPid = orphan.pid;
          // Freeze the worker before killing the supervisor so it cannot observe
          // the failed status pipe and settle before the simulated crash.
          process.kill(child.pid, "SIGSTOP");
          await until(() => {
            const status = readFileSync(`/proc/${child!.pid}/status`, "utf8");
            return /^State:\s+T/m.test(status);
          });
          process.kill(orphan.supervisor, "SIGKILL");
          process.kill(child.pid, "SIGKILL");
          await child.exited;
          expect(child.signalCode).toBe("SIGKILL");
          // Waiting for the worker alone does not wait for its supervisor to
          // release inherited descriptors. The orphan itself must stay alive.
          await until(() => {
            try {
              return /^State:\s+Z/m.test(readFileSync(`/proc/${orphan.supervisor}/status`, "utf8"));
            } catch (error) {
              const code = (error as NodeJS.ErrnoException).code;
              // Linux can reap the supervisor between open and read. Reopen
              // on the next poll; ESRCH itself is not proof of termination.
              if (code === "ESRCH") return false;
              if (code === "ENOENT") return true;
              throw error;
            }
          });
          // Process status is not a lock-release notification. Require actual
          // acquisition while the orphan is still alive, as on worker restart.
          lock = await acquireNativeFileLock(databasePath, 1_000);
          expect(fs.existsSync(`/proc/${orphan.pid}`)).toBeTrue();
          expect(
            database.sqlite.query("SELECT state FROM local_command_executions_v1 WHERE state='OPEN'").all(),
          ).toHaveLength(1);
          expect(
            database.sqlite.query("SELECT state FROM local_command_executions_v1 WHERE state='DRAINED'").all().length,
          ).toBeGreaterThan(0);
          expect(
            database.sqlite.query("SELECT state FROM action_reservations WHERE owner_job_id=?").get(original.id),
          ).toEqual(outcome === "orphaned-gateway" ? { state: "POST_FENCED" } : null);
          expect(repositories.recoverLocalPublicationRequeues()).toBe(0);
          expect(repositories.getEnvironmentRequeue("restart-winner")?.items[0]?.state).toBe("checking");
          expect(repositories.computeEnvironments.get("local")).toMatchObject({ running: 1 });
          if (outcome === "orphaned-gateway") {
            // Its fenced, still-live original prevents successor admission.
            expect(() => enqueue(secondHead)).toThrow("fixture job was not enqueued");
            expect(
              database.sqlite.query("SELECT COUNT(*) AS count FROM review_jobs WHERE head_sha=?").get(secondHead),
            ).toEqual({ count: 0 });
          } else {
            const successor = enqueue(secondHead);
            const disabled = repositories.computeEnvironments.get("local")!;
            repositories.computeEnvironments.update("local", disabled.revision, { enabled: true });
            markLocalReady(repositories);
            expect(repositories.claimNextReviewJob()).toBeNull();
            expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id=?").get(successor.id)).toEqual({
              state: "QUEUED",
            });
            expect(database.sqlite.query("SELECT attempt FROM review_runs WHERE job_id=?").all(successor.id)).toEqual(
              [],
            );
          }
          return;
        }
        if (outcome.startsWith("fenced-worker-death")) {
          await until(() => fs.existsSync(join(root, "orphan.json")));
          process.kill(child.pid, "SIGKILL");
        }
        await child.exited;
        expect(child.signalCode).toBe("SIGKILL");
        if (outcome.startsWith("fenced-worker-death")) lock = await acquireNativeFileLock(databasePath, 10_000);
        expect(repositories.getEnvironmentRequeue("restart-winner")?.items[0]?.state).toBe("checking");
        expect(repositories.computeEnvironments.get("local")).toMatchObject({ running: 1 });
        expect(
          database.sqlite
            .query("SELECT state FROM controller_worktree_executions_v1 WHERE state NOT IN ('DRAINED','NOT_STARTED')")
            .all(),
        ).toEqual([]);
        expect(
          database.sqlite.query("SELECT state FROM controller_worktree_executions_v1 WHERE state='DRAINED'").all()
            .length,
        ).toBeGreaterThan(0);
        const firstPost = JSON.parse(await Bun.file(join(root, "post.json")).text());
        expect(await Bun.file(join(root, "post-count")).text()).toBe("post;");
        expect(firstPost.commit_id).toBe(firstHead);
        expect(
          database.sqlite.query("SELECT state FROM action_reservations WHERE owner_job_id=?").get(original.id),
        ).toEqual({
          state:
            outcome === "success"
              ? "CONFIRMED"
              : outcome.startsWith("fenced-worker-death")
                ? "POST_FENCED"
                : "AMBIGUOUS",
        });
        // A POST_FENCED owner is still RUNNING and blocks new admission;
        // completed/ambiguous scheduler outcomes can admit a queued successor.
        const successor =
          outcome.startsWith("fenced-worker-death") || outcome === "lost-response-independent-lane"
            ? null
            : enqueue(secondHead);
        if (outcome.startsWith("fenced-worker-death")) {
          expect(() => enqueue(secondHead)).toThrow("fixture job was not enqueued");
          expect(
            database.sqlite.query("SELECT COUNT(*) AS count FROM review_jobs WHERE head_sha=?").get(secondHead),
          ).toEqual({ count: 0 });
        }
        const disabled = repositories.computeEnvironments.get("local")!;
        repositories.computeEnvironments.update("local", disabled.revision, { enabled: true });
        markLocalReady(repositories);
        expect(repositories.claimNextReviewJob()).toBeNull();
        if (successor) {
          expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id=?").get(successor.id)).toEqual({
            state: "QUEUED",
          });
          expect(database.sqlite.query("SELECT attempt FROM review_runs WHERE job_id=?").all(successor.id)).toEqual([]);
        }
        const posts: string[] = [];
        const live = { ...pullRequest, headRefOid: secondHead, baseRefOid: firstHead };
        const gateway = nativeGateway({
          verifyUser: async () => ({ login: "reviewer", id: "101" }),
          getPullRequest: async () => live,
          getCoherentPullRequestObservation: async () => ({
            pullRequest: live,
            checks: ciRollupChecks(null, []),
            description,
          }),
          getPullRequestReviews: async () => [],
          run: async (args: readonly string[], stdin?: string | Uint8Array) => {
            if (args.includes("POST")) {
              const payload = JSON.parse(String(stdin));
              posts.push(payload.commit_id);
              return { exitCode: 0, stdout: JSON.stringify({ submitted_at: new Date().toISOString() }), stderr: "" };
            }
            return {
              exitCode: 0,
              stdout: JSON.stringify([
                outcome === "fenced-worker-death-absent"
                  ? []
                  : [
                      {
                        id: 456,
                        body: firstPost.body,
                        user: { id: 101, login: "reviewer" },
                        state: "APPROVED",
                        commit_id: firstHead,
                        submitted_at: new Date().toISOString(),
                      },
                    ],
              ]),
              stderr: "",
            };
          },
        } as unknown as GhGateway);
        lock ??= await acquireNativeFileLock(databasePath, 0);
        const runner = createSupervisedCommandRunner(lock.fd, (request) => {
          if (request.command === "git" && request.args[0] === "remote" && request.args[1] === "add")
            return { ...request, args: [...request.args.slice(0, 3), remote] };
          if (request.command.endsWith("bwrap")) {
            const output = analysisOutput({ headSha: secondHead, baseSha: firstHead });
            return {
              ...request,
              command: process.execPath,
              args: [
                "-e",
                `await Bun.stdin.text(); const { sendReviewTerminalAnalysis } = await import(${JSON.stringify(moduleUrl("../src/runtime/review-terminal-handoff.ts"))}); await sendReviewTerminalAnalysis(process.env.PARANG_REVIEW_TERMINAL_SOCKET, ${JSON.stringify(output)}); process.stdout.write(${JSON.stringify(output)});`,
              ],
            };
          }
          return request;
        });
        const options = {
          config: { providers: { github: {} } },
          repositories,
          runner,
          executionDatabasePath: databasePath,
          environment: {
            PARANG_GITHUB_USER_TOKEN: "token",
            PARANG_WORKSPACE_ROOT: join(root, "workspaces"),
            PARANG_GJC_AGENT_DIR: agentDir,
            PATH: process.env.PATH,
          },
          seams: { gateway, remoteObservationIntervalMs: 60_000 },
        };
        // Lock ownership authorizes recovery, but terminal gateway and worktree
        // ledger entries independently prove physical drain.
        expect(
          database.sqlite.query("SELECT state FROM local_command_executions_v1 WHERE state='DRAINED'").all().length,
        ).toBeGreaterThan(0);
        expect(
          database.sqlite
            .query("SELECT state FROM local_command_executions_v1 WHERE state NOT IN ('DRAINED','NOT_STARTED')")
            .all(),
        ).toEqual([]);
        const claim = database.sqlite
          .query<{ claim_token: string }, [string]>("SELECT claim_token FROM environment_requeue_items WHERE job_id=?")
          .get(original.id)!.claim_token;
        expect(
          database.sqlite
            .query("SELECT state FROM local_result_handoffs_v1 WHERE job_id=? AND claim_token=?")
            .get(original.id, claim),
        ).toEqual({ state: "RESULT" });
        if (outcome.startsWith("fenced-worker-death")) {
          // Reacquisition fences admission; both durable receipt sets prove
          // physical drain independently of the still-fenced publication.
          expect(
            database.sqlite
              .query("SELECT state FROM local_command_attempts_v1 WHERE job_id=? AND claim_token=?")
              .get(original.id, claim),
          ).toEqual({ state: "OPEN" });
          expect(repositories.recoverLocalPublicationRequeues()).toBe(1);
          expect(repositories.recoverLocalPublicationRequeues()).toBe(0);
          expect(repositories.getEnvironmentRequeue("restart-winner")?.items[0]).toMatchObject({
            state: "excluded",
            reason: "publication_pending",
          });
          expect(repositories.computeEnvironments.get("local")).toMatchObject({ running: 0, reserved: 0 });
          expect(
            database.sqlite.query("SELECT state FROM local_command_attempts_v1 WHERE claim_token=?").get(claim),
          ).toEqual({ state: "CLOSED" });
          expect(
            database.sqlite.query("SELECT state FROM local_result_handoffs_v1 WHERE claim_token=?").get(claim),
          ).toEqual({ state: "RESULT" });
          expect(
            database.sqlite
              .query("SELECT state FROM action_reservations WHERE owner_job_id=? AND owner_claim_token=?")
              .get(original.id, claim),
          ).toEqual({ state: "POST_FENCED" });
          expect(
            database.sqlite.query("SELECT state FROM review_jobs WHERE id=? AND claim_token=?").get(original.id, claim),
          ).toEqual({ state: "RUNNING" });
          expect(database.sqlite.query("SELECT attempt FROM review_runs WHERE job_id=?").all(original.id)).toEqual([
            { attempt: 1 },
          ]);
          expect(await Bun.file(join(root, "post-count")).text()).toBe("post;");
          expect(posts).toEqual([]);
          repositories.insertOrGetReviewDescriptionSnapshot({
            repositoryId: repository.id,
            pullRequestNumber: 8,
            headSha: secondHead,
            baseSha: firstHead,
            observedDescriptionDigest: description.observedDescriptionDigest,
            projectionDigest: description.projection.projectionDigest,
            projection: description.projection,
          });
          repositories.recordCiSnapshot(repository.id, 8, secondHead, "PASSED");
          const unrelated = repositories.enqueueReviewForPassedHead(
            repository.id,
            8,
            secondHead,
            { ...reviewJob(description, configured), baseSha: firstHead, requestEpoch: new Date().toISOString() },
            undefined,
            true,
            0,
            "manual",
          );
          expect(unrelated).not.toBeNull();
          expect(repositories.claimNextReviewJob()).toMatchObject({ id: unrelated!.id });
          expect(repositories.claimNextReviewJob()).toBeNull();
          const control = await createProductionControlRuntime(options);
          await control.reconcilePublications!();
          expect(
            database.sqlite.query("SELECT state FROM action_reservations WHERE owner_job_id=?").get(original.id),
          ).toEqual({ state: "POST_FENCED" });
          // Lease reconciliation promotes a fenced POST only after its
          // quiescence window, independent of the physical reservation release.
          repositories.reconcileExpiredLeases(new Date(Date.now() + 16 * 60_000).toISOString());
          expect(
            database.sqlite.query("SELECT state FROM action_reservations WHERE owner_job_id=?").get(original.id),
          ).toEqual({ state: "AMBIGUOUS" });
          await control.reconcilePublications!();
          if (outcome === "fenced-worker-death-absent") {
            expect(
              database.sqlite.query("SELECT state FROM action_reservations WHERE owner_job_id=?").get(original.id),
            ).toEqual({ state: "AMBIGUOUS" });
            await control.reconcilePublications!();
            expect(
              database.sqlite.query("SELECT state FROM action_reservations WHERE owner_job_id=?").get(original.id),
            ).toEqual({ state: "AMBIGUOUS" });
            database.sqlite
              .query("UPDATE action_reservations SET updated_at='2000-01-01T00:00:00.000Z' WHERE owner_job_id=?")
              .run(original.id);
            await control.reconcilePublications!();
            expect(
              database.sqlite.query("SELECT state FROM action_reservations WHERE owner_job_id=?").get(original.id),
            ).toEqual({ state: "ABSENT" });
          } else {
            expect(
              database.sqlite.query("SELECT state FROM action_reservations WHERE owner_job_id=?").get(original.id),
            ).toEqual({ state: "CONFIRMED" });
          }
          expect(await Bun.file(join(root, "post-count")).text()).toBe("post;");
          expect(posts).toEqual([]);
          return;
        }
        expect(
          database.sqlite
            .query("SELECT state FROM local_command_attempts_v1 WHERE job_id=? AND claim_token=?")
            .get(original.id, claim),
        ).toEqual({ state: "CLOSED" });
        expect(repositories.recoverLocalPublicationRequeues()).toBe(1);
        expect(repositories.getEnvironmentRequeue("restart-winner")?.items[0]).toMatchObject({
          state: "excluded",
          ...(outcome !== "success" ? { reason: "publication_pending" } : {}),
        });
        expect(repositories.computeEnvironments.get("local")).toMatchObject({ running: 0, reserved: 0 });
        if (outcome === "lost-response-independent-lane") {
          expect(
            database.sqlite
              .query("SELECT state FROM action_reservations WHERE owner_job_id=? AND owner_claim_token=?")
              .get(original.id, claim),
          ).toEqual({ state: "AMBIGUOUS" });
          repositories.insertOrGetReviewDescriptionSnapshot({
            repositoryId: repository.id,
            pullRequestNumber: 8,
            headSha: secondHead,
            baseSha: firstHead,
            observedDescriptionDigest: description.observedDescriptionDigest,
            projectionDigest: description.projection.projectionDigest,
            projection: description.projection,
          });
          repositories.recordCiSnapshot(repository.id, 8, secondHead, "PASSED");
          const unrelated = repositories.enqueueReviewForPassedHead(
            repository.id,
            8,
            secondHead,
            { ...reviewJob(description), baseSha: firstHead, requestEpoch: new Date().toISOString() },
            undefined,
            true,
            0,
            "manual",
          );
          expect(unrelated).not.toBeNull();
          expect(repositories.claimNextReviewJob()).toMatchObject({ id: unrelated!.id, pullRequestNumber: 8 });
          expect(repositories.claimNextReviewJob()).toBeNull();
          expect(database.sqlite.query("SELECT attempt FROM review_runs WHERE job_id=?").all(unrelated!.id)).toEqual([
            { attempt: 1 },
          ]);
          expect(database.sqlite.query("SELECT attempt FROM review_runs WHERE job_id=?").all(original.id)).toEqual([
            { attempt: 1 },
          ]);
          expect(
            database.sqlite.query("SELECT state FROM action_reservations WHERE owner_job_id=?").get(original.id),
          ).toEqual({ state: "AMBIGUOUS" });
          expect(await Bun.file(join(root, "post-count")).text()).toBe("post;");
          expect(posts).toEqual([]);
          return;
        }
        if (outcome === "lost-response") {
          expect(
            database.sqlite.query("SELECT state FROM action_reservations WHERE owner_job_id=?").get(original.id),
          ).toEqual({ state: "AMBIGUOUS" });
          const control = await createProductionControlRuntime(options);
          await control.reconcilePublications!();
        }
        expect(
          database.sqlite.query("SELECT state FROM action_reservations WHERE owner_job_id=?").get(original.id),
        ).toEqual({ state: "CONFIRMED" });
        expect(repositories.getEnvironmentRequeue("restart-winner")?.items[0]?.state).toBe("excluded");
        expect(repositories.computeEnvironments.get("local")).toMatchObject({ running: 0, reserved: 0 });
        if (successor === null) throw new Error("terminal publication must have an admitted successor");
        const runtime = await createProductionReviewWorkerRuntime(options);
        const { probeLocalReadiness: _probeLocalReadiness, ...workerRuntime } = runtime;
        stop = startReviewWorkerLifecycle(repositories, {
          ...workerRuntime,
          reviewPollIntervalMs: 10,
          reviewHeartbeatIntervalMs: 10_000,
        });
        await stop.startupReady;
        expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id=?").get(original.id)).toEqual({
          state: "COMPLETED",
        });
        expect(database.sqlite.query("SELECT attempt FROM review_runs WHERE job_id=?").all(original.id)).toEqual([
          { attempt: 1 },
        ]);
        await until(
          () =>
            database.sqlite
              .query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id=?")
              .get(successor.id)?.state === "COMPLETED",
        );
        expect(posts).toEqual([secondHead]);
        expect(database.sqlite.query("SELECT attempt FROM review_runs WHERE job_id=?").all(successor.id)).toEqual([
          { attempt: 1 },
        ]);
      } finally {
        if (orphanPid !== undefined) {
          try {
            process.kill(orphanPid, "SIGKILL");
          } catch {}
        }
        // A failed assertion can leave this fixture suspended at its SIGSTOP barrier.
        // SIGTERM stays pending in that state, so awaiting exit would hang teardown.
        if (child && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        await child?.exited;
        await stop?.();
        lock?.();
        database.close();
        await rm(root, { recursive: true, force: true });
      }
    },
    90_000,
  );
}

// #73 head-first: the admitted head is the content identity; live assignment
// only decides whether that same analysis is published formally or commented.
interface HeadFirstAuthority {
  headSha: string;
  /** Live reviewer assignment at the exact head. */
  requested: boolean;
  /** Newest live review-request event for the exact head. */
  requestedAt: string;
  /** Makes the authenticated live exact-head read fail closed during publication. */
  failLiveAuthority?: boolean;
  afterCoherentRead?: () => void;
  /** Runs after each plain live PR read has been answered. */
  afterPullRequestRead?: () => void;
  afterVerifyUser?: () => Promise<void>;
  afterReviewsRead?: () => void;
  authorLogin?: string;
  /** Live PR description body; the fixture body when absent. */
  body?: string;
  /** Reviews GitHub lists for the PR; none when absent. */
  reviews?: PullRequestReview[];
  /** Runs when GitHub accepts a review POST, e.g. to consume the review request. */
  onPost?: (post: HeadFirstPost) => void;
  /** Live pull request state; open unless a test closes it. */
  state?: "OPEN" | "CLOSED";
  /** Exact-head checks GitHub reports; none leaves CI unproven (PENDING). */
  checks?: CiRollupChecks<{ name: string; state: string; bucket: string; link: null; running: boolean }>;
}

interface HeadFirstPost {
  readonly event: string;
  readonly commit_id: string;
  readonly body: string;
}

async function headFirstReviewHarness(
  repositories: Repositories,
  authority: HeadFirstAuthority,
  onSession: (session: {
    readonly control: Awaited<ReturnType<typeof createProductionControlRuntime>>;
  }) => void | Promise<void> = () => {},
): Promise<{
  readonly runtime: Awaited<ReturnType<typeof createProductionReviewWorkerRuntime>>;
  readonly control: Awaited<ReturnType<typeof createProductionControlRuntime>>;
  readonly gateway: GhGateway;
  readonly posts: readonly HeadFirstPost[];
  readonly launches: () => number;
}> {
  const posts: HeadFirstPost[] = [];
  let launches = 0;
  let publicationPreflight = false;
  const livePullRequest = () => ({
    ...pullRequest,
    body: authority.body ?? pullRequest.body,
    authorLogin: authority.authorLogin ?? pullRequest.authorLogin,
    headRefOid: authority.headSha,
    requestedReviewers: authority.requested ? ["reviewer"] : [],
    state: authority.state ?? pullRequest.state,
  });
  const gateway = nativeGateway({
    verifyUser: async () => {
      if (authority.failLiveAuthority === true) publicationPreflight = true;
      await authority.afterVerifyUser?.();
      return { login: "reviewer" };
    },
    getPullRequest: async () => {
      // The final publication preflight is bound to the live exact-head read,
      // not to the admission-time snapshot or the historical request timeline.
      if (authority.failLiveAuthority === true && publicationPreflight)
        throw new Error("live pull request authority is unavailable");
      const live = livePullRequest();
      authority.afterPullRequestRead?.();
      return live;
    },
    getCoherentPullRequestObservation: async () => {
      const live = livePullRequest();
      const description = createDescriptionObservationV1({ title: live.title, body: live.body });
      const observation = { pullRequest: live, checks: authority.checks ?? ciRollupChecks(null, []), description };
      authority.afterCoherentRead?.();
      return observation;
    },
    listOpenPullRequests: async () =>
      authority.requested || authority.authorLogin === "reviewer"
        ? [
            {
              number: pullRequest.number,
              headSha: authority.headSha,
              baseSha,
              authorLogin: authority.authorLogin,
              requestedReviewers: authority.requested ? ["reviewer"] : [],
            },
          ]
        : [],
    getPullRequestReviewRequests: async () =>
      authority.requested ? [{ login: "reviewer", requestedAt: authority.requestedAt }] : [],
    getPullRequestReviews: async () => {
      const reviews = authority.reviews ?? [];
      authority.afterReviewsRead?.();
      return reviews;
    },
    run: async (args: readonly string[], stdin?: string | Uint8Array) => {
      if (!args.includes("POST")) throw new Error(`unexpected gateway invocation: ${args.join(" ")}`);
      const post: unknown = JSON.parse(String(stdin));
      if (
        typeof post !== "object" ||
        post === null ||
        !("event" in post) ||
        typeof post.event !== "string" ||
        !("commit_id" in post) ||
        typeof post.commit_id !== "string" ||
        !("body" in post) ||
        typeof post.body !== "string"
      )
        throw new Error("review POST payload is missing event, commit_id, or body");
      const payload = { event: post.event, commit_id: post.commit_id, body: post.body };
      posts.push(payload);
      authority.onPost?.(payload);
      return {
        exitCode: 0,
        stdout: JSON.stringify({ submitted_at: "2026-09-03T00:30:00.000Z" }),
        stderr: "",
      };
    },
  } as unknown as GhGateway);
  const control = await createProductionControlRuntime({
    config: { providers: { github: {} } },
    repositories,
    environment: { PARANG_GITHUB_USER_TOKEN: "github-token" },
    seams: { gateway },
  });
  const runtime = await createProductionReviewWorkerRuntime({
    config: { providers: { github: {} } },
    repositories,
    environment: {
      PARANG_GITHUB_USER_TOKEN: "github-token",
      PARANG_WORKSPACE_ROOT: fixtureWorkspaceRoot,
      PARANG_GJC_AGENT_DIR: "/gjc-agent",
    },
    seams: {
      gateway,
      createWorktree: async () => ({
        path: "/reviews/acme-widget-pr7-head-first",
        mergeBaseSha: baseSha,
        cleanup: async () => {},
      }),
      runReviewSession: async () => {
        launches += 1;
        await onSession({ control });
        return { stdout: analysisOutput(), stderr: "" };
      },
    },
  });
  return { runtime, control, gateway, posts, launches: () => launches };
}

async function admitHeadFirstAssignedJob(
  repositories: Repositories,
  control: Awaited<ReturnType<typeof createProductionControlRuntime>>,
  sealedEpoch: string,
  configured: typeof repository = repository,
): Promise<ReviewJob> {
  repositories.upsertRepository({ ...configured, githubHost: "github.com" });
  repositories.upsertReviewRequest({
    requestAuthority: "assignment",
    repositoryId: repository.id,
    pullRequestNumber: 7,
    headSha,
    source: "poll",
    requestedAt: sealedEpoch,
  });
  const observation = await control.refreshCi(configured, 7, headSha);
  expect(observation).toMatchObject({ headSha });
  const admitted = processCiObservation(repositories, observation!);
  if (admitted.job === null) throw new Error("assigned exact head did not admit");
  expect(admitted.job).toMatchObject({
    headSha,
    state: "QUEUED",
    requestAuthority: "assignment",
    requestEpoch: sealedEpoch,
  });
  return admitted.job;
}

test.each([
  "after claim",
  "during execution",
] as const)("paused repository preserves claimed publication identity and event %s", async (pausePoint) => {
  for (const event of ["APPROVE", "COMMENT"] as const) {
    const results = [];
    for (const paused of [false, true]) {
      const database = new ParangDatabase(":memory:");
      try {
        const repositories = new Repositories(database);
        markLocalReady(repositories);
        const epoch = "2026-09-03T00:00:00.000Z";
        const authority: HeadFirstAuthority = { headSha, requested: true, requestedAt: epoch };
        const harness = await headFirstReviewHarness(repositories, authority, () => {
          if (event === "COMMENT") {
            authority.requested = false;
            repositories.clearReviewRequest(repository.id, 7, "reviewer removed", headSha);
          }
          if (paused && pausePoint === "during execution") {
            expect(repositories.setRepositoryManaged(repository.id, false, 0)).toMatchObject({ kind: "updated" });
          }
        });
        const job = await admitHeadFirstAssignedJob(repositories, harness.control, epoch);
        expect(
          await runOneReview(repositories, async (claimed) => {
            expect(claimed.id).toBe(job.id);
            if (paused && pausePoint === "after claim") {
              expect(repositories.setRepositoryManaged(repository.id, false, 0)).toMatchObject({ kind: "updated" });
            }
            return harness.runtime.executeReview(claimed);
          }),
        ).toBeTrue();
        expect(harness.launches()).toBe(1);
        expect(harness.posts).toHaveLength(1);
        expect(harness.posts[0]).toMatchObject({ event, commit_id: headSha });
        expect(
          database.sqlite.query("SELECT state, completion_code FROM review_jobs WHERE id = ?").get(job.id),
        ).toEqual({
          state: "COMPLETED",
          completion_code: "completed_publication",
        });
        const intent = database.sqlite
          .query<{ identity_digest: string; action_key: string; marker: string; state: string }, []>(
            "SELECT identity_digest, action_key, marker, state FROM review_publication_intents",
          )
          .get();
        expect(intent).not.toBeNull();
        expect(intent!.state).toBe("CONFIRMED");
        expect(harness.posts[0]!.body).toContain(intent!.marker);
        expect(
          database.sqlite
            .query("SELECT identity_digest, action_key, publication_target, state FROM action_reservations")
            .get(),
        ).toMatchObject({
          identity_digest: intent!.identity_digest,
          action_key: intent!.action_key,
          publication_target: event === "APPROVE" ? "formal_review" : "pr_comment",
          state: "CONFIRMED",
        });
        results.push({
          identityDigest: intent!.identity_digest,
          actionKey: intent!.action_key,
          marker: intent!.marker,
          event: harness.posts[0]!.event,
          commitId: harness.posts[0]!.commit_id,
        });
      } finally {
        database.close();
      }
    }
    expect(results[1]).toEqual(results[0]);
  }
});

test("#73 head-first: a manual attempt admitted without a request publishes the same analysis formally once the reviewer is assigned", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const sealedEpoch = "2026-09-03T00:00:00.000Z";
    const assignedEpoch = "2026-09-03T00:05:00.000Z";
    const authority: HeadFirstAuthority = { headSha, requested: false, requestedAt: sealedEpoch };
    const job = admitNativeJob(repositories, repository, sealedEpoch, false);
    const harness = await headFirstReviewHarness(repositories, authority, () => {
      // The reviewer request appears while the analysis is still running.
      authority.requested = true;
      authority.requestedAt = assignedEpoch;
    });

    expect(await runOneReview(repositories, harness.runtime.executeReview)).toBeTrue();
    expect(harness.launches()).toBe(1);

    expect(harness.posts).toHaveLength(1);
    expect(harness.posts[0]).toMatchObject({ event: "APPROVE", commit_id: headSha });
    expect(harness.posts[0]!.body).toContain(headSha);
    expect(database.sqlite.query("SELECT state, completion_code FROM review_jobs WHERE id = ?").get(job.id)).toEqual({
      state: "COMPLETED",
      completion_code: "completed_publication",
    });
    expect(database.sqlite.query("SELECT publication_target FROM action_reservations").all()).toEqual([
      { publication_target: "formal_review" },
    ]);
    expect(database.sqlite.query("SELECT request_epoch FROM review_jobs WHERE id = ?").get(job.id)).toEqual({
      request_epoch: sealedEpoch,
    });
  } finally {
    database.close();
  }
});

test("#73 head-first: a newer same-head re-request retains the admitted attempt and publishes one formal review", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const sealedEpoch = "2026-09-03T00:00:00.000Z";
    const liveEpoch = "2026-09-03T00:05:00.000Z";
    const authority: HeadFirstAuthority = { headSha, requested: true, requestedAt: sealedEpoch };
    const harness = await headFirstReviewHarness(repositories, authority, async ({ control }) => {
      // A `/re-review` re-adds the request at the identical head mid-run, and
      // the control loop repeatedly observes the same eligible head.
      authority.requestedAt = liveEpoch;
      repositories.upsertReviewRequest({
        requestAuthority: "assignment",
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha,
        source: "poll",
        requestedAt: liveEpoch,
      });
      const observation = await control.refreshCi(repository, 7, headSha);
      expect(observation).toMatchObject({ headSha });
      processCiObservation(repositories, observation!);
      processCiObservation(repositories, observation!);
    });
    const job = await admitHeadFirstAssignedJob(repositories, harness.control, sealedEpoch);

    expect(await runOneReview(repositories, harness.runtime.executeReview)).toBeTrue();
    expect(harness.launches()).toBe(1);

    expect(harness.posts).toHaveLength(1);
    expect(harness.posts[0]).toMatchObject({ event: "APPROVE", commit_id: headSha });
    expect(database.sqlite.query("SELECT state, completion_code FROM review_jobs WHERE id = ?").get(job.id)).toEqual({
      state: "COMPLETED",
      completion_code: "completed_publication",
    });
    // The original running attempt keeps its admitted epoch; the newer durable
    // and live request epoch authorizes publication but cannot replace the work.
    expect(database.sqlite.query("SELECT request_epoch FROM review_jobs WHERE id = ?").get(job.id)).toEqual({
      request_epoch: sealedEpoch,
    });
    expect(
      database.sqlite
        .query("SELECT request_epoch FROM review_requests WHERE repository_id = ? AND pull_request_number = 7")
        .get(repository.id),
    ).toEqual({ request_epoch: liveEpoch });
    expect(
      database.sqlite
        .query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM review_jobs WHERE head_sha = ?")
        .get(headSha),
    ).toEqual({ count: 1 });
  } finally {
    database.close();
  }
});

// With required CI the exact head is normally observed before its checks
// finish. Admission binds the passed fingerprint to that earlier revocation
// while the claim seals the raw one; the attempt must still publish.
test.each([
  "the admitted request",
  "a newer same-head request",
] as const)("#73 head-first: required CI that was pending before it passed still publishes one formal review when CI is rediscovered for %s during the run", async (rediscovered) => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const configured = { ...repository, requirePassedCi: true };
    const sealedEpoch = "2026-09-03T00:00:00.000Z";
    const liveEpoch = rediscovered === "the admitted request" ? sealedEpoch : "2026-09-03T00:05:00.000Z";
    const authority: HeadFirstAuthority = {
      headSha,
      requested: true,
      requestedAt: sealedEpoch,
      checks: ciRollupChecks(null, []),
    };
    const harness = await headFirstReviewHarness(repositories, authority, async ({ control }) => {
      // The control loop observes the same passed head again mid-run, with
      // or without a `/re-review` having re-added the request meanwhile.
      if (liveEpoch !== sealedEpoch) {
        authority.requestedAt = liveEpoch;
        repositories.upsertReviewRequest({
          requestAuthority: "assignment",
          repositoryId: repository.id,
          pullRequestNumber: 7,
          headSha,
          source: "poll",
          requestedAt: liveEpoch,
        });
      }
      const observation = await control.refreshCi(configured, 7, headSha);
      expect(observation).toMatchObject({ headSha, status: "PASSED" });
      processCiObservation(repositories, observation!);
      processCiObservation(repositories, observation!);
    });
    repositories.upsertRepository({ ...configured, githubHost: "github.com" });
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestedAt: sealedEpoch,
    });
    const unproven = await harness.control.refreshCi(configured, 7, headSha);
    expect(unproven).toMatchObject({ headSha, status: "PENDING" });
    expect(processCiObservation(repositories, unproven!).job).toBeNull();
    authority.checks = ciRollupChecks("SUCCESS", [
      { name: "CI", state: "success", bucket: "pass", link: null, running: false },
    ]);
    const job = await admitHeadFirstAssignedJob(repositories, harness.control, sealedEpoch, configured);

    expect(await runOneReview(repositories, harness.runtime.executeReview)).toBeTrue();
    expect(harness.launches()).toBe(1);

    expect(harness.posts.map((post) => ({ event: post.event, commit_id: post.commit_id }))).toEqual([
      { event: "APPROVE", commit_id: headSha },
    ]);
    expect(
      database.sqlite
        .query("SELECT id, state, completion_code, request_epoch FROM review_jobs WHERE head_sha = ?")
        .all(headSha),
    ).toEqual([
      { id: job.id, state: "COMPLETED", completion_code: "completed_publication", request_epoch: sealedEpoch },
    ]);
    expect(database.sqlite.query("SELECT state, publication_target FROM action_reservations").all()).toEqual([
      { state: "CONFIRMED", publication_target: "formal_review" },
    ]);
  } finally {
    database.close();
  }
});

/**
 * One turn of the daemon CI poller for every pollable exact head, mirroring
 * `refreshPendingCi` -> `applyCiObservation` in src/cli/daemon/lifecycle.ts with
 * the production passed-review dispatcher.
 */
async function pollPendingCiOnce(
  repositories: Repositories,
  control: Awaited<ReturnType<typeof createProductionControlRuntime>>,
  configured: typeof repository = repository,
): Promise<readonly CiObservation[]> {
  const dispatchPassedReview = createProductionPassedReviewDispatcher(repositories, gjcReviewPolicyDigest());
  const applied: CiObservation[] = [];
  for (const pending of repositories.listPendingCiObservations(4, true)) {
    const observation = await control.refreshCi(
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
    applied.push(effective);
  }
  return applied;
}

test("#73 head-first: a review published under a superseded same-head request epoch is not repeated after a description edit", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const sealedEpoch = "2026-09-03T00:00:00.000Z";
    const liveEpoch = "2026-09-03T00:05:00.000Z";
    const submittedAt = "2026-09-03T00:30:00.000Z";
    const laterEpoch = "2026-09-03T00:45:00.000Z";
    const configured = { ...repository, requirePassedCi: true, requiredCiChecks: ["CI"] };
    const authority: HeadFirstAuthority = {
      headSha,
      requested: true,
      requestedAt: sealedEpoch,
      reviews: [],
      checks: ciRollupChecks("SUCCESS", [{ name: "CI", state: "success", bucket: "pass", link: null, running: false }]),
    };
    // GitHub consumes the reviewer's request when the review is submitted and
    // lists the submitted review from then on.
    authority.onPost = (post) => {
      authority.requested = false;
      authority.reviews!.push({
        id: 123 + authority.reviews!.length,
        state: post.event === "COMMENT" ? "COMMENTED" : "APPROVED",
        commitId: post.commit_id,
        login: "reviewer",
        submittedAt,
        body: post.body,
      });
    };
    const observeRequest = (requestedAt: string): void =>
      repositories.upsertReviewRequest({
        requestAuthority: "assignment",
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha,
        source: "poll",
        requestedAt,
      });
    const requestRow = () =>
      database.sqlite
        .query<{ request_epoch: string; cleared_reason: string | null }, [string]>(
          "SELECT request_epoch, cleared_reason FROM review_requests WHERE repository_id = ? AND pull_request_number = 7",
        )
        .get(repository.id);
    let sessions = 0;
    const harness = await headFirstReviewHarness(repositories, authority, async ({ control }) => {
      if (++sessions !== 1) return;
      // The reviewer is removed and re-added at the identical head mid-run,
      // and the control loop projects the newer request before the POST.
      authority.requestedAt = liveEpoch;
      observeRequest(liveEpoch);
      expect(await pollPendingCiOnce(repositories, control, configured)).toHaveLength(1);
    });
    const job = await admitHeadFirstAssignedJob(repositories, harness.control, sealedEpoch, configured);

    expect(await runOneReview(repositories, harness.runtime.executeReview)).toBeTrue();
    expect(harness.posts).toHaveLength(1);
    expect(harness.posts[0]).toMatchObject({ event: "APPROVE", commit_id: headSha });
    // The admitted attempt kept its epoch while the projection moved on.
    expect(database.sqlite.query("SELECT state, request_epoch FROM review_jobs WHERE id = ?").get(job.id)).toEqual({
      state: "COMPLETED",
      request_epoch: sealedEpoch,
    });

    // The author edits the PR description before open-PR discovery runs
    // again; the CI poller and the worker each get another turn.
    authority.body = `${pullRequest.body}\n\nEdited after the review was published.`;
    const repolled = await pollPendingCiOnce(repositories, harness.control, configured);
    await runOneReview(repositories, harness.runtime.executeReview);
    expect(harness.posts).toHaveLength(1);
    expect(harness.launches()).toBe(1);
    // The published review answered the request its POST fence observed, so
    // the edited head was neither polled nor admitted again.
    expect(repolled).toEqual([]);
    expect(requestRow()).toEqual({ request_epoch: liveEpoch, cleared_reason: "review_submitted" });
    expect(activeReviewJobs(database, repositories, repository.id)).toEqual([]);

    // A genuinely new request on the same head still earns one new review.
    authority.requested = true;
    authority.requestedAt = laterEpoch;
    observeRequest(laterEpoch);
    expect(await pollPendingCiOnce(repositories, harness.control, configured)).toHaveLength(1);
    expect(activeReviewJobs(database, repositories, repository.id)).toEqual([
      expect.objectContaining({ id: job.id, headSha, state: "QUEUED", requestEpoch: laterEpoch }),
    ]);
    expect(await runOneReview(repositories, harness.runtime.executeReview)).toBeTrue();
    expect(harness.launches()).toBe(2);
    expect(harness.posts).toHaveLength(2);
    expect(harness.posts[1]).toMatchObject({ event: "APPROVE", commit_id: headSha });
    expect(requestRow()).toEqual({ request_epoch: laterEpoch, cleared_reason: "review_submitted" });
    expect(await pollPendingCiOnce(repositories, harness.control, configured)).toEqual([]);
    expect(activeReviewJobs(database, repositories, repository.id)).toEqual([]);
  } finally {
    database.close();
  }
});

test("#73 head-first: an unassigned manual head publishes exactly one COMMENT with the same analysis", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const sealedEpoch = "2026-09-03T00:00:00.000Z";
    const authority: HeadFirstAuthority = { headSha, requested: false, requestedAt: sealedEpoch };
    const job = admitNativeJob(repositories, repository, sealedEpoch, false);
    const harness = await headFirstReviewHarness(repositories, authority);

    expect(await runOneReview(repositories, harness.runtime.executeReview)).toBeTrue();
    expect(harness.launches()).toBe(1);

    expect(harness.posts).toHaveLength(1);
    expect(harness.posts[0]).toMatchObject({ event: "COMMENT", commit_id: headSha });
    expect(harness.posts[0]!.body).toContain("No blocking findings.");
    expect(database.sqlite.query("SELECT state, completion_code FROM review_jobs WHERE id = ?").get(job.id)).toEqual({
      state: "COMPLETED",
      completion_code: "completed_publication",
    });
    expect(database.sqlite.query("SELECT publication_target FROM action_reservations").all()).toEqual([
      { publication_target: "pr_comment" },
    ]);
    expect(database.sqlite.query("SELECT request_epoch FROM review_jobs WHERE id = ?").get(job.id)).toEqual({
      request_epoch: sealedEpoch,
    });
  } finally {
    database.close();
  }
});

test("#73 head-first: an unchanged assigned head stays formal without replacing the admitted attempt", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const sealedEpoch = "2026-09-03T00:00:00.000Z";
    const authority: HeadFirstAuthority = { headSha, requested: true, requestedAt: sealedEpoch };
    const harness = await headFirstReviewHarness(repositories, authority);
    const job = await admitHeadFirstAssignedJob(repositories, harness.control, sealedEpoch);

    expect(await runOneReview(repositories, harness.runtime.executeReview)).toBeTrue();
    expect(harness.launches()).toBe(1);

    expect(harness.posts).toHaveLength(1);
    expect(harness.posts[0]).toMatchObject({ event: "APPROVE", commit_id: headSha });
    expect(database.sqlite.query("SELECT state, completion_code FROM review_jobs WHERE id = ?").get(job.id)).toEqual({
      state: "COMPLETED",
      completion_code: "completed_publication",
    });
    expect(database.sqlite.query("SELECT request_epoch FROM review_jobs WHERE id = ?").get(job.id)).toEqual({
      request_epoch: sealedEpoch,
    });
    expect(
      database.sqlite
        .query("SELECT request_epoch FROM review_requests WHERE repository_id = ? AND pull_request_number = 7")
        .get(repository.id),
    ).toEqual({ request_epoch: sealedEpoch });
    expect(
      database.sqlite
        .query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM review_jobs WHERE head_sha = ?")
        .get(headSha),
    ).toEqual({ count: 1 });
  } finally {
    database.close();
  }
});

test.each([
  "eligible",
  "unassigned",
] as const)("#73 head-first: a head that changes at the final PR read sends no old POST (%s replacement)", async (replacement) => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const sealedEpoch = "2026-09-03T00:00:00.000Z";
    const advancedEpoch = "2026-09-03T00:05:00.000Z";
    const advancedHead = "f".repeat(40);
    const authority: HeadFirstAuthority = { headSha, requested: true, requestedAt: sealedEpoch };
    const harness = await headFirstReviewHarness(repositories, authority, () => {
      let reads = 0;
      authority.afterPullRequestRead = () => {
        if (++reads !== 2) return;
        // The reserve preflight and the first read of the final preflight both
        // saw the old head. Only the last PR read before fencing can detect this.
        delete authority.afterPullRequestRead;
        authority.headSha = advancedHead;
        authority.requested = replacement === "eligible";
        authority.requestedAt = advancedEpoch;
      };
    });
    const job = await admitHeadFirstAssignedJob(repositories, harness.control, sealedEpoch);

    expect(await runOneReview(repositories, harness.runtime.executeReview)).toBeTrue();

    // The completed analysis belongs to the old head and must not be posted there.
    expect(harness.posts).toHaveLength(0);
    expect(database.sqlite.query("SELECT state, completion_code FROM review_jobs WHERE id = ?").get(job.id)).toEqual({
      state: "CANCELLED",
      completion_code: "head_changed",
    });

    const first = activeReviewJobs(database, repositories, repository.id);
    if (replacement === "unassigned") {
      expect(first).toEqual([]);
      expect(await harness.control.discoverOpenPullRequests!(repository)).toEqual([]);
      return;
    }
    expect(first).toEqual([expect.objectContaining({ headSha: advancedHead, state: "QUEUED" })]);
    // The control loop sees the same advanced head and assignment again.
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: advancedHead,
      source: "poll",
      requestedAt: advancedEpoch,
    });
    const observation = await harness.control.refreshCi(repository, 7, advancedHead);
    expect(observation).toMatchObject({ headSha: advancedHead });
    const repeated = processCiObservation(repositories, observation!);
    expect(repeated.job?.id).toBe(first[0]!.id);
    expect(
      database.sqlite
        .query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM review_jobs WHERE head_sha = ?")
        .get(advancedHead),
    ).toEqual({ count: 1 });
    expect(repositories.claimNextReviewJob()).toMatchObject({
      id: first[0]!.id,
      headSha: advancedHead,
      state: "RUNNING",
      requestAuthority: "assignment",
      requestEpoch: advancedEpoch,
    });
    expect(harness.posts).toHaveLength(0);
  } finally {
    database.close();
  }
});

test("inner CI confirmation drift remains a worker read failure without admitting a replacement", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const epoch = "2026-09-03T00:00:00.000Z",
      advanced = "f".repeat(40);
    const configured = { ...repository, requirePassedCi: true, requiredCiChecks: ["CI"] };
    const authority: HeadFirstAuthority = {
      headSha,
      requested: true,
      requestedAt: epoch,
      checks: ciRollupChecks("SUCCESS", [{ name: "CI", state: "success", bucket: "pass", link: null, running: false }]),
    };
    const harness = await headFirstReviewHarness(repositories, authority);
    const job = await admitHeadFirstAssignedJob(repositories, harness.control, epoch, configured);
    let prReads = 0;
    const concrete = createGhGateway({ kind: "github_user", token: "token" }, async ({ args }) => {
      let result: unknown;
      if (args[0] === "pr" && args[1] === "view") {
        prReads += 1;
        result = {
          ...pullRequest,
          author: { login: pullRequest.authorLogin },
          reviewRequests: [],
          headRefOid: prReads === 1 ? headSha : advanced,
        };
      } else if (args[0] === "api" && args[1] === "graphql") {
        result = {
          data: {
            repository: {
              pullRequest: {
                headRefOid: headSha,
                baseRefOid: baseSha,
                commits: {
                  nodes: [
                    {
                      commit: {
                        id: "commit",
                        oid: headSha,
                        statusCheckRollup: {
                          state: "EXPECTED",
                          contexts: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
                        },
                      },
                    },
                  ],
                },
              },
            },
          },
        };
      } else throw new Error(`unexpected gh invocation: ${args.join(" ")}`);
      return { exitCode: 0, stdout: JSON.stringify(result), stderr: "" };
    });
    Object.assign(harness.gateway, {
      getCoherentPullRequestObservation: concrete.getCoherentPullRequestObservation,
      getPullRequestRestChecks: concrete.getPullRequestRestChecks,
    });
    await expect(runOneReview(repositories, harness.runtime.executeReview)).rejects.toThrow("head or base changed");
    expect(prReads).toBe(2);
    expect(harness.launches()).toBe(0);
    expect(harness.posts).toEqual([]);
    expect(
      database.sqlite.query("SELECT state, completion_code FROM review_jobs WHERE id = ?").get(job.id),
    ).toMatchObject({ state: "FAILED", completion_code: "runtime_failure" });
    expect(database.sqlite.query("SELECT count(*) AS count FROM review_jobs WHERE head_sha = ?").get(advanced)).toEqual(
      { count: 0 },
    );
    expect(repositories.listOpenReviewRequests(repository.id)).toMatchObject([{ headSha }]);
  } finally {
    database.close();
  }
});

test("#73 head-first: typed coherent admission drift queues the latest head without analyzing the stale one", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const sealedEpoch = "2026-09-03T00:00:00.000Z";
    const advancedHead = "f".repeat(40);
    const authority: HeadFirstAuthority = { headSha, requested: true, requestedAt: sealedEpoch };
    const harness = await headFirstReviewHarness(repositories, authority);
    await admitHeadFirstAssignedJob(repositories, harness.control, sealedEpoch);
    authority.afterCoherentRead = () => {
      delete authority.afterCoherentRead;
      authority.headSha = advancedHead;
      throw new CoherentPullRequestObservationError("head_drift");
    };
    expect(await runOneReview(repositories, harness.runtime.executeReview)).toBeTrue();
    expect(harness.posts).toEqual([]);
    expect(harness.launches()).toBe(0);
    expect(activeReviewJobs(database, repositories, repository.id)).toEqual([
      expect.objectContaining({ headSha: advancedHead, state: "QUEUED" }),
    ]);
  } finally {
    database.close();
  }
});

test.each([false, true])("head-drift replacement admission respects withdrawal generation (%s)", async (withdraw) => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const epoch = "2026-09-03T00:00:00.000Z";
    const advancedHead = "f".repeat(40);
    const authority: HeadFirstAuthority = { headSha, requested: true, requestedAt: epoch };
    const harness = await headFirstReviewHarness(repositories, authority);
    await admitHeadFirstAssignedJob(repositories, harness.control, epoch);
    authority.afterCoherentRead = () => {
      delete authority.afterCoherentRead;
      authority.headSha = advancedHead;
      authority.afterPullRequestRead = () => {
        delete authority.afterPullRequestRead;
        if (withdraw) repositories.advanceAssignmentMutationGeneration(repository.id, 7);
      };
      throw new CoherentPullRequestObservationError("head_drift");
    };
    expect(await runOneReview(repositories, harness.runtime.executeReview)).toBeTrue();
    expect(harness.posts).toEqual([]);
    expect(activeReviewJobs(database, repositories, repository.id).some((job) => job.headSha === advancedHead)).toBe(
      !withdraw,
    );
    expect(repositories.listOpenReviewRequests().some((request) => request.headSha === advancedHead)).toBe(!withdraw);
  } finally {
    database.close();
  }
});

test.each([
  "paused",
  "pause-resume-during-read",
] as const)("head-drift replacement discovery respects %s management revision", async (mode) => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const sealedEpoch = "2026-09-03T00:00:00.000Z";
    const advancedHead = "f".repeat(40);
    const authority: HeadFirstAuthority = { headSha, requested: true, requestedAt: sealedEpoch };
    const harness = await headFirstReviewHarness(repositories, authority);
    await admitHeadFirstAssignedJob(repositories, harness.control, sealedEpoch);
    let staleCoherentReads = 0;
    authority.afterCoherentRead = () => {
      delete authority.afterCoherentRead;
      authority.headSha = advancedHead;
      if (mode === "paused") repositories.setRepositoryManaged(repository.id, false, 0);
      else
        authority.afterPullRequestRead = () => {
          delete authority.afterPullRequestRead;
          repositories.setRepositoryManaged(repository.id, false, 0);
          repositories.setRepositoryManaged(repository.id, true, 1);
          authority.afterCoherentRead = () => {
            staleCoherentReads += 1;
          };
        };
      throw new CoherentPullRequestObservationError("head_drift");
    };
    expect(await runOneReview(repositories, harness.runtime.executeReview)).toBeTrue();
    expect(harness.posts).toEqual([]);
    expect(staleCoherentReads).toBe(0);
    expect(repositories.listOpenReviewRequests().some((request) => request.headSha === advancedHead)).toBeFalse();
    expect(
      database.sqlite.query("SELECT COUNT(*) AS count FROM review_jobs WHERE head_sha = ?").get(advancedHead),
    ).toEqual({ count: 0 });
  } finally {
    database.close();
  }
});

test.each([
  "current",
  "pause-resume",
  "withdraw",
  "request-replaced",
] as const)("replacement self-review completion retains only current negative evidence (%s)", async (mode) => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const epoch = "2026-09-03T00:00:00.000Z";
    const advanced = "f".repeat(40);
    const configured = { ...repository, autoSelfReview: true };
    const authority: HeadFirstAuthority = { headSha, requested: true, requestedAt: epoch };
    const harness = await headFirstReviewHarness(repositories, authority);
    await admitHeadFirstAssignedJob(repositories, harness.control, epoch, configured);
    authority.afterCoherentRead = () => {
      delete authority.afterCoherentRead;
      authority.headSha = advanced;
      authority.requested = false;
      authority.authorLogin = "reviewer";
      authority.reviews = [
        {
          id: 999,
          login: "reviewer",
          state: "COMMENTED",
          commitId: advanced,
          submittedAt: "2026-09-03T00:05:00.000Z",
          body: `Reviewed the exact remote head: \`${advanced}\`\n<!-- parang:pub.v2:${"d".repeat(64)} -->`,
        },
      ];
      authority.afterReviewsRead = () => {
        delete authority.afterReviewsRead;
        if (mode === "pause-resume") {
          repositories.setRepositoryManaged(repository.id, false, 0);
          repositories.setRepositoryManaged(repository.id, true, 1);
        } else if (mode === "withdraw") repositories.advanceAssignmentMutationGeneration(repository.id, 7);
        else if (mode === "request-replaced")
          repositories.upsertReviewRequest({
            repositoryId: repository.id,
            pullRequestNumber: 7,
            headSha,
            source: "poll",
            requestAuthority: "assignment",
            requestedAt: "2026-09-03T00:10:00.000Z",
          });
      };
      throw new CoherentPullRequestObservationError("head_drift");
    };
    expect(await runOneReview(repositories, harness.runtime.executeReview)).toBeTrue();
    expect(harness.posts).toEqual([]);
    expect(
      repositories.hasAutoSelfReviewCoverage(repository.id, 7, advanced, { host: "github.com", userId: "101" }),
    ).toBe(mode === "current");
    expect(activeReviewJobs(database, repositories, repository.id).some((job) => job.headSha === advanced)).toBeFalse();
    expect(repositories.listOpenReviewRequests().some((request) => request.headSha === advanced)).toBeFalse();
    expect(
      database.sqlite
        .query("SELECT author_login FROM pull_request_metadata WHERE repository_id = ? AND pull_request_number = 7")
        .get(repository.id),
    ).toEqual({ author_login: "contributor" });
  } finally {
    database.close();
  }
});

test.each([
  "current",
  "pause-resume",
  "withdraw",
  "request-replaced",
] as const)("replacement coherent failure preserves prior queued CI authority (%s)", async (mode) => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const epoch = "2026-09-03T00:00:00.000Z";
    const advanced = "f".repeat(40);
    const configured = { ...repository, requirePassedCi: true, requiredCiChecks: ["CI"] };
    const authority: HeadFirstAuthority = {
      headSha,
      requested: true,
      requestedAt: epoch,
      checks: ciRollupChecks("SUCCESS", [{ name: "CI", state: "success", bucket: "pass", link: null, running: false }]),
    };
    let replacementReadFailed = false;
    const advancedJobs = () =>
      database.sqlite
        .query<{ id: string; state: string }, [string, string]>(
          "SELECT id,state FROM review_jobs WHERE repository_id=? AND head_sha=? ORDER BY id",
        )
        .all(repository.id, advanced);
    let beforeFailedRead: ReturnType<typeof advancedJobs> = [];
    const harness = await headFirstReviewHarness(repositories, authority);
    await admitHeadFirstAssignedJob(repositories, harness.control, epoch, configured);
    authority.headSha = advanced;
    const observation = await harness.control.refreshCi(configured, 7, advanced);
    authority.headSha = headSha;
    authority.afterCoherentRead = () => {
      delete authority.afterCoherentRead;
      repositories.upsertReviewRequest({
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha: advanced,
        source: "poll",
        requestAuthority: "assignment",
        requestedAt: epoch,
      });
      expect(processCiObservation(repositories, observation!).job).toMatchObject({
        headSha: advanced,
        state: "QUEUED",
      });
      expect(
        repositories.captureQueuedCiRefreshAuthority({
          repositoryId: repository.id,
          pullRequestNumber: 7,
          headSha: advanced,
          reviewConfigId,
          policyDigest: gjcReviewPolicyDigest(),
        }),
      ).toBeDefined();
      authority.headSha = advanced;
      authority.afterCoherentRead = () => {
        delete authority.afterCoherentRead;
        if (mode === "pause-resume") {
          repositories.setRepositoryManaged(repository.id, false, 0);
          repositories.setRepositoryManaged(repository.id, true, 1);
        } else if (mode === "withdraw") repositories.advanceAssignmentMutationGeneration(repository.id, 7);
        else if (mode === "request-replaced")
          repositories.upsertReviewRequest({
            repositoryId: repository.id,
            pullRequestNumber: 7,
            headSha,
            source: "poll",
            requestAuthority: "assignment",
            requestedAt: "2026-09-03T00:10:00.000Z",
          });
        beforeFailedRead = advancedJobs();
        replacementReadFailed = true;
        throw new Error("replacement CI unavailable");
      };
      throw new CoherentPullRequestObservationError("head_drift");
    };
    expect(await runOneReview(repositories, harness.runtime.executeReview)).toBeTrue();
    expect(harness.posts).toEqual([]);
    expect(replacementReadFailed).toBeTrue();
    const latest = database.sqlite
      .query<{ status: string }, [string]>(
        "SELECT status FROM ci_snapshots WHERE repository_id = ? AND pull_request_number = 7 ORDER BY rowid DESC LIMIT 1",
      )
      .get(repository.id);
    // Replacement discovery buffers all CI effects until admission; a failed
    // read must not revoke CI already admitted independently for this head.
    expect(latest?.status).toBe("PASSED");
    expect(beforeFailedRead).toHaveLength(1);
    expect(advancedJobs()).toEqual(beforeFailedRead);
    if (mode !== "request-replaced") expect(beforeFailedRead[0]?.state).toBe("QUEUED");
  } finally {
    database.close();
  }
});

test.each([false, true])("head-drift identity read revoked by pause%s starts no later PR read", async (resume) => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const epoch = "2026-09-03T00:00:00.000Z";
    const authority: HeadFirstAuthority = { headSha, requested: true, requestedAt: epoch };
    const harness = await headFirstReviewHarness(repositories, authority);
    await admitHeadFirstAssignedJob(repositories, harness.control, epoch);
    let subsequentPullReads = 0;
    authority.afterCoherentRead = () => {
      delete authority.afterCoherentRead;
      authority.headSha = "f".repeat(40);
      authority.afterPullRequestRead = () => {
        subsequentPullReads += 1;
      };
      authority.afterVerifyUser = async () => {
        delete authority.afterVerifyUser;
        repositories.setRepositoryManaged(repository.id, false, 0);
        if (resume) repositories.setRepositoryManaged(repository.id, true, 1);
      };
      throw new CoherentPullRequestObservationError("head_drift");
    };
    expect(await runOneReview(repositories, harness.runtime.executeReview)).toBeTrue();
    expect(subsequentPullReads).toBe(0);
    expect(repositories.listOpenReviewRequests().some((request) => request.headSha === authority.headSha)).toBeFalse();
  } finally {
    database.close();
  }
});

test("#73 head-first: a failed live exact-head lookup keeps publication closed with no POST or intent", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const sealedEpoch = "2026-09-03T00:00:00.000Z";
    const authority: HeadFirstAuthority = { headSha, requested: true, requestedAt: sealedEpoch };
    const harness = await headFirstReviewHarness(repositories, authority, () => {
      authority.failLiveAuthority = true;
    });
    const job = await admitHeadFirstAssignedJob(repositories, harness.control, sealedEpoch);

    expect(await runOneReview(repositories, harness.runtime.executeReview)).toBeTrue();

    expect(harness.posts).toHaveLength(0);
    expect(database.sqlite.query("SELECT COUNT(*) AS count FROM review_publication_intents").get()).toEqual({
      count: 0,
    });
    expect(database.sqlite.query("SELECT COUNT(*) AS count FROM action_reservations").get()).toEqual({ count: 0 });
    expect(database.sqlite.query("SELECT state, completion_code FROM review_jobs WHERE id = ?").get(job.id)).toEqual({
      state: "QUEUED",
      completion_code: "publication_prepost_transient",
    });
  } finally {
    database.close();
  }
});

test("#73 head-first: a cleared same-head assignment publishes exactly one COMMENT with the same analysis", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const sealedEpoch = "2026-09-03T00:00:00.000Z";
    const authority: HeadFirstAuthority = { headSha, requested: true, requestedAt: sealedEpoch };
    const harness = await headFirstReviewHarness(repositories, authority, () => {
      authority.requested = false;
      repositories.clearReviewRequest(repository.id, 7, "reviewer removed", headSha);
    });
    const job = await admitHeadFirstAssignedJob(repositories, harness.control, sealedEpoch);

    expect(await runOneReview(repositories, harness.runtime.executeReview)).toBeTrue();
    expect(harness.launches()).toBe(1);

    // The analysis is unchanged, but live authority is no longer formal.
    expect(harness.posts).toHaveLength(1);
    expect(harness.posts[0]).toMatchObject({ event: "COMMENT", commit_id: headSha });
    expect(harness.posts[0]!.body).toContain("No blocking findings.");
    expect(database.sqlite.query("SELECT state, completion_code FROM review_jobs WHERE id = ?").get(job.id)).toEqual({
      state: "COMPLETED",
      completion_code: "completed_publication",
    });
    expect(repositories.listOpenReviewRequests(repository.id)).toEqual([]);
    expect(database.sqlite.query("SELECT publication_target FROM action_reservations").all()).toEqual([
      { publication_target: "pr_comment" },
    ]);
    expect(database.sqlite.query("SELECT request_epoch FROM review_jobs WHERE id = ?").get(job.id)).toEqual({
      request_epoch: sealedEpoch,
    });
  } finally {
    database.close();
  }
});

// #73 head-first: "no new review triggers". A completed check is CI evidence
// for a head the daemon already tracks; it is never by itself a reason to
// review a pull request nobody asked the bot to review.
test.each([
  { prior: "an orphaned CI snapshot", posts: [] },
  { prior: "a failed manual attempt", posts: [] },
  { prior: "a queued manual attempt", posts: ["COMMENT"] },
] as const)("#73 head-first: a completed check after $prior publishes $posts.length review(s) on an unrequested head", async ({
  prior,
  posts,
}) => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const configured = {
      ...repository,
      githubHost: "github.com",
      useWebhook: true,
      requirePassedCi: true,
      requiredCiChecks: ["CI"],
    };
    repositories.upsertRepository(configured);
    const manualEpoch = "2026-09-03T00:00:00.000Z";
    // Nobody is assigned on GitHub and no request projection was ever recorded.
    // Its one check has completed successfully: the exact head is PASSED.
    const authority: HeadFirstAuthority = {
      headSha,
      requested: false,
      requestedAt: manualEpoch,
      checks: ciRollupChecks("SUCCESS", [{ name: "CI", state: "success", bucket: "pass", link: null, running: false }]),
    };
    const harness = await headFirstReviewHarness(repositories, authority);
    let manual: ReviewJob | undefined;
    if (prior === "an orphaned CI snapshot") {
      const seen = await harness.control.refreshCi(configured, 7, headSha);
      if (seen === undefined) throw new Error("expected a live CI observation");
      repositories.recordCiSnapshot(
        seen.repositoryId,
        seen.pullRequestNumber,
        seen.headSha,
        seen.status,
        seen.sourceUrl,
        seen.running,
        seen.ciFingerprint,
        seen,
      );
    } else {
      manual = admitNativeJob(repositories, configured, manualEpoch, false);
      if (prior === "a failed manual attempt") {
        // The scheduler's own runtime-failure path terminates the manual attempt.
        await expect(
          runOneReview(repositories, async () => {
            throw new Error("controller crashed");
          }),
        ).rejects.toThrow("controller crashed");
        expect(
          database.sqlite.query("SELECT state, request_authority FROM review_jobs WHERE id = ?").get(manual.id),
        ).toEqual({ state: "FAILED", request_authority: "manual" });
      }
    }
    expect(repositories.listOpenReviewRequests(repository.id)).toEqual([]);
    expect(database.sqlite.query("SELECT COUNT(*) AS count FROM review_requests").get()).toEqual({ count: 0 });
    const snapshotsBefore = database.sqlite
      .query<{ count: number }, []>("SELECT COUNT(*) AS count FROM ci_snapshots")
      .get()!.count;

    const dispatched = Promise.withResolvers<CiObservation>();
    const production = createProductionPassedReviewDispatcher(repositories, gjcReviewPolicyDigest());
    await dispatchDaemonWebhook(
      repositories,
      { ...harness.control, webhookDebounceMs: 1, diagnose: ({ error }) => dispatched.reject(error) },
      {
        deliveryId: "check-suite-completed",
        event: "check_suite",
        payload: {
          action: "completed",
          repository: { full_name: repository.externalId, html_url: "https://github.com/acme/widget" },
          check_suite: { head_sha: headSha },
        },
      },
      async (observation) => {
        try {
          await production(observation);
          dispatched.resolve(observation);
        } catch (error) {
          dispatched.reject(error);
        }
      },
    );
    // The debounced refresh reads the real control runtime and hands the
    // settled PASSED observation to the production dispatcher.
    const observation = await Promise.race([
      dispatched.promise,
      Bun.sleep(5_000).then(() => {
        throw new Error("the check webhook never reached the passed-review dispatcher");
      }),
    ]);
    expect(observation).toMatchObject({ headSha, status: "PASSED", running: false });
    expect(observation.reviewRequestAt).toBe(prior === "a queued manual attempt" ? manualEpoch : undefined);
    expect(
      database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM ci_snapshots").get()!.count,
    ).toBe(snapshotsBefore + 1);

    const live = database.sqlite
      .query("SELECT request_authority, request_epoch FROM review_jobs WHERE state IN ('QUEUED','RUNNING')")
      .all();
    const ran = await runOneReview(repositories, harness.runtime.executeReview);

    expect({ live, ran, launches: harness.launches(), posts: harness.posts.map((post) => post.event) }).toEqual({
      live: posts.length === 0 ? [] : [{ request_authority: "manual", request_epoch: manualEpoch }],
      ran: posts.length > 0,
      launches: posts.length,
      posts: [...posts],
    });
    if (prior === "a failed manual attempt")
      expect(
        database.sqlite
          .query("SELECT state, request_authority, request_epoch FROM review_jobs WHERE id = ?")
          .get(manual!.id),
      ).toEqual({ state: "FAILED", request_authority: "manual", request_epoch: manualEpoch });
  } finally {
    database.close();
  }
});

// #73 head-first, acceptance criterion 3: an admitted exact-head attempt is
// not discarded because its request changed during the run. A worker shutdown
// in that window puts the attempt back in the queue; the next run still fails
// closed when the pull request itself is gone.
test.each([
  { change: "withdrawn during the run", posts: ["COMMENT"], target: "pr_comment" },
  { change: "re-added at a newer epoch during the run", posts: ["APPROVE"], target: "formal_review" },
  { change: "cleared by the pull request closing", posts: [], target: undefined },
] as const)("#73 head-first: a worker restart after the request was $change publishes $posts.length review(s)", async ({
  change,
  posts,
  target,
}) => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const sealedEpoch = "2026-09-03T00:00:00.000Z";
    const liveEpoch = "2026-09-03T00:05:00.000Z";
    const authority: HeadFirstAuthority = {
      headSha,
      requested: true,
      requestedAt: sealedEpoch,
      checks: ciRollupChecks("SUCCESS", [{ name: "CI", state: "success", bucket: "pass", link: null, running: false }]),
    };
    let stopWorker: (() => Promise<void>) | undefined;
    const harness = await headFirstReviewHarness(repositories, authority, async () => {
      if (stopWorker === undefined) return;
      const stop = stopWorker;
      stopWorker = undefined;
      if (change === "withdrawn during the run") {
        authority.requested = false;
        repositories.clearReviewRequest(repository.id, 7, "Review request is no longer active", headSha);
      } else if (change === "re-added at a newer epoch during the run") {
        authority.requestedAt = liveEpoch;
        repositories.upsertReviewRequest({
          requestAuthority: "assignment",
          repositoryId: repository.id,
          pullRequestNumber: 7,
          headSha,
          source: "poll",
          requestedAt: liveEpoch,
        });
      }
      // A worker deploy lands while the analysis is still running.
      await stop();
    });
    stopWorker = harness.runtime.stopReviewRuntime;
    const job = await admitHeadFirstAssignedJob(repositories, harness.control, sealedEpoch);

    expect(await runOneReview(repositories, harness.runtime.executeReview)).toBeTrue();
    const interrupted = database.sqlite
      .query<{ state: string; completion_code: string | null }, [string]>(
        "SELECT state, completion_code FROM review_jobs WHERE id = ?",
      )
      .get(job.id)!;
    const run = database.sqlite
      .query<{ outcome_code: string | null; detail_json: string }, [string]>(
        "SELECT outcome_code, detail_json FROM review_runs WHERE job_id = ? ORDER BY attempt DESC LIMIT 1",
      )
      .get(job.id)!;
    expect({
      state: interrupted.state,
      completionCode: interrupted.completion_code,
      outcomeCode: run.outcome_code,
      reason: (JSON.parse(run.detail_json) as { reason?: string }).reason,
      posts: harness.posts.length,
    }).toEqual({
      state: "QUEUED",
      completionCode: null,
      outcomeCode: "claim_cancelled",
      reason: "review worker shutdown",
      posts: 0,
    });

    if (change === "cleared by the pull request closing") {
      authority.state = "CLOSED";
      authority.requested = false;
      repositories.clearReviewRequest(repository.id, 7, "Pull request is closed");
    }

    // The restarted worker runs the requeued attempt; a closed pull request never publishes.
    expect(await runOneReview(repositories, harness.runtime.executeReview)).toBeTrue();

    expect(harness.launches()).toBe(posts.length === 0 ? 1 : 2);
    expect(harness.posts.map((post) => ({ event: post.event, commit_id: post.commit_id }))).toEqual(
      posts.map((event) => ({ event, commit_id: headSha })),
    );
    expect(
      database.sqlite
        .query("SELECT state, completion_code, request_epoch FROM review_jobs WHERE head_sha = ?")
        .all(headSha),
    ).toMatchObject([
      posts.length === 0
        ? { state: "CANCELLED", completion_code: "pull_request_closed", request_epoch: sealedEpoch }
        : { state: "COMPLETED", completion_code: "completed_publication", request_epoch: sealedEpoch },
    ]);
    expect(database.sqlite.query("SELECT publication_target FROM action_reservations").all()).toEqual(
      target === undefined ? [] : [{ publication_target: target }],
    );
    expect(await runOneReview(repositories, harness.runtime.executeReview)).toBeFalse();
  } finally {
    database.close();
  }
});

// A worker shutdown puts the interrupted attempt back in the queue at once, in
// every required-CI history: the next worker run publishes it, with no
// completed-review discovery or CI poll in between, and later polls of the
// unchanged passed head run nothing more.
test.each([
  { history: "pending then passed" },
  { history: "passed only" },
] as const)("a worker shutdown requeues the interrupted review of required CI that was $history; the next run publishes it once", async ({
  history,
}) => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const configured = { ...repository, requirePassedCi: true };
    const sealedEpoch = "2026-09-03T00:00:00.000Z";
    const passed = ciRollupChecks("SUCCESS", [
      { name: "CI", state: "success", bucket: "pass", link: null, running: false },
    ]);
    const authority: HeadFirstAuthority = {
      headSha,
      requested: true,
      requestedAt: sealedEpoch,
      checks: history === "passed only" ? passed : ciRollupChecks(null, []),
    };
    let stopWorker: (() => Promise<void>) | undefined;
    const harness = await headFirstReviewHarness(repositories, authority, async () => {
      if (stopWorker === undefined) return;
      const stop = stopWorker;
      stopWorker = undefined;
      // A worker deploy lands while the analysis is still running.
      await stop();
    });
    stopWorker = harness.runtime.stopReviewRuntime;
    repositories.upsertRepository({ ...configured, githubHost: "github.com" });
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestedAt: sealedEpoch,
    });
    if (history === "pending then passed") {
      const unproven = await harness.control.refreshCi(configured, 7, headSha);
      expect(unproven).toMatchObject({ headSha, status: "PENDING" });
      expect(processCiObservation(repositories, unproven!).job).toBeNull();
      authority.checks = passed;
    }
    const job = await admitHeadFirstAssignedJob(repositories, harness.control, sealedEpoch, configured);
    const outcome = () => ({
      ...database.sqlite
        .query<{ state: string; completion_code: string | null }, [string]>(
          "SELECT state, completion_code FROM review_jobs WHERE id = ?",
        )
        .get(job.id)!,
      launches: harness.launches(),
      posts: harness.posts.map((post) => post.event),
    });

    expect(await runOneReview(repositories, harness.runtime.executeReview)).toBeTrue();
    expect(outcome()).toEqual({ state: "QUEUED", completion_code: null, launches: 1, posts: [] });
    expect(
      database.sqlite
        .query(
          "SELECT state, outcome_code, json_extract(detail_json, '$.reason') AS reason FROM review_runs WHERE job_id = ?",
        )
        .all(job.id),
    ).toEqual([{ state: "CANCELLED", outcome_code: "claim_cancelled", reason: "review worker shutdown" }]);

    const published = { state: "COMPLETED", completion_code: "completed_publication", launches: 2, posts: ["APPROVE"] };
    expect(await runOneReview(repositories, harness.runtime.executeReview)).toBeTrue();
    expect(outcome()).toEqual(published);
    for (let poll = 0; poll < 2; poll += 1) {
      await pollPendingCiOnce(repositories, harness.control, configured);
      expect(await runOneReview(repositories, harness.runtime.executeReview)).toBeFalse();
      expect(outcome()).toEqual(published);
    }
  } finally {
    database.close();
  }
});

interface UnresolvedPostLive {
  checks: CiRollupChecks<{ name: string; state: string; bucket: string; link: null; running: boolean }>;
  title: string;
  failPost: boolean;
  remoteReviews: unknown[];
}

/** Real control and worker runtimes over one gateway whose review POST outcome can be lost. */
async function unresolvedPostHarness(repositories: Repositories, requestedAt: string) {
  const live: UnresolvedPostLive = {
    checks: ciRollupChecks(null, []),
    title: pullRequest.title,
    failPost: true,
    remoteReviews: [],
  };
  const counts = { launches: 0, posts: 0, workerReads: 0, reconciliationReads: 0 };
  const postedBodies: string[] = [];
  let workerActive = false;
  const livePullRequest = () => ({ ...pullRequest, title: live.title });
  const read = <T>(value: T): T => {
    if (workerActive) counts.workerReads += 1;
    return value;
  };
  const gateway = nativeGateway({
    verifyUser: async () => read({ login: "reviewer" }),
    getPullRequest: async () => read(livePullRequest()),
    getCoherentPullRequestObservation: async () =>
      read({
        pullRequest: livePullRequest(),
        checks: live.checks,
        description: createDescriptionObservationV1({ title: live.title, body: pullRequest.body }),
      }),
    listOpenPullRequests: async () => [
      { number: pullRequest.number, headSha, baseSha, requestedReviewers: ["reviewer"] },
    ],
    getPullRequestReviewRequests: async () => [{ login: "reviewer", requestedAt }],
    getPullRequestReviews: async () => [],
    run: async (args: readonly string[], stdin?: string | Uint8Array) => {
      if (args.includes("POST")) {
        counts.posts += 1;
        postedBodies.push(JSON.parse(String(stdin)).body);
        if (live.failPost) throw new Error("connection lost after POST");
        return { exitCode: 0, stdout: JSON.stringify({ submitted_at: "2026-09-03T00:30:00.000Z" }), stderr: "" };
      }
      counts.reconciliationReads += 1;
      return { exitCode: 0, stdout: JSON.stringify([live.remoteReviews]), stderr: "" };
    },
  } as unknown as GhGateway);
  const options = {
    config: { providers: { github: {} } },
    repositories,
    environment: {
      PARANG_GITHUB_USER_TOKEN: "github-token",
      PARANG_WORKSPACE_ROOT: fixtureWorkspaceRoot,
      PARANG_GJC_AGENT_DIR: "/gjc-agent",
    },
    seams: {
      gateway,
      createWorktree: async () => ({
        path: "/reviews/acme-widget-pr7-unresolved",
        mergeBaseSha: baseSha,
        cleanup: async () => {},
      }),
      runReviewSession: async () => {
        counts.launches += 1;
        return { stdout: analysisOutput({ summary: `Analysis ${counts.launches}.` }), stderr: "" };
      },
    },
  };
  const control = await createProductionControlRuntime(options);
  const worker = await createProductionReviewWorkerRuntime(options);
  return {
    control,
    live,
    counts,
    postedBodies,
    /** One worker poll: claims and executes at most one review. */
    workerPass: async (): Promise<boolean> => {
      workerActive = true;
      try {
        return await runOneReview(repositories, worker.executeReview);
      } finally {
        workerActive = false;
      }
    },
    /** One full control-plane pass: reconciliation, request discovery, then the pending CI refresh. */
    controlPass: async (): Promise<void> => {
      const stop = startDaemonLifecycle(
        repositories,
        { ...control, diagnose: () => {}, reconciliationIntervalMs: 600_000 },
        createProductionPassedReviewDispatcher(repositories, gjcReviewPolicyDigest()),
      );
      await stop.startupReady;
      await stop();
    },
  };
}

const unresolvedPostState = (database: ParangDatabase) => ({
  jobs: database.sqlite
    .query<{ state: string; completion_code: string | null; evidence_epoch: string | null }, []>(
      "SELECT state, completion_code, evidence_epoch FROM review_jobs ORDER BY rowid",
    )
    .all(),
  actions: database.sqlite
    .query<{ state: string }, []>("SELECT state FROM action_reservations ORDER BY rowid")
    .all()
    .map((action) => action.state),
});

/** Makes the unresolved action claimable for its next reconciliation read. */
const elapseReconciliationQuiescence = (database: ParangDatabase): void => {
  database.sqlite.exec(
    "UPDATE action_reservations SET updated_at = '2000-01-01T00:00:00.000Z' WHERE state IN ('AMBIGUOUS','RECONCILING')",
  );
};

test("paused repository reconciles an ambiguous landed publication without another POST", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const requestedAt = "2026-09-03T00:00:00.000Z";
    const harness = await unresolvedPostHarness(repositories, requestedAt);
    await admitHeadFirstAssignedJob(repositories, harness.control, requestedAt);
    expect(await harness.workerPass()).toBeTrue();
    const ambiguous = unresolvedPostState(database);
    expect(ambiguous.actions).toEqual(["AMBIGUOUS"]);
    const identity = database.sqlite
      .query("SELECT identity_digest, action_key, marker FROM review_publication_intents")
      .get();
    expect(repositories.setRepositoryManaged(repository.id, false, 0)).toMatchObject({ kind: "updated" });
    harness.live.remoteReviews = [
      {
        id: 456,
        body: harness.postedBodies[0],
        user: { id: 101, login: "reviewer" },
        state: "APPROVED",
        commit_id: headSha,
        submitted_at: "2026-09-03T00:20:00.000Z",
      },
    ];
    elapseReconciliationQuiescence(database);
    await harness.controlPass();
    expect(harness.counts).toMatchObject({ launches: 1, posts: 1, reconciliationReads: 1 });
    expect(unresolvedPostState(database)).toEqual({
      jobs: [
        {
          state: "COMPLETED",
          completion_code: "completed_publication",
          evidence_epoch: ambiguous.jobs[0]!.evidence_epoch,
        },
      ],
      actions: ["CONFIRMED"],
    });
    expect(
      database.sqlite.query("SELECT identity_digest, action_key, marker FROM review_publication_intents").get(),
    ).toEqual(identity);
    await harness.controlPass();
    expect(await harness.workerPass()).toBeFalse();
    expect(harness.counts).toMatchObject({ launches: 1, posts: 1 });
  } finally {
    database.close();
  }
});

test.each([
  "MATCH",
  "ABSENT",
] as const)("#73: a changed-CI successor waits for an unresolved prior POST and resumes after %s", async (settlement) => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const requestedAt = "2026-09-03T00:00:00.000Z";
    const configured = { ...repository, requirePassedCi: true };
    const harness = await unresolvedPostHarness(repositories, requestedAt);
    harness.live.checks = ciRollupChecks("SUCCESS", [
      { name: "CI", state: "success", bucket: "pass", link: null, running: false },
    ]);
    await admitHeadFirstAssignedJob(repositories, harness.control, requestedAt, configured);

    // The POST outcome is lost: the action is ambiguous and reconciliation owns it.
    expect(await harness.workerPass()).toBeTrue();
    const ambiguous = unresolvedPostState(database);
    expect(ambiguous).toEqual({
      jobs: [{ state: "CANCELLED", completion_code: "publication_ambiguous", evidence_epoch: expect.any(String) }],
      actions: ["AMBIGUOUS"],
    });
    expect(harness.counts).toMatchObject({ launches: 1, posts: 1 });
    const readsAfterFirstRun = harness.counts.workerReads;

    // A check changes state, so the CI authorization fingerprint changes while
    // the prior POST is still unresolved. Repeated control passes observe it.
    harness.live.checks = ciRollupChecks("SUCCESS", [
      { name: "lint", state: "SUCCESS", bucket: "pass", link: null, running: false },
    ]);
    await harness.controlPass();
    await harness.controlPass();
    expect(harness.counts.reconciliationReads).toBe(1);

    // No successor is admitted or run: no second analysis, no second
    // reservation, and no worker pass that only re-reads GitHub to be denied.
    expect(unresolvedPostState(database)).toEqual(ambiguous);
    for (let poll = 0; poll < 3; poll += 1) expect(await harness.workerPass()).toBeFalse();
    expect(unresolvedPostState(database)).toEqual(ambiguous);
    expect(harness.counts).toMatchObject({ launches: 1, posts: 1, workerReads: readsAfterFirstRun });

    harness.live.failPost = false;
    elapseReconciliationQuiescence(database);
    if (settlement === "MATCH") {
      harness.live.remoteReviews = [
        {
          id: 456,
          body: harness.postedBodies[0],
          user: { id: 101, login: "reviewer" },
          state: "APPROVED",
          commit_id: headSha,
          submitted_at: "2026-09-03T00:20:00.000Z",
        },
      ];
      // Reconciliation proves the first POST landed; the same control pass then
      // re-observes the changed CI, which must not buy a second review.
      await harness.controlPass();
      await harness.controlPass();
      expect(unresolvedPostState(database)).toEqual({
        jobs: [
          {
            state: "COMPLETED",
            completion_code: "completed_publication",
            evidence_epoch: ambiguous.jobs[0]!.evidence_epoch,
          },
        ],
        actions: ["CONFIRMED"],
      });
      expect(await harness.workerPass()).toBeFalse();
      expect(harness.counts).toMatchObject({ launches: 1, posts: 1 });
      return;
    }

    // The second absence observation proves the first POST never landed. The
    // same control pass re-applies the pending CI observation, so the waiting
    // successor is admitted by ordinary admission and nothing stays stuck.
    await harness.controlPass();
    const admitted = unresolvedPostState(database);
    expect(admitted).toEqual({
      jobs: [{ state: "QUEUED", completion_code: null, evidence_epoch: expect.any(String) }],
      actions: ["ABSENT"],
    });
    expect(admitted.jobs[0]!.evidence_epoch).not.toBe(ambiguous.jobs[0]!.evidence_epoch);
    expect(await harness.workerPass()).toBeTrue();
    expect(unresolvedPostState(database)).toEqual({
      jobs: [
        {
          state: "COMPLETED",
          completion_code: "completed_publication",
          evidence_epoch: admitted.jobs[0]!.evidence_epoch,
        },
      ],
      actions: ["ABSENT", "CONFIRMED"],
    });
    // One landed review: the absent POST plus exactly one successor POST.
    expect(harness.counts).toMatchObject({ launches: 2, posts: 2 });
    await harness.controlPass();
    expect(await harness.workerPass()).toBeFalse();
    expect(harness.counts).toMatchObject({ launches: 2, posts: 2 });
  } finally {
    database.close();
  }
});

test("#73: a description-edit successor is not run while the prior POST is unresolved", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const requestedAt = "2026-09-03T00:00:00.000Z";
    const harness = await unresolvedPostHarness(repositories, requestedAt);
    await admitHeadFirstAssignedJob(repositories, harness.control, requestedAt);
    expect(await harness.workerPass()).toBeTrue();
    const ambiguous = unresolvedPostState(database);
    expect(ambiguous.actions).toEqual(["AMBIGUOUS"]);
    const readsAfterFirstRun = harness.counts.workerReads;

    // An authenticated description edit is a different review identity and is
    // admitted outside CI admission, while the old POST is still unresolved.
    harness.live.title = "Edited review fixture";
    const edited = await harness.control.refreshCi(repository, 7, headSha);
    if (!edited?.baseSha || !edited.reviewConfigId || !edited.observedDescriptionDigest || !edited.projectionDigest)
      throw new Error("expected a sealed edited observation");
    expect(
      repositories.reconcileAutomaticDescriptionEdit({
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha,
        baseSha: edited.baseSha,
        reviewConfigId: edited.reviewConfigId,
        ...(edited.policyDigest === undefined ? {} : { policyDigest: edited.policyDigest }),
        requestAuthority: "assignment",
        requestEpoch: requestedAt,
        ...(edited.ciFingerprint === undefined ? {} : { ciFingerprint: edited.ciFingerprint }),
        status: edited.status,
        observedDescriptionDigest: edited.observedDescriptionDigest,
        projectionDigest: edited.projectionDigest,
        ...(edited.intentProjection === undefined ? {} : { projection: edited.intentProjection }),
      }).outcome,
    ).toBe("requeued");
    const waiting = unresolvedPostState(database);
    expect(waiting).toEqual({
      jobs: [{ state: "QUEUED", completion_code: null, evidence_epoch: expect.any(String) }],
      actions: ["AMBIGUOUS"],
    });

    // The queued successor is not claimable: no analysis, no second
    // reservation, and no one-second defer loop against the closed fence.
    for (let poll = 0; poll < 3; poll += 1) expect(await harness.workerPass()).toBeFalse();
    await harness.controlPass();
    expect(await harness.workerPass()).toBeFalse();
    expect(unresolvedPostState(database)).toEqual(waiting);
    expect(harness.counts).toMatchObject({ launches: 1, posts: 1, workerReads: readsAfterFirstRun });

    // Once the first POST is proven absent the waiting successor runs once.
    harness.live.failPost = false;
    elapseReconciliationQuiescence(database);
    await harness.controlPass();
    expect(unresolvedPostState(database).actions).toEqual(["ABSENT"]);
    expect(await harness.workerPass()).toBeTrue();
    expect(unresolvedPostState(database)).toEqual({
      jobs: [{ state: "COMPLETED", completion_code: "completed_publication", evidence_epoch: expect.any(String) }],
      actions: ["ABSENT", "CONFIRMED"],
    });
    expect(harness.counts).toMatchObject({ launches: 2, posts: 2 });
    expect(await harness.workerPass()).toBeFalse();
  } finally {
    database.close();
  }
});

test("a worker shutdown during the checkout's git fetch stops the fetch and requeues the review", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-fetch-shutdown-"));
  const databasePath = join(root, "parang.sqlite");
  const database = new ParangDatabase(databasePath);
  const release = await acquireNativeFileLock(databasePath, 0);
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository({ ...repository, githubHost: "github.com" });
    const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
    repositories.insertOrGetReviewDescriptionSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      baseSha,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      projection: description.projection,
    });
    let fetchStarted = false;
    // A fetch of a large repository: it takes far longer than the 90 seconds a shutdown is given.
    const runner = createSupervisedCommandRunner(release.fd, (request) => {
      if (request.command !== "git" || request.args[0] !== "fetch") return request;
      fetchStarted = true;
      return { ...request, command: "sleep", args: ["30"] };
    });
    const runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} } },
      repositories,
      runner,
      executionDatabasePath: databasePath,
      environment: {
        PARANG_GITHUB_USER_TOKEN: "github-token",
        PARANG_WORKSPACE_ROOT: join(root, "workspaces"),
        PARANG_GJC_AGENT_DIR: join(root, "agent"),
      },
      seams: {
        gateway: nativeGateway({
          verifyUser: async () => ({ login: "reviewer" }),
          getPullRequest: async () => pullRequest,
          getCoherentPullRequestObservation: async () => ({
            pullRequest,
            checks: ciRollupChecks(null, []),
            description,
          }),
          getPullRequestReviews: async () => [],
        } as unknown as GhGateway),
        runReviewSession: async () => {
          throw new Error("the review must not reach its analysis");
        },
      },
    });
    repositories.recordCiSnapshot(repository.id, 7, headSha, "PASSED");
    const queued = repositories.enqueueReviewForPassedHead(
      repository.id,
      7,
      headSha,
      { ...reviewJob(description), requestEpoch: new Date().toISOString() },
      undefined,
      true,
      0,
      "manual",
    );
    if (queued === null) throw new Error("expected a queued review");
    const work = runOneReview(repositories, runtime.executeReview);
    const deadline = Date.now() + 10_000;
    while (!fetchStarted && Date.now() < deadline) await Bun.sleep(5);
    expect(fetchStarted).toBeTrue();
    await Bun.sleep(100);
    const stoppedAt = Date.now();
    await runtime.stopReviewRuntime!();
    expect(await work).toBeTrue();
    expect(Date.now() - stoppedAt).toBeLessThan(5_000);
    expect(database.sqlite.query("SELECT state, completion_code FROM review_jobs WHERE id = ?").get(queued.id)).toEqual(
      { state: "QUEUED", completion_code: null },
    );
    // The interrupted run is in the history as cancelled; it is not an attempt.
    expect(
      database.sqlite.query("SELECT state, outcome_code FROM review_runs WHERE job_id = ?").all(queued.id),
    ).toEqual([{ state: "CANCELLED", outcome_code: "claim_cancelled" }]);
  } finally {
    release();
    database.close();
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);

for (const failure of ["fetch", "exit"] as const)
  test(`each automatic re-run of a ${failure === "fetch" ? "failed checkout fetch" : "failed review process"} gets its own checkout custody`, async () => {
    const root = await mkdtemp(join(tmpdir(), "parang-retry-custody-"));
    const databasePath = join(root, "parang.sqlite");
    const database = new ParangDatabase(databasePath);
    const release = await acquireNativeFileLock(databasePath, 0);
    try {
      const repositories = new Repositories(database);
      markLocalReady(repositories);
      repositories.upsertRepository({ ...repository, githubHost: "github.com" });
      const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
      repositories.insertOrGetReviewDescriptionSnapshot({
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha,
        baseSha,
        observedDescriptionDigest: description.observedDescriptionDigest,
        projectionDigest: description.projection.projectionDigest,
        projection: description.projection,
      });
      // git runs for real in each checkout, except that a fetch either fails (as when GitHub cannot be
      // reached) or is skipped, and the exact commits the fixture names resolve to themselves.
      const runner = createSupervisedCommandRunner(release.fd, (request) => {
        if (request.command !== "git") return request;
        const [subcommand, ...rest] = request.args;
        if (subcommand === "fetch") return { ...request, command: failure === "fetch" ? "false" : "true", args: [] };
        if (subcommand === "checkout") return { ...request, command: "true", args: [] };
        if (subcommand === "merge-base") return { ...request, command: "echo", args: [baseSha] };
        if (subcommand === "rev-parse") {
          const revision = rest.at(-1)!.replace(/\^\{commit\}$/, "");
          return { ...request, command: "echo", args: [revision === "HEAD" ? headSha : revision] };
        }
        return request;
      });
      const launches: string[] = [];
      const runtime = await createProductionReviewWorkerRuntime({
        config: { providers: { github: {} } },
        repositories,
        runner,
        executionDatabasePath: databasePath,
        environment: {
          PARANG_GITHUB_USER_TOKEN: "github-token",
          PARANG_WORKSPACE_ROOT: join(root, "workspaces"),
          PARANG_GJC_AGENT_DIR: join(root, "agent"),
        },
        seams: {
          gateway: nativeGateway({
            verifyUser: async () => ({ login: "reviewer" }),
            getPullRequest: async () => pullRequest,
            getCoherentPullRequestObservation: async () => ({
              pullRequest,
              checks: ciRollupChecks(null, []),
              description,
            }),
            getPullRequestReviews: async () => [],
          } as unknown as GhGateway),
          runReviewSession: async ({ cwd }) => {
            launches.push(cwd);
            throw new GjcReviewSessionExitError("GJC review session exited with code 1: {}");
          },
        },
      });
      await mkdir(join(root, "workspaces"), { recursive: true });
      repositories.recordCiSnapshot(repository.id, 7, headSha, "PASSED");
      const queued = repositories.enqueueReviewForPassedHead(
        repository.id,
        7,
        headSha,
        { ...reviewJob(description), requestEpoch: new Date().toISOString() },
        undefined,
        true,
        0,
        "manual",
      );
      if (queued === null) throw new Error("expected a queued review");
      const code = failure === "fetch" ? "github_unavailable" : "review_analysis_failed";
      const states: unknown[] = [];
      for (let run = 0; run < 3; run += 1) {
        database.sqlite.exec("UPDATE review_jobs SET retry_not_before = NULL WHERE state = 'QUEUED'");
        expect(await runOneReview(repositories, runtime.executeReview)).toBeTrue();
        states.push(
          database.sqlite.query("SELECT state, completion_code FROM review_jobs WHERE id = ?").get(queued.id),
        );
      }
      expect(states).toEqual([
        { state: "QUEUED", completion_code: code },
        { state: "QUEUED", completion_code: code },
        { state: "FAILED", completion_code: code },
      ]);
      const claims = database.sqlite
        .query<{ id: string }, [string]>("SELECT id FROM review_runs WHERE job_id = ? ORDER BY attempt")
        .all(queued.id)
        .map((run) => run.id);
      const custody = database.sqlite
        .query<{ checkout_name: string; claim_token: string; state: string }, []>(
          "SELECT checkout_name, claim_token, state FROM controller_worktree_custody_v1 ORDER BY created_at",
        )
        .all();
      // One checkout per claim, each named for it and none left held.
      expect(custody.map((row) => row.claim_token).sort()).toEqual([...claims].sort());
      expect(new Set(custody.map((row) => row.checkout_name)).size).toBe(3);
      for (const row of custody) {
        expect(row.checkout_name).toBe(
          controllerWorktreeName({
            repository: { owner: repository.owner, name: repository.name },
            pullRequestNumber: 7,
            attemptId: row.claim_token,
          }),
        );
        expect(["RESERVED", "MATERIALIZING", "MATERIALIZED"]).not.toContain(row.state);
      }
      expect(launches).toHaveLength(failure === "fetch" ? 0 : 3);
      expect(new Set(launches).size).toBe(launches.length);
    } finally {
      release();
      database.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 60_000);

for (const failure of ["init", "marker"] as const)
  test(`a checkout left without its marker (${failure === "init" ? "failed git init" : "marker replaced during checkout"}) is named once and settled by hand after the review`, async () => {
    const root = await mkdtemp(join(tmpdir(), "parang-kept-checkout-"));
    const databasePath = join(root, "parang.sqlite");
    const database = new ParangDatabase(databasePath);
    const release = await acquireNativeFileLock(databasePath, 0);
    const logged = spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const repositories = new Repositories(database);
      markLocalReady(repositories);
      repositories.upsertRepository({ ...repository, githubHost: "github.com" });
      const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
      repositories.insertOrGetReviewDescriptionSnapshot({
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha,
        baseSha,
        observedDescriptionDigest: description.observedDescriptionDigest,
        projectionDigest: description.projection.projectionDigest,
        projection: description.projection,
      });
      // Something replaces the custody marker in the new checkout; git init then fails, or the
      // checkout completes (its fetch skipped and the fixture's commits resolving to themselves).
      const runner = createSupervisedCommandRunner(release.fd, (request) => {
        if (request.command !== "git") return request;
        const [subcommand, ...rest] = request.args;
        if (subcommand === (failure === "init" ? "init" : "fetch"))
          fs.writeFileSync(join(request.cwd!, ".git", controllerWorktreeMarkerName), "replaced\n");
        if (subcommand === "init" && failure === "init") return { ...request, command: "false", args: [] };
        if (subcommand === "fetch" || subcommand === "checkout") return { ...request, command: "true", args: [] };
        if (subcommand === "merge-base") return { ...request, command: "echo", args: [baseSha] };
        if (subcommand === "rev-parse") {
          const revision = rest.at(-1)!.replace(/\^\{commit\}$/, "");
          return { ...request, command: "echo", args: [revision === "HEAD" ? headSha : revision] };
        }
        return request;
      });
      const runtime = await createProductionReviewWorkerRuntime({
        config: { providers: { github: {} } },
        repositories,
        runner,
        executionDatabasePath: databasePath,
        environment: {
          PARANG_GITHUB_USER_TOKEN: "github-token",
          PARANG_WORKSPACE_ROOT: join(root, "workspaces"),
          PARANG_GJC_AGENT_DIR: join(root, "agent"),
        },
        seams: {
          gateway: nativeGateway({
            verifyUser: async () => ({ login: "reviewer" }),
            getPullRequest: async () => pullRequest,
            getCoherentPullRequestObservation: async () => ({
              pullRequest,
              checks: ciRollupChecks(null, []),
              description,
            }),
            getPullRequestReviews: async () => [],
          } as unknown as GhGateway),
          runReviewSession: async () => {
            throw new Error("the review must not reach its analysis");
          },
        },
      });
      repositories.recordCiSnapshot(repository.id, 7, headSha, "PASSED");
      const queued = repositories.enqueueReviewForPassedHead(
        repository.id,
        7,
        headSha,
        { ...reviewJob(description), requestEpoch: new Date().toISOString() },
        undefined,
        true,
        0,
        "manual",
      );
      if (queued === null) throw new Error("expected a queued review");
      await expect(runOneReview(repositories, runtime.executeReview)).rejects.toThrow(
        failure === "init" ? "git init failed" : "controller worktree custody materialization was lost",
      );
      expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id = ?").get(queued.id)).not.toEqual({
        state: "RUNNING",
      });
      const custody = database.sqlite
        .query<{ workspace_root: string; checkout_name: string; state: string }, []>(
          "SELECT workspace_root, checkout_name, state FROM controller_worktree_custody_v1",
        )
        .all();
      expect(custody).toHaveLength(1);
      const { workspace_root: workspaceRoot, checkout_name: checkoutName } = custody[0]!;
      expect(custody[0]!.state).toBe("QUARANTINED");
      const kept = logged.mock.calls
        .map(([line]) => JSON.parse(String(line)))
        .filter((entry) => entry.message === "controller worktree kept after a failed checkout");
      expect(kept).toEqual([
        {
          timestamp: expect.any(String),
          level: "warn",
          message: "controller worktree kept after a failed checkout",
          fields: {
            component: "review-worker",
            checkoutName,
            release: "parang worktree release <checkout-name> once the review ends",
          },
        },
      ]);

      // Listed without a restart once the review ended; a failed checkout has no exact marker, so
      // release refuses and keeps the tree.
      const controllerWorktrees = repositories.controllerWorktrees;
      expect(controllerWorktrees.listHeldForOperator(workspaceRoot).map((held) => held.reason)).toEqual([
        "materialization_failed",
      ]);
      const checkout = join(workspaceRoot, checkoutName);
      expect(await releaseHeldControllerWorktree({ workspaceRoot, custody: controllerWorktrees, checkoutName })).toBe(
        "refused",
      );
      expect(fs.existsSync(checkout)).toBeTrue();
      expect(controllerWorktrees.listHeldForOperator(workspaceRoot).map((held) => held.reason)).toEqual(["preserved"]);

      // The operator removes it by hand; releasing again settles the record.
      await rm(checkout, { recursive: true, force: true });
      expect(await releaseHeldControllerWorktree({ workspaceRoot, custody: controllerWorktrees, checkoutName })).toBe(
        "gone",
      );
      expect(
        database.sqlite
          .query("SELECT state FROM controller_worktree_custody_v1 WHERE checkout_name = ?")
          .get(checkoutName),
      ).toEqual({ state: "RECLAIMED" });
      expect(controllerWorktrees.listHeldForOperator(workspaceRoot)).toEqual([]);
    } finally {
      logged.mockRestore();
      release();
      database.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 60_000);

test("a review process that refuses its configuration fails at once instead of running again", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-config-refusal-"));
  const databasePath = join(root, "parang.sqlite");
  const database = new ParangDatabase(databasePath);
  const release = await acquireNativeFileLock(databasePath, 0);
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    repositories.upsertRepository({ ...repository, githubHost: "github.com" });
    const description = createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
    repositories.insertOrGetReviewDescriptionSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      baseSha,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      projection: description.projection,
    });
    // git runs for real in each checkout, except that a fetch either fails (as when GitHub cannot be
    // reached) or is skipped, and the exact commits the fixture names resolve to themselves.
    const runner = createSupervisedCommandRunner(release.fd, (request) => {
      if (request.command !== "git") return request;
      const [subcommand, ...rest] = request.args;
      if (subcommand === "fetch") return { ...request, command: "true", args: [] };
      if (subcommand === "checkout") return { ...request, command: "true", args: [] };
      if (subcommand === "merge-base") return { ...request, command: "echo", args: [baseSha] };
      if (subcommand === "rev-parse") {
        const revision = rest.at(-1)!.replace(/\^\{commit\}$/, "");
        return { ...request, command: "echo", args: [revision === "HEAD" ? headSha : revision] };
      }
      return request;
    });
    const launches: string[] = [];
    const runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} } },
      repositories,
      runner,
      executionDatabasePath: databasePath,
      environment: {
        PARANG_GITHUB_USER_TOKEN: "github-token",
        PARANG_WORKSPACE_ROOT: join(root, "workspaces"),
        PARANG_GJC_AGENT_DIR: join(root, "agent"),
      },
      seams: {
        gateway: nativeGateway({
          verifyUser: async () => ({ login: "reviewer" }),
          getPullRequest: async () => pullRequest,
          getCoherentPullRequestObservation: async () => ({
            pullRequest,
            checks: ciRollupChecks(null, []),
            description,
          }),
          getPullRequestReviews: async () => [],
        } as unknown as GhGateway),
        runReviewSession: async ({ cwd }) => {
          launches.push(cwd);
          throw new GjcReviewSessionConfigError("GJC review session exited with code 78: {}");
        },
      },
    });
    await mkdir(join(root, "workspaces"), { recursive: true });
    repositories.recordCiSnapshot(repository.id, 7, headSha, "PASSED");
    const queued = repositories.enqueueReviewForPassedHead(
      repository.id,
      7,
      headSha,
      { ...reviewJob(description), requestEpoch: new Date().toISOString() },
      undefined,
      true,
      0,
      "manual",
    );
    if (queued === null) throw new Error("expected a queued review");
    database.sqlite.exec("UPDATE review_jobs SET retry_not_before = NULL WHERE state = 'QUEUED'");
    await expect(runOneReview(repositories, runtime.executeReview)).rejects.toThrow("exited with code 78");
    expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id = ?").get(queued.id)).toEqual({
      state: "FAILED",
    });
    expect(launches).toHaveLength(1);
  } finally {
    release();
    database.close();
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);

for (const scenario of [
  "accepted",
  "denied",
  "superseded",
  "capture unavailable",
  "retained assignment",
  "assignment stale",
] as const)
  test(`deferred synchronize head read preserves display authority when ${scenario}`, async () => {
    const database = new ParangDatabase(":memory:");
    const reached = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    try {
      const repositories = new Repositories(database);
      markLocalReady(repositories);
      const configured = { ...repository, requirePassedCi: true, githubHost: "github.com", useWebhook: true };
      repositories.upsertRepository(configured);
      const requestedAt = new Date().toISOString();
      repositories.upsertReviewRequest({
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha,
        source: "poll",
        requestAuthority: "assignment",
        requestedAt,
        requestEpoch: requestedAt,
      });
      repositories.recordCiSnapshot(repository.id, 7, headSha, "FAILED", undefined, false, undefined, {
        ...configured,
        displayCiObservedAt: new Date().toISOString(),
      });
      const generation = repositories.captureDashboardHeadRead(repository.id, 7);
      expect(repositories.commitDashboardHeadRead(repository.id, 7, generation, headSha)).toBeTrue();
      const card = () => repositories.dashboardStatus().cards.find((item) => item.pullRequestNumber === 7);
      expect(card()).toMatchObject({ kind: "CI_BLOCKED", headSha });
      const row = () =>
        database.sqlite
          .query("SELECT * FROM dashboard_current_heads WHERE repository_id = ? AND pull_request_number = 7")
          .get(repository.id);
      const before = row();
      if (scenario === "capture unavailable")
        spyOn(repositories, "captureDeferredDashboardHeadRead").mockReturnValue(undefined);
      const assigned = scenario === "retained assignment" || scenario === "assignment stale";
      let reads = 0;
      const gateway = nativeGateway({
        verifyUser: async () => ({ login: "reviewer" }),
        listOpenPullRequests: async () =>
          assigned ? [{ number: 7, headSha, baseSha, requestedReviewers: ["reviewer"] }] : [],
        getPullRequestReviewRequests: async () => [{ login: "reviewer", requestedAt }],
        getPullRequestReviews: async () => [],
        getPullRequest: async () => {
          if (assigned && ++reads === 1) return { ...pullRequest, requestedReviewers: ["reviewer"] };
          reached.resolve();
          await release.promise;
          return { ...pullRequest, headRefOid: "b".repeat(40) };
        },
      } as unknown as GhGateway);
      const control = await createProductionControlRuntime({
        config: { providers: { github: {} } },
        repositories,
        environment: { PARANG_GITHUB_USER_TOKEN: "token" },
        seams: { gateway },
      });
      const handler = dispatchDaemonWebhook(repositories, control, {
        deliveryId: `deferred-head-${scenario}`,
        event: "pull_request",
        payload: {
          action: "synchronize",
          number: 7,
          repository: { full_name: "acme/widget", html_url: "https://github.com/acme/widget" },
          pull_request: { number: 7, head: { sha: headSha }, base: { sha: baseSha } },
        },
      } as never);
      await reached.promise;
      expect(row()).toEqual(before);
      if (scenario === "denied")
        database.sqlite
          .query("UPDATE webhook_deliveries SET claim_token = ? WHERE delivery_id = ?")
          .run("successor", `deferred-head-${scenario}`);
      if (scenario === "assignment stale") repositories.advanceAssignmentMutationGeneration(repository.id, 7);
      if (scenario === "superseded") {
        const newer = repositories.captureDashboardHeadRead(repository.id, 7);
        expect(repositories.commitDashboardHeadRead(repository.id, 7, newer, headSha)).toBeTrue();
      }
      const priorSettlement = row();
      const requestBefore = repositories.listOpenReviewRequests(repository.id);
      const ciBefore = database.sqlite.query("SELECT * FROM ci_snapshots").all();
      const jobsBefore = database.sqlite.query("SELECT * FROM review_jobs").all();
      release.resolve();
      if (scenario === "denied") await expect(handler).rejects.toThrow();
      else await handler;
      if (scenario === "accepted" || assigned) {
        expect(row()).toMatchObject({ head_sha: headSha, confirmed_at: null });
        expect(card()?.kind).not.toBe("CI_BLOCKED");
        expect(database.sqlite.query("SELECT * FROM ci_snapshots").all()).toEqual(ciBefore);
        expect(database.sqlite.query("SELECT * FROM review_jobs").all()).toEqual(jobsBefore);
        if (scenario === "assignment stale")
          expect(repositories.listOpenReviewRequests(repository.id)).toEqual(requestBefore);
        expect(
          database.sqlite
            .query("SELECT state FROM webhook_deliveries WHERE delivery_id = ?")
            .get(`deferred-head-${scenario}`),
        ).toEqual({ state: "PROCESSED" });
      } else {
        expect(row()).toEqual(priorSettlement);
        expect(card()).toMatchObject({ kind: "CI_BLOCKED", headSha });
      }
    } finally {
      release.resolve();
      database.close();
    }
  });

for (const cold of [true, false])
  test(
    cold
      ? "accepted webhook drift fences an older unconfirmed ordinary read"
      : "failed provisional webhook head cannot supersede an earlier differing ordinary read",
    async () => {
      const database = new ParangDatabase(":memory:");
      const ordinaryStarted = Promise.withResolvers<void>();
      const releaseOrdinary = Promise.withResolvers<void>();
      let ordinary: Promise<void> | undefined;
      try {
        const repositories = new Repositories(database);
        markLocalReady(repositories);
        const configured = { ...repository, requirePassedCi: true, githubHost: "github.com", useWebhook: true };
        repositories.upsertRepository(configured);
        const requestedAt = new Date().toISOString();
        repositories.upsertReviewRequest({
          repositoryId: repository.id,
          pullRequestNumber: 7,
          headSha,
          source: "poll",
          requestAuthority: "assignment",
          requestedAt,
          requestEpoch: requestedAt,
        });
        repositories.recordCiSnapshot(repository.id, 7, headSha, "FAILED", undefined, false, undefined, {
          ...configured,
          displayCiObservedAt: new Date().toISOString(),
        });
        if (!cold) {
          const generation = repositories.captureDashboardHeadRead(repository.id, 7);
          expect(repositories.commitDashboardHeadRead(repository.id, 7, generation, headSha)).toBeTrue();
        }
        const card = () => repositories.dashboardStatus().cards.find((item) => item.pullRequestNumber === 7);
        if (cold) expect(card()?.kind).not.toBe("CI_BLOCKED");
        else expect(card()).toMatchObject({ kind: "CI_BLOCKED", headSha });
        const ciBefore = database.sqlite.query("SELECT * FROM ci_snapshots").all();
        const jobsBefore = database.sqlite.query("SELECT * FROM review_jobs").all();
        const requestsBefore = repositories.listOpenReviewRequests(repository.id);
        let reads = 0;
        const gateway = nativeGateway({
          verifyUser: async () => ({ login: "reviewer" }),
          listOpenPullRequests: async () => [],
          getPullRequest: async () => {
            if (++reads === 1) {
              ordinaryStarted.resolve();
              await releaseOrdinary.promise;
              return cold ? pullRequest : { ...pullRequest, headRefOid: "e".repeat(40) };
            }
            return cold ? { ...pullRequest, headRefOid: "e".repeat(40) } : pullRequest;
          },
          getCoherentPullRequestObservation: async () => {
            throw new Error("coherent read failed before head");
          },
        } as unknown as GhGateway);
        const control = await createProductionControlRuntime({
          config: { providers: { github: {} } },
          repositories,
          environment: { PARANG_GITHUB_USER_TOKEN: "token" },
          seams: { gateway },
        });
        const authority = repositories.captureWaitingMergeabilityAuthority(repository.id, 7, headSha);
        if (!authority) throw new Error("expected waiting display authority");
        ordinary = control.refreshWaitingMergeability!(configured, authority);
        await ordinaryStarted.promise;
        const delivery = dispatchDaemonWebhook(repositories, control, {
          deliveryId: "failed-provisional-head",
          event: "pull_request",
          payload: {
            action: "synchronize",
            number: 7,
            repository: { full_name: "acme/widget", html_url: "https://github.com/acme/widget" },
            pull_request: { number: 7, head: { sha: headSha }, base: { sha: baseSha } },
          },
        } as never);
        if (cold) await delivery;
        else await expect(delivery).rejects.toThrow("coherent read failed before head");
        expect(reads).toBe(2);
        expect(database.sqlite.query("SELECT * FROM ci_snapshots").all()).toEqual(ciBefore);
        expect(database.sqlite.query("SELECT * FROM review_jobs").all()).toEqual(jobsBefore);
        expect(repositories.listOpenReviewRequests(repository.id)).toEqual(requestsBefore);
        releaseOrdinary.resolve();
        await ordinary;
        expect(card()?.kind).not.toBe("CI_BLOCKED");
        // A failed same-head preflight allows ordinary H2; accepted drift fences ordinary H1.
        expect(
          database.sqlite
            .query(
              "SELECT head_sha FROM dashboard_current_heads WHERE repository_id = ? AND pull_request_number = 7 AND confirmed_at IS NOT NULL AND committed_generation = generation",
            )
            .get(repository.id),
        ).toEqual(cold ? null : { head_sha: "e".repeat(40) });
        expect(database.sqlite.query("SELECT * FROM ci_snapshots").all()).toEqual(ciBefore);
        expect(database.sqlite.query("SELECT * FROM review_jobs").all()).toEqual(jobsBefore);
        expect(repositories.listOpenReviewRequests(repository.id)).toEqual(requestsBefore);
      } finally {
        releaseOrdinary.resolve();
        if (ordinary) await ordinary.catch(() => {});
        database.close();
      }
    },
  );

for (const source of ["coherent", "checks"] as const)
  test(`cold ordinary head is fenced by nested webhook ${source} drift`, async () => {
    const database = new ParangDatabase(":memory:");
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let ordinary: Promise<void> | undefined;
    try {
      const repositories = new Repositories(database);
      markLocalReady(repositories);
      const configured = { ...repository, requirePassedCi: true, githubHost: "github.com", useWebhook: true };
      repositories.upsertRepository(configured);
      const requestedAt = new Date().toISOString();
      repositories.upsertReviewRequest({
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha,
        source: "poll",
        requestAuthority: "assignment",
        requestedAt,
        requestEpoch: requestedAt,
      });
      repositories.recordCiSnapshot(repository.id, 7, headSha, "FAILED", undefined, false, undefined, {
        ...configured,
        displayCiObservedAt: requestedAt,
      });
      const ciBefore = database.sqlite.query("SELECT * FROM ci_snapshots").all();
      const jobsBefore = database.sqlite.query("SELECT * FROM review_jobs").all();
      const requestsBefore = repositories.listOpenReviewRequests(repository.id);
      let reads = 0;
      const gateway = nativeGateway({
        verifyUser: async () => ({ login: "reviewer" }),
        listOpenPullRequests: async () => [],
        getPullRequest: async () => {
          if (++reads === 1) {
            started.resolve();
            await release.promise;
          }
          return pullRequest;
        },
        getPullRequestChecks: (async (_pr, _expected, onHeadRead) => {
          onHeadRead?.("e".repeat(40));
          throw new Error("nested head drift");
        }) satisfies GhGateway["getPullRequestChecks"],
        getCoherentPullRequestObservation: (async (pr, expected, observe, _base, onHeadRead) => {
          onHeadRead?.(headSha);
          if (source === "checks") await observe(pr, expected);
          else onHeadRead?.("e".repeat(40));
          throw new Error("nested head drift");
        }) satisfies NonNullable<GhGateway["getCoherentPullRequestObservation"]>,
      } as unknown as GhGateway);
      const control = await createProductionControlRuntime({
        config: { providers: { github: {} } },
        repositories,
        environment: { PARANG_GITHUB_USER_TOKEN: "token" },
        seams: { gateway },
      });
      const authority = repositories.captureWaitingMergeabilityAuthority(repository.id, 7, headSha);
      if (!authority) throw new Error("expected waiting display authority");
      ordinary = control.refreshWaitingMergeability!(configured, authority);
      await started.promise;
      await expect(
        dispatchDaemonWebhook(repositories, control, {
          deliveryId: `nested-drift-${source}`,
          event: "pull_request",
          payload: {
            action: "synchronize",
            number: 7,
            repository: { full_name: "acme/widget", html_url: "https://github.com/acme/widget" },
            pull_request: { number: 7, head: { sha: headSha }, base: { sha: baseSha } },
          },
        } as never),
      ).rejects.toThrow("nested head drift");
      release.resolve();
      await ordinary;
      expect(
        database.sqlite
          .query(
            "SELECT 1 FROM dashboard_current_heads WHERE repository_id=? AND pull_request_number=7 AND confirmed_at IS NOT NULL AND committed_generation=generation AND head_sha=?",
          )
          .get(repository.id, headSha),
      ).toBeNull();
      expect(repositories.dashboardStatus().cards.find((item) => item.pullRequestNumber === 7)?.kind).not.toBe(
        "CI_BLOCKED",
      );
      expect(database.sqlite.query("SELECT * FROM ci_snapshots").all()).toEqual(ciBefore);
      expect(database.sqlite.query("SELECT * FROM review_jobs").all()).toEqual(jobsBefore);
      expect(repositories.listOpenReviewRequests(repository.id)).toEqual(requestsBefore);
    } finally {
      release.resolve();
      if (ordinary) await ordinary.catch(() => {});
      database.close();
    }
  });

test("edited assignment revalidation revokes a confirmed head after authenticated drift", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const configured = { ...repository, requirePassedCi: true, githubHost: "github.com", useWebhook: true };
    repositories.upsertRepository(configured);
    const requestedAt = new Date().toISOString();
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestAuthority: "assignment",
      requestedAt,
      requestEpoch: requestedAt,
    });
    repositories.recordCiSnapshot(repository.id, 7, headSha, "FAILED", undefined, false, undefined, {
      ...configured,
      displayCiObservedAt: new Date().toISOString(),
    });
    const generation = repositories.captureDashboardHeadRead(repository.id, 7);
    expect(repositories.commitDashboardHeadRead(repository.id, 7, generation, headSha)).toBeTrue();
    expect(repositories.dashboardStatus().cards.find((item) => item.pullRequestNumber === 7)).toMatchObject({
      kind: "CI_BLOCKED",
    });
    const ciBefore = database.sqlite.query("SELECT * FROM ci_snapshots").all();
    const jobsBefore = database.sqlite.query("SELECT * FROM review_jobs").all();
    const requestsBefore = repositories.listOpenReviewRequests(repository.id);
    let reads = 0;
    const gateway = nativeGateway({
      verifyUser: async () => ({ login: "reviewer" }),
      listOpenPullRequests: async () => [{ number: 7, headSha, baseSha, requestedReviewers: ["reviewer"] }],
      getPullRequestReviewRequests: async () => [{ login: "reviewer", requestedAt }],
      getPullRequestReviews: async () => [],
      getPullRequest: async () => ({
        ...pullRequest,
        requestedReviewers: ["reviewer"],
        headRefOid: ++reads === 3 ? "e".repeat(40) : headSha,
      }),
      getCoherentPullRequestObservation: async () => ({
        pullRequest,
        checks: ciRollupChecks(null, []),
        description: createDescriptionObservationV1(pullRequest),
      }),
    } as unknown as GhGateway);
    const control = await createProductionControlRuntime({
      config: { providers: { github: {} } },
      repositories,
      environment: { PARANG_GITHUB_USER_TOKEN: "token" },
      seams: { gateway },
    });
    await dispatchDaemonWebhook(repositories, control, {
      deliveryId: "edited-assignment-drift",
      event: "pull_request",
      payload: {
        action: "edited",
        number: 7,
        repository: { full_name: "acme/widget", html_url: "https://github.com/acme/widget" },
        pull_request: { number: 7, head: { sha: headSha }, base: { sha: baseSha } },
      },
    } as never);
    expect(reads).toBe(3);
    expect(repositories.dashboardStatus().cards.find((item) => item.pullRequestNumber === 7)?.kind).not.toBe(
      "CI_BLOCKED",
    );
    expect(database.sqlite.query("SELECT * FROM ci_snapshots").all()).toEqual(ciBefore);
    expect(database.sqlite.query("SELECT * FROM review_jobs").all()).toEqual(jobsBefore);
    expect(repositories.listOpenReviewRequests(repository.id)).toEqual(requestsBefore);
  } finally {
    database.close();
  }
});

test("one accepted deferred read batch settles only its latest observed head", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    markLocalReady(repositories);
    const configured = { ...repository, githubHost: "github.com" };
    repositories.upsertRepository(configured);
    const generation = repositories.captureDashboardHeadRead(repository.id, 7);
    expect(repositories.commitDashboardHeadRead(repository.id, 7, generation, headSha)).toBeTrue();
    let currentHead = headSha;
    const gateway = nativeGateway({
      verifyUser: async () => ({ login: "reviewer" }),
      getPullRequest: async () => ({ ...pullRequest, headRefOid: currentHead }),
      getCoherentPullRequestObservation: async () => ({
        pullRequest: { ...pullRequest, headRefOid: currentHead },
        checks: ciRollupChecks(null, []),
        description: createDescriptionObservationV1(pullRequest),
      }),
    } as unknown as GhGateway);
    const runtime = await createProductionControlRuntime({
      config: { providers: { github: {} } },
      repositories,
      environment: { PARANG_GITHUB_USER_TOKEN: "token" },
      seams: { gateway },
    });
    const effects: Array<() => void> = [];
    const deferEffect = (effect: () => void) => effects.push(effect);
    await runtime.refreshCi(configured, 7, headSha, false, { readOnly: true, deferEffect });
    currentHead = "b".repeat(40);
    await runtime.refreshCi(configured, 7, headSha, false, { readOnly: true, deferEffect });
    // A newer rejected claim has its own buffer and must not suppress this batch.
    const rejectedEffects: Array<() => void> = [];
    currentHead = headSha;
    await runtime.refreshCi(configured, 7, headSha, false, {
      readOnly: true,
      deferEffect: (effect) => rejectedEffects.push(effect),
    });
    expect(rejectedEffects.length).toBeGreaterThan(0);
    for (const effect of effects) effect();
    expect(
      database.sqlite
        .query("SELECT confirmed_at FROM dashboard_current_heads WHERE repository_id = ? AND pull_request_number = 7")
        .get(repository.id),
    ).toEqual({ confirmed_at: null });
  } finally {
    database.close();
  }
});

function productionCheckRun(id: number, name: string, overrides: Readonly<Record<string, unknown>> = {}) {
  return {
    __typename: "CheckRun",
    databaseId: id,
    name,
    completedAt: "2026-12-17T05:36:49Z",
    status: "COMPLETED",
    conclusion: "SUCCESS",
    detailsUrl: null,
    checkSuite: { workflowRun: null },
    ...overrides,
  };
}

function productionRollup(
  state: unknown,
  contexts: readonly unknown[],
  hasNextPage = false,
  endCursor: string | null = null,
) {
  return {
    data: {
      repository: {
        pullRequest: {
          headRefOid: headSha,
          baseRefOid: baseSha,
          commits: {
            nodes: [
              {
                commit: {
                  id: "commit-node",
                  oid: headSha,
                  statusCheckRollup: {
                    state,
                    contexts: { pageInfo: { hasNextPage, endCursor }, nodes: contexts },
                  },
                },
              },
            ],
          },
        },
      },
    },
  };
}

function productionRollupPage(
  state: unknown,
  contexts: readonly unknown[],
  hasNextPage = false,
  endCursor: string | null = null,
) {
  return {
    data: {
      node: {
        oid: headSha,
        statusCheckRollup: {
          state,
          contexts: { pageInfo: { hasNextPage, endCursor }, nodes: contexts },
        },
      },
    },
  };
}

function productionPullRequestView() {
  return {
    number: pullRequest.number,
    author: { login: pullRequest.authorLogin },
    reviewRequests: [{ __typename: "User", login: "reviewer" }],
    headRefOid: pullRequest.headRefOid,
    baseRefOid: pullRequest.baseRefOid,
    baseRefName: pullRequest.baseRefName,
    title: pullRequest.title,
    body: pullRequest.body,
    state: pullRequest.state,
    isDraft: pullRequest.isDraft,
    mergeable: pullRequest.mergeable,
  };
}

async function productionCiControl(repositories: Repositories, respondGraphQl: (args: readonly string[]) => unknown) {
  const calls: string[][] = [];
  const gateway = createGhGateway({ kind: "github_user", token: "github-token" }, async ({ args }) => {
    calls.push([...args]);
    if (args[0] === "api" && args[1] === "user") {
      return { exitCode: 0, stdout: JSON.stringify({ login: "reviewer", id: 101 }), stderr: "" };
    }
    if (args[0] === "pr" && args[1] === "view") {
      return { exitCode: 0, stdout: JSON.stringify(productionPullRequestView()), stderr: "" };
    }
    if (args[0] === "api" && args[1] === "graphql") {
      return { exitCode: 0, stdout: JSON.stringify(respondGraphQl(args)), stderr: "" };
    }
    if (args[0] === "api") {
      const detail = args[1]?.match(/^repos\/acme\/widget\/check-runs\/(\d+)$/);
      if (detail) {
        const id = Number(detail[1]);
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            id,
            head_sha: headSha,
            output: { title: null, summary: null, text: null, annotations_count: 0 },
          }),
          stderr: "",
        };
      }
      if (args[1]?.includes("/annotations?")) return { exitCode: 0, stdout: "[]", stderr: "" };
    }
    throw new Error(`unexpected gh invocation: ${args.join(" ")}`);
  });
  const control = await createProductionControlRuntime({
    config: { providers: { github: {} } },
    repositories,
    environment: { PARANG_GITHUB_USER_TOKEN: "github-token" },
    seams: { gateway },
  });
  return { control, calls };
}

function seedProductionCiRequest(repositories: Repositories, configured: typeof repository) {
  repositories.upsertRepository(configured);
  markLocalReady(repositories);
  const requestedAt = new Date().toISOString();
  repositories.upsertReviewRequest({
    repositoryId: repository.id,
    pullRequestNumber: 7,
    headSha,
    source: "poll",
    requestAuthority: "assignment",
    requestedAt,
    requestEpoch: requestedAt,
  });
}

test.each([
  "rest_check_runs",
  "graphql_status_check_rollup",
] as const)("#402 actual gateway #729 FAILURE rollup renders one Inactive CI failed card and admits nothing (%s)", async (ciSource) => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = { ...repository, requirePassedCi: true, ciSource, githubHost: "github.com" };
    seedProductionCiRequest(repositories, configured);
    const contexts = [
      productionCheckRun(101, "darwin-arm64", {
        conclusion: "CANCELLED",
        completedAt: "2026-12-17T05:10:08Z",
      }),
      productionCheckRun(102, "darwin-arm64", {
        conclusion: "SUCCESS",
        completedAt: "2026-12-17T05:36:49Z",
      }),
      ...Array.from({ length: 6 }, (_, index) => productionCheckRun(103 + index, `check-${index + 1}`)),
    ];
    const { control, calls } = await productionCiControl(repositories, () => productionRollup("FAILURE", contexts));
    const observation = await control.refreshCi(configured, 7, headSha);
    expect(observation).toMatchObject({ headSha, status: "FAILED", running: false });
    expect(observation?.failedChecks).toEqual([]);
    expect(processCiObservation(repositories, observation!).job).toBeNull();
    expect(database.sqlite.query("SELECT COUNT(*) AS count FROM review_jobs").get()).toEqual({ count: 0 });
    expect(database.sqlite.query("SELECT COUNT(*) AS count FROM pull_request_notices_v1").get()).toEqual({
      count: 0,
    });
    const cards = repositories.dashboardStatus().cards.filter((card) => card.pullRequestNumber === 7);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ kind: "CI_BLOCKED", lane: "Inactive", ciStatus: "FAILED", headSha });
    expect(calls.filter((args) => args[0] === "api" && args[1] === "graphql")).toHaveLength(1);
  } finally {
    database.close();
  }
});

test.each([
  "rest_check_runs",
  "graphql_status_check_rollup",
] as const)("#402 actual gateway FAILURE with unfinished paginated contexts renders one Inactive CI failed card (%s)", async (ciSource) => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = { ...repository, requirePassedCi: true, ciSource, githubHost: "github.com" };
    seedProductionCiRequest(repositories, configured);
    const firstPage = [
      ...Array.from({ length: 98 }, (_, index) => productionCheckRun(index + 1, `ok-${index + 1}`)),
      productionCheckRun(201, "gate-a", { conclusion: "FAILURE" }),
      productionCheckRun(202, "gate-b", { conclusion: "FAILURE" }),
    ];
    const secondPage = [
      ...Array.from({ length: 28 }, (_, index) => productionCheckRun(300 + index, `later-${index + 1}`)),
      productionCheckRun(401, "queued-gate", { status: "QUEUED", conclusion: null, completedAt: null }),
      productionCheckRun(402, "waiting-gate", { status: "WAITING", conclusion: null, completedAt: null }),
      productionCheckRun(403, "running-gate", { status: "IN_PROGRESS", conclusion: null, completedAt: null }),
    ];
    const { control, calls } = await productionCiControl(repositories, (args) => {
      if (!args.some((arg) => arg.startsWith("after="))) {
        return productionRollup("FAILURE", firstPage, true, "cursor-1");
      }
      expect(args).toContain("after=cursor-1");
      return productionRollupPage("FAILURE", secondPage);
    });
    const observation = await control.refreshCi(configured, 7, headSha);
    expect(observation).toMatchObject({ headSha, status: "FAILED", running: true });
    expect(observation?.failedChecks?.map((check) => check.name)).toEqual(["gate-a", "gate-b"]);
    expect(processCiObservation(repositories, observation!).job).toBeNull();
    expect(database.sqlite.query("SELECT COUNT(*) AS count FROM review_jobs").get()).toEqual({ count: 0 });
    const cards = repositories.dashboardStatus().cards.filter((card) => card.pullRequestNumber === 7);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ kind: "CI_BLOCKED", lane: "Inactive", ciStatus: "FAILED", headSha });
    expect(calls.filter((args) => args[0] === "api" && args[1] === "graphql")).toHaveLength(2);
  } finally {
    database.close();
  }
});

test.each([
  "rest_check_runs",
  "graphql_status_check_rollup",
] as const)("#402 actual gateway rejects rollup state drift during pagination without creating CI authority (%s)", async (ciSource) => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = { ...repository, requirePassedCi: true, ciSource, githubHost: "github.com" };
    seedProductionCiRequest(repositories, configured);
    const { control, calls } = await productionCiControl(repositories, (args) => {
      if (!args.some((arg) => arg.startsWith("after="))) {
        return productionRollup(
          "FAILURE",
          [productionCheckRun(1, "gate", { conclusion: "FAILURE" })],
          true,
          "cursor-1",
        );
      }
      expect(args).toContain("after=cursor-1");
      return productionRollupPage("SUCCESS", [productionCheckRun(2, "later")]);
    });
    await expect(control.refreshCi(configured, 7, headSha)).rejects.toThrow();
    expect(database.sqlite.query("SELECT * FROM ci_snapshots").all()).toEqual([]);
    expect(database.sqlite.query("SELECT COUNT(*) AS count FROM review_jobs").get()).toEqual({ count: 0 });
    expect(database.sqlite.query("SELECT COUNT(*) AS count FROM pull_request_notices_v1").get()).toEqual({
      count: 0,
    });
    const cards = repositories.dashboardStatus().cards.filter((card) => card.pullRequestNumber === 7);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ kind: "REQUESTED_AWAITING_CI", lane: "Queued", tag: "REVIEW REQUESTED" });
    expect(cards[0]?.kind).not.toBe("CI_BLOCKED");
    expect(calls.filter((args) => args[0] === "api" && args[1] === "graphql")).toHaveLength(2);
  } finally {
    database.close();
  }
});

test("non-bracket REST and GraphQL observation callbacks stay single and a rollup mismatch preserves the confirmed head", async () => {
  for (const ciSource of ["rest_check_runs", "graphql_status_check_rollup"] as const) {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      markLocalReady(repositories);
      const configured = { ...repository, ciSource, requirePassedCi: true, githubHost: "github.com" };
      repositories.upsertRepository(configured);
      const requestedAt = new Date().toISOString();
      repositories.upsertReviewRequest({
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha,
        source: "poll",
        requestAuthority: "assignment",
        requestedAt,
        requestEpoch: requestedAt,
      });
      repositories.recordCiSnapshot(repository.id, 7, headSha, "FAILED", undefined, false, undefined, {
        ...configured,
        displayCiObservedAt: requestedAt,
      });
      const generation = repositories.captureDashboardHeadRead(repository.id, 7);
      expect(repositories.commitDashboardHeadRead(repository.id, 7, generation, headSha)).toBeTrue();
      const card = () => repositories.dashboardStatus().cards.find((item) => item.pullRequestNumber === 7);
      const confirmedHead = () =>
        database.sqlite
          .query(
            "SELECT head_sha FROM dashboard_current_heads WHERE repository_id = ? AND pull_request_number = 7 AND confirmed_at IS NOT NULL",
          )
          .get(repository.id);
      expect(card()).toMatchObject({ kind: "CI_BLOCKED", headSha });
      expect(confirmedHead()).toEqual({ head_sha: headSha });
      const remote = { rollupHead: headSha };
      const result = (value: unknown) => ({ exitCode: 0, stdout: JSON.stringify(value), stderr: "" });
      const runner: CommandRunner = async ({ args }) => {
        if (args[0] === "api" && args[1] === "user") return result({ id: 101, login: "reviewer" });
        if (args[0] === "pr" && args[1] === "view") {
          expect(args[2]).toBe("7");
          return result({
            ...pullRequest,
            author: { login: pullRequest.authorLogin },
            reviewRequests: [{ __typename: "User", login: "reviewer" }],
          });
        }
        if (args[0] === "api" && args[1] === "graphql") {
          expect(args).toContain("number=7");
          const commit = {
            id: "commit-node-7",
            oid: remote.rollupHead,
            statusCheckRollup: {
              state: "SUCCESS",
              contexts: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [{ __typename: "StatusContext", context: "build", state: "SUCCESS", targetUrl: null }],
              },
            },
          };
          return result({
            data: {
              repository: {
                pullRequest: {
                  headRefOid: remote.rollupHead,
                  baseRefOid: baseSha,
                  commits: { nodes: [{ commit }] },
                },
              },
            },
          });
        }
        throw new Error(`unexpected non-bracket observation command: ${args.join(" ")}`);
      };
      const concrete = createGhGateway({ kind: "github_user", token: "token" }, runner);
      const observedCallbacks: string[] = [];
      const track = (onHeadRead?: (headSha: string) => void) => {
        if (onHeadRead === undefined) return undefined;
        return (sha: string) => {
          observedCallbacks.push(sha);
          onHeadRead(sha);
        };
      };
      const gateway = nativeGateway({
        ...concrete,
        getPullRequestRestChecks: async (pr, expectedHeadSha, reuseNegativeDiagnostics, onHeadRead) =>
          concrete.getPullRequestRestChecks!(pr, expectedHeadSha, reuseNegativeDiagnostics, track(onHeadRead)),
        getPullRequestGraphQlChecks: async (pr, expectedHeadSha, onHeadRead) =>
          concrete.getPullRequestGraphQlChecks!(pr, expectedHeadSha, track(onHeadRead)),
      });
      const runtime = await createProductionControlRuntime({
        config: { providers: { github: {} } },
        repositories,
        environment: { PARANG_GITHUB_USER_TOKEN: "token" },
        seams: { gateway },
      });
      const refresh = () => runtime.refreshCiBatch!(configured, [{ pullRequestNumber: 7, headSha }]);
      const passed = await refresh();
      expect(passed.get(`7:${headSha}`)).toMatchObject({ status: "PASSED", headSha });
      expect(observedCallbacks).toEqual([headSha]);
      expect(card()).toMatchObject({ kind: "CI_BLOCKED", headSha });
      const ciBefore = database.sqlite.query("SELECT * FROM ci_snapshots").all();
      const jobsBefore = database.sqlite.query("SELECT * FROM review_jobs").all();
      observedCallbacks.length = 0;
      remote.rollupHead = "c".repeat(40);
      await expect(refresh()).rejects.toThrow("requested exact SHA");
      expect(observedCallbacks).toEqual([]);
      expect(confirmedHead()).toEqual({ head_sha: headSha });
      expect(card()).toMatchObject({ kind: "CI_BLOCKED", headSha });
      expect(database.sqlite.query("SELECT * FROM ci_snapshots").all()).toEqual(ciBefore);
      expect(database.sqlite.query("SELECT * FROM review_jobs").all()).toEqual(jobsBefore);
    } finally {
      database.close();
    }
  }
});

test("#399 standalone refreshCi reports an opening head mismatch without changing its result, display, or reads", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const fixture = await ciRefreshBracketFixture(database);
    const { calls, configured, remote, repositories, runtime } = fixture;
    const observedHead = "c".repeat(40);
    const display = () =>
      database.sqlite
        .query(
          "SELECT mergeability FROM pull_request_mergeability_display_v1 WHERE repository_id = ? AND pull_request_number = 7",
        )
        .get(configured.id);
    const authority = repositories.captureWaitingMergeabilityAuthority(configured.id, 7, headSha);
    if (!authority) throw new Error("expected waiting display authority");
    expect(
      repositories.commitWaitingMergeabilityIfCurrent(authority, {
        headSha,
        baseSha,
        mergeability: "CONFLICTING",
        observedAt: new Date().toISOString(),
      }),
    ).toBe("applied");
    expect(display()).toMatchObject({ mergeability: "CONFLICTING" });
    remote.before = { headRefOid: observedHead };
    calls.length = 0;
    const reported: { repositoryId: string; error: unknown }[] = [];
    const observation = await runtime.refreshCi(configured, 7, headSha, false, {
      reportCoherentDiagnostic: (repositoryId, error) => reported.push({ repositoryId, error }),
    });
    expect(observation).toBeUndefined();
    expect(calls).toEqual(["pr view"]);
    expect(display()).toMatchObject({ mergeability: null });
    expect(reported).toHaveLength(1);
    expect(reported[0]).toMatchObject({ repositoryId: configured.id });
    expect(reported[0]!.error).toBeInstanceOf(Error);
    expect(coherentPullRequestDiagnosticOf(reported[0]!.error)).toMatchObject({
      pullRequestNumber: 7,
      phase: "initial_head",
      reason: "expected_head_mismatch",
      expectedHeadPrefix: headSha.slice(0, 12),
      observedHeadPrefix: observedHead.slice(0, 12),
    });
    expect(calls).toEqual(["pr view"]);

    // A newer open request for the same pull request supersedes this pending head.
    repositories.upsertReviewRequest({
      repositoryId: configured.id,
      pullRequestNumber: 7,
      headSha: "d".repeat(40),
      source: "poll",
      requestAuthority: "assignment",
      requestedAt: "2026-12-02T00:00:00.000Z",
      requestEpoch: "2026-12-02T00:00:00.000Z",
    });
    calls.length = 0;
    await expect(
      runtime.refreshCi(configured, 7, headSha, false, {
        reportCoherentDiagnostic: (repositoryId, error) => reported.push({ repositoryId, error }),
      }),
    ).resolves.toBeUndefined();
    expect(calls).toEqual(["pr view"]);
    expect(reported).toHaveLength(1);
  } finally {
    database.close();
  }
});
