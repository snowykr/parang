
import { canonicalizeJson, sha256Hex, type JsonValue } from "../contracts/canonical.js";

export type Provider = "github";
export type CiStatus = "PENDING" | "PASSED" | "FAILED" | "CANCELLED";
export type JobState = "QUEUED" | "RUNNING" | "COMPLETED" | "FAILED" | "CANCELLED";
export type Verdict = "OWNER_CONFIRMATION_REQUIRED" | "CHANGES_REQUESTED" | "APPROVED";

/**
 * Stable evidence used to decide whether a requested exact-head review may
 * enter the controller.  Observation timestamps and CI row ids are
 * deliberately absent: rediscovery of the same request/evidence must not
 * manufacture a new execution epoch.
 */
export interface ReviewEvidenceEpoch {
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  readonly headSha: string;
  readonly baseSha: string;
  readonly reviewConfigId: string;
  readonly policyDigest?: string;
  readonly requestEpoch?: string;
  readonly ciFingerprint?: string;
  /** Full observed PR-description identity, when description evidence is wired. */
  readonly observedDescriptionDigest?: string;
  /** Retained bounded projection identity, when description evidence is wired. */
  readonly projectionDigest?: string;
  /** SHA-256 digest of the canonical fields above. */
  readonly digest: string;
}

export type ReviewCompletionKind =
  | "completed_publication"
  | "stale_head"
  | "stale_base"
  | "stale_request"
  | "stale_policy"
  | "ci_running"
  | "review_request_removed"
  | "retryable_lane_runtime_failure"
  | "lane_exhausted"
  | "publication_reconciliation"
  | "publication_duplicate"
  | "claim_cancelled"
  | "operator_stopped";

export type ReviewCompletionRetry = "none" | "controller" | "publication" | "defer";

/** Closed, durable execution disposition.  `detail` is bounded by storage. */
export interface ReviewCompletion {
  readonly kind: ReviewCompletionKind;
  readonly code: string;
  readonly detail: JsonValue;
  readonly retry: ReviewCompletionRetry;
  readonly phase: "admission" | "controller" | "publication" | "reconciliation" | "operator";
  readonly evidenceEpoch?: string;
  readonly requestEpoch?: string;
  readonly ciFingerprint?: string;
  readonly policyDigest?: string;
  readonly retryNotBefore?: string;
}
export type ReviewExecutionOutcome = ReviewCompletion;

/** Host-owned production tree outcome. A tree is retried only through a
 * durable lane retry permit; this record never authorizes a whole-tree retry. */
export interface NativeReviewTreeExecution {
  readonly schemaVersion: 2;
  readonly treeId: string;
  readonly snapshotDigest: string;
  readonly state: ReviewAgentTreeV2["state"];
  readonly acceptedCompleteLanes: readonly ReviewTreeLaneV2[];
  readonly retryableLanes: readonly ReviewTreeLaneV2[];
  readonly publicationIntentId?: string;
}

export function nativeReviewTreeActionKey(verdict: Exclude<Verdict, "OWNER_CONFIRMATION_REQUIRED">, evidenceEpoch?: string): string {
  if (evidenceEpoch === undefined || evidenceEpoch.length === 0) return `publish:${verdict}`;
  return `publish:${verdict}:${evidenceEpoch}`;
}

/** Rejects contradictory typed outcomes before they can become durable state. */
export function assertReviewCompletion(outcome: ReviewCompletion): void {
  const staleCodes = new Set(["head_changed", "base_changed", "description_changed", "request_not_active", "review_config_changed", "controller_policy_changed", "ci_not_authorized", "publication_marker_absent", "self_review_unpublishable"]);
  if (outcome.kind === "completed_publication" && (outcome.retry !== "none" || !new Set(["publication_confirmed", "publication_reconciled"]).has(outcome.code))) throw new TypeError("completed publication has an invalid code or retry direction");
  if ((outcome.kind === "stale_head" || outcome.kind === "stale_base" || outcome.kind === "stale_request" || outcome.kind === "stale_policy" || outcome.kind === "review_request_removed") && (!staleCodes.has(outcome.code) || outcome.retry !== "none")) throw new TypeError("stale review outcome has an invalid code or retry direction");
  if (outcome.kind === "ci_running" && (outcome.code !== "ci_running" || outcome.retry !== "defer")) throw new TypeError("CI-running outcome must defer with ci_running code");
  if (outcome.kind === "publication_reconciliation" && outcome.code !== "publication_ambiguous") throw new TypeError("publication reconciliation requires publication_ambiguous code");
  if (outcome.kind === "publication_duplicate" && outcome.code !== "publication_duplicate_active") throw new TypeError("publication duplicate requires publication_duplicate_active code");
  if ((outcome.kind === "publication_reconciliation" || outcome.kind === "publication_duplicate") && outcome.retry !== "publication") throw new TypeError("publication reconciliation outcome must remain publication-only");
  if (outcome.kind === "lane_exhausted" && (outcome.code !== "controller_lanes_exhausted" || outcome.retry !== "none" || outcome.phase !== "controller" || outcome.detail === null || Array.isArray(outcome.detail) || typeof outcome.detail !== "object" || ((outcome.detail as { readonly phase?: unknown }).phase !== undefined && (outcome.detail as { readonly phase?: unknown }).phase !== "controller") || ((outcome.detail as { readonly code?: unknown }).code !== undefined && (outcome.detail as { readonly code?: unknown }).code !== "controller_lanes_exhausted"))) throw new TypeError("lane exhaustion must be a closed controller disposition");

  if (outcome.kind === "operator_stopped" || outcome.kind === "claim_cancelled") {
    if (outcome.retry !== "none") throw new TypeError("operator/claim cancellation cannot retry");
  }
}

export type PublicationIntentState = "PENDING" | "DEFERRED" | "AMBIGUOUS" | "RECONCILING" | "COMPLETED" | "RELEASED";

/** Description evidence carried by publication boundaries created after the
 * description snapshot store was introduced.  Legacy publication rows omit
 * all three fields and therefore cannot be treated as current evidence. */
export interface PublicationDescriptionIdentity {
  readonly observedDescriptionDigest: string;
  readonly projectionDigest: string;
  readonly descriptionSnapshotKey: string;
}

