import { type ParangConfig, type RepositoryConfig, requiresPassedCi } from "../../config/types.js";
import { sha256Hex } from "../../contracts/canonical.js";
import type { PullRequestIntentProjectionV1 } from "../../github-user/pr-intent.js";
import { classifyGhError, isTransientGhError, type RateLimitGate } from "../../github-user/rate-limit.js";
import type { VerifiedGitHubWebhook } from "../../github-user/webhooks.js";
import { StructuredLogger } from "../../observability/logger.js";
import type { ControlPlaneMetrics } from "../../observability/metrics.js";
import type { Repositories, ReviewJob } from "../../storage/repositories.js";
import type {
  CompletedReviewObservation,
  LegacyPublicationStaleCandidate,
  LegacyPublicationStaleLocalClassification,
  LegacyPublicationStaleRemoteDecision,
  PendingCiObservation,
  PublicationReconciliationWorkItem,
  RetryableFailedJob,
  RetryReviewOutcome,
} from "../../storage/repository-types.js";
import { MAX_DASHBOARD_CONCURRENCY, REVIEW_REQUEST_RECONCILIATION_LIMIT } from "../../storage/repository-work.js";
import { type CiObservation, processCiObservation } from "../../workers/ci-gate.js";
import { reconcileExpiredLeases, reconcileStartup } from "../../workers/reconciler.js";
import type { ReviewExecution } from "../../workers/scheduler.js";
import { runOneReview } from "../../workers/scheduler.js";
import { policyRepository } from "../repository-api.js";
import { WebhookClaimLostError, webhookMatchesRepositoryHost, withWebhookClaimHeartbeat } from "./webhook-lease.js";
export interface DaemonDiagnostic {
  readonly component: "webhook" | "reconciliation" | "review-worker" | "outbox" | "cleanup";
  readonly error: unknown;
}
type ReviewRequestCheck = boolean | { readonly requested: boolean; readonly requestEpoch: string };

function reviewRequestIsActive(check: ReviewRequestCheck): boolean {
  return typeof check === "boolean" ? check : check.requested;
}

export interface DaemonRuntime {
  readonly refreshCi: (
    repository: RepositoryConfig,
    pullRequestNumber: number,
    headSha: string,
    allowDraft?: boolean,
  ) => Promise<CiObservation | undefined>;
  readonly refreshCiBatch?: (
    repository: RepositoryConfig,
    pending: readonly { readonly pullRequestNumber: number; readonly headSha: string }[],
  ) => Promise<ReadonlyMap<string, CiObservation | undefined>>;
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
  /** Resolves an explicitly requested PR from one authenticated coherent PR/CI/description observation. */
  readonly resolvePullRequest?: (
    repository: RepositoryConfig,
    pullRequestNumber: number,
  ) => Promise<
    | Readonly<{
        readonly headSha: string;
        readonly baseSha: string;
        readonly observedDescriptionDigest: string;
        readonly projectionDigest: string;
        readonly intentProjection: PullRequestIntentProjectionV1;
      }>
    | undefined
  >;
  /** Authenticated startup and periodic projection of currently resolved reviews. */
  readonly discoverCompletedReviews?: (repository: RepositoryConfig) => Promise<readonly CompletedReviewObservation[]>;
  /** Whether the authenticated reviewer is currently requested on this exact head, with a fresh request epoch when observed. */
  readonly isReviewRequested?: (
    repository: RepositoryConfig,
    pullRequestNumber: number,
    headSha: string,
  ) => Promise<ReviewRequestCheck>;
  /** Revalidates a failed exact-head job for an operator-triggered retry. */
  readonly retryReviewJobRequest?: (
    job: RetryableFailedJob,
    repository: RepositoryConfig,
  ) => Promise<RetryReviewRequestResult>;
  /** Revalidates a narrowly matched pre-state-machine publication-stale row. */
  readonly migrateLegacyPublicationStale?: (
    candidate: LegacyPublicationStaleCandidate,
    repository: RepositoryConfig,
    reconciliation: Extract<LegacyPublicationStaleLocalClassification, { readonly kind: "reconciling" }>,
  ) => Promise<LegacyPublicationStaleRemoteDecision>;
  /** Reconciles one exact, target-sealed publication action without posting. */
  readonly reconcilePublication?: (work: PublicationReconciliationWorkItem) => Promise<void>;
  /** Publishes a CI failure without invoking a code-review job. */
  readonly publishCiFailure?: (observation: CiObservation) => Promise<void>;
  /** Stops inherited sandbox children and disposes controller SDK sessions before new work is claimed. */
  readonly reapControllerRuntime?: () => Promise<void>;
  /** Reconciles controller worktree directories after durable startup recovery and before claims. */
  readonly reconcileControllerWorkspaces?: () => Promise<void>;
  /** Verifies additive native-tree custody migration before any native claim is admitted. */
  readonly verifyNativeCustodyMigration?: () => Promise<void>;
  /**
   * Classifies and, when immutable material permits it, dispatches stranded
   * same-tree repairs. It must not perform model or POST work on failure.
   */
  readonly reconcileNativeTreeCustody?: () => Promise<void>;
  /** Receives the durable daemon native-claim gate for production admission. */
  readonly setNativeClaimsEnabled?: (enabled: boolean, reason?: string) => void;
  /** Evidence-gated predicate used by the periodic workspace janitor. */
  readonly isWorktreeReclaimable?: (name: string) => boolean;
  /** Reconciles controller work and worktrees after GitHub reports a closed PR. */
  readonly reconcileClosedPullRequest?: (
    repository: RepositoryConfig,
    pullRequestNumber: number,
    status: "MERGED" | "STALE",
    headSha: string,
  ) => Promise<void>;
  /** Aborts the in-memory generation matching a durably cancelled controller session. */
  readonly abortReviewSession?: (sessionId: string, reason: string) => void;
  readonly abortReviewJob?: (jobId: string, reason: string) => void;
  /** Optional bounded-label telemetry for daemon control-plane events. */
  readonly metrics?: ControlPlaneMetrics;
  readonly logger?: StructuredLogger;
  readonly githubLogin?: string;
  readonly rateLimitGate?: RateLimitGate;
  readonly webhookDebounceMs?: number;
}
export type RetryReviewRequestResult =
  | { readonly status: "requeued"; readonly snapshotId: string; readonly baseSha: string }
  | Exclude<RetryReviewOutcome, "requeued">;
interface WebhookRefreshState {
  readonly pending: Map<
    string,
    { readonly repository: RepositoryConfig; readonly pullRequestNumber: number; readonly headSha: string }
  >;
  readonly timers: Map<string, ReturnType<typeof setTimeout>>;
  stopped: boolean;
}
const webhookRefreshStates = new WeakMap<object, WebhookRefreshState>();
const REVIEW_REQUEST_REMOVED_REASON = "Review request is no longer active for this exact head";

