import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDaemonLifecycle, type DaemonLifecycleStop } from "../src/cli/daemon/lifecycle.js";
import { startReviewWorkerLifecycle } from "../src/cli/daemon/review-worker.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories, type ReviewJob } from "../src/storage/repositories.js";
import type { ReviewExecution } from "../src/workers/scheduler.js";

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
async function barrier<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("barrier timed out")), 2_000);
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

test("dashboard cancellation across SQLite connections revokes the heartbeat and aborts exact execution", async () => {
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
    expect(f.control.cancelDashboardJob(queued.id, "cancelled_by_dashboard").outcome).toBe("cancelled");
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

test("failed and interrupted jobs remain terminal across worker restart", async () => {
  const f = fixture();
  const failed = enqueue(f.control, 7);
  const interrupted = enqueue(f.control, 8);
  let executions = 0;
  const diagnostics: unknown[] = [];
  let stop = startReviewWorkerLifecycle(f.worker, {
    executeReview: async (job) => {
      executions += 1;
      if (job.id === failed.id) throw new Error("model failed");
      throw new DOMException("operator stopped", "AbortError");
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

test("durable concurrency reduction drains active claims without aborting or claiming replacements early", async () => {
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
    f.control.setDashboardConcurrencyTarget(1);
    releases.get(starts[0]!)!.resolve({ verdict: "APPROVED", detail: {} });
    await until(() => f.control.dashboardStatus().concurrency.active === 1);
    await Bun.sleep(20);
    expect(starts).toHaveLength(2);
    expect(aborts).toEqual([]);
    releases.get(starts[1]!)!.resolve({ verdict: "APPROVED", detail: {} });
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
    executeReview: async () => { throw new Error("control must not execute reviews"); },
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
        f.controlDb.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(queued.id)?.state ===
        "FAILED",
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
