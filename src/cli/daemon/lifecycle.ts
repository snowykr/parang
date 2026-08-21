import { sha256Hex } from "../../contracts/canonical.js";
import { requiresPassedCi, type ParangConfig, type RepositoryConfig } from "../../config/types.js";
import type { VerifiedGitHubWebhook } from "../../github-user/webhooks.js";
import { StructuredLogger } from "../../observability/logger.js";
import type { ControlPlaneMetrics } from "../../observability/metrics.js";
import type { Repositories, ReviewJob, Verdict } from "../../storage/repositories.js";
import type { CompletedReviewObservation, RetryableFailedJob, RetryReviewOutcome } from "../../storage/repository-types.js";
import type { ReviewExecution } from "../../workers/scheduler.js";
import { processCiObservation, type CiObservation } from "../../workers/ci-gate.js";
import { reconcileExpiredLeases, reconcileStartup } from "../../workers/reconciler.js";
import { runOneReview } from "../../workers/scheduler.js";
import { policyRepository } from "../repository-api.js";
import { MAX_DASHBOARD_CONCURRENCY } from "../../storage/repository-work.js";
import { WebhookClaimLostError, webhookMatchesRepositoryHost, withWebhookClaimHeartbeat } from "./webhook-lease.js";
export interface DaemonDiagnostic {
  readonly component: "webhook" | "reconciliation" | "review-worker" | "outbox" | "cleanup"; readonly error: unknown;
}
export interface DaemonRuntime {
  readonly refreshCi: (repository: RepositoryConfig, pullRequestNumber: number, headSha: string) => Promise<CiObservation | undefined>;
  readonly executeReview: (job: ReviewJob) => Promise<ReviewExecution>;
  readonly diagnose?: (diagnostic: DaemonDiagnostic) => void;
  readonly reconciliationIntervalMs?: number;
  readonly reviewPollIntervalMs?: number;
  /** Maximum exact-head reviews executed concurrently; defaults to three. */
  readonly maxConcurrentReviews?: number;
  /** Overrides the periodic review claim heartbeat interval for daemon embedding and tests. */
  readonly reviewHeartbeatIntervalMs?: number;
  readonly webhookClaimLeaseMs?: number;
  readonly webhookHeartbeatIntervalMs?: number;
  /** Authenticated startup and periodic discovery of currently open GitHub pull requests. */
  readonly discoverOpenPullRequests?: (repository: RepositoryConfig) => Promise<readonly CiObservation[]>;
  /** Authenticated startup and periodic projection of currently resolved reviews. */
  readonly discoverCompletedReviews?: (repository: RepositoryConfig) => Promise<readonly CompletedReviewObservation[]>;
  /** Whether the authenticated reviewer is currently requested on this exact head. */
  readonly isReviewRequested?: (repository: RepositoryConfig, pullRequestNumber: number, headSha: string) => Promise<boolean>;
  /** Revalidates a failed exact-head job for an operator-triggered retry. */
  readonly retryReviewJobRequest?: (job: RetryableFailedJob, repository: RepositoryConfig) => Promise<RetryReviewRequestResult>;
  /** Replays an uncertain review publication from its durable completed result. */
  readonly reconcileAmbiguousPublication?: (repository: RepositoryConfig, pullRequestNumber: number, headSha: string, verdict: Verdict, actionKey: string) => Promise<void>;
  /** Publishes a CI failure without invoking a code-review job. */
  readonly publishCiFailure?: (observation: CiObservation) => Promise<void>;
  /** Re-arms an exact-head CI publication after recovery without mutating an old review. */
  readonly clearCiFailure?: (observation: CiObservation) => Promise<void>;
  /** Stops inherited sandbox children and disposes controller SDK sessions before new work is claimed. */
  readonly reapControllerRuntime?: () => Promise<void>;
  /** Reconciles controller worktree directories after durable startup recovery and before claims. */
  readonly reconcileControllerWorkspaces?: () => Promise<void>;
  /** Evidence-gated predicate used by the periodic workspace janitor. */
  readonly isWorktreeReclaimable?: (name: string) => boolean;
  /** Reconciles controller work and worktrees after GitHub reports a closed PR. */
  readonly reconcileClosedPullRequest?: (repository: RepositoryConfig, pullRequestNumber: number, status: "MERGED" | "STALE") => Promise<void>;
  /** Aborts the in-memory generation matching a durably cancelled controller session. */
  readonly abortReviewSession?: (sessionId: string, reason: string) => void;
  readonly abortReviewJob?: (jobId: string, reason: string) => void;
  /** Optional bounded-label telemetry for daemon control-plane events. */
  readonly metrics?: ControlPlaneMetrics;
  readonly logger?: StructuredLogger;
}
export type RetryReviewRequestResult = { readonly status: "requeued"; readonly snapshotId: string; readonly baseSha: string } | Exclude<RetryReviewOutcome, "requeued">;
export interface DaemonLifecycleStop {
  (): Promise<void>;
  readonly startupReady: Promise<void>;
}
export function interpretGitHubPullRequestEvent(repositories: readonly RepositoryConfig[], webhook: VerifiedGitHubWebhook, expectedHost?: string): CiObservation | undefined {
  return webhook.event === "pull_request" ? webhookPullRequest(repositories, webhook, expectedHost) : undefined;
}
/** A current-head review event can change the effective formal-review decision. */
function interpretGitHubPullRequestReviewEvent(repositories: readonly RepositoryConfig[], webhook: VerifiedGitHubWebhook): CiObservation | undefined {
  if (webhook.event !== "pull_request_review" || webhook.payload === null || typeof webhook.payload !== "object" || Array.isArray(webhook.payload)) return undefined;
  const payload = webhook.payload as Record<string, unknown>;
  const review = payload.review;
  if (review === null || typeof review !== "object" || Array.isArray(review)) return undefined;
  const action = payload.action;
  const state = (review as Record<string, unknown>).state;
  if (!((action === "submitted" && (state === "approved" || state === "changes_requested")) || (action === "dismissed" && state === "dismissed"))) return undefined;
  const pending = webhookPullRequest(repositories, webhook);
  return pending && (review as Record<string, unknown>).commit_id === pending.headSha ? pending : undefined;
}
function webhookPullRequest(repositories: readonly RepositoryConfig[], webhook: VerifiedGitHubWebhook, expectedHost?: string): CiObservation | undefined {
  if (webhook.payload === null || typeof webhook.payload !== "object" || Array.isArray(webhook.payload)) return undefined;
  const payload = webhook.payload as Record<string, unknown>;
  const repository = payload.repository;
  const pullRequest = payload.pull_request;
  if (repository === null || typeof repository !== "object" || Array.isArray(repository) || pullRequest === null || typeof pullRequest !== "object" || Array.isArray(pullRequest)) return undefined;
  const fullName = (repository as Record<string, unknown>).full_name;
  if (typeof fullName !== "string") return undefined;
  if (expectedHost !== undefined) {
    const htmlUrl = (repository as Record<string, unknown>).html_url;
    try { if (typeof htmlUrl !== "string" || new URL(htmlUrl).host !== expectedHost) return undefined; } catch { return undefined; }
  }
  const configured = repositories.find((candidate) => candidate.enabled && candidate.externalId === fullName);
  const pr = pullRequest as Record<string, unknown>;
  const head = pr.head;
  if (!configured || !Number.isSafeInteger(pr.number) || (pr.number as number) < 1 || head === null || typeof head !== "object" || Array.isArray(head)) return undefined;
  const sha = (head as Record<string, unknown>).sha;
  return typeof sha === "string" && /^[0-9a-f]{40}$/i.test(sha) ? { repositoryId: configured.id, pullRequestNumber: pr.number as number, headSha: sha, status: "PENDING" } : undefined;
}
export function startDaemonLifecycle(
  repositories: Repositories,
  runtime: DaemonRuntime,
  dispatchPassedReview?: (observation: CiObservation) => Promise<void>,
): DaemonLifecycleStop {
  let stopped = false;
  let reconciling = false; let periodicReconciliation = false;
  let activeReviewWorkers = 0;
  let refreshingCi = false;
  let discovering = false;
  let refreshingCompleted = false;
  const diagnose = (component: DaemonDiagnostic["component"], error: unknown): void => {
    if (runtime.diagnose) runtime.diagnose({ component, error });
    else (runtime.logger ?? new StructuredLogger()).error("daemon worker failed", { component, error });
  };
  const inFlight = new Set<Promise<void>>();
  const track = (work: Promise<void>): void => { inFlight.add(work); void work.finally(() => inFlight.delete(work)); };
  const reconcile = async (): Promise<void> => {
    if (stopped || reconciling) return;
    reconciling = true;
    try {
      reconcileExpiredLeases({ repositories });
      runtime.metrics?.reconcile("poll", "success");
      for (const action of repositories.listAmbiguousActionReservations()) {
        if (stopped) break;
        const repository = repositories.getEnabledRepository(action.repositoryId);
        if (!repository) continue;
        const verdict = publicationVerdict(action.actionKey);
        if (verdict && runtime.reconcileAmbiguousPublication) {
          await runtime.reconcileAmbiguousPublication(policyRepository(repository), action.pullRequestNumber, action.headSha, verdict, action.actionKey);
        }
      }
    } catch (error) { runtime.metrics?.reconcile("poll", "failure"); diagnose("reconciliation", error); } finally { reconciling = false; }
  };
  const discoverOpenPullRequests = async (): Promise<void> => {
    if (stopped || discovering || !runtime.discoverOpenPullRequests) return;
    discovering = true;
    try {
      for (const stored of repositories.listEnabledRepositories()) {
        if (stopped) break;
        const repository = policyRepository(stored);
        const discovered = await runtime.discoverOpenPullRequests(repository);
        const unique = new Set<string>();
        for (const pending of discovered) {
          const key = `${pending.repositoryId}:${pending.pullRequestNumber}:${pending.headSha.toLowerCase()}`;
          if (pending.repositoryId !== repository.id || pending.status !== "PENDING" || !Number.isSafeInteger(pending.pullRequestNumber) || pending.pullRequestNumber < 1 || !/^[0-9a-f]{40}$/i.test(pending.headSha) || unique.has(key)) throw new Error("Open pull request discovery returned an invalid or duplicate observation");
          unique.add(key);
        }
        for (const pending of discovered) {
          const observation = await runtime.refreshCi(repository, pending.pullRequestNumber, pending.headSha);
          if (!observation) continue;
          if (observation.repositoryId !== pending.repositoryId || observation.pullRequestNumber !== pending.pullRequestNumber || observation.headSha.toLowerCase() !== pending.headSha.toLowerCase()) throw new Error("CI refresh did not return the discovered pull request's exact head");
          const revokedJobs = requiresPassedCi(repository) && (observation.status !== "PASSED" || observation.running) ? repositories.runningReviewJobIds(observation.repositoryId, observation.pullRequestNumber, observation.headSha) : [];
          if (observation.status === "CANCELLED") {
            if (requiresPassedCi(repository)) processCiObservation(repositories, observation);
            else repositories.recordCiSnapshot(observation.repositoryId, observation.pullRequestNumber, observation.headSha, observation.status);
          } else if (observation.status === "PASSED" && !observation.running) {
            if (dispatchPassedReview) await dispatchPassedReview(observation);
            else repositories.recordCiSnapshot(observation.repositoryId, observation.pullRequestNumber, observation.headSha, observation.status);
          } else processCiObservation(repositories, observation);
          for (const jobId of revokedJobs) runtime.abortReviewJob?.(jobId, "CI is no longer valid for this head");
          if (observation.status === "FAILED" && !observation.running) await runtime.publishCiFailure?.(observation);
          runtime.metrics?.finalObservation(observation.status.toLowerCase() as "pending" | "passed" | "failed" | "cancelled");
        }
      }
    } catch (error) {
      diagnose("reconciliation", error);
    } finally { discovering = false; }
  };
  const refreshPendingCi = async (): Promise<void> => {
    if (stopped || discovering || refreshingCi) return;
    refreshingCi = true;
    try {
      for (const pending of repositories.listPendingCiObservations()) {
        if (stopped) break;
        const repository = repositories.getEnabledRepository(pending.repositoryId);
        if (!repository) continue;
        if (runtime.isReviewRequested && !await runtime.isReviewRequested(policyRepository(repository), pending.pullRequestNumber, pending.headSha)) {
          repositories.recordCiSnapshot(pending.repositoryId, pending.pullRequestNumber, pending.headSha, "CANCELLED");
          continue;
        }
        const observation = await runtime.refreshCi(policyRepository(repository), pending.pullRequestNumber, pending.headSha);
        if (!observation) continue;
        if (observation.repositoryId !== pending.repositoryId || observation.pullRequestNumber !== pending.pullRequestNumber || observation.headSha !== pending.headSha) {
          throw new Error("CI refresh did not return the pending pull request's exact head");
        }
        const revokedJobs = requiresPassedCi(repository) && (observation.status !== "PASSED" || observation.running) ? repositories.runningReviewJobIds(observation.repositoryId, observation.pullRequestNumber, observation.headSha) : [];
        if (observation.status === "PASSED") await runtime.clearCiFailure?.(observation);
        if (observation.status === "CANCELLED") {
          if (requiresPassedCi(repository)) processCiObservation(repositories, observation);
          else repositories.recordCiSnapshot(observation.repositoryId, observation.pullRequestNumber, observation.headSha, observation.status);
        } else if (observation.status === "PASSED" && !observation.running) {
          if (dispatchPassedReview) await dispatchPassedReview(observation);
          else repositories.recordCiSnapshot(observation.repositoryId, observation.pullRequestNumber, observation.headSha, observation.status);
        } else processCiObservation(repositories, observation);
        for (const jobId of revokedJobs) runtime.abortReviewJob?.(jobId, "CI is no longer valid for this head");
        if (observation.status === "FAILED" && !observation.running) await runtime.publishCiFailure?.(observation);
        runtime.metrics?.finalObservation(observation.status.toLowerCase() as "pending" | "passed" | "failed" | "cancelled");
      }
    } catch (error) {
      diagnose("reconciliation", error);
    } finally { refreshingCi = false; }
  };
  const refreshCompletedReviews = async (): Promise<void> => {
    if (stopped || refreshingCompleted || !runtime.discoverCompletedReviews) return;
    refreshingCompleted = true;
    try {
      for (const stored of repositories.listEnabledRepositories()) {
        if (stopped) break;
        const repository = policyRepository(stored);
        const discovered = await runtime.discoverCompletedReviews(repository);
        const unique = new Set<string>();
        for (const observation of discovered) {
          const key = `${observation.repositoryId}:${observation.pullRequestNumber}`;
          if (observation.repositoryId !== repository.id || !Number.isSafeInteger(observation.pullRequestNumber) || observation.pullRequestNumber < 1 || !/^[0-9a-f]{40}$/i.test(observation.headSha) || (observation.status === "RESOLVED" && (observation.reviewState === undefined || observation.submittedAt === undefined)) || (observation.status === "MERGED" && (observation.reviewState !== "CHANGES_REQUESTED" || observation.submittedAt === undefined)) || unique.has(key)) {
            throw new Error("Completed review discovery returned an invalid or duplicate observation");
          }
          unique.add(key);
        }
        for (const observation of discovered) {
          repositories.recordCompletedReviewSnapshot(observation);
          const closedPullRequest = observation.status === "MERGED" || (observation.status === "STALE" && (observation.staleReason === "closed" || observation.staleReason === "merged" || observation.staleReason === "merged_with_fix"));
          if (closedPullRequest) {
            await runtime.reconcileClosedPullRequest?.(repository, observation.pullRequestNumber, observation.status);
          }
        }
      }
    } catch (error) {
      diagnose("reconciliation", error);
    } finally { refreshingCompleted = false; }
  };
  const reconcilePeriodically = async (): Promise<void> => {
    if (stopped || periodicReconciliation) return;
    periodicReconciliation = true;
    try { await reconcile(); await refreshPendingCi(); await discoverOpenPullRequests(); await refreshCompletedReviews(); } finally { periodicReconciliation = false; }
  };
  const configuredMaxConcurrentReviews = runtime.maxConcurrentReviews ?? 3;
  if (!Number.isSafeInteger(configuredMaxConcurrentReviews) || configuredMaxConcurrentReviews < 1 || configuredMaxConcurrentReviews > MAX_DASHBOARD_CONCURRENCY) throw new TypeError(`maxConcurrentReviews must be an integer between 1 and ${MAX_DASHBOARD_CONCURRENCY}`);
  // The durable dashboard target is read at every scheduling turn. Lowering it
  // therefore lets active workers finish naturally while preventing new claims.
  const concurrencyTarget = (): number => {
    const durable = repositories.getDashboardConcurrencyTarget();
    if (durable !== undefined) {
      if (!Number.isSafeInteger(durable) || durable < 1 || durable > MAX_DASHBOARD_CONCURRENCY) return configuredMaxConcurrentReviews;
      return durable;
    }
    return configuredMaxConcurrentReviews;
  };
  const review = (): void => {
    while (!stopped && activeReviewWorkers < concurrencyTarget()) {
      activeReviewWorkers += 1;
      track((async () => {
        try {
      while (!stopped && activeReviewWorkers <= concurrencyTarget() && await runOneReview(repositories, async (job) => {
        if (!job.claimToken) throw new Error(`Review job ${job.id} is missing a claim token`);
        if (repositories.heartbeatReviewJob(job.id, job.claimToken) !== "renewed") {
          throw new Error(`Review job ${job.id} could not start with a live claim`);
        }
        const heartbeat = setInterval(() => {
          try {
            const outcome = repositories.heartbeatReviewJob(job.id, job.claimToken!);
            if (outcome === "renewed") return;
            clearInterval(heartbeat);
            if (outcome === "expired") {
              runtime.abortReviewJob?.(job.id, "review lease expired");
              diagnose("review-worker", new Error(`Review job ${job.id} lease expired`));
            }
          } catch (error) {
            clearInterval(heartbeat);
            runtime.abortReviewJob?.(job.id, "review lease lost");
            diagnose("review-worker", error);
          }
        }, runtime.reviewHeartbeatIntervalMs ?? 10_000);
        try {
          return await runtime.executeReview(job);
        } finally {
          clearInterval(heartbeat);
        }
      })) {
        // Drain durable jobs while this worker owns the polling turn.
      }
        } catch (error) {
          diagnose("review-worker", error);
        } finally { activeReviewWorkers -= 1; }
      })());
    }
  };
  const recovered = reconcileStartup({ repositories });
  runtime.metrics?.reconcile("startup", "success");
  for (let index = 0; index < (recovered.reapedLaneAllocations ?? 0); index += 1) runtime.metrics?.allocation("reaped");
  for (let index = 0; index < (recovered.cancelledReviewSessions ?? 0); index += 1) runtime.metrics?.session("reaped");
  const startupReady = (async () => {
    try {
      await runtime.reapControllerRuntime?.();
      await runtime.reconcileControllerWorkspaces?.();
    } catch (error) {
      diagnose("reconciliation", error);
    }
    await discoverOpenPullRequests();
    await refreshCompletedReviews();
    await reconcile();
    await refreshPendingCi();
    review();
  })();
  track(startupReady);
  const reconciliationTimer = setInterval(() => {
    track(reconcilePeriodically());
  }, runtime.reconciliationIntervalMs ?? 30_000);
  const reviewTimer = setInterval(() => { review(); }, runtime.reviewPollIntervalMs ?? 1_000);
  const stop = async (): Promise<void> => {
    stopped = true;
    clearInterval(reconciliationTimer);
    clearInterval(reviewTimer);
    // Abort/terminate controller-owned work before waiting for its promises.
    await runtime.reapControllerRuntime?.();
    await Promise.all([...inFlight]);
  };
  return Object.assign(stop, { startupReady });
}
function publicationVerdict(actionKey: string): Verdict | undefined {
  const separator = actionKey.indexOf(":");
  if (separator < 0 || (!actionKey.startsWith("publish:") && !actionKey.startsWith("publish-ci:"))) return undefined;
  const verdict = actionKey.slice(separator + 1);
  return verdict === "OWNER_CONFIRMATION_REQUIRED" || verdict === "CHANGES_REQUESTED" || verdict === "APPROVED" ? verdict : undefined;
}
export async function dispatchDaemonWebhook(
  repositories: Repositories,
  _config: ParangConfig,
  runtime: DaemonRuntime,
  webhook: VerifiedGitHubWebhook,
  dispatchPassedReview?: (observation: CiObservation) => Promise<void>,
): Promise<void> {
  const payloadHash = sha256Hex(JSON.stringify(webhook.payload));
  const claimToken = repositories.claimWebhookDelivery("github", webhook.deliveryId, payloadHash, runtime.webhookClaimLeaseMs);
  if (!claimToken) return;
  try {
    await withWebhookClaimHeartbeat(repositories, webhook.deliveryId, claimToken, runtime.webhookHeartbeatIntervalMs ?? 10_000, async (assertClaim) => {
      repositories.appendAudit(null, "webhook.received", webhook.deliveryId, { event: webhook.event, payloadHash });
      const pending = interpretGitHubPullRequestEvent(repositories.listEnabledRepositories().map(policyRepository), webhook);
      if (pending) {
        const repository = repositories.getEnabledRepository(pending.repositoryId);
        if (!repository || !webhookMatchesRepositoryHost(webhook, repository.githubHost)) throw new Error(`Webhook references unknown repository ${pending.repositoryId}`);
        const requested = runtime.isReviewRequested === undefined || await runtime.isReviewRequested(policyRepository(repository), pending.pullRequestNumber, pending.headSha);
        if (requested) {
          const observation = await runtime.refreshCi(policyRepository(repository), pending.pullRequestNumber, pending.headSha);
          if (observation) {
          if (observation.repositoryId !== pending.repositoryId || observation.pullRequestNumber !== pending.pullRequestNumber || observation.headSha !== pending.headSha) throw new Error("CI refresh did not return the webhook pull request's exact head");
          const revokedJobs = requiresPassedCi(repository) && (observation.status !== "PASSED" || observation.running) ? repositories.runningReviewJobIds(observation.repositoryId, observation.pullRequestNumber, observation.headSha) : [];
          if (observation.status === "PASSED") await runtime.clearCiFailure?.(observation);
          if (observation.status === "CANCELLED") {
            if (requiresPassedCi(repository)) processCiObservation(repositories, observation);
            else repositories.recordCiSnapshot(observation.repositoryId, observation.pullRequestNumber, observation.headSha, observation.status);
          } else if (observation.status === "PASSED" && !observation.running) {
            if (dispatchPassedReview) await dispatchPassedReview(observation);
            else repositories.recordCiSnapshot(observation.repositoryId, observation.pullRequestNumber, observation.headSha, observation.status);
          } else processCiObservation(repositories, observation);
          for (const jobId of revokedJobs) runtime.abortReviewJob?.(jobId, "CI is no longer valid for this head");
          if (observation.status === "FAILED" && !observation.running) await runtime.publishCiFailure?.(observation);
          repositories.appendAudit(observation.repositoryId, "ci.refreshed", `${observation.pullRequestNumber}:${observation.headSha}`, { status: observation.status });
          }
        }
      }
      const review = interpretGitHubPullRequestReviewEvent(repositories.listEnabledRepositories().map(policyRepository), webhook);
      if (review) {
        // The HTTP ingress dispatcher owns every requeue; lifecycle only
        // persists observation/reconciliation state.
      }
      assertClaim();
      repositories.markWebhookProcessed(webhook.deliveryId, claimToken);
    });
  } catch (error) {
    if (!(error instanceof WebhookClaimLostError)) repositories.releaseWebhookDeliveryClaim(webhook.deliveryId, claimToken);
    runtime.diagnose?.({ component: "webhook", error });
    throw error;
  }
}