/** Typed input required for a new description-bound publication boundary. */
export interface PublicationDescriptionIdentityInput {
  readonly observedDescriptionDigest: string;
  readonly projectionDigest: string;
  readonly snapshotKey: string;
}

export interface ReviewPublicationIntent {
  readonly id: string;
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  readonly headSha: string;
  readonly baseSha: string;
  readonly reviewConfigId: string;
  readonly policyDigest?: string;
  readonly evidenceEpoch: string;
  readonly requestEpoch?: string;
  readonly ciFingerprint?: string;
  /** Full observed PR-description identity, absent on legacy rows. */
  readonly observedDescriptionDigest?: string;
  /** Retained bounded projection identity, absent on legacy rows. */
  readonly projectionDigest?: string;
  /** Stable key for the bounded description snapshot, absent on legacy rows. */
  readonly descriptionSnapshotKey?: string;
  readonly actionKey: string;
  readonly verdict: Exclude<Verdict, "OWNER_CONFIRMATION_REQUIRED">;
  readonly body: string;
  readonly jobId?: string;
  readonly state: PublicationIntentState;
  readonly detail?: JsonValue;
  readonly lastError?: string;
  readonly retryNotBefore?: string;
  readonly retryCount?: number;
  readonly retryLimit?: number;
}

/** Exact legacy cancellation signature handled by the bounded startup migration. */
export const LEGACY_PUBLICATION_STALE_ERROR = "Formal review publication became stale" as const;

export type LegacyPublicationStaleActionState = "RESERVED" | "AMBIGUOUS" | "COMPLETED" | "RELEASED";

export interface LegacyPublicationStaleAction {
  readonly actionKey: string;
  readonly state: LegacyPublicationStaleActionState;
  readonly jobId?: string;
  readonly evidenceEpoch?: string;
  readonly detail?: JsonValue;
}

export interface LegacyPublicationStaleIntent {
  readonly id: string;
  readonly actionKey: string;
  readonly state: PublicationIntentState;
  readonly evidenceEpoch: string;
  readonly baseSha: string;
  readonly reviewConfigId: string;
  readonly policyDigest?: string;
  readonly requestEpoch?: string;
  readonly ciFingerprint?: string;
  readonly observedDescriptionDigest?: string;
  readonly projectionDigest?: string;
  readonly descriptionSnapshotKey?: string;
  readonly verdict: Exclude<Verdict, "OWNER_CONFIRMATION_REQUIRED">;
  readonly body: string;
  readonly jobId?: string;
  readonly retryNotBefore?: string;
  readonly detail?: JsonValue;
}

export interface LegacyPublicationStaleCandidate {
  readonly jobId: string;
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  readonly headSha: string;
  readonly baseSha: string;
  readonly reviewConfigId: string;
  readonly priority: number;
  readonly requestedAt: string;
  readonly error: typeof LEGACY_PUBLICATION_STALE_ERROR;
  readonly completionCode?: string;
  readonly publicationCommittedAt?: string;
  readonly requestEpoch?: string;
  readonly evidenceEpoch?: string;
  readonly ciFingerprint?: string;
  readonly policyDigest?: string;
  /** Full observed PR-description identity, absent on legacy rows. */
  readonly observedDescriptionDigest?: string;
  /** Retained bounded projection identity, absent on legacy rows. */
  readonly projectionDigest?: string;
  readonly historicalDetail?: JsonValue;
  readonly actions: readonly LegacyPublicationStaleAction[];
  readonly intents: readonly LegacyPublicationStaleIntent[];
}

export type LegacyPublicationStaleLocalClassification =
  | { readonly kind: "completed"; readonly detail: JsonValue }
  | { readonly kind: "reconciling"; readonly actionKey: string; readonly verdict: Exclude<Verdict, "OWNER_CONFIRMATION_REQUIRED">; readonly body: string; readonly evidenceEpoch: string; readonly detail: JsonValue }
  | { readonly kind: "publication_resume"; readonly intentId: string; readonly retryNotBefore?: string; readonly detail: JsonValue }
  | { readonly kind: "controller_admission" }
  | { readonly kind: "unprovable"; readonly code: "legacy_publication_unprovable"; readonly detail: JsonValue };

export type LegacyPublicationStaleRemoteDecision =
  | { readonly kind: "controller_requeued"; readonly snapshotId: string; readonly baseSha: string; readonly evidenceEpoch: string; readonly requestEpoch?: string; readonly ciFingerprint?: string; readonly policyDigest?: string; readonly detail?: JsonValue }
  | { readonly kind: "terminal"; readonly code: "request_not_active" | "head_changed" | "base_changed" | "review_config_changed" | "controller_policy_changed" | "ci_running" | "ci_not_authorized" | "legacy_publication_unprovable"; readonly detail?: JsonValue }
  /** The remote read was rate/transient limited; leave the candidate for a later turn. */
  | { readonly kind: "defer" };

export type LegacyPublicationStaleMigrationOutcome =
  | "resolved"
  | "reconciling"
  | "publication_resume"
  | "controller_requeued"
  | "terminal"
  | "already_applied"
  | "not_found"
  | "live_conflict"
  | "deferred";

export type RequestedReviewCiDisposition = "awaiting_ci" | "awaiting_admission";

export interface RepositoryInput {
  readonly id: string;
  readonly provider: Provider;
  readonly externalId: string;
  readonly owner: string;
  readonly name: string;
  readonly defaultBranch: string;
  readonly enabled?: boolean;
  readonly useWebhook?: boolean;
  readonly ciSource?: "rest_check_runs" | "graphql_status_check_rollup";
  readonly requirePassedCi?: boolean;
  readonly requiredCiChecks?: readonly string[];
  readonly commentOnSelfReview?: boolean;

  readonly reviewConfigId?: string;
  readonly githubHost?: string;
  readonly webhookUrl?: string;
  readonly webhookId?: number;
  readonly webhookState?: "disabled" | "enabling" | "enabled" | "enable_retry" | "disabling" | "cleanup_pending";
  readonly webhookLastError?: string;
  readonly webhookAttempts?: number;
  readonly webhookNextAttemptAt?: string;
}

