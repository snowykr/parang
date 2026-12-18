import { type RepositoryConfig, requiresPassedCi } from "../../config/types.js";
import { sha256Hex } from "../../contracts/canonical.js";
import { isGhNotFound } from "../../github-user/gh-gateway-repository.js";
import {
  COHERENT_PULL_REQUEST_OBSERVATION_FAILURES,
  CoherentPullRequestObservationError,
  coherentPullRequestDiagnosticOf,
  type PullRequestIntentProjectionV1,
} from "../../github-user/pr-intent.js";
import { classifyGhError, isTransientGhError, type RateLimitGate } from "../../github-user/rate-limit.js";
import type { VerifiedGitHubWebhook } from "../../github-user/webhooks.js";
import type { ReviewIngressDispatcher } from "../../ingress/dispatch.js";
import { durableGitHubTargets, githubWebhookReviewIntent } from "../../ingress/github.js";
import { StructuredLogger } from "../../observability/logger.js";
import type { ControlPlaneMetrics } from "../../observability/metrics.js";
import type {
  PolicyRelaxationCandidate,
  PolicyRelaxationWakeup,
  Repositories,
  RepositoryInput,
  ReviewJob,
} from "../../storage/repositories.js";
import {
  type CompletedReviewObservation,
  makeDescriptionSnapshotKey,
  type PendingCiObservation,
  WAITING_MERGEABILITY_POLL_CYCLE_SIZE,
  WAITING_MERGEABILITY_POLL_INTERVAL_MS,
  type WaitingMergeabilityAuthority,
  waitingMergeabilityLifetimeMs,
} from "../../storage/repository-types.js";
import { type DiscoveryHealthComponent, REVIEW_REQUEST_RECONCILIATION_LIMIT } from "../../storage/repository-work.js";
import {
  type CiObservation,
  captureWaitingMergeability,
  ciProofMetadata,
  failedCheckNames,
  isPrOnlyCiObservation,
  persistCiObservationSnapshot,
  persistWaitingMergeability,
  processCiObservation,
} from "../../workers/ci-gate.js";
import type { PullRequestNoticeUndecided } from "../../workers/pull-request-notice.js";
import { policyRepository } from "../repository-api.js";
import { WebhookClaimLostError, webhookMatchesRepositoryHost, withWebhookClaimHeartbeat } from "./webhook-lease.js";
export type DaemonDiagnosticOperation = "discovery" | "refresh";
export type DaemonDiagnosticPhase = "initial_head" | "reread";
export interface DaemonDiagnostic {
  readonly component: "webhook" | "reconciliation" | "review-worker" | "outbox" | "cleanup" | "control-service";
  readonly error: unknown;
  readonly operation?: DaemonDiagnosticOperation;
  readonly repositoryId?: string;
  readonly pullRequestNumber?: number;
  readonly phase?: DaemonDiagnosticPhase;
  readonly reason?: string;
  readonly expectedHeadPrefix?: string;
  readonly observedHeadPrefix?: string;
  readonly correlationKey?: string;
}
type DiagnosticContext = Partial<Omit<DaemonDiagnostic, "component" | "error">> & { readonly coherent?: boolean };
const diagnosticShaPrefix = /^[a-f0-9]{12}$/;
const diagnosticCorrelationKey = /^[A-Za-z0-9:._-]{1,64}$/;
const diagnosticReason = /^[a-z0-9_]{1,64}$/;
const coherentFailureReasons = new Set<string>(COHERENT_PULL_REQUEST_OBSERVATION_FAILURES);

function coherentDiagnosticFields(error: unknown): DiagnosticContext | undefined {
  const typed = error instanceof CoherentPullRequestObservationError ? error : undefined;
  const diagnostic = coherentPullRequestDiagnosticOf(error);
  if (diagnostic === undefined) return undefined;
  const reason =
    typed?.kind ??
    (diagnostic.reason !== undefined && coherentFailureReasons.has(diagnostic.reason) ? diagnostic.reason : undefined);
  if (reason === undefined) return undefined;
  const fields: {
    reason: string;
    phase: DaemonDiagnosticPhase;
    pullRequestNumber?: number;
    expectedHeadPrefix?: string;
    observedHeadPrefix?: string;
    correlationKey?: string;
    coherent: true;
  } = {
    reason,
    phase: reason === "expected_head_mismatch" ? "initial_head" : "reread",
    coherent: true,
  };
  if (diagnostic.phase === "initial_head" || diagnostic.phase === "reread") fields.phase = diagnostic.phase;
  if (
    typeof diagnostic.pullRequestNumber === "number" &&
    Number.isSafeInteger(diagnostic.pullRequestNumber) &&
    diagnostic.pullRequestNumber > 0
  )
    fields.pullRequestNumber = diagnostic.pullRequestNumber;
  if (diagnostic.expectedHeadPrefix !== undefined && diagnosticShaPrefix.test(diagnostic.expectedHeadPrefix))
    fields.expectedHeadPrefix = diagnostic.expectedHeadPrefix;
  if (diagnostic.observedHeadPrefix !== undefined && diagnosticShaPrefix.test(diagnostic.observedHeadPrefix))
    fields.observedHeadPrefix = diagnostic.observedHeadPrefix;
  if (diagnostic.correlationKey !== undefined && diagnosticCorrelationKey.test(diagnostic.correlationKey))
    fields.correlationKey = diagnostic.correlationKey;
  return fields;
}

function failureReason(error: unknown): string {
  if (error instanceof CoherentPullRequestObservationError) return error.kind;
  const coherent = coherentDiagnosticFields(error);
  if (coherent?.reason !== undefined) return coherent.reason;
  if (classifyGhError(error)) return "rate_limited";
  if (isTransientGhError(error)) return "transient";
  if (isGhNotFound(error)) return "not_found";
  return "error";
}
/** One lifecycle discovery read of a repository; see `ControlPlaneRuntime.discoverOpenPullRequests`. */
export interface DiscoveryPass {
  readonly full: boolean;
  readonly previous?: ReadonlyMap<number, string>;
  readonly unchanged: Set<string>;
  readonly listing: Map<number, string>;
  /** Pull requests whose read gave another head or base than the listing did. */
  readonly moved: Set<number>;
}
export interface AutomaticReviewEligibility {
  readonly requested: boolean;
  readonly requestEpoch: string;
  readonly requestAuthority?: "assignment" | "auto_self";
  readonly autoSelfReviewUserId?: string;
  readonly autoSelfReviewHost?: string;
  readonly deferredCoverage?: Parameters<Repositories["recordCompletedReviewSnapshot"]>[0];
}

/** An admitted head retains its authority even when scheduling visibility changes. */
export function withReviewAdmissionAuthority(
  repositories: Repositories,
  observation: CiObservation,
  pending?: Partial<CiObservation> & { readonly requestedAt?: string },
): CiObservation {
  const admitted = activeAdmittedReviewJob(
    repositories,
    observation.repositoryId,
    observation.pullRequestNumber,
    observation.headSha,
  );
  const projection = repositories
    .listOpenReviewRequests(observation.repositoryId)
    .find(
      (request) =>
        request.pullRequestNumber === observation.pullRequestNumber &&
        request.headSha.toLowerCase() === observation.headSha.toLowerCase(),
    );
  const requestAuthority =
    admitted?.requestAuthority ??
    observation.requestAuthority ??
    pending?.requestAuthority ??
    projection?.requestAuthority;
  const requestEpoch =
    admitted?.requestEpoch ??
    observation.requestEpoch ??
    pending?.requestEpoch ??
    observation.reviewRequestAt ??
    pending?.reviewRequestAt ??
    projection?.requestEpoch ??
    pending?.requestedAt ??
    projection?.requestedAt ??
    admitted?.requestedAt;
  const principal = [observation, pending, projection].find(
    (source) =>
      source?.requestAuthority === "auto_self" &&
      source.requestEpoch === requestEpoch &&
      source.autoSelfReviewUserId !== undefined &&
      source.autoSelfReviewHost !== undefined,
  );
  const { autoSelfReviewUserId: _userId, autoSelfReviewHost: _host, ...captured } = observation;
  return {
    ...captured,
    ...(requestAuthority === undefined ? {} : { requestAuthority }),
    ...(requestEpoch === undefined ? {} : { requestEpoch }),
    ...(observation.reviewRequestAt !== undefined || projection?.requestedAt === undefined
      ? {}
      : { reviewRequestAt: projection.requestedAt }),
    ...(requestAuthority !== "auto_self" || principal?.autoSelfReviewUserId === undefined
      ? {}
      : { autoSelfReviewUserId: principal.autoSelfReviewUserId }),
    ...(requestAuthority !== "auto_self" || principal?.autoSelfReviewHost === undefined
      ? {}
      : { autoSelfReviewHost: principal.autoSelfReviewHost }),
  };
}

/** Returns durable live work for one exact head, independent of request visibility. */
function activeAdmittedReviewJob(
  repositories: Repositories,
  repositoryId: string,
  pullRequestNumber: number,
  headSha: string,
): ReviewJob | undefined {
  return repositories.getActiveReviewJobForHead(repositoryId, pullRequestNumber, headSha);
}

/** Reconciliation cadences an unchanged failed head with nothing running stays out of the CI window. */
export const UNCHANGED_FAILED_CI_BACKOFF_CADENCES = 5;

/** How often the durable policy-relaxation wakeup worker polls its table. */
const POLICY_RELAXATION_POLL_INTERVAL_MS = 250;
/** At most this many repositories are revalidated concurrently. */
const POLICY_RELAXATION_REPOSITORY_CONCURRENCY = 4;
/** Bounded candidate batch per repository pass. */
const POLICY_RELAXATION_CANDIDATE_BATCH = 4;
const POLICY_RELAXATION_RETRY_DELAY_MS = 1_000;
const POLICY_RELAXATION_MAX_RETRY_DELAY_MS = 30_000;

/**
 * How a CI read may use what earlier reads learned. Only the lifecycle's routine
 * passes set `reuseNegativeCheckDiagnostics`; an operator's Refresh, a webhook,
 * a review request or retry, and every admission fence read fresh.
 */
export interface CiReadOptions {
  /** Failed check runs already read in full without a needs-human marker are not read again. */
  readonly reuseNegativeCheckDiagnostics?: boolean;
  /**
   * How long the display observation this read commits (a conflict or its absence)
   * stays current: `waitingMergeabilityLifetimeMs` of the daemon's cadence. A read
   * without it leaves the fixed ceiling.
   */
  readonly waitingMergeabilityLifetimeMs?: number;
  /** Buffer webhook observations until its original delivery claim is fenced. */
  readonly readOnly?: boolean;
  /** Buffer effects until the caller's delivery authority is transactionally verified. */
  readonly deferEffect?: (effect: () => void) => void;
  readonly deferFailureEffect?: (effect: () => void) => void;
  /** Buffer authenticated head observations independently of admission effects. */
  readonly deferHeadEffect?: (effect: () => void) => void;
  /** Report a coherent rejection that a batch isolates without changing its result or health. */
  readonly reportCoherentDiagnostic?: (repositoryId: string, error: unknown) => void;
}

/** What the control-plane lifecycle uses; review execution has its own `ReviewWorkerRuntime`. */
export interface ControlPlaneRuntime {
  readonly refreshCi: (
    repository: RepositoryConfig,
    pullRequestNumber: number,
    headSha: string,
    allowDraft?: boolean,
    read?: CiReadOptions,
  ) => Promise<CiObservation | undefined>;
  readonly refreshCiBatch?: (
    repository: RepositoryConfig,
    pending: readonly { readonly pullRequestNumber: number; readonly headSha: string }[],
    read?: CiReadOptions,
  ) => Promise<ReadonlyMap<string, CiObservation | undefined>>;
  /** Display-only authenticated read using the independent pre-I/O CAS. */
  readonly refreshWaitingMergeability?: (
    repository: RepositoryConfig,
    authority: WaitingMergeabilityAuthority,
    /** As `CiReadOptions.waitingMergeabilityLifetimeMs`. */
    lifetimeMs?: number,
  ) => Promise<void>;
  readonly diagnose?: (diagnostic: DaemonDiagnostic) => void;
  readonly reconciliationIntervalMs?: number;
  readonly webhookClaimLeaseMs?: number;
  readonly webhookHeartbeatIntervalMs?: number;
  /**
   * Authenticated startup and periodic discovery of currently open GitHub pull requests.
   * The lifecycle passes `pass` with the listing it last applied for this repository as
   * `previous`. On a light pass (`full: false`), listed requests that match `previous`
   * are not read again: their `number:headSha` keys are added to `unchanged` and only
   * freshly validated requests are returned. The listing just read is written to
   * `listing`; the lifecycle keeps it as the next `previous` only once it has applied
   * the result. An open pull request whose read gave another head or base than the
   * listing did is neither returned nor known to be gone: its number is added to
   * `moved`, the lifecycle leaves its request as stored, and its listing entry is left
   * out so that the next pass reads it again.
   */
  readonly discoverOpenPullRequests?: (
    repository: RepositoryConfig,
    pass?: DiscoveryPass,
    deferEffect?: (effect: () => void) => void,
  ) => Promise<readonly CiObservation[]>;
  /**
   * Resolves an explicitly requested PR from one authenticated coherent PR/CI/description observation;
   * `{ closed: true }` when it is closed or merged.
   */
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
    | { readonly closed: true }
    | undefined
  >;
  /** Authenticated startup and periodic projection of currently resolved reviews. */
  readonly discoverCompletedReviews?: (
    repository: RepositoryConfig,
    scope?: "all" | "terminal_candidates",
    beginRead?: (pullRequestNumber: number) => void,
    retainEvidence?: (
      number: number,
      submittedAt: string | undefined,
      coverage: CompletedReviewObservation | undefined,
    ) => void,
  ) => Promise<readonly CompletedReviewObservation[]>;
  /** Bounded read-only recovery of durably fenced publication attempts. */
  readonly reconcilePublications?: () => Promise<void>;
  /** One bounded notice pass, tracked and cancelled with control reconciliation. */
  readonly processCheckoutPolicyNotices?: (signal: AbortSignal) => Promise<void>;
  /**
   * One bounded pass of CI-failed and merge-conflict PR comments over committed state; idle
   * passes call no GitHub API. `passStartedAt` is when the pass that calls it began: a merge
   * conflict is written about only from a read made in that pass.
   */
  readonly processPullRequestNotices?: (
    signal: AbortSignal,
    passStartedAt: string,
    /** What this pass did not decide: the notice pass leaves it alone. */
    undecided: PullRequestNoticeUndecided,
  ) => Promise<void>;
  /**
   * The pull requests whose merge-conflict comment, or a new entry of it, waits for a read of
   * the head's checks made in the pass that began at `passStartedAt`; at most as many as a
   * pass writes. Empty while no comment can be written.
   */
  readonly conflictNoticesAwaitingRead?: (
    passStartedAt: string,
  ) => readonly Pick<PendingCiObservation, "repositoryId" | "pullRequestNumber">[];
  /** Fresh authenticated assignment or self-authority for this exact head. */
  readonly automaticReviewEligibility?: (
    repository: RepositoryConfig,
    pullRequestNumber: number,
    headSha: string,
    baseSha?: string,
    options?: {
      readonly deferCoverage?: boolean;
      readonly deferEffect?: (effect: () => void) => void;
      readonly deferFailureEffect?: (effect: () => void) => void;
      readonly deferHeadEffect?: (effect: () => void) => void;
    },
  ) => Promise<AutomaticReviewEligibility>;
  /** Recheck an ambiguous closure after a concurrent review and dismissal. */
  readonly confirmPullRequestClosure?: (
    repository: RepositoryConfig,
    pullRequestNumber: number,
    headSha: string,
  ) => Promise<boolean>;
  /** Reconciles controller work and worktrees after GitHub reports a closed PR. */
  readonly reconcileClosedPullRequest?: (
    repository: RepositoryConfig,
    pullRequestNumber: number,
    status: "MERGED" | "STALE",
    headSha: string,
  ) => Promise<void>;
  /** Optional bounded-label telemetry for daemon control-plane events. */
  readonly metrics?: ControlPlaneMetrics;
  readonly logger?: StructuredLogger;
  readonly githubLogin?: string;
  readonly rateLimitGate?: RateLimitGate;
  readonly webhookDebounceMs?: number;
}

