import { randomUUID } from "node:crypto";
import { canonicalizeJson, sha256Hex } from "../../contracts/canonical.js";
import type { RateLimitGate } from "../../github-user/rate-limit.js";
import { StructuredLogger } from "../../observability/logger.js";
import type { ControlPlaneMetrics } from "../../observability/metrics.js";
import type { LocalReviewReadiness } from "../../runtime/local-review-readiness.js";
import { UndrainedCommandError } from "../../runtime/native-child-process.js";
import { RemoteReviewEnvironmentError } from "../../runtime/remote-review-compute.js";
import type { Repositories, ReviewJob } from "../../storage/repositories.js";
import { reconcileExpiredLeases } from "../../workers/reconciler.js";
import { type ReviewExecution, runOneReview } from "../../workers/scheduler.js";
import type { DaemonDiagnostic, DaemonLifecycleStop } from "./lifecycle.js";

export interface ReviewWorkerRuntime {
  readonly executeReview: (job: ReviewJob, localExecutionRegistered?: boolean) => Promise<ReviewExecution>;
  /** Completes exact local attempt settlement after its durable job disposition. */
  readonly afterReviewSettlement?: (job: ReviewJob) => void;
  /** Retries only failed post-disposition settlements owned by this worker. */
  readonly retryLocalSettlements?: () => void;
  readonly beforeReviewDefer?: (job: ReviewJob) => void;
  readonly isLocalExecutionDrained?: (job: ReviewJob) => boolean;
  readonly settleNeverStartedReview?: (job: ReviewJob, localExecutionRegistered: boolean) => void;
  /** Aborts the run of one claim; a later claim of the same job is another run. */
  readonly abortReviewJob?: (claimToken: string, reason: string) => void;
  readonly stopReviewRuntime?: () => Promise<void>;
  readonly isWorktreeReclaimable?: (name: string) => boolean;
  readonly diagnose?: (diagnostic: DaemonDiagnostic) => void;
  readonly metrics?: ControlPlaneMetrics;
  readonly rateLimitGate?: RateLimitGate;
  readonly reviewPollIntervalMs?: number;
  readonly reviewHeartbeatIntervalMs?: number;
  /** Production must probe local provisioning; an injected executor is trusted explicitly. */
  readonly probeLocalReadiness?: () => Promise<LocalReviewReadiness>;
  readonly localReadinessProbeIntervalMs?: number;
  readonly leaseReconciliationIntervalMs?: number;
  /** Recovers only claims captured before this lock holder admitted any work. */
  readonly recoverPreviousLocalRequeues?: () => number;
}