export interface ReviewJob {
  readonly id: string;
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  readonly headSha: string;
  readonly baseSha: string;
  readonly reviewConfigId: string;
  readonly state: JobState;
  readonly priority: number;
  readonly requestedAt: string;
  /** Durable admission authority: authenticated reviewer assignment or explicit manual request. */
  readonly requestAuthority?: "assignment" | "manual";
  readonly claimToken?: string;
  /** Stable request/evidence identity used to suppress same-epoch re-entry. */
  readonly evidenceEpoch?: string;
  readonly requestEpoch?: string;
  readonly ciFingerprint?: string;
  readonly policyDigest?: string;
  /** Full observed PR-description identity, absent on legacy rows. */
  readonly observedDescriptionDigest?: string;
  /** Retained bounded projection identity, absent on legacy rows. */
  readonly projectionDigest?: string;
  readonly completionCode?: string;
  readonly retryNotBefore?: string;
}
export interface DashboardJob {
  readonly id: string;
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  /** Exact GitHub pull-request URL derived from the configured repository. */
  readonly pullRequestUrl: string;
  readonly headSha: string;
  readonly baseSha: string;
  readonly state: JobState;
  readonly priority: number;
  readonly requestedAt: string;
  readonly startedAt?: string;
  readonly finishedAt?: string;
  readonly evidenceEpoch?: string;
  readonly error?: string;
  /** Stable typed terminal/deferred/reconciliation code. */
  readonly completionCode?: string;
  readonly retryNotBefore?: string;
  readonly publicationState?: PublicationIntentState;
  readonly cancellable: boolean;
  /** Failed work may be retried only when no publication crossed the commit boundary. */
  readonly retryable?: boolean;
}
export interface DashboardConcurrency {
  readonly target: number;
  readonly active: number;
}
export interface DashboardWaitingCi {
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  /** Exact GitHub pull-request URL derived from the configured repository. */
  readonly pullRequestUrl: string;
  readonly headSha: string;
  readonly status: "PENDING" | "FAILED";
}
export type CompletedReviewStatus = "RESOLVED" | "STALE" | "MERGED";
export type CompletedReviewState = "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED";
export interface DashboardCompletedReview {
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  /** Exact GitHub pull-request URL derived from the configured repository. */
  readonly pullRequestUrl: string;
  readonly headSha: string;
  readonly reviewState: CompletedReviewState;
  readonly submittedAt: string;
  readonly tag?: "MERGED WITHOUT FIX";
}

/**
 * One server-owned dashboard identity.  The discriminator is deliberately
 * independent from durable job state so the renderer cannot reconstruct or
 * rank competing feeds.  Every card is keyed by repository and pull request
 * number and carries the exact head that authorised the projection.
 */
export type DashboardCardKind =
  | "REQUESTED_AWAITING_CI"
  | "REQUESTED_AWAITING_ADMISSION"
  | "CI_BLOCKED"
  | "QUEUED"
  | "RUNNING"
  | "PUBLICATION_RECONCILING"
  | "PUBLICATION_RETRYING"
  | "COMPLETED"
  | "INACTIVE";

export interface DashboardCardBase {
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  readonly pullRequestUrl: string;
  readonly headSha: string;
  readonly authorLogin?: string;
  readonly requestedAt?: string;
  readonly requestEpoch?: string;
  readonly evidenceEpoch?: string;
  readonly jobId?: string;
  readonly priority?: number;
  readonly cancellable: boolean;
  readonly retryable?: boolean;
  /** Durable publication boundary state, when publication rather than request admission owns the card. */
  readonly publicationState?: PublicationIntentState;
}

export interface DashboardRequestedAwaitingCiCard extends DashboardCardBase {
  readonly kind: "REQUESTED_AWAITING_CI";
  readonly lane: "Queued";
  readonly tag: "REVIEW REQUESTED";
  readonly copy: "Review requested · awaiting CI observation.";
  readonly ciStatus?: CiStatus;
}

export interface DashboardRequestedAwaitingAdmissionCard extends DashboardCardBase {
  readonly kind: "REQUESTED_AWAITING_ADMISSION";
  readonly lane: "Queued";
  readonly tag: "CI OBSERVED";
  readonly copy: "CI observed · awaiting admission.";
  readonly ciStatus: CiStatus;
}

export interface DashboardCiBlockedCard extends DashboardCardBase {
  readonly kind: "CI_BLOCKED";
  readonly lane: "Queued";
  readonly tag: "CI BLOCKED";
  readonly copy: "CI checks are not authorized for review.";
  readonly ciStatus: Exclude<CiStatus, "PASSED" | "PENDING">;
}

export type DashboardQueuedGate =
  | { readonly kind: "NONE"; readonly tag: "QUEUED"; readonly copy: "Queued for review."; readonly retryNotBefore?: never }
  | { readonly kind: "CI_RUNNING"; readonly tag: "CI RUNNING"; readonly copy: "Waiting for CI checks to finish."; readonly retryNotBefore?: string }
  | { readonly kind: "RATE_LIMITED"; readonly tag: "RATE LIMITED"; readonly copy: "Retry deferred by the controller."; readonly retryNotBefore: string }
  | { readonly kind: "PUBLICATION_RETRY"; readonly tag: "PUBLICATION RETRY"; readonly copy: "Publication retry is deferred."; readonly retryNotBefore?: string }
  | { readonly kind: "PUBLICATION_RECONCILIATION"; readonly tag: "PUBLICATION RECONCILIATION"; readonly copy: "Publication requires reconciliation."; readonly retryNotBefore?: never };

export interface DashboardQueuedCard extends DashboardCardBase {
  readonly kind: "QUEUED";
  readonly lane: "Queued";
  readonly gate: DashboardQueuedGate;
  readonly tag: DashboardQueuedGate["tag"];
  readonly copy: DashboardQueuedGate["copy"];
  readonly retryNotBefore?: string;
  readonly error?: string;
}

export interface DashboardRunningCard extends DashboardCardBase {
  readonly kind: "RUNNING";
  readonly lane: "In progress";
  readonly tag: "IN PROGRESS";
  readonly copy: "Review is running.";
  readonly claimEpoch: string;
}

export interface DashboardPublicationReconcilingCard extends DashboardCardBase {
  readonly kind: "PUBLICATION_RECONCILING";
  readonly lane: "In progress";
  readonly tag: "PUBLICATION RECONCILIATION";
  readonly copy: "Publication requires reconciliation.";
}