interface WebhookRefreshState {
  readonly pending: Map<
    string,
    {
      readonly repository: RepositoryConfig;
      readonly pullRequestNumber: number;
      readonly headSha: string;
      readonly managementRevision: number | undefined;
    }
  >;
  readonly timers: Map<string, ReturnType<typeof setTimeout>>;
  stopped: boolean;
}
const webhookRefreshStates = new WeakMap<object, WebhookRefreshState>();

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
  if (action === "review_requested" || action === "review_request_removed") {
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
export function startDaemonLifecycle<Runtime extends ControlPlaneRuntime>(
  repositories: Repositories,
  runtime: Runtime,
  dispatchPassedReview?: (observation: CiObservation, guard?: (apply: () => void) => void) => Promise<void>,
): DaemonLifecycleStop & { readonly refresh: () => Promise<void> } {
  const retainedWebhookState = webhookRefreshStates.get(runtime as object);
  if (retainedWebhookState !== undefined) retainedWebhookState.stopped = false;
  let stopped = false;
  const noticeAborter = new AbortController();
  let periodicReconciliation = false;
  let refreshingCi = false;
  let discovering = false;
  let refreshingCompleted = false;
  // Every pass lists review requests; every 4th pass re-validates all of them.
  let discoveryPass = 0;
  // The review-request listing of each repository as last applied by discovery.
  const appliedListings = new Map<
    string,
    { readonly revision: number | undefined; readonly listing: ReadonlyMap<number, string> }
  >();
  // Repositories whose CI read failed in their last discovery: the pending-CI pass does not clear that error.
  const discoveryCiFailures = new Set<string>();
  let lastCompletedRefreshAt = 0;
  const reconciliationCadenceMs = runtime.reconciliationIntervalMs ?? WAITING_MERGEABILITY_POLL_INTERVAL_MS;
  // Stamped on every display observation a pass commits: a conflict stays on its card
  // until the passes of one polling cycle have had their turn to read it again.
  const displayLifetimeMs = waitingMergeabilityLifetimeMs(reconciliationCadenceMs);
  const displayedThisPass = new Set<string>();
  // What this pass's discovery decided, for the PR notice pass: the repositories whose review
  // requests it read and stored, and the pull requests among them, as `repositoryId:number`,
  // whose request it left as stored (see `DiscoveryPass.moved`).
  const storedThisPass = new Set<string>();
  const movedThisPass = new Set<string>();
  /**
   * What the PR notice pass leaves alone. A repository this pass did not read and store counts
   * whatever kept the pass from it: what is stored about its pull requests is of an earlier pass.
   * A runtime that discovers nothing has only what its webhooks stored, and holds nothing back.
   */
  const undecidedThisPass = (): PullRequestNoticeUndecided => ({
    repositories: new Set(
      runtime.discoverOpenPullRequests === undefined
        ? []
        : repositories
            .listEnabledRepositories()
            .map(({ id }) => id)
            .filter((id) => !storedThisPass.has(id)),
    ),
    pullRequests: new Set(movedThisPass),
  });
  /**
   * Starts a pass. Nothing is carried over from the pass before: a head is shown, and a
   * merge conflict written about, only from what this pass reads from here on.
   */
  const passCoherentDiagnosticKeys = new Set<string>();
  const beginPass = (): string => {
    displayedThisPass.clear();
    storedThisPass.clear();
    movedThisPass.clear();
    passCoherentDiagnosticKeys.clear();
    return new Date().toISOString();
  };

  const isSqliteBusy = (error: unknown): boolean =>
    error instanceof Error &&
    (/\bSQLITE_BUSY(?:_\w+)?\b/.test(String((error as Error & { code?: string }).code)) ||
      /database is locked/i.test(error.message));
  const MAX_COALESCED_DIAGNOSTICS_PER_PR = 64;
  const MAX_COALESCED_DIAGNOSTICS_PER_BUCKET = 256;
  const coalescedCoherentDiagnostics = new Map<string, Set<string>>();
  const boundedCoalescedBucket = (bucketKey: string, identity: string, prPrefix: string): void => {
    let bucket = coalescedCoherentDiagnostics.get(bucketKey);
    if (bucket === undefined) {
      bucket = new Set<string>();
      coalescedCoherentDiagnostics.set(bucketKey, bucket);
    }
    if (bucket.has(identity)) return;
    let samePullRequest = 0;
    for (const key of bucket) if (key.startsWith(prPrefix)) samePullRequest += 1;
    while (samePullRequest >= MAX_COALESCED_DIAGNOSTICS_PER_PR) {
      const oldest = [...bucket].find((key) => key.startsWith(prPrefix));
      if (oldest === undefined) break;
      bucket.delete(oldest);
      samePullRequest -= 1;
    }
    while (bucket.size >= MAX_COALESCED_DIAGNOSTICS_PER_BUCKET) {
      const oldest = bucket.values().next().value;
      if (oldest === undefined) break;
      bucket.delete(oldest);
    }
    bucket.add(identity);
  };
  const resetCoherentDiagnostics = (
    operation: DaemonDiagnosticOperation,
    repositoryId: string,
    pullRequestNumber?: number,
  ): void => {
    const bucketKey = `${operation}\u0000${repositoryId}`;
    if (pullRequestNumber === undefined) {
      coalescedCoherentDiagnostics.delete(bucketKey);
      return;
    }
    const bucket = coalescedCoherentDiagnostics.get(bucketKey);
    if (bucket === undefined) return;
    const prefix = `${repositoryId.slice(0, 128)}\u0000${pullRequestNumber}\u0000`;
    for (const key of bucket) if (key.startsWith(prefix)) bucket.delete(key);
    if (bucket.size === 0) coalescedCoherentDiagnostics.delete(bucketKey);
  };
  const diagnose = (
    component: DaemonDiagnostic["component"],
    error: unknown,
    context: DiagnosticContext = {},
  ): void => {
    if (
      stopped &&
      /database (?:has )?closed|closed database/i.test(error instanceof Error ? error.message : String(error))
    )
      return;
    let finalError = error;
    let reason = context.reason ?? failureReason(error);
    if (isSqliteBusy(error)) {
      // Re-observe on the next turn, not by replaying partially applied writes.
      discoveryPass = 0;
      lastCompletedRefreshAt = 0;
      finalError = new Error("SQLite busy: durable observation update failed; re-observe next turn", { cause: error });
      reason = "sqlite_busy";
    }
    const fields: {
      component: DaemonDiagnostic["component"];
      error: unknown;
      operation?: DaemonDiagnosticOperation;
      repositoryId?: string;
      pullRequestNumber?: number;
      phase?: DaemonDiagnosticPhase;
      reason?: string;
      expectedHeadPrefix?: string;
      observedHeadPrefix?: string;
      correlationKey?: string;
    } = { component, error: finalError };
    if (context.operation === "discovery" || context.operation === "refresh") fields.operation = context.operation;
    if (typeof context.repositoryId === "string" && context.repositoryId.length > 0)
      fields.repositoryId = context.repositoryId.slice(0, 128);
    if (
      typeof context.pullRequestNumber === "number" &&
      Number.isSafeInteger(context.pullRequestNumber) &&
      context.pullRequestNumber > 0
    )
      fields.pullRequestNumber = context.pullRequestNumber;
    if (context.phase === "initial_head" || context.phase === "reread") fields.phase = context.phase;
    if (diagnosticReason.test(reason)) fields.reason = reason;
    if (context.expectedHeadPrefix !== undefined && diagnosticShaPrefix.test(context.expectedHeadPrefix))
      fields.expectedHeadPrefix = context.expectedHeadPrefix;
    if (context.observedHeadPrefix !== undefined && diagnosticShaPrefix.test(context.observedHeadPrefix))
      fields.observedHeadPrefix = context.observedHeadPrefix;
    if (context.correlationKey !== undefined && diagnosticCorrelationKey.test(context.correlationKey))
      fields.correlationKey = context.correlationKey;
    if (context.coherent === true && coherentFailureReasons.has(fields.reason ?? "")) {
      const identity = `${fields.repositoryId ?? ""}\u0000${fields.pullRequestNumber ?? ""}\u0000${fields.phase ?? ""}\u0000${fields.reason ?? ""}\u0000${fields.expectedHeadPrefix ?? ""}\u0000${fields.observedHeadPrefix ?? ""}`;
      if (passCoherentDiagnosticKeys.has(identity)) return;
      passCoherentDiagnosticKeys.add(identity);
      const bucketKey = `${fields.operation ?? ""}\u0000${fields.repositoryId ?? ""}`;
      const existing = coalescedCoherentDiagnostics.get(bucketKey);
      if (existing?.has(identity)) return;
      const prPrefix = `${fields.repositoryId ?? ""}\u0000${fields.pullRequestNumber ?? ""}\u0000`;
      boundedCoalescedBucket(bucketKey, identity, prPrefix);
    }
    if (runtime.diagnose) runtime.diagnose(fields);
    else (runtime.logger ?? new StructuredLogger()).error("daemon worker failed", { ...fields });
  };
  const diagnoseRefreshCoherent = (repositoryId: string, error: unknown): void => {
    const coherent = coherentDiagnosticFields(error);
    diagnose("reconciliation", error, {
      operation: "refresh",
      repositoryId,
      ...(coherent ?? { reason: failureReason(error) }),
    });
  };
  const supersededPendingHead = (
    repositoryId: string,
    pullRequestNumber: number,
    headSha: string,
    error: unknown,
  ): boolean =>
    error instanceof CoherentPullRequestObservationError &&
    error.kind === "expected_head_mismatch" &&
    repositories
      .listOpenReviewRequests(repositoryId)
      .some(
        (request) =>
          request.pullRequestNumber === pullRequestNumber && request.headSha.toLowerCase() !== headSha.toLowerCase(),
      );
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
  const observeIndependently = async (observe: () => Promise<void>): Promise<void> => {
    if (stopped) return;
    try {
      await observe();
    } catch (error) {
      // A failed health write must not prevent the next independent remote read.
      diagnose("reconciliation", error);
    }
  };
  // A failure of one repository is recorded as its health and the pass goes on with the next
  // one. A rate limit, a busy database or a stop ends the whole pass: rethrown to its caller.
  const repositoryFailed = (
    repositoryId: string,
    component: DiscoveryHealthComponent,
    error: unknown,
    operation: DaemonDiagnosticOperation,
  ): void => {
    if (stopped || isSqliteBusy(error) || classifyGhError(error)) throw error;
    repositories.recordDiscoveryHealth(
      repositoryId,
      component,
      isGhNotFound(error) ? "not_found" : isTransientGhError(error) ? "transient" : "error",
    );
    const coherent = coherentDiagnosticFields(error);
    diagnose(
      "reconciliation",
      new Error(`Repository ${repositoryId}: ${error instanceof Error ? error.message : String(error)}`, {
        cause: error,
      }),
      {
        operation,
        repositoryId,
        ...(coherent ?? { reason: failureReason(error) }),
      },
    );
  };
  // An operator's Refresh (`fresh`) reads every failed check run again.
  const discoverOpenPullRequests = async (refreshedExactHeads = new Set<string>(), fresh = false): Promise<void> => {
    if (stopped || discovering || !runtime.discoverOpenPullRequests || runtime.rateLimitGate?.isBlocked()) return;
    const full = discoveryPass % WAITING_MERGEABILITY_POLL_CYCLE_SIZE === 0;
    discoveryPass += 1;
    discovering = true;
    let failedRepositoryId: string | undefined;
    try {
      for (const stored of repositories.listEnabledRepositories()) {
        if (stopped || runtime.rateLimitGate?.isBlocked()) break;
        if (stored.managed === false) continue;
        const managementCurrent = () => {
          const current = repositories.getRepository(stored.id);
          return (
            current !== undefined &&
            current.managed !== false &&
            current.managementRevision === stored.managementRevision
          );
        };
        // Which read a failure belongs to: the request listing, then the CI of its heads.
        let reading: DiscoveryHealthComponent = "open_prs";
        try {
          const repository = policyRepository(stored);
          const unchanged = new Set<string>();
          const listing = new Map<number, string>();
          const moved = new Set<number>();
          // The listing may name a PR not yet projected; snapshot all generations
          // before the remote listing rather than sampling after its response.
          const assignmentGenerations = repositories.captureAssignmentMutationGenerations(repository.id);
          // A pass that fails before the end leaves no memory, so the next one reads every listed request.
          const applied = appliedListings.get(repository.id);
          const previous = applied?.revision === stored.managementRevision ? applied?.listing : undefined;
          appliedListings.delete(repository.id);
          const discovered = await runtime.discoverOpenPullRequests(repository, {
            full,
            ...(previous === undefined ? {} : { previous }),
            unchanged,
            listing,
            moved,
          });
          if (stopped) break;
          if (!managementCurrent()) continue;
          const unique = new Set<string>();
          const uniquePullRequests = new Set<number>();
          for (const pending of discovered) {
            const key = `${pending.repositoryId}:${pending.pullRequestNumber}:${pending.headSha.toLowerCase()}`;
            if (
              pending.repositoryId !== repository.id ||
              pending.status !== "PENDING" ||
              (pending.requestAuthority !== "assignment" && pending.requestAuthority !== "auto_self") ||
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
            repositories.withManagedRepositoryRevision(repository.id, stored.managementRevision!, () => {
              if (
                pending.requestAuthority === "assignment" &&
                repositories.captureAssignmentMutationGeneration(repository.id, pending.pullRequestNumber) !==
                  (assignmentGenerations.get(pending.pullRequestNumber) ?? 0)
              ) {
                moved.add(pending.pullRequestNumber);
                return;
              }
              repositories.upsertReviewRequest({
                repositoryId: pending.repositoryId,
                pullRequestNumber: pending.pullRequestNumber,
                headSha: pending.headSha,
                ...(pending.reviewRequestAt === undefined ? {} : { requestedAt: pending.reviewRequestAt }),
                ...(pending.requestEpoch === undefined ? {} : { requestEpoch: pending.requestEpoch }),
                requestAuthority: pending.requestAuthority as "assignment" | "auto_self",
                ...(pending.autoSelfReviewUserId === undefined
                  ? {}
                  : { autoSelfReviewUserId: pending.autoSelfReviewUserId }),
                ...(pending.autoSelfReviewHost === undefined ? {} : { autoSelfReviewHost: pending.autoSelfReviewHost }),
                source: "poll",
              });
            });
          }
          for (const current of repositories.listOpenReviewRequests(repository.id)) {
            // The listing and the read of this pull request were of two states: the next pass decides.
            if (moved.has(current.pullRequestNumber)) continue;
            if (
              !unique.has(`${current.repositoryId}:${current.pullRequestNumber}:${current.headSha.toLowerCase()}`) &&
              !unchanged.has(`${current.pullRequestNumber}:${current.headSha.toLowerCase()}`)
            )
              repositories.clearReviewRequest(
                repository.id,
                current.pullRequestNumber,
                "Review request is no longer active",
                current.headSha,
              );
          }
          // The stored requests are this pass's now, but for the pull requests it named as moved.
          storedThisPass.add(repository.id);
          for (const number of moved) movedThisPass.add(`${repository.id}:${number}`);
          // A request projection is durable before CI exists. Bootstrap the
          // bounded set of exact heads whose CI/job lifecycle is stale or
          // stranded so a fresh/reasserted request can advance without waiting
          // for another CI poller turn.
          repositories.recordDiscoveryHealth(repository.id, "open_prs", "success");
          reading = "ci";
          const bootstrapped = new Set<string>();
          let ciBootstrapSucceeded = false;
          // A light pass reads CI only for the requests it validated freshly (below).
          for (const request of full
            ? repositories.listReviewRequestsNeedingCi(repository.id, REVIEW_REQUEST_RECONCILIATION_LIMIT)
            : []) {
            if (stopped || !managementCurrent()) break;
            const key = `${request.pullRequestNumber}:${request.headSha.toLowerCase()}`;
            if (moved.has(request.pullRequestNumber)) continue;
            const assignmentMutationGeneration = assignmentGenerations.get(request.pullRequestNumber) ?? 0;
            if (
              request.requestAuthority === "assignment" &&
              repositories.captureAssignmentMutationGeneration(repository.id, request.pullRequestNumber) !==
                assignmentMutationGeneration
            ) {
              moved.add(request.pullRequestNumber);
              continue;
            }
            if (refreshedExactHeads.has(`${request.repositoryId}:${key}`)) continue;
            bootstrapped.add(key);
            refreshedExactHeads.add(`${request.repositoryId}:${key}`);
            let observation: CiObservation | undefined;
            try {
              observation = await runtime.refreshCi(repository, request.pullRequestNumber, request.headSha, false, {
                reuseNegativeCheckDiagnostics: !fresh,
                waitingMergeabilityLifetimeMs: displayLifetimeMs,
                reportCoherentDiagnostic: (repositoryId, error) => {
                  if (!managementCurrent()) return;
                  if (supersededPendingHead(repositoryId, request.pullRequestNumber, request.headSha, error)) return;
                  diagnoseRefreshCoherent(repositoryId, error);
                },
              });
            } catch (error) {
              if (coherentDiagnosticFields(error) === undefined) throw error;
              if (stopped || !managementCurrent()) break;
              if (!supersededPendingHead(request.repositoryId, request.pullRequestNumber, request.headSha, error))
                diagnoseRefreshCoherent(request.repositoryId, error);
              continue;
            }
            if (stopped || !managementCurrent()) break;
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
              { ...request, assignmentMutationGeneration },
              observation,
              stored.managementRevision,
            );
            if (!managementCurrent()) break;
            resetCoherentDiagnostics("refresh", request.repositoryId, request.pullRequestNumber);
          }
          if (!managementCurrent()) continue;
          if (ciBootstrapSucceeded) {
            discoveryCiFailures.delete(repository.id);
            repositories.recordDiscoveryHealth(repository.id, "ci", "success");
          }
          for (const pending of discovered) {
            if (stopped || !managementCurrent()) break;
            if (moved.has(pending.pullRequestNumber)) continue;
            if (bootstrapped.has(`${pending.pullRequestNumber}:${pending.headSha.toLowerCase()}`)) continue;
            const key = `${pending.repositoryId}:${pending.pullRequestNumber}:${pending.headSha.toLowerCase()}`;
            if (refreshedExactHeads.has(key)) continue;
            refreshedExactHeads.add(key);
            const assignmentMutationGeneration = assignmentGenerations.get(pending.pullRequestNumber) ?? 0;
            if (
              pending.requestAuthority === "assignment" &&
              repositories.captureAssignmentMutationGeneration(repository.id, pending.pullRequestNumber) !==
                assignmentMutationGeneration
            ) {
              moved.add(pending.pullRequestNumber);
              continue;
            }
            let observation: CiObservation | undefined;
            try {
              observation = await runtime.refreshCi(repository, pending.pullRequestNumber, pending.headSha, false, {
                reuseNegativeCheckDiagnostics: !fresh,
                waitingMergeabilityLifetimeMs: displayLifetimeMs,
                reportCoherentDiagnostic: (repositoryId, error) => {
                  if (!managementCurrent()) return;
                  if (supersededPendingHead(repositoryId, pending.pullRequestNumber, pending.headSha, error)) return;
                  diagnoseRefreshCoherent(repositoryId, error);
                },
              });
            } catch (error) {
              if (coherentDiagnosticFields(error) === undefined) throw error;
              if (stopped || !managementCurrent()) break;
              if (!supersededPendingHead(pending.repositoryId, pending.pullRequestNumber, pending.headSha, error))
                diagnoseRefreshCoherent(pending.repositoryId, error);
              continue;
            }
            if (stopped || !managementCurrent()) break;
            if (!observation) continue;
            if (
              observation.repositoryId !== pending.repositoryId ||
              observation.pullRequestNumber !== pending.pullRequestNumber ||
              observation.headSha.toLowerCase() !== pending.headSha.toLowerCase()
            )
              throw new Error("CI refresh did not return the discovered pull request's exact head");
            await applyCiObservation(
              repository,
              { ...pending, assignmentMutationGeneration },
              observation,
              stored.managementRevision,
            );
            if (!managementCurrent()) break;
            resetCoherentDiagnostics("refresh", pending.repositoryId, pending.pullRequestNumber);
          }
          if (!managementCurrent()) continue;
          appliedListings.set(repository.id, { revision: stored.managementRevision, listing });
          discoveryCiFailures.delete(repository.id);
          resetCoherentDiagnostics("discovery", repository.id);
          runtime.metrics?.api("discover_open", "success");
        } catch (error) {
          if (!managementCurrent() && coherentDiagnosticFields(error) !== undefined) continue;
          failedRepositoryId = stored.id;
          repositoryFailed(stored.id, reading, error, "discovery");
          if (reading === "ci") discoveryCiFailures.add(stored.id);
          runtime.metrics?.api("discover_open", "failure");
        }
      }
    } catch (error) {
      if (stopped) return;
      if (isSqliteBusy(error)) {
        runtime.metrics?.api("discover_open", "failure");
        diagnose("reconciliation", error, {
          operation: "discovery",
          ...(failedRepositoryId === undefined ? {} : { repositoryId: failedRepositoryId }),
          reason: "sqlite_busy",
        });
        return;
      }
      // A rate limit stops the pass for every repository; a full pass is retried in full next cadence.
      if (full) discoveryPass = 0;
      const kind = transientFailureKind(error);
      if (kind) recordRateMetric(error);
      for (const repository of repositories.listEnabledRepositories())
        repositories.recordDiscoveryHealth(repository.id, "open_prs", kind ?? "error");
      runtime.metrics?.api("discover_open", kind === "rate_limited" ? "rate_limited" : "failure");
      diagnose("reconciliation", error, {
        operation: "discovery",
        ...(failedRepositoryId === undefined ? {} : { repositoryId: failedRepositoryId }),
        reason: kind ?? failureReason(error),
      });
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
      readonly requestedAt?: string;
      readonly requestEpoch?: string;
      readonly requestAuthority?: "assignment" | "auto_self" | "manual";
      readonly autoSelfReviewUserId?: string;
      readonly autoSelfReviewHost?: string;
      readonly assignmentMutationGeneration?: number;
    },
    observation: CiObservation,
    managementRevision?: number,
  ): Promise<void> => {
    const current = repositories.getRepository(pending.repositoryId);
    if (
      !current ||
      current.managed === false ||
      (managementRevision !== undefined && current.managementRevision !== managementRevision)
    )
      return;
    if (
      observation.repositoryId !== pending.repositoryId ||
      observation.pullRequestNumber !== pending.pullRequestNumber ||
      observation.headSha.toLowerCase() !== pending.headSha.toLowerCase()
    )
      throw new Error("CI refresh did not return the pending pull request's exact head");
    const effective = withReviewAdmissionAuthority(repositories, observation, pending);
    const guard = (apply: () => void) => {
      const applyCurrent = () => {
        if (
          pending.requestAuthority === "assignment" &&
          pending.assignmentMutationGeneration !== undefined &&
          repositories.captureAssignmentMutationGeneration(pending.repositoryId, pending.pullRequestNumber) !==
            pending.assignmentMutationGeneration
        )
          return;
        apply();
      };
      if (managementRevision === undefined) repositories.withManagedRepository(pending.repositoryId, applyCurrent);
      else repositories.withManagedRepositoryRevision(pending.repositoryId, managementRevision, applyCurrent);
    };
    const ciPassed =
      requiresPassedCi(repository) &&
      requiresPassedCi(current) &&
      effective.status === "PASSED" &&
      !effective.running &&
      !isPrOnlyCiObservation(effective);
    if (ciPassed && dispatchPassedReview) {
      await dispatchPassedReview(effective, guard);
      if (stopped) return;
    } else
      guard(() => {
        if (ciPassed || (effective.status === "CANCELLED" && !requiresPassedCi(repository)))
          persistCiObservationSnapshot(repositories, effective);
        else processCiObservation(repositories, effective);
      });
    if (effective.waitingMergeability || effective.waitingMergeabilityObserved)
      displayedThisPass.add(`${pending.repositoryId}:${pending.pullRequestNumber}:${pending.headSha.toLowerCase()}`);
    runtime.metrics?.finalObservation(effective.status.toLowerCase() as "pending" | "passed" | "failed" | "cancelled");
  };
  // Switching automatic reviews off or removing a repository leaves admitted work
  // alone: CI of a head with a queued or running review is still refreshed and
  // recorded, so the claim decides on it as for a repository that is on. The
  // pending list already holds only such heads for those repositories.
  // Admission itself still requires the repository to be listed and on.
  const pendingCiRepository = (pending: PendingCiObservation) => {
    const repository = repositories.getRepository(pending.repositoryId);
    return repository?.managed === false ? undefined : repository;
  };
  // A queued review whose head has no CI observation under the current
  // review identity (a deploy with another review policy, or a setting change,
  // queued it again) is claimed only after one: it is read first, outside the
  // window of four, where requested heads come before a manual review of any
  // repository and could hold it back for as long as they stay requested. Only
  // heads with queued work are read; nothing new is discovered.
  //
  // A failed head with nothing running that its last read found unchanged is
  // left out of the window for UNCHANGED_FAILED_CI_BACKOFF_CADENCES cadences:
  // a re-run is then seen within that many cadences plus one, and at once
  // through a check webhook or an operator's Refresh.
  //
  // A merge-conflict comment is written only from a read made in the pass that
  // writes it, and the window alone would leave a head beyond its reach to the
  // full passes. So the heads that an earlier pass read as conflicting with
  // no checks, and has not written about, are read too, on top of the window:
  // at most as many as a pass writes, and none once nothing waits. They share
  // the repository's batch, and its fate when a read of it fails.
  const pendingCiHeads = (fresh: boolean, passStartedAt: string): readonly PendingCiObservation[] => {
    const heads = new Map<string, PendingCiObservation>();
    const key = (pending: PendingCiObservation) =>
      `${pending.repositoryId}:${pending.pullRequestNumber}:${pending.headSha.toLowerCase()}`;
    for (const pending of repositories.listQueuedHeadsAwaitingCurrentIdentityCi()) heads.set(key(pending), pending);
    const backoffCutoff = fresh
      ? undefined
      : new Date(Date.now() - UNCHANGED_FAILED_CI_BACKOFF_CADENCES * reconciliationCadenceMs).toISOString();
    for (const pending of repositories.listPendingCiObservations(4, true, backoffCutoff))
      heads.set(key(pending), pending);
    const awaited = runtime.conflictNoticesAwaitingRead?.(passStartedAt) ?? [];
    if (awaited.length > 0)
      for (const pending of repositories.listPendingCiObservations(awaited.length, true, undefined, awaited))
        heads.set(key(pending), pending);
    return [...heads.values()];
  };
  // After a read that stored nothing about the head: the runtime has already cleared what
  // its read said no longer holds, so a conflict still on the card is left to its stamp, unless
  // it was found against another base than `baseSha`, the one a discarded read saw.
  const clearCapturedDisplay = (authority: WaitingMergeabilityAuthority | undefined, baseSha?: string): void => {
    if (!authority) return;
    try {
      repositories.clearWaitingMergeabilityUnlessConflictCurrent(
        authority,
        displayLifetimeMs,
        baseSha === undefined ? {} : { baseSha },
      );
    } catch (error) {
      new StructuredLogger().error("unable to clear waiting mergeability display", { error });
    }
  };
  const refreshPendingCi = async (
    passStartedAt: string,
    refreshedExactHeads = new Set<string>(),
    fresh = false,
  ): Promise<void> => {
    if (stopped || discovering || refreshingCi || runtime.rateLimitGate?.isBlocked()) return;
    const read: CiReadOptions = {
      reuseNegativeCheckDiagnostics: !fresh,
      waitingMergeabilityLifetimeMs: displayLifetimeMs,
      reportCoherentDiagnostic: (repositoryId, error) => diagnoseRefreshCoherent(repositoryId, error),
    };
    refreshingCi = true;
    let failedRefreshRepositoryId: string | undefined;
    // A pass that reached its end records success for every enabled repository that did not fail,
    // so an earlier failure clears also for a repository with nothing pending now.
    const failed = new Set<string>();
    const recordCiSuccess = (): void => {
      if (stopped || runtime.rateLimitGate?.isBlocked()) return;
      for (const repository of repositories.listEnabledRepositories())
        if (!failed.has(repository.id) && !discoveryCiFailures.has(repository.id))
          repositories.recordDiscoveryHealth(repository.id, "ci", "success");
    };
    // Reads a group with a manual review head by head. A failure discards the whole group only
    // once every read has ended, so each one that returned has said which base it saw.
    const refreshGroupedHeads = async (
      eligible: readonly { readonly repository: RepositoryConfig; readonly pending: PendingCiObservation }[],
      seenBases: (string | undefined)[],
    ): Promise<ReadonlyMap<string, CiObservation | undefined>> => {
      const settled = await Promise.allSettled(
        eligible.map((entry) =>
          runtime.refreshCi(
            entry.repository,
            entry.pending.pullRequestNumber,
            entry.pending.headSha,
            entry.pending.requestAuthority === "manual",
            read,
          ),
        ),
      );
      const refreshed = new Map<string, CiObservation | undefined>();
      for (const [index, result] of settled.entries()) {
        if (result.status === "rejected") continue;
        seenBases[index] = result.value?.baseSha;
        const { pending } = eligible[index]!;
        refreshed.set(`${pending.pullRequestNumber}:${pending.headSha.toLowerCase()}`, result.value);
      }
      for (const result of settled) if (result.status === "rejected") throw result.reason;
      return refreshed;
    };
    try {
      if (runtime.refreshCiBatch) {
        const groups = new Map<
          string,
          { readonly repository: RepositoryConfig; readonly pending: PendingCiObservation }[]
        >();
        for (const pending of pendingCiHeads(fresh, passStartedAt)) {
          const repository = pendingCiRepository(pending);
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
        for (const eligible of groups.values()) {
          if (stopped || runtime.rateLimitGate?.isBlocked()) break;
          const management = repositories.getRepository(eligible[0]!.repository.id);
          if (!management || management.managed === false) continue;
          const managementCurrent = () => {
            const current = repositories.getRepository(management.id);
            return (
              current !== undefined &&
              current.managed !== false &&
              current.managementRevision === management.managementRevision
            );
          };
          const assignmentGenerations = eligible.map((entry) =>
            repositories.captureAssignmentMutationGeneration(
              entry.pending.repositoryId,
              entry.pending.pullRequestNumber,
            ),
          );
          const displayAuthorities = eligible.map((entry) =>
            captureWaitingMergeability(
              repositories,
              entry.pending.repositoryId,
              entry.pending.pullRequestNumber,
              entry.pending.headSha,
            ),
          );
          // The base each sibling's read saw, for the reads a failed group discards.
          const seenBases: (string | undefined)[] = [];
          try {
            for (const entry of eligible)
              refreshedExactHeads.add(
                `${entry.pending.repositoryId}:${entry.pending.pullRequestNumber}:${entry.pending.headSha.toLowerCase()}`,
              );
            const manualPending = eligible.some((entry) => entry.pending.requestAuthority === "manual");
            const refreshed = manualPending
              ? await refreshGroupedHeads(eligible, seenBases)
              : await runtime.refreshCiBatch(
                  eligible[0]!.repository,
                  eligible.map((entry) => ({
                    pullRequestNumber: entry.pending.pullRequestNumber,
                    headSha: entry.pending.headSha,
                  })),
                  read,
                );
            if (stopped) break;
            if (!managementCurrent()) continue;
            for (const [index, entry] of eligible.entries())
              seenBases[index] = refreshed.get(
                `${entry.pending.pullRequestNumber}:${entry.pending.headSha.toLowerCase()}`,
              )?.baseSha;
            for (const [index, entry] of eligible.entries()) {
              const observation = refreshed.get(
                `${entry.pending.pullRequestNumber}:${entry.pending.headSha.toLowerCase()}`,
              );
              if (observation) {
                await applyCiObservation(
                  entry.repository,
                  { ...entry.pending, assignmentMutationGeneration: assignmentGenerations[index]! },
                  observation,
                  management.managementRevision,
                );
                resetCoherentDiagnostics("refresh", entry.pending.repositoryId, entry.pending.pullRequestNumber);
              } else clearCapturedDisplay(displayAuthorities[index]);
            }
            repositories.recordDiscoveryHealth(eligible[0]!.pending.repositoryId, "ci", "success");
          } catch (error) {
            if (!managementCurrent()) continue;
            // A failed sibling discards the successful ones, so none of their reads
            // counts: settle only the original independent captures, as after a read
            // that said nothing, and never recapture buffered results.
            for (const [index, authority] of displayAuthorities.entries())
              clearCapturedDisplay(authority, seenBases[index]);
            failedRefreshRepositoryId = eligible[0]!.pending.repositoryId;
            repositoryFailed(eligible[0]!.pending.repositoryId, "ci", error, "refresh");
            failed.add(eligible[0]!.pending.repositoryId);
          }
        }
        recordCiSuccess();
        return;
      }
      for (const pending of pendingCiHeads(fresh, passStartedAt)) {
        if (stopped || runtime.rateLimitGate?.isBlocked()) break;
        const repository = pendingCiRepository(pending);
        if (!repository) continue;
        const managementCurrent = () => {
          const current = repositories.getRepository(repository.id);
          return (
            current !== undefined &&
            current.managed !== false &&
            current.managementRevision === repository.managementRevision
          );
        };
        const refreshKey = `${pending.repositoryId}:${pending.pullRequestNumber}:${pending.headSha.toLowerCase()}`;
        if (refreshedExactHeads.has(refreshKey)) continue;
        refreshedExactHeads.add(refreshKey);
        const displayAuthority = captureWaitingMergeability(
          repositories,
          pending.repositoryId,
          pending.pullRequestNumber,
          pending.headSha,
        );
        const assignmentMutationGeneration = repositories.captureAssignmentMutationGeneration(
          pending.repositoryId,
          pending.pullRequestNumber,
        );
        // The base the read saw, for an observation that is not stored.
        let observedBase: string | undefined;
        try {
          const observation = await runtime.refreshCi(
            policyRepository(repository),
            pending.pullRequestNumber,
            pending.headSha,
            pending.requestAuthority === "manual",
            read,
          );
          observedBase = observation?.baseSha;
          if (stopped) break;
          if (!managementCurrent()) continue;
          if (!observation) {
            clearCapturedDisplay(displayAuthority);
            continue;
          }
          if (
            observation.repositoryId !== pending.repositoryId ||
            observation.pullRequestNumber !== pending.pullRequestNumber ||
            observation.headSha !== pending.headSha
          ) {
            throw new Error("CI refresh did not return the pending pull request's exact head");
          }
          await applyCiObservation(
            policyRepository(repository),
            { ...pending, assignmentMutationGeneration },
            observation,
            repository.managementRevision,
          );
          resetCoherentDiagnostics("refresh", pending.repositoryId, pending.pullRequestNumber);
        } catch (error) {
          if (!managementCurrent()) continue;
          clearCapturedDisplay(displayAuthority, observedBase);
          failedRefreshRepositoryId = pending.repositoryId;
          repositoryFailed(pending.repositoryId, "ci", error, "refresh");
          failed.add(pending.repositoryId);
        }
      }
      recordCiSuccess();
    } catch (error) {
      if (stopped) return;
      if (isSqliteBusy(error)) {
        diagnose("reconciliation", error, {
          operation: "refresh",
          ...(failedRefreshRepositoryId === undefined ? {} : { repositoryId: failedRefreshRepositoryId }),
          reason: "sqlite_busy",
        });
        return;
      }
      const kind = transientFailureKind(error);
      if (kind) recordRateMetric(error);
      for (const repository of repositories.listEnabledRepositories())
        repositories.recordDiscoveryHealth(repository.id, "ci", kind ?? "error");
      diagnose("reconciliation", error, {
        operation: "refresh",
        ...(failedRefreshRepositoryId === undefined ? {} : { repositoryId: failedRefreshRepositoryId }),
        reason: kind ?? failureReason(error),
      });
    } finally {
      refreshingCi = false;
    }
  };
  const policyRelaxationRepository = (wakeup: PolicyRelaxationWakeup): RepositoryInput | undefined => {
    const stored = repositories.getRepository(wakeup.repositoryId);
    if (
      !stored ||
      stored.managed === false ||
      stored.enabled === false ||
      stored.listed === false ||
      requiresPassedCi(stored) ||
      stored.ciPolicyRevision !== wakeup.ciPolicyRevision ||
      stored.managementRevision !== wakeup.managementRevision
    )
      return undefined;
    return stored;
  };
  const policyRelaxationRetryDueAt = (delayMs: number): string => new Date(Date.now() + delayMs).toISOString();
  const processPolicyRelaxationCandidate = async (
    wakeup: PolicyRelaxationWakeup,
    candidate: PolicyRelaxationCandidate,
  ): Promise<
    | { readonly kind: "done" }
    | { readonly kind: "retry"; readonly errorCode: string }
    | { readonly kind: "hold"; readonly reason: "stopped" | "management" | "rate_limited" | "busy" }
  > => {
    if (stopped) return { kind: "hold", reason: "stopped" };
    const stored = policyRelaxationRepository(wakeup);
    if (!stored) return { kind: "hold", reason: "management" };
    const managementRevision = stored.managementRevision;
    const current = policyRepository(stored);
    const { pullRequestNumber, headSha } = candidate;
    if (repositories.getActiveReviewJobForHead(stored.id, pullRequestNumber, headSha) !== undefined)
      return { kind: "done" };
    const projection = (): ReturnType<Repositories["listOpenReviewRequests"]>[number] | undefined =>
      repositories
        .listOpenReviewRequests(stored.id)
        .find(
          (request) =>
            request.pullRequestNumber === pullRequestNumber && request.headSha.toLowerCase() === headSha.toLowerCase(),
        );
    const initialProjection = projection();
    if (initialProjection === undefined) return { kind: "done" };
    if (
      initialProjection.headSha.toLowerCase() !== headSha.toLowerCase() ||
      initialProjection.requestAuthority !== candidate.requestAuthority ||
      initialProjection.requestEpoch !== candidate.requestEpoch
    )
      return { kind: "hold", reason: "management" };
    const assignmentGeneration = repositories.captureAssignmentMutationGeneration(stored.id, pullRequestNumber);
    try {
      const eligibility =
        runtime.automaticReviewEligibility === undefined
          ? undefined
          : await runtime.automaticReviewEligibility(current, pullRequestNumber, headSha);
      const deferredCoverage = eligibility?.deferredCoverage;
      if (deferredCoverage !== undefined) repositories.recordCompletedReviewSnapshot(deferredCoverage);
      if (stopped) return { kind: "hold", reason: "stopped" };
      const afterEligibility = policyRelaxationRepository(wakeup);
      if (
        !afterEligibility ||
        afterEligibility.managementRevision !== managementRevision ||
        afterEligibility.reviewConfigId !== stored.reviewConfigId ||
        afterEligibility.policyDigest !== stored.policyDigest
      )
        return { kind: "hold", reason: "management" };
      if (
        eligibility !== undefined &&
        (!eligibility.requested ||
          (eligibility.requestAuthority !== "assignment" && eligibility.requestAuthority !== "auto_self") ||
          typeof eligibility.requestEpoch !== "string" ||
          eligibility.requestEpoch.length === 0)
      )
        return { kind: "done" };
      const observation = await runtime.refreshCi(current, pullRequestNumber, headSha, false, {
        reuseNegativeCheckDiagnostics: false,
        waitingMergeabilityLifetimeMs: displayLifetimeMs,
      });
      if (stopped) return { kind: "hold", reason: "stopped" };
      const afterRefresh = policyRelaxationRepository(wakeup);
      if (
        !afterRefresh ||
        afterRefresh.managementRevision !== managementRevision ||
        afterRefresh.reviewConfigId !== stored.reviewConfigId ||
        afterRefresh.policyDigest !== stored.policyDigest
      )
        return { kind: "hold", reason: "management" };
      if (observation === undefined) return { kind: "done" };
      if (
        observation.repositoryId !== stored.id ||
        observation.pullRequestNumber !== pullRequestNumber ||
        observation.headSha.toLowerCase() !== headSha.toLowerCase()
      )
        throw new Error("Relaxation refresh did not return the requested exact head");
      const currentProjection = projection();
      if (currentProjection === undefined) return { kind: "done" };
      if (
        currentProjection.headSha.toLowerCase() !== initialProjection.headSha.toLowerCase() ||
        currentProjection.requestAuthority !== initialProjection.requestAuthority ||
        currentProjection.requestEpoch !== initialProjection.requestEpoch
      )
        return { kind: "hold", reason: "management" };
      const freshEligibility =
        eligibility !== undefined &&
        (eligibility.requestAuthority === "assignment" || eligibility.requestAuthority === "auto_self")
          ? eligibility
          : undefined;
      const freshAuthority = freshEligibility ?? currentProjection;
      const requestEpoch = freshAuthority.requestEpoch ?? currentProjection.requestEpoch;
      const autoSelfReviewUserId = freshAuthority.autoSelfReviewUserId ?? currentProjection.autoSelfReviewUserId;
      const autoSelfReviewHost = freshAuthority.autoSelfReviewHost ?? currentProjection.autoSelfReviewHost;
      await applyCiObservation(
        current,
        {
          repositoryId: stored.id,
          pullRequestNumber,
          headSha,
          ...(currentProjection.requestedAt === undefined ? {} : { requestedAt: currentProjection.requestedAt }),
          ...(requestEpoch === undefined ? {} : { requestEpoch }),
          requestAuthority: freshEligibility?.requestAuthority ?? currentProjection.requestAuthority,
          ...(autoSelfReviewUserId === undefined ? {} : { autoSelfReviewUserId }),
          ...(autoSelfReviewHost === undefined ? {} : { autoSelfReviewHost }),
          assignmentMutationGeneration: assignmentGeneration,
        },
        observation,
        managementRevision,
      );
      return { kind: "done" };
    } catch (error) {
      if (stopped) return { kind: "hold", reason: "stopped" };
      if (isSqliteBusy(error)) return { kind: "hold", reason: "busy" };
      if (classifyGhError(error) || runtime.rateLimitGate?.isBlocked()) return { kind: "hold", reason: "rate_limited" };
      if (isGhNotFound(error)) return { kind: "done" };
      if (error instanceof Error && error.name === "RepositoryPausedError")
        return { kind: "hold", reason: "management" };
      return { kind: "retry", errorCode: isTransientGhError(error) ? "transient" : "error" };
    }
  };
  // Settings save commits only the revision-bound wakeup row (no network).
  // This worker advances its PR keyset cursor with a revision/management CAS
  // after each observation commits; failures keep a per-PR retry row instead
  // of consuming success, and a reversal or pause invalidates the CAS. Normal
  // admission still owns Stop/completed/auto-self/fence/claim decisions.
  const processPolicyRelaxationWakeup = async (wakeup: PolicyRelaxationWakeup): Promise<void> => {
    let afterPr = wakeup.afterPr;
    if (!policyRelaxationRepository(wakeup)) return;
    const advance = (nextAfterPr: number, options: { complete?: boolean; nextDueAt?: string } = {}): boolean =>
      repositories.advancePolicyRelaxationWakeup(wakeup.repositoryId, wakeup.ciPolicyRevision, afterPr, nextAfterPr, {
        ...options,
        expectedManagementRevision: wakeup.managementRevision,
      });
    const reschedule = (delayMs: number): void => {
      try {
        repositories.advancePolicyRelaxationWakeup(wakeup.repositoryId, wakeup.ciPolicyRevision, afterPr, afterPr, {
          nextDueAt: policyRelaxationRetryDueAt(delayMs),
          expectedManagementRevision: wakeup.managementRevision,
        });
      } catch (error) {
        if (!stopped) diagnose("reconciliation", error);
      }
    };
    let candidates: readonly PolicyRelaxationCandidate[];
    try {
      candidates = repositories.listPolicyRelaxationCandidates(
        wakeup.repositoryId,
        afterPr,
        POLICY_RELAXATION_CANDIDATE_BATCH,
        wakeup.ciPolicyRevision,
      );
    } catch (error) {
      if (!stopped) {
        diagnose("reconciliation", error);
        reschedule(POLICY_RELAXATION_RETRY_DELAY_MS);
      }
      return;
    }
    if (candidates.length === 0) {
      advance(Math.max(afterPr, wakeup.highWaterPr), { complete: true });
      return;
    }
    for (const candidate of candidates) {
      if (stopped) return;
      if (runtime.rateLimitGate?.isBlocked()) {
        const blockedUntil = runtime.rateLimitGate?.blockedUntil() ?? Date.now() + POLICY_RELAXATION_MAX_RETRY_DELAY_MS;
        reschedule(Math.max(POLICY_RELAXATION_RETRY_DELAY_MS, blockedUntil - Date.now()));
        return;
      }
      if (candidate.pullRequestNumber > wakeup.highWaterPr) {
        if (!candidate.retry) break;
        repositories.clearPolicyRelaxationRetry(
          wakeup.repositoryId,
          wakeup.ciPolicyRevision,
          candidate.pullRequestNumber,
        );
        continue;
      }
      if (!policyRelaxationRepository(wakeup)) return;
      const outcome = await processPolicyRelaxationCandidate(wakeup, candidate);
      if (outcome.kind === "hold") {
        if (outcome.reason === "management" || outcome.reason === "stopped") return;
        const blockedUntil = runtime.rateLimitGate?.blockedUntil();
        reschedule(
          outcome.reason === "rate_limited"
            ? Math.max(
                POLICY_RELAXATION_RETRY_DELAY_MS,
                (blockedUntil ?? Date.now() + POLICY_RELAXATION_RETRY_DELAY_MS) - Date.now(),
              )
            : POLICY_RELAXATION_RETRY_DELAY_MS,
        );
        return;
      }
      const nextPr = Math.max(afterPr, candidate.pullRequestNumber);
      if (outcome.kind === "retry") {
        const delay = Math.min(
          POLICY_RELAXATION_MAX_RETRY_DELAY_MS,
          POLICY_RELAXATION_RETRY_DELAY_MS * 2 ** Math.min(candidate.retryAttempts, 5),
        );
        const recorded = repositories.recordPolicyRelaxationRetry(
          wakeup.repositoryId,
          wakeup.ciPolicyRevision,
          {
            pullRequestNumber: candidate.pullRequestNumber,
            headSha: candidate.headSha,
            ...(candidate.requestEpoch === undefined ? {} : { requestEpoch: candidate.requestEpoch }),
          },
          policyRelaxationRetryDueAt(delay),
          outcome.errorCode,
        );
        if (!recorded) return;
        if (!advance(nextPr)) return;
        afterPr = nextPr;
        continue;
      }
      repositories.clearPolicyRelaxationRetry(
        wakeup.repositoryId,
        wakeup.ciPolicyRevision,
        candidate.pullRequestNumber,
      );
      if (!advance(nextPr)) return;
      afterPr = nextPr;
    }
    if (stopped) return;
    if (candidates.length < POLICY_RELAXATION_CANDIDATE_BATCH) {
      const target = Math.max(afterPr, wakeup.highWaterPr);
      advance(target, { complete: true });
    }
  };
  const refreshWaitingDisplays = async (): Promise<void> => {
    if (stopped || !runtime.refreshWaitingMergeability || runtime.rateLimitGate?.isBlocked()) return;
    const candidates = repositories.listWaitingMergeabilityCandidates(25);
    let read = 0;
    for (const authority of candidates) {
      if (stopped || runtime.rateLimitGate?.isBlocked() || read >= WAITING_MERGEABILITY_POLL_CYCLE_SIZE) break;
      const key = `${authority.repositoryId}:${authority.pullRequestNumber}:${authority.headSha.toLowerCase()}`;
      // Attempted CI keys are not success evidence. Only a carried authenticated
      // display observation avoids a redundant read during this pass.
      if (displayedThisPass.has(key)) continue;
      const repository = repositories.getRepository(authority.repositoryId);
      if (!repository || repository.managed === false) continue;
      read++;
      try {
        await runtime.refreshWaitingMergeability(policyRepository(repository), authority, displayLifetimeMs);
      } catch (error) {
        const current = repositories.getRepository(repository.id);
        if (!current || current.managed === false || current.managementRevision !== repository.managementRevision)
          continue;
        clearCapturedDisplay(authority);
        repositoryFailed(authority.repositoryId, "ci", error, "refresh");
      }
    }
  };
  const refreshCompletedReviews = async (force = false): Promise<void> => {
    if (stopped || refreshingCompleted || !runtime.discoverCompletedReviews || runtime.rateLimitGate?.isBlocked())
      return;
    const startedAt = Date.now();
    if (!force && lastCompletedRefreshAt > 0 && startedAt - lastCompletedRefreshAt < reconciliationCadenceMs * 10)
      return;
    lastCompletedRefreshAt = startedAt;
    refreshingCompleted = true;
    try {
      // A repository with automatic reviews off or removed from the list is
      // searched only for the pull requests of its ended jobs, so the closure
      // or merge that hides their cards is recorded.
      const enabled = repositories.listEnabledRepositories();
      const searched = [
        ...enabled.map((stored) => ({ stored, scope: "all" as const })),
        ...repositories
          .listRepositories()
          .filter(
            (stored) =>
              !enabled.some((candidate) => candidate.id === stored.id) &&
              repositories.listTerminalReviewCandidates(stored.id).length > 0,
          )
          .map((stored) => ({ stored, scope: "terminal_candidates" as const })),
      ];
      for (const { stored, scope } of searched) {
        if (stopped || runtime.rateLimitGate?.isBlocked()) break;
        if (stored.managed === false) continue;
        try {
          const repository = policyRepository(stored);
          const readFences = new Map<number, ReturnType<Repositories["completedReviewHighWater"]>>();
          const submissions = new Map<number, string>();
          const discovered = await runtime.discoverCompletedReviews(
            repository,
            scope,
            (number) => readFences.set(number, repositories.completedReviewHighWater()),
            (number, submittedAt, coverage) => {
              if (submittedAt) submissions.set(number, submittedAt);
              // A sibling candidate can abort the batch after this PR has been verified.
              if (
                coverage &&
                coverage.repositoryId === repository.id &&
                coverage.pullRequestNumber === number &&
                coverage.verifiedCommentReview === true
              )
                repositories.recordDiscoveredCompletedReview(coverage, readFences.get(number), submittedAt);
            },
          );
          if (stopped) break;
          const current = repositories.getRepository(stored.id);
          if (!current || current.managed === false || current.managementRevision !== stored.managementRevision)
            continue;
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
          const managed = () => {
            const live = repositories.getRepository(stored.id);
            return live && live.managed !== false && live.managementRevision === stored.managementRevision;
          };
          const reconcile = async (observation: CompletedReviewObservation) => {
            if (observation.status === "RESOLVED") return;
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
          };
          // Finish independent verified results before making any additional GET.
          const contested: CompletedReviewObservation[] = [];
          for (const observation of discovered) {
            if (!managed()) break;
            if (
              !repositories.recordDiscoveredCompletedReview(
                observation,
                readFences.get(observation.pullRequestNumber),
                submissions.get(observation.pullRequestNumber),
              )
            ) {
              if (observation.staleReason === "closed") contested.push(observation);
              continue;
            }
            const closedPullRequest =
              observation.status === "MERGED" ||
              (observation.status === "STALE" &&
                (observation.staleReason === "closed" ||
                  observation.staleReason === "merged" ||
                  observation.staleReason === "merged_with_fix"));
            if (closedPullRequest) {
              await reconcile(observation);
              if (stopped) return;
            }
          }
          // Distinguish delayed pre-close webhooks from genuine reopens with
          // one independently fenced read. Never report a failed pass as healthy.
          let recheckFailed = false;
          for (const observation of contested) {
            if (!runtime.confirmPullRequestClosure || !managed()) break;
            const fence = repositories.completedReviewHighWater();
            let closed: boolean;
            try {
              closed = await runtime.confirmPullRequestClosure(
                repository,
                observation.pullRequestNumber,
                observation.headSha,
              );
            } catch (error) {
              repositoryFailed(repository.id, "completed_reviews", error, "discovery");
              recheckFailed = true;
              continue;
            }
            if (stopped) return;
            if (!managed()) break;
            if (!closed || !repositories.recordDiscoveredCompletedReview(observation, fence)) continue;
            await reconcile(observation);
            if (stopped) return;
          }
          if (recheckFailed) {
            runtime.metrics?.api("discover_completed", "failure");
            continue;
          }
          if (scope === "all") repositories.recordDiscoveryHealth(repository.id, "completed_reviews", "success");
          runtime.metrics?.api("discover_completed", "success");
        } catch (error) {
          repositoryFailed(stored.id, "completed_reviews", error, "discovery");
          runtime.metrics?.api("discover_completed", "failure");
        }
      }
    } catch (error) {
      if (stopped) return;
      if (isSqliteBusy(error)) {
        runtime.metrics?.api("discover_completed", "failure");
        diagnose("reconciliation", error, { operation: "discovery", reason: "sqlite_busy" });
        return;
      }
      const kind = transientFailureKind(error);
      if (kind) recordRateMetric(error);
      for (const repository of repositories.listEnabledRepositories())
        repositories.recordDiscoveryHealth(repository.id, "completed_reviews", kind ?? "error");
      runtime.metrics?.api("discover_completed", kind === "rate_limited" ? "rate_limited" : "failure");
      diagnose("reconciliation", error, {
        operation: "discovery",
        reason: kind ?? failureReason(error),
      });
    } finally {
      refreshingCompleted = false;
    }
  };
  const reconcilePeriodically = async (force = false): Promise<void> => {
    if (stopped || periodicReconciliation) return;
    periodicReconciliation = true;
    const refreshedExactHeads = new Set<string>();
    const passStartedAt = beginPass();
    try {
      if (runtime.rateLimitGate?.isBlocked()) {
        runtime.metrics?.githubBlockedSeconds(
          Math.max(0, ((runtime.rateLimitGate.blockedUntil() ?? Date.now()) - Date.now()) / 1_000),
        );
        return;
      }
      if (runtime.reconcilePublications) await observeIndependently(runtime.reconcilePublications);
      await observeIndependently(() => discoverOpenPullRequests(refreshedExactHeads, force));
      // A newer request/head must become a queued card before completed-review
      // discovery can retire the prior exact-head completion.
      await observeIndependently(() => refreshCompletedReviews(force));
      await observeIndependently(() => refreshPendingCi(passStartedAt, refreshedExactHeads, force));
      await observeIndependently(refreshWaitingDisplays);
      if (!stopped && !runtime.rateLimitGate?.isBlocked() && runtime.processPullRequestNotices)
        await observeIndependently(() =>
          runtime.processPullRequestNotices!(noticeAborter.signal, passStartedAt, undecidedThisPass()),
        );
      if (!stopped && !runtime.rateLimitGate?.isBlocked() && runtime.processCheckoutPolicyNotices)
        await observeIndependently(() => runtime.processCheckoutPolicyNotices!(noticeAborter.signal));
    } catch (error) {
      // Observation and pagination failures are independently diagnosed and
      // health-recorded by their workers; they cannot revoke native custody.
      diagnose("reconciliation", error);
    } finally {
      periodicReconciliation = false;
    }
  };
  const startupReady = (async () => {
    periodicReconciliation = true;
    try {
      const refreshedExactHeads = new Set<string>();
      const passStartedAt = beginPass();
      if (!runtime.rateLimitGate?.isBlocked() && runtime.reconcilePublications)
        await observeIndependently(runtime.reconcilePublications);
      await observeIndependently(refreshCompletedReviews);
      await observeIndependently(() => discoverOpenPullRequests(refreshedExactHeads));
      await observeIndependently(() => refreshPendingCi(passStartedAt, refreshedExactHeads));
      await observeIndependently(refreshWaitingDisplays);
      if (!stopped && !runtime.rateLimitGate?.isBlocked() && runtime.processPullRequestNotices)
        await observeIndependently(() =>
          runtime.processPullRequestNotices!(noticeAborter.signal, passStartedAt, undecidedThisPass()),
        );
      if (!stopped && !runtime.rateLimitGate?.isBlocked() && runtime.processCheckoutPolicyNotices)
        await observeIndependently(() => runtime.processCheckoutPolicyNotices!(noticeAborter.signal));
    } finally {
      periodicReconciliation = false;
    }
  })();
  let reconciliation: Promise<void> | undefined;
  let manualRefresh: Promise<void> | undefined;
  const trackReconciliation = (work: Promise<void>): Promise<void> => {
    reconciliation = work;
    track(work);
    const clear = (): void => {
      if (reconciliation === work) reconciliation = undefined;
      if (manualRefresh === work) manualRefresh = undefined;
    };
    void work.then(clear, clear);
    return work;
  };
  trackReconciliation(startupReady);
  const refresh = (): Promise<void> => {
    if (stopped || runtime.rateLimitGate?.isBlocked()) return Promise.resolve();
    if (manualRefresh !== undefined) return manualRefresh;
    // A click during startup or a background pass needs its own forced pass.
    // Concurrent clicks share that pass, and timers cannot overlap either one.
    manualRefresh = (reconciliation ?? Promise.resolve()).then(() => reconcilePeriodically(true));
    return trackReconciliation(manualRefresh);
  };
  const reconciliationTimer = setInterval(() => {
    if (!stopped && reconciliation === undefined) trackReconciliation(reconcilePeriodically());
  }, runtime.reconciliationIntervalMs ?? WAITING_MERGEABILITY_POLL_INTERVAL_MS);
  // Relaxation wakeups are independent of normal discovery/CI rotation and
  // run a bounded concurrent pass per due repository without blocking others.
  const activePolicyRelaxationRepositories = new Set<string>();
  const policyRelaxationTick = (): void => {
    if (stopped || runtime.rateLimitGate?.isBlocked()) return;
    const available = POLICY_RELAXATION_REPOSITORY_CONCURRENCY - activePolicyRelaxationRepositories.size;
    if (available <= 0) return;
    let due: readonly PolicyRelaxationWakeup[];
    try {
      due = repositories.listDuePolicyRelaxationWakeups(
        Math.min(16, POLICY_RELAXATION_REPOSITORY_CONCURRENCY + activePolicyRelaxationRepositories.size),
      );
    } catch (error) {
      if (!stopped) diagnose("reconciliation", error);
      return;
    }
    for (const wakeup of due) {
      if (stopped || runtime.rateLimitGate?.isBlocked()) break;
      if (activePolicyRelaxationRepositories.size >= POLICY_RELAXATION_REPOSITORY_CONCURRENCY) break;
      if (activePolicyRelaxationRepositories.has(wakeup.repositoryId)) continue;
      activePolicyRelaxationRepositories.add(wakeup.repositoryId);
      const work = processPolicyRelaxationWakeup(wakeup)
        .catch((error) => {
          if (!stopped) diagnose("reconciliation", error);
        })
        .finally(() => {
          activePolicyRelaxationRepositories.delete(wakeup.repositoryId);
        });
      track(work);
    }
  };
  const policyRelaxationTimer = setInterval(policyRelaxationTick, POLICY_RELAXATION_POLL_INTERVAL_MS);
  const policyRelaxationInitialTimer = setTimeout(policyRelaxationTick, 0);
  const stop = async (): Promise<void> => {
    stopped = true;
    noticeAborter.abort(new DOMException("control lifecycle shutdown", "AbortError"));
    clearInterval(reconciliationTimer);
    clearInterval(policyRelaxationTimer);
    clearTimeout(policyRelaxationInitialTimer);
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
  return Object.assign(stop, { startupReady, refresh });
}

export async function dispatchDaemonWebhook<Runtime extends ControlPlaneRuntime>(
  repositories: Repositories,
  runtime: Runtime,
  webhook: VerifiedGitHubWebhook,
  dispatchPassedReview?: (observation: CiObservation, guard?: (apply: () => void) => void) => Promise<void>,
  ingress?: ReviewIngressDispatcher,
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
  let webhookAuthority: { readonly id: string; readonly revision: number | undefined } | undefined;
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
          .filter((repository) => repository.useWebhook === true && repository.managed !== false)
          .map(policyRepository);
        const pending = interpretGitHubPullRequestEvent(configured, webhook, undefined, runtime.githubLogin);
        let pendingRequestChanged = false;
        const ingressIntent =
          ingress === undefined ? undefined : githubWebhookReviewIntent(webhook, durableGitHubTargets(repositories));
        const ingressRepository =
          ingressIntent === undefined ? undefined : repositories.getEnabledRepository(ingressIntent.repositoryId);
        const webhookAction =
          webhook.payload !== null && typeof webhook.payload === "object" && !Array.isArray(webhook.payload)
            ? (webhook.payload as Record<string, unknown>).action
            : undefined;
        if (pending && webhookAction === "review_request_removed") {
          const repository = repositories.getEnabledRepository(pending.repositoryId);
          if (
            !repository ||
            repository.managed === false ||
            repository.useWebhook !== true ||
            !webhookMatchesRepositoryHost(webhook, repository.githubHost)
          ) {
            assertClaim();
            repositories.markWebhookProcessed(webhook.deliveryId, claimToken);
            return;
          }
          // Withdrawal removes only assignment visibility for this exact
          // head. It cannot cancel admitted work or erase self authority;
          // any subsequent admission requires fresh authenticated eligibility.
          webhookAuthority = { id: repository.id, revision: repository.managementRevision };
          const guarded = repositories.withLiveWebhookClaim(
            webhook.deliveryId,
            claimToken,
            repository.id,
            repository.managementRevision,
            () => {
              repositories.advanceAssignmentMutationGeneration(pending.repositoryId, pending.pullRequestNumber);
              repositories.clearReviewRequest(
                pending.repositoryId,
                pending.pullRequestNumber,
                "Review request is no longer active",
                pending.headSha,
                "assignment",
              );
            },
          );
          if (!guarded.applied) throw new Error("Webhook admission authority is no longer current");
          // Continue only through fresh authenticated eligibility below: an
          // assignment withdrawal is not a withdrawal of independent self authority.
        }
        // Closure/draft events carry positive destructive evidence and may be
        // applied before the rate-limit gate.  A review_requested event is
        // deliberately held until its fresh request/head validation below.
        if (pending && (webhookAction === "closed" || webhookAction === "converted_to_draft")) {
          const repository = repositories.getEnabledRepository(pending.repositoryId);
          if (
            !repository ||
            repository.managed === false ||
            repository.useWebhook !== true ||
            !webhookMatchesRepositoryHost(webhook, repository.githubHost)
          ) {
            assertClaim();
            repositories.markWebhookProcessed(webhook.deliveryId, claimToken);
            return;
          }
          webhookAuthority = { id: repository.id, revision: repository.managementRevision };
          const guarded = repositories.withLiveWebhookClaim(
            webhook.deliveryId,
            claimToken,
            repository.id,
            repository.managementRevision,
            () => {
              repositories.clearReviewRequest(
                pending.repositoryId,
                pending.pullRequestNumber,
                webhookAction === "closed" ? "Pull request is closed" : "Pull request is a draft",
                webhookAction === "closed" ? undefined : pending.headSha,
              );
              const draftJob =
                webhookAction === "converted_to_draft"
                  ? activeAdmittedReviewJob(
                      repositories,
                      pending.repositoryId,
                      pending.pullRequestNumber,
                      pending.headSha,
                    )
                  : undefined;
              const jobIds =
                webhookAction === "closed"
                  ? repositories.reviewJobIdsForPullRequest(pending.repositoryId, pending.pullRequestNumber)
                  : draftJob !== undefined && draftJob.requestAuthority !== "manual"
                    ? [draftJob.id]
                    : [];
              const reason = webhookAction === "closed" ? "pull_request_closed" : "pull_request_draft";
              for (const jobId of jobIds) repositories.cancelReviewJobById(jobId, reason);
            },
          );
          if (!guarded.applied) throw new Error("Webhook admission authority is no longer current");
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
            repository.managed === false ||
            repository.useWebhook !== true ||
            !webhookMatchesRepositoryHost(webhook, repository.githubHost)
          ) {
            assertClaim();
            repositories.markWebhookProcessed(webhook.deliveryId, claimToken);
            return;
          }
          webhookAuthority = { id: repository.id, revision: repository.managementRevision };
          const pendingHeadEffects: Array<() => void> = [];
          const deferPendingHeadEffect = (effect: () => void) => {
            pendingHeadEffects.push(effect);
          };
          const applyPendingHeads = () => {
            for (const effect of pendingHeadEffects.splice(0)) effect();
          };
          const guardPending = (apply?: () => void) => {
            const result = repositories.withLiveWebhookClaim(
              webhook.deliveryId,
              claimToken,
              repository.id,
              repository.managementRevision,
              () => {
                applyPendingHeads();
                apply?.();
              },
            );
            if (!result.applied) throw new Error("Webhook admission authority is no longer current");
          };
          const assignmentGenerationBefore = repositories.captureAssignmentMutationGeneration(
            repository.id,
            pending.pullRequestNumber,
          );
          const requestAuthorityBefore = repositories.captureReviewRequestAuthority(
            repository.id,
            pending.pullRequestNumber,
          );
          const requestStillCurrent = () => {
            const same =
              repositories.captureReviewRequestAuthority(repository.id, pending.pullRequestNumber) ===
                requestAuthorityBefore &&
              repositories.captureAssignmentMutationGeneration(repository.id, pending.pullRequestNumber) ===
                assignmentGenerationBefore;
            if (!same) pendingRequestChanged = true;
            return same;
          };
          const pendingEffects: Array<() => void> = [];
          const pendingFailureEffects: Array<() => void> = [];
          const deferPendingFailureEffect = (effect: () => void) => {
            pendingFailureEffects.push(effect);
          };
          const deferPendingEffect = (effect: () => void) => {
            pendingEffects.push(effect);
          };
          try {
            const action = webhookAction;
            const invalidate = action === "closed" || action === "converted_to_draft";
            const check = invalidate
              ? undefined
              : await runtime.automaticReviewEligibility?.(
                  policyRepository(repository),
                  pending.pullRequestNumber,
                  pending.headSha,
                  undefined,
                  {
                    deferCoverage: true,
                    deferEffect: deferPendingEffect,
                    deferFailureEffect: deferPendingFailureEffect,
                    deferHeadEffect: deferPendingHeadEffect,
                  },
                );
            if (check?.deferredCoverage)
              deferPendingEffect(() => repositories.recordCompletedReviewSnapshot(check.deferredCoverage!));
            const current = repositories.getEnabledRepository(repository.id);
            if (!current || current.managed === false || current.managementRevision !== repository.managementRevision) {
              assertClaim();
              repositories.markWebhookProcessed(webhook.deliveryId, claimToken);
              return;
            }
            const admitted = activeAdmittedReviewJob(
              repositories,
              pending.repositoryId,
              pending.pullRequestNumber,
              pending.headSha,
            );
            const projected = repositories
              .listOpenReviewRequests(repository.id)
              .find(
                (request) =>
                  request.pullRequestNumber === pending.pullRequestNumber &&
                  request.headSha.toLowerCase() === pending.headSha.toLowerCase(),
              );
            if (invalidate || check?.requested || admitted !== undefined || projected !== undefined) {
              const retainRequest = () => {
                if (
                  !invalidate &&
                  action !== "edited" &&
                  check?.requested &&
                  (check.requestAuthority === "assignment" || check.requestAuthority === "auto_self")
                ) {
                  if (action === "review_requested" && check.requestAuthority === "assignment")
                    repositories.advanceAssignmentMutationGeneration(pending.repositoryId, pending.pullRequestNumber);
                  repositories.upsertReviewRequest({
                    repositoryId: pending.repositoryId,
                    pullRequestNumber: pending.pullRequestNumber,
                    headSha: pending.headSha,
                    requestEpoch: check.requestEpoch,
                    ...(check.requestAuthority === "assignment" ? { requestedAt: check.requestEpoch } : {}),
                    requestAuthority: check.requestAuthority,
                    ...(check.autoSelfReviewUserId === undefined
                      ? {}
                      : { autoSelfReviewUserId: check.autoSelfReviewUserId }),
                    ...(check.autoSelfReviewHost === undefined ? {} : { autoSelfReviewHost: check.autoSelfReviewHost }),
                    source: "webhook",
                  });
                }
              };
              // Edited PR observations must still detect a newer request or
              // description admission when PR-only reads write no CI snapshot.
              const reviewObservationCursor =
                action === "edited"
                  ? repositories.captureReviewObservationCursor(repository.id, pending.pullRequestNumber)
                  : undefined;
              const refreshed = await runtime.refreshCi(
                policyRepository(repository),
                pending.pullRequestNumber,
                pending.headSha,
                false,
                {
                  waitingMergeabilityLifetimeMs: waitingMergeabilityLifetimeMs(runtime.reconciliationIntervalMs),
                  readOnly: true,
                  deferEffect: deferPendingEffect,
                  deferFailureEffect: deferPendingFailureEffect,
                  deferHeadEffect: deferPendingHeadEffect,
                },
              );
              const afterRefresh = repositories.getEnabledRepository(repository.id);
              if (
                !afterRefresh ||
                afterRefresh.managed === false ||
                afterRefresh.managementRevision !== repository.managementRevision
              ) {
                assertClaim();
                repositories.markWebhookProcessed(webhook.deliveryId, claimToken);
                return;
              }
              // Display evidence is independent of request/CI admission, but
              // still requires the live delivery and management transaction.
              if (pendingHeadEffects.length && (refreshed || invalidate)) guardPending();
              if (!refreshed && !invalidate)
                guardPending(() => {
                  if (!requestStillCurrent()) return;
                  retainRequest();
                  for (const effect of pendingEffects.splice(0)) effect();
                });
              if (action === "edited") {
                if (refreshed) {
                  if (
                    refreshed.repositoryId !== pending.repositoryId ||
                    refreshed.pullRequestNumber !== pending.pullRequestNumber ||
                    refreshed.headSha.toLowerCase() !== pending.headSha.toLowerCase()
                  )
                    throw new Error("CI refresh did not return the webhook pull request's exact head");
                  const revalidated =
                    runtime.automaticReviewEligibility === undefined
                      ? undefined
                      : await runtime.automaticReviewEligibility(
                          policyRepository(repository),
                          pending.pullRequestNumber,
                          pending.headSha,
                          undefined,
                          {
                            deferCoverage: true,
                            deferEffect: deferPendingEffect,
                            deferFailureEffect: deferPendingFailureEffect,
                            deferHeadEffect: deferPendingHeadEffect,
                          },
                        );
                  if (revalidated?.deferredCoverage)
                    deferPendingEffect(() => repositories.recordCompletedReviewSnapshot(revalidated.deferredCoverage!));
                  const afterRevalidation = repositories.getEnabledRepository(repository.id);
                  if (
                    !afterRevalidation ||
                    afterRevalidation.managed === false ||
                    afterRevalidation.managementRevision !== repository.managementRevision
                  ) {
                    assertClaim();
                    repositories.markWebhookProcessed(webhook.deliveryId, claimToken);
                    return;
                  }
                  guardPending(() => {
                    if (!requestStillCurrent()) {
                      repositories.appendAudit(
                        refreshed.repositoryId,
                        "review.description_edit_admission",
                        `${refreshed.pullRequestNumber}:${refreshed.headSha}`,
                        { outcome: "stale" },
                      );
                      return;
                    }
                    if (
                      revalidated === undefined ||
                      admitted?.requestAuthority === "manual" ||
                      !revalidated.requested ||
                      (revalidated.requestAuthority !== "assignment" && revalidated.requestAuthority !== "auto_self") ||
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
                      const authority = withReviewAdmissionAuthority(repositories, refreshed, revalidated);
                      const ciCursorBefore = repositories.captureCiObservationCursor(
                        refreshed.repositoryId,
                        refreshed.pullRequestNumber,
                      );
                      const outcome = repositories.reconcileAutomaticDescriptionEdit({
                        repositoryId: refreshed.repositoryId,
                        pullRequestNumber: refreshed.pullRequestNumber,
                        headSha: refreshed.headSha,
                        baseSha: refreshed.baseSha ?? "",
                        ...(refreshed.reviewConfigId === undefined ? {} : { reviewConfigId: refreshed.reviewConfigId }),
                        ...(refreshed.policyDigest === undefined ? {} : { policyDigest: refreshed.policyDigest }),
                        requestAuthority: (admitted?.requestAuthority ?? revalidated.requestAuthority) as
                          | "assignment"
                          | "auto_self",
                        requestEpoch: admitted?.requestEpoch ?? revalidated.requestEpoch,
                        ...(authority.autoSelfReviewUserId === undefined
                          ? {}
                          : { autoSelfReviewUserId: authority.autoSelfReviewUserId }),
                        ...(authority.autoSelfReviewHost === undefined
                          ? {}
                          : { autoSelfReviewHost: authority.autoSelfReviewHost }),
                        ...(refreshed.ciFingerprint === undefined ? {} : { ciFingerprint: refreshed.ciFingerprint }),
                        status: refreshed.status,
                        ...(refreshed.displayCiObservedAt === undefined
                          ? {}
                          : { displayCiObservedAt: refreshed.displayCiObservedAt }),
                        ...(refreshed.displayCiLifetimeMs === undefined
                          ? {}
                          : { displayCiLifetimeMs: refreshed.displayCiLifetimeMs }),
                        ...(refreshed.ciSnapshotCursor === undefined
                          ? {}
                          : { ciSnapshotCursor: refreshed.ciSnapshotCursor }),
                        ...(reviewObservationCursor === undefined ? {} : { reviewObservationCursor }),
                        ...(refreshed.running === undefined ? {} : { running: refreshed.running }),
                        ...(refreshed.sourceUrl === undefined ? {} : { sourceUrl: refreshed.sourceUrl }),
                        ...(refreshed.ciApprovalWaiting === true ? { ciApprovalWaiting: true } : {}),
                        ...failedCheckNames(refreshed),
                        ...ciProofMetadata(refreshed),
                        observedDescriptionDigest: refreshed.observedDescriptionDigest ?? "",
                        projectionDigest: refreshed.projectionDigest ?? "",
                        ...(refreshed.intentProjection === undefined ? {} : { projection: refreshed.intentProjection }),
                      });
                      // Keep the pre-read payload: a changed description/job makes
                      // this CAS stale rather than transferring old evidence. A read
                      // whose CI state was not stored does not keep its conflict.
                      if (
                        isPrOnlyCiObservation(refreshed) ||
                        repositories.captureCiObservationCursor(refreshed.repositoryId, refreshed.pullRequestNumber) !==
                          ciCursorBefore
                      ) {
                        for (const effect of pendingEffects.splice(0)) effect();
                        persistWaitingMergeability(repositories, refreshed);
                      }
                      repositories.appendAudit(
                        refreshed.repositoryId,
                        "review.description_edit_admission",
                        `${refreshed.pullRequestNumber}:${refreshed.headSha}`,
                        { outcome: outcome.outcome },
                      );
                    }
                  });
                }
              } else {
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
                  const effective = withReviewAdmissionAuthority(repositories, observation, {
                    ...pending,
                    ...(check?.requested ? check : {}),
                  });
                  const commit = (apply: () => void) =>
                    guardPending(() => {
                      if (!invalidate && !requestStillCurrent()) return;
                      if (
                        observation.ciSnapshotCursor !== undefined &&
                        repositories.captureCiObservationCursor(repository.id, pending.pullRequestNumber) !==
                          observation.ciSnapshotCursor
                      ) {
                        pendingRequestChanged = true;
                        return;
                      }
                      retainRequest();
                      const ciBefore = repositories.captureCiObservationCursor(
                        repository.id,
                        pending.pullRequestNumber,
                      );
                      apply();
                      if (
                        isPrOnlyCiObservation(effective) ||
                        repositories.captureCiObservationCursor(repository.id, pending.pullRequestNumber) !== ciBefore
                      )
                        for (const effect of pendingEffects.splice(0)) effect();
                      repositories.appendAudit(
                        effective.repositoryId,
                        "ci.refreshed",
                        `${effective.pullRequestNumber}:${effective.headSha}`,
                        { status: effective.status },
                      );
                    });
                  const ciPassed =
                    requiresPassedCi(repository) &&
                    effective.status === "PASSED" &&
                    !effective.running &&
                    !isPrOnlyCiObservation(effective);
                  if (ciPassed && dispatchPassedReview) await dispatchPassedReview(effective, commit);
                  else
                    commit(() => {
                      if (ciPassed || (effective.status === "CANCELLED" && !requiresPassedCi(repository)))
                        persistCiObservationSnapshot(repositories, effective);
                      else processCiObservation(repositories, effective);
                    });
                }
              }
              await new Promise<void>((resolve) => setImmediate(resolve));
            } else {
              guardPending(() => {
                for (const effect of pendingEffects.splice(0)) effect();
              });
            }
          } catch (error) {
            repositories.withLiveWebhookClaim(
              webhook.deliveryId,
              claimToken,
              repository.id,
              repository.managementRevision,
              () => {
                applyPendingHeads();
                for (const effect of pendingFailureEffects.splice(0)) effect();
              },
            );
            throw error;
          }
        }
        const reviewSnapshot = completedReviewWebhookSnapshot(configured, webhook, undefined, runtime.githubLogin);
        const reviewRepository =
          reviewSnapshot === undefined ? undefined : repositories.getEnabledRepository(reviewSnapshot.repositoryId);
        if (
          (webhook.event !== "pull_request_review" || ingressIntent === undefined) &&
          reviewSnapshot &&
          reviewRepository &&
          reviewRepository.managed !== false &&
          reviewRepository.useWebhook === true &&
          webhookMatchesRepositoryHost(webhook, reviewRepository.githubHost)
        ) {
          repositories.recordCompletedReviewSnapshot(reviewSnapshot);
          repositories.recordDiscoveryHealth(reviewSnapshot.repositoryId, "completed_reviews", "success");
        }
        const check =
          webhook.event === "check_suite"
            ? interpretGitHubCheckSuiteEvent(configured, webhook)
            : webhook.event === "check_run"
              ? interpretGitHubCheckRunEvent(configured, webhook)
              : undefined;
        const checkRepository = check === undefined ? undefined : repositories.getEnabledRepository(check.repositoryId);
        // A check-only event carries no admission information while passed CI
        // is optional: skip discovery/debounce work rather than refreshing CI.
        const handledCheck = check !== undefined && checkRepository !== undefined && requiresPassedCi(checkRepository);
        if (check && handledCheck && checkRepository) {
          const repository = checkRepository;
          const hostMatches = webhookMatchesRepositoryHost(webhook, repository.githubHost);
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
          if (repository.managed !== false && repository.useWebhook === true && known) {
            const state = webhookRefreshStates.get(runtime as object) ?? {
              pending: new Map(),
              timers: new Map(),
              stopped: false,
            };
            webhookRefreshStates.set(runtime as object, state);
            const key = `${repository.id}:${check.headSha.toLowerCase()}`;
            const existing = state.pending.get(key);
            if (existing && existing.managementRevision !== repository.managementRevision) {
              const timer = state.timers.get(key);
              if (timer !== undefined) clearTimeout(timer);
              state.timers.delete(key);
              state.pending.delete(key);
            }
            const candidate = repositories
              .listPendingCiObservations()
              .find(
                (entry) =>
                  entry.repositoryId === repository.id && entry.headSha.toLowerCase() === check.headSha.toLowerCase(),
              );
            if (!state.pending.has(key) && candidate) {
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
                managementRevision: repository.managementRevision,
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
                if (
                  !liveBeforeRefresh ||
                  liveBeforeRefresh.managed === false ||
                  liveBeforeRefresh.useWebhook !== true ||
                  liveBeforeRefresh.managementRevision !== item.managementRevision ||
                  !requiresPassedCi(liveBeforeRefresh) ||
                  liveBeforeRefresh.reviewConfigId !== item.repository.reviewConfigId ||
                  liveBeforeRefresh.policyDigest !== item.repository.policyDigest
                )
                  return;
                const assignmentGeneration = repositories.captureAssignmentMutationGeneration(
                  item.repository.id,
                  item.pullRequestNumber,
                );
                void runtime
                  .refreshCi(item.repository, item.pullRequestNumber, item.headSha, false, {
                    waitingMergeabilityLifetimeMs: waitingMergeabilityLifetimeMs(runtime.reconciliationIntervalMs),
                  })
                  .then(async (observation) => {
                    if (state.stopped) return;
                    const liveAfterRefresh = repositories.getEnabledRepository(item.repository.id);
                    if (
                      !liveAfterRefresh ||
                      liveAfterRefresh.managed === false ||
                      liveAfterRefresh.useWebhook !== true ||
                      liveAfterRefresh.managementRevision !== liveBeforeRefresh.managementRevision ||
                      !requiresPassedCi(liveAfterRefresh) ||
                      liveAfterRefresh.reviewConfigId !== item.repository.reviewConfigId ||
                      liveAfterRefresh.policyDigest !== item.repository.policyDigest
                    )
                      return;
                    if (!observation) return;
                    if (
                      observation.repositoryId !== item.repository.id ||
                      observation.pullRequestNumber !== item.pullRequestNumber ||
                      observation.headSha.toLowerCase() !== item.headSha.toLowerCase()
                    )
                      throw new Error("CI refresh did not return the webhook check's exact head");
                    const effective = withReviewAdmissionAuthority(repositories, observation);
                    const guard = (apply: () => void) =>
                      repositories.withManagedRepositoryRevision(item.repository.id, item.managementRevision!, () => {
                        if (
                          effective.requestAuthority === "assignment" &&
                          repositories.captureAssignmentMutationGeneration(
                            item.repository.id,
                            item.pullRequestNumber,
                          ) !== assignmentGeneration
                        )
                          return;
                        apply();
                      });
                    const ciPassed =
                      requiresPassedCi(item.repository) &&
                      effective.status === "PASSED" &&
                      !effective.running &&
                      !isPrOnlyCiObservation(effective);
                    if (ciPassed && dispatchPassedReview) await dispatchPassedReview(effective, guard);
                    else
                      guard(() => {
                        if (ciPassed) persistCiObservationSnapshot(repositories, effective);
                        else processCiObservation(repositories, effective);
                      });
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
          ingressIntent &&
          ingressRepository &&
          ingress &&
          webhook.event === "pull_request_review" &&
          ingressRepository.managed !== false &&
          ingressRepository.useWebhook === true &&
          webhookMatchesRepositoryHost(webhook, ingressRepository.githubHost)
        ) {
          const repository = ingressRepository;
          webhookAuthority = { id: repository.id, revision: repository.managementRevision };
          const authoritySnapshot = repositories.captureReviewRequestAuthority(
            repository.id,
            ingressIntent.pullRequestNumber,
          );
          const assignmentGeneration = repositories.captureAssignmentMutationGeneration(
            repository.id,
            ingressIntent.pullRequestNumber,
          );
          const effects: Array<() => void> = [];
          const deferEffect = (effect: () => void) => {
            effects.push(effect);
          };
          try {
            const first = await runtime.automaticReviewEligibility?.(
              policyRepository(repository),
              ingressIntent.pullRequestNumber,
              ingressIntent.headSha!,
              ingressIntent.baseSha,
              { deferCoverage: true, deferEffect },
            );
            const observation = first?.requested
              ? await runtime.refreshCi(
                  policyRepository(repository),
                  ingressIntent.pullRequestNumber,
                  ingressIntent.headSha!,
                  false,
                  {
                    waitingMergeabilityLifetimeMs: waitingMergeabilityLifetimeMs(runtime.reconciliationIntervalMs),
                    readOnly: true,
                    deferEffect,
                  },
                )
              : undefined;
            const fresh =
              observation?.baseSha === undefined
                ? undefined
                : await runtime.automaticReviewEligibility?.(
                    policyRepository(repository),
                    ingressIntent.pullRequestNumber,
                    ingressIntent.headSha!,
                    observation.baseSha,
                    { deferCoverage: true, deferEffect },
                  );
            const guarded = repositories.withLiveWebhookClaim(
              webhook.deliveryId,
              claimToken,
              repository.id,
              repository.managementRevision,
              () => {
                const current = repositories.getEnabledRepository(repository.id);
                const admitted = repositories.getActiveReviewJobForHead(
                  repository.id,
                  ingressIntent.pullRequestNumber,
                  ingressIntent.headSha!,
                );
                if (
                  current &&
                  current.reviewConfigId === repository.reviewConfigId &&
                  current.policyDigest === repository.policyDigest &&
                  current.githubHost === repository.githubHost &&
                  repositories.captureReviewRequestAuthority(repository.id, ingressIntent.pullRequestNumber) ===
                    authoritySnapshot
                ) {
                  const coverage = fresh?.deferredCoverage ?? first?.deferredCoverage;
                  if (
                    coverage &&
                    coverage.repositoryId === repository.id &&
                    coverage.pullRequestNumber === ingressIntent.pullRequestNumber &&
                    coverage.headSha.toLowerCase() === ingressIntent.headSha?.toLowerCase()
                  )
                    repositories.recordCompletedReviewSnapshot(coverage);
                  if (
                    reviewSnapshot &&
                    reviewSnapshot.repositoryId === repository.id &&
                    reviewSnapshot.pullRequestNumber === ingressIntent.pullRequestNumber &&
                    reviewSnapshot.headSha.toLowerCase() === ingressIntent.headSha?.toLowerCase()
                  ) {
                    repositories.recordCompletedReviewSnapshot(reviewSnapshot);
                    repositories.recordDiscoveryHealth(repository.id, "completed_reviews", "success");
                  }
                  if (!observation) for (const effect of effects) effect();
                }
                if (
                  !current ||
                  current.reviewConfigId !== repository.reviewConfigId ||
                  current.policyDigest !== repository.policyDigest ||
                  current.githubHost !== repository.githubHost ||
                  (fresh?.requestAuthority === "auto_self" &&
                    current.autoSelfReview !== true &&
                    admitted?.requestAuthority !== "auto_self") ||
                  !webhookMatchesRepositoryHost(webhook, repository.githubHost) ||
                  !first?.requested ||
                  !fresh?.requested ||
                  (fresh.requestAuthority !== "assignment" && fresh.requestAuthority !== "auto_self") ||
                  first.requestAuthority !== fresh.requestAuthority ||
                  (fresh.requestAuthority === "assignment" &&
                    repositories.captureAssignmentMutationGeneration(repository.id, ingressIntent.pullRequestNumber) !==
                      assignmentGeneration) ||
                  first.requestEpoch !== fresh.requestEpoch ||
                  first.autoSelfReviewUserId !== fresh.autoSelfReviewUserId ||
                  first.autoSelfReviewHost !== fresh.autoSelfReviewHost ||
                  !fresh.requestEpoch ||
                  !observation ||
                  observation.repositoryId !== repository.id ||
                  observation.pullRequestNumber !== ingressIntent.pullRequestNumber ||
                  observation.headSha.toLowerCase() !== ingressIntent.headSha?.toLowerCase() ||
                  observation.baseSha?.toLowerCase() !== ingressIntent.baseSha?.toLowerCase() ||
                  observation.reviewConfigId !== repository.reviewConfigId ||
                  !observation.observedDescriptionDigest ||
                  !observation.projectionDigest ||
                  !observation.intentProjection ||
                  repositories.captureReviewRequestAuthority(repository.id, ingressIntent.pullRequestNumber) !==
                    authoritySnapshot
                )
                  return;
                repositories.upsertReviewRequest({
                  repositoryId: repository.id,
                  pullRequestNumber: ingressIntent.pullRequestNumber,
                  headSha: observation.headSha,
                  requestAuthority: fresh.requestAuthority,
                  requestEpoch: fresh.requestEpoch,
                  ...(fresh.requestAuthority === "assignment" ? { requestedAt: fresh.requestEpoch } : {}),
                  ...(fresh.autoSelfReviewUserId === undefined
                    ? {}
                    : { autoSelfReviewUserId: fresh.autoSelfReviewUserId }),
                  ...(fresh.autoSelfReviewHost === undefined ? {} : { autoSelfReviewHost: fresh.autoSelfReviewHost }),
                  source: "webhook",
                });
                // Required CI must carry the policy under which it was observed.
                // Do not turn missing or stale provenance into current authority.
                if (
                  requiresPassedCi(repository) &&
                  (observation.policyDigest === undefined || observation.policyDigest !== current.policyDigest)
                ) {
                  if (persistCiObservationSnapshot(repositories, observation) !== undefined)
                    for (const effect of effects) effect();
                  return;
                }
                if (isPrOnlyCiObservation(observation)) {
                  processCiObservation(repositories, {
                    ...observation,
                    repositoryId: repository.id,
                    pullRequestNumber: ingressIntent.pullRequestNumber,
                    headSha: observation.headSha,
                    requestAuthority: fresh.requestAuthority,
                    requestEpoch: fresh.requestEpoch,
                    ...(fresh.autoSelfReviewUserId === undefined
                      ? {}
                      : { autoSelfReviewUserId: fresh.autoSelfReviewUserId }),
                    ...(fresh.autoSelfReviewHost === undefined ? {} : { autoSelfReviewHost: fresh.autoSelfReviewHost }),
                    ...(repository.reviewConfigId === undefined ? {} : { reviewConfigId: repository.reviewConfigId }),
                    ...(current.policyDigest === undefined ? {} : { policyDigest: current.policyDigest }),
                    ...(observation.snapshotKey === undefined && observation.baseSha !== undefined
                      ? {
                          snapshotKey: makeDescriptionSnapshotKey({
                            repositoryId: repository.id,
                            pullRequestNumber: ingressIntent.pullRequestNumber,
                            headSha: observation.headSha,
                            baseSha: observation.baseSha,
                            observedDescriptionDigest: observation.observedDescriptionDigest!,
                          }),
                        }
                      : {}),
                  });
                  for (const effect of effects) effect();
                  persistWaitingMergeability(repositories, observation);
                } else {
                  const recorded = repositories.recordCiObservationWithAuthority({
                    repositoryId: repository.id,
                    pullRequestNumber: ingressIntent.pullRequestNumber,
                    headSha: observation.headSha,
                    status: observation.status,
                    ...(observation.ciSnapshotCursor === undefined
                      ? {}
                      : { ciSnapshotCursor: observation.ciSnapshotCursor }),
                    requestAuthority: fresh.requestAuthority,
                    running: observation.running === true,
                    ciApprovalWaiting: observation.ciApprovalWaiting === true,
                    ...failedCheckNames(observation),
                    ...ciProofMetadata(observation),
                    ...(observation.sourceUrl === undefined ? {} : { sourceUrl: observation.sourceUrl }),
                    identity: {
                      baseSha: observation.baseSha!,
                      reviewConfigId: repository.reviewConfigId!,
                      ...(current.policyDigest === undefined ? {} : { policyDigest: current.policyDigest }),
                      requestEpoch: fresh.requestEpoch,
                      ...(fresh.autoSelfReviewUserId === undefined
                        ? {}
                        : { autoSelfReviewUserId: fresh.autoSelfReviewUserId }),
                      ...(fresh.autoSelfReviewHost === undefined
                        ? {}
                        : { autoSelfReviewHost: fresh.autoSelfReviewHost }),
                      ...(observation.ciFingerprint === undefined ? {} : { ciFingerprint: observation.ciFingerprint }),
                      observedDescriptionDigest: observation.observedDescriptionDigest,
                      projectionDigest: observation.projectionDigest,
                    },
                    force: true,
                    ...(observation.ciFingerprint === undefined
                      ? {}
                      : { authorizationFingerprint: observation.ciFingerprint }),
                    observationPolicy: observation,
                    descriptionSnapshot: {
                      repositoryId: repository.id,
                      pullRequestNumber: ingressIntent.pullRequestNumber,
                      headSha: observation.headSha,
                      baseSha: observation.baseSha!,
                      observedDescriptionDigest: observation.observedDescriptionDigest,
                      projectionDigest: observation.projectionDigest,
                      projection: observation.intentProjection,
                    },
                  });
                  if (!recorded.stale && !recorded.paused) {
                    for (const effect of effects) effect();
                    persistWaitingMergeability(repositories, observation);
                  }
                }
              },
            );
            if (!guarded.applied) {
              const settled = repositories.settleFailedWebhookDelivery(
                webhook.deliveryId,
                claimToken,
                repository.managementRevision === undefined
                  ? undefined
                  : { id: repository.id, revision: repository.managementRevision },
              );
              if (settled === "processed") return;
              throw new WebhookClaimLostError(webhook.deliveryId);
            }
          } catch (error) {
            repositories.withLiveWebhookClaim(
              webhook.deliveryId,
              claimToken,
              repository.id,
              repository.managementRevision,
              () => {
                for (const effect of effects) effect();
              },
            );
            // A failed combined guard can mean either claim loss or a revoked
            // management generation. The outer settlement distinguishes them atomically.
            throw error;
          }
        }
        if (
          ingressIntent &&
          ingressRepository &&
          ingress &&
          webhook.event !== "pull_request_review" &&
          !pendingRequestChanged
        ) {
          const current = repositories.getEnabledRepository(ingressRepository.id);
          if (
            current &&
            current.managed !== false &&
            current.useWebhook === true &&
            current.managementRevision === ingressRepository.managementRevision &&
            webhookMatchesRepositoryHost(webhook, current.githubHost)
          ) {
            assertClaim();
            webhookAuthority = { id: ingressRepository.id, revision: ingressRepository.managementRevision };
            await ingress.dispatch(ingressIntent, (apply) => {
              const guarded = repositories.withLiveWebhookClaim(
                webhook.deliveryId,
                claimToken,
                ingressRepository.id,
                ingressRepository.managementRevision,
                apply,
              );
              if (!guarded.applied) throw new Error("Webhook admission authority is no longer current");
            });
          }
        }
        if (
          webhook.event === "pull_request" ||
          webhook.event === "pull_request_review" ||
          webhook.event === "check_run" ||
          webhook.event === "check_suite"
        ) {
          runtime.metrics?.webhookEvent(
            webhook.event,
            pending || reviewSnapshot || handledCheck ? "accepted" : "ignored",
          );
        }
        assertClaim();
        repositories.markWebhookProcessed(webhook.deliveryId, claimToken);
      },
    );
  } catch (error) {
    if (!(error instanceof WebhookClaimLostError)) {
      const outcome = repositories.settleFailedWebhookDelivery(
        webhook.deliveryId,
        claimToken,
        webhookAuthority?.revision === undefined
          ? undefined
          : { id: webhookAuthority.id, revision: webhookAuthority.revision },
      );
      if (outcome === "processed") return;
      if (outcome === "lost") throw new WebhookClaimLostError(webhook.deliveryId, { cause: error });
    }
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
