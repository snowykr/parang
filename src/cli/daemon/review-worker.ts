import type { RateLimitGate } from "../../github-user/rate-limit.js";
import { StructuredLogger } from "../../observability/logger.js";
import type { ControlPlaneMetrics } from "../../observability/metrics.js";
import type { Repositories, ReviewJob } from "../../storage/repositories.js";
import { MAX_DASHBOARD_CONCURRENCY } from "../../storage/repository-work.js";
import { reconcileExpiredLeases } from "../../workers/reconciler.js";
import { runOneReview, type ReviewExecution } from "../../workers/scheduler.js";
import type { DaemonDiagnostic, DaemonLifecycleStop } from "./lifecycle.js";

export interface ReviewWorkerRuntime {
  readonly executeReview: (job: ReviewJob) => Promise<ReviewExecution>;
  readonly runPublicationCycle?: () => Promise<void>;
  readonly abortReviewJob?: (jobId: string, reason: string) => void;
  readonly stopReviewRuntime?: () => Promise<void>;

  readonly diagnose?: (diagnostic: DaemonDiagnostic) => void;
  readonly metrics?: ControlPlaneMetrics;
  readonly rateLimitGate?: RateLimitGate;
  /** Fallback when no dashboard target is saved. Zero pauses new starts; existing reviews drain. */
  readonly maxConcurrentReviews?: number;
  readonly reviewPollIntervalMs?: number;
  readonly reviewHeartbeatIntervalMs?: number;
  readonly leaseReconciliationIntervalMs?: number;
}

/** Execution owns claims, never global startup recovery or control-plane timers. */
export function startReviewWorkerLifecycle(
  repositories: Repositories,
  runtime: ReviewWorkerRuntime,
  reconcileStartup?: () => Promise<void>,
): DaemonLifecycleStop {
  const configuredMaxConcurrentReviews = runtime.maxConcurrentReviews ?? 3;
  if (
    !Number.isSafeInteger(configuredMaxConcurrentReviews) ||
    configuredMaxConcurrentReviews < 0 ||
    configuredMaxConcurrentReviews > MAX_DASHBOARD_CONCURRENCY
  )
    throw new TypeError(`maxConcurrentReviews must be an integer between 0 and ${MAX_DASHBOARD_CONCURRENCY}`);
  const heartbeatIntervalMs = runtime.reviewHeartbeatIntervalMs ?? 10_000;
  if (!Number.isSafeInteger(heartbeatIntervalMs) || heartbeatIntervalMs < 1 || heartbeatIntervalMs > 10_000)
    throw new TypeError("reviewHeartbeatIntervalMs must be an integer between 1 and 10000");
  const leaseReconciliationIntervalMs = runtime.leaseReconciliationIntervalMs ?? 30_000;
  if (!Number.isSafeInteger(leaseReconciliationIntervalMs) || leaseReconciliationIntervalMs < 1)
    throw new TypeError("leaseReconciliationIntervalMs must be a positive safe integer");
  let stopped = false;
  let ready = false;
  let activeReviewWorkers = 0;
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
  // Read the durable target every turn: lowering it drains, never aborts.
  const concurrencyTarget = (): number => {
    if (stopped) return 0;
    let durable: number | undefined;
    try {
      durable = repositories.getDashboardConcurrencyTarget();
    } catch (error) {
      diagnose("review-worker", error);
      return 0;
    }
    return durable !== undefined &&
      Number.isSafeInteger(durable) &&
      durable >= 0 &&
      durable <= MAX_DASHBOARD_CONCURRENCY
      ? durable
      : configuredMaxConcurrentReviews;
  };
  let pumping = false;
  let publishing = false;
  const publication = (): void => {
    if (stopped || !ready || publishing || !runtime.runPublicationCycle || runtime.rateLimitGate?.isBlocked()) return;
    publishing = true;
    track(
      Promise.resolve()
        .then(() => runtime.runPublicationCycle!())
        .catch((error) => diagnose("review-worker", error))
        .finally(() => {
          publishing = false;
        }),
    );
  };
  const review = (): void => {
    if (stopped || !ready || pumping || runtime.rateLimitGate?.isBlocked()) return;
    pumping = true;
    track(
      (async () => {
        try {
          while (!stopped && !runtime.rateLimitGate?.isBlocked() && activeReviewWorkers < concurrencyTarget()) {
            let reportClaim!: (claimed: boolean) => void;
            const claimReady = new Promise<boolean>((resolve) => {
              reportClaim = resolve;
            });
            activeReviewWorkers += 1;
            track(
              (async () => {
                let worked = false;
                try {
                  worked = await runOneReview(repositories, async (job) => {
                    // Release the pump after admission, not after model execution.
                    reportClaim(true);
                    if (!job.claimToken) throw new Error(`Review job ${job.id} is missing a claim token`);
                    if (repositories.heartbeatReviewJob(job.id, job.claimToken) !== "renewed") {
                      runtime.abortReviewJob?.(job.id, "review claim revoked");
                      throw new Error(`Review job ${job.id} could not start with a live claim`);
                    }
                    const heartbeat = setInterval(() => {
                      try {
                        const outcome = repositories.heartbeatReviewJob(job.id, job.claimToken!);
                        if (outcome === "renewed") return;
                        clearInterval(heartbeat);
                        runtime.abortReviewJob?.(
                          job.id,
                          outcome === "expired" ? "review lease expired" : "review claim revoked",
                        );
                        if (outcome === "expired")
                          diagnose("review-worker", new Error(`Review job ${job.id} lease expired`));
                      } catch (error) {
                        clearInterval(heartbeat);
                        runtime.abortReviewJob?.(job.id, "review lease lost");
                        diagnose("review-worker", error);
                      }
                    }, heartbeatIntervalMs);
                    try {
                      return await runtime.executeReview(job);
                    } finally {
                      clearInterval(heartbeat);
                    }
                  });
                  reportClaim(worked);
                } catch (error) {
                  reportClaim(false);
                  diagnose("review-worker", error);
                } finally {
                  activeReviewWorkers -= 1;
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
      const recovered = reconcileExpiredLeases({ repositories });
      for (let index = 0; index < (recovered.reapedLaneAllocations ?? 0); index += 1)
        runtime.metrics?.allocation("reaped");
      for (let index = 0; index < (recovered.cancelledReviewSessions ?? 0); index += 1)
        runtime.metrics?.session("reaped");
      runtime.metrics?.reconcile(phase, "success");
    } catch (error) {
      runtime.metrics?.reconcile(phase, "failure");
      diagnose("reconciliation", error);
      if (phase === "startup") throw error;
    }
  };
  const startupReady = Promise.resolve().then(async () => {
    if (stopped) return;
    reconcileLeases("startup");
    await reconcileStartup?.();
    if (stopped) return;
    ready = true;
  });
  track(startupReady);
  track(
    startupReady.then(
      () => {
        review();
        publication();
      },
      () => {},
    ),
  );
  const reviewTimer = setInterval(() => {
    review();
    publication();
  }, runtime.reviewPollIntervalMs ?? 1_000);
  const leaseReconciliationTimer = setInterval(() => reconcileLeases("poll"), leaseReconciliationIntervalMs);
  let stopPromise: Promise<void> | undefined;
  const stop = (): Promise<void> => {
    stopPromise ??= (async () => {
      stopped = true;
      clearInterval(reviewTimer);
      clearInterval(leaseReconciliationTimer);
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
