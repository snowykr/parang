import { lstat, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyReviewWorkerRuntime } from "../../scripts/stage-review-test-runtime.js";
import { loadConfigFile } from "../config/load.js";
import { startWebhookServer } from "../http/server.js";
import { ControlPlaneMetrics, PrometheusMetrics } from "../observability/metrics.js";
import { acquireNativeFileLock } from "../runtime/native-child-process.js";
import {
  controllerWorktreeMarker,
  parseControllerWorktreeName,
  reclaimAuthorizedControllerWorktree,
} from "../runtime/gjc-controller-worktree.js";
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
    const workspaceRoot = resolve(requiredEnvironment("PARANG_WORKSPACE_ROOT"));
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
    const custody = repositories.controllerWorktrees;
    stopLifecycle = startReviewWorkerLifecycle(repositories, workerRuntime, async () => {
      for (const row of custody.listIncomplete(workspaceRoot)) {
        if (row.state === "NEVER_MATERIALIZED" && (await safelyAbsent(workspaceRoot, row.checkoutName)))
          custody.reclaimNeverMaterialized(workspaceRoot, row.checkoutName);
        else custody.preserveIncomplete(workspaceRoot, row.checkoutName);
      }
    });
    const diagnose = (component: "cleanup", error: unknown): void => workerRuntime.diagnose?.({ component, error });
    const reclaim = async (name: string): Promise<"removed" | "gone" | "refused"> => {
      const authority =
        custody.claimReapingCleanup(workspaceRoot, name) ?? custody.claimTerminalCleanup(workspaceRoot, name);
      if (!authority) return "refused";
      const marker = controllerWorktreeMarker(authority);
      const outcome =
        marker.digest === authority.markerDigest ? await reclaimAuthorizedControllerWorktree(authority) : "refused";
      if (outcome === "refused")
        custody.markPreserved(authority.workspaceRoot, authority.checkoutName, authority.quarantineName);
      else custody.markReclaimed(authority.workspaceRoot, authority.checkoutName, authority.quarantineName);
      return outcome;
    };
    stopCleanup = startCleanupWorker(
      {
        workspaceRoot,
        maxAgeMs,
        reclaim,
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

async function safelyAbsent(root: string, name: string): Promise<boolean> {
  if (!parseControllerWorktreeName(name)) return false;
  const rootStat = await lstat(root).catch((error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return false;
  const child = await lstat(resolve(root, name)).catch((error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  });
  return child === undefined;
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