export interface DaemonLifecycleStop {
  (): Promise<void>;
  readonly startupReady: Promise<void>;
}
export function interpretGitHubPullRequestEvent(
  repositories: readonly RepositoryConfig[],
  webhook: VerifiedGitHubWebhook,
  expectedHost?: string,
  viewerLogin?: string,
): CiObservation | undefined {
  return webhook.event === "pull_request"
    ? webhookPullRequest(repositories, webhook, expectedHost, viewerLogin)
    : undefined;
}
/** A current-head review event can change the effective formal-review decision. */
function interpretGitHubPullRequestReviewEvent(
  repositories: readonly RepositoryConfig[],
  webhook: VerifiedGitHubWebhook,
  expectedHost?: string,
): CiObservation | undefined {
  if (
    webhook.event !== "pull_request_review" ||
    webhook.payload === null ||
    typeof webhook.payload !== "object" ||
    Array.isArray(webhook.payload)
  )
    return undefined;
  const payload = webhook.payload as Record<string, unknown>;
  const review = payload.review;
  if (review === null || typeof review !== "object" || Array.isArray(review)) return undefined;
  const action = payload.action;
  const state = (review as Record<string, unknown>).state;
  if (
    !(
      (action === "submitted" && (state === "approved" || state === "changes_requested")) ||
      (action === "dismissed" && state === "dismissed")
    )
  )
    return undefined;
  const pending = webhookPullRequest(repositories, webhook, expectedHost);
  return pending && (review as Record<string, unknown>).commit_id === pending.headSha ? pending : undefined;
}
function webhookPullRequest(
  repositories: readonly RepositoryConfig[],
  webhook: VerifiedGitHubWebhook,
  expectedHost?: string,
  viewerLogin?: string,
): CiObservation | undefined {
  if (webhook.payload === null || typeof webhook.payload !== "object" || Array.isArray(webhook.payload))
    return undefined;
  const payload = webhook.payload as Record<string, unknown>;
  const repository = payload.repository;
  const pullRequest = payload.pull_request;
  if (
    repository === null ||
    typeof repository !== "object" ||
    Array.isArray(repository) ||
    pullRequest === null ||
    typeof pullRequest !== "object" ||
    Array.isArray(pullRequest)
  )
    return undefined;
  const fullName = (repository as Record<string, unknown>).full_name;
  if (typeof fullName !== "string") return undefined;
  if (expectedHost !== undefined) {
    const htmlUrl = (repository as Record<string, unknown>).html_url;
    try {
      if (typeof htmlUrl !== "string" || new URL(htmlUrl).host !== expectedHost) return undefined;
    } catch {
      return undefined;
    }
  }
  const configured = repositories.find(
    (candidate) => candidate.enabled && candidate.useWebhook === true && candidate.externalId === fullName,
  );
  const pr = pullRequest as Record<string, unknown>;
  const action = typeof payload.action === "string" ? payload.action : "synchronize";
  if (
    ![
      "opened",
      "reopened",
      "synchronize",
      "edited",
      "review_requested",
      "review_request_removed",
      "closed",
      "converted_to_draft",
      "ready_for_review",
    ].includes(action)
  )
    return undefined;
  if (action === "review_requested") {
    const requested = payload.requested_reviewer ?? pr.requested_reviewer;
    const login =
      requested !== null && typeof requested === "object" && !Array.isArray(requested)
        ? (requested as Record<string, unknown>).login
        : undefined;
    if (viewerLogin !== undefined && (typeof login !== "string" || login.toLowerCase() !== viewerLogin.toLowerCase()))
      return undefined;
  }
  const head = pr.head;
  if (
    !configured ||
    !Number.isSafeInteger(pr.number) ||
    (pr.number as number) < 1 ||
    head === null ||
    typeof head !== "object" ||
    Array.isArray(head)
  )
    return undefined;
  const sha = (head as Record<string, unknown>).sha;
  return typeof sha === "string" && /^[0-9a-f]{40}$/i.test(sha)
    ? { repositoryId: configured.id, pullRequestNumber: pr.number as number, headSha: sha, status: "PENDING" }
    : undefined;
}

function webhookCheckHead(
  webhook: VerifiedGitHubWebhook,
  expectedEvent: "check_run" | "check_suite",
): { readonly externalId: string; readonly headSha: string } | undefined {
  if (
    webhook.event !== expectedEvent ||
    webhook.payload === null ||
    typeof webhook.payload !== "object" ||
    Array.isArray(webhook.payload)
  )
    return undefined;
  const payload = webhook.payload as Record<string, unknown>;
  const action = payload.action;
  if (typeof action !== "string" || !["created", "in_progress", "completed", "rerequested"].includes(action))
    return undefined;
  const repository = payload.repository;
  if (repository === null || typeof repository !== "object" || Array.isArray(repository)) return undefined;
  const fullName = (repository as Record<string, unknown>).full_name;
  if (typeof fullName !== "string") return undefined;
  const source = expectedEvent === "check_suite" ? payload.check_suite : payload.check_run;
  if (source === null || typeof source !== "object" || Array.isArray(source)) return undefined;
  const sourceRecord = source as Record<string, unknown>;
  const direct = sourceRecord.head_sha;
  if (typeof direct === "string" && /^[0-9a-f]{40}$/i.test(direct)) return { externalId: fullName, headSha: direct };
  if (expectedEvent === "check_run") {
    const suite = sourceRecord.check_suite;
    if (suite !== null && typeof suite === "object" && !Array.isArray(suite)) {
      const headSha = (suite as Record<string, unknown>).head_sha;
      if (typeof headSha === "string" && /^[0-9a-f]{40}$/i.test(headSha)) return { externalId: fullName, headSha };
    }
  }
  return undefined;
}

export function interpretGitHubCheckSuiteEvent(
  repositories: readonly RepositoryConfig[],
  webhook: VerifiedGitHubWebhook,
  expectedHost?: string,
): { readonly repositoryId: string; readonly headSha: string } | undefined {
  return interpretGitHubCheckEvent(repositories, webhook, "check_suite", expectedHost);
}

export function interpretGitHubCheckRunEvent(
  repositories: readonly RepositoryConfig[],
  webhook: VerifiedGitHubWebhook,
  expectedHost?: string,
): { readonly repositoryId: string; readonly headSha: string } | undefined {
  return interpretGitHubCheckEvent(repositories, webhook, "check_run", expectedHost);
}

function interpretGitHubCheckEvent(
  repositories: readonly RepositoryConfig[],
  webhook: VerifiedGitHubWebhook,
  event: "check_run" | "check_suite",
  expectedHost?: string,
): { readonly repositoryId: string; readonly headSha: string } | undefined {
  const parsed = webhookCheckHead(webhook, event);
  if (!parsed) return undefined;
  if (expectedHost !== undefined) {
    const payload = webhook.payload as Record<string, unknown>;
    const repository = payload.repository as Record<string, unknown>;
    try {
      if (typeof repository.html_url !== "string" || new URL(repository.html_url).host !== expectedHost)
        return undefined;
    } catch {
      return undefined;
    }
  }
  const configured = repositories.find(
    (candidate) => candidate.enabled && candidate.useWebhook === true && candidate.externalId === parsed.externalId,
  );
  return configured === undefined ? undefined : { repositoryId: configured.id, headSha: parsed.headSha };
}

