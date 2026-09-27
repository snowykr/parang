import { expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDaemonLifecycle, type DaemonLifecycleStop } from "../src/cli/daemon/lifecycle.js";
import { startReviewWorkerLifecycle } from "../src/cli/daemon/review-worker.js";
import { controllerWorktreeMarker } from "../src/runtime/gjc-controller-worktree.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { RateLimitGate } from "../src/github-user/rate-limit.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories, type ReviewJob } from "../src/storage/repositories.js";
import { runOneReview, type ReviewExecution } from "../src/workers/scheduler.js";

const repository = {
  id: "worker-repo",
  provider: "github" as const,
  externalId: "acme/widget",
  owner: "acme",
  name: "widget",
  defaultBranch: "main",
  enabled: true,
  reviewConfigId: "c".repeat(64),
};
const description = createDescriptionObservationV1({ title: "Worker split", body: "Durable execution" });
const identity = {
  baseSha: "b".repeat(40),
  reviewConfigId: repository.reviewConfigId,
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

test.each([
  ["file limit below the default", 1, undefined, undefined, 1],
  ["file limit above the default", 5, undefined, undefined, 5],
  ["injected lower limit", 5, 1, undefined, 1],
  ["injected higher limit", 1, 5, undefined, 5],
  ["durable dashboard override", 1, 2, 4, 4],
  ["file zero pause", 0, undefined, undefined, 0],
  ["injected zero pause", 5, 0, undefined, 0],
  ["durable zero overrides positive limits", 5, 2, 0, 0],
  ["durable positive overrides zero fallbacks", 0, 0, 2, 2],
  ["injected positive overrides file zero", 0, 2, undefined, 2],
] as const)(
  "worker entrypoint honors %s",
  async (_label, fileMax, injectedMax, dashboardMax, expected) => {
    const f = fixture();
    let child: ReturnType<typeof Bun.spawn> | undefined;
    try {
      const jobs = Array.from({ length: 7 }, (_, index) => enqueue(f.control, index + 1));
      if (dashboardMax !== undefined) f.control.setDashboardConcurrencyTarget(dashboardMax);
      const configPath = join(f.directory, "config.toml");
      await writeFile(configPath, `maxConcurrentReviews = ${fileMax}\nrepositories = []\n[providers.github]\n`);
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
  ${injectedMax === undefined ? "" : `maxConcurrentReviews: ${injectedMax},`}
  reviewPollIntervalMs: 20,
  executeReview: async (job) => {
    starts.push(job.id);
    started.resolve();
    await held.promise;
    return { verdict: "APPROVED", detail: {} };
  },
  stopReviewRuntime: async () => { held.resolve(); },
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

test("worker startup preserves incomplete checkouts and reclaims only proven never-materialized absence", async () => {
  const f = fixture();
  let child: ReturnType<typeof Bun.spawn> | undefined;
  try {
    const root = join(f.directory, "workspaces");
    await mkdir(root);
    for (const [number, state, present] of [
      [7, "MATERIALIZING", true],
      [8, "QUARANTINED", true],
      [9, "NEVER_MATERIALIZED", false],
      [10, "NEVER_MATERIALIZED", true],
    ] as const) {
      enqueue(f.control, number);
      const job = f.control.claimNextReviewJob()!;
      const checkoutName = `acme-widget-pr${number}-g1`;
      const marker = controllerWorktreeMarker({
        workspaceRoot: root,
        checkoutName,
        headSha: job.headSha,
        baseSha: job.baseSha,
      });
      const identity = {
        workspaceRoot: root,
        checkoutName,
        jobId: job.id,
        repositoryId: job.repositoryId,
        pullRequestNumber: job.pullRequestNumber,
        headSha: job.headSha,
        baseSha: job.baseSha,
        markerDigest: marker.digest,
        claimToken: job.claimToken!,
        ...(job.evidenceEpoch === undefined ? {} : { evidenceEpoch: job.evidenceEpoch }),
      };
      f.control.controllerWorktrees.reserve(identity);
      expect(f.control.controllerWorktrees.beginMaterialization(identity)).toBe(true);
      if (state !== "MATERIALIZING")
        expect(f.control.controllerWorktrees.markMaterializationFailed(identity, state === "QUARANTINED")).toBe(true);
      if (present) await mkdir(join(root, checkoutName));
    }
    const configPath = join(f.directory, "config.toml");
    await writeFile(configPath, "maxConcurrentReviews = 0\nrepositories = []\n[providers.github]\n");
    const fixturePath = join(f.directory, "worker-startup.ts");
    await writeFile(
      fixturePath,
      `
import { runReviewWorker } from ${JSON.stringify(new URL("../src/cli/review-worker.ts", import.meta.url).href)};
import { ParangDatabase } from ${JSON.stringify(new URL("../src/storage/database.ts", import.meta.url).href)};
const running = runReviewWorker(process.env.CONFIG, { maxConcurrentReviews: 0, executeReview: async () => { throw new Error('unexpected execution'); } });
for (let attempt = 0; attempt < 200; attempt++) {
  try {
    const response = await fetch('http://127.0.0.1:' + process.env.PARANG_WORKER_METRICS_PORT + '/metrics');
    if (response.ok) break;
  } catch {}
  await Bun.sleep(5);
}
const db = new ParangDatabase(process.env.PARANG_DATABASE_PATH);
try {
  let settled = false;
  for (let attempt = 0; attempt < 200; attempt++) {
    const rows = db.sqlite.query("SELECT state FROM controller_worktree_custody_v1").all();
    if (rows.length === 4 && rows.every((row) => row.state === 'PRESERVED' || row.state === 'RECLAIMED')) {
      settled = true;
      break;
    }
    await Bun.sleep(5);
  }
  if (!settled) throw new Error('startup custody reconciliation timed out');
} finally { db.close(); }
process.kill(process.pid, 'SIGTERM');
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
        PARANG_DATABASE_PATH: f.path,
        PARANG_WORKSPACE_ROOT: root,
        PARANG_WORKER_METRICS_PORT: String(port),
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    if (typeof child.stderr === "number" || child.stderr === undefined)
      throw new Error("Worker fixture did not provide a stderr pipe");
    const stderr = new Response(child.stderr).text();
    expect(await barrier(child.exited, 10_000)).toBe(0);
    expect(await stderr).toBe("");
    expect(
      f.controlDb.sqlite
        .query<{ checkout_name: string; state: string }, []>(
          "SELECT checkout_name, state FROM controller_worktree_custody_v1 ORDER BY checkout_name",
        )
        .all(),
    ).toEqual([
      { checkout_name: "acme-widget-pr10-g1", state: "PRESERVED" },
      { checkout_name: "acme-widget-pr7-g1", state: "PRESERVED" },
      { checkout_name: "acme-widget-pr8-g1", state: "PRESERVED" },
      { checkout_name: "acme-widget-pr9-g1", state: "RECLAIMED" },
    ]);
  } finally {
    if (child?.exitCode === null) child.kill("SIGKILL");
    await child?.exited;
    f.controlDb.close();
    f.workerDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
}, 15_000);

test("startup custody sweep completes before admitting a fresh materializing generation", async () => {
  const f = fixture();
  const root = join(f.directory, "workspaces");
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const materialized = Promise.withResolvers<boolean>();
  let stop: DaemonLifecycleStop | undefined;
  try {
    enqueue(f.control, 7);
    const inherited = f.control.claimNextReviewJob()!;
    const inheritedName = "acme-widget-pr7-g1";
    const inheritedMarker = controllerWorktreeMarker({
      workspaceRoot: root,
      checkoutName: inheritedName,
      headSha: inherited.headSha,
      baseSha: inherited.baseSha,
    });
    const inheritedIdentity = {
      workspaceRoot: root,
      checkoutName: inheritedName,
      jobId: inherited.id,
      repositoryId: inherited.repositoryId,
      pullRequestNumber: inherited.pullRequestNumber,
      headSha: inherited.headSha,
      baseSha: inherited.baseSha,
      markerDigest: inheritedMarker.digest,
      claimToken: inherited.claimToken!,
      ...(inherited.evidenceEpoch === undefined ? {} : { evidenceEpoch: inherited.evidenceEpoch }),
    };
    f.control.controllerWorktrees.reserve(inheritedIdentity);
    expect(f.control.controllerWorktrees.beginMaterialization(inheritedIdentity)).toBe(true);
    const fresh = enqueue(f.control, 8);
    const claim = spyOn(f.worker, "claimNextReviewJob");
    try {
      stop = startReviewWorkerLifecycle(
        f.worker,
        {
          maxConcurrentReviews: 1,
          reviewPollIntervalMs: 2,
          executeReview: async (job) => {
            const checkoutName = "acme-widget-pr8-g1";
            const marker = controllerWorktreeMarker({
              workspaceRoot: root,
              checkoutName,
              headSha: job.headSha,
              baseSha: job.baseSha,
            });
            const identity = {
              workspaceRoot: root,
              checkoutName,
              jobId: job.id,
              repositoryId: job.repositoryId,
              pullRequestNumber: job.pullRequestNumber,
              headSha: job.headSha,
              baseSha: job.baseSha,
              markerDigest: marker.digest,
              claimToken: job.claimToken!,
              ...(job.evidenceEpoch === undefined ? {} : { evidenceEpoch: job.evidenceEpoch }),
            };
            f.worker.controllerWorktrees.reserve(identity);
            expect(f.worker.controllerWorktrees.beginMaterialization(identity)).toBe(true);
            materialized.resolve(f.worker.controllerWorktrees.markMaterialized(identity));
            return { verdict: "APPROVED", detail: {} };
          },
        },
        async () => {
          entered.resolve();
          await release.promise;
          for (const row of f.worker.controllerWorktrees.listIncomplete(root))
            f.worker.controllerWorktrees.preserveIncomplete(root, row.checkoutName);
        },
      );
      await barrier(entered.promise);
      await Bun.sleep(20);
      expect(claim).not.toHaveBeenCalled();
      expect(f.controlDb.sqlite.query("SELECT state FROM review_jobs WHERE id = ?").get(fresh.id)).toEqual({
        state: "QUEUED",
      });
      release.resolve();
      await barrier(stop.startupReady);
      expect(await barrier(materialized.promise)).toBe(true);
      expect(
        f.controlDb.sqlite
          .query("SELECT state FROM controller_worktree_custody_v1 WHERE checkout_name = ?")
          .get(inheritedName),
      ).toEqual({ state: "PRESERVED" });
      expect(
        f.controlDb.sqlite
          .query("SELECT state FROM controller_worktree_custody_v1 WHERE checkout_name = ?")
          .get("acme-widget-pr8-g1"),
      ).toEqual({ state: "MATERIALIZED" });
    } finally {
      release.resolve();
      await stop?.();
      claim.mockRestore();
    }
  } finally {
    f.controlDb.close();
    f.workerDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("failed startup custody reconciliation never opens admission", async () => {
  const f = fixture();
  const failure = new Error("custody recovery failed");
  const claim = spyOn(f.worker, "claimNextReviewJob");
  enqueue(f.control);
  const stop = startReviewWorkerLifecycle(
    f.worker,
    { reviewPollIntervalMs: 2, executeReview: async () => ({ verdict: "APPROVED", detail: {} }) },
    async () => {
      throw failure;
    },
  );
  try {
    await expect(stop.startupReady).rejects.toBe(failure);
    await Bun.sleep(20);
    expect(claim).not.toHaveBeenCalled();
  } finally {
    await stop();
    claim.mockRestore();
    f.controlDb.close();
    f.workerDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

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

test.each([
  "configured",
  "durable",
] as const)("%s zero concurrency still polls publication without starting analysis", async (source) => {
  const f = fixture();
  const queued = enqueue(f.control);
  if (source === "durable") f.control.setDashboardConcurrencyTarget(0);
  const claim = spyOn(f.worker, "claimNextReviewJob");
  let executions = 0;
  let publications = 0;
  const stop = startReviewWorkerLifecycle(f.worker, {
    maxConcurrentReviews: source === "configured" ? 0 : 3,
    reviewPollIntervalMs: 2,
    executeReview: async () => {
      executions += 1;
      return { verdict: "APPROVED", detail: {} };
    },
    runPublicationCycle: async () => {
      publications += 1;
    },
  });
  try {
    await stop.startupReady;
    await until(() => publications >= 4);
    expect(executions).toBe(0);
    expect(claim).not.toHaveBeenCalled();
    expect(f.controlDb.sqlite.query("SELECT state, claim_token FROM review_jobs WHERE id = ?").get(queued.id)).toEqual({
      state: "QUEUED",
      claim_token: null,
    });
    expect(f.controlDb.sqlite.query("SELECT count(*) AS count FROM review_runs").get()).toEqual({ count: 0 });
  } finally {
    await stop();
    claim.mockRestore();
    f.controlDb.close();
    f.workerDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("publication remains single-flight across polls while analysis capacity is saturated", async () => {
  const f = fixture();
  enqueue(f.control, 7);
  enqueue(f.control, 8);
  const execution = Promise.withResolvers<ReviewExecution>();
  const firstPublication = Promise.withResolvers<void>();
  const secondPublication = Promise.withResolvers<void>();
  const readTarget = spyOn(f.worker, "getDashboardConcurrencyTarget");
  let executions = 0;
  let publications = 0;
  let activePublications = 0;
  let peakPublications = 0;
  const stop = startReviewWorkerLifecycle(f.worker, {
    maxConcurrentReviews: 1,
    reviewPollIntervalMs: 2,
    executeReview: async () => {
      executions += 1;
      return execution.promise;
    },
    runPublicationCycle: async () => {
      publications += 1;
      activePublications += 1;
      peakPublications = Math.max(peakPublications, activePublications);
      try {
        await (publications === 1 ? firstPublication.promise : secondPublication.promise);
      } finally {
        activePublications -= 1;
      }
    },
  });
  try {
    await stop.startupReady;
    await until(() => publications === 1 && executions === 1);
    let polls = readTarget.mock.calls.length;
    await until(() => readTarget.mock.calls.length >= polls + 4);
    expect(publications).toBe(1);
    expect(activePublications).toBe(1);
    firstPublication.resolve();
    await until(() => publications === 2);
    polls = readTarget.mock.calls.length;
    await until(() => readTarget.mock.calls.length >= polls + 4);
    expect(publications).toBe(2);
    expect(peakPublications).toBe(1);
    expect(executions).toBe(1);
    expect(f.control.dashboardStatus().concurrency.active).toBe(1);
    expect(f.control.dashboardStatus().queueDepth).toBe(1);
  } finally {
    const stopping = stop();
    firstPublication.resolve();
    secondPublication.resolve();
    execution.resolve({ verdict: "APPROVED", detail: {} });
    await stopping;
    readTarget.mockRestore();
    f.controlDb.close();
    f.workerDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("worker stop joins a held publication cycle and never schedules another", async () => {
  const f = fixture();
  const publication = Promise.withResolvers<void>();
  let publications = 0;
  let executions = 0;
  let runtimeStops = 0;
  let stopped = false;
  const stop = startReviewWorkerLifecycle(f.worker, {
    maxConcurrentReviews: 0,
    reviewPollIntervalMs: 2,
    executeReview: async () => {
      executions += 1;
      return { verdict: "APPROVED", detail: {} };
    },
    runPublicationCycle: async () => {
      publications += 1;
      await publication.promise;
    },
    stopReviewRuntime: async () => {
      runtimeStops += 1;
    },
  });
  try {
    await until(() => publications === 1);
    const stopping = stop();
    expect(stop()).toBe(stopping);
    void stopping.then(() => {
      stopped = true;
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(runtimeStops).toBe(1);
    expect(stopped).toBeFalse();
    publication.resolve();
    await barrier(stopping);
    expect(stopped).toBeTrue();
    await Bun.sleep(20);
    expect(publications).toBe(1);
    expect(executions).toBe(0);
  } finally {
    publication.resolve();
    await stop();
    f.controlDb.close();
    f.workerDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("publication pauses behind the rate-limit gate and resumes without analysis capacity", async () => {
  const f = fixture();
  const queued = enqueue(f.control);
  const rateLimitGate = new RateLimitGate();
  rateLimitGate.recordBlocked("rest_primary", Date.now() + 60_000);
  const isBlocked = spyOn(rateLimitGate, "isBlocked");
  const claim = spyOn(f.worker, "claimNextReviewJob");
  let executions = 0;
  let publications = 0;
  const stop = startReviewWorkerLifecycle(f.worker, {
    maxConcurrentReviews: 0,
    rateLimitGate,
    reviewPollIntervalMs: 2,
    executeReview: async () => {
      executions += 1;
      return { verdict: "APPROVED", detail: {} };
    },
    runPublicationCycle: async () => {
      publications += 1;
    },
  });
  try {
    await stop.startupReady;
    await until(() => isBlocked.mock.calls.length >= 8);
    expect(publications).toBe(0);
    rateLimitGate.recordSuccess();
    await until(() => publications >= 2);
    expect(executions).toBe(0);
    expect(claim).not.toHaveBeenCalled();
    expect(f.controlDb.sqlite.query("SELECT state FROM review_jobs WHERE id = ?").get(queued.id)).toEqual({
      state: "QUEUED",
    });
  } finally {
    await stop();
    isBlocked.mockRestore();
    claim.mockRestore();
    f.controlDb.close();
    f.workerDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test.each([
  "throw",
  "reject",
] as const)("publication hook %s is diagnosed without reexecuting failed analysis", async (failure) => {
  const f = fixture();
  const queued = enqueue(f.control);
  const claimed = f.control.claimNextReviewJob()!;
  f.control.failReviewJob(queued.id, claimed.claimToken!, "model failed", { sourceEvidence: "retained analysis" });
  const failedJob = f.controlDb.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(queued.id);
  const failedRuns = f.controlDb.sqlite.query("SELECT * FROM review_runs WHERE job_id = ?").all(queued.id);
  const failureError = new Error("publication unavailable");
  const diagnostics: unknown[] = [];
  const claim = spyOn(f.worker, "claimNextReviewJob");
  let executions = 0;
  let publications = 0;
  const stop = startReviewWorkerLifecycle(f.worker, {
    reviewPollIntervalMs: 2,
    executeReview: async () => {
      executions += 1;
      return { verdict: "APPROVED", detail: {} };
    },
    runPublicationCycle: () => {
      publications += 1;
      if (publications !== 1) return Promise.resolve();
      if (failure === "throw") throw failureError;
      return Promise.reject(failureError);
    },
    diagnose: (diagnostic) => {
      diagnostics.push(diagnostic);
    },
  });
  try {
    await stop.startupReady;
    await until(() => publications >= 3 && claim.mock.calls.length >= 4);
    await stop();
    expect(diagnostics).toEqual([{ component: "review-worker", error: failureError }]);
    expect(executions).toBe(0);
    expect(f.control.claimNextReviewJob()).toBeNull();
    expect(f.controlDb.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(queued.id)).toEqual(failedJob);
    expect(f.controlDb.sqlite.query("SELECT * FROM review_runs WHERE job_id = ?").all(queued.id)).toEqual(failedRuns);
    expect(f.controlDb.sqlite.query("SELECT count(*) AS count FROM review_jobs").get()).toEqual({ count: 1 });
  } finally {
    await stop();
    claim.mockRestore();
    f.controlDb.close();
    f.workerDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test.each([
  "none",
  "defer",
] as const)("returned runtime failure with %s retry never receives a fresh review budget", async (retry) => {
  const f = fixture();
  let stop: DaemonLifecycleStop | undefined;
  const claim = spyOn(f.worker, "claimNextReviewJob");
  try {
    const queued = enqueue(f.control);
    let attempts = 0;
    const detail = {
      phase: "controller",
      code: retry === "defer" ? "review_session_stale" : "runtime_failure",
      sourceEvidence: { artifactSha256: "e".repeat(64), jobId: queued.id },
    } as const;
    const execute = async (job: ReviewJob): Promise<ReviewExecution> => {
      attempts += 1;
      expect(job.id).toBe(queued.id);
      expect(job.headSha).toBe(queued.headSha);
      expect(job.evidenceEpoch).toBe(queued.evidenceEpoch);
      return {
        detail: { ignored: "completion detail is authoritative" },
        completion: {
          kind: "runtime_failure",
          code: detail.code,
          phase: "controller",
          retry,
          detail,
          ...(job.evidenceEpoch === undefined ? {} : { evidenceEpoch: job.evidenceEpoch }),
          ...(retry === "defer" ? { retryNotBefore: "2000-01-01T00:00:00.000Z" } : {}),
        },
      };
    };
    expect(await runOneReview(f.worker, execute)).toBeTrue();
    const failedJob = f.controlDb.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(queued.id);
    const failedRuns = f.controlDb.sqlite.query("SELECT * FROM review_runs WHERE job_id = ?").all(queued.id);
    expect(failedJob).toMatchObject({
      state: "FAILED",
      error: detail.code,
      completion_code: detail.code,
      retry_not_before: null,
      claim_token: null,
      evidence_epoch: queued.evidenceEpoch,
    });
    expect(failedRuns).toHaveLength(1);
    expect(failedRuns[0]).toMatchObject({
      state: "FAILED",
      attempt: 1,
      outcome_kind: "runtime_failure",
      outcome_code: detail.code,
      evidence_epoch: queued.evidenceEpoch,
    });
    const retained = f.controlDb.sqlite
      .query<{ detail_json: string }, [string]>("SELECT detail_json FROM review_runs WHERE job_id = ?")
      .get(queued.id)!;
    expect(JSON.parse(retained.detail_json)).toEqual(detail);
    expect(await runOneReview(f.worker, execute)).toBeFalse();
    claim.mockClear();
    stop = startReviewWorkerLifecycle(f.worker, { executeReview: execute, reviewPollIntervalMs: 2 });
    await stop.startupReady;
    await until(() => claim.mock.calls.length >= 4);
    await stop();
    expect(attempts).toBe(1);
    expect(f.control.claimNextReviewJob()).toBeNull();
    expect(f.controlDb.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(queued.id)).toEqual(failedJob);
    expect(f.controlDb.sqlite.query("SELECT * FROM review_runs WHERE job_id = ?").all(queued.id)).toEqual(failedRuns);
    expect(f.controlDb.sqlite.query("SELECT count(*) AS count FROM review_jobs").get()).toEqual({ count: 1 });
  } finally {
    await stop?.();
    claim.mockRestore();
    f.controlDb.close();
    f.workerDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test.each([
  "publication_pending",
  "publication_ambiguous",
] as const)("%s releases analysis ownership and later publication reads retained evidence without execution", async (code) => {
  const f = fixture();
  let stop: DaemonLifecycleStop | undefined;
  const claim = spyOn(f.worker, "claimNextReviewJob");
  try {
    const queued = enqueue(f.control);
    let executions = 0;
    const detail = {
      phase: "publication",
      code,
      sourceEvidence: { artifactSha256: "e".repeat(64), jobId: queued.id, findings: ["retained finding"] },
    } as const;
    const execute = async (job: ReviewJob): Promise<ReviewExecution> => {
      executions += 1;
      return {
        verdict: "APPROVED",
        detail: { ignored: "completion detail is authoritative" },
        completion: {
          kind: "publication_reconciliation",
          code,
          phase: "publication",
          retry: "publication",
          detail,
          ...(job.evidenceEpoch === undefined ? {} : { evidenceEpoch: job.evidenceEpoch }),
        },
      };
    };
    expect(await runOneReview(f.worker, execute)).toBeTrue();
    const failedJob = f.controlDb.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(queued.id);
    const failedRuns = f.controlDb.sqlite.query("SELECT * FROM review_runs WHERE job_id = ?").all(queued.id);
    expect(failedJob).toMatchObject({
      state: "FAILED",
      completion_code: code,
      error: code,
      retry_not_before: null,
      claim_token: null,
      lease_expires_at: null,
    });
    expect(failedRuns).toHaveLength(1);
    expect(failedRuns[0]).toMatchObject({
      state: "FAILED",
      attempt: 1,
      outcome_kind: "publication_reconciliation",
      outcome_code: code,
      phase: "publication",
      evidence_epoch: queued.evidenceEpoch,
    });
    expect(f.control.claimNextReviewJob()).toBeNull();
    expect(await runOneReview(f.worker, execute)).toBeFalse();
    claim.mockClear();
    const reconciledSources: unknown[] = [];
    stop = startReviewWorkerLifecycle(f.worker, {
      maxConcurrentReviews: 3,
      executeReview: execute,
      reviewPollIntervalMs: 2,
      runPublicationCycle: async () => {
        // The hermetic publisher consumes the original run, not a new SDK execution.
        const source = f.workerDb.sqlite
          .query<{ id: string; detail_json: string }, [string]>(
            "SELECT id, detail_json FROM review_runs WHERE job_id = ?",
          )
          .get(queued.id)!;
        reconciledSources.push({ runId: source.id, detail: JSON.parse(source.detail_json) });
      },
    });
    await stop.startupReady;
    await until(() => reconciledSources.length >= 3 && claim.mock.calls.length >= 4);
    await stop();
    expect(executions).toBe(1);
    const source = f.controlDb.sqlite
      .query<{ id: string }, [string]>("SELECT id FROM review_runs WHERE job_id = ?")
      .get(queued.id)!;
    for (const reconciled of reconciledSources) expect(reconciled).toEqual({ runId: source.id, detail });
    expect(f.control.claimNextReviewJob()).toBeNull();
    expect(f.controlDb.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(queued.id)).toEqual(failedJob);
    expect(f.controlDb.sqlite.query("SELECT * FROM review_runs WHERE job_id = ?").all(queued.id)).toEqual(failedRuns);
    expect(f.controlDb.sqlite.query("SELECT count(*) AS count FROM review_jobs").get()).toEqual({ count: 1 });
  } finally {
    await stop?.();
    claim.mockRestore();
    f.controlDb.close();
    f.workerDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("worker never restarts a terminal job after the review request is removed", async () => {
  const f = fixture();
  try {
    const queued = enqueue(f.control);
    let attempts = 0;
    const execute = async (): Promise<ReviewExecution> => {
      attempts += 1;
      const detail = { phase: "controller", code: "review_request_removed" } as const;
      return {
        detail,
        completion: { kind: "stale_request", code: detail.code, phase: "controller", retry: "none", detail },
      };
    };
    expect(await runOneReview(f.worker, execute)).toBeTrue();
    expect(
      f.controlDb.sqlite.query("SELECT state, completion_code FROM review_jobs WHERE id = ?").get(queued.id),
    ).toEqual({
      state: "CANCELLED",
      completion_code: "review_request_removed",
    });
    expect(await runOneReview(f.worker, execute)).toBeFalse();
    expect(attempts).toBe(1);
    expect(f.controlDb.sqlite.query("SELECT attempt FROM review_runs WHERE job_id = ?").all(queued.id)).toEqual([
      { attempt: 1 },
    ]);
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
  const aborted = Promise.withResolvers<{ id: string; reason: string }>();
  let executions = 0;
  const stop = startReviewWorkerLifecycle(f.worker, {
    executeReview: async (job) => {
      executions += 1;
      started.resolve(job);
      return execution.promise;
    },
    abortReviewJob: (id, reason) => {
      aborted.resolve({ id, reason });
      execution.reject(new DOMException(reason, "AbortError"));
    },
    reviewPollIntervalMs: 2,
    reviewHeartbeatIntervalMs: 2,
  });
  try {
    const claimed = await barrier(started.promise);
    expect(f.control.cancelDashboardJob(queued.id, reason).outcome).toBe("cancelled");
    expect(await barrier(aborted.promise)).toEqual({ id: queued.id, reason: "review claim revoked" });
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

test("worker shutdown preserves the cancelled attempt and never grants the active request a second execution", async () => {
  const f = fixture();
  f.control.upsertReviewRequest({
    repositoryId: repository.id,
    pullRequestNumber: 5338,
    headSha: "a".repeat(40),
    requestedAt: "2026-09-01T00:00:00.000Z",
    source: "poll",
  });
  const queued = enqueue(f.control, 5338);
  const started = Promise.withResolvers<ReviewJob>();
  const execution = Promise.withResolvers<ReviewExecution>();
  let executions = 0;
  const claim = spyOn(f.worker, "claimNextReviewJob");
  let stop = startReviewWorkerLifecycle(f.worker, {
    executeReview: async (job) => {
      executions += 1;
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
    const cancelledJob = f.controlDb.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(queued.id);
    expect(cancelledJob).toMatchObject({
      state: "CANCELLED",
      completion_code: "claim_cancelled",
      claim_token: null,
      evidence_epoch: first.evidenceEpoch,
      request_epoch: first.requestEpoch,
      ci_fingerprint: first.ciFingerprint,
    });
    const retained = f.controlDb.sqlite
      .query<{ detail_json: string }, [string]>("SELECT detail_json FROM review_runs WHERE id = ?")
      .get(first.claimToken!)!;
    expect(JSON.parse(retained.detail_json)).toEqual({
      phase: "operator",
      code: "claim_cancelled",
      reason: "review worker shutdown",
    });
    f.control.recordDiscoveryHealth(repository.id, "completed_reviews", "success");
    const finishedAt = f.controlDb.sqlite
      .query<{ finished_at: string }, [string]>("SELECT finished_at FROM review_jobs WHERE id = ?")
      .get(queued.id)!.finished_at;
    const discoveryTime = f.controlDb.sqlite.query(
      "UPDATE discovery_health SET last_success_at = ? WHERE repository_id = ? AND component = 'completed_reviews'",
    );
    // Even fresher discovery and the same active request do not authorize another analysis.
    discoveryTime.run(new Date(Date.parse(finishedAt) + 1).toISOString(), repository.id);
    claim.mockClear();
    stop = startReviewWorkerLifecycle(f.worker, {
      executeReview: async () => {
        executions += 1;
        return { verdict: "APPROVED", detail: {} };
      },
      reviewPollIntervalMs: 2,
    });
    await stop.startupReady;
    await until(() => claim.mock.calls.length >= 4);
    await stop();
    expect(executions).toBe(1);
    expect(f.control.claimNextReviewJob()).toBeNull();
    expect(f.controlDb.sqlite.query("SELECT * FROM review_jobs WHERE id = ?").get(queued.id)).toEqual(cancelledJob);
    expect(f.controlDb.sqlite.query("SELECT attempt FROM review_runs WHERE job_id = ?").all(queued.id)).toEqual([
      { attempt: 1 },
    ]);
    expect(f.controlDb.sqlite.query("SELECT * FROM review_runs WHERE id = ?").get(first.claimToken!)).toEqual(
      cancelledRun,
    );
  } finally {
    execution.resolve({ verdict: "APPROVED", detail: {} });
    await stop();
    claim.mockRestore();
    f.controlDb.close();
    f.workerDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("formal review published while a shutdown candidate exists prevents worker restart replay", async () => {
  const f = fixture();
  const request = {
    repositoryId: repository.id,
    pullRequestNumber: 5338,
    headSha: "a".repeat(40),
    requestedAt: "2026-09-01T00:00:00.000Z",
    source: "poll" as const,
  };
  f.control.upsertReviewRequest(request);
  const queued = enqueue(f.control, 5338);
  const claimed = f.control.claimNextReviewJob()!;
  const detail = { phase: "operator", code: "claim_cancelled", reason: "review worker shutdown" } as const;
  f.control.cancelReviewJob(claimed.id, claimed.claimToken!, "claim_cancelled", detail, {
    kind: "claim_cancelled",
    code: "claim_cancelled",
    detail,
    retry: "none",
    phase: "operator",
  });
  // Keep the request/job projection active to exercise the independent formal-review guard.
  f.controlDb.sqlite
    .query(`INSERT INTO completed_review_snapshots
    (id, repository_id, pull_request_number, head_sha, status, review_state, submitted_at, observed_at)
    VALUES ('shutdown-formal-review', ?, 5338, ?, 'RESOLVED', 'APPROVED', ?, ?)`)
    .run(repository.id, request.headSha, "2026-09-02T00:00:00.000Z", "2026-09-02T00:00:00.000Z");
  let executions = 0;
  const stop = startReviewWorkerLifecycle(f.worker, {
    executeReview: async () => {
      executions += 1;
      return { verdict: "APPROVED", detail: {} };
    },
  });
  try {
    await stop.startupReady;
    await stop();
    expect(executions).toBe(0);
    expect(f.controlDb.sqlite.query("SELECT state FROM review_jobs WHERE id = ?").get(queued.id)).toEqual({
      state: "CANCELLED",
    });
    expect(f.controlDb.sqlite.query("SELECT attempt FROM review_runs WHERE job_id = ?").all(queued.id)).toEqual([
      { attempt: 1 },
    ]);
  } finally {
    await stop();
    f.controlDb.close();
    f.workerDb.close();
    rmSync(f.directory, { recursive: true, force: true });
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

test.each([
  "configured",
  "durable",
] as const)("%s zero pauses eligible work across polls and resumes without restart", async (source) => {
  const f = fixture();
  const queued = enqueue(f.control);
  if (source === "durable") f.control.setDashboardConcurrencyTarget(0);
  const readTarget = spyOn(f.worker, "getDashboardConcurrencyTarget");
  const claim = spyOn(f.worker, "claimNextReviewJob");
  const starts: string[] = [];
  const execution = Promise.withResolvers<ReviewExecution>();
  const stop = startReviewWorkerLifecycle(f.worker, {
    maxConcurrentReviews: source === "configured" ? 0 : 3,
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
    expect(f.control.getDashboardConcurrencyTarget()).toBe(source === "durable" ? 0 : undefined);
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

test("worker rejects invalid concurrency before starting timers", () => {
  const f = fixture();
  try {
    for (const value of [-1, 0.5, 33, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() =>
        startReviewWorkerLifecycle(f.worker, {
          maxConcurrentReviews: value,
          executeReview: async () => ({ verdict: "APPROVED", detail: {} }),
        }),
      ).toThrow("maxConcurrentReviews must be an integer between 0 and 32");
    }
  } finally {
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

test("immediate shutdown drains startup without claiming queued work or starting publication", async () => {
  const f = fixture();
  enqueue(f.control);
  let executions = 0;
  let publications = 0;
  const stop = startReviewWorkerLifecycle(f.worker, {
    executeReview: async () => {
      executions += 1;
      return { verdict: "APPROVED", detail: {} };
    },
    runPublicationCycle: async () => {
      publications += 1;
    },
    reviewPollIntervalMs: 1,
  });
  try {
    await stop();
    await stop.startupReady;
    expect(executions).toBe(0);
    expect(publications).toBe(0);
    expect(f.control.dashboardStatus().jobs).toContainEqual(expect.objectContaining({ state: "QUEUED" }));
  } finally {
    await stop();
    f.controlDb.close();
    f.workerDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});

test("startup reconciliation failure cannot claim work or publish, and shutdown drains startup", async () => {
  const f = fixture();
  enqueue(f.control);
  let executions = 0;
  let publications = 0;
  f.worker.reconcileExpiredLeases = () => {
    throw new Error("storage unavailable");
  };
  const stop = startReviewWorkerLifecycle(f.worker, {
    executeReview: async () => {
      executions += 1;
      return { verdict: "APPROVED", detail: {} };
    },
    runPublicationCycle: async () => {
      publications += 1;
    },
    diagnose: () => {},
    reviewPollIntervalMs: 2,
  });
  try {
    expect(executions).toBe(0);
    await expect(stop.startupReady).rejects.toThrow("storage unavailable");
    await Bun.sleep(10);
    expect(executions).toBe(0);
    expect(publications).toBe(0);
    expect(f.control.dashboardStatus().concurrency.active).toBe(0);
    await stop();
  } finally {
    await stop();
    f.controlDb.close();
    f.workerDb.close();
    rmSync(f.directory, { recursive: true, force: true });
  }
});
