import { realpath } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { verifyReviewWorkerRuntime } from "../../scripts/stage-review-test-runtime.js";
import { loadConfigFile } from "../config/load.js";
import { startWebhookServer } from "../http/server.js";
import { ControlPlaneMetrics, PrometheusMetrics } from "../observability/metrics.js";
import { acquireNativeFileLock } from "../runtime/native-child-process.js";
import { createProductionReviewWorkerRuntime } from "../runtime/production.js";
import { ParangDatabase } from "../storage/database.js";
import { Repositories } from "../storage/repositories.js";
import { cleanupStaleArtifacts } from "../workers/cleanup.js";
import {
  nonNegativeIntegerFromEnvironment,
  portFromEnvironment,
  registerProcessShutdown,
  requiredEnvironment,
} from "./daemon/process.js";
import { startReviewWorkerLifecycle, type ReviewWorkerRuntime } from "./daemon/review-worker.js";

/** Execution owns a kernel lock on the existing database, never the control listener. */
export async function runReviewWorker(configPath: string, runtime?: ReviewWorkerRuntime): Promise<void> {
  const shutdown = registerProcessShutdown();
  let releaseLock: (() => void) | undefined;
  let database: ParangDatabase | undefined;
  let createdRuntime: ReviewWorkerRuntime | undefined;
  let stopLifecycle: ReturnType<typeof startReviewWorkerLifecycle> | undefined;
  let stopping: Promise<void> | undefined;
  let stopCleanup: (() => Promise<void>) | undefined;
  let server: ReturnType<typeof startWebhookServer> | undefined;
  const stop = (): void => {
    if (stopLifecycle !== undefined && stopping === undefined) {
      stopping = stopLifecycle();
      // The shutdown path below observes the rejection after every owner has drained.
      void stopping.catch(() => {});
    }
  };
  shutdown.signal.addEventListener("abort", stop);
  try {
    const verifiedRuntimeDigest = runtime
      ? undefined
      : verifyReviewWorkerRuntime(fileURLToPath(new URL("../../", import.meta.url))).outputTreeSha256;
    const config = await loadConfigFile(configPath);
    const databasePath = await realpath(requiredEnvironment("PARANG_DATABASE_PATH"));
    const workspaceRoot = requiredEnvironment("PARANG_WORKSPACE_ROOT");
    const maxAgeMs = nonNegativeIntegerFromEnvironment("PARANG_CLEANUP_MAX_AGE_MS", 604_800_000);
    const port = portFromEnvironment("PARANG_WORKER_METRICS_PORT", 8788);
    if (shutdown.signal.aborted) return;
    releaseLock = await acquireNativeFileLock(databasePath, 0);
    if (shutdown.signal.aborted) return;
    database = new ParangDatabase(databasePath);
    const repositories = new Repositories(database);
    const prometheus = new PrometheusMetrics();
    const metrics = new ControlPlaneMetrics(prometheus);
    createdRuntime =
      runtime ??
      (await createProductionReviewWorkerRuntime({
        config,
        configPath,
        repositories,
        metrics,
        verifiedRuntimeDigest: verifiedRuntimeDigest!,
      }));
    if (shutdown.signal.aborted) return;
    const workerRuntime = {
      ...createdRuntime,
      metrics,
      maxConcurrentReviews: createdRuntime.maxConcurrentReviews ?? config.maxConcurrentReviews ?? 3,
    };
    server = startWebhookServer({ hostname: "127.0.0.1", port, metrics: prometheus });
    stopLifecycle = startReviewWorkerLifecycle(repositories, workerRuntime);
    const diagnose = (component: "cleanup", error: unknown): void => workerRuntime.diagnose?.({ component, error });
    stopCleanup = startCleanupWorker(
      {
        workspaceRoot,
        maxAgeMs,
        isReclaimable: (name) => workerRuntime.isWorktreeReclaimable?.(name) ?? false,
        diagnose: (message) => diagnose("cleanup", new Error(message)),
      },
      diagnose,
      stopLifecycle.startupReady,
    );
    await Promise.race([stopLifecycle.startupReady, shutdown.wait]);
    await shutdown.wait;
  } finally {
    stop();
    try {
      server?.stop(true);
      // Drain both owners even when one fails, retaining singleton custody throughout.
      const results = await Promise.allSettled([stopping ?? createdRuntime?.stopReviewRuntime?.(), stopCleanup?.()]);
      const failure = results.find((result) => result.status === "rejected");
      if (failure?.status === "rejected")
        createdRuntime?.diagnose?.({ component: "review-worker", error: failure.reason });
    } finally {
      try {
        database?.close();
      } finally {
        releaseLock?.();
        shutdown.signal.removeEventListener("abort", stop);
        shutdown.dispose();
      }
    }
  }
}

function startCleanupWorker(
  options: Parameters<typeof cleanupStaleArtifacts>[0],
  diagnose: (component: "cleanup", error: unknown) => void,
  ready: Promise<void>,
): () => Promise<void> {
  let stopped = false;
  let inFlight: Promise<void> | undefined;
  const schedule = (): void => {
    if (stopped || inFlight !== undefined) return;
    inFlight = (async () => {
      try {
        await ready;
        if (!stopped) await cleanupStaleArtifacts(options);
      } catch (error) {
        diagnose("cleanup", error);
      } finally {
        inFlight = undefined;
      }
    })();
  };
  schedule();
  const timer = setInterval(schedule, 60 * 60 * 1_000);
  return async () => {
    stopped = true;
    clearInterval(timer);
    await inFlight;
  };
}