/** Execution owns claims, never global startup recovery or control-plane timers. */
export function startReviewWorkerLifecycle(
  repositories: Repositories,
  runtime: ReviewWorkerRuntime,
): DaemonLifecycleStop {
  const heartbeatIntervalMs = runtime.reviewHeartbeatIntervalMs ?? 10_000;
  if (!Number.isSafeInteger(heartbeatIntervalMs) || heartbeatIntervalMs < 1 || heartbeatIntervalMs > 10_000)
    throw new TypeError("reviewHeartbeatIntervalMs must be an integer between 1 and 10000");
  const leaseReconciliationIntervalMs = runtime.leaseReconciliationIntervalMs ?? 30_000;
  if (!Number.isSafeInteger(leaseReconciliationIntervalMs) || leaseReconciliationIntervalMs < 1)
    throw new TypeError("leaseReconciliationIntervalMs must be a positive safe integer");
  const localReadinessProbeIntervalMs = runtime.localReadinessProbeIntervalMs ?? 60_000;
  if (!Number.isSafeInteger(localReadinessProbeIntervalMs) || localReadinessProbeIntervalMs < 1)
    throw new TypeError("localReadinessProbeIntervalMs must be a positive safe integer");
  let stopped = false;
  let ready = false;
  let localReadiness: LocalReviewReadiness = runtime.probeLocalReadiness
    ? {
        status: "reconciling",
        diagnostic: "Checking local executor provisioning; remote environments remain available.",
      }
    : { status: "ready" };
  let localProbeRunning = false;
  let nextLocalProbeAt = 0;
  const localIncarnation = randomUUID();
  const diagnose = (component: DaemonDiagnostic["component"], error: unknown): void => {
    if (runtime.diagnose) runtime.diagnose({ component, error });
    else new StructuredLogger().error("review worker failed", { component, error });
  };
  const inFlight = new Set<Promise<void>>();
  const track = (work: Promise<void>): void => {
    inFlight.add(work);
    void work.then(
      () => inFlight.delete(work),
      () => inFlight.delete(work),
    );
  };
  // Only the singleton execution lock-holder advertises local readiness. Saved
  // capacity is independent of freshness and is never rewritten on shutdown.
  const observeLocal = (online: boolean): void => {
    const local = repositories.computeEnvironments.get("local");
    if (!local) throw new Error("Built-in local compute environment is missing");
    const timestamp = Date.now();
    const observation = {
      configurationRevision: local.revision,
      agentIncarnation: localIncarnation,
      status: online ? localReadiness.status : "offline",
      ready: online && localReadiness.status === "ready",
      compatible: true,
      reconciled: localReadiness.status !== "reconciling",
      ...(online && localReadiness.status !== "ready" ? { diagnostic: localReadiness.diagnostic } : {}),
      heartbeatAt: new Date(timestamp).toISOString(),
      expiresAt: new Date(timestamp + 30_000).toISOString(),
    } as const;
    if (observation.ready) repositories.computeEnvironments.recordObservation("local", observation);
    else repositories.computeEnvironments.withdrawObservation("local", local, observation);
  };
  const probeLocal = (): void => {
    if (!runtime.probeLocalReadiness || stopped || localProbeRunning || Date.now() < nextLocalProbeAt) return;
    localProbeRunning = true;
    track(
      (async () => {
        try {
          localReadiness = await runtime.probeLocalReadiness!();
        } catch {
          // A provisioning error may include opaque provider data. Only a safe,
          // actionable reason belongs in the persisted environment observation.
          localReadiness = {
            status: "blocked",
            diagnostic:
              "Local executor provisioning check failed; repair local GJC and sandbox setup. Readiness is retried automatically.",
          };
        } finally {
          localProbeRunning = false;
          nextLocalProbeAt = Date.now() + localReadinessProbeIntervalMs;
        }
        if (!stopped) {
          try {
            observeLocal(true);
          } catch (error) {
            diagnose("review-worker", error);
          }
          review();
        }
      })(),
    );
  };
  let pumping = false;
  const review = (): void => {
    if (stopped || !ready || pumping || runtime.rateLimitGate?.isBlocked()) return;
    pumping = true;
    track(
      (async () => {
        try {
          while (!stopped && !runtime.rateLimitGate?.isBlocked()) {
            let reportClaim!: (claimed: boolean) => void;
            const claimReady = new Promise<boolean>((resolve) => {
              reportClaim = resolve;
            });
            track(
              (async () => {
                let worked = false;
                try {
                  worked = await runOneReview(
                    repositories,
                    async (job) => {
                      // Release the pump after admission, not after model execution.
                      reportClaim(true);
                      if (!job.claimToken) throw new Error(`Review job ${job.id} is missing a claim token`);
                      if (!job.environmentId) throw new Error(`Review job ${job.id} is missing environment placement`);
                      const local = job.environmentId === "local";
                      if (local && !job.publicationOnly) {
                        const descriptorDigest = sha256Hex(
                          canonicalizeJson({
                            jobId: job.id,
                            claimToken: job.claimToken,
                            environmentId: "local",
                            agentIncarnation: job.environmentIncarnation ?? "",
                            evidenceEpoch: job.evidenceEpoch ?? "",
                          }),
                        );
                        if (!repositories.reserveLocalExecution(job.id, job.claimToken, descriptorDigest)) {
                          // A checking RESERVED attempt must be retired by the
                          // transactional never-dispatch CAS, before release.
                          const item = repositories.getCheckingEnvironmentRequeue(job.claimToken);
                          if (item) {
                            repositories.settleEnvironmentRequeue(item.operationId, item);
                            // A failed atomic dispatch does not own any existing
                            // registration and cannot close it.
                          }
                          // Failed dispatch may mean an existing OPEN owner;
                          // neither absence nor a failed CAS is drain evidence.
                          throw new Error(`Review job ${job.id} lost its local compute reservation`);
                        }
                      }
                      const renew = (): "renewed" | "expired" | "revoked" =>
                        local
                          ? repositories.heartbeatReviewJob(job.id, job.claimToken!)
                          : repositories.hasLiveReviewClaim(job.id, job.claimToken!)
                            ? "renewed"
                            : repositories.hasCurrentReviewClaim(job.id, job.claimToken!)
                              ? "expired"
                              : "revoked";
                      if (renew() !== "renewed") {
                        if (local && !job.publicationOnly) {
                          if (runtime.settleNeverStartedReview) runtime.settleNeverStartedReview(job, true);
                          else if (repositories.closeLocalCommandCustody(job.id, job.claimToken))
                            repositories.computeEnvironments.releaseLocalReservationUnlessChecking(job.claimToken);
                        }
                        runtime.abortReviewJob?.(job.claimToken, "review claim revoked");
                        throw new Error(`Review job ${job.id} could not start with a live claim`);
                      }
                      const heartbeat = setInterval(() => {
                        try {
                          if (local && repositories.shouldAbortLocalEnvironmentRequeue(job.id, job.claimToken!))
                            runtime.abortReviewJob?.(job.claimToken!, "environment requeue requested");
                          // The remote session manager renews only on authenticated
                          // per-attempt supervisor evidence. This timer never does.
                          const outcome = renew();
                          if (outcome === "renewed") return;
                          clearInterval(heartbeat);
                          runtime.abortReviewJob?.(
                            job.claimToken!,
                            outcome === "expired" ? "review lease expired" : "review claim revoked",
                          );
                          if (outcome === "expired")
                            diagnose("review-worker", new Error(`Review job ${job.id} lease expired`));
                        } catch (error) {
                          clearInterval(heartbeat);
                          runtime.abortReviewJob?.(job.claimToken!, "review lease lost");
                          diagnose("review-worker", error);
                        }
                      }, heartbeatIntervalMs);
                      let undrained = false;
                      try {
                        return await runtime.executeReview(job, local && !job.publicationOnly);
                      } catch (error) {
                        undrained = error instanceof UndrainedCommandError;
                        if (error instanceof RemoteReviewEnvironmentError)
                          repositories.retryReviewEnvironmentFailure(job.id, job.claimToken);
                        throw error;
                      } finally {
                        clearInterval(heartbeat);
                        // Local execution resolves/rejects only after supervised
                        // drain; remote settlement is not physical exit evidence.
                        if (
                          local &&
                          !job.publicationOnly &&
                          !undrained &&
                          (runtime.isLocalExecutionDrained?.(job) ?? true)
                        )
                          repositories.computeEnvironments.releaseLocalReservationUnlessChecking(job.claimToken);
                      }
                    },
                    (settledJob) => {
                      if (
                        settledJob.environmentId === "local" &&
                        settledJob.claimToken &&
                        !settledJob.publicationOnly
                      ) {
                        try {
                          repositories.reconcileLocalTerminalReservation(settledJob.id, settledJob.claimToken);
                        } catch (error) {
                          diagnose("review-worker", error);
                        }
                      }
                      runtime.afterReviewSettlement?.(settledJob);
                    },
                    runtime.beforeReviewDefer,
                  );
                  reportClaim(worked);
                } catch (error) {
                  reportClaim(false);
                  diagnose("review-worker", error);
                } finally {
                  if (worked && !stopped) {
                    await new Promise<void>((resolve) => setImmediate(resolve));
                    review();
                  }
                }
              })(),
            );
            // One empty query ends this pump, regardless of configured capacity.
            if (!(await claimReady)) break;
          }
        } finally {
          pumping = false;
        }
      })(),
    );
  };
  const reconcileLeases = (phase: "startup" | "poll"): void => {
    if (stopped) return;
    try {
      reconcileExpiredLeases({ repositories });
      runtime.metrics?.reconcile(phase, "success");
    } catch (error) {
      runtime.metrics?.reconcile(phase, "failure");
      diagnose("reconciliation", error);
      if (phase === "startup") throw error;
    }
  };
  const startupReady = Promise.resolve().then(() => {
    if (stopped) return;
    reconcileLeases("startup");
    observeLocal(true);
    ready = true;
    // Controller startup and healthy remote placement never await local setup.
    probeLocal();
  });
  track(startupReady);
  track(
    startupReady.then(
      () => review(),
      () => {},
    ),
  );
  const localObservationTimer = setInterval(() => {
    if (stopped || !ready) return;
    try {
      observeLocal(true);
    } catch (error) {
      diagnose("review-worker", error);
    }
    probeLocal();
  }, heartbeatIntervalMs);
  const reviewTimer = setInterval(() => {
    if (stopped || !ready) return;
    try {
      runtime.retryLocalSettlements?.();
    } catch (error) {
      diagnose("review-worker", error);
    }
    review();
  }, runtime.reviewPollIntervalMs ?? 1_000);
  const leaseReconciliationTimer = setInterval(() => {
    reconcileLeases("poll");
    if (stopped || !ready) return;
    try {
      runtime.recoverPreviousLocalRequeues?.();
    } catch (error) {
      diagnose("reconciliation", error);
    }
    try {
      repositories.reconcileLocalTerminalReservations();
    } catch (error) {
      diagnose("reconciliation", error);
    }
  }, leaseReconciliationIntervalMs);
  let stopPromise: Promise<void> | undefined;
  const stop = (): Promise<void> => {
    stopPromise ??= (async () => {
      stopped = true;
      clearInterval(reviewTimer);
      clearInterval(leaseReconciliationTimer);
      clearInterval(localObservationTimer);
      try {
        observeLocal(false);
      } catch (error) {
        diagnose("review-worker", error);
      }
      try {
        await runtime.stopReviewRuntime?.();
      } catch (error) {
        diagnose("review-worker", error);
      }
      while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
    })();
    return stopPromise;
  };
  return Object.assign(stop, { startupReady });
}
