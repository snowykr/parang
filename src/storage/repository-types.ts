
import type { JsonValue } from "../contracts/canonical.js";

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

/** Rejects contradictory typed outcomes before they can become durable state. */
export function assertReviewCompletion(outcome: ReviewCompletion): void {
  const staleCodes = new Set(["head_changed", "base_changed", "request_not_active", "review_config_changed", "controller_policy_changed", "ci_not_authorized", "publication_marker_absent", "self_review_unpublishable"]);
  if (outcome.kind === "completed_publication" && (outcome.retry !== "none" || !new Set(["publication_confirmed", "publication_reconciled"]).has(outcome.code))) throw new TypeError("completed publication has an invalid code or retry direction");
  if ((outcome.kind === "stale_head" || outcome.kind === "stale_base" || outcome.kind === "stale_request" || outcome.kind === "stale_policy" || outcome.kind === "review_request_removed") && (!staleCodes.has(outcome.code) || outcome.retry !== "none")) throw new TypeError("stale review outcome has an invalid code or retry direction");
  if (outcome.kind === "ci_running" && (outcome.code !== "ci_running" || outcome.retry !== "defer")) throw new TypeError("CI-running outcome must defer with ci_running code");
  if (outcome.kind === "publication_reconciliation" && outcome.code !== "publication_ambiguous") throw new TypeError("publication reconciliation requires publication_ambiguous code");
  if (outcome.kind === "publication_duplicate" && outcome.code !== "publication_duplicate_active") throw new TypeError("publication duplicate requires publication_duplicate_active code");
  if ((outcome.kind === "publication_reconciliation" || outcome.kind === "publication_duplicate") && outcome.retry !== "publication") throw new TypeError("publication reconciliation outcome must remain publication-only");
  if (outcome.kind === "lane_exhausted" && outcome.retry !== "none") throw new TypeError("lane exhaustion cannot retry");
  if (outcome.kind === "operator_stopped" || outcome.kind === "claim_cancelled") {
    if (outcome.retry !== "none") throw new TypeError("operator/claim cancellation cannot retry");
  }
}

export type PublicationIntentState = "PENDING" | "DEFERRED" | "AMBIGUOUS" | "RECONCILING" | "COMPLETED" | "RELEASED";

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
  readonly claimToken?: string;
  /** Stable request/evidence identity used to suppress same-epoch re-entry. */
  readonly evidenceEpoch?: string;
  readonly requestEpoch?: string;
  readonly ciFingerprint?: string;
  readonly policyDigest?: string;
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
export type RetryReviewOutcome =
  | "requeued"
  /** A pre-fix legacy controller-budget failure was migrated to a fresh attempt. */
  | "legacy_recovered"
  /** The same legacy recovery evidence epoch was already migrated. */
  | "legacy_recovery_already_applied"
  | "not_found"
  | "terminal"
  | "blocked_publication_committed"
  | "blocked_legacy_budget"
  | "blocked_current_budget"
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
  readonly publicationCommittedAt: boolean;
}

/**
 * Exact error text emitted by the pre-classification controller-generation
 * reservation guard.  Current lane retry exhaustion deliberately does not
 * match this predicate and must never be migrated.
 */
export function isLegacyControllerGenerationBudgetError(error: string | undefined): boolean {
  return error !== undefined && /exhausted(?: its)? bounded controller generation restart budget/i.test(error);
}

const NON_RETRYABLE_COMPLETION_CODES = new Set([
  "request_not_active", "review_request_removed", "head_changed", "base_changed", "review_config_changed",
  "controller_policy_changed", "ci_running", "ci_not_authorized", "controller_lanes_exhausted", "snapshot_capacity_exceeded",
  "publication_ambiguous", "publication_duplicate_active", "publication_reconciliation", "publication_retry_exhausted", "legacy_publication_unprovable",
  "self_review_unpublishable", "claim_cancelled", "operator_stopped", "cancelled_by_dashboard", "cancelled_by_chat",
]);

/** Single server-side retry allow-list shared by dashboard projection and retry controller. */
export function isRetryableReviewFailure(error: string | undefined, completionCode?: string): boolean {
  if (completionCode !== undefined && NON_RETRYABLE_COMPLETION_CODES.has(completionCode)) return false;
  if (error === undefined || error.length === 0) return false;
  if (isLegacyControllerGenerationBudgetError(error)) return true;
  if (/(?:cancelled|publication|duplicate|ambiguous|committed|stale|merged|closed|draft|review request|ci\b|check\b|policy|review[_ -]?config|config drift)/i.test(error)) return false;
  if (/(?:all (?:review )?lanes exhausted|transient retry budgets|legacy controller restart budget exhausted)/i.test(error)) return false;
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
}
export interface PublicationReconciliationAction extends AmbiguousActionReservation {
  readonly state: "RESERVED" | "AMBIGUOUS" | "COMPLETED";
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
}
export interface ReviewIdentity {
  readonly baseSha: string;
  readonly reviewConfigId: string;
  readonly policyDigest?: string;
  readonly requestEpoch?: string;
  readonly ciFingerprint?: string;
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

export interface LegacyControllerRecoveryRequest extends ReviewGeneration {
  readonly sessionId: string;
  readonly snapshotDigest: string;
  readonly maxRestarts?: number;
}

export interface LegacyControllerBudgetRecoveryRequest {
  readonly jobId: string;
  readonly ciSnapshotId: string;
  readonly priority: number;
  readonly baseSha: string;
  /** Stable identifier for the exact-head request/policy/CI evidence epoch. */
  readonly evidenceEpoch: string;
}

export type LegacyControllerRecoveryOutcome =
  | { readonly kind: "valid" }
  | { readonly kind: "restarted"; readonly generation: number; readonly sessionId: string; readonly taskId: string; readonly restartCount: number }
  | { readonly kind: "rejected"; readonly reason: string; readonly restartCount: number };

export type LaneResumeOutcome =
  | { readonly kind: "admitted"; readonly allocation: LaneAllocation }
  | { readonly kind: "adopted"; readonly artifact: JsonValue; readonly allocation?: LaneAllocation }
  | { readonly kind: "owned"; readonly allocation?: LaneAllocation }
  | { readonly kind: "exhausted"; readonly allocation?: LaneAllocation; readonly detail?: JsonValue }
  | { readonly kind: "invalid"; readonly reason: string };


export class DeliverySecurityError extends Error {
  constructor(deliveryId: string) {
    super(`Webhook delivery ${deliveryId} was replayed with a different payload hash`);
    this.name = "DeliverySecurityError";
  }
}