export interface DashboardPublicationRetryingCard extends DashboardCardBase {
  readonly kind: "PUBLICATION_RETRYING";
  readonly lane: "In progress";
  readonly tag: "PUBLICATION RETRY";
  readonly copy: "Publication retry is deferred.";
  readonly retryNotBefore?: string;
}

export interface DashboardCompletedCard extends DashboardCardBase {
  readonly kind: "COMPLETED";
  readonly lane: "Completed" | "Inactive";
  readonly tag: "APPROVED" | "CHANGES REQUESTED" | "COMMENTED" | "MERGED WITHOUT FIX";
  readonly copy: "Review completed." | "Merged without a fix.";
  readonly reviewState: CompletedReviewState;
  readonly submittedAt: string;
  readonly mergedWithoutFix?: boolean;
  /** Whether completion is locally observed before remote verification or marker-verified. */
  readonly completionSource?: DashboardCompletionSource;
}

export type DashboardCompletionSource = "LOCAL_PROVISIONAL" | "LOCAL_VERIFIED" | "REMOTE_VERIFIED";

export interface DashboardInactiveCard extends DashboardCardBase {
  readonly kind: "INACTIVE";
  readonly lane: "Inactive";
  readonly tag: "FAILED" | "STOPPED" | "CANCELLED";
  readonly reason: string;
  readonly error?: string;
}

export type DashboardCard =
  | DashboardRequestedAwaitingCiCard
  | DashboardRequestedAwaitingAdmissionCard
  | DashboardCiBlockedCard
  | DashboardQueuedCard
  | DashboardRunningCard
  | DashboardPublicationReconcilingCard
  | DashboardPublicationRetryingCard
  | DashboardCompletedCard
  | DashboardInactiveCard;
export interface ReviewRequestProjection {
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  readonly headSha: string;
  readonly requestedAt?: string;
  readonly requestEpoch?: string;
  readonly source: "webhook" | "poll";
  readonly observedAt: string;
}
export interface DashboardRequestedReview {
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  readonly pullRequestUrl: string;
  readonly headSha: string;
  readonly requestedAt?: string;
  readonly requestEpoch?: string;
  readonly source: "webhook" | "poll";
  /** Whether exact-head CI has been observed but admission is not yet allowed. */
  readonly ciDisposition?: RequestedReviewCiDisposition;
  readonly ciStatus?: CiStatus;
}
export interface MergedReviewDismissal {
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  readonly headSha: string;
  readonly submittedAt: string;
  readonly dismissedAt: string;
}
export type DismissMergedReviewOutcome = "dismissed" | "not_found" | "conflict";
/** Dashboard-only completed-card presentation dismissal; it never changes PR or review lifecycle state. */
export type DismissCompletedCardOutcome = "dismissed" | "not_found" | "conflict";
export type RetryReviewOutcome =
  | "requeued"
  | "not_found"
  | "terminal"
  | "blocked_publication_committed"
  | "blocked_cancelled"
  | "blocked_stale"
  | "ci_blocked";

export interface RetryableFailedJob {
  readonly id: string;
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  readonly headSha: string;
  readonly baseSha: string;
  readonly reviewConfigId: string;
  readonly priority: number;
  readonly error?: string;
  readonly completionCode?: string;
  readonly evidenceEpoch?: string;
  readonly requestEpoch?: string;
  readonly ciFingerprint?: string;
  readonly policyDigest?: string;
  readonly observedDescriptionDigest?: string;
  readonly projectionDigest?: string;
  readonly publicationCommittedAt: boolean;
}

const NON_RETRYABLE_COMPLETION_CODES = new Set([
  "request_not_active", "review_request_removed", "head_changed", "base_changed", "description_changed", "review_config_changed",
  "controller_policy_changed", "ci_running", "ci_not_authorized", "controller_lanes_exhausted", "snapshot_capacity_exceeded",
  "native_tree_runtime_failure", "native_tree_incomplete", "completed_tree_synthesis_unavailable",
  "publication_ambiguous", "publication_duplicate_active", "publication_reconciliation", "publication_retry_exhausted", "legacy_publication_unprovable",
  "self_review_unpublishable", "claim_cancelled", "operator_stopped", "cancelled_by_dashboard", "cancelled_by_chat",
]);