function completedReviewWebhookSnapshot(
  repositories: readonly RepositoryConfig[],
  webhook: VerifiedGitHubWebhook,
  expectedHost?: string,
  viewerLogin?: string,
): CompletedReviewObservation | undefined {
  if (
    webhook.event !== "pull_request_review" ||
    webhook.payload === null ||
    typeof webhook.payload !== "object" ||
    Array.isArray(webhook.payload)
  )
    return undefined;
  const payload = webhook.payload as Record<string, unknown>;
  const repository = payload.repository;
  const pullRequest = payload.pull_request;
  const review = payload.review;
  if (
    repository === null ||
    typeof repository !== "object" ||
    Array.isArray(repository) ||
    pullRequest === null ||
    typeof pullRequest !== "object" ||
    Array.isArray(pullRequest) ||
    review === null ||
    typeof review !== "object" ||
    Array.isArray(review)
  )
    return undefined;
  const fullName = (repository as Record<string, unknown>).full_name;
  if (typeof fullName !== "string") return undefined;
  if (expectedHost !== undefined) {
    try {
      const htmlUrl = (repository as Record<string, unknown>).html_url;
      if (typeof htmlUrl !== "string" || new URL(htmlUrl).host !== expectedHost) return undefined;
    } catch {
      return undefined;
    }
  }
  const configured = repositories.find(
    (candidate) => candidate.enabled && candidate.useWebhook === true && candidate.externalId === fullName,
  );
  const pr = pullRequest as Record<string, unknown>;
  const head = pr.head;
  const reviewValue = review as Record<string, unknown>;
  const headSha =
    head !== null && typeof head === "object" && !Array.isArray(head)
      ? (head as Record<string, unknown>).sha
      : undefined;
  const commitId = reviewValue.commit_id;
  const action = payload.action;
  const state = typeof reviewValue.state === "string" ? reviewValue.state.toUpperCase() : "";
  const submittedAt = typeof reviewValue.submitted_at === "string" ? reviewValue.submitted_at : undefined;
  const reviewUser =
    reviewValue.user !== null && typeof reviewValue.user === "object" && !Array.isArray(reviewValue.user)
      ? (reviewValue.user as Record<string, unknown>).login
      : undefined;
  if (
    !configured ||
    !Number.isSafeInteger(pr.number) ||
    (pr.number as number) < 1 ||
    typeof headSha !== "string" ||
    !/^[0-9a-f]{40}$/i.test(headSha) ||
    typeof commitId !== "string" ||
    !/^[0-9a-f]{40}$/i.test(commitId)
  )
    return undefined;
  if (
    viewerLogin !== undefined &&
    (typeof reviewUser !== "string" || reviewUser.toLowerCase() !== viewerLogin.toLowerCase())
  )
    return undefined;
  if (action === "submitted" && submittedAt !== undefined && commitId.toLowerCase() === headSha.toLowerCase()) {
    const reviewState: CompletedReviewObservation["reviewState"] =
      state === "APPROVED"
        ? "APPROVED"
        : state === "CHANGES_REQUESTED"
          ? "CHANGES_REQUESTED"
          : state === "COMMENTED"
            ? "COMMENTED"
            : undefined;
    if (reviewState === undefined) return undefined;
    return {
      repositoryId: configured.id,
      pullRequestNumber: pr.number as number,
      headSha,
      status: "RESOLVED",
      reviewState,
      submittedAt,
    };
  }
  if (action === "dismissed" && commitId.toLowerCase() === headSha.toLowerCase()) {
    // Webhook delivery can be delayed behind a newer review occurrence on the
    // same commit. Only authenticated paginated discovery can safely decide
    // which occurrence is currently effective.
    return undefined;
  }
  return undefined;
}
export function startDaemonLifecycle(
  repositories: Repositories,
  runtime: DaemonRuntime,
  dispatchPassedReview?: (observation: CiObservation) => Promise<void>,
): DaemonLifecycleStop {
  const retainedWebhookState = webhookRefreshStates.get(runtime as object);
  if (retainedWebhookState !== undefined) retainedWebhookState.stopped = false;
  let stopped = false;
  let reconciling = false;
  let periodicReconciliation = false;
  let activeReviewWorkers = 0;
  let refreshingCi = false;
  let discovering = false;
  let refreshingCompleted = false;
  let lastOpenDiscoveryAt = 0;
  let lastCompletedRefreshAt = 0;
  const reconciliationCadenceMs = runtime.reconciliationIntervalMs ?? 30_000;
  // Claims remain closed until all native custody checks have completed. This
  // also protects a timer callback queued while startup is still awaiting I/O.
  let nativeClaimsEnabled = false;
  let startupRecoveryFailed = false;

  const diagnose = (component: DaemonDiagnostic["component"], error: unknown): void => {
    if (
      stopped &&
      /database (?:has )?closed|closed database/i.test(error instanceof Error ? error.message : String(error))
    )
      return;
    if (runtime.diagnose) runtime.diagnose({ component, error });
    else (runtime.logger ?? new StructuredLogger()).error("daemon worker failed", { component, error });
  };
  const inFlight = new Set<Promise<void>>();
  const track = (work: Promise<void>): void => {
    inFlight.add(work);
    // Use rejection handlers rather than a bare finally chain so tracking
    // never creates an unhandled derived rejection while stop drains work.
    void work.then(
      () => inFlight.delete(work),
      () => inFlight.delete(work),
    );
  };
  const setNativeClaimsEnabled = (enabled: boolean, reason?: string): void => {
    nativeClaimsEnabled = enabled;
    runtime.setNativeClaimsEnabled?.(enabled, reason);
    runtime.metrics?.nativeClaims(enabled);
    runtime.metrics?.nativeCustodyBarrier(enabled ? "ready" : "safe_mode");
  };
  const enterNativeSafeMode = (error: unknown): void => {
    const reason = error instanceof Error ? error.message : String(error);
    setNativeClaimsEnabled(false, reason.slice(0, 1_000));
    diagnose("reconciliation", new Error(`native claims disabled by custody barrier: ${reason.slice(0, 1_000)}`));
  };
  let startupCustodyReady = false;
  let startupCustodyPrerequisitesReady = false;
  let nativeCustodyAdmissionLocked = false;
  let nativeCustodyRepairInFlight: Promise<boolean> | undefined;
  const reconcileNativeCustody = (): Promise<boolean> => {
    if (nativeCustodyRepairInFlight !== undefined) return nativeCustodyRepairInFlight;
    nativeCustodyRepairInFlight = (async () => {
      try {
        await runtime.reconcileNativeTreeCustody?.();
        if (repositories.scanStrandedReviewTreesV2(1).length > 0)
          throw new Error("native custody repair remains pending");
        return true;
      } catch (error) {
        // Only durable custody repair and its stranded-tree invariant govern
        // native claim admission. GitHub observation must not close claims.
        enterNativeSafeMode(error);
        return false;
      } finally {
        nativeCustodyRepairInFlight = undefined;
      }
    })();
    return nativeCustodyRepairInFlight;
  };
  let nativeCustodyAdmissionInFlight: Promise<boolean> | undefined;
  const completeNativeCustodyAdmission = (): Promise<boolean> => {
    if (nativeCustodyAdmissionInFlight !== undefined) return nativeCustodyAdmissionInFlight;
    nativeCustodyAdmissionLocked = true;
    nativeCustodyAdmissionInFlight = (async () => {
      try {
        if (!(await reconcileNativeCustody())) return false;
        if (!startupCustodyPrerequisitesReady) return false;
        if (runtime.reconcileNativeTreeCustody === undefined && repositories.scanStrandedReviewTreesV2(1).length > 0) {
          throw new Error("stranded native tree requires a custody repair dispatcher");
        }
        if (!startupCustodyReady) {
          if (stopped) return false;
          await runtime.reapControllerRuntime?.();
          if (stopped) return false;
          await runtime.reconcileControllerWorkspaces?.();
          if (stopped) return false;
          startupCustodyReady = true;
        }
        if (!nativeClaimsEnabled) setNativeClaimsEnabled(true);
        return true;
      } catch (error) {
        enterNativeSafeMode(error);
        return false;
      } finally {
        nativeCustodyAdmissionInFlight = undefined;
        nativeCustodyAdmissionLocked = false;
      }
    })();
    return nativeCustodyAdmissionInFlight;
  };
  runtime.setNativeClaimsEnabled?.(false, "startup custody barrier");
  const transientFailureKind = (error: unknown): "rate_limited" | "transient" | undefined =>
    classifyGhError(error) ? "rate_limited" : isTransientGhError(error) ? "transient" : undefined;
  const recordRateMetric = (error: unknown): void => {
    const classified = classifyGhError(error);
    if (classified) {
      runtime.metrics?.githubRateLimit(classified.kind);
      const blockedUntil = runtime.rateLimitGate?.blockedUntil();
      runtime.metrics?.githubBlockedSeconds(
        blockedUntil === undefined ? 0 : Math.max(0, (blockedUntil - Date.now()) / 1_000),
      );
    }
  };
  const migrateLegacyPublicationStaleJobs = async (): Promise<void> => {
    for (const candidate of repositories.listLegacyPublicationStaleCandidates(25)) {
      if (stopped) return;
      const local = repositories.classifyLegacyPublicationStaleCandidate(candidate);
      let decision: LegacyPublicationStaleLocalClassification | LegacyPublicationStaleRemoteDecision = local;
      if (local.kind === "reconciling") {
        if (runtime.migrateLegacyPublicationStale === undefined) continue;
        const stored = repositories.getEnabledRepository(candidate.repositoryId);
        if (!stored) {
          decision = { kind: "unprovable", code: "legacy_publication_unprovable", detail: local.detail };
        } else {
          try {
            const remote = await runtime.migrateLegacyPublicationStale(candidate, policyRepository(stored), local);
            decision = remote;
          } catch (error) {
            if (transientFailureKind(error)) recordRateMetric(error);
            diagnose("reconciliation", error);
            continue;
          }
        }
      }
      repositories.applyLegacyPublicationStaleDecision(candidate.jobId, decision);
    }
  };
  const reconcile = async (): Promise<void> => {
    if (stopped || reconciling) return;
    reconciling = true;
    try {
      reconcileExpiredLeases({ repositories });
      runtime.metrics?.reconcile("poll", "success");
      if (runtime.rateLimitGate?.isBlocked()) return;
      await migrateLegacyPublicationStaleJobs();
      for (const work of repositories.claimPublicationReconciliationWork(REVIEW_REQUEST_RECONCILIATION_LIMIT)) {
        if (stopped) break;
        if (runtime.reconcilePublication) {
          try {
            await runtime.reconcilePublication(work);
          } catch (error) {
            if (!stopped) diagnose("reconciliation", error);
            continue;
          }
          if (stopped) return;
        }
      }
    } catch (error) {
      runtime.metrics?.reconcile("poll", "failure");
      diagnose("reconciliation", error);
    } finally {
      reconciling = false;
    }
  };
  const reconcileUnrequestedReviewJobs = async (
    repository: RepositoryConfig,
    discovered: readonly CiObservation[],
  ): Promise<void> => {
    if (stopped || runtime.isReviewRequested === undefined) return;
    const currentHeads = new Set(
      discovered.map((observation) => `${observation.pullRequestNumber}:${observation.headSha.toLowerCase()}`),
    );
    for (const job of repositories.listActiveReviewJobs(repository.id, REVIEW_REQUEST_RECONCILIATION_LIMIT)) {
      if (stopped) break;
      if (job.requestAuthority === "manual") continue;
      if (currentHeads.has(`${job.pullRequestNumber}:${job.headSha.toLowerCase()}`)) continue;
      // Durable verified request evidence outranks a transient/lagging gateway
      // answer; only verified removal/close clears this protection.
      if (
        repositories
          .listOpenReviewRequests(repository.id)
          .some(
            (request) =>
              request.pullRequestNumber === job.pullRequestNumber &&
              request.headSha.toLowerCase() === job.headSha.toLowerCase(),
          )
      )
        continue;
      let requested: ReviewRequestCheck;
      try {
        requested = await runtime.isReviewRequested(repository, job.pullRequestNumber, job.headSha);
      } catch (error) {
        if (stopped) return;
        diagnose("reconciliation", error);
        continue;
      }
      if (stopped) return;
      if (reviewRequestIsActive(requested)) continue;
      try {
        const cancellation = repositories.cancelDashboardJob(job.id, REVIEW_REQUEST_REMOVED_REASON);
        repositories.clearReviewRequest(
          job.repositoryId,
          job.pullRequestNumber,
          REVIEW_REQUEST_REMOVED_REASON,
          job.headSha,
        );
        if (cancellation.outcome === "cancelled") runtime.abortReviewJob?.(job.id, REVIEW_REQUEST_REMOVED_REASON);
      } catch (error) {
        diagnose("reconciliation", error);
      }
    }
  };
  const discoverOpenPullRequests = async (refreshedExactHeads = new Set<string>()): Promise<void> => {
    if (stopped || discovering || !runtime.discoverOpenPullRequests || runtime.rateLimitGate?.isBlocked()) return;
    const startedAt = Date.now();
    if (lastOpenDiscoveryAt > 0 && startedAt - lastOpenDiscoveryAt < reconciliationCadenceMs * 4) return;
    lastOpenDiscoveryAt = startedAt;
    discovering = true;
    try {
      for (const stored of repositories.listEnabledRepositories()) {
        if (stopped) break;
        const repository = policyRepository(stored);
        const discovered = await runtime.discoverOpenPullRequests(repository);
        if (stopped) break;
        const unique = new Set<string>();
        const uniquePullRequests = new Set<number>();
        for (const pending of discovered) {
          const key = `${pending.repositoryId}:${pending.pullRequestNumber}:${pending.headSha.toLowerCase()}`;
          if (
            pending.repositoryId !== repository.id ||
            pending.status !== "PENDING" ||
            !Number.isSafeInteger(pending.pullRequestNumber) ||
            pending.pullRequestNumber < 1 ||
            !/^[0-9a-f]{40}$/i.test(pending.headSha) ||
            unique.has(key) ||
            uniquePullRequests.has(pending.pullRequestNumber)
          )
            throw new Error("Open pull request discovery returned an invalid or duplicate observation");
          unique.add(key);
          uniquePullRequests.add(pending.pullRequestNumber);
        }
        // Only mutate the durable projection after the complete discovery list
        // has passed validation; transient/partial failures leave rows intact.
        for (const pending of discovered) {
          repositories.upsertReviewRequest({
            repositoryId: pending.repositoryId,
            pullRequestNumber: pending.pullRequestNumber,
            headSha: pending.headSha,
            ...(pending.reviewRequestAt === undefined ? {} : { requestedAt: pending.reviewRequestAt }),
            source: "poll",
          });
        }
        const discoveredHeads = new Set(
          discovered.map((pending) => `${pending.pullRequestNumber}:${pending.headSha.toLowerCase()}`),
        );
        for (const current of repositories.listOpenReviewRequests(repository.id)) {
          if (!discoveredHeads.has(`${current.pullRequestNumber}:${current.headSha.toLowerCase()}`))
            repositories.clearReviewRequest(
              repository.id,
              current.pullRequestNumber,
              "Review request is no longer active",
            );
        }
        // A request projection is durable before CI exists. Bootstrap the
        // bounded set of exact heads whose CI/job lifecycle is stale or
        // stranded so a fresh/reasserted request can advance without waiting
        // for another CI poller turn.
        const bootstrapped = new Set<string>();
        let ciBootstrapSucceeded = false;
        for (const request of repositories.listReviewRequestsNeedingCi(
          repository.id,
          REVIEW_REQUEST_RECONCILIATION_LIMIT,
        )) {
          if (stopped) break;
          const key = `${request.pullRequestNumber}:${request.headSha.toLowerCase()}`;
          if (refreshedExactHeads.has(`${request.repositoryId}:${key}`)) continue;
          bootstrapped.add(key);
          refreshedExactHeads.add(`${request.repositoryId}:${key}`);
          const observation = await runtime.refreshCi(repository, request.pullRequestNumber, request.headSha);
          if (stopped) break;
          if (!observation) continue;
          if (
            observation.repositoryId !== request.repositoryId ||
            observation.pullRequestNumber !== request.pullRequestNumber ||
            observation.headSha.toLowerCase() !== request.headSha.toLowerCase()
          )
            throw new Error("CI bootstrap refresh did not return the requested exact head");
          ciBootstrapSucceeded = true;
          await applyCiObservation(
            repository,
            request,
            request.requestedAt === undefined ? observation : { ...observation, reviewRequestAt: request.requestedAt },
          );
        }
        if (ciBootstrapSucceeded) repositories.recordDiscoveryHealth(repository.id, "ci", "success");
        for (const pending of discovered) {
          if (bootstrapped.has(`${pending.pullRequestNumber}:${pending.headSha.toLowerCase()}`)) continue;
          const key = `${pending.repositoryId}:${pending.pullRequestNumber}:${pending.headSha.toLowerCase()}`;
          if (refreshedExactHeads.has(key)) continue;
          refreshedExactHeads.add(key);
          const observation = await runtime.refreshCi(repository, pending.pullRequestNumber, pending.headSha);
          if (stopped) break;
          if (!observation) continue;
          if (
            observation.repositoryId !== pending.repositoryId ||
            observation.pullRequestNumber !== pending.pullRequestNumber ||
            observation.headSha.toLowerCase() !== pending.headSha.toLowerCase()
          )
            throw new Error("CI refresh did not return the discovered pull request's exact head");
          await applyCiObservation(repository, pending, observation);
        }
        await reconcileUnrequestedReviewJobs(repository, discovered);
        repositories.recordDiscoveryHealth(repository.id, "open_prs", "success");
        runtime.metrics?.api("discover_open", "success");
      }
    } catch (error) {
      if (stopped) return;
      const kind = transientFailureKind(error);
      if (kind) recordRateMetric(error);
      for (const repository of repositories.listEnabledRepositories())
        repositories.recordDiscoveryHealth(repository.id, "open_prs", kind ?? "error");
      runtime.metrics?.api("discover_open", kind === "rate_limited" ? "rate_limited" : "failure");
      diagnose("reconciliation", error);
    } finally {
      discovering = false;
    }
  };
  const applyCiObservation = async (
    repository: RepositoryConfig,
    pending: {
      readonly repositoryId: string;
      readonly pullRequestNumber: number;
      readonly headSha: string;
      readonly reviewRequestAt?: string;
    },
    observation: CiObservation,
  ): Promise<void> => {
    if (
      observation.repositoryId !== pending.repositoryId ||
      observation.pullRequestNumber !== pending.pullRequestNumber ||
      observation.headSha.toLowerCase() !== pending.headSha.toLowerCase()
    )
      throw new Error("CI refresh did not return the pending pull request's exact head");
    const effective: CiObservation =
      observation.reviewRequestAt !== undefined || pending.reviewRequestAt === undefined
        ? observation
        : { ...observation, reviewRequestAt: pending.reviewRequestAt };
    const revokedJobs =
      requiresPassedCi(repository) && (effective.status !== "PASSED" || effective.running)
        ? repositories.runningReviewJobIds(effective.repositoryId, effective.pullRequestNumber, effective.headSha)
        : [];
    if (effective.status === "CANCELLED") {
      if (requiresPassedCi(repository)) processCiObservation(repositories, effective);
      else
        repositories.recordCiSnapshot(
          effective.repositoryId,
          effective.pullRequestNumber,
          effective.headSha,
          effective.status,
        );
    } else if (effective.status === "PASSED" && !effective.running) {
      if (dispatchPassedReview) {
        await dispatchPassedReview(effective);
        if (stopped) return;
      } else
        repositories.recordCiSnapshot(
          effective.repositoryId,
          effective.pullRequestNumber,
          effective.headSha,
          effective.status,
        );
    } else processCiObservation(repositories, effective);
    for (const jobId of revokedJobs) runtime.abortReviewJob?.(jobId, "CI is no longer valid for this head");
    if (effective.status === "FAILED" && !effective.running) {
      await runtime.publishCiFailure?.(effective);
      if (stopped) return;
    }
    runtime.metrics?.finalObservation(effective.status.toLowerCase() as "pending" | "passed" | "failed" | "cancelled");
  };
  const refreshPendingCi = async (refreshedExactHeads = new Set<string>()): Promise<void> => {
    if (stopped || discovering || refreshingCi || runtime.rateLimitGate?.isBlocked()) return;
    refreshingCi = true;
    try {
      if (runtime.refreshCiBatch) {
        const groups = new Map<
          string,
          { readonly repository: RepositoryConfig; readonly pending: PendingCiObservation }[]
        >();
        for (const pending of repositories.listPendingCiObservations(4)) {
          const repository = repositories.getEnabledRepository(pending.repositoryId);
          if (!repository) continue;
          if (
            refreshedExactHeads.has(
              `${pending.repositoryId}:${pending.pullRequestNumber}:${pending.headSha.toLowerCase()}`,
            )
          )
            continue;
          const group = groups.get(repository.id) ?? [];
          if (group.length >= 25) continue;
          group.push({ repository: policyRepository(repository), pending });
          groups.set(repository.id, group);
        }
        for (const group of groups.values()) {
          if (stopped) break;
          const eligible: typeof group = [];
          const cancelled: PendingCiObservation[] = [];
          for (const entry of group) {
            const projected = repositories
              .listOpenReviewRequests(entry.pending.repositoryId)
              .some(
                (request) =>
                  request.pullRequestNumber === entry.pending.pullRequestNumber &&
                  request.headSha.toLowerCase() === entry.pending.headSha.toLowerCase(),
              );
            if (
              entry.pending.requestAuthority !== "manual" &&
              !projected &&
              runtime.isReviewRequested &&
              !reviewRequestIsActive(
                await runtime.isReviewRequested(
                  entry.repository,
                  entry.pending.pullRequestNumber,
                  entry.pending.headSha,
                ),
              )
            ) {
              if (stopped) break;
              cancelled.push(entry.pending);
              continue;
            }
            eligible.push(entry);
          }
          if (eligible.length === 0) {
            for (const entry of cancelled) {
              repositories.recordCiSnapshot(entry.repositoryId, entry.pullRequestNumber, entry.headSha, "CANCELLED");
              repositories.clearReviewRequest(
                entry.repositoryId,
                entry.pullRequestNumber,
                "Review request is no longer active",
                entry.headSha,
              );
            }
            if (cancelled.length > 0) repositories.recordDiscoveryHealth(cancelled[0]!.repositoryId, "ci", "success");
            continue;
          }
          for (const entry of eligible)
            refreshedExactHeads.add(
              `${entry.pending.repositoryId}:${entry.pending.pullRequestNumber}:${entry.pending.headSha.toLowerCase()}`,
            );
          const manualPending = eligible.some((entry) => entry.pending.requestAuthority === "manual");
          const refreshed = manualPending
            ? new Map(
                await Promise.all(
                  eligible.map(async (entry) => {
                    const observation = await runtime.refreshCi(
                      entry.repository,
                      entry.pending.pullRequestNumber,
                      entry.pending.headSha,
                      entry.pending.requestAuthority === "manual",
                    );
                    return [
                      `${entry.pending.pullRequestNumber}:${entry.pending.headSha.toLowerCase()}`,
                      observation,
                    ] as const;
                  }),
                ),
              )
            : await runtime.refreshCiBatch(
                eligible[0]!.repository,
                eligible.map((entry) => ({
                  pullRequestNumber: entry.pending.pullRequestNumber,
                  headSha: entry.pending.headSha,
                })),
              );
          if (stopped) break;
          for (const entry of eligible) {
            const observation = refreshed.get(
              `${entry.pending.pullRequestNumber}:${entry.pending.headSha.toLowerCase()}`,
            );
            if (observation) await applyCiObservation(entry.repository, entry.pending, observation);
          }
          for (const entry of cancelled) {
            repositories.recordCiSnapshot(entry.repositoryId, entry.pullRequestNumber, entry.headSha, "CANCELLED");
            repositories.clearReviewRequest(
              entry.repositoryId,
              entry.pullRequestNumber,
              "Review request is no longer active",
              entry.headSha,
            );
          }
          repositories.recordDiscoveryHealth(eligible[0]!.pending.repositoryId, "ci", "success");
        }
        return;
      }
      for (const pending of repositories.listPendingCiObservations(4)) {
        if (stopped) break;
        const repository = repositories.getEnabledRepository(pending.repositoryId);
        if (!repository) continue;
        const refreshKey = `${pending.repositoryId}:${pending.pullRequestNumber}:${pending.headSha.toLowerCase()}`;
        if (refreshedExactHeads.has(refreshKey)) continue;
        refreshedExactHeads.add(refreshKey);
        const projected = repositories
          .listOpenReviewRequests(pending.repositoryId)
          .some(
            (request) =>
              request.pullRequestNumber === pending.pullRequestNumber &&
              request.headSha.toLowerCase() === pending.headSha.toLowerCase(),
          );
        if (
          pending.requestAuthority !== "manual" &&
          !projected &&
          runtime.isReviewRequested &&
          !reviewRequestIsActive(
            await runtime.isReviewRequested(policyRepository(repository), pending.pullRequestNumber, pending.headSha),
          )
        ) {
          if (stopped) break;
          repositories.recordCiSnapshot(pending.repositoryId, pending.pullRequestNumber, pending.headSha, "CANCELLED");
          repositories.clearReviewRequest(
            pending.repositoryId,
            pending.pullRequestNumber,
            "Review request is no longer active",
            pending.headSha,
          );
          continue;
        }
        const observation = await runtime.refreshCi(
          policyRepository(repository),
          pending.pullRequestNumber,
          pending.headSha,
          pending.requestAuthority === "manual",
        );
        if (stopped) break;
        if (!observation) continue;
        if (
          observation.repositoryId !== pending.repositoryId ||
          observation.pullRequestNumber !== pending.pullRequestNumber ||
          observation.headSha !== pending.headSha
        ) {
          throw new Error("CI refresh did not return the pending pull request's exact head");
        }
        await applyCiObservation(policyRepository(repository), pending, observation);
      }
      for (const repository of repositories.listEnabledRepositories())
        repositories.recordDiscoveryHealth(repository.id, "ci", "success");
    } catch (error) {
      if (stopped) return;
      const kind = transientFailureKind(error);
      if (kind) recordRateMetric(error);
      for (const repository of repositories.listEnabledRepositories())
        repositories.recordDiscoveryHealth(repository.id, "ci", kind ?? "error");
      diagnose("reconciliation", error);
    } finally {
      refreshingCi = false;
    }
  };
  const refreshCompletedReviews = async (): Promise<void> => {
    if (stopped || refreshingCompleted || !runtime.discoverCompletedReviews || runtime.rateLimitGate?.isBlocked())
      return;
    const startedAt = Date.now();
    if (lastCompletedRefreshAt > 0 && startedAt - lastCompletedRefreshAt < reconciliationCadenceMs * 10) return;
    lastCompletedRefreshAt = startedAt;
    refreshingCompleted = true;
    try {
      for (const stored of repositories.listEnabledRepositories()) {
        if (stopped) break;
        const repository = policyRepository(stored);
        const discovered = await runtime.discoverCompletedReviews(repository);
        if (stopped) break;
        const unique = new Set<string>();
        for (const observation of discovered) {
          const key = `${observation.repositoryId}:${observation.pullRequestNumber}`;
          if (
            observation.repositoryId !== repository.id ||
            !Number.isSafeInteger(observation.pullRequestNumber) ||
            observation.pullRequestNumber < 1 ||
            !/^[0-9a-f]{40}$/i.test(observation.headSha) ||
            (observation.status === "RESOLVED" &&
              (observation.reviewState === undefined || observation.submittedAt === undefined)) ||
            (observation.status === "MERGED" &&
              (observation.reviewState !== "CHANGES_REQUESTED" || observation.submittedAt === undefined)) ||
            unique.has(key)
          ) {
            throw new Error("Completed review discovery returned an invalid or duplicate observation");
          }
          unique.add(key);
        }
        for (const observation of discovered) {
          repositories.recordCompletedReviewSnapshot(observation);
          const closedPullRequest =
            observation.status === "MERGED" ||
            (observation.status === "STALE" &&
              (observation.staleReason === "closed" ||
                observation.staleReason === "merged" ||
                observation.staleReason === "merged_with_fix"));
          if (closedPullRequest) {
            repositories.clearReviewRequest(
              observation.repositoryId,
              observation.pullRequestNumber,
              observation.status === "MERGED" ? "Pull request was merged" : "Pull request was closed",
              observation.headSha,
            );
            await runtime.reconcileClosedPullRequest?.(
              repository,
              observation.pullRequestNumber,
              observation.status,
              observation.headSha,
            );
            if (stopped) return;
          }
        }
        repositories.recordDiscoveryHealth(repository.id, "completed_reviews", "success");
        runtime.metrics?.api("discover_completed", "success");
      }
    } catch (error) {
      if (stopped) return;
      const kind = transientFailureKind(error);
      if (kind) recordRateMetric(error);
      for (const repository of repositories.listEnabledRepositories())
        repositories.recordDiscoveryHealth(repository.id, "completed_reviews", kind ?? "error");
      runtime.metrics?.api("discover_completed", kind === "rate_limited" ? "rate_limited" : "failure");
      diagnose("reconciliation", error);
    } finally {
      refreshingCompleted = false;
    }
  };
  const reconcilePeriodically = async (): Promise<void> => {
    if (stopped || periodicReconciliation) return;
    periodicReconciliation = true;
    const refreshedExactHeads = new Set<string>();
    try {
      // A live in-process controller still owns and heartbeats its exact job.
      // Repair dispatch must not race that controller or revoke its custody.
      if (activeReviewWorkers > 0) {
        // Completed-review discovery is read-only until it observes a terminal
        // PR, and that observation must still be allowed to retire live work.
        // Otherwise a saturated worker pool can hide merged PRs indefinitely.
        await refreshCompletedReviews();
        await refreshPendingCi(refreshedExactHeads);
        return;
      }
      if (!(await completeNativeCustodyAdmission())) return;
      if (runtime.rateLimitGate?.isBlocked()) {
        reconcileExpiredLeases({ repositories });
        runtime.metrics?.githubBlockedSeconds(
          Math.max(0, ((runtime.rateLimitGate.blockedUntil() ?? Date.now()) - Date.now()) / 1_000),
        );
        return;
      }
      if (!startupCustodyReady) return;
      await reconcile();
      if (runtime.rateLimitGate?.isBlocked()) {
        const blockedUntil = runtime.rateLimitGate.blockedUntil();
        runtime.metrics?.githubBlockedSeconds(
          blockedUntil === undefined ? 0 : Math.max(0, (blockedUntil - Date.now()) / 1_000),
        );
        runtime.metrics?.reconcile("poll", "success");
        return;
      }
      await discoverOpenPullRequests(refreshedExactHeads);
      // A newer request/head must become a queued card before completed-review
      // discovery can retire the prior exact-head completion.
      await refreshCompletedReviews();
      await refreshPendingCi(refreshedExactHeads);
    } catch (error) {
      // Observation and pagination failures are independently diagnosed and
      // health-recorded by their workers; they cannot revoke native custody.
      diagnose("reconciliation", error);
    } finally {
      periodicReconciliation = false;
      if (!stopped) review();
    }
  };
  const configuredMaxConcurrentReviews = runtime.maxConcurrentReviews ?? 3;
  if (
    !Number.isSafeInteger(configuredMaxConcurrentReviews) ||
    configuredMaxConcurrentReviews < 1 ||
    configuredMaxConcurrentReviews > MAX_DASHBOARD_CONCURRENCY
  )
    throw new TypeError(`maxConcurrentReviews must be an integer between 1 and ${MAX_DASHBOARD_CONCURRENCY}`);
  // The durable dashboard target is read at every scheduling turn. Lowering it
  // therefore lets active workers finish naturally while preventing new claims.
  const concurrencyTarget = (): number => {
    if (stopped) return 0;
    let durable: number | undefined;
    try {
      durable = repositories.getDashboardConcurrencyTarget();
    } catch {
      // A queued timer can outlive the test/runtime owner that closed its
      // database. It must not create an unhandled rejection or new work.
      return 0;
    }
    if (durable !== undefined) {
      if (!Number.isSafeInteger(durable) || durable < 1 || durable > MAX_DASHBOARD_CONCURRENCY)
        return configuredMaxConcurrentReviews;
      return durable;
    }
    return configuredMaxConcurrentReviews;
  };
  const review = (): void => {
    if (stopped || nativeCustodyAdmissionLocked || !nativeClaimsEnabled || runtime.rateLimitGate?.isBlocked()) return;
    while (!stopped && activeReviewWorkers < concurrencyTarget()) {
      activeReviewWorkers += 1;
      track(
        (async () => {
          try {
            while (
              !stopped &&
              !nativeCustodyAdmissionLocked &&
              nativeClaimsEnabled &&
              activeReviewWorkers <= concurrencyTarget() &&
              (await runOneReview(repositories, async (job) => {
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
                    const reason = outcome === "expired" ? "review lease expired" : "review claim revoked";
                    runtime.abortReviewJob?.(job.id, reason);
                    if (outcome === "expired")
                      diagnose("review-worker", new Error(`Review job ${job.id} lease expired`));
                  } catch (error) {
                    clearInterval(heartbeat);
                    runtime.abortReviewJob?.(job.id, "review lease lost");
                    diagnose("review-worker", error);
                  }
                }, runtime.reviewHeartbeatIntervalMs ?? 10_000);
                try {
                  const execution = await runtime.executeReview(job);
                  if (execution.completion?.code === "continuation_assigned")
                    setNativeClaimsEnabled(false, "native custody continuation is pending");
                  return execution;
                } finally {
                  clearInterval(heartbeat);
                }
              }))
            ) {
              // Keep dashboard, webhook, and lease callbacks responsive while this
              // worker drains immediately-terminal durable jobs.
              await new Promise<void>((resolve) => setImmediate(resolve));
            }
          } catch (error) {
            diagnose("review-worker", error);
          } finally {
            activeReviewWorkers -= 1;
          }
        })(),
      );
    }
  };
  let recovered: ReturnType<typeof reconcileStartup> | undefined;
  try {
    recovered = reconcileStartup({ repositories });
    runtime.metrics?.reconcile("startup", "success");
  } catch (error) {
    startupRecoveryFailed = true;
    runtime.metrics?.reconcile("startup", "failure");
    enterNativeSafeMode(error);
  }
  for (let index = 0; index < (recovered?.reapedLaneAllocations ?? 0); index += 1)
    runtime.metrics?.allocation("reaped");
  for (let index = 0; index < (recovered?.cancelledReviewSessions ?? 0); index += 1) runtime.metrics?.session("reaped");
  const startupReady = (async () => {
    const refreshedExactHeads = new Set<string>();
    try {
      if (startupRecoveryFailed) throw new Error("durable startup reconciliation failed");
      await runtime.verifyNativeCustodyMigration?.();
      // Publication reconciliation is intentionally retained while claims are
      // closed: it is exact-target, GET-only observation at this stage.
      await reconcile();
      startupCustodyPrerequisitesReady = true;
      if (!(await completeNativeCustodyAdmission())) return;
    } catch (error) {
      enterNativeSafeMode(error);
    }
    if (!nativeClaimsEnabled) return;
    // Resolve durable publication intents/action reservations before discovery
    // can admit CI work. Publication-only continuation must win this startup
    // turn and never be mistaken for a fresh controller request.
    await reconcile();
    if (stopped) return;
    await refreshCompletedReviews();
    if (stopped) return;
    await discoverOpenPullRequests(refreshedExactHeads);
    if (stopped) return;
    await refreshPendingCi(refreshedExactHeads);
    if (stopped) return;
    review();
  })();
  track(startupReady);
  const reconciliationTimer = setInterval(() => {
    if (!stopped) track(reconcilePeriodically());
  }, runtime.reconciliationIntervalMs ?? 30_000);
  const nativeCustodyTimer = setInterval(() => {
    if (!stopped && activeReviewWorkers === 0) track(completeNativeCustodyAdmission().then(() => undefined));
  }, runtime.reconciliationIntervalMs ?? 30_000);
  const reviewTimer = setInterval(() => {
    if (!stopped) review();
  }, runtime.reviewPollIntervalMs ?? 1_000);
  const stop = async (): Promise<void> => {
    stopped = true;
    clearInterval(reconciliationTimer);
    clearInterval(nativeCustodyTimer);
    clearInterval(reviewTimer);
    const webhookState = webhookRefreshStates.get(runtime as object);
    if (webhookState !== undefined) {
      webhookState.stopped = true;
      for (const timer of webhookState.timers.values()) clearTimeout(timer);
      webhookState.timers.clear();
      webhookState.pending.clear();
    }
    // A timer callback may already be queued in the event loop even after
    // clearInterval. Yield one macrotask so it observes `stopped` before the
    // owner closes its database.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    // Abort/terminate controller-owned work before waiting for its promises.
    try {
      await runtime.reapControllerRuntime?.();
    } catch (error) {
      diagnose("reconciliation", error);
    }
    await Promise.allSettled([startupReady]);
    // An interval callback may already be queued when the timers are cleared,
    // and startup/reconciliation work can add awaits after stop begins. Drain
    // repeatedly rather than taking one snapshot of the promise set; database
    // owners may close only after every lifecycle continuation has settled.
    while (inFlight.size > 0) {
      await Promise.allSettled([...inFlight]);
      await Promise.resolve();
    }
    // Allow already-queued timer callbacks to observe `stopped` before the
    // caller closes the database; they become no-ops but may still call track.
    await new Promise<void>((resolve) => queueMicrotask(resolve));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    while (inFlight.size > 0) await Promise.allSettled([...inFlight]);
  };
  return Object.assign(stop, { startupReady });
}

