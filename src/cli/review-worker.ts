import { realpath } from "node:fs/promises";
import { lstat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { loadConfigFile } from "../config/load.js";
import { startWebhookServer } from "../http/server.js";
import { redactLogFields, StructuredLogger } from "../observability/logger.js";
import { ControlPlaneMetrics, PrometheusMetrics } from "../observability/metrics.js";
import { acquireNativeFileLock } from "../runtime/native-child-process.js";
import { createProductionReviewWorkerRuntime } from "../runtime/production.js";
import { controllerWorktreeMarker, reclaimAuthorizedControllerWorktree } from "../runtime/gjc-controller-worktree.js";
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

async function lstatOrAbsent(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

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
    const config = await loadConfigFile(configPath);
    const databasePath = await realpath(requiredEnvironment("PARANG_DATABASE_PATH"));
    const workspaceRoot = resolve(requiredEnvironment("PARANG_WORKSPACE_ROOT"));
    const maxAgeMs = nonNegativeIntegerFromEnvironment("PARANG_CLEANUP_MAX_AGE_MS", 604_800_000);
    const port = portFromEnvironment("PARANG_WORKER_METRICS_PORT", 8788);
    if (shutdown.signal.aborted) return;
    releaseLock = await acquireNativeFileLock(databasePath, 0);
    if (shutdown.signal.aborted) return;
    database = new ParangDatabase(databasePath);
    const prometheus = new PrometheusMetrics();
    const metrics = new ControlPlaneMetrics(prometheus);
    const repositories = new Repositories(database);
    const workspaceMetadata = await lstatOrAbsent(workspaceRoot);
    const workspaceRootIsSafe =
      workspaceMetadata !== undefined && !workspaceMetadata.isSymbolicLink() && workspaceMetadata.isDirectory();
    if (workspaceRootIsSafe) {
      const diagnoseStartupCleanupFailure = (
        cause: unknown,
        phase: "incomplete" | "reaping",
        checkoutName: string,
        quarantineName?: string,
      ): void => {
        metrics.worktreeReclaim("failed");
        const original =
          cause instanceof Error
            ? {
                name: cause.name.slice(0, 128),
                message: cause.message.slice(0, 1024),
                ...("code" in cause && typeof cause.code === "string" ? { code: cause.code.slice(0, 64) } : {}),
                ...("syscall" in cause && typeof cause.syscall === "string"
                  ? { syscall: cause.syscall.slice(0, 64) }
                  : {}),
              }
            : {
                name: "ThrownValue",
                message:
                  typeof cause === "string" ? cause.slice(0, 1024) : `non-Error cleanup failure (${typeof cause})`,
              };
        const diagnostic = redactLogFields({
          name: "StartupCleanupError",
          message: "controller worktree startup cleanup deferred",
          phase,
          checkoutName: checkoutName.slice(0, 200),
          ...(quarantineName === undefined ? {} : { quarantineName: quarantineName.slice(0, 256) }),
          cause: original,
        });
        const log = (): void =>
          new StructuredLogger().error("controller worktree startup cleanup deferred", {
            component: "review-worker",
            ...diagnostic,
          });
        try {
          if (runtime?.diagnose) runtime.diagnose({ component: "review-worker", error: diagnostic });
          else log();
        } catch {
          try {
            log();
          } catch {
            // A diagnostic sink must not prevent independent custody records from recovering.
          }
        }
      };
      for (const incomplete of repositories.controllerWorktrees.listIncomplete(workspaceRoot)) {
        try {
          const source = await lstatOrAbsent(join(workspaceRoot, incomplete.checkoutName));
          if (incomplete.state === "NEVER_MATERIALIZED" && source === undefined) {
            repositories.controllerWorktrees.reclaimNeverMaterialized(workspaceRoot, incomplete.checkoutName);
            metrics.worktreeReclaim("removed");
          } else {
            repositories.controllerWorktrees.preserveIncomplete(workspaceRoot, incomplete.checkoutName);
            metrics.worktreeReclaim("ambiguous");
          }
        } catch (error) {
          diagnoseStartupCleanupFailure(error, "incomplete", incomplete.checkoutName);
        }
      }
      const terminalReclaims = repositories.controllerWorktrees
        .listTerminalCleanup(workspaceRoot)
        .flatMap((candidate) => {
          const reclaim = repositories.controllerWorktrees.claimTerminalCleanup(workspaceRoot, candidate.checkoutName);
          return reclaim === undefined ? [] : [reclaim];
        });
      for (const reclaim of [
        ...terminalReclaims,
        ...repositories.controllerWorktrees.listReapingCleanup(workspaceRoot),
      ]) {
        try {
          const marker = controllerWorktreeMarker({
            workspaceRoot,
            checkoutName: reclaim.checkoutName,
            headSha: reclaim.headSha,
            baseSha: reclaim.baseSha,
          });
          const commitmentMatches = marker.digest === reclaim.markerDigest;
          const authorizedMarker = { text: marker.text, digest: reclaim.markerDigest };
          const outcome = await reclaimAuthorizedControllerWorktree({
            workspaceRoot,
            name: reclaim.checkoutName,
            quarantineName: reclaim.quarantineName,
            marker: authorizedMarker,
          });
          if (outcome === "gone" || outcome === "removed") {
            repositories.controllerWorktrees.markReclaimed(workspaceRoot, reclaim.checkoutName, reclaim.quarantineName);
            metrics.worktreeReclaim("removed");
          } else {
            repositories.controllerWorktrees.markPreserved(workspaceRoot, reclaim.checkoutName, reclaim.quarantineName);
            metrics.worktreeReclaim(commitmentMatches ? "refused" : "ambiguous");
          }
        } catch (error) {
          diagnoseStartupCleanupFailure(error, "reaping", reclaim.checkoutName, reclaim.quarantineName);
        }
      }
    }
    createdRuntime =
      runtime ?? (await createProductionReviewWorkerRuntime({ config, configPath, repositories, metrics }));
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
        reclaim: async (name) => {
          try {
            const reclaim =
              repositories.controllerWorktrees.claimReapingCleanup(workspaceRoot, name) ??
              repositories.controllerWorktrees.claimTerminalCleanup(workspaceRoot, name);
            if (!reclaim) {
              workerRuntime.metrics?.worktreeReclaim("active");
              return "refused";
            }
            const marker = controllerWorktreeMarker({
              workspaceRoot,
              checkoutName: reclaim.checkoutName,
              headSha: reclaim.headSha,
              baseSha: reclaim.baseSha,
            });
            if (marker.digest !== reclaim.markerDigest) {
              repositories.controllerWorktrees.markPreserved(
                workspaceRoot,
                reclaim.checkoutName,
                reclaim.quarantineName,
              );
              workerRuntime.metrics?.worktreeReclaim("ambiguous");
              return "refused";
            }
            const outcome = await reclaimAuthorizedControllerWorktree({
              workspaceRoot,
              name: reclaim.checkoutName,
              quarantineName: reclaim.quarantineName,
              marker,
            });
            if (outcome !== "refused")
              repositories.controllerWorktrees.markReclaimed(
                workspaceRoot,
                reclaim.checkoutName,
                reclaim.quarantineName,
              );
            else
              repositories.controllerWorktrees.markPreserved(
                workspaceRoot,
                reclaim.checkoutName,
                reclaim.quarantineName,
              );
            workerRuntime.metrics?.worktreeReclaim(outcome === "removed" || outcome === "gone" ? "removed" : "refused");
            return outcome;
          } catch (error) {
            workerRuntime.metrics?.worktreeReclaim("failed");
            throw new Error("authorized worktree cleanup failed");
          }
        },
        diagnose: (message) => diagnose("cleanup", new Error(message)),
      },
      diagnose,
      stopLifecycle.startupReady,
      metrics,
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
  metrics: ControlPlaneMetrics,
): () => Promise<void> {
  let stopped = false;
  let inFlight: Promise<void> | undefined;
  const schedule = (): void => {
    if (stopped || inFlight !== undefined) return;
    inFlight = (async () => {
      try {
        await ready;
        if (!stopped) {
          await cleanupStaleArtifacts(options);
          metrics.cleanup("success");
        }
      } catch (error) {
        metrics.cleanup("failure");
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
