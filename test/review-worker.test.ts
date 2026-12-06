import { expect, spyOn, test } from "bun:test";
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
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { parseNativeReviewAnalysis, validateNativeReviewEvidence } from "../src/review/analysis.js";
import { controllerWorktreeMarker, controllerWorktreeMarkerName } from "../src/runtime/gjc-controller-worktree.js";
import { gjcReviewPolicyDigest } from "../src/runtime/gjc-review-session.js";
import { acquireNativeFileLock } from "../src/runtime/native-child-process.js";
import { createReviewDiagnosticStore, REVIEW_DIAGNOSTIC_MAX_AGE_MS } from "../src/runtime/review-diagnostic-store.js";
import { ParangDatabase } from "../src/storage/database.js";
import { makeDescriptionSnapshotKey, Repositories, type ReviewJob } from "../src/storage/repositories.js";
import { type CiObservation, processCiObservation } from "../src/workers/ci-gate.js";
import { type ReviewExecution, runOneReview } from "../src/workers/scheduler.js";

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
function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "parang-worker-"));
  const path = join(directory, "shared.sqlite");
  const controlDb = new ParangDatabase(path);
  const workerDb = new ParangDatabase(path);
  const control = new Repositories(controlDb);
  const worker = new Repositories(workerDb);
  control.upsertRepository(repository);
  return { directory, path, controlDb, workerDb, control, worker };
}
function enqueue(repositories: Repositories, number = 7): ReviewJob {
  const job = repositories.recordCiAndEnqueue(repository.id, number, "a".repeat(40), "PASSED", undefined, identity);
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
        schemaVersion: 1,
        headSha: job.headSha,
        baseSha: job.baseSha,
        verdict: "APPROVED",
        summary: "Reviewed",
        verification: [],
        limitations: [],
        axes: Object.fromEntries(
          ["A1", "A2", "A3", "A4", "A5"].map((axis) => [axis, { verdict: "APPROVED", coverage: "Inspected" }]),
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
  ["an unknown gjc.preset", undefined, 1, "GJC model profile is unavailable: missing-preset", "missing-preset"],
] as const)(
  "review-worker start reads PARANG_REVIEW_DEADLINE_MINUTES and checks gjc.preset: %s",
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
      if (dashboardMax !== undefined) f.control.setDashboardConcurrencyTarget(dashboardMax);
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
      expect(f.control.getDashboardConcurrencyTarget()).toBe(dashboardMax);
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
    f.control.setDashboardConcurrencyTarget(0);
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
    f.control.setDashboardConcurrencyTarget(0);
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
    f.control.setDashboardConcurrencyTarget(0);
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
    f.control.setDashboardConcurrencyTarget(0);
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
import { writeFileSync } from "node:fs";
writeFileSync(process.env.READY!, process.cwd());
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
    f.control.setDashboardConcurrencyTarget(0);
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
      f.control.setDashboardConcurrencyTarget(0);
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
  f.control.setDashboardConcurrencyTarget(7);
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
  f.control.setDashboardConcurrencyTarget(2);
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
    expect(f.control.dashboardStatus().concurrency.active).toBe(2);
    releases.get(starts[0]!)!.resolve({ verdict: "APPROVED", detail: {} });
    // until's subsecond bound is well below the 60s timer. The second review
    // remains unresolved throughout, so execution has not been serialized.
    await until(() => starts.length === 3);
    expect(f.control.dashboardStatus().concurrency.active).toBe(2);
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
  f.control.setDashboardConcurrencyTarget(1);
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
    await until(() => executions === 2 && f.control.dashboardStatus().concurrency.active === 0);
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
  f.control.setDashboardConcurrencyTarget(2);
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
    f.control.setDashboardConcurrencyTarget(target);
    releases.get(starts[0]!)!.resolve({ verdict: "APPROVED", detail: {} });
    await until(() => f.control.dashboardStatus().concurrency.active === 1);
    await Bun.sleep(20);
    expect(starts).toHaveLength(2);
    expect(aborts).toEqual([]);
    releases.get(starts[1]!)!.resolve({ verdict: "APPROVED", detail: {} });
    if (target === 0) {
      await until(() => f.control.dashboardStatus().concurrency.active === 0);
      await Bun.sleep(20);
      expect(starts).toHaveLength(2);
      expect(f.control.dashboardStatus().queueDepth).toBe(1);
      expect(aborts).toEqual([]);
      f.control.setDashboardConcurrencyTarget(1);
    }
    await until(() => starts.length === 3);
    expect(f.control.dashboardStatus().concurrency.active).toBe(1);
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
  f.control.setDashboardConcurrencyTarget(0);
  const readTarget = spyOn(f.worker, "getDashboardConcurrencyTarget");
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
    await until(() => readTarget.mock.calls.length >= 4);
    expect(starts).toEqual([]);
    expect(claim).not.toHaveBeenCalled();
    expect(f.control.dashboardStatus().jobs).toContainEqual(
      expect.objectContaining({ id: queued.id, state: "QUEUED" }),
    );
    expect(f.control.getDashboardConcurrencyTarget()).toBe(0);
    expect(
      f.workerDb.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM review_runs").get()?.count,
    ).toBe(0);
    f.control.setDashboardConcurrencyTarget(1);
    await until(() => starts.length === 1);
    expect(starts).toEqual([queued.id]);
  } finally {
    execution.resolve({ verdict: "APPROVED", detail: {} });
    await stop();
    claim.mockRestore();
    readTarget.mockRestore();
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
    expect(f.control.dashboardStatus().concurrency.active).toBe(0);
    await stop();
  } finally {
    await stop();
    f.controlDb.close();
    f.workerDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});
