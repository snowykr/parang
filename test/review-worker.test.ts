import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
} from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DaemonLifecycleStop, startDaemonLifecycle } from "../src/cli/daemon/lifecycle.js";
import { startReviewWorkerLifecycle } from "../src/cli/daemon/review-worker.js";
import { createProductionPassedReviewDispatcher } from "../src/cli/daemon/run.js";
import { policyReviewConfigId } from "../src/cli/policy-identity.js";
import { canonicalizeJson, sha256Hex } from "../src/contracts/canonical.js";
import { createGhGateway } from "../src/github-user/gh-gateway.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { RateLimitGate } from "../src/github-user/rate-limit.js";
import { parseNativeReviewAnalysis, validateNativeReviewEvidence } from "../src/review/analysis.js";
import { controllerWorktreeMarker, controllerWorktreeMarkerName } from "../src/runtime/gjc-controller-worktree.js";
import { validateConfiguredGjcPreset } from "../src/runtime/gjc-profiles.js";
import { gjcReviewPolicyDigest } from "../src/runtime/gjc-review-session.js";
import { acquireNativeFileLock, UndrainedCommandError } from "../src/runtime/native-child-process.js";
import { createProductionReviewWorkerRuntime } from "../src/runtime/production.js";
import { bunCommandRunner, createSupervisedCommandRunner } from "../src/runtime/production-command.js";
import { verifyRemoteCheckoutPolicyBlock } from "../src/runtime/remote-review-compute.js";
import { agentWorktreeMarker } from "../src/runtime/review-agent-protocol.js";
import { createReviewDiagnosticStore, REVIEW_DIAGNOSTIC_MAX_AGE_MS } from "../src/runtime/review-diagnostic-store.js";
import { ParangDatabase } from "../src/storage/database.js";
import { RemoteWorktreeCustody } from "../src/storage/remote-worktree-custody.js";
import { makeDescriptionSnapshotKey, Repositories, type ReviewJob } from "../src/storage/repositories.js";
import {
  CHECKOUT_POLICY_DIGEST,
  makeAutoSelfReviewEpoch,
  type PublicationIntentV2Identity,
  publicationActionKeyV2,
  publicationBodyDigestV2,
  publicationMarkerV2,
} from "../src/storage/repository-types.js";
import { migrations, SCHEMA_VERSION } from "../src/storage/schema.js";
import { type CiObservation, processCiObservation } from "../src/workers/ci-gate.js";
import { type ReviewExecution, runOneReview } from "../src/workers/scheduler.js";
import { markLocalReady, setLocalLaneLimit } from "./fixtures/compute-environment.js";

const repositorySettings = {
  id: "worker-repo",
  provider: "github" as const,
  externalId: "acme/widget",
  owner: "acme",
  name: "widget",
  defaultBranch: "main",
  enabled: true,
};
const repository = {
  ...repositorySettings,
  githubHost: "github.com",
  policyDigest: gjcReviewPolicyDigest(),
  reviewConfigId: policyReviewConfigId(repositorySettings, "github.com"),
};
const description = createDescriptionObservationV1({ title: "Worker split", body: "Durable execution" });
const identity = {
  baseSha: "b".repeat(40),
  reviewConfigId: repository.reviewConfigId,
  policyDigest: repository.policyDigest,
  observedDescriptionDigest: description.observedDescriptionDigest,
  projectionDigest: description.projection.projectionDigest,
};
const passingCiProof = {
  ciEvaluatorVersion: 1 as const,
  rollupState: "SUCCESS" as const,
  ciPolicyResult: "SATISFIED" as const,
};
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "parang-worker-"));
  const path = join(directory, "shared.sqlite");
  const controlDb = new ParangDatabase(path);
  const workerDb = new ParangDatabase(path);
  const control = new Repositories(controlDb);
  const worker = new Repositories(workerDb);
  control.upsertRepository(repository);
  markLocalReady(control);
  return { directory, path, controlDb, workerDb, control, worker };
}
function occupiedLanes(repositories: Repositories): number {
  return repositories.computeEnvironments.listReservations().filter((row) => row.state !== "RELEASED").length;
}
function enqueue(repositories: Repositories, number = 7): ReviewJob {
  const job = repositories.recordCiAndEnqueue(
    repository.id,
    number,
    "a".repeat(40),
    "PASSED",
    undefined,
    identity,
    false,
    false,
    0,
    undefined,
    { reviewConfigId: identity.reviewConfigId, policyDigest: identity.policyDigest, ...passingCiProof },
  );
  if (!job) throw new Error("expected queued job");
  return job;
}