/** Single server-side retry allow-list shared by dashboard projection and retry controller. */
export function isRetryableReviewFailure(error: string | undefined, completionCode?: string): boolean {
  // Owner confirmation is a terminal human decision. It is deliberately not
  // a retry authority; only durable native lane permits may re-enter work.
  if (error === "owner_confirmation_required") return false;
  if (completionCode !== undefined && NON_RETRYABLE_COMPLETION_CODES.has(completionCode)) return false;
  if (error === undefined || error.length === 0) return false;
  if (/(?:cancelled|publication|duplicate|ambiguous|committed|stale|merged|closed|draft|review request|ci\b|check\b|policy|review[_ -]?config|config drift)/i.test(error)) return false;
  if (/(?:all (?:review )?lanes exhausted|transient retry budgets|controller[_ -]+lanes[_ -]+exhausted|lane context (?:is not JSON data|contains a non-(?:JSON value|finite number))|(?:native|completed)[_ -]tree)/i.test(error)) return false;
  if (/(?:synthesis rejected|synthesis could not be durably accepted|evidence digest|schema|malformed|must be|exactly one|controller (?:omitted|capability|must)|capability catalog)/i.test(error)) return false;
  return /(?:lane|sandbox|broker|timeout|timed out|network|github|gh\b|transport|worker|protocol|synthesis|controller|5\d\d|ECONN|EAI_)/i.test(error);
}
export interface CompletedReviewSnapshot {
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  readonly headSha: string;
  readonly status: CompletedReviewStatus;
  readonly reviewState?: CompletedReviewState;
  readonly staleReason?: string;
  readonly submittedAt?: string;
  readonly observedAt?: string;
}
export interface CompletedReviewObservation {
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  readonly headSha: string;
  readonly status: CompletedReviewStatus;
  readonly reviewState?: CompletedReviewState;
  readonly staleReason?: string;
  readonly submittedAt?: string;
  readonly observedAt?: string;
}
export interface DashboardStatus {
  /** Exactly one typed card per projected repository/pull-request identity. */
  readonly cards: readonly DashboardCard[];
  /** Running and queued jobs are followed by failed and user-stopped jobs for the Inactive lane. */
  readonly jobs: readonly DashboardJob[];
  readonly waitingForCi: readonly DashboardWaitingCi[];
  readonly completedReviews: readonly DashboardCompletedReview[];
  /** Current verified review requests with no higher-precedence evidence yet. */
  readonly requested: readonly DashboardRequestedReview[];
  readonly queueDepth: number;
  readonly concurrency: DashboardConcurrency;
}
export interface OutboxMessage {
  readonly id: string;
  readonly topic: string;
  readonly payloadJson: string;
  readonly attempts: number;
  readonly claimToken: string;
}
export interface ActionReservation {
  readonly claimToken: string;
}
export interface StartupReconciliation {
  readonly recoveredReviewJobs: number;
  readonly recoveredOutboxMessages: number;
  /** Claimed deliveries made available for an idempotent replay. */
  readonly recoveredWebhookDeliveries?: number;
  /** Controller-owned lanes made terminal because their owning process is gone. */
  readonly reapedLaneAllocations?: number;
  /** Incomplete controller sessions cancelled with their lanes. */
  readonly cancelledReviewSessions?: number;
  readonly ambiguousActions: number;
}
export interface AmbiguousActionReservation {
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  readonly headSha: string;
  readonly actionKey: string;
  readonly observedDescriptionDigest?: string;
  readonly projectionDigest?: string;
  readonly descriptionSnapshotKey?: string;
}
export interface PublicationReconciliationAction extends AmbiguousActionReservation {
  readonly state: "RESERVED" | "AMBIGUOUS" | "COMPLETED" | "RELEASED";
  readonly intentState?: PublicationIntentState;
  readonly jobId?: string;
  readonly evidenceEpoch?: string;
}
export interface PendingCiObservation {
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  readonly headSha: string;
  /** Current verified request timestamp, when this exact head is requested. */
  readonly reviewRequestAt?: string;
  readonly requestEpoch?: string;
  readonly ciFingerprint?: string;
  readonly requestAuthority?: "assignment" | "manual";
}
export interface ReviewIdentity {
  readonly baseSha: string;
  readonly reviewConfigId: string;
  readonly policyDigest?: string;
  readonly requestEpoch?: string;
  readonly ciFingerprint?: string;
  readonly observedDescriptionDigest?: string;
  readonly projectionDigest?: string;
}

/**
 * Description-bound identity is current only when both digests are present
 * and already normalized to lowercase SHA-256 values. Legacy rows may omit
 * either field and must fail closed without inventing evidence.
 */
export function descriptionIdentityIsCurrent(identity: {
  readonly observedDescriptionDigest?: string | null;
  readonly projectionDigest?: string | null;
}): identity is {
  readonly observedDescriptionDigest: string;
  readonly projectionDigest: string;
} {
  return typeof identity.observedDescriptionDigest === "string"
    && typeof identity.projectionDigest === "string"
    && /^[0-9a-f]{64}$/.test(identity.observedDescriptionDigest)
    && /^[0-9a-f]{64}$/.test(identity.projectionDigest);
}

function snapshotSha(value: string): boolean {
  if (value.length !== 40 && value.length !== 64) return false;
  for (const character of value) {
    const code = character.charCodeAt(0);
    const hexadecimal = (code >= 48 && code <= 57) || (code >= 97 && code <= 102);
    if (!hexadecimal) return false;
  }
  return true;
}

function snapshotDecimal(value: string): boolean {
  if (value.length === 0) return false;
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (code < 48 || code > 57) return false;
  }
  return value[0] !== "0";
}

function snapshotKeyParts(value: string): {
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  readonly headSha: string;
  readonly baseSha: string;
  readonly observedDescriptionDigest: string;
} | undefined {
  const digestSeparator = value.lastIndexOf(":");
  if (digestSeparator <= 0) return undefined;
  const observedDescriptionDigest = value.slice(digestSeparator + 1);
  const beforeDigest = value.slice(0, digestSeparator);
  const baseSeparator = beforeDigest.lastIndexOf(":");
  if (baseSeparator <= 0) return undefined;
  const baseSha = beforeDigest.slice(baseSeparator + 1);
  const beforeBase = beforeDigest.slice(0, baseSeparator);
  const headSeparator = beforeBase.lastIndexOf(":");
  if (headSeparator <= 0) return undefined;
  const headSha = beforeBase.slice(headSeparator + 1);
  const beforeHead = beforeBase.slice(0, headSeparator);
  const pullRequestSeparator = beforeHead.lastIndexOf(":");
  if (pullRequestSeparator <= 0) return undefined;
  const repositoryId = beforeHead.slice(0, pullRequestSeparator);
  const pullRequestText = beforeHead.slice(pullRequestSeparator + 1);
  if (repositoryId.length === 0 || !snapshotDecimal(pullRequestText)) return undefined;
  const pullRequestNumber = Number(pullRequestText);
  if (!Number.isSafeInteger(pullRequestNumber) || !snapshotSha(headSha) || !snapshotSha(baseSha) || observedDescriptionDigest.length !== 64 || !snapshotSha(observedDescriptionDigest)) return undefined;
  return { repositoryId, pullRequestNumber, headSha, baseSha, observedDescriptionDigest };
}

/**
 * Publication/reconciliation identity is current only when the two digests
 * and the stable snapshot key are all present.  This deliberately rejects
 * legacy rows without manufacturing an identity from mutable or historical
 * data.
 */
