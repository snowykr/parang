import { sha256Hex, type JsonValue } from "../../contracts/canonical.js";
import type { ParangConfig, RepositoryConfig } from "../../config/types.js";
import type { VerifiedGitHubWebhook } from "../../github-user/webhooks.js";
import { StructuredLogger } from "../../observability/logger.js";
import type { Repositories, ReviewJob, Verdict } from "../../storage/repositories.js";
import { processCiObservation, type CiObservation } from "../../workers/ci-gate.js";
import { reconcileExpiredLeases, reconcileStartup } from "../../workers/reconciler.js";
import { runOneReview } from "../../workers/scheduler.js";
import { policyRepository } from "../repository-api.js";
import { WebhookClaimLostError, webhookMatchesRepositoryHost, withWebhookClaimHeartbeat } from "./webhook-lease.js";
export interface DaemonDiagnostic {
  readonly component: "webhook" | "reconciliation" | "review-worker" | "outbox" | "cleanup"; readonly error: unknown;
}
export interface DaemonRuntime {
  readonly refreshCi: (repository: RepositoryConfig, pullRequestNumber: number, headSha: string) => Promise<CiObservation | undefined>;
  readonly executeReview: (job: ReviewJob) => Promise<{ readonly verdict: Verdict; readonly detail: JsonValue }>;
  readonly diagnose?: (diagnostic: DaemonDiagnostic) => void;
  readonly reconciliationIntervalMs?: number;
  readonly reviewPollIntervalMs?: number;
  /** Overrides the periodic review claim heartbeat interval for daemon embedding and tests. */
  readonly reviewHeartbeatIntervalMs?: number;
  readonly webhookClaimLeaseMs?: number;
  readonly webhookHeartbeatIntervalMs?: number;
  /** Authenticated startup and periodic discovery of currently open GitHub pull requests. */
  readonly discoverOpenPullRequests?: (repository: RepositoryConfig) => Promise<readonly CiObservation[]>;
  /** Read-only observation of uncertain external merge mutations. */
  readonly reconcileAmbiguousMerge?: (repository: RepositoryConfig, pullRequestNumber: number, headSha: string) => Promise<void>;
  /** Replays an uncertain review publication from its durable completed result. */
  readonly reconcileAmbiguousPublication?: (repository: RepositoryConfig, pullRequestNumber: number, headSha: string, verdict: Verdict, actionKey: string) => Promise<void>;
  /** Publishes a CI failure without invoking a code-review job. */
  readonly publishCiFailure?: (observation: CiObservation) => Promise<void>;
  /** Dismisses a prior exact-head CI failure review before normal code review starts. */
  readonly clearCiFailure?: (observation: CiObservation) => Promise<void>;
}
export function interpretGitHubPullRequestEvent(repositories: readonly RepositoryConfig[], webhook: VerifiedGitHubWebhook, expectedHost?: string): CiObservation | undefined {
  return webhook.event === "pull_request" ? webhookPullRequest(repositories, webhook, expectedHost) : undefined;
}
function interpretGitHubPullRequestReviewEvent(repositories: readonly RepositoryConfig[], webhook: VerifiedGitHubWebhook): CiObservation | undefined {
  if (webhook.event !== "pull_request_review" || webhook.payload === null || typeof webhook.payload !== "object" || Array.isArray(webhook.payload)) return undefined;
  const payload = webhook.payload as Record<string, unknown>;
  const review = payload.review;
  if (review === null || typeof review !== "object" || Array.isArray(review)) return undefined;
  const action = payload.action; const state = (review as Record<string, unknown>).state;
  if (!((action === "submitted" && state === "approved") || (action === "dismissed" && state === "dismissed"))) return undefined;
  const pending = webhookPullRequest(repositories, webhook);
  const commit = (review as Record<string, unknown>).commit_id;
  return pending && commit === pending.headSha ? pending : undefined;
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
export function startDaemonLifecycle(repositories: Repositories, runtime: DaemonRuntime): () => Promise<void> {
  let stopped = false;
  let reconciling = false; let periodicReconciliation = false;
  let reviewing = false;
  let refreshingCi = false;
  let discovering = false;
  const diagnose = (component: DaemonDiagnostic["component"], error: unknown): void => {
    if (runtime.diagnose) runtime.diagnose({ component, error });
    else new StructuredLogger().error("daemon worker failed", { component, error });
  };
  const inFlight = new Set<Promise<void>>();
  const track = (work: Promise<void>): void => { inFlight.add(work); void work.finally(() => inFlight.delete(work)); };
  const reconcile = async (): Promise<void> => {
    if (stopped || reconciling) return;
    reconciling = true;
    try {
      reconcileExpiredLeases({ repositories });
      for (const action of repositories.listAmbiguousActionReservations()) {
        if (stopped) break;
        const repository = repositories.getEnabledRepository(action.repositoryId);
        if (!repository) continue;
        if (action.actionKey === "merge" && runtime.reconcileAmbiguousMerge) {
          await runtime.reconcileAmbiguousMerge(policyRepository(repository), action.pullRequestNumber, action.headSha);
          continue;
        }
        const verdict = publicationVerdict(action.actionKey);
        if (verdict && runtime.reconcileAmbiguousPublication) {
          await runtime.reconcileAmbiguousPublication(policyRepository(repository), action.pullRequestNumber, action.headSha, verdict, action.actionKey);
        }
      }
    } catch (error) { diagnose("reconciliation", error); } finally { reconciling = false; }
  };
  const discoverOpenPullRequests = async (): Promise<void> => {
    if (stopped || discovering || !runtime.discoverOpenPullRequests) return;
    discovering = true;
    try {
      const existing = new Set(repositories.listPendingCiObservations().map((pending) => `${pending.repositoryId}:${pending.pullRequestNumber}:${pending.headSha.toLowerCase()}`));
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
          const key = `${pending.repositoryId}:${pending.pullRequestNumber}:${pending.headSha.toLowerCase()}`;
          if (existing.has(key)) continue;
          const observation = await runtime.refreshCi(repository, pending.pullRequestNumber, pending.headSha);
          if (!observation) continue;
          if (observation.repositoryId !== pending.repositoryId || observation.pullRequestNumber !== pending.pullRequestNumber || observation.headSha.toLowerCase() !== pending.headSha.toLowerCase()) throw new Error("CI refresh did not return the discovered pull request's exact head");
          processCiObservation(repositories, observation);
          if (observation.status === "FAILED") await runtime.publishCiFailure?.(observation);
          existing.add(key);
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
        const observation = await runtime.refreshCi(policyRepository(repository), pending.pullRequestNumber, pending.headSha);
        if (!observation) continue;
        if (observation.repositoryId !== pending.repositoryId || observation.pullRequestNumber !== pending.pullRequestNumber || observation.headSha !== pending.headSha) {
          throw new Error("CI refresh did not return the pending pull request's exact head");
        }
        if (observation.status === "PASSED") await runtime.clearCiFailure?.(observation);
        processCiObservation(repositories, observation);
        if (observation.status === "FAILED") await runtime.publishCiFailure?.(observation);
      }
    } catch (error) {
      diagnose("reconciliation", error);
    } finally { refreshingCi = false; }
  };
  const reconcilePeriodically = async (): Promise<void> => {
    if (stopped || periodicReconciliation) return;
    periodicReconciliation = true;
    try { await reconcile(); await refreshPendingCi(); await discoverOpenPullRequests(); } finally { periodicReconciliation = false; }
  };
  const review = async (): Promise<void> => {
    if (stopped || reviewing) return;
    reviewing = true;
    try {
      while (!stopped && await runOneReview(repositories, async (job) => {
        if (!job.claimToken) throw new Error(`Review job ${job.id} is missing a claim token`);
        if (repositories.heartbeatReviewJob(job.id, job.claimToken) !== "renewed") {
          throw new Error(`Review job ${job.id} could not start with a live claim`);
        }
        const heartbeat = setInterval(() => {
          try {
            const outcome = repositories.heartbeatReviewJob(job.id, job.claimToken!);
            if (outcome === "renewed") return;
            clearInterval(heartbeat);
            if (outcome === "expired") diagnose("review-worker", new Error(`Review job ${job.id} lease expired`));
          } catch (error) {
            clearInterval(heartbeat);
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
    } finally { reviewing = false; }
  };
  reconcileStartup({ repositories });
  track((async () => {
    await discoverOpenPullRequests();
    await reconcile();
    await refreshPendingCi();
    await review();
  })());
  const reconciliationTimer = setInterval(() => {
    track(reconcilePeriodically());
  }, runtime.reconciliationIntervalMs ?? 30_000);
  const reviewTimer = setInterval(() => { track(review()); }, runtime.reviewPollIntervalMs ?? 1_000);
  return async () => {
    stopped = true;
    clearInterval(reconciliationTimer);
    clearInterval(reviewTimer);
    await Promise.all([...inFlight]);
  };
}
function publicationVerdict(actionKey: string): Verdict | undefined {
  const separator = actionKey.indexOf(":");
  if (separator < 0 || (!actionKey.startsWith("publish:") && !actionKey.startsWith("publish-ci:"))) return undefined;
  const verdict = actionKey.slice(separator + 1);
  return verdict === "OWNER_CONFIRMATION_REQUIRED" || verdict === "REQUEST_CHANGES" || verdict === "MERGE_READY" ? verdict : undefined;
}
export async function dispatchDaemonWebhook(
  repositories: Repositories,
  _config: ParangConfig,
  runtime: DaemonRuntime,
  webhook: VerifiedGitHubWebhook,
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
        const observation = await runtime.refreshCi(policyRepository(repository), pending.pullRequestNumber, pending.headSha);
        if (observation) {
          if (observation.repositoryId !== pending.repositoryId || observation.pullRequestNumber !== pending.pullRequestNumber || observation.headSha !== pending.headSha) throw new Error("CI refresh did not return the webhook pull request's exact head");
          if (observation.status === "PASSED") await runtime.clearCiFailure?.(observation);
          const job = processCiObservation(repositories, observation);
          if (observation.status === "FAILED") await runtime.publishCiFailure?.(observation);
          repositories.appendAudit(observation.repositoryId, "ci.refreshed", `${observation.pullRequestNumber}:${observation.headSha}`, { status: observation.status, queuedJobId: job?.id ?? null });
        }
      }
      const review = interpretGitHubPullRequestReviewEvent(repositories.listEnabledRepositories().map(policyRepository), webhook);
      if (review) {
        const repository = repositories.getEnabledRepository(review.repositoryId);
        if (repository && webhookMatchesRepositoryHost(webhook, repository.githubHost)) repositories.requeueCompletedReviewForExactHead(review.repositoryId, review.pullRequestNumber, review.headSha);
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