export async function dispatchDaemonWebhook(
  repositories: Repositories,
  _config: ParangConfig,
  runtime: DaemonRuntime,
  webhook: VerifiedGitHubWebhook,
  dispatchPassedReview?: (observation: CiObservation) => Promise<void>,
): Promise<void> {
  const payloadHash = sha256Hex(JSON.stringify(webhook.payload));
  const claimToken = repositories.claimWebhookDelivery(
    "github",
    webhook.deliveryId,
    payloadHash,
    runtime.webhookClaimLeaseMs,
  );
  if (!claimToken) {
    if (
      webhook.event === "pull_request" ||
      webhook.event === "pull_request_review" ||
      webhook.event === "check_run" ||
      webhook.event === "check_suite"
    )
      runtime.metrics?.webhookEvent(webhook.event, "duplicate");
    return;
  }
  try {
    await withWebhookClaimHeartbeat(
      repositories,
      webhook.deliveryId,
      claimToken,
      runtime.webhookHeartbeatIntervalMs ?? 10_000,
      async (assertClaim) => {
        repositories.appendAudit(null, "webhook.received", webhook.deliveryId, { event: webhook.event, payloadHash });
        const configured = repositories
          .listEnabledRepositories()
          .filter((repository) => repository.useWebhook === true)
          .map(policyRepository);
        const pending = interpretGitHubPullRequestEvent(configured, webhook, undefined, runtime.githubLogin);
        const webhookAction =
          webhook.payload !== null && typeof webhook.payload === "object" && !Array.isArray(webhook.payload)
            ? (webhook.payload as Record<string, unknown>).action
            : undefined;
        // Removal/closure events carry positive destructive evidence and may be
        // applied before the rate-limit gate.  A review_requested event is
        // deliberately held until its fresh request/head validation below.
        if (
          pending &&
          (webhookAction === "review_request_removed" ||
            webhookAction === "closed" ||
            webhookAction === "converted_to_draft")
        ) {
          const repository = repositories.getEnabledRepository(pending.repositoryId);
          if (
            !repository ||
            repository.useWebhook !== true ||
            !webhookMatchesRepositoryHost(webhook, repository.githubHost)
          ) {
            assertClaim();
            repositories.markWebhookProcessed(webhook.deliveryId, claimToken);
            return;
          }
          repositories.clearReviewRequest(
            pending.repositoryId,
            pending.pullRequestNumber,
            webhookAction === "closed" ? "Pull request is closed" : "Review request is no longer active",
          );
        }
        if (runtime.rateLimitGate?.isBlocked()) {
          runtime.metrics?.githubBlockedSeconds(
            Math.max(0, ((runtime.rateLimitGate.blockedUntil() ?? Date.now()) - Date.now()) / 1_000),
          );
          assertClaim();
          repositories.markWebhookProcessed(webhook.deliveryId, claimToken);
          return;
        }
        if (pending) {
          const repository = repositories.getEnabledRepository(pending.repositoryId);
          if (
            !repository ||
            repository.useWebhook !== true ||
            !webhookMatchesRepositoryHost(webhook, repository.githubHost)
          ) {
            assertClaim();
            repositories.markWebhookProcessed(webhook.deliveryId, claimToken);
            return;
          }
          const action = webhookAction;
          const requested =
            action === "closed" || action === "review_request_removed" || action === "converted_to_draft"
              ? true
              : runtime.isReviewRequested === undefined
                ? true
                : reviewRequestIsActive(
                    await runtime.isReviewRequested(
                      policyRepository(repository),
                      pending.pullRequestNumber,
                      pending.headSha,
                    ),
                  );
          if (requested) {
            if (
              action !== "closed" &&
              action !== "review_request_removed" &&
              action !== "converted_to_draft" &&
              action !== "edited" &&
              (action === "review_requested" || runtime.isReviewRequested !== undefined)
            ) {
              const payload =
                webhook.payload !== null && typeof webhook.payload === "object" && !Array.isArray(webhook.payload)
                  ? (webhook.payload as Record<string, unknown>)
                  : undefined;
              const reviewRequest = payload?.review_request;
              const requestRecord =
                reviewRequest !== null && typeof reviewRequest === "object" && !Array.isArray(reviewRequest)
                  ? (reviewRequest as Record<string, unknown>)
                  : undefined;
              const requestedAt =
                typeof requestRecord?.created_at === "string"
                  ? requestRecord.created_at
                  : typeof requestRecord?.requested_at === "string"
                    ? requestRecord.requested_at
                    : undefined;
              repositories.upsertReviewRequest({
                repositoryId: pending.repositoryId,
                pullRequestNumber: pending.pullRequestNumber,
                headSha: pending.headSha,
                ...(requestedAt === undefined ? {} : { requestedAt }),
                source: "webhook",
              });
            }
            const refreshed = await runtime.refreshCi(
              policyRepository(repository),
              pending.pullRequestNumber,
              pending.headSha,
            );
            if (action === "edited") {
              if (refreshed) {
                if (
                  refreshed.repositoryId !== pending.repositoryId ||
                  refreshed.pullRequestNumber !== pending.pullRequestNumber ||
                  refreshed.headSha.toLowerCase() !== pending.headSha.toLowerCase()
                )
                  throw new Error("CI refresh did not return the webhook pull request's exact head");
                const revalidated =
                  runtime.isReviewRequested === undefined
                    ? undefined
                    : await runtime.isReviewRequested(
                        policyRepository(repository),
                        pending.pullRequestNumber,
                        pending.headSha,
                      );
                if (
                  revalidated === undefined ||
                  typeof revalidated === "boolean" ||
                  !revalidated.requested ||
                  typeof revalidated.requestEpoch !== "string" ||
                  revalidated.requestEpoch.length === 0
                ) {
                  repositories.appendAudit(
                    refreshed.repositoryId,
                    "review.description_edit_admission",
                    `${refreshed.pullRequestNumber}:${refreshed.headSha}`,
                    { outcome: "not_admitted", reason: "request_not_active" },
                  );
                } else {
                  const runningAutomatic = repositories
                    .listActiveReviewJobs(repository.id)
                    .filter(
                      (job) =>
                        job.pullRequestNumber === pending.pullRequestNumber &&
                        job.state === "RUNNING" &&
                        job.requestAuthority !== "manual",
                    )
                    .map((job) => job.id);
                  const outcome = repositories.reconcileAutomaticDescriptionEdit({
                    repositoryId: refreshed.repositoryId,
                    pullRequestNumber: refreshed.pullRequestNumber,
                    headSha: refreshed.headSha,
                    baseSha: refreshed.baseSha ?? "",
                    reviewConfigId: refreshed.reviewConfigId ?? repository.reviewConfigId ?? "",
                    requestAuthority: "assignment",
                    requestEpoch: revalidated.requestEpoch,
                    ...(refreshed.ciFingerprint === undefined ? {} : { ciFingerprint: refreshed.ciFingerprint }),
                    status: refreshed.status,
                    ...(refreshed.running === undefined ? {} : { running: refreshed.running }),
                    ...(refreshed.sourceUrl === undefined ? {} : { sourceUrl: refreshed.sourceUrl }),
                    observedDescriptionDigest: refreshed.observedDescriptionDigest ?? "",
                    projectionDigest: refreshed.projectionDigest ?? "",
                    ...(refreshed.intentProjection === undefined ? {} : { projection: refreshed.intentProjection }),
                  });
                  if (outcome.outcome !== "unchanged")
                    for (const jobId of runningAutomatic) runtime.abortReviewJob?.(jobId, "PR description changed");
                  repositories.appendAudit(
                    refreshed.repositoryId,
                    "review.description_edit_admission",
                    `${refreshed.pullRequestNumber}:${refreshed.headSha}`,
                    { outcome: outcome.outcome },
                  );
                }
              }
            } else {
              const invalidate =
                action === "closed" || action === "review_request_removed" || action === "converted_to_draft";
              const observation =
                invalidate && refreshed === undefined
                  ? { ...pending, status: "CANCELLED" as const }
                  : invalidate && refreshed !== undefined
                    ? { ...refreshed, status: "CANCELLED" as const }
                    : refreshed;
              if (observation) {
                if (
                  observation.repositoryId !== pending.repositoryId ||
                  observation.pullRequestNumber !== pending.pullRequestNumber ||
                  observation.headSha !== pending.headSha
                )
                  throw new Error("CI refresh did not return the webhook pull request's exact head");
                const requestAt = repositories
                  .listOpenReviewRequests(repository.id)
                  .find(
                    (request) =>
                      request.pullRequestNumber === pending.pullRequestNumber &&
                      request.headSha.toLowerCase() === pending.headSha.toLowerCase(),
                  )?.requestedAt;
                const effective =
                  observation.reviewRequestAt !== undefined || requestAt === undefined
                    ? observation
                    : { ...observation, reviewRequestAt: requestAt };
                const revokedJobs =
                  requiresPassedCi(repository) && (effective.status !== "PASSED" || effective.running)
                    ? repositories.runningReviewJobIds(
                        effective.repositoryId,
                        effective.pullRequestNumber,
                        effective.headSha,
                      )
                    : [];
                if (effective.status === "CANCELLED") {
                  if (requiresPassedCi(repository)) processCiObservation(repositories, effective);
                  else
                    repositories.recordCiSnapshot(
                      effective.repositoryId,
                      effective.pullRequestNumber,
                      effective.headSha,
                      effective.status,
                    );
                } else if (effective.status === "PASSED" && !effective.running) {
                  if (dispatchPassedReview) await dispatchPassedReview(effective);
                  else
                    repositories.recordCiSnapshot(
                      effective.repositoryId,
                      effective.pullRequestNumber,
                      effective.headSha,
                      effective.status,
                    );
                } else processCiObservation(repositories, effective);
                for (const jobId of revokedJobs) runtime.abortReviewJob?.(jobId, "CI is no longer valid for this head");
                if (effective.status === "FAILED" && !effective.running) await runtime.publishCiFailure?.(effective);
                repositories.appendAudit(
                  effective.repositoryId,
                  "ci.refreshed",
                  `${effective.pullRequestNumber}:${effective.headSha}`,
                  { status: effective.status },
                );
              }
            }
            await new Promise<void>((resolve) => setImmediate(resolve));
          }
        }
        const review = interpretGitHubPullRequestReviewEvent(configured, webhook);
        const reviewSnapshot = completedReviewWebhookSnapshot(configured, webhook, undefined, runtime.githubLogin);
        const reviewRepository =
          reviewSnapshot === undefined ? undefined : repositories.getEnabledRepository(reviewSnapshot.repositoryId);
        if (
          reviewSnapshot &&
          reviewRepository &&
          reviewRepository.useWebhook === true &&
          webhookMatchesRepositoryHost(webhook, reviewRepository.githubHost)
        ) {
          repositories.recordCompletedReviewSnapshot(reviewSnapshot);
          repositories.recordDiscoveryHealth(reviewSnapshot.repositoryId, "completed_reviews", "success");
        } else if (review) {
          // The HTTP ingress dispatcher owns every requeue; lifecycle only
          // persists observation/reconciliation state.
        }
        const check =
          webhook.event === "check_suite"
            ? interpretGitHubCheckSuiteEvent(configured, webhook)
            : webhook.event === "check_run"
              ? interpretGitHubCheckRunEvent(configured, webhook)
              : undefined;
        if (check) {
          const repository = repositories.getEnabledRepository(check.repositoryId);
          const hostMatches = repository !== undefined && webhookMatchesRepositoryHost(webhook, repository.githubHost);
          const known =
            hostMatches &&
            [
              ...repositories.listPendingCiObservations(),
              ...repositories.listOpenCompletedReviewSnapshots().map((snapshot) => ({
                repositoryId: snapshot.repositoryId,
                pullRequestNumber: snapshot.pullRequestNumber,
                headSha: snapshot.headSha,
              })),
            ].some(
              (candidate) =>
                candidate.repositoryId === check.repositoryId &&
                candidate.headSha.toLowerCase() === check.headSha.toLowerCase(),
            );
          if (repository?.useWebhook === true && known) {
            const state = webhookRefreshStates.get(runtime as object) ?? {
              pending: new Map(),
              timers: new Map(),
              stopped: false,
            };
            webhookRefreshStates.set(runtime as object, state);
            const key = `${repository.id}:${check.headSha.toLowerCase()}`;
            const existing = state.pending.get(key);
            const candidate = repositories
              .listPendingCiObservations()
              .find(
                (entry) =>
                  entry.repositoryId === repository.id && entry.headSha.toLowerCase() === check.headSha.toLowerCase(),
              );
            if (!existing && candidate) {
              if (state.pending.size >= 256) {
                const oldest = state.pending.keys().next().value as string | undefined;
                if (oldest !== undefined) {
                  const oldTimer = state.timers.get(oldest);
                  if (oldTimer !== undefined) clearTimeout(oldTimer);
                  state.timers.delete(oldest);
                  state.pending.delete(oldest);
                }
              }
              state.pending.set(key, {
                repository: policyRepository(repository),
                pullRequestNumber: candidate.pullRequestNumber,
                headSha: check.headSha,
              });
              const timer = setTimeout(() => {
                if (state.stopped) return;
                state.timers.delete(key);
                const item = state.pending.get(key);
                state.pending.delete(key);
                if (!item) return;
                const liveBeforeRefresh = repositories.getEnabledRepository(item.repository.id);
                if (!liveBeforeRefresh || liveBeforeRefresh.useWebhook !== true) return;
                void runtime
                  .refreshCi(item.repository, item.pullRequestNumber, item.headSha)
                  .then(async (observation) => {
                    if (state.stopped) return;
                    const liveAfterRefresh = repositories.getEnabledRepository(item.repository.id);
                    if (!liveAfterRefresh || liveAfterRefresh.useWebhook !== true) return;
                    if (!observation) return;
                    if (
                      observation.repositoryId !== item.repository.id ||
                      observation.pullRequestNumber !== item.pullRequestNumber ||
                      observation.headSha.toLowerCase() !== item.headSha.toLowerCase()
                    )
                      throw new Error("CI refresh did not return the webhook check's exact head");
                    const requestAt = repositories
                      .listOpenReviewRequests(item.repository.id)
                      .find(
                        (request) =>
                          request.pullRequestNumber === item.pullRequestNumber &&
                          request.headSha.toLowerCase() === item.headSha.toLowerCase(),
                      )?.requestedAt;
                    const effective =
                      observation.reviewRequestAt !== undefined || requestAt === undefined
                        ? observation
                        : { ...observation, reviewRequestAt: requestAt };
                    if (effective.status === "PASSED" && !effective.running) {
                      if (dispatchPassedReview) await dispatchPassedReview(effective);
                      else
                        repositories.recordCiSnapshot(
                          effective.repositoryId,
                          effective.pullRequestNumber,
                          effective.headSha,
                          effective.status,
                          effective.sourceUrl,
                          effective.running,
                        );
                    } else processCiObservation(repositories, effective);
                  })
                  .catch((error) => {
                    if (!state.stopped) runtime.diagnose?.({ component: "webhook", error });
                  });
              }, runtime.webhookDebounceMs ?? 10_000);
              state.timers.set(key, timer);
            }
          }
        }
        if (
          webhook.event === "pull_request" ||
          webhook.event === "pull_request_review" ||
          webhook.event === "check_run" ||
          webhook.event === "check_suite"
        ) {
          runtime.metrics?.webhookEvent(webhook.event, pending || reviewSnapshot || check ? "accepted" : "ignored");
        }
        assertClaim();
        repositories.markWebhookProcessed(webhook.deliveryId, claimToken);
      },
    );
  } catch (error) {
    if (!(error instanceof WebhookClaimLostError))
      repositories.releaseWebhookDeliveryClaim(webhook.deliveryId, claimToken);
    const classified = classifyGhError(error);
    if (classified) {
      runtime.metrics?.githubRateLimit(classified.kind);
      runtime.metrics?.webhookEvent(
        webhook.event as "pull_request" | "pull_request_review" | "check_run" | "check_suite",
        "failure",
      );
    }
    runtime.diagnose?.({ component: "webhook", error });
    throw error;
  }
}
