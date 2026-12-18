import { lstat, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { resolveGjcPreset } from "../config/gjc-preset.js";
import { loadConfigFile } from "../config/load.js";
import { startWebhookServer } from "../http/server.js";
import { notificationTargetsConfigured } from "../notifications/outbox.js";
import { redactLogFields, StructuredLogger } from "../observability/logger.js";
import { ControlPlaneMetrics, PrometheusMetrics } from "../observability/metrics.js";
import { ComputeSessionManager } from "../runtime/compute-session-manager.js";
import { controllerWorktreeMarker, reclaimAuthorizedControllerWorktree } from "../runtime/gjc-controller-worktree.js";
import { sweepStaleReviewProviderViews } from "../runtime/gjc-review-provider-view.js";
import { gjcReviewPolicyDigest } from "../runtime/gjc-review-session.js";
import { createLocalReviewReadinessProbe } from "../runtime/local-review-readiness.js";
import { acquireNativeFileLock } from "../runtime/native-child-process.js";
import { disableProcessDumpable } from "../runtime/process-hardening.js";
import {
  createProductionReviewWorkerRuntime,
  DEFAULT_REVIEW_DEADLINE_MINUTES,
  MAX_REVIEW_DEADLINE_MINUTES,
} from "../runtime/production.js";
import { createSupervisedCommandRunner } from "../runtime/production-command.js";
import { ParangDatabase } from "../storage/database.js";
import { RemoteWorktreeCustody } from "../storage/remote-worktree-custody.js";
import { Repositories } from "../storage/repositories.js";
import { cleanupLiveControllerWorktrees, cleanupStaleArtifacts, cleanupStaleWorkspaces } from "../workers/cleanup.js";
import {
  boundedPositiveIntegerFromEnvironment,
  nonNegativeIntegerFromEnvironment,
  portFromEnvironment,
  registerProcessShutdown,
  requiredEnvironment,
} from "./daemon/process.js";
import { type ReviewWorkerRuntime, startReviewWorkerLifecycle } from "./daemon/review-worker.js";
import { reconcileRepositoryPolicies } from "./daemon/run.js";

async function lstatOrAbsent(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

function cleanupErrorDetails(cause: unknown) {
  return cause instanceof Error
    ? {
        name: cause.name.slice(0, 128),
        message: cause.message.slice(0, 1024),
        ...("code" in cause && typeof cause.code === "string" ? { code: cause.code.slice(0, 64) } : {}),
        ...("syscall" in cause && typeof cause.syscall === "string" ? { syscall: cause.syscall.slice(0, 64) } : {}),
      }
    : {
        name: "ThrownValue",
        message: typeof cause === "string" ? cause.slice(0, 1024) : `non-Error cleanup failure (${typeof cause})`,
      };
}

/**
 * Said once when a checkout becomes PRESERVED: no automatic path reclaims it
 * again, and the hourly scan passes it silently until the operator releases it.
 */
function reportPreserved(checkoutName: string, phase: "startup" | "reaping" | "live" | "stale"): void {
  new StructuredLogger().warn("controller worktree preserved for operator release", {
    component: "cleanup",
    checkoutName: checkoutName.slice(0, 200),
    phase,
    release: "parang worktree release <checkout-name>",
  });
}

/** Execution owns a kernel lock on the existing database, never the control listener. */
export async function runReviewWorker(configPath: string, runtime?: ReviewWorkerRuntime): Promise<void> {
  // The worker holds provider/GitHub/Slack credentials in memory. The sandbox's
  // user namespace keeps reviews out of it; PR_SET_DUMPABLE=0 also refuses other
  // same-uid host processes regardless of kernel.yama.ptrace_scope. stat and
  // cmdline stay readable for supervision.
  const hardened = disableProcessDumpable();
  if (!hardened)
    new StructuredLogger().error("review worker /proc hardening failed", { code: "dumpable-hardening-failed" });
  const shutdown = registerProcessShutdown();
  let releaseLock: Awaited<ReturnType<typeof acquireNativeFileLock>> | undefined;
  let database: ParangDatabase | undefined;
  let createdRuntime: ReviewWorkerRuntime | undefined;
  let computeSessions: ComputeSessionManager | undefined;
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
    const reviewDeadlineMinutes = boundedPositiveIntegerFromEnvironment(
      "PARANG_REVIEW_DEADLINE_MINUTES",
      DEFAULT_REVIEW_DEADLINE_MINUTES,
      MAX_REVIEW_DEADLINE_MINUTES,
    );
    // Preset syntax is controller configuration; availability in the local
    // provider registry is executor readiness and must not stop remote work.
    resolveGjcPreset(config.gjc?.preset);
    if (shutdown.signal.aborted) return;
    releaseLock = await acquireNativeFileLock(databasePath, 0);
    if (shutdown.signal.aborted) return;
    // A crashed review can leave its private provider view behind. Only the
    // worker holding the lock owns those directories, so it removes abandoned
    // ones; a second worker the lock refuses never reaches this. An unreadable
    // or live view is left alone; the sweep never fails startup.
    try {
      await sweepStaleReviewProviderViews(process.env.PARANG_GJC_AGENT_DIR);
    } catch {
      // Best-effort host cleanup only.
    }
    database = new ParangDatabase(databasePath);
    const prometheus = new PrometheusMetrics();
    const metrics = new ControlPlaneMetrics(prometheus);
    // The daemon delivers what the worker enqueues; both read the same environment file.
    const repositories = new Repositories(database, {
      notifyReviewFailures: notificationTargetsConfigured(process.env),
    });
    // Prior owners cannot start more commands while this lock is held. Storage
    // also requires durable per-command drain evidence before releasing custody.
    const previousLocalClaims = repositories.capturePreviousLocalClaims();
    repositories.recoverLocalPublicationRequeues();
    reconcileRepositoryPolicies(config, repositories);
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
        const diagnostic = redactLogFields({
          name: "StartupCleanupError",
          message: "controller worktree startup cleanup deferred",
          phase,
          checkoutName: checkoutName.slice(0, 200),
          ...(quarantineName === undefined ? {} : { quarantineName: quarantineName.slice(0, 256) }),
          cause: cleanupErrorDetails(cause),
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
      const attestedMaterializations = new Set<string>();
      for (const incomplete of repositories.controllerWorktrees.listIncomplete(workspaceRoot)) {
        try {
          // An exact marker or a fresh empty active set does not prove materializer drain.
          // A persisted, settled execution receipt permits retry through the normal terminal/live fences.
          if (
            incomplete.state === "MATERIALIZING" &&
            repositories.controllerWorktrees.hasRecordedExecutionDrainProof(workspaceRoot, incomplete.checkoutName)
          ) {
            attestedMaterializations.add(incomplete.checkoutName);
            continue;
          }
          const source = await lstatOrAbsent(join(workspaceRoot, incomplete.checkoutName));
          if (incomplete.state === "NEVER_MATERIALIZED" && source === undefined) {
            repositories.controllerWorktrees.reclaimNeverMaterialized(workspaceRoot, incomplete.checkoutName);
            metrics.worktreeReclaim("removed");
          } else {
            if (repositories.controllerWorktrees.preserveIncomplete(workspaceRoot, incomplete.checkoutName))
              reportPreserved(incomplete.checkoutName, "startup");
            metrics.worktreeReclaim("ambiguous");
          }
        } catch (error) {
          diagnoseStartupCleanupFailure(error, "incomplete", incomplete.checkoutName);
        }
      }
      for (const candidate of repositories.controllerWorktrees.listTerminalCleanup(workspaceRoot)) {
        // This newly recoverable startup path retains the same PR-wide live/action/publication barriers as the live sweep.
        if (attestedMaterializations.has(candidate.checkoutName))
          repositories.controllerWorktrees.claimLiveCleanup(workspaceRoot, { checkoutName: candidate.checkoutName });
        else repositories.controllerWorktrees.claimTerminalCleanup(workspaceRoot, candidate.checkoutName);
      }
      // Newly claimed terminal records are already included in the REAPING query.
      for (const reclaim of repositories.controllerWorktrees.listReapingCleanup(workspaceRoot)) {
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
            if (
              repositories.controllerWorktrees.markPreserved(
                workspaceRoot,
                reclaim.checkoutName,
                reclaim.quarantineName,
              )
            )
              reportPreserved(reclaim.checkoutName, "reaping");
            metrics.worktreeReclaim(commitmentMatches ? "refused" : "ambiguous");
          }
        } catch (error) {
          diagnoseStartupCleanupFailure(error, "reaping", reclaim.checkoutName, reclaim.quarantineName);
        }
      }
      // Each start names what still waits for the operator; the passes after it stay quiet.
      const held = repositories.controllerWorktrees.listHeldForOperator(workspaceRoot);
      if (held.length > 0)
        new StructuredLogger().warn("controller worktrees await operator release", {
          component: "review-worker",
          count: held.length,
          checkoutNames: held.slice(0, 20).map((record) => record.checkoutName.slice(0, 200)),
          inspect: "parang worktree list",
          release: "parang worktree release <checkout-name>",
        });
    }
    // Environment custody waits on the controller ledger regardless of the local workspace. The summary is
    // bounded and carries stable IDs and reasons only, never host paths; it requests and deletes nothing.
    const heldRemote = new RemoteWorktreeCustody(database).listHeldForOperator();
    if (heldRemote.length > 0) {
      const holdReasons: Record<string, number> = {};
      const environments = Object.create(null) as Record<string, number>;
      for (const record of heldRemote) {
        holdReasons[record.holdReason] = (holdReasons[record.holdReason] ?? 0) + 1;
        const environmentId = record.environmentId.slice(0, 200);
        if (environmentId in environments || Object.keys(environments).length < 20)
          environments[environmentId] = (environments[environmentId] ?? 0) + 1;
      }
      new StructuredLogger().warn("environment worktree custody awaits release", {
        component: "review-worker",
        count: heldRemote.length,
        bulkEligible: heldRemote.filter((record) => record.bulkEligible).length,
        holdReasons,
        environments,
        custodyIds: heldRemote.slice(0, 20).map((record) => record.custodyId.slice(0, 200)),
        inspect: "parang worktree list --environment <id>",
        release: "parang worktree release-bulk --environment <id>",
      });
    }
    const supervisedRunner = createSupervisedCommandRunner(releaseLock.fd);
    if (runtime === undefined) {
      const attemptLogger = new StructuredLogger().child({ component: "remote-review" });
      const claimLease = database.sqlite.query<{ lease_expires_at: string | null }, [string]>(
        "SELECT lease_expires_at FROM review_jobs WHERE claim_token=? AND state='RUNNING'",
      );
      computeSessions = new ComputeSessionManager({
        logAttemptEvent: (event, fields) => {
          if (
            event === "compute_attempt_first_failure" &&
            typeof fields.jobId === "string" &&
            typeof fields.attemptId === "string"
          )
            repositories.recordRemoteAttemptFirstFailure(fields.jobId, fields.attemptId, fields.phase, fields.reason);
          const lease =
            event.startsWith("compute_attempt_first_") && typeof fields.attemptId === "string"
              ? { leaseExpiresAt: claimLease.get(fields.attemptId)?.lease_expires_at ?? null }
              : {};
          attemptLogger.info(event, { ...fields, ...lease });
        },
        store: repositories.computeEnvironments,
        custody: new RemoteWorktreeCustody(database),
        policyDigest: gjcReviewPolicyDigest(),
        readPreset: async () => resolveGjcPreset((await loadConfigFile(configPath)).gjc?.preset),
        hasLiveClaim: (jobId, claimToken) => repositories.hasLiveReviewClaim(jobId, claimToken),
        hasCurrentClaim: (jobId, claimToken) => repositories.hasCurrentReviewClaim(jobId, claimToken),
        heartbeat: (jobId, claimToken, evidence) => repositories.heartbeatRemoteReviewJob(jobId, claimToken, evidence),
        readAcceptedResult: (claimToken) => repositories.readAcceptedComputeResult(claimToken),
        readNegativeResult: (claimToken) => repositories.readNegativeComputeResult(claimToken),
        recordNegativeResult: (receipt) => repositories.recordNegativeComputeResult(receipt),
        cancelUnrestoredAttempt: (jobId, claimToken) => repositories.cancelUnrestoredComputeAttempt(jobId, claimToken),
        convergeRemoteReviewDrain: (proof, phase) => repositories.convergeRemoteReviewDrain(proof, phase),
        listCheckingEnvironmentRequeues: (limit, after) => repositories.listCheckingEnvironmentRequeues(limit, after),
        isCheckingEnvironmentRequeue: (claimToken) => repositories.isCheckingEnvironmentRequeue(claimToken),
        getCheckingEnvironmentRequeue: (claimToken) => repositories.getCheckingEnvironmentRequeue(claimToken),
        recordEnvironmentRequeueResult: (input) => repositories.recordEnvironmentRequeueResult(input),
        settleEnvironmentRequeue: (operationId, target, proof, options) =>
          repositories.settleEnvironmentRequeue(operationId, target, proof, options),
        readOrphanResult: (claimToken) => repositories.readOrphanComputeResult(claimToken),
        recordOrphanResult: (receipt) => repositories.recordOrphanComputeResult(receipt),
        startExecutionClock: (input) => repositories.startReviewExecutionClock(input),
        recordExecutionExtension: (input) => repositories.recordReviewExtensionGrant(input),
        readExecutionExtension: (jobId, claimToken) => repositories.getReviewExtensionGrant(jobId, claimToken),
        readExecutionDecision: (jobId, claimToken) => repositories.getReviewExtensionDecision(jobId, claimToken),
        recordExecutionExtensionRejection: (input) => repositories.recordReviewExtensionRejection(input),
      });
      computeSessions.start();
    }
    createdRuntime =
      runtime ??
      (await createProductionReviewWorkerRuntime({
        config,
        configPath,
        repositories,
        metrics,
        runner: supervisedRunner,
        executionDatabasePath: databasePath,
        reviewDeadlineMinutes,
        ...(computeSessions === undefined ? {} : { remoteReviewCompute: computeSessions }),
      }));
    if (shutdown.signal.aborted) return;
    const workerRuntime = {
      ...createdRuntime,
      ...(previousLocalClaims.size > 0
        ? { recoverPreviousLocalRequeues: () => repositories.recoverLocalPublicationRequeues(previousLocalClaims) }
        : {}),
      metrics,
      ...(runtime === undefined
        ? {
            probeLocalReadiness: createLocalReviewReadinessProbe({
              agentDir: process.env.PARANG_GJC_AGENT_DIR,
              configPath,
              workspaceRoot,
              runner: createSupervisedCommandRunner(releaseLock.fd),
              hardened,
            }),
          }
        : {}),
    };
    server = startWebhookServer({ hostname: "127.0.0.1", port, metrics: prometheus });
    stopLifecycle = startReviewWorkerLifecycle(repositories, workerRuntime);
    const diagnose = (component: "cleanup", error: unknown): void => {
      const diagnostic = redactLogFields(
        error instanceof Error
          ? cleanupErrorDetails(error)
          : typeof error === "object" && error !== null
            ? { ...error }
            : cleanupErrorDetails(error),
      );
      const log = (): void =>
        new StructuredLogger().error("controller worktree cleanup deferred", { component, ...diagnostic });
      try {
        if (workerRuntime.diagnose) workerRuntime.diagnose({ component, error: diagnostic });
        else log();
      } catch {
        try {
          log();
        } catch {
          // Reporting must not reject a timer-owned cleanup pass or suppress later outcomes.
        }
      }
    };
    stopCleanup = startCleanupWorker(
      {
        workspaceRoot,
        maxAgeMs,
        reclaim: async (name) => {
          try {
            const checkoutName =
              repositories.controllerWorktrees.claimReapingCleanup(workspaceRoot, name)?.checkoutName ?? name;
            if (workerRuntime.isWorktreeReclaimable?.(checkoutName) !== true) {
              workerRuntime.metrics?.worktreeReclaim("active");
              return "refused";
            }
            const reclaim = repositories.controllerWorktrees.claimLiveCleanup(workspaceRoot, { checkoutName });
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
              if (
                repositories.controllerWorktrees.markPreserved(
                  workspaceRoot,
                  reclaim.checkoutName,
                  reclaim.quarantineName,
                )
              )
                reportPreserved(reclaim.checkoutName, "stale");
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
            else if (
              repositories.controllerWorktrees.markPreserved(
                workspaceRoot,
                reclaim.checkoutName,
                reclaim.quarantineName,
              )
            )
              reportPreserved(reclaim.checkoutName, "stale");
            workerRuntime.metrics?.worktreeReclaim(outcome === "removed" || outcome === "gone" ? "removed" : "refused");
            return outcome;
          } catch (error) {
            workerRuntime.metrics?.worktreeReclaim("failed");
            throw error;
          }
        },
        isHeld: (name) => repositories.controllerWorktrees.isHeldForOperator(workspaceRoot, name),
        diagnose: (message) => diagnose("cleanup", new Error(message)),
      },
      (() => {
        let afterCheckoutName = "";
        return async (): Promise<void> => {
          const result = await cleanupLiveControllerWorktrees({
            workspaceRoot,
            custody: repositories.controllerWorktrees,
            isWorktreeReclaimable: (name) => workerRuntime.isWorktreeReclaimable?.(name) === true,
            afterCheckoutName,
          });
          afterCheckoutName = result.afterCheckoutName;
          const failures: unknown[] = [];
          for (const attempt of result.attempts) {
            metrics.worktreeReclaim(
              attempt.outcome === "reclaimed" || attempt.outcome === "gone"
                ? "removed"
                : attempt.outcome === "deferred"
                  ? "active"
                  : attempt.outcome,
            );
            if (attempt.outcome === "refused") reportPreserved(attempt.checkoutName, "live");
            if (attempt.outcome === "failed") {
              failures.push(attempt.error);
              diagnose("cleanup", {
                name: "LiveCleanupError",
                message: "controller worktree live cleanup deferred",
                checkoutName: attempt.checkoutName.slice(0, 200),
                trigger: attempt.trigger,
                cause: cleanupErrorDetails(attempt.error),
              });
            }
          }
          if (failures.length > 0) throw new AggregateError(failures, "live controller worktree cleanup failed");
        };
      })(),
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
      // Runtime drain/cancellation owns claims; attachment shutdown never claims
      // remote termination. Keep the registry/database open until both finish.
      await computeSessions?.stop();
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
  cleanupLive: () => Promise<void>,
  diagnose: (component: "cleanup", error: unknown) => void,
  ready: Promise<void>,
  metrics: ControlPlaneMetrics,
): () => Promise<void> {
  let stopped = false;
  let inFlight: Promise<void> | undefined;
  let lastStaleScanAt = Number.NEGATIVE_INFINITY;
  let lastWorkspaceScanAt = Number.NEGATIVE_INFINITY;
  const schedule = (): void => {
    if (stopped || inFlight !== undefined) return;
    inFlight = (async () => {
      try {
        await ready;
        if (!stopped) {
          try {
            await cleanupLive();
          } catch (error) {
            // Do not widen the existing age-only diagnostic retention authority.
            if (Date.now() - lastWorkspaceScanAt >= 60 * 60 * 1_000) {
              try {
                await cleanupStaleWorkspaces(options, (name, cause, reclaimAttempted) => {
                  // The reclaim callback already counts its own failures.
                  if (!reclaimAttempted) metrics.worktreeReclaim("failed");
                  diagnose("cleanup", {
                    name: "StaleWorkspaceCleanupError",
                    message: "controller worktree stale cleanup deferred",
                    checkoutName: name.slice(0, 200),
                    phase: reclaimAttempted ? "reclaim" : "discovery",
                    cause: cleanupErrorDetails(cause),
                  });
                });
                lastWorkspaceScanAt = Date.now();
              } catch (scanError) {
                diagnose("cleanup", scanError);
              }
            }
            throw error;
          }
          if (Date.now() - lastStaleScanAt >= 60 * 60 * 1_000) {
            await cleanupStaleArtifacts(options);
            lastStaleScanAt = Date.now();
            lastWorkspaceScanAt = lastStaleScanAt;
          }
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
  const timer = setInterval(schedule, 30_000);
  return async () => {
    stopped = true;
    clearInterval(timer);
    await inFlight;
  };
}