export function publicationDescriptionIdentityIsCurrent(identity: {
  readonly observedDescriptionDigest?: string | null;
  readonly projectionDigest?: string | null;
  readonly descriptionSnapshotKey?: string | null;
  readonly repositoryId?: string | null;
  readonly pullRequestNumber?: number | null;
  readonly headSha?: string | null;
  readonly baseSha?: string | null;
}): identity is PublicationDescriptionIdentity {
  const observedDescriptionDigest = identity.observedDescriptionDigest;
  const projectionDigest = identity.projectionDigest;
  const descriptionSnapshotKey = identity.descriptionSnapshotKey;
  if (typeof observedDescriptionDigest !== "string" || typeof projectionDigest !== "string" || !descriptionIdentityIsCurrent({ observedDescriptionDigest, projectionDigest }) || typeof descriptionSnapshotKey !== "string") return false;
  const context = [identity.repositoryId, identity.pullRequestNumber, identity.headSha, identity.baseSha];
  if (context.some((component) => component !== undefined)) {
    if (typeof identity.repositoryId !== "string" || identity.repositoryId.length === 0 || typeof identity.pullRequestNumber !== "number" || !Number.isSafeInteger(identity.pullRequestNumber) || identity.pullRequestNumber < 1 || typeof identity.headSha !== "string" || typeof identity.baseSha !== "string" || !snapshotSha(identity.headSha.toLowerCase()) || !snapshotSha(identity.baseSha.toLowerCase())) return false;
    return descriptionSnapshotKey === makeDescriptionSnapshotKey({
      repositoryId: identity.repositoryId,
      pullRequestNumber: identity.pullRequestNumber,
      headSha: identity.headSha,
      baseSha: identity.baseSha,
      observedDescriptionDigest,
    });
  }
  const parts = snapshotKeyParts(descriptionSnapshotKey);
  return parts !== undefined && parts.observedDescriptionDigest === observedDescriptionDigest;
}

/** Canonical opaque identity for one durable bounded PR-description snapshot. */
export function makeDescriptionSnapshotKey(identity: {
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  readonly headSha: string;
  readonly baseSha: string;
  readonly observedDescriptionDigest: string;
}): string {
  return `${identity.repositoryId}:${identity.pullRequestNumber}:${identity.headSha.toLowerCase()}:${identity.baseSha.toLowerCase()}:${identity.observedDescriptionDigest.toLowerCase()}`;
}

/** Maximum UTF-8 size of one canonical bounded PR-description projection. */
export const MAX_REVIEW_DESCRIPTION_PROJECTION_BYTES = 65_536;

/** Exact-head identity used by the durable PR-description evidence store. */
export interface ReviewDescriptionSnapshotIdentity {
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  readonly headSha: string;
  readonly baseSha: string;
  readonly observedDescriptionDigest: string;
}

export interface ReviewDescriptionProjectionField {
  readonly text: string;
  readonly retainedUtf8Bytes: number;
  readonly totalUtf8Bytes: number;
  readonly omittedUtf8Bytes: number;
}

/** Canonical bounded projection; title/body text is limited to retained prefixes. */
export interface ReviewDescriptionProjection {
  readonly schemaVersion: 1;
  readonly untrustedData: true;
  readonly title: ReviewDescriptionProjectionField;
  readonly body: ReviewDescriptionProjectionField;
  readonly projectionDigest: string;
}

/** Storage input deliberately contains no raw title or body fields. */
export interface ReviewDescriptionSnapshotInput extends ReviewDescriptionSnapshotIdentity {
  readonly projectionDigest: string;
  readonly projection: ReviewDescriptionProjection;
  readonly observedAt?: string;
}

/** Bounded PR-description evidence retained for one exact-head identity. */
export interface ReviewDescriptionSnapshot extends ReviewDescriptionSnapshotIdentity {
  readonly observedDescriptionDigest: string;
  readonly projectionDigest: string;
  readonly projection: ReviewDescriptionProjection;
  readonly observedAt: string;
}

/** Raised when one exact-head identity is presented with different evidence. */
export class ReviewDescriptionSnapshotConflictError extends Error {
  constructor(identity: ReviewDescriptionSnapshotIdentity) {
    super(`Review description snapshot conflicts for ${identity.repositoryId}:${identity.pullRequestNumber}:${identity.headSha}:${identity.baseSha}`);
    this.name = "ReviewDescriptionSnapshotConflictError";
  }
}

export type ReviewSessionState = "ADMITTED" | "SYNTHESIZING" | "SUCCEEDED" | "FAILED" | "CANCELLED";
export type ReviewLaneState = "ALLOCATED" | "RUNNING" | "SUCCEEDED" | "FAILED" | "CANCELLED";
export interface ReviewGeneration {
  /** Durable review job that owns this controller generation, when admitted by production. */
  readonly jobId?: string;
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  readonly headSha: string;
  readonly baseSha: string;
  readonly presetId: string;
  readonly generation: number;
}
export interface LaneAllocationRequest extends ReviewGeneration {
  readonly sessionId: string;
  readonly taskId: string;
  readonly lane: string;
  readonly attempt: number;
  readonly maxAttempts: number;
  /** Host-reserved identities; child output may only confirm these values. */
  readonly protocolSessionNonce: string;
  readonly protocolLaneNonce: string;
  /** Digest of the immutable exact-head facts authorized for this attempt. */
  readonly snapshotDigest: string;
  readonly leaseMs?: number;
}
export interface LaneAllocation {
  readonly id: string;
  readonly sessionId: string;
  readonly generation: number;
  readonly lane: string;
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly state: ReviewLaneState;
  readonly leaseToken: string;
  readonly protocolSessionNonce: string;
  readonly protocolLaneNonce: string;
  readonly snapshotDigest: string;
}

/** Host-issued identity for a durable retry; every field is checked on resume. */
export interface LaneRetryPermit {
  readonly allocationId: string;
  readonly sessionId: string;
  readonly generation: number;
  readonly lane: string;
  readonly attempt: number;
  readonly snapshotDigest: string;
}

export interface LaneResumeRequest extends LaneAllocationRequest {
  /** A retry permit is produced only after the host records the preceding failure. */
  readonly retryPermit?: LaneRetryPermit | true;
}

export type LaneResumeOutcome =
  | { readonly kind: "admitted"; readonly allocation: LaneAllocation }
  | { readonly kind: "adopted"; readonly artifact: JsonValue; readonly allocation?: LaneAllocation }
  | { readonly kind: "owned"; readonly allocation?: LaneAllocation }
  | { readonly kind: "exhausted"; readonly allocation?: LaneAllocation; readonly detail?: JsonValue }
  | { readonly kind: "invalid"; readonly reason: string };

/** Native review-tree v2 lanes. The tuple is also the canonical synthesis order. */
export const REVIEW_TREE_LANES_V2 = ["A1", "A2", "A3", "A4", "A5"] as const;
export type ReviewTreeLaneV2 = (typeof REVIEW_TREE_LANES_V2)[number];

export type ReviewAgentTreeStateV2 =
  | "ADMITTED" | "RUNNING" | "SYNTHESIS_READY" | "SYNTHESIZING"
  | "FINALIZING" | "COMPLETED" | "FAILED" | "CANCELLED";