test("malformed model JSON never enters durable job, run or audit failure diagnostics", async () => {
  const f = fixture();
  try {
    const job = enqueue(f.control);
    await expect(
      runOneReview(f.worker, async () => {
        parseNativeReviewAnalysis("ghp_private_source_payload", job.headSha, job.baseSha);
        throw new Error("must not reach publication");
      }),
    ).rejects.toThrow("Review result is not valid JSON");
    const row = f.controlDb.sqlite.query("SELECT state,error FROM review_jobs WHERE id = ?").get(job.id);
    expect(row).toEqual({ state: "FAILED", error: "Review result is not valid JSON" });
    const run = f.controlDb.sqlite
      .query("SELECT state,error,detail_json FROM review_runs WHERE job_id = ?")
      .get(job.id);
    expect(run).toMatchObject({ state: "FAILED", error: "Review result is not valid JSON" });
    const audit = f.controlDb.sqlite.query("SELECT detail_json FROM audit_log").all();
    expect(JSON.stringify({ row, run, audit })).not.toContain("ghp_private_source_payload");
    expect(f.controlDb.sqlite.query("SELECT count(*) AS count FROM review_publication_intents").get()).toEqual({
      count: 0,
    });
    expect(f.controlDb.sqlite.query("SELECT count(*) AS count FROM action_reservations").get()).toEqual({ count: 0 });
  } finally {
    f.workerDb.close();
    f.controlDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("persists safe evidence rejection in existing job and attempt failure details without publication", async () => {
  const f = fixture();
  try {
    const job = enqueue(f.control);
    const analysis = parseNativeReviewAnalysis(
      JSON.stringify({
        schemaVersion: 2,
        headSha: job.headSha,
        baseSha: job.baseSha,
        verdict: "APPROVED",
        summary: "Reviewed",
        verification: [],
        limitations: [],
        axes: Object.fromEntries(
          ["A1", "A2", "A3", "A4", "A5", "A6"].map((axis) => [axis, { verdict: "APPROVED", coverage: "Inspected" }]),
        ),
        findings: [
          {
            severity: "P3",
            title: "ghp_private",
            explanation: "private model payload",
            action: "Check",
            blocking: false,
            axes: ["A1"],
            evidence: {
              revision: "head",
              path: "ghp_private.ts",
              startLine: 1,
              endLine: 1,
              quote: "github_pat_private",
            },
            attribution: {
              trigger: "The admitted change introduces the reviewed behavior.",
              before: "The behavior was absent at the merge base.",
              after: "The behavior exists at the admitted head.",
              causalPath: "The admitted change modifies the reviewed path.",
              anchors: [
                {
                  revision: "head",
                  path: "src/app.ts",
                  startLine: 1,
                  endLine: 1,
                  quote: "one",
                },
              ],
            },
          },
        ],
      }),
      job.headSha,
      job.baseSha,
    );
    await expect(
      runOneReview(f.worker, async () => {
        await validateNativeReviewEvidence(
          analysis,
          async () => "sk-private-source",
          async () => {
            throw new Error("unavailable");
          },
        );
        throw new Error("must not reach publication");
      }),
    ).rejects.toThrow('"predicate":"quote_mismatch"');
    const row = f.controlDb.sqlite.query("SELECT state, error FROM review_jobs WHERE id = ?").get(job.id) as {
      state: string;
      error: string;
    };
    expect(row.state).toBe("FAILED");
    const run = f.controlDb.sqlite
      .query("SELECT state, error, detail_json FROM review_runs WHERE job_id = ?")
      .get(job.id) as { state: string; error: string; detail_json: string };
    expect(run.state).toBe("FAILED");
    expect(run.error).toBe(row.error);
    expect(JSON.parse(run.detail_json).error).toBe(row.error);
    expect(row.error).toContain('"findingIndex":0');
    expect(Buffer.byteLength(row.error)).toBeLessThan(1_024);
    for (const secret of ["ghp_private", "github_pat_private", "sk-private-source", "private model payload"])
      expect(JSON.stringify({ row, run })).not.toContain(secret);
    expect(f.controlDb.sqlite.query("SELECT count(*) AS count FROM review_publication_intents").get()).toEqual({
      count: 0,
    });
    expect(f.controlDb.sqlite.query("SELECT count(*) AS count FROM action_reservations").get()).toEqual({ count: 0 });
  } finally {
    f.workerDb.close();
    f.controlDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});
function beginReapingCustody(
  repositories: Repositories,
  workspaceRoot: string,
  checkoutName: string,
  number: number,
  markerDigest: string,
) {
  const job = enqueue(repositories, number);
  const claimed = repositories.claimNextReviewJob();
  if (!claimed || claimed.id !== job.id || !claimed.claimToken) throw new Error("expected running job custody owner");
  const custody = {
    workspaceRoot,
    checkoutName,
    jobId: claimed.id,
    repositoryId: claimed.repositoryId,
    pullRequestNumber: claimed.pullRequestNumber,
    headSha: claimed.headSha,
    baseSha: claimed.baseSha,
    markerDigest,
    claimToken: claimed.claimToken,
    ...(claimed.evidenceEpoch === undefined ? {} : { evidenceEpoch: claimed.evidenceEpoch }),
  };
  repositories.controllerWorktrees.reserve(custody);
  expect(repositories.controllerWorktrees.beginMaterialization(custody)).toBe(true);
  expect(repositories.controllerWorktrees.markMaterialized(custody)).toBe(true);
  const reclaim = repositories.controllerWorktrees.claimOwnerCleanup(custody);
  if (!reclaim) throw new Error("expected durable REAPING custody");
  return reclaim;
}

function beginTerminalCustody(
  repositories: Repositories,
  database: ParangDatabase,
  workspaceRoot: string,
  checkoutName: string,
  number: number,
  materialized: boolean,
) {
  enqueue(repositories, number);
  const claimed = repositories.claimNextReviewJob();
  if (!claimed?.claimToken) throw new Error("expected running job custody owner");
  const custody = {
    workspaceRoot,
    checkoutName,
    jobId: claimed.id,
    repositoryId: claimed.repositoryId,
    pullRequestNumber: claimed.pullRequestNumber,
    headSha: claimed.headSha,
    baseSha: claimed.baseSha,
    markerDigest: "d".repeat(64),
    claimToken: claimed.claimToken,
    ...(claimed.evidenceEpoch === undefined ? {} : { evidenceEpoch: claimed.evidenceEpoch }),
  };
  repositories.controllerWorktrees.reserve(custody);
  if (materialized) {
    expect(repositories.controllerWorktrees.beginMaterialization(custody)).toBe(true);
    expect(repositories.controllerWorktrees.markMaterialized(custody)).toBe(true);
  }
  database.sqlite.query("UPDATE review_jobs SET state = 'FAILED', claim_token = NULL WHERE id = ?").run(claimed.id);
  return custody;
}

function beginIncompleteCustody(
  repositories: Repositories,
  workspaceRoot: string,
  checkoutName: string,
  number: number,
  state: "MATERIALIZING" | "QUARANTINED" | "NEVER_MATERIALIZED",
) {
  enqueue(repositories, number);
  const claimed = repositories.claimNextReviewJob();
  if (!claimed?.claimToken) throw new Error("expected running job custody owner");
  const custody = {
    workspaceRoot,
    checkoutName,
    jobId: claimed.id,
    repositoryId: claimed.repositoryId,
    pullRequestNumber: claimed.pullRequestNumber,
    headSha: claimed.headSha,
    baseSha: claimed.baseSha,
    markerDigest: "f".repeat(64),
    claimToken: claimed.claimToken,
    ...(claimed.evidenceEpoch === undefined ? {} : { evidenceEpoch: claimed.evidenceEpoch }),
  };
  repositories.controllerWorktrees.reserve(custody);
  expect(repositories.controllerWorktrees.beginMaterialization(custody)).toBe(true);
  if (state !== "MATERIALIZING")
    expect(repositories.controllerWorktrees.markMaterializationFailed(custody, state === "QUARANTINED")).toBe(true);
  return custody;
}
async function barrier<T>(promise: Promise<T>, timeoutMs = 2_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("barrier timed out")), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
async function until(check: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (check()) return;
    await Bun.sleep(5);
  }
  throw new Error("condition timed out");
}

test("a second review worker refused by the lock leaves the running worker's provider views alone", async () => {
  const f = fixture();
  const release = await acquireNativeFileLock(f.path, 0);
  try {
    const configPath = join(f.directory, "config.toml");
    await writeFile(configPath, "[providers.github]\n");
    const agentDir = join(f.directory, "gjc-agent");
    mkdirSync(agentDir);
    await writeFile(
      join(agentDir, "models.yml"),
      "profiles:\n  review-luna:\n    required_providers: [openai-codex]\n    model_mapping:\n      default: openai-codex/gpt-6-luna:low\n",
    );
    // A long review of the running worker: its provider view is older than the stale-view age.
    const view = join(f.directory, ".review-provider-live");
    mkdirSync(view);
    const sevenHoursAgo = new Date(Date.now() - 7 * 60 * 60 * 1_000);
    utimesSync(view, sevenHoursAgo, sevenHoursAgo);
    const worker = Bun.spawn(
      [process.execPath, new URL("../src/cli/bin.ts", import.meta.url).pathname, "review-worker"],
      {
        env: {
          ...process.env,
          PARANG_CONFIG_PATH: configPath,
          PARANG_DATABASE_PATH: f.path,
          PARANG_WORKSPACE_ROOT: join(f.directory, "workspaces"),
          PARANG_GJC_AGENT_DIR: agentDir,
        },
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const stderr = new Response(worker.stderr).text();
    expect(await barrier(worker.exited, 15_000)).toBe(1);
    expect(await stderr).toContain("native file lock is unavailable");
    expect(existsSync(view)).toBeTrue();
  } finally {
    release();
    f.controlDb.close();
    f.workerDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
}, 20_000);

test.each([
  ["unset", undefined, 0, "60", undefined],
  ["45", "45", 0, "45", undefined],
  ["0", "0", 2, "PARANG_REVIEW_DEADLINE_MINUTES must be an integer between 1 and 35791", undefined],
  ["abc", "abc", 2, "PARANG_REVIEW_DEADLINE_MINUTES must be an integer between 1 and 35791", undefined],
  ["35792", "35792", 2, "PARANG_REVIEW_DEADLINE_MINUTES must be an integer between 1 and 35791", undefined],
  ["a configured gjc.preset", undefined, 0, "60", "team-review"],
  // A valid preset name unavailable locally must not fail controller startup.
  ["a locally unavailable gjc.preset", undefined, 0, "60", "missing-preset"],
] as const)(
  "review-worker start reads PARANG_REVIEW_DEADLINE_MINUTES without requiring local provisioning: %s",
  async (_label, minutes, exitCode, expected, preset) => {
    const f = fixture();
    let child: ReturnType<typeof Bun.spawn> | undefined;
    try {
      const configPath = join(f.directory, "config.toml");
      await writeFile(configPath, `[providers.github]\n${preset === undefined ? "" : `[gjc]\npreset = "${preset}"\n`}`);
      // The dedicated GJC directory offers the default preset and one more.
      const agentDir = join(f.directory, "gjc-agent");
      mkdirSync(agentDir);
      await writeFile(
        join(agentDir, "models.yml"),
        ["review-luna", "team-review"]
          .map(
            (name) =>
              `  ${name}:\n    required_providers: [openai-codex]\n    model_mapping:\n      default: openai-codex/gpt-6-luna:low\n`,
          )
          .join("")
          .replace(/^/, "profiles:\n"),
      );
      const fixturePath = join(f.directory, "worker.ts");
      const production = new URL("../src/runtime/production.ts", import.meta.url).pathname;
      await writeFile(
        fixturePath,
        `
import { mock } from "bun:test";
const production = await import(${JSON.stringify(production)});
mock.module(${JSON.stringify(production)}, () => ({
  ...production,
  // Records what the worker passes to the production runtime, then stops it before any review.
  createProductionReviewWorkerRuntime: async (options) => {
    console.log(String(options.reviewDeadlineMinutes));
    process.kill(process.pid, "SIGTERM");
    await Bun.sleep(50);
    return { executeReview: async () => ({ verdict: "APPROVED", detail: {} }), isWorktreeReclaimable: () => false };
  },
}));
await import(${JSON.stringify(new URL("../src/cli/bin.ts", import.meta.url).pathname)});
`,
      );
      const portProbe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
      const port = portProbe.port!;
      portProbe.stop(true);
      const environment: Record<string, string | undefined> = {
        ...process.env,
        PARANG_CONFIG_PATH: configPath,
        PARANG_DATABASE_PATH: f.path,
        PARANG_WORKSPACE_ROOT: join(f.directory, "workspaces"),
        PARANG_WORKER_METRICS_PORT: String(port),
        PARANG_GJC_AGENT_DIR: agentDir,
      };
      delete environment.PARANG_REVIEW_DEADLINE_MINUTES;
      if (minutes !== undefined) environment.PARANG_REVIEW_DEADLINE_MINUTES = minutes;
      const worker = Bun.spawn([process.execPath, fixturePath, "review-worker"], {
        env: environment,
        stdout: "pipe",
        stderr: "pipe",
      });
      child = worker;
      const stdout = new Response(worker.stdout).text();
      const stderr = new Response(worker.stderr).text();
      expect(await barrier(worker.exited, 10_000)).toBe(exitCode);
      if (exitCode === 0) {
        expect((await stdout).trim()).toBe(expected);
        expect(await stderr).toBe("");
      } else {
        expect(await stdout).toBe("");
        expect(await stderr).toContain(expected);
      }
    } finally {
      if (child?.exitCode === null) child.kill("SIGKILL");
      await child?.exited;
      f.controlDb.close();
      f.workerDb.close();
      rmSync(f.directory, { recursive: true, force: true });
    }
  },
  15_000,
);

test.each([
  ["no saved target: three, whatever the file says", 1, undefined, 3],
  ["a saved target", 1, 4, 4],
  ["a saved zero pause", 5, 0, 0],
  ["a file value above 32 (ignored)", 40, undefined, 3],
] as const)(
  "worker entrypoint honors %s",
  async (_label, fileMax, dashboardMax, expected) => {
    const f = fixture();
    let child: ReturnType<typeof Bun.spawn> | undefined;
    try {
      const jobs = Array.from({ length: 7 }, (_, index) => enqueue(f.control, index + 1));
      if (dashboardMax !== undefined) setLocalLaneLimit(f.control, dashboardMax);
      const configPath = join(f.directory, "config.toml");
      await writeFile(configPath, `maxConcurrentReviews = ${fileMax}\n[providers.github]\n`);
      const fixturePath = join(f.directory, "worker.ts");
      const workerEntry = new URL("../src/cli/review-worker.ts", import.meta.url).href;
      await writeFile(
        fixturePath,
        `
import { runReviewWorker } from ${JSON.stringify(workerEntry)};
const started = Promise.withResolvers();
const held = Promise.withResolvers();
const starts = [];
const runtime = {
  reviewPollIntervalMs: 20,
  executeReview: async (job) => {
    starts.push(job.id);
    started.resolve();
    await held.promise;
    return { verdict: "APPROVED", detail: {} };
  },
  stopReviewRuntime: async () => { held.resolve(); },
  isWorktreeReclaimable: () => false,
  diagnose: (diagnostic) => console.error(String(diagnostic.error)),
};
const running = runReviewWorker(process.env.CONFIG, runtime);
const ready = async () => {
  // A paused worker never executes a first job. Its metrics listener proves
  // entrypoint startup without making execution the readiness signal.
  for (let attempt = 0; attempt < 200; attempt += 1) {
    try {
      const response = await fetch('http://127.0.0.1:' + process.env.PARANG_WORKER_METRICS_PORT + '/metrics');
      if (response.ok) return;
    } catch {}
    await Bun.sleep(5);
  }
  throw new Error('worker metrics listener did not start');
};
await Promise.race([${expected === 0 ? "ready()" : "started.promise"}, running]);
// Hold every execution across several poll turns so starts measures concurrent admission.
await Bun.sleep(100);
process.kill(process.pid, "SIGTERM");
await running;
console.log(JSON.stringify(starts));
`,
      );
      const portProbe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
      const port = portProbe.port!;
      portProbe.stop(true);
      const worker = Bun.spawn([process.execPath, fixturePath], {
        env: {
          ...process.env,
          CONFIG: configPath,
          PARANG_DATABASE_PATH: f.path,
          PARANG_WORKSPACE_ROOT: join(f.directory, "workspaces"),
          PARANG_WORKER_METRICS_PORT: String(port),
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      child = worker;
      const stdout = new Response(worker.stdout).text();
      const stderr = new Response(worker.stderr).text();
      expect(await barrier(worker.exited, 10_000)).toBe(0);
      expect(await stderr).toBe("");
      const starts: string[] = JSON.parse(await stdout);
      expect(starts).toHaveLength(expected);
      expect(new Set(starts).size).toBe(expected);
      for (const id of starts) expect(jobs.some((job) => job.id === id)).toBeTrue();
      expect(f.control.dashboardStatus().queueDepth).toBe(jobs.length - expected);
      expect(f.control.computeEnvironments.get("local")!.laneLimit).toBe(dashboardMax ?? 3);
    } finally {
      if (child?.exitCode === null) child.kill("SIGKILL");
      await child?.exited;
      f.controlDb.close();
      f.workerDb.close();
      rmSync(f.directory, { recursive: true, force: true });
    }
  },
  15_000,
);

test.each([
  "none",
  "legacy",
  "attempt",
] as const)("worker startup resolves REAPING custody without blocking on %s FIFO marker evidence", async (layout) => {
  const f = fixture();
  let child: ReturnType<typeof Bun.spawn> | undefined;
  let fifoQuarantine: string | undefined;
  let fifoMarker: string | undefined;
  let fifoName: string | undefined;
  try {
    const workspaceRoot = join(f.directory, "workspaces");
    mkdirSync(workspaceRoot);
    setLocalLaneLimit(f.control, 4);
    const removed = beginReapingCustody(f.control, workspaceRoot, "acme-widget-pr7-g1", 7, "d".repeat(64));
    const preserved = beginReapingCustody(f.control, workspaceRoot, "acme-widget-pr8-g1", 8, "e".repeat(64));
    mkdirSync(join(workspaceRoot, preserved.checkoutName));
    const renamedName = "acme-widget-pr9-aclaim-9";
    const renamedMarker = controllerWorktreeMarker({
      workspaceRoot,
      checkoutName: renamedName,
      headSha: "a".repeat(40),
      baseSha: "b".repeat(40),
    });
    const renamed = beginReapingCustody(f.control, workspaceRoot, renamedName, 9, renamedMarker.digest);
    mkdirSync(join(workspaceRoot, renamedName, ".git"), { recursive: true });
    await writeFile(join(workspaceRoot, renamedName, ".git", controllerWorktreeMarkerName), renamedMarker.text);
    renameSync(join(workspaceRoot, renamedName), join(workspaceRoot, renamed.quarantineName));
    if (layout !== "none") {
      fifoName = layout === "legacy" ? "acme-widget-pr10-g1" : "acme-widget-pr10-aclaim-10";
      const commitment = controllerWorktreeMarker({
        workspaceRoot,
        checkoutName: fifoName,
        headSha: "a".repeat(40),
        baseSha: "b".repeat(40),
      });
      const fifo = beginReapingCustody(f.control, workspaceRoot, fifoName, 10, commitment.digest);
      fifoQuarantine = join(workspaceRoot, fifo.quarantineName);
      const markerDirectory = layout === "legacy" ? fifoQuarantine : join(fifoQuarantine, ".git");
      mkdirSync(markerDirectory, { recursive: true });
      fifoMarker = join(markerDirectory, controllerWorktreeMarkerName);
      const created = Bun.spawnSync(["mkfifo", fifoMarker]);
      expect(created.exitCode).toBe(0);
      expect(lstatSync(fifoMarker).isFIFO()).toBe(true);
      chmodSync(fifoQuarantine, 0o555);
    }

    expect(f.control.controllerWorktrees.listReapingCleanup(workspaceRoot)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ checkoutName: removed.checkoutName }),
        expect.objectContaining({ checkoutName: preserved.checkoutName }),
      ]),
    );
    const configPath = join(f.directory, "config.toml");
    setLocalLaneLimit(f.control, 0);
    await writeFile(configPath, "[providers.github]\n");
    const fixturePath = join(f.directory, "recovery-worker.ts");
    const workerEntry = new URL("../src/cli/review-worker.ts", import.meta.url).href;
    await writeFile(
      fixturePath,
      `
import { runReviewWorker } from ${JSON.stringify(workerEntry)};
const running = runReviewWorker(process.env.CONFIG, {
  executeReview: async () => ({ verdict: "APPROVED", detail: {} }),
  isWorktreeReclaimable: () => false,
});
for (let attempt = 0; attempt < 200; attempt += 1) {
  try {
    const response = await fetch("http://127.0.0.1:" + process.env.PARANG_WORKER_METRICS_PORT + "/metrics");
    if (response.ok) {
      console.log(await response.text());
      process.kill(process.pid, "SIGTERM");
      break;
    }
  } catch {}
  await Bun.sleep(5);
}
await running;
`,
    );
    const portProbe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const port = portProbe.port!;
    portProbe.stop(true);
    child = Bun.spawn([process.execPath, fixturePath], {
      env: {
        ...process.env,
        CONFIG: configPath,
        PARANG_DATABASE_PATH: f.path,
        PARANG_WORKSPACE_ROOT: workspaceRoot,
        PARANG_WORKER_METRICS_PORT: String(port),
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    if (typeof child.stdout === "number" || typeof child.stderr === "number")
      throw new Error("expected worker output streams");
    const stdout = new Response(child.stdout).text();
    const stderr = new Response(child.stderr).text();
    expect(await barrier(child.exited, 10_000)).toBe(0);
    // Each refusal is named once when it is preserved, then once more as waiting for the operator.
    const preservedNames = [preserved.checkoutName, ...(fifoName === undefined ? [] : [fifoName])];
    expect(
      (await stderr)
        .split("\n")
        .filter((line) => line.trim())
        .map((line) => {
          const { level, message, fields } = JSON.parse(line);
          return { level, message, fields };
        }),
    ).toEqual([
      ...preservedNames.map((checkoutName) => ({
        level: "warn",
        message: "controller worktree preserved for operator release",
        fields: {
          component: "cleanup",
          checkoutName,
          phase: "reaping",
          release: "parang worktree release <checkout-name>",
        },
      })),
      {
        level: "warn",
        message: "controller worktrees await operator release",
        fields: {
          component: "review-worker",
          count: preservedNames.length,
          checkoutNames: preservedNames,
          inspect: "parang worktree list",
          release: "parang worktree release <checkout-name>",
        },
      },
    ]);
    const metricLines = (await stdout).split("\n").filter((line) => line.startsWith("parang_worktree_reclaims_total{"));
    expect(metricLines).toEqual([
      'parang_worktree_reclaims_total{outcome="ambiguous"} 1',
      ...(layout === "none" ? [] : ['parang_worktree_reclaims_total{outcome="refused"} 1']),
      'parang_worktree_reclaims_total{outcome="removed"} 2',
    ]);
    expect(
      f.controlDb.sqlite
        .query<{ state: string }, [string, string]>(
          "SELECT state FROM controller_worktree_custody_v1 WHERE workspace_root = ? AND checkout_name = ?",
        )
        .get(workspaceRoot, removed.checkoutName),
    ).toEqual({ state: "RECLAIMED" });
    expect(
      f.controlDb.sqlite
        .query<{ state: string }, [string, string]>(
          "SELECT state FROM controller_worktree_custody_v1 WHERE workspace_root = ? AND checkout_name = ?",
        )
        .get(workspaceRoot, preserved.checkoutName),
    ).toEqual({ state: "PRESERVED" });
    expect(existsSync(join(workspaceRoot, preserved.checkoutName))).toBe(true);
    expect(
      f.controlDb.sqlite
        .query("SELECT state FROM controller_worktree_custody_v1 WHERE workspace_root = ? AND checkout_name = ?")
        .get(workspaceRoot, renamedName),
    ).toEqual({ state: "RECLAIMED" });
    expect(existsSync(join(workspaceRoot, renamedName))).toBe(false);
    expect(existsSync(join(workspaceRoot, renamed.quarantineName))).toBe(false);
    if (fifoName && fifoQuarantine && fifoMarker) {
      expect(
        f.controlDb.sqlite
          .query("SELECT state FROM controller_worktree_custody_v1 WHERE workspace_root = ? AND checkout_name = ?")
          .get(workspaceRoot, fifoName),
      ).toEqual({ state: "PRESERVED" });
      expect(lstatSync(fifoMarker).isFIFO()).toBe(true);
      expect(lstatSync(fifoQuarantine).mode & 0o777).toBe(0o555);
    }
  } finally {
    if (child?.exitCode === null) child.kill("SIGKILL");
    await child?.exited;
    f.controlDb.close();
    f.workerDb.close();
    if (fifoQuarantine && existsSync(fifoQuarantine)) chmodSync(fifoQuarantine, 0o700);
    rmSync(f.directory, { recursive: true, force: true });
  }
}, 15_000);

test.each([
  "runtime",
  "fallback",
  "throwing_sink",
] as const)("startup cleanup retains failure context through %s diagnostics", async (sink) => {
  const f = fixture();
  let child: ReturnType<typeof Bun.spawn> | undefined;
  try {
    const workspaceRoot = join(f.directory, "workspaces");
    mkdirSync(workspaceRoot);
    const failedName = "acme-widget-pr7-g1";
    const failedMarker = controllerWorktreeMarker({
      workspaceRoot,
      checkoutName: failedName,
      headSha: "a".repeat(40),
      baseSha: "b".repeat(40),
    });
    const failed = beginReapingCustody(f.control, workspaceRoot, failedName, 7, failedMarker.digest);
    const eligibleName = "acme-widget-pr8-g1";
    const eligibleMarker = controllerWorktreeMarker({
      workspaceRoot,
      checkoutName: eligibleName,
      headSha: "a".repeat(40),
      baseSha: "b".repeat(40),
    });
    const eligible = beginReapingCustody(f.control, workspaceRoot, eligibleName, 8, eligibleMarker.digest);
    const quarantine = join(workspaceRoot, failed.quarantineName);
    mkdirSync(quarantine);
    const inaccessibleMarker = join(quarantine, controllerWorktreeMarkerName);
    await writeFile(inaccessibleMarker, failedMarker.text);
    chmodSync(inaccessibleMarker, 0);

    const configPath = join(f.directory, "config.toml");
    setLocalLaneLimit(f.control, 0);
    await writeFile(configPath, "[providers.github]\n");
    const fixturePath = join(f.directory, "startup-cleanup-failure.ts");
    const workerEntry = new URL("../src/cli/review-worker.ts", import.meta.url).href;
    await writeFile(
      fixturePath,
      `
import { runReviewWorker } from ${JSON.stringify(workerEntry)};
const running = runReviewWorker(process.env.CONFIG, {
  executeReview: async () => ({ verdict: "APPROVED", detail: {} }),
  ${
    sink === "fallback"
      ? ""
      : sink === "runtime"
        ? 'diagnose: ({ component, error }) => console.log("startup-diagnostic:" + JSON.stringify({ component, error })),'
        : 'diagnose: () => { throw new Error("diagnostic sink failed"); },'
  }
});
for (let attempt = 0; attempt < 200; attempt += 1) {
  try {
    const response = await fetch("http://127.0.0.1:" + process.env.PARANG_WORKER_METRICS_PORT + "/metrics");
    if (response.ok) {
      console.log(await response.text());
      process.kill(process.pid, "SIGTERM");
      break;
    }
  } catch {}
  await Bun.sleep(5);
}
await running;
`,
    );
    const portProbe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const port = portProbe.port!;
    portProbe.stop(true);
    child = Bun.spawn([process.execPath, fixturePath], {
      env: {
        ...process.env,
        CONFIG: configPath,
        PARANG_DATABASE_PATH: f.path,
        PARANG_WORKSPACE_ROOT: workspaceRoot,
        PARANG_WORKER_METRICS_PORT: String(port),
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    if (typeof child.stdout === "number" || typeof child.stderr === "number")
      throw new Error("expected worker output streams");
    const stdout = await new Response(child.stdout).text();
    const stderr = await new Response(child.stderr).text();
    expect(await barrier(child.exited, 10_000)).toBe(0);
    const reports =
      sink === "runtime"
        ? stdout
            .split("\n")
            .filter((line) => line.startsWith("startup-diagnostic:"))
            .map((line) => JSON.parse(line.slice("startup-diagnostic:".length)))
        : stderr
            .split("\n")
            .filter((line) => line.trim())
            .map((line) => JSON.parse(line));
    expect(reports).toHaveLength(1);
    const diagnostic = sink === "runtime" ? reports[0].error : reports[0].fields;
    expect(diagnostic).toMatchObject({
      message: "controller worktree startup cleanup deferred",
      phase: "reaping",
      checkoutName: failed.checkoutName,
      quarantineName: failed.quarantineName,
      cause: { code: "EACCES", syscall: "open" },
    });
    expect(diagnostic.cause.message).toContain("EACCES");
    expect(stderr).not.toContain("diagnostic sink failed");
    if (sink === "runtime") expect(stderr).toBe("");
    const metricLines = stdout.split("\n").filter((line) => line.startsWith("parang_worktree_reclaims_total{"));
    expect(metricLines).toEqual([
      'parang_worktree_reclaims_total{outcome="failed"} 1',
      'parang_worktree_reclaims_total{outcome="removed"} 1',
    ]);
    expect(
      f.controlDb.sqlite
        .query<{ state: string }, [string, string]>(
          "SELECT state FROM controller_worktree_custody_v1 WHERE workspace_root = ? AND checkout_name = ?",
        )
        .get(workspaceRoot, failed.checkoutName),
    ).toEqual({ state: "REAPING" });
    expect(
      f.controlDb.sqlite
        .query<{ state: string }, [string, string]>(
          "SELECT state FROM controller_worktree_custody_v1 WHERE workspace_root = ? AND checkout_name = ?",
        )
        .get(workspaceRoot, eligible.checkoutName),
    ).toEqual({ state: "RECLAIMED" });
  } finally {
    if (child?.exitCode === null) child.kill("SIGKILL");
    await child?.exited;
    f.controlDb.close();
    f.workerDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
}, 15_000);

test("worker startup preserves reaping custody when the workspace root is symlinked", async () => {
  const f = fixture();
  let child: ReturnType<typeof Bun.spawn> | undefined;
  try {
    const actualWorkspaceRoot = join(f.directory, "actual-workspaces");
    const workspaceRoot = join(f.directory, "workspaces");
    mkdirSync(actualWorkspaceRoot);
    symlinkSync(actualWorkspaceRoot, workspaceRoot);
    const custody = beginReapingCustody(f.control, workspaceRoot, "acme-widget-pr7-g1", 7, "d".repeat(64));
    const configPath = join(f.directory, "config.toml");
    setLocalLaneLimit(f.control, 0);
    await writeFile(configPath, "[providers.github]\n");
    const fixturePath = join(f.directory, "symlink-root-worker.ts");
    const workerEntry = new URL("../src/cli/review-worker.ts", import.meta.url).href;
    await writeFile(
      fixturePath,
      `
import { runReviewWorker } from ${JSON.stringify(workerEntry)};
const running = runReviewWorker(process.env.CONFIG, { executeReview: async () => ({ verdict: "APPROVED", detail: {} }) });
for (let attempt = 0; attempt < 200; attempt += 1) {
  try {
    if ((await fetch("http://127.0.0.1:" + process.env.PARANG_WORKER_METRICS_PORT + "/metrics")).ok) { process.kill(process.pid, "SIGTERM"); break; }
  } catch {}
  await Bun.sleep(5);
}
await running;
`,
    );
    const portProbe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const port = portProbe.port!;
    portProbe.stop(true);
    child = Bun.spawn([process.execPath, fixturePath], {
      env: {
        ...process.env,
        CONFIG: configPath,
        PARANG_DATABASE_PATH: f.path,
        PARANG_WORKSPACE_ROOT: workspaceRoot,
        PARANG_WORKER_METRICS_PORT: String(port),
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await barrier(child.exited, 10_000)).toBe(0);
    expect(
      f.controlDb.sqlite
        .query<{ state: string }, [string, string]>(
          "SELECT state FROM controller_worktree_custody_v1 WHERE workspace_root = ? AND checkout_name = ?",
        )
        .get(workspaceRoot, custody.checkoutName),
    ).toEqual({ state: "REAPING" });
  } finally {
    if (child?.exitCode === null) child.kill("SIGKILL");
    await child?.exited;
    f.controlDb.close();
    f.workerDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
}, 15_000);

test("worker startup defers every custody state when the workspace root is absent", async () => {
  const f = fixture();
  let child: ReturnType<typeof Bun.spawn> | undefined;
  try {
    const workspaceRoot = join(f.directory, "missing-workspaces");
    setLocalLaneLimit(f.control, 6);
    const reserved = beginTerminalCustody(f.control, f.controlDb, workspaceRoot, "acme-widget-pr7-g1", 7, false);
    const materialized = beginTerminalCustody(f.control, f.controlDb, workspaceRoot, "acme-widget-pr8-g1", 8, true);
    const reaping = beginReapingCustody(f.control, workspaceRoot, "acme-widget-pr9-g1", 9, "e".repeat(64));
    const materializing = beginIncompleteCustody(f.control, workspaceRoot, "acme-widget-pr10-g1", 10, "MATERIALIZING");
    const quarantined = beginIncompleteCustody(f.control, workspaceRoot, "acme-widget-pr11-g1", 11, "QUARANTINED");
    const neverMaterialized = beginIncompleteCustody(
      f.control,
      workspaceRoot,
      "acme-widget-pr12-g1",
      12,
      "NEVER_MATERIALIZED",
    );
    const configPath = join(f.directory, "config.toml");
    setLocalLaneLimit(f.control, 0);
    await writeFile(configPath, "[providers.github]\n");
    const fixturePath = join(f.directory, "absent-root-worker.ts");
    const workerEntry = new URL("../src/cli/review-worker.ts", import.meta.url).href;
    await writeFile(
      fixturePath,
      `
import { runReviewWorker } from ${JSON.stringify(workerEntry)};
const running = runReviewWorker(process.env.CONFIG, { executeReview: async () => ({ verdict: "APPROVED", detail: {} }) });
for (let attempt = 0; attempt < 200; attempt += 1) {
  try {
    if ((await fetch("http://127.0.0.1:" + process.env.PARANG_WORKER_METRICS_PORT + "/metrics")).ok) { process.kill(process.pid, "SIGTERM"); break; }
  } catch {}
  await Bun.sleep(5);
}
await running;
`,
    );
    const portProbe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const port = portProbe.port!;
    portProbe.stop(true);
    child = Bun.spawn([process.execPath, fixturePath], {
      env: {
        ...process.env,
        CONFIG: configPath,
        PARANG_DATABASE_PATH: f.path,
        PARANG_WORKSPACE_ROOT: workspaceRoot,
        PARANG_WORKER_METRICS_PORT: String(port),
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await barrier(child.exited, 10_000)).toBe(0);
    for (const [custody, state] of [
      [reserved, "RESERVED"],
      [materialized, "MATERIALIZED"],
      [reaping, "REAPING"],
      [materializing, "MATERIALIZING"],
      [quarantined, "QUARANTINED"],
      [neverMaterialized, "NEVER_MATERIALIZED"],
    ] as const) {
      expect(
        f.controlDb.sqlite
          .query<{ state: string }, [string, string]>(
            "SELECT state FROM controller_worktree_custody_v1 WHERE workspace_root = ? AND checkout_name = ?",
          )
          .get(workspaceRoot, custody.checkoutName),
      ).toEqual({ state });
    }
  } finally {
    if (child?.exitCode === null) child.kill("SIGKILL");
    await child?.exited;
    f.controlDb.close();
    f.workerDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
}, 15_000);

test("worker preserves interrupted materialization on restart and reclaims live cancellation only after drain", async () => {
  const f = fixture();
  let child: ReturnType<typeof Bun.spawn> | undefined;
  let survivingMaterializer: ReturnType<typeof Bun.spawn> | undefined;
  try {
    const workspaceRoot = join(f.directory, "workspaces");
    mkdirSync(workspaceRoot);
    const identities = [];
    for (const number of [7, 8]) {
      enqueue(f.control, number);
      const job = f.control.claimNextReviewJob();
      if (!job?.claimToken) throw new Error("expected custody owner");
      const checkoutName = `acme-widget-pr${number}-g1`;
      const marker = controllerWorktreeMarker({
        workspaceRoot,
        checkoutName,
        headSha: job.headSha,
        baseSha: job.baseSha,
      });
      const custody = {
        workspaceRoot,
        checkoutName,
        jobId: job.id,
        repositoryId: job.repositoryId,
        pullRequestNumber: number,
        headSha: job.headSha,
        baseSha: job.baseSha,
        markerDigest: marker.digest,
        claimToken: job.claimToken,
        ...(job.evidenceEpoch === undefined ? {} : { evidenceEpoch: job.evidenceEpoch }),
      };
      f.control.controllerWorktrees.reserve(custody);
      expect(f.control.controllerWorktrees.beginMaterialization(custody)).toBeTrue();
      mkdirSync(join(workspaceRoot, checkoutName));
      await writeFile(join(workspaceRoot, checkoutName, controllerWorktreeMarkerName), marker.text);
      if (number === 7) f.control.cancelReviewJobById(job.id, "restart_fixture");
      else expect(f.control.controllerWorktrees.markMaterialized(custody)).toBeTrue();
      identities.push(custody);
    }
    const restarted = identities[0]!;
    const live = identities[1]!;
    const materializerReadyPath = join(f.directory, "materializer-ready");
    const materializerFixturePath = join(f.directory, "surviving-materializer.ts");
    await writeFile(
      materializerFixturePath,
      `
import { renameSync, writeFileSync } from "node:fs";
const ready = process.env.READY!;
const staged = ready + ".tmp";
writeFileSync(staged, process.cwd());
renameSync(staged, ready);
setInterval(() => {}, 1_000);
`,
    );
    survivingMaterializer = Bun.spawn([process.execPath, materializerFixturePath], {
      cwd: join(workspaceRoot, restarted.checkoutName),
      env: { ...process.env, READY: materializerReadyPath },
      stdout: "pipe",
      stderr: "pipe",
    });
    await until(() => existsSync(materializerReadyPath));
    expect(readFileSync(materializerReadyPath, "utf8")).toBe(join(workspaceRoot, restarted.checkoutName));
    expect(survivingMaterializer.exitCode).toBeNull();
    const configPath = join(f.directory, "config.toml");
    const readyPath = join(f.directory, "ready");
    const drainedPath = join(f.directory, "drained");
    setLocalLaneLimit(f.control, 0);
    await writeFile(configPath, "[providers.github]\n");
    const fixturePath = join(f.directory, "live-cleanup-worker.ts");
    const workerEntry = new URL("../src/cli/review-worker.ts", import.meta.url).href;
    await writeFile(
      fixturePath,
      `
import { existsSync, writeFileSync } from "node:fs";
import { runReviewWorker } from ${JSON.stringify(workerEntry)};
const interval = globalThis.setInterval;
// Accelerate only the existing 30-second worker cadence in this subprocess.
globalThis.setInterval = ((callback, milliseconds, ...args) => interval(callback, milliseconds === 30_000 ? 25 : milliseconds, ...args));
const running = runReviewWorker(process.env.CONFIG, {
  executeReview: async () => ({ verdict: "APPROVED", detail: {} }),
  isWorktreeReclaimable: () => existsSync(process.env.DRAINED),
});
for (let attempt = 0; attempt < 200; attempt += 1) {
  try {
    if ((await fetch("http://127.0.0.1:" + process.env.PARANG_WORKER_METRICS_PORT + "/metrics")).ok) {
      writeFileSync(process.env.READY, "ready");
      break;
    }
  } catch {}
  await Bun.sleep(5);
}
await running;
`,
    );
    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const port = probe.port!;
    probe.stop(true);
    child = Bun.spawn([process.execPath, fixturePath], {
      env: {
        ...process.env,
        CONFIG: configPath,
        READY: readyPath,
        DRAINED: drainedPath,
        PARANG_DATABASE_PATH: f.path,
        PARANG_WORKSPACE_ROOT: workspaceRoot,
        PARANG_WORKER_METRICS_PORT: String(port),
        PARANG_CLEANUP_MAX_AGE_MS: "0",
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    await until(() => existsSync(readyPath));
    expect(existsSync(join(workspaceRoot, restarted.checkoutName))).toBeTrue();
    expect(
      f.controlDb.sqlite
        .query<{ state: string }, [string, string]>(
          "SELECT state FROM controller_worktree_custody_v1 WHERE workspace_root = ? AND checkout_name = ?",
        )
        .get(workspaceRoot, restarted.checkoutName),
    ).toEqual({ state: "PRESERVED" });
    expect(survivingMaterializer.exitCode).toBeNull();
    expect(f.control.cancelReviewJobById(live.jobId, "live_fixture")).toBe("cancelled");
    expect(f.control.controllerWorktrees.claimOwnerCleanup(live)).toBeUndefined();
    // Both the prompt cycle and the age-zero generic route must refuse active execution.
    await Bun.sleep(100);
    expect(existsSync(join(workspaceRoot, live.checkoutName))).toBeTrue();
    expect(f.control.controllerWorktrees.listReapingCleanup(workspaceRoot)).toEqual([]);
    await writeFile(drainedPath, "drained");
    await until(() => !existsSync(join(workspaceRoot, live.checkoutName)));
    await until(() => f.control.controllerWorktrees.listLiveCleanup(workspaceRoot, "", 50).length === 0);
    child.kill("SIGTERM");
    expect(await barrier(child.exited, 10_000)).toBe(0);
    if (typeof child.stderr === "number" || typeof child.stdout === "number") throw new Error("expected worker pipes");
    const lines = (await new Response(child.stderr).text()).split("\n").filter((line) => line.trim());
    // The interrupted tree is named once when startup preserves it; the passes after it stay quiet about it.
    expect(lines.slice(0, 2).map((line) => JSON.parse(line))).toEqual([
      expect.objectContaining({
        level: "warn",
        message: "controller worktree preserved for operator release",
        fields: expect.objectContaining({ checkoutName: restarted.checkoutName, phase: "startup" }),
      }),
      expect.objectContaining({
        level: "warn",
        message: "controller worktrees await operator release",
        fields: expect.objectContaining({ count: 1, checkoutNames: [restarted.checkoutName] }),
      }),
    ]);
    const diagnostics = lines.slice(2);
    expect(diagnostics.length).toBeGreaterThan(0);
    for (const diagnostic of diagnostics)
      expect(JSON.parse(diagnostic)).toMatchObject({
        message: "controller worktree cleanup deferred",
        fields: { component: "cleanup", name: "Error", message: "preserving active or unresolved workspace child" },
      });
    const output = await new Response(child.stdout).text();
    expect(output).not.toContain("cleanup failed");
  } finally {
    if (child?.exitCode === null) child.kill("SIGKILL");
    await child?.exited;
    if (survivingMaterializer?.exitCode === null) survivingMaterializer.kill("SIGTERM");
    await survivingMaterializer?.exited;
    f.controlDb.close();
    f.workerDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
}, 15_000);

test("worker cleanup succeeds silently with only supported shared workspace children", async () => {
  const f = fixture();
  try {
    const workspaceRoot = join(f.directory, "workspaces");
    for (const name of [".gjc", ".repository-cache", ".review-diagnostics", ".review-evidence/attempt-1"]) {
      mkdirSync(join(workspaceRoot, name), { recursive: true, mode: 0o700 });
    }
    setLocalLaneLimit(f.control, 0);
    const config = join(f.directory, "config.toml");
    await writeFile(config, "[providers.github]\n");
    const portPath = join(f.directory, "metrics-port");
    const source = new URL("../src/", import.meta.url).href;
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `
      import { runReviewWorker } from "${source}cli/review-worker.ts";
      import { createProductionReviewWorkerRuntime } from "${source}runtime/production.ts";
      import { createGhGateway } from "${source}github-user/gh-gateway.ts";
      import { ParangDatabase } from "${source}storage/database.ts";
      import { Repositories } from "${source}storage/repositories.ts";
      import { renameSync, writeFileSync } from "node:fs";
      const db = new ParangDatabase(process.env.PARANG_DATABASE_PATH);
      const gateway = createGhGateway({ kind: "github_user", token: "fixture" }, async ({ command, args }) => {
        if (command !== "gh" || args[0] !== "api" || args[1] !== "user") throw new Error("unexpected command");
        return { exitCode: 0, stdout: JSON.stringify({ login: "reviewer", id: 101 }), stderr: "" };
      });
      const runtime = await createProductionReviewWorkerRuntime({
        config: { providers: { github: {} } }, repositories: new Repositories(db),
        executionDatabasePath: process.env.PARANG_DATABASE_PATH,
        environment: { PARANG_GITHUB_USER_TOKEN: "fixture", PARANG_WORKSPACE_ROOT: process.env.PARANG_WORKSPACE_ROOT, PARANG_GJC_AGENT_DIR: process.env.AGENT_DIR },
        seams: { gateway },
      });
      const serve = Bun.serve;
      Bun.serve = options => {
        const server = serve({ ...options, port: 0 });
        writeFileSync(process.env.PORT_PATH + ".tmp", String(server.port));
        renameSync(process.env.PORT_PATH + ".tmp", process.env.PORT_PATH);
        return server;
      };
      try { await runReviewWorker(process.env.CONFIG, runtime); } finally { db.close(); }
    `,
      ],
      {
        env: {
          ...process.env,
          CONFIG: config,
          PORT_PATH: portPath,
          AGENT_DIR: f.directory,
          PARANG_DATABASE_PATH: f.path,
          PARANG_WORKSPACE_ROOT: workspaceRoot,
          PARANG_WORKER_METRICS_PORT: "8789",
          PARANG_CLEANUP_MAX_AGE_MS: "0",
        },
        stdout: "ignore",
        stderr: "pipe",
      },
    );
    const output = new Response(child.stderr).text();
    let metrics = "";
    try {
      for (let i = 0; i < 200 && child.exitCode === null; i++) {
        if (!existsSync(portPath)) {
          await Bun.sleep(10);
          continue;
        }
        const port = readFileSync(portPath, "utf8");
        metrics = await fetch(`http://127.0.0.1:${port}/metrics`)
          .then((r) => r.text())
          .catch(() => "");
        if (metrics.includes('parang_cleanup_total{outcome="success"} 1')) break;
        await Bun.sleep(10);
      }
    } finally {
      if (child.exitCode === null) child.kill("SIGTERM");
      try {
        await barrier(child.exited, 10_000);
      } finally {
        if (child.exitCode === null) child.kill("SIGKILL");
        await child.exited;
      }
    }
    const stderr = await output;
    expect(child.exitCode, stderr).toBe(0);
    expect(metrics).toContain('parang_cleanup_total{outcome="success"} 1');
    expect(metrics).not.toMatch(/parang_cleanup_total\{outcome="failure"\} [1-9]/);
    expect(stderr).not.toContain("skipping unknown workspace child");
    expect(stderr).not.toContain("production review worker failed");
    expect(existsSync(join(workspaceRoot, ".review-evidence/attempt-1"))).toBeTrue();
  } finally {
    f.workerDb.close();
    f.controlDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
}, 15_000);

test.skipIf(process.getuid?.() === 0)(
  "live cleanup logs per-record EACCES details when the runtime diagnostic sink throws",
  async () => {
    const f = fixture();
    let child: ReturnType<typeof Bun.spawn> | undefined;
    try {
      const workspaceRoot = join(f.directory, "github_pat_SyntheticCleanupSecret123456", "workspaces");
      mkdirSync(workspaceRoot, { recursive: true });
      chmodSync(workspaceRoot, 0o700);
      const identities: { jobId: string; checkoutName: string; markerPath: string }[] = [];
      for (const number of [7, 8, 9, 10, ...Array.from({ length: 49 }, (_, index) => 100 + index)]) {
        const job = enqueue(f.control, number);
        const claimed = f.control.claimNextReviewJob();
        if (!claimed?.claimToken || claimed.id !== job.id) throw new Error("expected running job custody owner");
        const checkoutName = `acme-widget-pr${number}-g1`;
        const marker = controllerWorktreeMarker({
          workspaceRoot,
          checkoutName,
          headSha: claimed.headSha,
          baseSha: claimed.baseSha,
        });
        const custody = {
          workspaceRoot,
          checkoutName,
          jobId: claimed.id,
          repositoryId: claimed.repositoryId,
          pullRequestNumber: number,
          headSha: claimed.headSha,
          baseSha: claimed.baseSha,
          markerDigest: marker.digest,
          claimToken: claimed.claimToken,
          ...(claimed.evidenceEpoch === undefined ? {} : { evidenceEpoch: claimed.evidenceEpoch }),
        };
        f.control.controllerWorktrees.reserve(custody);
        expect(f.control.controllerWorktrees.beginMaterialization(custody)).toBeTrue();
        const checkoutPath = join(workspaceRoot, checkoutName);
        mkdirSync(checkoutPath);
        const markerPath = join(checkoutPath, controllerWorktreeMarkerName);
        await writeFile(markerPath, marker.text);
        expect(f.control.controllerWorktrees.markMaterialized(custody)).toBeTrue();
        // The initial successful scan must finish before the test makes any
        // checkout stale or prepares the failure.
        const timestamp = new Date(Date.now() + 24 * 60 * 60_000);
        utimesSync(checkoutPath, timestamp, timestamp);
        identities.push({ jobId: claimed.id, checkoutName, markerPath });
        // These direct filesystem fixtures never dispatch an execution or launch a supervisor.
        expect(f.control.computeEnvironments.releaseReservation(claimed.claimToken, "not_dispatched")).toBeTrue();
      }
      const failed = identities[0]!;
      const eligible = identities[1]!;
      const failedAgain = identities[2]!;
      const active = identities[3]!;
      const configPath = join(f.directory, "config.toml");
      const readyPath = join(f.directory, "ready");
      const drainedPath = join(f.directory, "drained");
      const secondScanPath = join(f.directory, "second-scan");
      const allowTicksPath = join(f.directory, "allow-ticks");
      setLocalLaneLimit(f.control, 0);
      await writeFile(configPath, "[providers.github]\n");
      const fixturePath = join(f.directory, "live-cleanup-diagnostic-worker.ts");
      const workerEntry = new URL("../src/cli/review-worker.ts", import.meta.url).href;
      await writeFile(
        fixturePath,
        `
import { existsSync, writeFileSync } from "node:fs";
import { runReviewWorker } from ${JSON.stringify(workerEntry)};
const interval = globalThis.setInterval;
// Permit one cleanup timer tick after preparation, then hold later ticks so the
// first live page cannot reclaim the independent candidate on a subsequent pass.
let ranCleanupTick = false;
globalThis.setInterval = ((callback, milliseconds, ...args) => milliseconds !== 30_000
  ? interval(callback, milliseconds, ...args)
  : interval(() => {
      if (!existsSync(process.env.DRAINED) || (ranCleanupTick && !existsSync(process.env.ALLOW_TICKS))) return;
      ranCleanupTick = true;
      callback(...args);
    }, 25));
const now = Date.now;
// Make the next hourly stale scan due only after the persistent live failure is prepared.
Date.now = () => now() + (existsSync(process.env.SECOND_SCAN) ? 4 : existsSync(process.env.DRAINED) ? 2 : 0) * 60 * 60_000;
const running = runReviewWorker(process.env.CONFIG, {
  leaseReconciliationIntervalMs: 60_000,
  executeReview: async () => ({ verdict: "APPROVED", detail: {} }),
  isWorktreeReclaimable: (name) => existsSync(process.env.DRAINED) && ["acme-widget-pr7-g1", "acme-widget-pr8-g1", "acme-widget-pr9-g1", "acme-widget-pr10-g1"].includes(name),
  diagnose: () => { throw new Error("runtime cleanup diagnostic sink failed"); },
});
for (let attempt = 0; attempt < 200; attempt += 1) {
  try {
    const response = await fetch("http://127.0.0.1:" + process.env.PARANG_WORKER_METRICS_PORT + "/metrics");
    if (response.ok && (await response.text()).includes('parang_cleanup_total{outcome="success"} 1')) {
      writeFileSync(process.env.READY, "ready");
      break;
    }
  } catch {}
  await Bun.sleep(5);
}
await running;
`,
      );
      const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
      const port = probe.port!;
      probe.stop(true);
      child = Bun.spawn([process.execPath, fixturePath], {
        env: {
          ...process.env,
          CONFIG: configPath,
          READY: readyPath,
          DRAINED: drainedPath,
          SECOND_SCAN: secondScanPath,
          ALLOW_TICKS: allowTicksPath,
          PARANG_DATABASE_PATH: f.path,
          PARANG_WORKSPACE_ROOT: workspaceRoot,
          PARANG_WORKER_METRICS_PORT: String(port),
          PARANG_CLEANUP_MAX_AGE_MS: "0",
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      if (!child.stdout || !child.stderr || typeof child.stdout === "number" || typeof child.stderr === "number")
        throw new Error("expected worker output streams");
      let stdout = "";
      let stderr = "";
      const collect = async (stream: ReadableStream<Uint8Array>, append: (text: string) => void): Promise<void> => {
        const reader = stream.getReader();
        const decoder = new TextDecoder();
        while (true) {
          const next = await reader.read();
          if (next.done) break;
          append(decoder.decode(next.value, { stream: true }));
        }
        append(decoder.decode());
      };
      const stdoutDone = collect(child.stdout, (text) => (stdout += text));
      const stderrDone = collect(child.stderr, (text) => (stderr += text));
      const waitForCleanup = async (check: () => boolean): Promise<void> => {
        for (let attempt = 0; attempt < 1000; attempt += 1) {
          if (check()) return;
          await Bun.sleep(5);
        }
        throw new Error(`cleanup condition timed out: ${stderr.slice(-4000)}`);
      };
      await until(() => existsSync(readyPath));

      const pending = createReviewDiagnosticStore({
        workspaceRoot,
        checkoutName: "acme-widget-pr99-claim",
        jobId: "pending-job",
        attemptId: "pending-attempt",
        headSha: "a".repeat(40),
        baseSha: "b".repeat(40),
        environment: {},
      });
      const old = new Date(Date.now() - REVIEW_DIAGNOSTIC_MAX_AGE_MS - 60_000);
      utimesSync(pending.executionPath, old, old);
      const stale = new Date(Date.now() - 60_000);
      utimesSync(join(workspaceRoot, eligible.checkoutName), stale, stale);
      utimesSync(join(workspaceRoot, active.checkoutName), stale, stale);
      chmodSync(failed.markerPath, 0);
      chmodSync(failedAgain.markerPath, 0);
      expect(f.control.cancelReviewJobById(failed.jobId, "live_eacces_fixture")).toBe("cancelled");
      expect(f.control.cancelReviewJobById(eligible.jobId, "live_eacces_fixture")).toBe("cancelled");
      expect(f.control.cancelReviewJobById(failedAgain.jobId, "live_eacces_fixture")).toBe("cancelled");
      for (const filler of identities.slice(4))
        expect(f.control.cancelReviewJobById(filler.jobId, "live_eacces_fixture")).toBe("cancelled");
      const firstPage = f.control.controllerWorktrees.listLiveCleanup(workspaceRoot, "", 50);
      expect(firstPage).toHaveLength(50);
      expect(firstPage.map((candidate) => candidate.checkoutName)).toContain(failed.checkoutName);
      expect(firstPage.map((candidate) => candidate.checkoutName)).not.toContain(eligible.checkoutName);
      mkdirSync(join(workspaceRoot, "unknown-stale-scan-probe"));
      // Keep both candidates terminal until the parent has prepared the failing marker.
      await writeFile(drainedPath, "reclaimable");

      const readLiveDiagnostics = (): Record<string, unknown>[] =>
        stderr
          .split("\n")
          .flatMap((line) => {
            try {
              return [JSON.parse(line) as Record<string, unknown>];
            } catch {
              return [];
            }
          })
          .filter((entry) => {
            const fields = entry.fields as Record<string, unknown> | undefined;
            return entry.message === "controller worktree cleanup deferred" && fields?.name === "LiveCleanupError";
          });
      await waitForCleanup(() => readLiveDiagnostics().length > 0);
      await waitForCleanup(() => stderr.includes("skipping unknown workspace child"));
      expect(existsSync(pending.executionPath)).toBeTrue();
      expect(JSON.parse(readFileSync(pending.path, "utf8")).outcome).toBe("running");
      await waitForCleanup(() => stderr.includes("live controller worktree cleanup failed"));
      const failedMetrics = await (await fetch(`http://127.0.0.1:${port}/metrics`)).text();
      expect(failedMetrics).toMatch(/parang_cleanup_total\{outcome="failure"\} [1-9]/);
      await waitForCleanup(() => {
        const state = (checkoutName: string): string | undefined =>
          f.controlDb.sqlite
            .query<{ state: string }, [string, string]>(
              "SELECT state FROM controller_worktree_custody_v1 WHERE workspace_root = ? AND checkout_name = ?",
            )
            .get(workspaceRoot, checkoutName)?.state;
        return (
          state(failed.checkoutName) === "REAPING" &&
          state(eligible.checkoutName) === "RECLAIMED" &&
          existsSync(join(workspaceRoot, failed.checkoutName)) &&
          !existsSync(join(workspaceRoot, eligible.checkoutName))
        );
      });
      // No second live timer pass has been allowed: only the workspace fallback
      // can have reclaimed the candidate beyond the first live page.
      expect(existsSync(allowTicksPath)).toBeFalse();
      expect(existsSync(join(workspaceRoot, active.checkoutName))).toBeTrue();
      expect(
        f.controlDb.sqlite
          .query<{ state: string }, [string, string]>(
            "SELECT state FROM controller_worktree_custody_v1 WHERE workspace_root = ? AND checkout_name = ?",
          )
          .get(workspaceRoot, active.checkoutName),
      ).toEqual({ state: "MATERIALIZED" });
      await writeFile(allowTicksPath, "allow");
      // The same unreadable marker can also fail the workspace scan; it must
      // be reported separately without pruning the unrelated pending producer.
      const oldCheckout = new Date(Date.now() - 60_000);
      utimesSync(join(workspaceRoot, failed.checkoutName), oldCheckout, oldCheckout);
      await writeFile(secondScanPath, "due");
      await waitForCleanup(() => stderr.includes("stale workspace cleanup failed"));
      const staleReport = stderr
        .split("\n")
        .flatMap((line) => {
          try {
            return [JSON.parse(line) as Record<string, unknown>];
          } catch {
            return [];
          }
        })
        .find((entry) => (entry.fields as Record<string, unknown> | undefined)?.name === "StaleWorkspaceCleanupError");
      expect(staleReport).toMatchObject({
        fields: {
          checkoutName: failed.checkoutName,
          phase: "discovery",
          cause: { name: "Error", code: "EACCES", syscall: "open" },
        },
      });
      expect(JSON.stringify(staleReport)).not.toContain("github_pat_SyntheticCleanupSecret123456");
      expect(existsSync(pending.executionPath)).toBeTrue();
      expect(JSON.parse(readFileSync(pending.path, "utf8")).outcome).toBe("running");
      // Once the real EACCES is resolved, the independently due full pass must
      // still run even though the workspace-only pass already succeeded.
      chmodSync(failed.markerPath, 0o644);
      chmodSync(failedAgain.markerPath, 0o644);
      await waitForCleanup(() => !existsSync(pending.executionPath));
      expect(JSON.parse(readFileSync(pending.path, "utf8")).outcome).toBe("expired");
      child.kill("SIGTERM");
      expect(await barrier(child.exited, 10_000)).toBe(0);
      await Promise.all([stdoutDone, stderrDone]);

      const reports = readLiveDiagnostics();
      expect(reports.length).toBeGreaterThan(0);
      for (const report of reports) {
        const fields = report.fields as Record<string, unknown>;
        expect(fields).toMatchObject({
          component: "cleanup",
          name: "LiveCleanupError",
          message: "controller worktree live cleanup deferred",
          trigger: "terminal",
          cause: { name: "Error", code: "EACCES", syscall: "open" },
        });
        expect([failed.checkoutName, failedAgain.checkoutName]).toContain(String(fields.checkoutName));
        const cause = fields.cause as { name: string; message: string; code: string; syscall: string };
        expect(cause.message.startsWith("EACCES: permission denied, open '")).toBeTrue();
        expect(cause.message).toContain("EACCES");
        expect(cause.message).toContain("/proc/self/fd/");
        expect(cause.message).not.toContain("github_pat_SyntheticCleanupSecret123456");
        expect(cause.message.endsWith("'")).toBeTrue();
        expect(cause.message.length).toBeLessThanOrEqual(1024);
      }
      expect(stderr).not.toContain("runtime cleanup diagnostic sink failed");
      expect(stdout).not.toContain("cleanup failed");
      expect(
        f.controlDb.sqlite
          .query<{ state: string }, [string, string]>(
            "SELECT state FROM controller_worktree_custody_v1 WHERE workspace_root = ? AND checkout_name = ?",
          )
          .get(workspaceRoot, failed.checkoutName),
      ).toEqual({ state: "RECLAIMED" });
      expect(
        f.controlDb.sqlite
          .query<{ state: string }, [string, string]>(
            "SELECT state FROM controller_worktree_custody_v1 WHERE workspace_root = ? AND checkout_name = ?",
          )
          .get(workspaceRoot, eligible.checkoutName),
      ).toEqual({ state: "RECLAIMED" });
    } finally {
      if (child?.exitCode === null) child.kill("SIGKILL");
      await child?.exited;
      f.controlDb.close();
      f.workerDb.close();
      rmSync(f.directory, { recursive: true, force: true });
    }
  },
  30_000,
);

test.each(["empty", "deferred"] as const)("seven-slot %s worker pump performs only one claim lookup", async (state) => {
  const f = fixture();
  setLocalLaneLimit(f.control, 7);
  if (state === "deferred") {
    const queued = enqueue(f.control);
    f.controlDb.sqlite
      .query("UPDATE review_jobs SET retry_not_before = ? WHERE id = ?")
      .run("2999-01-01T00:00:00.000Z", queued.id);
  }
  const claim = spyOn(f.worker, "claimNextReviewJob");
  let executions = 0;
  const stop = startReviewWorkerLifecycle(f.worker, {
    reviewPollIntervalMs: 60_000,
    executeReview: async () => {
      executions += 1;
      return { verdict: "APPROVED", detail: {} };
    },
  });
  try {
    await stop.startupReady;
    // startupReady means recovery finished, not that the async pump settled.
    await until(() => claim.mock.calls.length > 0);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(claim).toHaveBeenCalledTimes(1);
    expect(executions).toBe(0);
    expect(f.workerDb.sqlite.inTransaction).toBeFalse();
  } finally {
    await stop();
    claim.mockRestore();
    f.controlDb.close();
    f.workerDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("worker pump fills concurrent slots and refills a completion without waiting for the poll timer", async () => {
  const f = fixture();
  setLocalLaneLimit(f.control, 2);
  for (const number of [7, 8, 9]) enqueue(f.control, number);
  const starts: string[] = [];
  const releases = new Map<string, ReturnType<typeof Promise.withResolvers<ReviewExecution>>>();
  const stop = startReviewWorkerLifecycle(f.worker, {
    reviewPollIntervalMs: 60_000,
    executeReview: async (job) => {
      const release = Promise.withResolvers<ReviewExecution>();
      releases.set(job.id, release);
      starts.push(job.id);
      return release.promise;
    },
  });
  try {
    await stop.startupReady;
    await until(() => starts.length === 2);
    expect(occupiedLanes(f.control)).toBe(2);
    releases.get(starts[0]!)!.resolve({ verdict: "APPROVED", detail: {} });
    // until's subsecond bound is well below the 60s timer. The second review
    // remains unresolved throughout, so execution has not been serialized.
    await until(() => starts.length === 3);
    expect(occupiedLanes(f.control)).toBe(2);
    expect(new Set(starts).size).toBe(3);
  } finally {
    const stopping = stop();
    for (const release of releases.values()) release.resolve({ verdict: "APPROVED", detail: {} });
    await stopping;
    f.controlDb.close();
    f.workerDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("worker retries only the same deferred stale session and never restarts a merged terminal job", async () => {
  const f = fixture();
  try {
    const queued = enqueue(f.control);
    let attempts = 0;
    const execute = async (job: ReviewJob): Promise<ReviewExecution> => {
      attempts += 1;
      expect(job.id).toBe(queued.id);
      expect(job.headSha).toBe(queued.headSha);
      expect(job.evidenceEpoch).toBe(queued.evidenceEpoch);
      const detail = {
        phase: "controller",
        code: attempts === 1 ? "review_session_stale" : "review_request_removed",
      } as const;
      return {
        detail,
        completion: {
          kind: attempts === 1 ? "runtime_failure" : "stale_request",
          code: detail.code,
          phase: "controller",
          retry: attempts === 1 ? "defer" : "none",
          detail,
          ...(attempts === 1 ? { retryNotBefore: new Date(Date.now() + 60_000).toISOString() } : {}),
        },
      };
    };
    expect(await runOneReview(f.worker, execute)).toBeTrue();
    expect(await runOneReview(f.worker, execute)).toBeFalse();
    expect(attempts).toBe(1);
    expect(
      f.controlDb.sqlite.query("SELECT state, completion_code FROM review_jobs WHERE id = ?").get(queued.id),
    ).toEqual({ state: "QUEUED", completion_code: "review_session_stale" });
    f.controlDb.sqlite
      .query("UPDATE review_jobs SET retry_not_before = ? WHERE id = ?")
      .run(new Date(Date.now() - 1_000).toISOString(), queued.id);
    expect(await runOneReview(f.worker, execute)).toBeTrue();
    expect(
      f.controlDb.sqlite.query("SELECT state, completion_code FROM review_jobs WHERE id = ?").get(queued.id),
    ).toEqual({ state: "CANCELLED", completion_code: "review_request_removed" });
    expect(await runOneReview(f.worker, execute)).toBeFalse();
    expect(attempts).toBe(2);
    expect(f.controlDb.sqlite.query("SELECT count(*) AS count FROM review_jobs").get()).toEqual({ count: 1 });
  } finally {
    f.controlDb.close();
    f.workerDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("only deadline runs count toward the deadline bound of an evidence epoch", async () => {
  const f = fixture();
  try {
    const queued = enqueue(f.control);
    const outcomes: string[] = ["github_identity_unavailable", "github_identity_unavailable"];
    const execute = async (): Promise<ReviewExecution> => {
      const code = outcomes.shift() ?? "review_session_stale";
      const detail = { phase: "controller", code } as const;
      return {
        detail,
        completion: {
          kind: "runtime_failure",
          code,
          phase: "controller",
          retry: "defer",
          detail,
          retryNotBefore: new Date(Date.now() + 60_000).toISOString(),
        },
      };
    };
    const job = () =>
      f.controlDb.sqlite.query("SELECT state, completion_code FROM review_jobs WHERE id = ?").get(queued.id) as {
        state: string;
        completion_code: string;
      };
    const run = async () => {
      f.controlDb.sqlite.query("UPDATE review_jobs SET retry_not_before = NULL WHERE id = ?").run(queued.id);
      expect(await runOneReview(f.worker, execute)).toBeTrue();
    };
    // Two identity deferrals, then the first deadline: one deadline run so far.
    for (const _ of [1, 2]) await run();
    expect(job()).toEqual({ state: "QUEUED", completion_code: "github_identity_unavailable" });
    await run();
    expect(job()).toEqual({ state: "QUEUED", completion_code: "review_session_stale" });
    await run();
    expect(job()).toEqual({ state: "QUEUED", completion_code: "review_session_stale" });
    // The third deadline run of the epoch is final.
    await run();
    expect(job()).toEqual({ state: "FAILED", completion_code: "review_session_stale" });
    expect(await runOneReview(f.worker, execute)).toBeFalse();
  } finally {
    f.controlDb.close();
    f.workerDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("control-plane bounce and database close preserve a live worker; worker stop leaves monitoring usable", async () => {
  const f = fixture();
  const started = Promise.withResolvers<ReviewJob>();
  const execution = Promise.withResolvers<ReviewExecution>();
  const monitoredAfterStop = Promise.withResolvers<void>();
  const monitoredWhileSaturated = Promise.withResolvers<void>();
  let workerStopped = false;
  let executions = 0;
  let runtimeStops = 0;
  let discoveries = 0;
  let controlStop: DaemonLifecycleStop | undefined;
  let replacementDb: ParangDatabase | undefined;
  let controlClosed = false;
  let workerClosed = false;
  const queued = enqueue(f.control);
  setLocalLaneLimit(f.control, 1);
  const workerStop = startReviewWorkerLifecycle(f.worker, {
    executeReview: async (job) => {
      executions += 1;
      started.resolve(job);
      return execution.promise;
    },
    stopReviewRuntime: async () => {
      runtimeStops += 1;
      execution.reject(new DOMException("operator stopped", "AbortError"));
    },
    reviewPollIntervalMs: 2,
    reviewHeartbeatIntervalMs: 2,
  });
  const runtime = {
    refreshCi: async () => undefined,
    discoverOpenPullRequests: async () => {
      discoveries += 1;
      if (discoveries >= 2 && !workerStopped) monitoredWhileSaturated.resolve();
      if (workerStopped) monitoredAfterStop.resolve();
      return [];
    },
    reconciliationIntervalMs: 2,
    // The control plane must not invoke even an accidentally supplied execution stop hook.
    stopReviewRuntime: async () => {
      runtimeStops += 1;
    },
  };
  try {
    const claimed = await barrier(started.promise);
    controlStop = startDaemonLifecycle(f.control, runtime);
    await controlStop.startupReady;
    expect(f.worker.hasLiveReviewClaim(claimed.id, claimed.claimToken!)).toBe(true);
    await barrier(monitoredWhileSaturated.promise);
    await controlStop();
    f.controlDb.close();
    controlClosed = true;
    expect(f.worker.heartbeatReviewJob(claimed.id, claimed.claimToken!)).toBe("renewed");
    expect(runtimeStops).toBe(0);
    replacementDb = new ParangDatabase(f.path);
    const replacement = new Repositories(replacementDb);
    controlStop = startDaemonLifecycle(replacement, runtime);
    await controlStop.startupReady;
    expect(replacement.dashboardStatus().jobs).toContainEqual(
      expect.objectContaining({ id: queued.id, state: "RUNNING" }),
    );
    expect(executions).toBe(1);
    await workerStop();
    workerStopped = true;
    f.workerDb.close();
    workerClosed = true;
    await barrier(monitoredAfterStop.promise);
    expect(replacement.dashboardStatus().jobs).not.toContainEqual(
      expect.objectContaining({ id: queued.id, state: "RUNNING" }),
    );
    expect(runtimeStops).toBe(1);
  } finally {
    execution.resolve({ verdict: "APPROVED", detail: {} });
    await workerStop();
    await controlStop?.();
    if (!controlClosed) f.controlDb.close();
    if (!workerClosed) f.workerDb.close();
    replacementDb?.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test.each([
  "cancelled_by_dashboard",
  "cancelled_by_chat",
] as const)("%s across SQLite connections revokes the heartbeat and stays terminal", async (reason) => {
  const f = fixture();
  const queued = enqueue(f.control);
  const started = Promise.withResolvers<ReviewJob>();
  const execution = Promise.withResolvers<ReviewExecution>();
  const aborted = Promise.withResolvers<{ claimToken: string; reason: string }>();
  let executions = 0;
  const stop = startReviewWorkerLifecycle(f.worker, {
    executeReview: async (job) => {
      executions += 1;
      started.resolve(job);
      return execution.promise;
    },
    abortReviewJob: (claimToken, reason) => {
      aborted.resolve({ claimToken, reason });
      execution.reject(new DOMException(reason, "AbortError"));
    },
    reviewPollIntervalMs: 2,
    reviewHeartbeatIntervalMs: 2,
  });
  try {
    const claimed = await barrier(started.promise);
    expect(f.control.cancelDashboardJob(queued.id, reason).outcome).toBe("cancelled");
    expect(await barrier(aborted.promise)).toEqual({
      claimToken: claimed.claimToken!,
      reason: "review claim revoked",
    });
    expect(f.worker.hasLiveReviewClaim(claimed.id, claimed.claimToken!)).toBe(false);
    await stop();
    const restarted = startReviewWorkerLifecycle(f.worker, {
      executeReview: async () => {
        executions += 1;
        return { verdict: "APPROVED", detail: {} };
      },
      reviewPollIntervalMs: 2,
    });
    await restarted.startupReady;
    await restarted();
    expect(executions).toBe(1);
    expect(f.control.claimNextReviewJob()).toBeNull();
  } finally {
    execution.resolve({ verdict: "APPROVED", detail: {} });
    await stop();
    f.controlDb.close();
    f.workerDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("failed and generic claim cancellations remain terminal across worker restart", async () => {
  const f = fixture();
  const failed = enqueue(f.control, 7);
  const interrupted = enqueue(f.control, 8);
  let executions = 0;
  const diagnostics: unknown[] = [];
  let stop = startReviewWorkerLifecycle(f.worker, {
    executeReview: async (job) => {
      executions += 1;
      if (job.id === failed.id) throw new Error("model failed");
      throw new DOMException("review claim revoked", "AbortError");
    },
    diagnose: (value) => diagnostics.push(value),
    reviewPollIntervalMs: 2,
  });
  try {
    await until(() => executions === 2 && occupiedLanes(f.control) === 0);
    await stop();
    expect(diagnostics).toHaveLength(1);
    stop = startReviewWorkerLifecycle(f.worker, {
      executeReview: async () => {
        executions += 1;
        return { verdict: "APPROVED", detail: {} };
      },
      reviewPollIntervalMs: 2,
    });
    await stop.startupReady;
    await stop();
    expect(executions).toBe(2);
    expect(f.control.claimNextReviewJob()).toBeNull();
    for (const job of [failed, interrupted])
      expect(f.control.dashboardStatus().jobs).not.toContainEqual(
        expect.objectContaining({ id: job.id, state: "QUEUED" }),
      );
  } finally {
    await stop();
    f.controlDb.close();
    f.workerDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("worker shutdown requeues the running review at once; the next worker start runs it as attempt two", async () => {
  const f = fixture();
  f.control.upsertReviewRequest({
    requestAuthority: "assignment",
    repositoryId: repository.id,
    pullRequestNumber: 5338,
    headSha: "a".repeat(40),
    requestedAt: "2026-09-01T00:00:00.000Z",
    source: "poll",
  });
  const queued = enqueue(f.control, 5338);
  const started = Promise.withResolvers<ReviewJob>();
  const execution = Promise.withResolvers<ReviewExecution>();
  let stop = startReviewWorkerLifecycle(f.worker, {
    executeReview: async (job) => {
      started.resolve(job);
      return execution.promise;
    },
    stopReviewRuntime: async () => execution.reject(new DOMException("review worker shutdown", "AbortError")),
  });
  try {
    const first = await barrier(started.promise);
    await stop();
    const cancelledRun = f.controlDb.sqlite.query("SELECT * FROM review_runs WHERE id = ?").get(first.claimToken!);
    expect(cancelledRun).toMatchObject({
      state: "CANCELLED",
      attempt: 1,
      outcome_kind: "claim_cancelled",
      outcome_code: "claim_cancelled",
    });
    // The same row is queued again, with nothing that defers or blocks its next claim.
    expect(
      f.controlDb.sqlite
        .query("SELECT state, claim_token, error, completion_code, retry_not_before FROM review_jobs WHERE id = ?")
        .get(queued.id),
    ).toEqual({ state: "QUEUED", claim_token: null, error: null, completion_code: null, retry_not_before: null });
    const restarted = Promise.withResolvers<ReviewJob>();
    stop = startReviewWorkerLifecycle(f.worker, {
      executeReview: async (job) => {
        restarted.resolve(job);
        return { verdict: "APPROVED", detail: {} };
      },
    });
    const second = await barrier(restarted.promise);
    await stop();
    expect(second).toMatchObject({
      id: queued.id,
      headSha: first.headSha,
      baseSha: first.baseSha,
      evidenceEpoch: first.evidenceEpoch,
      requestEpoch: first.requestEpoch,
      ciFingerprint: first.ciFingerprint,
      reviewConfigId: first.reviewConfigId,
    });
    expect(second.claimToken).not.toBe(first.claimToken);
    expect(f.controlDb.sqlite.query("SELECT attempt FROM review_runs WHERE id = ?").get(second.claimToken!)).toEqual({
      attempt: 2,
    });
    expect(f.controlDb.sqlite.query("SELECT * FROM review_runs WHERE id = ?").get(first.claimToken!)).toEqual(
      cancelledRun,
    );
    expect(f.controlDb.sqlite.query("SELECT state FROM review_jobs WHERE id = ?").get(queued.id)).toEqual({
      state: "COMPLETED",
    });
  } finally {
    execution.resolve({ verdict: "APPROVED", detail: {} });
    await stop();
    f.controlDb.close();
    f.workerDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

// A terminal result owns its evidence epoch: the daemon CI poller keeps
// observing an open request's passed head, and an identical observation must
// not run the review again. The claim seals the epoch from the raw passed
// fingerprint while admission binds it to the head's latest CI revocation, so
// the histories below differ only in whether such a revocation exists.
const polledPullRequest = 5338;
const polledHead = "a".repeat(40);
const polledRequestAt = "2026-09-01T00:00:00.000Z";
const passedCi = "1".repeat(64);
interface LiveCi {
  readonly status: "PENDING" | "FAILED" | "PASSED";
  readonly ciFingerprint: string;
  readonly description?: typeof description;
  readonly baseSha?: string;
  readonly policyDigest?: string;
}
const passedLive: LiveCi = { status: "PASSED", ciFingerprint: passedCi };

/**
 * One turn of the daemon CI poller for the head, mirroring `refreshPendingCi`
 * -> `applyCiObservation` in src/cli/daemon/lifecycle.ts with the production
 * passed-review dispatcher. The first observation of a head comes from request
 * discovery instead, with the same durable request epoch.
 */
async function pollCiOnce(repositories: Repositories, live: LiveCi): Promise<void> {
  const pending = repositories
    .listPendingCiObservations(4, true)
    .find((entry) => entry.pullRequestNumber === polledPullRequest && entry.headSha === polledHead);
  const reviewRequestAt =
    pending?.reviewRequestAt ??
    repositories
      .listOpenReviewRequests(repository.id)
      .find((request) => request.pullRequestNumber === polledPullRequest && request.headSha === polledHead)
      ?.requestEpoch;
  if (reviewRequestAt === undefined) throw new Error("expected an open request for the polled head");
  const observed = live.description ?? description;
  const baseSha = live.baseSha ?? identity.baseSha;
  const observation: CiObservation = {
    repositoryId: repository.id,
    pullRequestNumber: polledPullRequest,
    headSha: polledHead,
    status: live.status,
    running: false,
    ...(live.status === "PASSED" ? passingCiProof : {}),
    reviewRequestAt,
    ciFingerprint: live.ciFingerprint,
    baseSha,
    reviewConfigId: repository.reviewConfigId,
    policyDigest: live.policyDigest ?? repository.policyDigest,
    snapshotKey: makeDescriptionSnapshotKey({
      repositoryId: repository.id,
      pullRequestNumber: polledPullRequest,
      headSha: polledHead,
      baseSha,
      observedDescriptionDigest: observed.observedDescriptionDigest,
    }),
    observedDescriptionDigest: observed.observedDescriptionDigest,
    projectionDigest: observed.projection.projectionDigest,
    intentProjection: observed.projection,
  };
  if (live.status === "PASSED")
    await createProductionPassedReviewDispatcher(
      repositories,
      live.policyDigest ?? repository.policyDigest,
    )(observation);
  else processCiObservation(repositories, observation);
}

/**
 * A passed head, optionally seen unpassed first, whose one claimed review ends
 * terminally by its own failure, optionally after CI was revoked while it ran
 * (which does not cancel it).
 */
async function polledTerminalReview(
  priorCi: "PENDING" | "FAILED" | undefined,
  terminal: "runtime_failure" | "claim_cancelled" = "runtime_failure",
  revokedMidRun?: "PENDING" | "FAILED",
) {
  const f = fixture();
  let executions = 0;
  const run = async () => {
    await runOneReview(f.worker, async () => {
      executions += 1;
      if (executions === 1 && revokedMidRun !== undefined)
        await pollCiOnce(f.control, { status: revokedMidRun, ciFingerprint: "3".repeat(64) });
      throw terminal === "runtime_failure"
        ? new Error("model backend exploded")
        : new DOMException("review aborted", "AbortError");
    }).catch(() => undefined);
  };
  const jobs = () =>
    f.controlDb.sqlite
      .query<{ state: string; completion_code: string | null }, []>(
        "SELECT state, completion_code FROM review_jobs ORDER BY rowid",
      )
      .all();
  f.control.upsertReviewRequest({
    requestAuthority: "assignment",
    repositoryId: repository.id,
    pullRequestNumber: polledPullRequest,
    headSha: polledHead,
    requestedAt: polledRequestAt,
    source: "poll",
  });
  if (priorCi !== undefined) {
    await pollCiOnce(f.control, { status: priorCi, ciFingerprint: "2".repeat(64) });
    expect(jobs()).toEqual([]);
  }
  await pollCiOnce(f.control, passedLive);
  expect(jobs()).toEqual([{ state: "QUEUED", completion_code: null }]);
  await run();
  const ended = {
    state: terminal === "runtime_failure" ? "FAILED" : "CANCELLED",
    completion_code: terminal,
  };
  expect({ executions, jobs: jobs() }).toEqual({ executions: 1, jobs: [ended] });
  /** Identical polls leave the terminal rows alone and give the worker nothing to run. */
  const expectIdenticalPollsAdmitNothing = async (live: LiveCi, expected: { executions: number; jobs: unknown }) => {
    for (let poll = 0; poll < 4; poll += 1) {
      // The poller still lists the head: only admission can stop the re-run.
      expect(f.control.listPendingCiObservations(4, true)).toMatchObject([
        { pullRequestNumber: polledPullRequest, headSha: polledHead },
      ]);
      await pollCiOnce(f.control, live);
      expect(jobs()).toEqual(expected.jobs as never);
      await run();
      expect({ executions, jobs: jobs() }).toEqual(expected as never);
    }
  };
  const close = () => {
    f.controlDb.close();
    f.workerDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  };
  return { f, run, jobs, ended, executions: () => executions, expectIdenticalPollsAdmitNothing, close };
}

for (const priorCi of [undefined, "PENDING", "FAILED"] as const)
  for (const terminal of ["runtime_failure", "claim_cancelled"] as const)
    test(`identical CI polls do not re-run a review that ended ${terminal} after ${priorCi ?? "no unpassed"} CI`, async () => {
      const t = await polledTerminalReview(priorCi, terminal);
      try {
        await t.expectIdenticalPollsAdmitNothing(passedLive, { executions: 1, jobs: [t.ended] });
        expect(t.f.controlDb.sqlite.query("SELECT attempt, outcome_code FROM review_runs").all()).toEqual([
          { attempt: 1, outcome_code: terminal },
        ]);
      } finally {
        t.close();
      }
    });

for (const priorCi of [undefined, "PENDING"] as const)
  for (const revocation of ["FAILED", "PENDING"] as const)
    test(`a ${revocation} CI revocation after a failed review authorizes exactly one fresh evaluation when the identical CI passes again (${priorCi ?? "no unpassed"} CI first)`, async () => {
      const t = await polledTerminalReview(priorCi);
      try {
        // CI authority is really revoked, observed twice, and then the very
        // same passing authorization returns.
        const revoked: LiveCi = { status: revocation, ciFingerprint: "3".repeat(64) };
        await pollCiOnce(t.f.control, revoked);
        await pollCiOnce(t.f.control, revoked);
        expect(t.jobs()).toEqual([t.ended]);
        await pollCiOnce(t.f.control, passedLive);
        expect(t.jobs()).toEqual([{ state: "QUEUED", completion_code: null }]);
        await t.run();
        expect({ executions: t.executions(), jobs: t.jobs() }).toEqual({ executions: 2, jobs: [t.ended] });
        // That evaluation ran after the revocation, so it owns the evidence.
        await t.expectIdenticalPollsAdmitNothing(passedLive, { executions: 2, jobs: [t.ended] });
      } finally {
        t.close();
      }
    });

for (const priorCi of [undefined, "PENDING"] as const)
  for (const revocation of ["FAILED", "PENDING"] as const)
    test(`a ${revocation} CI revocation while a review runs does not cancel it; after it fails, the identical passing CI authorizes exactly one fresh evaluation (${priorCi ?? "no unpassed"} CI first)`, async () => {
      // The revocation lands mid-run and leaves the claim alone; the review
      // then fails on its own, and ran before the revocation.
      const t = await polledTerminalReview(priorCi, "runtime_failure", revocation);
      try {
        await pollCiOnce(t.f.control, passedLive);
        expect(t.jobs()).toEqual([{ state: "QUEUED", completion_code: null }]);
        await t.run();
        expect({ executions: t.executions(), jobs: t.jobs() }).toEqual({ executions: 2, jobs: [t.ended] });
        await t.expectIdenticalPollsAdmitNothing(passedLive, { executions: 2, jobs: [t.ended] });
      } finally {
        t.close();
      }
    });

const editedPolledDescription = createDescriptionObservationV1({ title: "Worker split", body: "Edited afterwards" });
for (const priorCi of [undefined, "PENDING"] as const)
  for (const [change, live, added] of [
    ["CI authorization", { ...passedLive, ciFingerprint: "4".repeat(64) }, false],
    ["request epoch", passedLive, false],
    ["description", { ...passedLive, description: editedPolledDescription }, false],
    ["base", { ...passedLive, baseSha: "d".repeat(40) }, true],
    ["policy", { ...passedLive, policyDigest: "8".repeat(64) }, false],
  ] as const)
    test(`a changed ${change} still re-admits a failed review exactly once (${priorCi ?? "no unpassed"} CI first)`, async () => {
      const t = await polledTerminalReview(priorCi);
      try {
        if (change === "request epoch")
          t.f.control.upsertReviewRequest({
            requestAuthority: "assignment",
            repositoryId: repository.id,
            pullRequestNumber: polledPullRequest,
            headSha: polledHead,
            requestedAt: "2026-09-02T00:00:00.000Z",
            source: "poll",
          });
        if (change === "policy")
          t.f.control.reconcileRepositoryPolicy(repository.id, repository.reviewConfigId, live.policyDigest);
        await pollCiOnce(t.f.control, live);
        // A changed base is a different durable job; everything else re-admits the same row.
        const admitted = added
          ? [t.ended, { state: "QUEUED", completion_code: null }]
          : [{ state: "QUEUED", completion_code: null }];
        expect(t.jobs()).toEqual(admitted);
        await t.run();
        const settled = added ? [t.ended, t.ended] : [t.ended];
        expect({ executions: t.executions(), jobs: t.jobs() }).toEqual({ executions: 2, jobs: settled });
        await t.expectIdenticalPollsAdmitNothing(live, { executions: 2, jobs: settled });
      } finally {
        t.close();
      }
    });

test.each([
  0, 1,
])("durable concurrency reduction to %i drains without aborting or claiming replacements early", async (target) => {
  const f = fixture();
  setLocalLaneLimit(f.control, 2);
  enqueue(f.control, 7);
  enqueue(f.control, 8);
  enqueue(f.control, 9);
  const releases = new Map<string, ReturnType<typeof Promise.withResolvers<ReviewExecution>>>();
  const starts: string[] = [];
  const aborts: string[] = [];
  const stop = startReviewWorkerLifecycle(f.worker, {
    executeReview: async (job) => {
      const release = Promise.withResolvers<ReviewExecution>();
      releases.set(job.id, release);
      starts.push(job.id);
      return release.promise;
    },
    abortReviewJob: (id) => aborts.push(id),
    reviewPollIntervalMs: 2,
    reviewHeartbeatIntervalMs: 2,
  });
  try {
    await until(() => starts.length === 2);
    setLocalLaneLimit(f.control, target);
    releases.get(starts[0]!)!.resolve({ verdict: "APPROVED", detail: {} });
    await until(() => occupiedLanes(f.control) === 1);
    await Bun.sleep(20);
    expect(starts).toHaveLength(2);
    expect(aborts).toEqual([]);
    releases.get(starts[1]!)!.resolve({ verdict: "APPROVED", detail: {} });
    if (target === 0) {
      await until(() => occupiedLanes(f.control) === 0);
      await Bun.sleep(20);
      expect(starts).toHaveLength(2);
      expect(f.control.dashboardStatus().queueDepth).toBe(1);
      expect(aborts).toEqual([]);
      setLocalLaneLimit(f.control, 1);
    }
    await until(() => starts.length === 3);
    expect(occupiedLanes(f.control)).toBe(1);
    releases.get(starts[2]!)!.resolve({ verdict: "APPROVED", detail: {} });
    await stop();
  } finally {
    for (const release of releases.values()) release.resolve({ verdict: "APPROVED", detail: {} });
    await stop();
    f.controlDb.close();
    f.workerDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("a saved zero pauses eligible work across polls and resumes without restart", async () => {
  const f = fixture();
  const queued = enqueue(f.control);
  setLocalLaneLimit(f.control, 0);
  const claim = spyOn(f.worker, "claimNextReviewJob");
  const starts: string[] = [];
  const execution = Promise.withResolvers<ReviewExecution>();
  const stop = startReviewWorkerLifecycle(f.worker, {
    reviewPollIntervalMs: 2,
    executeReview: async (job) => {
      starts.push(job.id);
      return execution.promise;
    },
  });
  try {
    await stop.startupReady;
    await until(() => claim.mock.calls.length >= 4);
    expect(starts).toEqual([]);
    expect(f.control.dashboardStatus().jobs).toContainEqual(
      expect.objectContaining({ id: queued.id, state: "QUEUED" }),
    );
    expect(f.control.computeEnvironments.get("local")?.laneLimit).toBe(0);
    expect(
      f.workerDb.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM review_runs").get()?.count,
    ).toBe(0);
    setLocalLaneLimit(f.control, 1);
    await until(() => starts.length === 1);
    expect(starts).toEqual([queued.id]);
  } finally {
    execution.resolve({ verdict: "APPROVED", detail: {} });
    await stop();
    claim.mockRestore();
    f.controlDb.close();
    f.workerDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("worker startup terminalizes an expired interrupted claim without retrying it", async () => {
  const f = fixture();
  const queued = enqueue(f.control);
  const claimed = f.control.claimNextReviewJob();
  expect(claimed?.id).toBe(queued.id);
  f.controlDb.sqlite
    .query("UPDATE review_jobs SET lease_expires_at = ? WHERE id = ?")
    .run("2000-01-01T00:00:00.000Z", queued.id);
  const controlStop = startDaemonLifecycle(f.control, {
    reconciliationIntervalMs: 2,
    refreshCi: async () => undefined,
    executeReview: async () => {
      throw new Error("control must not execute reviews");
    },
  });
  await controlStop.startupReady;
  await Bun.sleep(10);
  await controlStop();
  expect(
    f.controlDb.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(queued.id),
  ).toEqual({ state: "RUNNING" });
  let executions = 0;
  const stop = startReviewWorkerLifecycle(f.worker, {
    executeReview: async () => {
      executions += 1;
      return { verdict: "APPROVED", detail: {} };
    },
    reviewPollIntervalMs: 2,
  });
  try {
    await stop.startupReady;
    await stop();
    expect(executions).toBe(0);
    expect(f.control.hasLiveReviewClaim(claimed!.id, claimed!.claimToken!)).toBe(false);
    expect(
      f.controlDb.sqlite
        .query<{ state: string; error: string | null }, [string]>("SELECT state, error FROM review_jobs WHERE id = ?")
        .get(queued.id),
    ).toEqual({ state: "FAILED", error: "runtime_recovery" });
    expect(f.control.claimNextReviewJob()).toBeNull();
  } finally {
    await stop();
    f.controlDb.close();
    f.workerDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("worker periodically terminalizes an expired interrupted claim without a restart", async () => {
  const f = fixture();
  let executions = 0;
  const stop = startReviewWorkerLifecycle(f.worker, {
    executeReview: async () => {
      executions += 1;
      return { verdict: "APPROVED", detail: {} };
    },
    reviewPollIntervalMs: 1_000,
    leaseReconciliationIntervalMs: 2,
  });
  try {
    await stop.startupReady;
    const queued = enqueue(f.control);
    const claimed = f.control.claimNextReviewJob();
    expect(claimed?.id).toBe(queued.id);
    f.controlDb.sqlite
      .query("UPDATE review_jobs SET lease_expires_at = ? WHERE id = ?")
      .run("2000-01-01T00:00:00.000Z", queued.id);
    await until(
      () =>
        f.controlDb.sqlite
          .query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?")
          .get(queued.id)?.state === "FAILED",
    );
    expect(executions).toBe(0);
    expect(f.control.claimNextReviewJob()).toBeNull();
  } finally {
    await stop();
    f.controlDb.close();
    f.workerDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("#310 Local shutdown withdraws its readiness across a concurrent scheduling save", async () => {
  const f = fixture();
  const stop = startReviewWorkerLifecycle(f.worker, {
    executeReview: async () => {
      throw new Error("no jobs expected");
    },
    reviewPollIntervalMs: 60_000,
  });
  try {
    await stop.startupReady;
    const store = f.worker.computeEnvironments;
    const get = store.get.bind(store);
    const original = get("local")!;
    expect(original.status).toBe("ready");
    const hook = spyOn(store, "get").mockImplementationOnce((id) => {
      const snapshot = get(id)!;
      f.control.computeEnvironments.update("local", snapshot.revision, { priority: original.priority + 1 });
      return snapshot;
    });
    try {
      await stop();
    } finally {
      hook.mockRestore();
    }
    expect(get("local")).toMatchObject({
      revision: original.revision + 1,
      status: "offline",
      onlineLanes: 0,
      availableLanes: 0,
    });
    expect(store.listEligible().some((row) => row.id === "local")).toBeFalse();
  } finally {
    await stop();
    f.controlDb.close();
    f.workerDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("immediate shutdown drains startup without claiming queued work", async () => {
  const f = fixture();
  enqueue(f.control);
  let executions = 0;
  const stop = startReviewWorkerLifecycle(f.worker, {
    executeReview: async () => {
      executions += 1;
      return { verdict: "APPROVED", detail: {} };
    },
    reviewPollIntervalMs: 1,
  });
  try {
    await stop();
    await stop.startupReady;
    expect(executions).toBe(0);
    expect(f.control.dashboardStatus().jobs).toContainEqual(expect.objectContaining({ state: "QUEUED" }));
  } finally {
    await stop();
    f.controlDb.close();
    f.workerDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("blocked local registry leaves real remote admission healthy and recovers without changing saved limits", async () => {
  const f = fixture();
  const provider = join(f.directory, "local-provider");
  mkdirSync(provider);
  const preset = "locally-provisioned-review-test";
  await writeFile(join(provider, "models.yml"), "profiles: {}\n");
  const failedProbe = Promise.withResolvers<void>();
  const remoteStarted = Promise.withResolvers<ReviewJob>();
  const localStarted = Promise.withResolvers<ReviewJob>();
  const release = Promise.withResolvers<ReviewExecution>();
  let probes = 0;
  let polls = 0;
  let stop: DaemonLifecycleStop | undefined;
  try {
    const local = f.control.computeEnvironments.get("local")!;
    const saved = f.control.computeEnvironments.update("local", local.revision, { laneLimit: 2, priority: 100 });
    const remote = readyRemote(f.control, 10);
    const first = enqueue(f.control, 201);
    const second = enqueue(f.control, 202);
    const gate = new RateLimitGate();
    spyOn(gate, "isBlocked").mockImplementation(() => {
      polls += 1;
      return false;
    });
    stop = startReviewWorkerLifecycle(f.worker, {
      reviewPollIntervalMs: 5,
      reviewHeartbeatIntervalMs: 5,
      localReadinessProbeIntervalMs: 1_000,
      rateLimitGate: gate,
      probeLocalReadiness: async () => {
        probes += 1;
        try {
          // Use the real SDK registry reader, not a synthetic ready flag.
          await validateConfiguredGjcPreset(preset, provider);
          return { status: "ready" };
        } catch (error) {
          failedProbe.resolve();
          throw new Error(`ghp_private_diagnostic: ${String(error)}`);
        }
      },
      executeReview: async (job) => {
        if (job.environmentId === "local") localStarted.resolve(job);
        else remoteStarted.resolve(job);
        return release.promise;
      },
    });
    await stop.startupReady;
    const admittedRemote = await barrier(remoteStarted.promise, 10_000);
    expect(admittedRemote).toMatchObject({ id: first.id, environmentId: remote.id });
    expect(f.control.computeEnvironments.listReservations(remote.id)).toHaveLength(1);
    await barrier(failedProbe.promise, 10_000);
    await until(() => f.control.computeEnvironments.get("local")!.status === "blocked");
    const beforePolls = polls;
    await until(() => polls >= beforePolls + 8);
    expect(probes).toBe(1); // Heartbeats reuse the expensive probe result.
    expect(f.control.computeEnvironments.get("local")).toMatchObject({
      laneLimit: 2,
      revision: saved.revision,
      onlineLanes: 0,
      availableLanes: 0,
      diagnostic:
        "Local executor provisioning check failed; repair local GJC and sandbox setup. Readiness is retried automatically.",
    });
    expect(JSON.stringify(f.control.computeEnvironments.get("local"))).not.toContain("ghp_private_diagnostic");
    expect(f.controlDb.sqlite.query("SELECT state FROM review_jobs WHERE id=?").get(second.id)).toEqual({
      state: "QUEUED",
    });
    await writeFile(
      join(provider, "models.yml"),
      `profiles:\n  ${preset}:\n    required_providers: [openai-codex]\n    model_mapping:\n      default: openai-codex/gpt-6-luna:low\n`,
    );
    const admittedLocal = await barrier(localStarted.promise, 10_000);
    expect(admittedLocal).toMatchObject({ id: second.id, environmentId: "local" });
    expect(f.control.computeEnvironments.get("local")).toMatchObject({
      laneLimit: 2,
      revision: saved.revision,
      status: "ready",
      onlineLanes: 2,
      diagnostic: null,
    });
    expect(probes).toBe(2);
  } finally {
    release.resolve({ verdict: "APPROVED", detail: {} });
    await stop?.();
    expect(f.control.computeEnvironments.get("local")).toMatchObject({
      laneLimit: 2,
      status: "offline",
      onlineLanes: 0,
    });
    f.workerDb.close();
    f.controlDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
}, 20_000);

function readyRemote(repositories: Repositories, priority = 10, laneLimit = 1) {
  const store = repositories.computeEnvironments;
  let remote = store.add({ label: `Remote ${priority}`, priority, laneLimit, connection: { host: "test-worker" } });
  const algorithm = Buffer.from("ssh-ed25519");
  const length = (size: number) => {
    const value = Buffer.alloc(4);
    value.writeUInt32BE(size);
    return value;
  };
  const encoded = Buffer.concat([length(algorithm.length), algorithm, length(32), Buffer.alloc(32, 7)]);
  const key = {
    publicKey: `ssh-ed25519 ${encoded.toString("base64")}`,
    fingerprint: `SHA256:${createHash("sha256").update(encoded).digest("base64").replace(/=+$/, "")}`,
  };
  store.recordHostKeyCandidate(remote.id, remote.revision, key);
  remote = store.approveHostKey(remote.id, remote.revision, key.fingerprint);
  store.recordObservation(remote.id, {
    configurationRevision: remote.revision,
    agentIncarnation: "test-remote-worker",
    status: "ready",
    ready: true,
    compatible: true,
    reconciled: true,
    heartbeatAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
  });
  return store.get(remote.id)!;
}

function sealReview(repositories: Repositories, job: ReviewJob) {
  if (!job.claimToken || !job.evidenceEpoch) throw new Error("Expected a live publication owner");
  const snapshot = {
    repositoryId: job.repositoryId,
    pullRequestNumber: job.pullRequestNumber,
    headSha: job.headSha,
    baseSha: job.baseSha,
    observedDescriptionDigest: description.observedDescriptionDigest,
    projectionDigest: description.projection.projectionDigest,
    projection: description.projection,
  };
  repositories.insertOrGetReviewDescriptionSnapshot(snapshot);
  const publication: PublicationIntentV2Identity = {
    ...identity,
    channel: "review",
    repositoryId: job.repositoryId,
    pullRequestNumber: job.pullRequestNumber,
    headSha: job.headSha,
    evidenceEpoch: job.evidenceEpoch,
    verdict: "APPROVED",
    ...(job.requestEpoch === undefined ? {} : { requestEpoch: job.requestEpoch }),
    ...(job.ciFingerprint === undefined ? {} : { ciFingerprint: job.ciFingerprint }),
    descriptionSnapshotKey: makeDescriptionSnapshotKey(snapshot),
  };
  const body = `Recovered sealed review\n${publicationMarkerV2(publication)}`;
  const action = repositories.materializePublicationIntentV2({
    ...publication,
    publisherHost: "github.com",
    publisherUserId: "101",
    publisherLogin: "reviewer",
    body,
    nativeAuthority: {
      jobId: job.id,
      jobClaimToken: job.claimToken,
      sourceSnapshotDigest: "2".repeat(64),
      acceptedSynthesisDigest: "3".repeat(64),
      bodyDigest: publicationBodyDigestV2(body),
    },
  });
  return { publication, action, body };
}

test.each([
  ["local", "confirmed"],
  ["local", "expired"],
  ["remote", "confirmed"],
  ["remote", "expired"],
] as const)("%s final heartbeat classifies %s claim", async (environment, scenario) => {
  const f = fixture();
  if (environment === "remote") {
    setLocalLaneLimit(f.control, 0);
    readyRemote(f.control);
  }
  const queued = enqueue(f.control);
  const started = Promise.withResolvers<ReviewJob>();
  const execution = Promise.withResolvers<ReviewExecution>();
  const aborted = Promise.withResolvers<string>();
  const diagnostics: unknown[] = [];
  let executions = 0;
  const stop = startReviewWorkerLifecycle(f.worker, {
    executeReview: async (job) => {
      executions += 1;
      started.resolve(job);
      return execution.promise;
    },
    abortReviewJob: (_token, reason) => aborted.resolve(reason),
    diagnose: ({ error }) => diagnostics.push(error),
    reviewHeartbeatIntervalMs: 2,
    reviewPollIntervalMs: 60_000,
    leaseReconciliationIntervalMs: 60_000,
  });
  try {
    const job = await barrier(started.promise);
    expect(job.environmentId === "local").toBe(environment === "local");
    if (scenario === "confirmed") {
      const { action, publication, body } = sealReview(f.control, job);
      const reservation = f.control.reservePublicationIntentV2(action.intentId, action.actionId, {
        jobId: job.id,
        jobEpoch: job.evidenceEpoch!,
        jobClaimToken: job.claimToken!,
      });
      expect(reservation).not.toBeNull();
      expect(
        f.control.fencePublicationV2({
          ...action,
          actionKey: publicationActionKeyV2(publication),
          bodyDigest: publicationBodyDigestV2(body),
          publisherUserId: "101",
          publisherHost: "github.com",
          claimToken: reservation!.claimToken,
          target: "formal_review",
        }),
      ).toBeTrue();
      expect(
        f.control.confirmPublicationPostV2({
          ...action,
          publicationTarget: "formal_review",
          review: {
            reviewId: 555,
            reviewHeadSha: job.headSha,
            reviewState: "APPROVED",
            submittedAt: new Date().toISOString(),
          },
        }),
      ).toBeTrue();
    } else {
      f.controlDb.sqlite
        .query("UPDATE review_jobs SET lease_expires_at = ? WHERE id = ?")
        .run("2000-01-01T00:00:00.000Z", job.id);
    }
    expect(await barrier(aborted.promise)).toBe(
      scenario === "confirmed" ? "review claim revoked" : "review lease expired",
    );
    expect(diagnostics.map(String)).toEqual(
      scenario === "confirmed" ? [] : [`Error: Review job ${job.id} lease expired`],
    );
    execution.resolve({ verdict: "APPROVED", detail: {} });
    await stop();
    expect(executions).toBe(1);
    if (scenario === "confirmed") {
      expect(
        f.controlDb.sqlite.query("SELECT state, completion_code FROM review_jobs WHERE id = ?").get(queued.id),
      ).toEqual({ state: "COMPLETED", completion_code: "completed_publication" });
      expect(f.control.claimNextReviewJob()).toBeNull();
    }
  } finally {
    execution.resolve({ verdict: "APPROVED", detail: {} });
    await stop();
    f.controlDb.close();
    f.workerDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("environment placement keeps job priority and skips offline hosts and occupied physical reservations", () => {
  const f = fixture();
  try {
    setLocalLaneLimit(f.control, 1);
    const offline = readyRemote(f.control, 100);
    f.controlDb.sqlite
      .query("UPDATE compute_environment_observations SET heartbeat_at=?,expires_at=? WHERE environment_id=?")
      .run("1999-12-31T23:59:00.000Z", "2000-01-01T00:00:00.000Z", offline.id);
    const remote = readyRemote(f.control, 10);
    const low = enqueue(f.control, 1);
    const high = enqueue(f.control, 2);
    f.control.setReviewPriority(high.id, 50);
    const first = f.worker.claimNextReviewJob();
    expect(first).toMatchObject({
      id: high.id,
      environmentId: remote.id,
      environmentIncarnation: "test-remote-worker",
    });
    expect(
      f.worker.computeEnvironments.transitionReservation(first!.claimToken!, "RESERVED", "DISPATCHING", {
        descriptorDigest: "a".repeat(64),
      }),
    ).toBeTrue();
    expect(f.worker.computeEnvironments.transitionReservation(first!.claimToken!, "DISPATCHING", "RUNNING")).toBeTrue();
    f.worker.cancelReviewJob(first!.id, first!.claimToken!, "claim_cancelled");
    // Cancellation revokes logical ownership, not physical occupancy.
    expect(f.control.computeEnvironments.get(remote.id)!.availableLanes).toBe(0);
    const second = f.worker.claimNextReviewJob();
    expect(second).toMatchObject({ id: low.id, environmentId: "local" });
    expect(f.worker.claimNextReviewJob()).toBeNull();
    f.worker.completeReviewJob(second!.id, second!.claimToken!, "APPROVED", {});
    expect(f.control.computeEnvironments.get(remote.id)!.availableLanes).toBe(0);
    // Fresh reconciled evidence restores the saved preferred capacity, without
    // deleting the other host's still-occupied physical attempt.
    f.control.computeEnvironments.recordObservation(offline.id, {
      configurationRevision: offline.revision,
      agentIncarnation: "test-remote-worker",
      status: "ready",
      ready: true,
      compatible: true,
      reconciled: true,
      heartbeatAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    const third = enqueue(f.control, 3);
    const rejoined = f.worker.claimNextReviewJob();
    expect(rejoined).toMatchObject({ id: third.id, environmentId: offline.id });
    f.worker.completeReviewJob(rejoined!.id, rejoined!.claimToken!, "APPROVED", {});
    expect(f.control.computeEnvironments.listReservations(remote.id)[0]!.state).toBe("RUNNING");
    expect(f.worker.computeEnvironments.releaseReservation(first!.claimToken!, "drained")).toBeTrue();
    expect(f.control.computeEnvironments.get(remote.id)!.availableLanes).toBe(1);
  } finally {
    f.workerDb.close();
    f.controlDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("remote lease renewal requires fresh exact supervisor evidence and never replays renewal", () => {
  const f = fixture();
  let restartedDb: ParangDatabase | undefined;
  try {
    const remote = readyRemote(f.control);
    enqueue(f.control);
    const job = f.worker.claimNextReviewJob()!;
    expect(job.environmentId).toBe(remote.id);
    const token = job.claimToken!;
    f.worker.computeEnvironments.transitionReservation(token, "RESERVED", "DISPATCHING", {
      descriptorDigest: "a".repeat(64),
    });
    f.worker.computeEnvironments.transitionReservation(token, "DISPATCHING", "RUNNING");
    const lease = () =>
      f.controlDb.sqlite
        .query<{ lease_expires_at: string }, [string]>("SELECT lease_expires_at FROM review_jobs WHERE id=?")
        .get(job.id)!.lease_expires_at;
    const initial = lease();
    expect(f.worker.heartbeatReviewJob(job.id, token)).toBe("revoked");
    const evidence = {
      environmentId: remote.id,
      agentIncarnation: "test-remote-worker",
      descriptorDigest: "a".repeat(64),
      observedAt: new Date().toISOString(),
      supervisorSequence: 1,
    };
    expect(
      f.worker.heartbeatRemoteReviewJob(job.id, token, { ...evidence, agentIncarnation: "stale-incarnation" }),
    ).toBe("revoked");
    expect(
      f.worker.heartbeatRemoteReviewJob(job.id, token, {
        ...evidence,
        observedAt: new Date(Date.now() - 11_000).toISOString(),
      }),
    ).toBe("revoked");
    expect(
      f.worker.heartbeatRemoteReviewJob(job.id, token, {
        ...evidence,
        observedAt: new Date(Date.now() + 60_000).toISOString(),
      }),
    ).toBe("revoked");
    expect(f.worker.heartbeatRemoteReviewJob(job.id, token, { ...evidence, descriptorDigest: "b".repeat(64) })).toBe(
      "revoked",
    );
    for (const supervisorSequence of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1])
      expect(f.worker.heartbeatRemoteReviewJob(job.id, token, { ...evidence, supervisorSequence })).toBe("revoked");
    expect(lease()).toBe(initial);
    expect(f.worker.heartbeatRemoteReviewJob(job.id, token, evidence, 360_000)).toBe("renewed");
    const renewed = lease();
    expect(renewed > initial).toBeTrue();
    expect(f.worker.heartbeatRemoteReviewJob(job.id, token, evidence, 420_000)).toBe("stale");
    expect(lease()).toBe(renewed);
    restartedDb = new ParangDatabase(f.path);
    const restarted = new Repositories(restartedDb);
    const freshReplay = { ...evidence, observedAt: new Date().toISOString() };
    expect(restarted.heartbeatRemoteReviewJob(job.id, token, freshReplay, 420_000)).toBe("stale");
    expect(restarted.heartbeatRemoteReviewJob(job.id, token, { ...freshReplay, supervisorSequence: 0 }, 420_000)).toBe(
      "stale",
    );
    expect(lease()).toBe(renewed);
    expect(restarted.heartbeatRemoteReviewJob(job.id, token, { ...freshReplay, supervisorSequence: 2 }, 420_000)).toBe(
      "renewed",
    );
    expect(lease() > renewed).toBeTrue();
    f.controlDb.sqlite
      .query("UPDATE review_jobs SET lease_expires_at=? WHERE id=?")
      .run("2000-01-01T00:00:00.000Z", job.id);
    expect(restarted.heartbeatRemoteReviewJob(job.id, token, { ...freshReplay, supervisorSequence: 3 })).toBe(
      "expired",
    );
  } finally {
    restartedDb?.close();
    f.workerDb.close();
    f.controlDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test.each([
  "RUNNING",
  "UNRESOLVED",
  "RELEASED",
] as const)("started remote result accepts after %s and replays without reopening physical occupancy", (state) => {
  const f = fixture();
  let restartedDb: ParangDatabase | undefined;
  try {
    const remote = readyRemote(f.control);
    enqueue(f.control);
    const job = f.worker.claimNextReviewJob()!;
    const token = job.claimToken!;
    expect(
      f.worker.computeEnvironments.transitionReservation(token, "RESERVED", "DISPATCHING", {
        descriptorDigest: "a".repeat(64),
      }),
    ).toBeTrue();
    const startedAt = () =>
      f.controlDb.sqlite
        .query<{ started_at: string | null }, [string]>(
          "SELECT started_at FROM compute_environment_reservations WHERE claim_token=?",
        )
        .get(token)!.started_at;
    expect(startedAt()).toBeNull();
    expect(f.worker.computeEnvironments.transitionReservation(token, "DISPATCHING", "RUNNING")).toBeTrue();
    const originalStart = startedAt();
    expect(originalStart).not.toBeNull();
    const { action } = sealReview(f.worker, job);
    const receipt = {
      claimToken: token,
      environmentId: remote.id,
      agentIncarnation: "test-remote-worker",
      descriptorDigest: "a".repeat(64),
      resultDigest: "b".repeat(64),
      sealIdentityDigest: action.identityDigest,
    };
    if (state !== "RUNNING")
      expect(f.worker.computeEnvironments.transitionReservation(token, "RUNNING", "UNRESOLVED")).toBeTrue();
    if (state === "RELEASED") expect(f.worker.computeEnvironments.releaseReservation(token, "drained")).toBeTrue();
    restartedDb = new ParangDatabase(f.path);
    const restarted = new Repositories(restartedDb);
    for (const conflict of [
      { claimToken: "other-attempt" },
      { environmentId: "local" },
      { agentIncarnation: "other-agent" },
      { descriptorDigest: "c".repeat(64) },
      { sealIdentityDigest: "c".repeat(64) },
      { resultDigest: "invalid" },
    ])
      expect(restarted.acceptComputeResult({ ...receipt, ...conflict })).toBeFalse();
    expect(restarted.readAcceptedComputeResult(token)).toBeNull();
    expect(restarted.acceptComputeResult(receipt)).toBeTrue();
    const accepted = restarted.readAcceptedComputeResult(token);
    expect(accepted).toMatchObject(receipt);
    expect(startedAt()).toBe(originalStart);
    expect(restarted.computeEnvironments.listReservations(remote.id)[0]!.state).toBe(
      state === "RELEASED" ? "RELEASED" : "RESULT_ACCEPTED",
    );
    expect(restarted.computeEnvironments.get(remote.id)!.availableLanes).toBe(state === "RELEASED" ? 1 : 0);
    restarted.computeEnvironments.releaseReservation(token, "drained");
    restarted.completeReviewJob(job.id, token, "APPROVED", {});
    expect(restarted.acceptComputeResult(receipt)).toBeTrue();
    expect(restarted.acceptComputeResult({ ...receipt, resultDigest: "c".repeat(64) })).toBeFalse();
    expect(restarted.acceptComputeResult({ ...receipt, sealIdentityDigest: "c".repeat(64) })).toBeFalse();
    expect(restarted.readAcceptedComputeResult(token)).toEqual(accepted);
    expect(restarted.computeEnvironments.listReservations(remote.id)[0]!.state).toBe("RELEASED");
    expect(f.controlDb.sqlite.query("SELECT count(*) AS count FROM review_publication_intents").get()).toEqual({
      count: 1,
    });
    expect(
      f.controlDb.sqlite.query("SELECT count(*) AS count FROM action_reservations WHERE state='POST_FENCED'").get(),
    ).toEqual({ count: 0 });
  } finally {
    restartedDb?.close();
    f.workerDb.close();
    f.controlDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("negative receipt migration upgrades a true v106 database without guessing historical ACKs", () => {
  const directory = mkdtempSync(join(tmpdir(), "parang-negative-receipt-upgrade-"));
  const path = join(directory, "v106.sqlite");
  const legacy = new Database(path, { create: true, strict: true });
  let upgraded: ParangDatabase | undefined;
  try {
    legacy.exec(
      "BEGIN IMMEDIATE; CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,applied_at TEXT NOT NULL)",
    );
    for (const migration of migrations.filter(({ version }) => version <= 106)) {
      if (migration.version === 72) legacy.exec("PRAGMA legacy_alter_table=ON");
      legacy.exec(migration.sql);
      if (migration.version === 72) legacy.exec("PRAGMA legacy_alter_table=OFF");
      legacy.query("INSERT INTO schema_migrations VALUES (?,?)").run(migration.version, "2026-01-01T00:00:00.000Z");
    }
    expect(
      createHash("sha256")
        .update(migrations.find(({ version }) => version === 106)!.sql)
        .digest("hex"),
    ).toBe("c6ccd932c37ea1c1e904cbf21d9178bed5d80ef66e1417f335486c6c42d9c65e");
    const at = "2026-01-01T00:00:00.000Z";
    legacy
      .query(`INSERT INTO repositories
      (id,provider,external_id,owner,name,default_branch,created_at,updated_at)
      VALUES ('legacy-repo','github','acme/widget','acme','widget','main',?,?)`)
      .run(at, at);
    legacy
      .query(`INSERT INTO compute_environments
      (id,label,kind,enabled,lane_limit,priority,revision,connection_json,created_at,updated_at)
      VALUES ('legacy-remote','Remote','ssh',1,1,0,1,'{"host":"test-worker"}',?,?)`)
      .run(at, at);
    for (const [index, kind] of ["orphan", "normal"].entries()) {
      legacy
        .query(`INSERT INTO review_jobs
        (id,repository_id,pull_request_number,head_sha,base_sha,review_config_id,state,requested_at,completion_code)
        VALUES (?,'legacy-repo',?,?,?,?,?,?,?)`)
        .run(
          `job-${kind}`,
          index + 1,
          "a".repeat(40),
          "b".repeat(40),
          "c".repeat(64),
          kind === "orphan" ? "QUEUED" : "COMPLETED",
          at,
          kind === "orphan" ? "review_analysis_failed" : "review_submitted",
        );
      legacy
        .query(`INSERT INTO review_runs
        (id,job_id,attempt,state,started_at,finished_at,outcome_kind,outcome_code)
        VALUES (?,?,1,?,?,?,?,?)`)
        .run(
          `claim-${kind}`,
          `job-${kind}`,
          kind === "orphan" ? "FAILED" : "COMPLETED",
          at,
          at,
          kind === "orphan" ? "runtime_failure" : "review_submitted",
          kind === "orphan" ? "review_analysis_failed" : "review_submitted",
        );
      legacy
        .query(`INSERT INTO compute_environment_reservations
        (claim_token,job_id,environment_id,configuration_revision,configuration_json,state,agent_id,
          agent_incarnation,descriptor_digest,result_digest,seal_identity_digest,started_at,accepted_at,reserved_at,updated_at)
        VALUES (?,?,'legacy-remote',1,'{}','RELEASED','stable-legacy-agent','original-incarnation',?,?,?,?,?,?,?)`)
        .run(
          `claim-${kind}`,
          `job-${kind}`,
          "d".repeat(64),
          kind === "normal" ? "e".repeat(64) : null,
          kind === "normal" ? "f".repeat(64) : null,
          at,
          kind === "normal" ? at : null,
          at,
          at,
        );
    }
    legacy.exec("COMMIT; PRAGMA foreign_keys=ON");
    expect(legacy.query("SELECT max(version) AS version FROM schema_migrations").get()).toEqual({ version: 106 });
    expect(
      legacy.query("SELECT name FROM sqlite_master WHERE name='compute_negative_result_receipts'").get(),
    ).toBeNull();
    const tables = ["review_jobs", "review_runs", "compute_environment_reservations", "compute_environments"];
    const before = tables.map((table) => legacy.query(`SELECT * FROM ${table} ORDER BY rowid`).all());
    legacy.close();
    upgraded = new ParangDatabase(path);
    expect(upgraded.sqlite.query("SELECT max(version) AS version FROM schema_migrations").get()).toEqual({
      version: SCHEMA_VERSION,
    });
    expect(tables.map((table) => upgraded!.sqlite.query(`SELECT * FROM ${table} ORDER BY rowid`).all())).toEqual(
      before,
    );
    expect(upgraded.sqlite.query("SELECT count(*) AS count FROM compute_negative_result_receipts").get()).toEqual({
      count: 0,
    });
    expect(upgraded.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
    const repositories = new Repositories(upgraded);
    expect(repositories.readAcceptedComputeResult("claim-normal")).toMatchObject({
      resultDigest: "e".repeat(64),
      acceptedAt: at,
    });
    expect(repositories.readNegativeComputeResult("claim-orphan")).toBeNull();
    expect(
      repositories.recordNegativeComputeResult({
        claimToken: "claim-orphan",
        jobId: "job-orphan",
        environmentId: "legacy-remote",
        agentId: "stable-legacy-agent",
        agentIncarnation: "original-incarnation",
        descriptorDigest: "d".repeat(64),
        resultDigest: "9".repeat(64),
        outcome: { kind: "analysis_process_failed", reason: "Remote analysis process failed" },
      }),
    ).toBeFalse();
  } finally {
    legacy.close();
    upgraded?.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

function negativeComputeAttempt(f: ReturnType<typeof fixture>, started = true, captureAgentId = true) {
  const remote = readyRemote(f.control);
  enqueue(f.control);
  const job = f.worker.claimNextReviewJob()!;
  const receipt = {
    claimToken: job.claimToken!,
    jobId: job.id,
    environmentId: remote.id,
    agentId: "stable-test-agent",
    agentIncarnation: "test-remote-worker",
    descriptorDigest: "a".repeat(64),
    resultDigest: "b".repeat(64),
    outcome: { kind: "analysis_process_failed" as const, reason: "Remote analysis process failed" },
  };
  expect(
    f.worker.computeEnvironments.transitionReservation(receipt.claimToken, "RESERVED", "DISPATCHING", {
      descriptorDigest: receipt.descriptorDigest,
      ...(captureAgentId ? { agentId: receipt.agentId } : {}),
    }),
  ).toBeTrue();
  if (started)
    expect(f.worker.computeEnvironments.transitionReservation(receipt.claimToken, "DISPATCHING", "RUNNING")).toBeTrue();
  return { remote, job, receipt };
}

test.each([
  "RUNNING",
  "UNRESOLVED",
  "RELEASED",
] as const)("negative remote receipt survives restart and %s without acceptance, publication, occupancy, or lease authority", (state) => {
  const f = fixture();
  let restartedDb: ParangDatabase | undefined;
  try {
    const { remote, job, receipt } = negativeComputeAttempt(f);
    const token = receipt.claimToken;
    if (state !== "RUNNING")
      expect(f.worker.computeEnvironments.transitionReservation(token, "RUNNING", "UNRESOLVED")).toBeTrue();
    if (state === "RELEASED") expect(f.worker.computeEnvironments.releaseReservation(token, "drained")).toBeTrue();
    const before = f.controlDb.sqlite
      .query("SELECT * FROM compute_environment_reservations WHERE claim_token=?")
      .get(token);
    const lease = f.controlDb.sqlite.query("SELECT lease_expires_at FROM review_jobs WHERE id=?").get(job.id);
    expect(f.worker.recordNegativeComputeResult(receipt)).toBeTrue();
    expect(f.worker.readNegativeComputeResult(token)).toMatchObject(receipt);
    expect(
      f.controlDb.sqlite.query("SELECT * FROM compute_environment_reservations WHERE claim_token=?").get(token),
    ).toEqual(before);
    expect(f.controlDb.sqlite.query("SELECT lease_expires_at FROM review_jobs WHERE id=?").get(job.id)).toEqual(lease);
    expect(f.worker.readAcceptedComputeResult(token)).toBeNull();
    expect(f.worker.computeEnvironments.get(remote.id)!.availableLanes).toBe(state === "RELEASED" ? 1 : 0);
    for (const table of ["review_publication_intents", "action_reservations", "outbox"])
      expect(f.controlDb.sqlite.query(`SELECT count(*) AS count FROM ${table}`).get()).toEqual({ count: 0 });
    restartedDb = new ParangDatabase(f.path);
    const restarted = new Repositories(restartedDb);
    const persisted = restarted.readNegativeComputeResult(token)!;
    expect(persisted).toMatchObject(receipt);
    // A successor can recover the typed failure after the agent has discarded its result bytes.
    expect(persisted.outcome.kind).toBe("analysis_process_failed");
    expect(
      restarted.deferReviewJob(job.id, token, {
        kind: "runtime_failure",
        code: "review_analysis_failed",
        retry: "defer",
        phase: "controller",
        detail: { code: "review_analysis_failed" },
      }),
    ).toBeTrue();
    expect(f.controlDb.sqlite.query("SELECT state,completion_code FROM review_jobs WHERE id=?").get(job.id)).toEqual({
      state: "QUEUED",
      completion_code: "review_analysis_failed",
    });
    expect(restarted.recordNegativeComputeResult(receipt)).toBeTrue();
    for (const conflict of [
      { jobId: "other-job" },
      { environmentId: "local" },
      { agentId: "other-agent" },
      { agentIncarnation: "new-incarnation" },
      { descriptorDigest: "c".repeat(64) },
      { resultDigest: "c".repeat(64) },
      { outcome: { kind: "environment_fault" as const, reason: "Remote executor reported an environment fault" } },
    ])
      expect(restarted.recordNegativeComputeResult({ ...receipt, ...conflict })).toBeFalse();
    expect(restarted.readNegativeComputeResult(token)).toEqual(persisted);
    expect(() =>
      f.controlDb.sqlite
        .query("UPDATE compute_negative_result_receipts SET result_digest=? WHERE claim_token=?")
        .run("c".repeat(64), token),
    ).toThrow("immutable");
  } finally {
    restartedDb?.close();
    f.workerDb.close();
    f.controlDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test.each([
  "identity",
  "missing_identity",
  "incarnation",
  "descriptor",
  "job",
  "unstarted",
  "unstarted_unresolved",
  "unstarted_released",
  "invalid_digest",
  "expired",
  "cancelled",
  "superseded",
  "accepted",
  "post_fenced",
])("first negative receipt rejects %s proof without creating ACK authority", (failure) => {
  const f = fixture();
  try {
    const { job, receipt } = negativeComputeAttempt(
      f,
      !failure.startsWith("unstarted"),
      failure !== "missing_identity",
    );
    let input = receipt;
    if (failure === "unstarted_unresolved")
      f.worker.computeEnvironments.transitionReservation(receipt.claimToken, "DISPATCHING", "UNRESOLVED");
    if (failure === "unstarted_released")
      f.worker.computeEnvironments.releaseReservation(receipt.claimToken, "drained");
    if (failure === "invalid_digest") input = { ...receipt, resultDigest: "invalid" };
    if (failure === "identity") input = { ...receipt, agentId: "different-stable-agent" };
    if (failure === "incarnation") input = { ...receipt, agentIncarnation: "new-incarnation" };
    if (failure === "descriptor") input = { ...receipt, descriptorDigest: "c".repeat(64) };
    if (failure === "job") input = { ...receipt, jobId: "different-job" };
    if (failure === "expired")
      f.controlDb.sqlite
        .query("UPDATE review_jobs SET lease_expires_at=? WHERE id=?")
        .run("2000-01-01T00:00:00.000Z", job.id);
    if (failure === "cancelled") f.worker.cancelReviewJob(job.id, receipt.claimToken, "claim_cancelled");
    if (failure === "superseded")
      f.controlDb.sqlite.query("UPDATE review_jobs SET claim_token=? WHERE id=?").run("successor", job.id);
    if (failure === "accepted" || failure === "post_fenced") {
      const { action, publication, body } = sealReview(f.worker, job);
      if (failure === "accepted")
        expect(f.worker.acceptComputeResult({ ...receipt, sealIdentityDigest: action.identityDigest })).toBeTrue();
      else {
        const reservation = f.worker.reservePublicationIntentV2(action.intentId, action.actionId, {
          jobId: job.id,
          jobEpoch: job.evidenceEpoch!,
          jobClaimToken: receipt.claimToken,
        })!;
        expect(
          f.worker.fencePublicationV2({
            ...action,
            publisherHost: "github.com",
            publisherUserId: "101",
            actionKey: publicationActionKeyV2(publication),
            bodyDigest: publicationBodyDigestV2(body),
            claimToken: reservation.claimToken,
            target: "formal_review",
          }),
        ).toBeTrue();
      }
    }
    expect(f.worker.recordNegativeComputeResult(input)).toBeFalse();
    expect(f.worker.readNegativeComputeResult(receipt.claimToken)).toBeNull();
  } finally {
    f.workerDb.close();
    f.controlDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("remote checkout policy block settles through worker and restart with exact custody and an independently fenced notice", async () => {
  const f = fixture();
  let restartedDb: ParangDatabase | undefined;
  try {
    const remote = readyRemote(f.control);
    const requestEpoch = "2026-12-07T00:00:00.000Z";
    const gitDir = join(f.directory, "policy-evidence.git");
    mkdirSync(gitDir);
    const git = (args: string[], stdin?: string): string => {
      const result = Bun.spawnSync(["git", ...args], {
        cwd: gitDir,
        env: {
          PATH: process.env.PATH,
          HOME: "/dev/null",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_AUTHOR_NAME: "Policy fixture",
          GIT_AUTHOR_EMAIL: "fixture@example.invalid",
          GIT_COMMITTER_NAME: "Policy fixture",
          GIT_COMMITTER_EMAIL: "fixture@example.invalid",
        },
        ...(stdin === undefined ? {} : { stdin: Buffer.from(stdin) }),
      });
      if (result.exitCode !== 0) throw new Error(result.stderr.toString());
      return result.stdout.toString().trim();
    };
    git(["init", "--bare", "--quiet"]);
    const emptyTree = git(["mktree"], "");
    const baseSha = git(["commit-tree", emptyTree], "base\n");
    const blob = git(["hash-object", "-w", "--stdin"], "policy fixture\n");
    const configTree = git(["mktree"], `100644 blob ${blob}\tfixture.txt\n`);
    const headTree = git(["mktree"], `040000 tree ${configTree}\t.gjc\n`);
    const headSha = git(["commit-tree", headTree, "-p", baseSha], "head\n");
    git(["update-ref", "refs/heads/fixture", headSha]);
    f.control.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
      requestEpoch,
      requestAuthority: "assignment",
    });
    f.control.insertOrGetReviewDescriptionSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      baseSha,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      projection: description.projection,
    });
    const queued = f.control.recordCiAndEnqueue(
      repository.id,
      7,
      headSha,
      "PASSED",
      undefined,
      {
        ...identity,
        baseSha,
        requestEpoch,
      },
      false,
      false,
      0,
      undefined,
      { reviewConfigId: identity.reviewConfigId, policyDigest: identity.policyDigest, ...passingCiProof },
    )!;
    let claimToken = "";
    expect(
      await runOneReview(f.worker, async (job) => {
        if (!job.claimToken || !job.evidenceEpoch || !job.policyDigest)
          throw new Error("Remote block integration requires a complete admitted claim");
        claimToken = job.claimToken;
        const descriptorDigest = "d".repeat(64);
        expect(
          f.worker.computeEnvironments.transitionReservation(claimToken, "RESERVED", "DISPATCHING", {
            descriptorDigest,
            agentId: "stable-test-agent",
          }),
        ).toBeTrue();
        expect(f.worker.computeEnvironments.transitionReservation(claimToken, "DISPATCHING", "RUNNING")).toBeTrue();
        const checkoutPolicyBlock = await verifyRemoteCheckoutPolicyBlock({
          attemptId: claimToken,
          headSha: job.headSha,
          baseSha: job.baseSha!,
          source: {
            attemptId: claimToken,
            generationId: "worker-fixture",
            gitDir,
            graph: { headSha, baseSha, mergeBaseSha: baseSha },
          },
          block: {
            schemaVersion: 1,
            checkoutPolicyDigest: CHECKOUT_POLICY_DIGEST,
            blockedInputsDigest: sha256Hex(canonicalizeJson(["fixture.txt"])),
            paths: [".gjc/fixture.txt"],
            omittedPathCount: 0,
          },
          runner: bunCommandRunner,
          signal: new AbortController().signal,
        });
        expect(
          f.worker.recordNegativeComputeResult({
            claimToken,
            jobId: job.id,
            environmentId: remote.id,
            agentId: "stable-test-agent",
            agentIncarnation: "test-remote-worker",
            descriptorDigest,
            resultDigest: "e".repeat(64),
            outcome: { kind: "checkout_policy_blocked", checkoutPolicyBlock },
          }),
        ).toBeTrue();
        // Result may be retained first, but scheduler settlement follows real
        // authenticated host custody. Neither receipt alone invents a local row.
        expect(
          new RemoteWorktreeCustody(f.workerDb).recordHeld(
            {
              version: 1,
              type: "worktree_custody",
              environmentId: remote.id,
              agentIncarnation: "test-remote-worker",
              attemptId: claimToken,
              descriptorDigest,
              markerDigest: sha256Hex(agentWorktreeMarker(remote.id, claimToken, descriptorDigest)),
              workspaceRoot: "/remote/test/workspaces",
              checkoutName: claimToken,
              drained: true,
              custodyDisposition: "normal_success",
            },
            claimToken,
            "test-remote-worker",
          ),
        ).toBeTrue();
        expect(f.worker.computeEnvironments.releaseReservation(claimToken, "drained")).toBeTrue();
        return {
          detail: { phase: "controller", code: "checkout_policy_blocked" },
          completion: {
            kind: "blocked",
            code: "checkout_policy_blocked",
            retry: "none",
            phase: "controller",
            detail: { phase: "controller", code: "checkout_policy_blocked" },
            checkoutPolicyBlock,
            evidenceEpoch: job.evidenceEpoch,
            ...(job.requestEpoch === undefined ? {} : { requestEpoch: job.requestEpoch }),
            ...(job.ciFingerprint === undefined ? {} : { ciFingerprint: job.ciFingerprint }),
            policyDigest: job.policyDigest,
          },
          checkoutPolicyNoticePublisher: {
            publisherUserId: "101",
            publisherHost: "github.com",
            publisherLogin: "reviewer",
          },
        };
      }),
    ).toBeTrue();
    restartedDb = new ParangDatabase(f.path);
    const restarted = new Repositories(restartedDb);
    expect(
      f.controlDb.sqlite
        .query("SELECT state,completion_code,error,claim_token FROM review_jobs WHERE id=?")
        .get(queued.id),
    ).toEqual({ state: "CANCELLED", completion_code: "checkout_policy_blocked", error: null, claim_token: null });
    expect(restarted.readNegativeComputeResult(claimToken)?.outcome.kind).toBe("checkout_policy_blocked");
    expect(restarted.readAcceptedComputeResult(claimToken)).toBeNull();
    expect(occupiedLanes(restarted)).toBe(0);
    expect(restarted.dashboardStatus().cards).toEqual([expect.objectContaining({ tag: "BLOCKED" })]);
    for (const table of [
      "controller_worktree_custody_v1",
      "review_publication_intents",
      "action_reservations",
      "outbox",
    ])
      expect(f.controlDb.sqlite.query(`SELECT * FROM ${table}`).all()).toEqual([]);
    expect(new RemoteWorktreeCustody(restartedDb).listHeld()).toEqual([
      expect.objectContaining({ state: "HELD", custodyDisposition: "normal_success" }),
    ]);
    const notices = restarted.listPendingCheckoutPolicyNotices();
    expect(notices).toHaveLength(1);
    const noticeClaim = restarted.claimCheckoutPolicyNotice(notices[0]!.id)!;
    expect(noticeClaim).not.toBeNull();
    expect(restarted.fenceCheckoutPolicyNotice(noticeClaim)).toBeTrue();
    expect(restartedDb.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally {
    restartedDb?.close();
    f.workerDb.close();
    f.controlDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("negative receipt rejects unnormalized data and preserves a validated bounded checkout block", () => {
  const f = fixture();
  try {
    const { receipt, job } = negativeComputeAttempt(f);
    for (const outcome of [
      { kind: "analysis_completed", reason: "success" },
      { kind: "analysis_process_failed", reason: "ghp_private_remote_diagnostic" },
      { kind: "environment_fault", reason: "x".repeat(50_000) },
      { kind: "checkout_policy_blocked", checkoutPolicyBlock: { schemaVersion: 1 } },
      { ...receipt.outcome, analysis: "untrusted payload" },
    ])
      expect(
        f.worker.recordNegativeComputeResult({ ...receipt, outcome: outcome as typeof receipt.outcome }),
      ).toBeFalse();
    const checkoutPolicyBlock = {
      schemaVersion: 1 as const,
      checkoutPolicyDigest: CHECKOUT_POLICY_DIGEST,
      blockedInputsDigest: "c".repeat(64),
      paths: [".gjc/config.json"],
      omittedPathCount: 3,
    };
    const negative = { ...receipt, outcome: { kind: "checkout_policy_blocked" as const, checkoutPolicyBlock } };
    expect(f.worker.recordNegativeComputeResult(negative)).toBeTrue();
    expect(f.worker.readNegativeComputeResult(receipt.claimToken)).toMatchObject(negative);
    const { action } = sealReview(f.worker, job);
    expect(f.worker.acceptComputeResult({ ...receipt, sealIdentityDigest: action.identityDigest })).toBeFalse();
    expect(f.worker.readAcceptedComputeResult(receipt.claimToken)).toBeNull();
    expect(
      f.controlDb.sqlite
        .query(
          "SELECT accepted_at,seal_identity_digest,result_digest FROM compute_environment_reservations WHERE claim_token=?",
        )
        .get(receipt.claimToken),
    ).toEqual({ accepted_at: null, seal_identity_digest: null, result_digest: null });
    // Even a later seal cannot transform a negative ACK into positive recovery authority.
    f.worker.computeEnvironments.releaseReservation(receipt.claimToken, "drained");
    f.controlDb.sqlite
      .query("UPDATE review_jobs SET lease_expires_at=? WHERE id=?")
      .run("2000-01-01T00:00:00.000Z", job.id);
    expect(f.worker.recordNegativeComputeResult(negative)).toBeTrue();
    expect(
      JSON.stringify(f.controlDb.sqlite.query("SELECT * FROM compute_negative_result_receipts").all()),
    ).not.toContain("ghp_private");
  } finally {
    f.workerDb.close();
    f.controlDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("preparing reconciliation restores only an exact never-started reservation and retains later start proof", () => {
  const f = fixture();
  try {
    readyRemote(f.control);
    enqueue(f.control);
    const job = f.worker.claimNextReviewJob()!;
    const token = job.claimToken!;
    const store = f.worker.computeEnvironments;
    const exact = { descriptorDigest: "a".repeat(64), agentIncarnation: "test-remote-worker" };
    store.transitionReservation(token, "RESERVED", "DISPATCHING", exact);
    store.transitionReservation(token, "DISPATCHING", "UNRESOLVED");
    expect(
      store.transitionReservation(token, "UNRESOLVED", "DISPATCHING", { ...exact, agentIncarnation: "other-agent" }),
    ).toBeFalse();
    expect(
      store.transitionReservation(token, "UNRESOLVED", "DISPATCHING", { ...exact, descriptorDigest: "c".repeat(64) }),
    ).toBeFalse();
    expect(
      store.transitionReservation(token, "UNRESOLVED", "DISPATCHING", { descriptorDigest: exact.descriptorDigest }),
    ).toBeFalse();
    expect(store.transitionReservation(token, "UNRESOLVED", "DISPATCHING", exact)).toBeTrue();
    expect(
      f.controlDb.sqlite
        .query("SELECT started_at FROM compute_environment_reservations WHERE claim_token=?")
        .get(token),
    ).toEqual({ started_at: null });
    expect(store.transitionReservation(token, "DISPATCHING", "RUNNING")).toBeTrue();
    const start = f.controlDb.sqlite
      .query("SELECT started_at FROM compute_environment_reservations WHERE claim_token=?")
      .get(token);
    store.transitionReservation(token, "RUNNING", "UNRESOLVED");
    expect(store.transitionReservation(token, "UNRESOLVED", "DISPATCHING", exact)).toBeFalse();
    expect(store.transitionReservation(token, "UNRESOLVED", "RUNNING", exact)).toBeTrue();
    expect(
      f.controlDb.sqlite
        .query("SELECT started_at FROM compute_environment_reservations WHERE claim_token=?")
        .get(token),
    ).toEqual(start);
  } finally {
    f.workerDb.close();
    f.controlDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test.each([
  "RESERVED",
  "DISPATCHING",
  "UNRESOLVED",
  "RELEASED",
] as const)("never-started remote %s cannot turn a sealed candidate into an accepted result", (state) => {
  const f = fixture();
  try {
    const remote = readyRemote(f.control);
    enqueue(f.control);
    const job = f.worker.claimNextReviewJob()!;
    const token = job.claimToken!;
    if (state !== "RESERVED")
      f.worker.computeEnvironments.transitionReservation(token, "RESERVED", "DISPATCHING", {
        descriptorDigest: "a".repeat(64),
      });
    const { action } = sealReview(f.worker, job);
    if (state === "UNRESOLVED") f.worker.computeEnvironments.transitionReservation(token, "DISPATCHING", "UNRESOLVED");
    if (state === "RELEASED") f.worker.computeEnvironments.releaseReservation(token, "drained");
    expect(
      f.worker.acceptComputeResult({
        claimToken: token,
        environmentId: remote.id,
        agentIncarnation: "test-remote-worker",
        descriptorDigest: "a".repeat(64),
        resultDigest: "b".repeat(64),
        sealIdentityDigest: action.identityDigest,
      }),
    ).toBeFalse();
    expect(f.worker.readAcceptedComputeResult(token)).toBeNull();
    expect(f.worker.computeEnvironments.listReservations(remote.id)[0]!.state).toBe(state);
    expect(
      f.controlDb.sqlite
        .query("SELECT started_at FROM compute_environment_reservations WHERE claim_token=?")
        .get(token),
    ).toEqual({ started_at: null });
  } finally {
    f.workerDb.close();
    f.controlDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test.each([
  "expired",
  "cancelled",
  "superseded",
] as const)("unaccepted drained result rejects its %s logical claim", (failure) => {
  const f = fixture();
  try {
    const remote = readyRemote(f.control);
    enqueue(f.control);
    const job = f.worker.claimNextReviewJob()!;
    const token = job.claimToken!;
    f.worker.computeEnvironments.transitionReservation(token, "RESERVED", "DISPATCHING", {
      descriptorDigest: "a".repeat(64),
    });
    f.worker.computeEnvironments.transitionReservation(token, "DISPATCHING", "RUNNING");
    const { action } = sealReview(f.worker, job);
    f.worker.computeEnvironments.releaseReservation(token, "drained");
    if (failure === "expired")
      f.controlDb.sqlite
        .query("UPDATE review_jobs SET lease_expires_at=? WHERE id=?")
        .run("2000-01-01T00:00:00.000Z", job.id);
    else if (failure === "cancelled") f.worker.cancelReviewJob(job.id, token, "claim_cancelled");
    else f.controlDb.sqlite.query("UPDATE review_jobs SET claim_token=? WHERE id=?").run("successor-claim", job.id);
    expect(
      f.worker.acceptComputeResult({
        claimToken: token,
        environmentId: remote.id,
        agentIncarnation: "test-remote-worker",
        descriptorDigest: "a".repeat(64),
        resultDigest: "b".repeat(64),
        sealIdentityDigest: action.identityDigest,
      }),
    ).toBeFalse();
    expect(f.worker.readAcceptedComputeResult(token)).toBeNull();
    expect(f.worker.computeEnvironments.listReservations(remote.id)[0]!.state).toBe("RELEASED");
  } finally {
    f.workerDb.close();
    f.controlDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test.each([
  "before_receipt",
  "after_receipt",
  "mismatched_receipt",
] as const)("remote sealed crash recovery %s guards the successor's actual read path", (crash) => {
  const f = fixture();
  let restartedDb: ParangDatabase | undefined;
  try {
    const remote = readyRemote(f.control);
    enqueue(f.control);
    const job = f.worker.claimNextReviewJob()!;
    const token = job.claimToken!;
    f.worker.computeEnvironments.transitionReservation(token, "RESERVED", "DISPATCHING", {
      descriptorDigest: "a".repeat(64),
    });
    f.worker.computeEnvironments.transitionReservation(token, "DISPATCHING", "RUNNING");
    const { publication, action, body } = sealReview(f.worker, job);
    const receipt = {
      claimToken: token,
      environmentId: remote.id,
      agentIncarnation: "test-remote-worker",
      descriptorDigest: "a".repeat(64),
      resultDigest: "b".repeat(64),
      sealIdentityDigest: action.identityDigest,
    };
    // The live owner can read its own candidate for validation, but that is not
    // an acceptance receipt and cannot authorize a successor's recovery.
    expect(
      f.worker.readSealedNativePublicationV2({ ...publication, jobId: job.id, jobClaimToken: token }),
    ).toMatchObject({ body });
    if (crash !== "before_receipt") expect(f.worker.acceptComputeResult(receipt)).toBeTrue();
    if (crash === "mismatched_receipt")
      f.controlDb.sqlite
        .query("UPDATE compute_environment_reservations SET seal_identity_digest=? WHERE claim_token=?")
        .run("c".repeat(64), token);
    f.worker.computeEnvironments.releaseReservation(token, "drained");
    restartedDb = new ParangDatabase(f.path);
    const restarted = new Repositories(restartedDb);
    if (crash === "after_receipt") {
      expect(restarted.acceptComputeResult(receipt)).toBeTrue();
      expect(restarted.acceptComputeResult({ ...receipt, resultDigest: "c".repeat(64) })).toBeFalse();
    } else
      expect(
        restarted.acceptComputeResult(
          crash === "before_receipt" ? { ...receipt, sealIdentityDigest: "c".repeat(64) } : receipt,
        ),
      ).toBeFalse();
    f.controlDb.sqlite
      .query("UPDATE review_jobs SET lease_expires_at=? WHERE id=?")
      .run("2000-01-01T00:00:00.000Z", job.id);
    restarted.reconcileExpiredLeases();
    const recovered = restarted.claimNextReviewJob()!;
    expect(recovered.id).toBe(job.id);
    expect(recovered.claimToken).not.toBe(token);
    expect(recovered.publicationOnly === true).toBe(crash === "after_receipt");
    const read = restarted.readSealedNativePublicationV2({
      ...publication,
      jobId: recovered.id,
      jobClaimToken: recovered.claimToken!,
    });
    if (crash === "after_receipt") expect(read).toMatchObject({ body });
    else expect(read).toBeNull();
    expect(restarted.acceptComputeResult(receipt)).toBe(crash === "after_receipt");
    expect(
      f.controlDb.sqlite.query("SELECT count(*) AS count FROM action_reservations WHERE state='POST_FENCED'").get(),
    ).toEqual({ count: 0 });
    expect(f.controlDb.sqlite.query("SELECT count(*) AS count FROM review_publication_intents").get()).toEqual({
      count: 1,
    });
  } finally {
    restartedDb?.close();
    f.workerDb.close();
    f.controlDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("lane-free sealed recovery does not scan ordinary queued jobs or mutate them on empty polls", () => {
  const f = fixture();
  try {
    for (let number = 1; number <= 32; number += 1) enqueue(f.control, number);
    setLocalLaneLimit(f.control, 0);
    const epochs = spyOn(f.worker, "getReviewEvidenceEpoch");
    const queries = spyOn(f.workerDb.sqlite, "query");
    const jobsBefore = f.controlDb.sqlite.query("SELECT * FROM review_jobs ORDER BY rowid").all();
    for (let poll = 0; poll < 3; poll += 1) expect(f.worker.claimNextReviewJob()).toBeNull();
    expect(epochs).not.toHaveBeenCalled();
    const candidateSql = queries.mock.calls.map(([sql]) => sql).find((sql) => sql.startsWith("SELECT review_jobs.id"));
    expect(candidateSql).toBeDefined();
    const plan = f.workerDb.sqlite
      .query<{ detail: string }, [string, string, number, number]>(`EXPLAIN QUERY PLAN ${candidateSql}`)
      .all("[]", new Date().toISOString(), 16, 0)
      .map((row) => row.detail);
    expect(plan).toContain("SEARCH sealed USING INDEX action_reservations_reconciliation (state=?)");
    expect(plan).toContain("SEARCH review_jobs USING INDEX sqlite_autoindex_review_jobs_1 (id=?)");
    expect(plan).not.toContain("SEARCH review_jobs USING INDEX review_jobs_claimable_priority (state=?)");
    expect(f.controlDb.sqlite.query("SELECT * FROM review_jobs ORDER BY rowid").all()).toEqual(jobsBefore);
    expect(f.controlDb.sqlite.query("SELECT count(*) AS count FROM review_runs").get()).toEqual({ count: 0 });
    expect(f.worker.computeEnvironments.listReservations()).toEqual([]);
  } finally {
    f.workerDb.close();
    f.controlDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("lane-free sealed recovery keeps priority order and skips stale epochs without mutating skipped jobs", () => {
  const f = fixture();
  try {
    const remote = readyRemote(f.control);
    const jobs: ReviewJob[] = [];
    for (const number of [1, 2, 3]) {
      enqueue(f.control, number);
      const job = f.worker.claimNextReviewJob()!;
      const token = job.claimToken!;
      f.worker.computeEnvironments.transitionReservation(token, "RESERVED", "DISPATCHING", {
        descriptorDigest: "a".repeat(64),
      });
      f.worker.computeEnvironments.transitionReservation(token, "DISPATCHING", "RUNNING");
      const { action } = sealReview(f.worker, job);
      expect(
        f.worker.acceptComputeResult({
          claimToken: token,
          environmentId: remote.id,
          agentIncarnation: "test-remote-worker",
          descriptorDigest: "a".repeat(64),
          resultDigest: "b".repeat(64),
          sealIdentityDigest: action.identityDigest,
        }),
      ).toBeTrue();
      f.worker.computeEnvironments.releaseReservation(token, "drained");
      jobs.push(job);
    }
    f.controlDb.sqlite.query("UPDATE review_jobs SET lease_expires_at=?").run("2000-01-01T00:00:00.000Z");
    expect(f.worker.reconcileExpiredLeases().recoveredReviewJobs).toBe(3);
    const [stale, lower, higher] = jobs as [ReviewJob, ReviewJob, ReviewJob];
    f.control.setReviewPriority(stale.id, 100);
    f.control.setReviewPriority(higher.id, 50);
    // The old seal is intact, but current CI now derives a different epoch.
    f.controlDb.sqlite
      .query("UPDATE ci_snapshots SET authorization_fingerprint=? WHERE pull_request_number=?")
      .run("c".repeat(64), stale.pullRequestNumber);
    const skippedBefore = f.controlDb.sqlite.query("SELECT * FROM review_jobs WHERE id=?").get(stale.id);
    setLocalLaneLimit(f.control, 0);
    f.control.computeEnvironments.update(remote.id, remote.revision, { laneLimit: 0 });
    const reservationsBefore = f.worker.computeEnvironments.listReservations();
    expect(f.worker.claimNextReviewJob()).toMatchObject({ id: higher.id, publicationOnly: true });
    expect(f.worker.claimNextReviewJob()).toMatchObject({ id: lower.id, publicationOnly: true });
    expect(f.worker.claimNextReviewJob()).toBeNull();
    expect(f.controlDb.sqlite.query("SELECT * FROM review_jobs WHERE id=?").get(stale.id)).toEqual(skippedBefore);
    expect(f.worker.computeEnvironments.listReservations()).toEqual(reservationsBefore);
  } finally {
    f.workerDb.close();
    f.controlDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("paused repository recovers exact accepted seal but parks unsealed analysis", () => {
  const f = fixture();
  try {
    const remote = readyRemote(f.control);
    enqueue(f.control, 1);
    const job = f.worker.claimNextReviewJob()!;
    const token = job.claimToken!;
    f.worker.computeEnvironments.transitionReservation(token, "RESERVED", "DISPATCHING", {
      descriptorDigest: "a".repeat(64),
    });
    f.worker.computeEnvironments.transitionReservation(token, "DISPATCHING", "RUNNING");
    const { action } = sealReview(f.worker, job);
    expect(
      f.worker.acceptComputeResult({
        claimToken: token,
        environmentId: remote.id,
        agentIncarnation: "test-remote-worker",
        descriptorDigest: "a".repeat(64),
        resultDigest: "b".repeat(64),
        sealIdentityDigest: action.identityDigest,
      }),
    ).toBeTrue();
    f.worker.computeEnvironments.releaseReservation(token, "drained");
    const ordinary = enqueue(f.control, 2);
    f.control.setReviewPriority(ordinary.id, 100);
    f.controlDb.sqlite
      .query("UPDATE review_jobs SET lease_expires_at=? WHERE id=?")
      .run("2000-01-01T00:00:00.000Z", job.id);
    expect(f.worker.reconcileExpiredLeases().recoveredReviewJobs).toBe(1);
    expect(f.control.setRepositoryManaged(repository.id, false, 0).kind).toBe("updated");
    expect(f.worker.claimNextReviewJob()).toMatchObject({ id: job.id, publicationOnly: true });
    expect(f.worker.claimNextReviewJob()).toBeNull();
    expect(f.controlDb.sqlite.query("SELECT state FROM review_jobs WHERE id=?").get(ordinary.id)).toEqual({
      state: "QUEUED",
    });
    expect(f.control.setRepositoryManaged(repository.id, true, 1).kind).toBe("updated");
    expect(f.worker.claimNextReviewJob()?.id).toBe(ordinary.id);
  } finally {
    f.workerDb.close();
    f.controlDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test.each(["zero", "saturated"] as const)("lane-free sealed recovery bypasses compute head at %s", (capacity) => {
  const f = fixture();
  try {
    const remote = readyRemote(f.control);
    enqueue(f.control);
    const job = f.worker.claimNextReviewJob()!;
    const token = job.claimToken!;
    f.worker.computeEnvironments.transitionReservation(token, "RESERVED", "DISPATCHING", {
      descriptorDigest: "a".repeat(64),
    });
    f.worker.computeEnvironments.transitionReservation(token, "DISPATCHING", "RUNNING");
    const { publication, action, body } = sealReview(f.worker, job);
    const receipt = {
      claimToken: token,
      environmentId: remote.id,
      agentIncarnation: "test-remote-worker",
      descriptorDigest: "a".repeat(64),
      resultDigest: "b".repeat(64),
      sealIdentityDigest: action.identityDigest,
    };
    expect(f.worker.acceptComputeResult({ ...receipt, descriptorDigest: "c".repeat(64) })).toBeFalse();
    expect(f.worker.acceptComputeResult(receipt)).toBeTrue();
    expect(f.worker.readAcceptedComputeResult(token)).toMatchObject(receipt);
    expect(f.worker.acceptComputeResult({ ...receipt, resultDigest: "c".repeat(64) })).toBeFalse();
    // Result ACK/drain frees physical capacity but does not discard its receipt.
    f.worker.computeEnvironments.releaseReservation(token, "drained");
    setLocalLaneLimit(f.control, 0);
    if (capacity === "zero") f.control.computeEnvironments.update(remote.id, remote.revision, { laneLimit: 0 });
    else {
      const occupying = enqueue(f.control, 9);
      const running = f.worker.claimNextReviewJob()!;
      expect(running).toMatchObject({ id: occupying.id, environmentId: remote.id });
      f.worker.computeEnvironments.transitionReservation(running.claimToken!, "RESERVED", "DISPATCHING", {
        descriptorDigest: "d".repeat(64),
      });
      f.worker.computeEnvironments.transitionReservation(running.claimToken!, "DISPATCHING", "RUNNING");
    }
    const unrelated = enqueue(f.control, 8);
    f.control.setReviewPriority(unrelated.id, 50);
    f.controlDb.sqlite
      .query("UPDATE review_jobs SET lease_expires_at=? WHERE id=?")
      .run("2000-01-01T00:00:00.000Z", job.id);
    expect(f.worker.reconcileExpiredLeases().recoveredReviewJobs).toBe(1);
    expect(
      f.controlDb.sqlite.query("SELECT state,completion_code,evidence_epoch FROM review_jobs WHERE id=?").get(job.id),
    ).toEqual({ state: "QUEUED", completion_code: "sealed_result_recovery", evidence_epoch: job.evidenceEpoch });
    expect(f.controlDb.sqlite.query("SELECT count(*) AS count FROM outbox WHERE topic='review.failed'").get()).toEqual({
      count: 0,
    });
    expect(f.worker.acceptComputeResult(receipt)).toBeTrue();
    const reservationsBefore = f.worker.computeEnvironments.listReservations();
    const recovered = f.worker.claimNextReviewJob()!;
    expect(recovered).toMatchObject({
      id: job.id,
      evidenceEpoch: job.evidenceEpoch,
      publicationOnly: true,
      environmentId: "local",
    });
    expect(recovered.claimToken).not.toBe(token);
    expect(f.worker.computeEnvironments.listReservations()).toEqual(reservationsBefore);
    expect(f.worker.registerLocalCommandCustody(recovered.id, token)).toBeFalse();
    expect(f.worker.registerLocalCommandCustody(recovered.id, recovered.claimToken!)).toBeTrue();
    expect(f.worker.registerLocalCommandCustody(recovered.id, recovered.claimToken!)).toBeFalse();
    expect(f.worker.closeLocalCommandCustody(recovered.id, recovered.claimToken!)).toBeTrue();
    expect(f.worker.claimNextReviewJob()).toBeNull();
    expect(f.controlDb.sqlite.query("SELECT state FROM review_jobs WHERE id=?").get(unrelated.id)).toEqual({
      state: "QUEUED",
    });
    expect(f.controlDb.sqlite.query("SELECT count(*) AS count FROM outbox WHERE topic='review.failed'").get()).toEqual({
      count: 0,
    });
    expect(
      f.worker.readSealedNativePublicationV2({
        ...publication,
        jobId: recovered.id,
        jobClaimToken: recovered.claimToken!,
      }),
    ).toMatchObject({ body });
    expect(f.worker.heartbeatReviewJob(recovered.id, recovered.claimToken!)).toBe("renewed");
    const publicationReservation = f.worker.reservePublicationIntentV2(action.intentId, action.actionId, {
      jobId: recovered.id,
      jobEpoch: recovered.evidenceEpoch!,
      jobClaimToken: recovered.claimToken!,
    })!;
    expect(
      f.worker.fencePublicationV2({
        ...action,
        publisherHost: "github.com",
        publisherUserId: "101",
        actionKey: publicationActionKeyV2(publication),
        bodyDigest: publicationBodyDigestV2(body),
        claimToken: publicationReservation.claimToken,
        target: "formal_review",
      }),
    ).toBeTrue();
    // Publication ownership is controller work, including while the POST is
    // fenced. Its heartbeat neither needs a lane nor prevents unrelated claims.
    expect(f.worker.heartbeatReviewJob(recovered.id, recovered.claimToken!)).toBe("renewed");
    setLocalLaneLimit(f.control, 1);
    expect(f.worker.claimNextReviewJob()).toMatchObject({ id: unrelated.id, environmentId: "local" });
  } finally {
    f.workerDb.close();
    f.controlDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== "linux")(
  "production publishes a lane-free sealed recovery with supervised gateway custody",
  async () => {
    const f = fixture();
    const lock = await acquireNativeFileLock(f.path, 0);
    try {
      const remote = readyRemote(f.control);
      enqueue(f.control);
      const original = f.worker.claimNextReviewJob()!;
      const claim = original.claimToken!;
      expect(
        f.worker.computeEnvironments.transitionReservation(claim, "RESERVED", "DISPATCHING", {
          descriptorDigest: "a".repeat(64),
        }),
      ).toBeTrue();
      expect(f.worker.computeEnvironments.transitionReservation(claim, "DISPATCHING", "RUNNING")).toBeTrue();
      const { action } = sealReview(f.worker, original);
      expect(
        f.worker.acceptComputeResult({
          claimToken: claim,
          environmentId: remote.id,
          agentIncarnation: "test-remote-worker",
          descriptorDigest: "a".repeat(64),
          resultDigest: "b".repeat(64),
          sealIdentityDigest: action.identityDigest,
        }),
      ).toBeTrue();
      f.worker.computeEnvironments.releaseReservation(claim, "drained");
      setLocalLaneLimit(f.control, 0);
      f.control.computeEnvironments.update(remote.id, remote.revision, { laneLimit: 0 });
      f.controlDb.sqlite
        .query("UPDATE review_jobs SET lease_expires_at=? WHERE id=?")
        .run("2000-01-01T00:00:00.000Z", original.id);
      expect(f.worker.reconcileExpiredLeases().recoveredReviewJobs).toBe(1);
      const before = f.worker.computeEnvironments.listReservations();
      const pr = {
        number: 7,
        author: { login: "author" },
        reviewRequests: [{ __typename: "User", login: "reviewer" }],
        headRefOid: original.headSha,
        baseRefOid: original.baseSha,
        baseRefName: "main",
        title: "Worker split",
        body: "Durable execution",
        state: "OPEN",
        isDraft: false,
        mergeable: "MERGEABLE",
      };
      const rollup = {
        data: {
          repository: {
            pullRequest: {
              headRefOid: original.headSha,
              baseRefOid: original.baseSha,
              commits: { nodes: [{ commit: { id: "commit-node", oid: original.headSha, statusCheckRollup: null } }] },
            },
          },
        },
      };
      let posts = 0;
      const runner = createSupervisedCommandRunner(lock.fd, (request) => {
        if (request.command !== "gh") throw new Error(`unexpected command ${request.command}`);
        const args = request.args;
        const post = args.includes("POST");
        if (post) posts += 1;
        const response = post
          ? { id: 123, commit_id: original.headSha, state: "APPROVED", submitted_at: new Date().toISOString() }
          : args[0] === "api" && args[1] === "user"
            ? { login: "reviewer", id: 101 }
            : args[0] === "pr" && args[1] === "view"
              ? pr
              : args[0] === "api" && args[1] === "graphql"
                ? rollup
                : args.some((arg) => arg.includes("/reviews?") || arg.includes("/timeline?"))
                  ? []
                  : undefined;
        if (response === undefined) throw new Error(`unexpected gh command ${args.join(" ")}`);
        return {
          ...request,
          command: process.execPath,
          args: ["-e", `process.stdout.write(${JSON.stringify(JSON.stringify(response))})`],
        };
      });
      const runtime = await createProductionReviewWorkerRuntime({
        config: { providers: { github: {} } },
        repositories: f.worker,
        runner,
        executionDatabasePath: f.path,
        environment: {
          PARANG_GITHUB_USER_TOKEN: "token",
          PARANG_WORKSPACE_ROOT: f.directory,
          PARANG_GJC_AGENT_DIR: f.directory,
        },
      });
      let recovered: ReviewJob | undefined;
      expect(
        await runOneReview(
          f.worker,
          async (job) => {
            recovered = job;
            return runtime.executeReview(job);
          },
          runtime.afterReviewSettlement,
        ),
      ).toBeTrue();
      expect(recovered).toMatchObject({ id: original.id, publicationOnly: true, environmentId: "local" });
      expect(f.worker.computeEnvironments.listReservations()).toEqual(before);
      expect(f.worker.listEnvironmentRequeueTargets("local")).toEqual([]);
      expect(posts).toBe(1);
      expect(f.controlDb.sqlite.query("SELECT state FROM review_jobs WHERE id=?").get(original.id)).toEqual({
        state: "COMPLETED",
      });
      expect(
        f.controlDb.sqlite
          .query("SELECT state FROM local_command_attempts_v1 WHERE claim_token=?")
          .get(recovered!.claimToken!),
      ).toEqual({ state: "CLOSED" });
      const executions = f.controlDb.sqlite
        .query<{ state: string }, [string]>("SELECT state FROM local_command_executions_v1 WHERE claim_token=?")
        .all(recovered!.claimToken!);
      expect(executions.length).toBeGreaterThan(0);
      expect(executions.every((row) => row.state === "DRAINED")).toBeTrue();
    } finally {
      lock();
      f.workerDb.close();
      f.controlDb.close();
      rmSync(f.directory, { recursive: true, force: true });
    }
  },
);

for (const reason of ["expired", "fault"] as const) {
  test.each([
    false,
    true,
  ])(`#310 ${reason} reservation withdraws carried readiness but not a replacement, replaced=%s`, (replaced) => {
    const f = fixture();
    try {
      const remote = readyRemote(f.control, 10, 2);
      enqueue(f.control);
      const job = f.worker.claimNextReviewJob()!;
      expect(job.environmentId).toBe(remote.id);
      const store = f.control.computeEnvironments;
      expect(
        f.worker.computeEnvironments.transitionReservation(job.claimToken!, "RESERVED", "DISPATCHING", {
          descriptorDigest: "a".repeat(64),
        }),
      ).toBeTrue();
      const saved = store.update(remote.id, remote.revision, { priority: 9 });
      expect(saved).toMatchObject({ status: "ready", availableLanes: 1 });
      if (replaced)
        expect(
          store.recordObservation(remote.id, {
            configurationRevision: saved.revision,
            agentIncarnation: "replacement",
            status: "ready",
            ready: true,
            compatible: true,
            reconciled: true,
            heartbeatAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 60000).toISOString(),
          }),
        ).toBeTrue();
      const generation = store.requestProbe(remote.id, saved.revision, "test");
      if (reason === "expired") {
        f.controlDb.sqlite
          .query("UPDATE review_jobs SET lease_expires_at=? WHERE id=?")
          .run("2000-01-01T00:00:00.000Z", job.id);
        expect(f.worker.reconcileExpiredLeases().recoveredReviewJobs).toBe(1);
      } else expect(f.worker.retryReviewEnvironmentFailure(job.id, job.claimToken!)).toBeTrue();
      expect(store.listReservations(remote.id)[0]).toMatchObject({
        claimToken: job.claimToken,
        configurationRevision: remote.revision,
        state: reason === "expired" ? "UNRESOLVED" : "DISPATCHING",
      });
      expect(store.get(remote.id)).toMatchObject({
        revision: saved.revision,
        status: replaced ? "ready" : reason === "expired" ? "offline" : "blocked",
        availableLanes: replaced ? 1 : 0,
        probe: { generation, state: "pending" },
      });
      expect(store.listEligible().some((worker) => worker.id === remote.id)).toBe(replaced);
    } finally {
      f.workerDb.close();
      f.controlDb.close();
      rmSync(f.directory, { recursive: true, force: true });
    }
  });
}

test("expired dispatched remote retries with a new claim while preserving ambiguous physical occupancy", () => {
  const f = fixture();
  try {
    const remote = readyRemote(f.control);
    enqueue(f.control);
    const old = f.worker.claimNextReviewJob()!;
    expect(
      f.worker.computeEnvironments.transitionReservation(old.claimToken!, "RESERVED", "DISPATCHING", {
        descriptorDigest: "a".repeat(64),
      }),
    ).toBeTrue();
    f.controlDb.sqlite
      .query("UPDATE review_jobs SET lease_expires_at=? WHERE id=?")
      .run("2000-01-01T00:00:00.000Z", old.id);
    expect(f.worker.reconcileExpiredLeases().recoveredReviewJobs).toBe(1);
    expect(f.worker.computeEnvironments.listReservations(remote.id)[0]!.state).toBe("UNRESOLVED");
    expect(f.worker.computeEnvironments.get(remote.id)!.status).toBe("offline");
    const successor = f.worker.claimNextReviewJob()!;
    expect(successor).toMatchObject({ id: old.id, evidenceEpoch: old.evidenceEpoch, environmentId: "local" });
    expect(successor.claimToken).not.toBe(old.claimToken);
    expect(
      f.worker.heartbeatRemoteReviewJob(old.id, old.claimToken!, {
        environmentId: remote.id,
        agentIncarnation: "test-remote-worker",
        descriptorDigest: "a".repeat(64),
        observedAt: new Date().toISOString(),
        supervisorSequence: 1,
      }),
    ).not.toBe("renewed");
    expect(f.worker.computeEnvironments.listReservations(remote.id)[0]!.state).toBe("UNRESOLVED");
  } finally {
    f.workerDb.close();
    f.controlDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test.each([
  false,
  true,
])("publication fence prevents failover and sealed crash republication with accepted receipt %s", (accepted) => {
  const f = fixture();
  try {
    const remote = readyRemote(f.control);
    enqueue(f.control);
    const job = f.worker.claimNextReviewJob()!;
    f.worker.computeEnvironments.transitionReservation(job.claimToken!, "RESERVED", "DISPATCHING", {
      descriptorDigest: "a".repeat(64),
    });
    f.worker.computeEnvironments.transitionReservation(job.claimToken!, "DISPATCHING", "RUNNING");
    const { publication, action, body } = sealReview(f.worker, job);
    const receipt = {
      claimToken: job.claimToken!,
      environmentId: remote.id,
      agentIncarnation: "test-remote-worker",
      descriptorDigest: "a".repeat(64),
      resultDigest: "b".repeat(64),
      sealIdentityDigest: action.identityDigest,
    };
    if (accepted) expect(f.worker.acceptComputeResult(receipt)).toBeTrue();
    const reservation = f.worker.reservePublicationIntentV2(action.intentId, action.actionId, {
      jobId: job.id,
      jobEpoch: job.evidenceEpoch!,
      jobClaimToken: job.claimToken!,
    })!;
    expect(
      f.worker.fencePublicationV2({
        ...action,
        publisherHost: "github.com",
        publisherUserId: "101",
        actionKey: publicationActionKeyV2(publication),
        bodyDigest: publicationBodyDigestV2(body),
        claimToken: reservation.claimToken,
        target: "formal_review",
      }),
    ).toBeTrue();
    f.worker.computeEnvironments.releaseReservation(job.claimToken!, "drained");
    expect(f.worker.acceptComputeResult(receipt)).toBe(accepted);
    expect(f.worker.acceptComputeResult({ ...receipt, resultDigest: "c".repeat(64) })).toBeFalse();
    expect(f.worker.retryReviewEnvironmentFailure(job.id, job.claimToken!)).toBeFalse();
    expect(f.worker.computeEnvironments.get(remote.id)!.status).toBe("ready");
    f.controlDb.sqlite
      .query("UPDATE review_jobs SET lease_expires_at=? WHERE id=?")
      .run("2000-01-01T00:00:00.000Z", job.id);
    f.worker.reconcileExpiredLeases();
    expect(f.controlDb.sqlite.query("SELECT state,completion_code FROM review_jobs WHERE id=?").get(job.id)).toEqual({
      state: "FAILED",
      completion_code: "publication_reconciliation",
    });
    expect(f.worker.claimNextReviewJob()).toBeNull();
    expect(f.controlDb.sqlite.query("SELECT state FROM action_reservations WHERE id=?").get(action.actionId)).toEqual({
      state: "POST_FENCED",
    });
  } finally {
    f.workerDb.close();
    f.controlDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("equal-priority equal-occupancy placement rotates durably across controller connections", () => {
  const f = fixture();
  let restartedDb: ParangDatabase | undefined;
  try {
    setLocalLaneLimit(f.control, 0);
    const remotes = [readyRemote(f.control), readyRemote(f.control)].sort((a, b) => a.id.localeCompare(b.id));
    const placements: string[] = [];
    for (const number of [1, 2, 3]) {
      enqueue(f.control, number);
      if (number === 3) restartedDb = new ParangDatabase(f.path);
      const owner = restartedDb ? new Repositories(restartedDb) : number % 2 === 0 ? f.control : f.worker;
      const job = owner.claimNextReviewJob()!;
      placements.push(job.environmentId!);
      owner.completeReviewJob(job.id, job.claimToken!, "APPROVED", {});
    }
    expect(placements).toEqual([remotes[0]!.id, remotes[1]!.id, remotes[0]!.id]);
  } finally {
    restartedDb?.close();
    f.workerDb.close();
    f.controlDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("environment faults fail over at most three times in one evidence epoch", () => {
  const f = fixture();
  try {
    setLocalLaneLimit(f.control, 0);
    const remotes = [readyRemote(f.control, 30), readyRemote(f.control, 20), readyRemote(f.control, 10)];
    const queued = enqueue(f.control);
    let epoch: string | undefined;
    for (const [index, remote] of remotes.entries()) {
      const job = f.worker.claimNextReviewJob()!;
      expect(job).toMatchObject({ id: queued.id, environmentId: remote.id });
      epoch ??= job.evidenceEpoch;
      expect(job.evidenceEpoch).toBe(epoch);
      expect(
        f.worker.computeEnvironments.transitionReservation(job.claimToken!, "RESERVED", "DISPATCHING", {
          descriptorDigest: "a".repeat(64),
        }),
      ).toBeTrue();
      expect(f.worker.retryReviewEnvironmentFailure(job.id, job.claimToken!)).toBeTrue();
      expect(f.worker.computeEnvironments.get(remote.id)!.status).toBe("blocked");
      // The logical fault is not proof the descriptor never reached the worker.
      expect(f.worker.computeEnvironments.listReservations(remote.id)[0]!.state).toBe("DISPATCHING");
      expect(f.controlDb.sqlite.query("SELECT state FROM review_jobs WHERE id=?").get(queued.id)).toEqual({
        state: index === 2 ? "FAILED" : "QUEUED",
      });
    }
    expect(f.worker.claimNextReviewJob()).toBeNull();
    expect(f.controlDb.sqlite.query("SELECT count(*) AS count FROM review_runs WHERE job_id=?").get(queued.id)).toEqual(
      { count: 3 },
    );
  } finally {
    f.workerDb.close();
    f.controlDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

for (const order of ["stop-first", "release-first"] as const)
  test(`local drain and operator Stop serialize when ${order}`, async () => {
    const f = fixture();
    setLocalLaneLimit(f.control, 1);
    const queued = enqueue(f.control);
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<ReviewExecution>();
    const observed = Promise.withResolvers<void>();
    const store = f.worker.computeEnvironments;
    const release = store.releaseLocalReservationUnlessChecking.bind(store);
    let token = "";
    const hook = spyOn(store, "releaseLocalReservationUnlessChecking").mockImplementation((claim) => {
      token = claim;
      const target = { jobId: queued.id, attempt: 1, pullRequestNumber: 7 };
      // This is the stale pre-release observation made by the old worker path.
      expect(f.worker.isCheckingEnvironmentRequeue(claim)).toBeFalse();
      const stopAttempt = () => f.control.beginEnvironmentRequeue("race", "local", revision, [target]);
      if (order === "stop-first") {
        expect(stopAttempt().items[0]?.state).toBe("checking");
        expect(release(claim)).toBeFalse();
        expect(f.control.computeEnvironments.listReservations()[0]?.state).not.toBe("RELEASED");
      } else {
        expect(release(claim)).toBeTrue();
        expect(stopAttempt().items[0]).toMatchObject({ state: "excluded", reason: "stale_or_publication_owned" });
      }
      observed.resolve();
      return order === "release-first";
    });
    let revision = 0;
    const stop = startReviewWorkerLifecycle(f.worker, {
      executeReview: async () => {
        started.resolve();
        return finish.promise;
      },
      reviewPollIntervalMs: 60_000,
    });
    try {
      await barrier(started.promise);
      f.controlDb.sqlite.query("UPDATE compute_environments SET enabled=0,revision=revision+1 WHERE id='local'").run();
      revision = f.control.computeEnvironments.get("local")!.revision;
      finish.resolve({ verdict: "APPROVED", detail: {} });
      await barrier(observed.promise);
      expect(token).not.toBe("");
    } finally {
      finish.resolve({ verdict: "APPROVED", detail: {} });
      await stop();
      hook.mockRestore();
      f.workerDb.close();
      f.controlDb.close();
      rmSync(f.directory, { recursive: true, force: true });
    }
  });

function preEntryRuntime(f: ReturnType<typeof fixture>) {
  const gateway = createGhGateway({ kind: "github_user", token: "fixture" }, async ({ command, args }) => {
    if (command !== "gh" || args[0] !== "api" || args[1] !== "user") throw new Error("Unexpected pre-entry command");
    return { exitCode: 0, stdout: JSON.stringify({ login: "reviewer", id: 101 }), stderr: "" };
  });
  return createProductionReviewWorkerRuntime({
    config: { providers: { github: {} } },
    repositories: f.worker,
    executionDatabasePath: f.path,
    environment: {
      PARANG_GITHUB_USER_TOKEN: "fixture",
      PARANG_WORKSPACE_ROOT: f.directory,
      PARANG_GJC_AGENT_DIR: f.directory,
    },
    seams: { gateway },
  });
}

test("a revoked pre-entry local attempt settles the checking Stop without starting a producer", async () => {
  const f = fixture();
  setLocalLaneLimit(f.control, 1);
  const queued = enqueue(f.control);
  const runtime = await preEntryRuntime(f);
  const settled = Promise.withResolvers<void>();
  let claim = "";
  const heartbeat = spyOn(f.worker, "heartbeatReviewJob").mockImplementation((jobId, token) => {
    claim = token;
    f.controlDb.sqlite.query("UPDATE compute_environments SET enabled=0,revision=revision+1 WHERE id='local'").run();
    const revision = f.control.computeEnvironments.get("local")!.revision;
    const target = { jobId, attempt: 1, pullRequestNumber: 7 };
    expect(f.control.beginEnvironmentRequeue("pre-entry", "local", revision, [target]).items[0]?.state).toBe(
      "checking",
    );
    f.control.cancelReviewJob(jobId, token, "claim_cancelled");
    return "revoked";
  });
  let entered = false;
  const stop = startReviewWorkerLifecycle(f.worker, {
    ...runtime,
    executeReview: async () => {
      entered = true;
      throw new Error("producer must not start");
    },
    settleNeverStartedReview: (job, registered) => {
      runtime.settleNeverStartedReview!(job, registered);
      settled.resolve();
    },
    diagnose: () => {},
    reviewPollIntervalMs: 60_000,
  });
  try {
    await barrier(settled.promise);
    expect(entered).toBeFalse();
    expect(f.control.getEnvironmentRequeue("pre-entry")?.items[0]).toMatchObject({
      state: "excluded",
      reason: "superseded",
    });
    expect(f.control.computeEnvironments.listReservations().find((row) => row.claimToken === claim)?.state).toBe(
      "RELEASED",
    );
    expect(
      f.controlDb.sqlite.query("SELECT state FROM local_result_handoffs_v1 WHERE claim_token=?").get(claim),
    ).toEqual({ state: "CLOSED_NO_RESULT" });
    expect(
      f.controlDb.sqlite
        .query("SELECT count(*) AS count FROM local_command_executions_v1 WHERE claim_token=?")
        .get(claim),
    ).toEqual({ count: 0 });
    expect(queued.id).not.toBe("");
  } finally {
    await stop();
    heartbeat.mockRestore();
    f.workerDb.close();
    f.controlDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("a failed pre-entry settlement retries on the same worker poll without starting a producer", async () => {
  const f = fixture();
  setLocalLaneLimit(f.control, 1);
  enqueue(f.control);
  const runtime = await preEntryRuntime(f);
  let claim = "";
  let entered = false;
  let attempts = 0;
  const close = f.worker.closeNeverStartedLocalReview.bind(f.worker);
  f.worker.closeNeverStartedLocalReview = (jobId, token) => {
    attempts += 1;
    return close(jobId, token);
  };
  const heartbeat = spyOn(f.worker, "heartbeatReviewJob").mockImplementation((jobId, token) => {
    claim = token;
    f.controlDb.sqlite.query("UPDATE compute_environments SET enabled=0,revision=revision+1 WHERE id='local'").run();
    const revision = f.control.computeEnvironments.get("local")!.revision;
    expect(
      f.control.beginEnvironmentRequeue("pre-entry-retry", "local", revision, [
        { jobId, attempt: 1, pullRequestNumber: 7 },
      ]).items[0]?.state,
    ).toBe("checking");
    f.control.cancelReviewJob(jobId, token, "claim_cancelled");
    f.controlDb.sqlite.exec(`CREATE TRIGGER fail_pre_entry BEFORE INSERT ON local_result_handoffs_v1
      BEGIN SELECT RAISE(ABORT, 'injected pre-entry transaction failure'); END`);
    return "revoked";
  });
  const stop = startReviewWorkerLifecycle(f.worker, {
    ...runtime,
    executeReview: async () => {
      entered = true;
      throw new Error("producer must not start");
    },
    diagnose: () => {},
    reviewPollIntervalMs: 10,
  });
  try {
    await until(() => attempts > 0);
    expect(f.control.getEnvironmentRequeue("pre-entry-retry")?.items[0]?.state).toBe("checking");
    expect(
      f.controlDb.sqlite.query("SELECT state FROM local_command_attempts_v1 WHERE claim_token=?").get(claim),
    ).toEqual({ state: "OPEN" });
    f.controlDb.sqlite.exec("DROP TRIGGER fail_pre_entry");
    await until(() => f.control.getEnvironmentRequeue("pre-entry-retry")?.items[0]?.state === "excluded");
    expect(entered).toBeFalse();
    expect(
      f.controlDb.sqlite.query("SELECT state FROM local_result_handoffs_v1 WHERE claim_token=?").get(claim),
    ).toEqual({ state: "CLOSED_NO_RESULT" });
    expect(
      f.controlDb.sqlite
        .query("SELECT count(*) AS count FROM local_command_executions_v1 WHERE claim_token=?")
        .get(claim),
    ).toEqual({ count: 0 });
    const recoveredAttempts = attempts;
    await Bun.sleep(50);
    expect(attempts).toBe(recoveredAttempts);
  } finally {
    await stop();
    heartbeat.mockRestore();
    f.workerDb.close();
    f.controlDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("a revoked local attempt settles Stop when handoff registration loses the race", async () => {
  const f = fixture();
  setLocalLaneLimit(f.control, 1);
  enqueue(f.control);
  const runtime = await preEntryRuntime(f);
  const settled = Promise.withResolvers<void>();
  const original = f.worker.openLocalResultHandoff.bind(f.worker);
  let claim = "";
  const handoff = spyOn(f.worker, "openLocalResultHandoff").mockImplementation((jobId, token) => {
    claim = token;
    f.controlDb.sqlite.query("UPDATE compute_environments SET enabled=0,revision=revision+1 WHERE id='local'").run();
    const revision = f.control.computeEnvironments.get("local")!.revision;
    const target = { jobId, attempt: 1, pullRequestNumber: 7 };
    expect(f.control.beginEnvironmentRequeue("handoff-race", "local", revision, [target]).items[0]?.state).toBe(
      "checking",
    );
    f.control.cancelReviewJob(jobId, token, "claim_cancelled");
    return original(jobId, token);
  });
  const stop = startReviewWorkerLifecycle(f.worker, {
    ...runtime,
    afterReviewSettlement: (job) => {
      runtime.afterReviewSettlement?.(job);
      settled.resolve();
    },
    diagnose: () => {},
    reviewPollIntervalMs: 60_000,
  });
  try {
    await barrier(settled.promise);
    expect(f.control.getEnvironmentRequeue("handoff-race")?.items[0]).toMatchObject({
      state: "excluded",
      reason: "superseded",
    });
    expect(f.control.computeEnvironments.listReservations().find((row) => row.claimToken === claim)?.state).toBe(
      "RELEASED",
    );
    expect(
      f.controlDb.sqlite.query("SELECT state FROM local_result_handoffs_v1 WHERE claim_token=?").get(claim),
    ).toEqual({ state: "CLOSED_NO_RESULT" });
    expect(
      f.controlDb.sqlite
        .query("SELECT count(*) AS count FROM local_command_executions_v1 WHERE claim_token=?")
        .get(claim),
    ).toEqual({ count: 0 });
  } finally {
    await stop();
    handoff.mockRestore();
    f.workerDb.close();
    f.controlDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("operator owns a remote RESERVED attempt before ordinary never-dispatch release", () => {
  const f = fixture();
  try {
    setLocalLaneLimit(f.control, 0);
    const remote = readyRemote(f.control, 10, 2);
    const queued = enqueue(f.control);
    const job = f.worker.claimNextReviewJob()!;
    expect(job).toMatchObject({ id: queued.id, environmentId: remote.id });
    const token = job.claimToken!;
    f.controlDb.sqlite.query("UPDATE compute_environments SET enabled=0,revision=revision+1 WHERE id=?").run(remote.id);
    const revision = f.control.computeEnvironments.get(remote.id)!.revision;
    const target = { jobId: job.id, attempt: 1, pullRequestNumber: 7 };
    expect(f.control.beginEnvironmentRequeue("reserved-race", remote.id, revision, [target]).items[0]?.state).toBe(
      "checking",
    );
    expect(f.worker.computeEnvironments.releaseReservation(token, "not_dispatched")).toBeFalse();
    f.worker.cancelReviewJob(job.id, token, "stale_request");
    const state = () =>
      f.worker.computeEnvironments.listReservations(remote.id).find((row) => row.claimToken === token)?.state;
    expect(state()).toBe("RESERVED");
    expect(f.control.settleEnvironmentRequeue("reserved-race", target)?.items[0]?.state).toBe("excluded");
    expect(f.control.listCheckingEnvironmentRequeues(10)).toEqual([]);
    expect(state()).toBe("RELEASED");
  } finally {
    f.workerDb.close();
    f.controlDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("worker lock-holder publishes local freshness and withdraws it before shutdown drain", async () => {
  const f = fixture();
  setLocalLaneLimit(f.control, 1);
  enqueue(f.control);
  const started = Promise.withResolvers<void>();
  const drained = Promise.withResolvers<ReviewExecution>();
  const stop = startReviewWorkerLifecycle(f.worker, {
    executeReview: async () => {
      started.resolve();
      return drained.promise;
    },
    reviewPollIntervalMs: 1,
  });
  try {
    await started.promise;
    expect(f.control.computeEnvironments.get("local")).toMatchObject({ status: "ready", running: 1, laneLimit: 1 });
    const stopping = stop();
    expect(f.control.computeEnvironments.get("local")).toMatchObject({
      status: "offline",
      onlineLanes: 0,
      laneLimit: 1,
    });
    expect(occupiedLanes(f.control)).toBe(1);
    drained.resolve({ verdict: "APPROVED", detail: {} });
    await stopping;
    expect(occupiedLanes(f.control)).toBe(0);
  } finally {
    drained.resolve({ verdict: "APPROVED", detail: {} });
    await stop();
    f.workerDb.close();
    f.controlDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("worker polls previous-owner recovery while a current execution remains active", async () => {
  const f = fixture();
  setLocalLaneLimit(f.control, 1);
  enqueue(f.control);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<ReviewExecution>();
  let polls = 0;
  const stop = startReviewWorkerLifecycle(f.worker, {
    leaseReconciliationIntervalMs: 5,
    recoverPreviousLocalRequeues: () => {
      polls++;
      return 0;
    },
    executeReview: async () => {
      started.resolve();
      return release.promise;
    },
  });
  try {
    await stop.startupReady;
    await barrier(started.promise);
    await until(() => polls > 0);
    expect(occupiedLanes(f.control)).toBe(1);
  } finally {
    release.resolve({ verdict: "APPROVED", detail: {} });
    await stop();
    const finalPolls = polls;
    await Bun.sleep(15);
    expect(polls).toBe(finalPolls);
    f.controlDb.close();
    f.workerDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("startup reconciliation failure cannot claim work, and shutdown drains startup", async () => {
  const f = fixture();
  enqueue(f.control);
  let executions = 0;
  f.worker.reconcileExpiredLeases = () => {
    throw new Error("storage unavailable");
  };
  const stop = startReviewWorkerLifecycle(f.worker, {
    executeReview: async () => {
      executions += 1;
      return { verdict: "APPROVED", detail: {} };
    },
    diagnose: () => {},
    reviewPollIntervalMs: 2,
  });
  try {
    expect(executions).toBe(0);
    await expect(stop.startupReady).rejects.toThrow("storage unavailable");
    await Bun.sleep(10);
    expect(executions).toBe(0);
    expect(occupiedLanes(f.control)).toBe(0);
    await stop();
  } finally {
    await stop();
    f.controlDb.close();
    f.workerDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

// #314: with Require passed CI off, CI evidence is independent of review admission,
// claim authority and display. Running or absent optional checks never gate work.
const optionalRepositorySettings = { ...repositorySettings, requirePassedCi: false };
const optionalRepository = {
  ...repository,
  requirePassedCi: false,
  autoSelfReview: true,
  reviewConfigId: policyReviewConfigId(optionalRepositorySettings, "github.com"),
};
const optionalIdentity = {
  baseSha: identity.baseSha,
  reviewConfigId: optionalRepository.reviewConfigId,
  policyDigest: optionalRepository.policyDigest,
  observedDescriptionDigest: identity.observedDescriptionDigest,
  projectionDigest: identity.projectionDigest,
};
function optionalFixture() {
  const f = fixture();
  f.control.upsertRepository(optionalRepository);
  return f;
}
function optionalAdmission(authority: "assignment" | "auto_self", pullRequestNumber: number, headSha: string) {
  const autoSelfReviewUserId = "101";
  const autoSelfReviewHost = "github.com";
  const requestEpoch =
    authority === "auto_self"
      ? makeAutoSelfReviewEpoch({
          host: autoSelfReviewHost,
          userId: autoSelfReviewUserId,
          repositoryId: optionalRepository.id,
          pullRequestNumber,
          headSha,
        })
      : "2026-12-01T00:00:00.000Z";
  const request =
    authority === "auto_self"
      ? {
          repositoryId: optionalRepository.id,
          pullRequestNumber,
          headSha,
          requestAuthority: "auto_self" as const,
          autoSelfReviewUserId,
          autoSelfReviewHost,
          requestEpoch,
          source: "poll" as const,
        }
      : {
          repositoryId: optionalRepository.id,
          pullRequestNumber,
          headSha,
          requestAuthority: "assignment" as const,
          requestedAt: requestEpoch,
          source: "poll" as const,
        };
  const admissionIdentity = {
    ...optionalIdentity,
    requestEpoch,
    ...(authority === "auto_self" ? { autoSelfReviewUserId, autoSelfReviewHost } : {}),
  };
  return { request, admissionIdentity };
}
function queueOptionalJob(
  repositories: Repositories,
  authority: "assignment" | "auto_self",
  pullRequestNumber: number,
  headSha: string,
) {
  const admission = optionalAdmission(authority, pullRequestNumber, headSha);
  repositories.upsertReviewRequest(admission.request);
  const job = repositories.recordCiAndEnqueue(
    optionalRepository.id,
    pullRequestNumber,
    headSha,
    "PASSED",
    undefined,
    admission.admissionIdentity,
    false,
    false,
    0,
    undefined,
    undefined,
    authority,
  );
  if (!job) throw new Error("expected optional queued job");
  return { ...admission, job };
}

for (const authority of ["assignment", "auto_self"] as const)
  for (const status of ["PENDING", "FAILED"] as const)
    test(`#314 CI-off creates a queued ${authority} job while optional ${status} CI is running`, () => {
      const f = optionalFixture();
      try {
        const pullRequestNumber = 5410;
        const headSha = "b".repeat(40);
        const { request, admissionIdentity } = optionalAdmission(authority, pullRequestNumber, headSha);
        f.control.upsertReviewRequest(request);
        const job = f.control.recordCiAndEnqueue(
          optionalRepository.id,
          pullRequestNumber,
          headSha,
          status,
          undefined,
          admissionIdentity,
          true,
          false,
          0,
          undefined,
          undefined,
          authority,
        );
        expect(job).toMatchObject({ state: "QUEUED", headSha, requestAuthority: authority });
        expect(
          f.controlDb.sqlite
            .query("SELECT state FROM review_jobs WHERE repository_id = ? AND pull_request_number = ?")
            .all(optionalRepository.id, pullRequestNumber),
        ).toEqual([{ state: "QUEUED" }]);
      } finally {
        f.controlDb.close();
        f.workerDb.close();
        rmSync(f.directory, { recursive: true, force: true });
      }
    });

test("#314 CI-off processCiObservation creates a queued assignment job for running optional CI", () => {
  const f = optionalFixture();
  try {
    const pullRequestNumber = 5415;
    const headSha = "1".repeat(40);
    const { request } = optionalAdmission("assignment", pullRequestNumber, headSha);
    f.control.upsertReviewRequest(request);
    const outcome = processCiObservation(f.control, {
      repositoryId: optionalRepository.id,
      pullRequestNumber,
      headSha,
      status: "PENDING",
      running: true,
      reviewRequestAt: "2026-12-01T00:00:00.000Z",
      ciFingerprint: "9".repeat(64),
      baseSha: optionalIdentity.baseSha,
      reviewConfigId: optionalRepository.reviewConfigId,
      policyDigest: optionalRepository.policyDigest,
      snapshotKey: makeDescriptionSnapshotKey({
        repositoryId: optionalRepository.id,
        pullRequestNumber,
        headSha,
        baseSha: optionalIdentity.baseSha,
        observedDescriptionDigest: optionalIdentity.observedDescriptionDigest,
      }),
      observedDescriptionDigest: optionalIdentity.observedDescriptionDigest,
      projectionDigest: optionalIdentity.projectionDigest,
      intentProjection: description.projection,
      requestAuthority: "assignment",
    });
    expect(outcome.job).toMatchObject({ state: "QUEUED", headSha, requestAuthority: "assignment" });
    expect(
      f.controlDb.sqlite
        .query("SELECT status, running FROM ci_snapshots WHERE repository_id = ? AND pull_request_number = ?")
        .all(optionalRepository.id, pullRequestNumber),
    ).toEqual([{ status: "PENDING", running: 1 }]);
  } finally {
    f.controlDb.close();
    f.workerDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

for (const authority of ["assignment", "auto_self"] as const)
  test(`#314 CI-off creates a queued ${authority} job without any CI row`, () => {
    const f = optionalFixture();
    try {
      const pullRequestNumber = 5411;
      const headSha = "c".repeat(40);
      const { request, admissionIdentity } = optionalAdmission(authority, pullRequestNumber, headSha);
      f.control.upsertReviewRequest(request);
      expect(f.controlDb.sqlite.query("SELECT count(*) AS count FROM ci_snapshots").get()).toEqual({ count: 0 });
      const job = f.control.enqueueReviewForPassedHead(
        optionalRepository.id,
        pullRequestNumber,
        headSha,
        admissionIdentity,
        undefined,
        false,
        0,
        authority,
      );
      expect(job).toMatchObject({ state: "QUEUED", headSha, requestAuthority: authority });
      expect(f.controlDb.sqlite.query("SELECT count(*) AS count FROM ci_snapshots").get()).toEqual({ count: 0 });
    } finally {
      f.controlDb.close();
      f.workerDb.close();
      rmSync(f.directory, { recursive: true, force: true });
    }
  });

test("#314 CI-off still requires exact request evidence for a missing-CI assignment", () => {
  const f = optionalFixture();
  try {
    const pullRequestNumber = 5412;
    const headSha = "d".repeat(40);
    const { admissionIdentity } = optionalAdmission("assignment", pullRequestNumber, headSha);
    expect(f.controlDb.sqlite.query("SELECT count(*) AS count FROM ci_snapshots").get()).toEqual({ count: 0 });
    expect(
      f.control.enqueueReviewForPassedHead(
        optionalRepository.id,
        pullRequestNumber,
        headSha,
        admissionIdentity,
        undefined,
        false,
        0,
        "assignment",
      ),
    ).toBeNull();
    expect(f.controlDb.sqlite.query("SELECT count(*) AS count FROM review_jobs").get()).toEqual({ count: 0 });
  } finally {
    f.controlDb.close();
    f.workerDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

for (const authority of ["assignment", "auto_self"] as const)
  test(`#314 CI-off claims a queued ${authority} job after a newer running optional CI observation`, () => {
    const f = optionalFixture();
    try {
      const pullRequestNumber = 5413;
      const headSha = "e".repeat(40);
      const { job, admissionIdentity } = queueOptionalJob(f.control, authority, pullRequestNumber, headSha);
      f.control.recordCiAndEnqueue(
        optionalRepository.id,
        pullRequestNumber,
        headSha,
        "FAILED",
        undefined,
        admissionIdentity,
        true,
        false,
        0,
        undefined,
        undefined,
        authority,
      );
      expect(
        f.controlDb.sqlite
          .query(
            "SELECT status, running FROM ci_snapshots WHERE repository_id = ? AND pull_request_number = ? ORDER BY rowid DESC LIMIT 1",
          )
          .get(optionalRepository.id, pullRequestNumber),
      ).toEqual({ status: "FAILED", running: 1 });
      expect(
        f.controlDb.sqlite
          .query("SELECT id, state FROM review_jobs WHERE repository_id = ? AND pull_request_number = ?")
          .all(optionalRepository.id, pullRequestNumber),
      ).toEqual([{ id: job.id, state: "QUEUED" }]);
      const claimed = f.control.claimNextReviewJob();
      expect(claimed).toMatchObject({ id: job.id, state: "RUNNING", requestAuthority: authority });
      if (!claimed?.claimToken) throw new Error("expected optional running-CI claim");
      expect(claimed.claimToken).toEqual(expect.any(String));
    } finally {
      f.controlDb.close();
      f.workerDb.close();
      rmSync(f.directory, { recursive: true, force: true });
    }
  });

for (const authority of ["assignment", "auto_self"] as const)
  test(`#314 CI-off claims a queued ${authority} job when no CI row remains`, () => {
    const f = optionalFixture();
    try {
      const pullRequestNumber = 5414;
      const headSha = "f".repeat(40);
      const { job } = queueOptionalJob(f.control, authority, pullRequestNumber, headSha);
      f.controlDb.sqlite.query("UPDATE review_jobs SET ci_snapshot_id = NULL WHERE id = ?").run(job.id);
      f.controlDb.sqlite
        .query("DELETE FROM ci_snapshots WHERE repository_id = ? AND pull_request_number = ?")
        .run(optionalRepository.id, pullRequestNumber);
      expect(f.controlDb.sqlite.query("SELECT count(*) AS count FROM ci_snapshots").get()).toEqual({ count: 0 });
      const claimed = f.control.claimNextReviewJob();
      expect(claimed).toMatchObject({ id: job.id, state: "RUNNING", requestAuthority: authority });
      if (!claimed?.claimToken) throw new Error("expected missing-CI optional claim");
      expect(claimed.claimToken).toEqual(expect.any(String));
      expect(f.controlDb.sqlite.query("SELECT count(*) AS count FROM ci_snapshots").get()).toEqual({ count: 0 });
    } finally {
      f.controlDb.close();
      f.workerDb.close();
      rmSync(f.directory, { recursive: true, force: true });
    }
  });

for (const mode of ["delayed-drain", "one-open-command"] as const)
  test(`#452 a FAILED local attempt does not leave a RUNNING reservation after ${mode} and restart`, async () => {
    const f = fixture();
    setLocalLaneLimit(f.control, 2);
    enqueue(f.control, 7);
    const started = Promise.withResolvers<ReviewJob>();
    const settled = Promise.withResolvers<void>();
    let commands: string[] = [];
    const stop = startReviewWorkerLifecycle(f.worker, {
      executeReview: async (job) => {
        const token = job.claimToken!;
        expect(f.worker.openLocalResultHandoff(job.id, token)).toBeTrue();
        commands = Array.from({ length: 32 }, () => f.worker.beginLocalCommandCustody(job.id, token));
        started.resolve(job);
        throw new UndrainedCommandError();
      },
      isLocalExecutionDrained: (job) => f.worker.isLocalCommandCustodyDrained(job.id, job.claimToken!),
      afterReviewSettlement: () => settled.resolve(),
      diagnose: () => {},
      reviewPollIntervalMs: 60_000,
      leaseReconciliationIntervalMs: 60_000,
    });
    let restartedDb: ParangDatabase | undefined;
    try {
      const job = await barrier(started.promise);
      await barrier(settled.promise);
      const token = job.claimToken!;
      expect(commands).toHaveLength(32);
      expect(f.controlDb.sqlite.query("SELECT state,completion_code FROM review_jobs WHERE id=?").get(job.id)).toEqual({
        state: "FAILED",
        completion_code: "runtime_failure",
      });
      expect(
        f.controlDb.sqlite.query("SELECT state,outcome_kind,outcome_code FROM review_runs WHERE id=?").get(token),
      ).toEqual({ state: "FAILED", outcome_kind: "runtime_failure", outcome_code: "runtime_failure" });
      for (const command of mode === "one-open-command" ? commands.slice(0, 31) : commands)
        f.controlDb.sqlite.query("UPDATE local_command_executions_v1 SET state='DRAINED' WHERE id=?").run(command);
      expect(f.worker.closeLocalCommandCustody(job.id, token)).toBeTrue();
      expect(f.worker.isLocalCommandCustodyDrained(job.id, token)).toBe(mode === "delayed-drain");
      await stop();
      // Existing live work must survive the same restart reconciliation untouched.
      markLocalReady(f.worker);
      enqueue(f.control, 8);
      const live = f.worker.claimNextReviewJob();
      if (!live?.claimToken) throw new Error("expected live local claim");
      expect(f.worker.reserveLocalExecution(live.id, live.claimToken, "b".repeat(64))).toBeTrue();
      expect(f.worker.openLocalResultHandoff(live.id, live.claimToken)).toBeTrue();
      f.worker.beginLocalCommandCustody(live.id, live.claimToken);
      restartedDb = new ParangDatabase(f.path);
      const restarted = new Repositories(restartedDb);
      const previousClaims = restarted.capturePreviousLocalClaims();
      expect(previousClaims.has(token)).toBeTrue();
      expect(previousClaims.has(live.claimToken)).toBeTrue();
      restarted.recoverLocalPublicationRequeues(previousClaims);
      const states = new Map(
        restartedDb.sqlite
          .query<{ claim_token: string; state: string }, []>(
            "SELECT claim_token,state FROM compute_environment_reservations",
          )
          .all()
          .map((row) => [row.claim_token, row.state] as const),
      );
      expect(states.get(token)).toBe(mode === "delayed-drain" ? "RELEASED" : "UNRESOLVED");
      expect(states.get(live.claimToken)).toBe("RUNNING");
      expect(restarted.computeEnvironments.get("local")).toMatchObject(
        mode === "delayed-drain"
          ? { running: 1, reserved: 0, unresolved: 0, availableLanes: 1 }
          : { running: 1, reserved: 0, unresolved: 1, availableLanes: 0 },
      );
    } finally {
      await stop();
      restartedDb?.close();
      f.workerDb.close();
      f.controlDb.close();
      rmSync(f.directory, { recursive: true, force: true });
    }
  });

for (const mode of ["delayed-drain", "one-open-command"] as const)
  test(`#452 stale local attempt reconciliation preserves a live SSH attempt of the same job after ${mode}`, () => {
    const f = fixture();
    let restartedDb: ParangDatabase | undefined;
    try {
      setLocalLaneLimit(f.control, 1);
      enqueue(f.control, 7);
      const local = f.worker.claimNextReviewJob();
      if (!local?.claimToken || local.environmentId !== "local") throw new Error("expected initial local claim");
      expect(f.worker.reserveLocalExecution(local.id, local.claimToken, "a".repeat(64))).toBeTrue();
      expect(f.worker.openLocalResultHandoff(local.id, local.claimToken)).toBeTrue();
      const drainedCommand = f.worker.beginLocalCommandCustody(local.id, local.claimToken);
      const openCommand = f.worker.beginLocalCommandCustody(local.id, local.claimToken);
      f.worker.failReviewJob(local.id, local.claimToken, "runtime failure");
      for (const command of mode === "one-open-command" ? [drainedCommand] : [drainedCommand, openCommand])
        f.controlDb.sqlite.query("UPDATE local_command_executions_v1 SET state='DRAINED' WHERE id=?").run(command);
      expect(f.worker.closeLocalCommandCustody(local.id, local.claimToken)).toBeTrue();
      expect(f.worker.isLocalCommandCustodyDrained(local.id, local.claimToken)).toBe(mode === "delayed-drain");
      const remote = readyRemote(f.control, 10, 1);
      const snapshotId = f.controlDb.sqlite
        .query<{ id: string }, []>("SELECT id FROM ci_snapshots ORDER BY rowid DESC LIMIT 1")
        .get()?.id;
      expect(
        f.control.retryOperatorReview(local.id, undefined, local.headSha, () =>
          f.control.enqueueReviewForPassedHead(
            repository.id,
            local.pullRequestNumber,
            local.headSha,
            { ...identity, requestEpoch: new Date().toISOString() },
            snapshotId,
            true,
            100,
            "manual",
          ),
        ),
      ).toBe("requeued");
      const live = f.worker.claimNextReviewJob();
      if (!live?.claimToken) throw new Error("expected live SSH claim");
      expect(live).toMatchObject({ id: local.id, environmentId: remote.id, state: "RUNNING" });
      expect(live.claimToken).not.toBe(local.claimToken);
      expect(
        f.worker.computeEnvironments.transitionReservation(live.claimToken, "RESERVED", "DISPATCHING", {
          descriptorDigest: "b".repeat(64),
        }),
      ).toBeTrue();
      expect(f.worker.computeEnvironments.transitionReservation(live.claimToken, "DISPATCHING", "RUNNING")).toBeTrue();
      restartedDb = new ParangDatabase(f.path);
      const restarted = new Repositories(restartedDb);
      const previousClaims = restarted.capturePreviousLocalClaims();
      expect(previousClaims.has(local.claimToken)).toBeTrue();
      expect(previousClaims.has(live.claimToken)).toBeFalse();
      const jobBefore = restartedDb.sqlite.query("SELECT * FROM review_jobs WHERE id=?").get(local.id);
      const remoteReservationBefore = restartedDb.sqlite
        .query("SELECT * FROM compute_environment_reservations WHERE claim_token=?")
        .get(live.claimToken);
      const remoteRunBefore = restartedDb.sqlite.query("SELECT * FROM review_runs WHERE id=?").get(live.claimToken);
      expect(jobBefore).toMatchObject({
        state: "RUNNING",
        claim_token: live.claimToken,
        request_authority: "manual",
        lease_expires_at: expect.any(String),
      });
      restarted.recoverLocalPublicationRequeues(previousClaims);
      const states = new Map(
        restartedDb.sqlite
          .query<{ claim_token: string; state: string }, []>(
            "SELECT claim_token,state FROM compute_environment_reservations",
          )
          .all()
          .map((row) => [row.claim_token, row.state] as const),
      );
      expect(states.get(local.claimToken)).toBe(mode === "delayed-drain" ? "RELEASED" : "UNRESOLVED");
      expect(states.get(live.claimToken)).toBe("RUNNING");
      expect(restarted.hasLiveReviewClaim(local.id, live.claimToken)).toBeTrue();
      expect(restartedDb.sqlite.query("SELECT * FROM review_jobs WHERE id=?").get(local.id)).toEqual(jobBefore);
      expect(
        restartedDb.sqlite
          .query("SELECT * FROM compute_environment_reservations WHERE claim_token=?")
          .get(live.claimToken),
      ).toEqual(remoteReservationBefore);
      expect(restartedDb.sqlite.query("SELECT * FROM review_runs WHERE id=?").get(live.claimToken)).toEqual(
        remoteRunBefore,
      );
      expect(restartedDb.sqlite.query("SELECT state FROM review_runs WHERE id=?").get(local.claimToken)).toEqual({
        state: "FAILED",
      });
      expect(
        restartedDb.sqlite
          .query<{ state: string }, [string]>("SELECT state FROM local_command_executions_v1 WHERE id=?")
          .get(mode === "delayed-drain" ? drainedCommand : openCommand),
      ).toEqual({ state: mode === "delayed-drain" ? "DRAINED" : "OPEN" });
      expect(
        restartedDb.sqlite
          .query("SELECT state FROM local_command_attempts_v1 WHERE claim_token=?")
          .get(local.claimToken),
      ).toEqual({ state: "CLOSED" });
      expect(restarted.computeEnvironments.get(remote.id)).toMatchObject({
        running: 1,
        reserved: 0,
        unresolved: 0,
        availableLanes: 0,
      });
      expect(restarted.computeEnvironments.get("local")).toMatchObject(
        mode === "delayed-drain"
          ? { running: 0, reserved: 0, unresolved: 0, availableLanes: 1 }
          : { running: 0, reserved: 0, unresolved: 1, availableLanes: 0 },
      );
    } finally {
      restartedDb?.close();
      f.workerDb.close();
      f.controlDb.close();
      rmSync(f.directory, { recursive: true, force: true });
    }
  });