export type LaneAttemptStateV2 =
  | "ALLOCATED" | "BOUND" | "RUNNING" | "TERMINAL" | "CHECKPOINTED"
  | "RETRYABLE" | "EXHAUSTED" | "CANCELLED";
export type LaneArtifactStatusV2 = "COMPLETE" | "INCONCLUSIVE" | "FAILED" | "CANCELLED";
export type SynthesisAttemptStateV2 = "ALLOCATED" | "SUBMITTED" | "ACCEPTED" | "REJECTED" | "EXHAUSTED";
export type SynthesisRejectionCodeV2 =
  | "schema_invalid" | "evidence_digest_mismatch" | "axis_verdict_mismatch"
  | "summary_binding_mismatch" | "stale_authority" | "sdk_protocol_failure";

export const MAX_REVIEW_TREE_FINDINGS_V2 = 25;
export const MAX_REVIEW_TREE_LIMITATIONS_V2 = 25;
export const MAX_REVIEW_TREE_TEXT_BYTES_V2 = 16_000;
export const MAX_REVIEW_TREE_DIAGNOSTIC_BYTES_V2 = 8_192;
export const MAX_REVIEW_TREE_SNAPSHOT_BYTES_V2 = 1_048_576;
/** Maximum canonical candidate payload retained for one synthesis attempt. */
export const MAX_REVIEW_TREE_CANDIDATE_BYTES_V2 = 262_144;
/** Initial lane execution plus four lane-local retries. */
export const REVIEW_TREE_LANE_MAX_ATTEMPTS_V2 = 5;
export const REVIEW_TREE_SYNTHESIS_MAX_ATTEMPTS_V2 = 2;

export interface ReviewAgentTreeV2 {
  readonly schemaVersion: 2;
  readonly id: string;
  readonly authorityDigest: string;
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  readonly headSha: string;
  readonly baseSha: string;
  readonly presetId: string;
  readonly reviewConfigId: string;
  readonly policyDigest?: string;
  readonly engineDigest?: string;
  readonly snapshotDigest: string;
  readonly state: ReviewAgentTreeStateV2;
  readonly masterSessionId?: string;
  readonly statePath?: string;
  readonly leaseToken?: string;
  readonly leaseEpoch: number;
  readonly leaseExpiresAt?: string;
  readonly acceptedSynthesisDigest?: string;
  readonly publicationIntentId?: string;
  readonly failureCode?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ReviewAgentTreeAdmissionV2 {
  readonly id?: string;
  readonly authorityDigest?: string;
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  readonly headSha: string;
  readonly baseSha: string;
  readonly presetId: string;
  readonly reviewConfigId: string;
  readonly policyDigest?: string;
  readonly engineDigest?: string;
  readonly snapshotDigest: string;
  readonly leaseMs?: number;
}

/** Canonical identity used by admission and the single-live-tree constraint. */
export function reviewTreeAuthorityDigestV2(input: Pick<ReviewAgentTreeAdmissionV2, "repositoryId" | "pullRequestNumber" | "headSha" | "baseSha" | "presetId" | "reviewConfigId" | "policyDigest" | "engineDigest" | "snapshotDigest">): string {
  return sha256Hex(canonicalizeJson({
    repositoryId: input.repositoryId,
    pullRequestNumber: input.pullRequestNumber,
    headSha: input.headSha.toLowerCase(),
    baseSha: input.baseSha.toLowerCase(),
    presetId: input.presetId,
    reviewConfigId: input.reviewConfigId,
    policyDigest: input.policyDigest === undefined ? null : input.policyDigest.toLowerCase(),
    ...(input.engineDigest === undefined ? {} : { engineDigest: input.engineDigest.toLowerCase() }),
    snapshotDigest: input.snapshotDigest.toLowerCase(),
  } as unknown as JsonValue));
}

export interface AttemptDescriptorV2 {
  readonly schemaVersion: 2;
  readonly treeAuthorityId: string;
  readonly lane: ReviewTreeLaneV2;
  readonly attemptId: string;
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly launchNonce: string;
  readonly checkpointKey: string;
  readonly leaseEpoch: number;
  readonly snapshotDigest: string;
  readonly expiresAt: string;
  readonly descriptorDigest: string;
}

/** Canonical descriptor bytes exclude descriptorDigest, which is its digest. */
export function canonicalAttemptDescriptorV2(descriptor: Omit<AttemptDescriptorV2, "descriptorDigest">): string {
  return canonicalizeJson(descriptor as unknown as JsonValue);
}
export function attemptDescriptorV2Digest(descriptor: Omit<AttemptDescriptorV2, "descriptorDigest">): string {
  return sha256Hex(canonicalAttemptDescriptorV2(descriptor));
}
export function withAttemptDescriptorV2Digest(descriptor: Omit<AttemptDescriptorV2, "descriptorDigest">): AttemptDescriptorV2 {
  return { ...descriptor, descriptorDigest: attemptDescriptorV2Digest(descriptor) };
}

export interface LaneCoverageProofV2 {
  readonly complete: boolean;
  readonly missingCoverage: readonly string[];
  readonly receiptsDigest?: string;
}
export interface LaneArtifactV2 {
  readonly schemaVersion: 2;
  readonly treeId: string;
  readonly lane: ReviewTreeLaneV2;
  readonly attempt: number;
  readonly status: LaneArtifactStatusV2;
  readonly failureClass?: string;
  readonly snapshotDigest: string;
  readonly outputDigest: string;
  /** Concise PR-level summary from this lane; A1 is authoritative for public synthesis. */
  readonly summary?: string;
  /** Human-readable axis-specific review conclusion for the public coverage table. */
  readonly coverageSummary?: string;
  readonly findings: readonly JsonValue[];
  readonly limitations: readonly string[];
  readonly coverageProof: LaneCoverageProofV2;
  readonly coverageProofDigest: string;
  readonly ircDigest: string;
  readonly terminalSdkSessionId: string;
  readonly terminalTaskId: string;
}

export interface LaneAttemptV2 {
  readonly schemaVersion: 2;
  readonly id: string;
  readonly treeId: string;
  readonly lane: ReviewTreeLaneV2;
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly state: LaneAttemptStateV2;
  readonly childSessionId?: string;
  readonly taskId?: string;
  readonly launchNonce: string;
  readonly checkpointKey: string;
  readonly leaseEpoch: number;
  readonly leaseExpiresAt?: string;
  readonly descriptorDigest: string;
  readonly failureClass?: string;
  readonly artifactDigest?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly descriptor: AttemptDescriptorV2;
}

export interface SynthesisAttemptV2 {
  readonly schemaVersion: 2;
  readonly id: string;
  readonly treeId: string;
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly state: SynthesisAttemptStateV2;
  readonly candidateDigest?: string;
  readonly acceptedDigest?: string;
  readonly rejectionCode?: SynthesisRejectionCodeV2;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface TreeRecoveryArtifactDescriptorV2 {
  readonly lane: ReviewTreeLaneV2;
  readonly attemptId: string;
  readonly artifactDigest: string;
  readonly checkpointKey: string;
  readonly childSessionId: string;
  readonly taskId: string;
}
export interface TreeRecoveryCurrentAttemptV2 {
  readonly descriptor: AttemptDescriptorV2;
  readonly state: LaneAttemptStateV2;
  readonly childSessionId?: string;
  readonly taskId?: string;
  readonly leaseExpiresAt?: string;
  readonly artifactDigest?: string;
}
export interface TreeRecoverySynthesisDescriptorV2 {
  readonly id: string;
  readonly attempt: number;
  readonly state: SynthesisAttemptStateV2;
  readonly candidateDigest?: string;
  readonly acceptedDigest?: string;
}
export interface TreeRecoveryPublicationDescriptorV2 {
  readonly intentId: string;
  readonly state: string;
  readonly actionKey: string;
  readonly evidenceEpoch: string;
}
export interface TreeRecoverySnapshotV2 {
  readonly schemaVersion: 2;
  readonly tree: ReviewAgentTreeV2;
  readonly acceptedArtifacts: readonly TreeRecoveryArtifactDescriptorV2[];
  readonly currentAttempts: readonly TreeRecoveryCurrentAttemptV2[];
  readonly remainingAttempts: Readonly<Record<ReviewTreeLaneV2, number>>;
  readonly synthesis: TreeRecoverySynthesisDescriptorV2 | null;
  readonly publication: TreeRecoveryPublicationDescriptorV2 | null;
  readonly lastDurableSequences: readonly { readonly streamId: string; readonly sequence: number }[];
}

export interface ReviewTreeRetryPermitV2 {
  readonly permitId: string;
  readonly treeId: string;
  readonly lane: ReviewTreeLaneV2;
  readonly priorAttemptId: string;
  readonly priorArtifactDigest: string;
  readonly descriptor: AttemptDescriptorV2;
  readonly failureClass: string;
}

export interface ReviewTreeMasterBindV2 {
  readonly treeId: string;
  readonly masterSessionId: string;
  readonly statePath: string;
  readonly leaseToken: string;
  readonly leaseEpoch: number;
  readonly leaseMs?: number;
}
export interface ReviewTreeAttemptBatchRequestV2 {
  readonly treeId: string;
  readonly lanes?: readonly ReviewTreeLaneV2[];
  readonly snapshotDigest: string;
  readonly leaseToken: string;
  readonly leaseEpoch: number;
  readonly idempotencyKey?: string;
  readonly maxAttempts?: number;
  readonly leaseMs?: number;
}
export interface ReviewTreeAttemptBindV2 {
  readonly treeId: string;
  readonly attemptId: string;
  readonly descriptorDigest: string;
  readonly launchNonce: string;
  readonly childSessionId: string;
  readonly taskId: string;
  readonly leaseToken: string;
  readonly leaseEpoch: number;
  readonly permitId?: string;
}
export interface ReviewTreeAttemptLifecycleV2 {
  readonly treeId: string;
  readonly attemptId: string;
  readonly descriptorDigest: string;
  readonly childSessionId: string;
  readonly taskId: string;
  readonly leaseToken?: string;
  readonly leaseEpoch: number;
  readonly status?: LaneArtifactStatusV2;
  readonly failureClass?: string;
}
export interface ReviewTreeArtifactCheckpointV2 {
  readonly treeId: string;
  readonly attemptId: string;
  readonly descriptorDigest: string;
  readonly checkpointKey: string;
  readonly artifactDigest: string;
  readonly artifact: LaneArtifactV2;
  readonly leaseToken?: string;
  readonly leaseEpoch: number;
}
export interface ReviewTreeRetryRequestV2 {
  readonly treeId: string;
  readonly lane: ReviewTreeLaneV2;
  readonly priorAttemptId: string;
  readonly priorArtifactDigest: string;
  readonly failureClass: string;
  readonly leaseToken: string;
  readonly leaseEpoch: number;
  readonly permitId?: string;
  readonly maxAttempts?: number;
  readonly leaseMs?: number;
}
export interface ReviewTreeSynthesisCandidateV2 {
  readonly summary: string;
  readonly findings: readonly JsonValue[];
  readonly limitations: readonly string[];
  readonly coverage: Readonly<Record<ReviewTreeLaneV2, string>>;
  readonly axisVerdicts: Readonly<Record<ReviewTreeLaneV2, "APPROVED" | "CHANGES_REQUESTED">>;
  readonly evidenceDigest: string;
}
export interface ReviewTreeSynthesisSubmitV2 {
  readonly treeId: string;
  readonly synthesisAttemptId: string;
  readonly candidate: ReviewTreeSynthesisCandidateV2;
  readonly candidateDigest: string;
  readonly leaseToken: string;
  readonly leaseEpoch: number;
}
export interface ReviewTreeSynthesisAcceptV2 extends ReviewTreeSynthesisSubmitV2 {
  readonly acceptedSynthesisDigest: string;
  readonly evidenceEpoch: string;
  readonly requestEpoch?: string;
  readonly ciFingerprint?: string;
  readonly descriptionIdentity?: JsonValue;
  readonly actionKey: string;
}
export interface ReviewTreeTerminalV2 {
  readonly treeId: string;
  readonly leaseToken: string;
  readonly leaseEpoch: number;
  readonly failureCode?: string;
}


export class DeliverySecurityError extends Error {
  constructor(deliveryId: string) {
    super(`Webhook delivery ${deliveryId} was replayed with a different payload hash`);
    this.name = "DeliverySecurityError";
  }
}
