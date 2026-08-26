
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

/** Rejects contradictory typed outcomes before they can become durable state. */
export function assertReviewCompletion(outcome: ReviewCompletion): void {
  const staleCodes = new Set(["head_changed", "base_changed", "description_changed", "request_not_active", "review_config_changed", "controller_policy_changed", "ci_not_authorized", "publication_marker_absent", "self_review_unpublishable"]);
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
  /** A failed controller-lane generation has admissible evidence for a fresh restart. */
  readonly restartable?: boolean;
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
  readonly restartable?: boolean;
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
  | "blocked_cancelled"
  | "blocked_stale"
  | "ci_blocked"
  /** A controller-lane generation restart was durably queued. */
  | "restart_queued"
  /** The same job/evidence epoch was already restarted. */
  | "restart_already_applied"
  | "restart_budget_exhausted"
  | "restart_rejected_auth"
  | "restart_rejected_schema"
  | "restart_rejected_deterministic"
  | "restart_rejected_unclassified";

/** Closed categories emitted by durable controller-lane diagnostics. */
export type LaneExhaustionCategory =
  | "assistant_error"
  | "assistant_truncated"
  | "no_completion_text"
  | "completion_schema"
  | "transport_error"
  | "timeout"
  | "sandbox_violation"
  | "protocol_violation";

/** Bounded evidence copied from a failed lane allocation or completion detail. */
export interface LaneExhaustionEvidence {
  readonly lane: string;
  readonly category?: string;
  readonly errorStatus?: number;
  /** Durable discriminator emitted only by the legacy undefined-field harness fix. */
  readonly legacySignature?: string;
  readonly rootError?: string;
  readonly rootCause?: string;
  readonly evidence?: string;
  readonly retryable?: boolean;
}

export type ControllerRestartReason = "transient" | "known_fixed_harness_defect";
export type ControllerRestartRejectionOutcome =
  | "restart_rejected_auth"
  | "restart_rejected_schema"
  | "restart_rejected_deterministic"
  | "restart_rejected_unclassified";
export type ControllerRestartClassification =
  | { readonly kind: "restartable"; readonly reason: ControllerRestartReason; readonly matchedDefects?: string[] }
  | { readonly kind: "rejected"; readonly outcome: ControllerRestartRejectionOutcome; readonly offendingLanes: string[] };

/** Stable durable marker for the audited pre-fix undefined-field harness defect. */
export const LEGACY_LANE_CONTEXT_UNDEFINED_FIELD_SIGNATURE = "lane_context_undefined_field_v1" as const;

/** Code-side allow-list: entries are coupled to a specific harness fix. */
export const KNOWN_FIXED_HARNESS_DEFECTS: readonly {
  readonly name: string;
  readonly signature: string;
  readonly category: LaneExhaustionCategory;
  readonly rootErrors: readonly string[];
}[] = Object.freeze([
  {
    name: "lane_context_non_json_legacy_epoch",
    signature: LEGACY_LANE_CONTEXT_UNDEFINED_FIELD_SIGNATURE,
    category: "transport_error",
    rootErrors: ["lane context is not JSON data", "lane context contains a non-JSON value"],
  },
]);

const AUTH_EVIDENCE_PATTERN = /(?:\b401\b|\b403\b|unauthoriz|forbidden|credential|\bauth\b|api[_ -]?key|token expired)/i;
const GENERIC_NON_JSON_CONTEXT_PATTERN = /lane context (?:is not JSON data|contains a non-(?:JSON value|finite number))/i;
const SCHEMA_CATEGORIES = new Set(["completion_schema", "sandbox_violation", "protocol_violation"]);
const TRANSIENT_CATEGORIES = new Set(["timeout", "transport_error", "assistant_error", "assistant_truncated", "no_completion_text"]);

/**
 * Classifies one complete exhausted controller epoch.  This is deliberately
 * fail-closed: auth/schema evidence wins over transient labels, and missing
 * diagnostics never become a restart authority.
 */
export function classifyLanesExhaustion(diagnostics: readonly LaneExhaustionEvidence[]): ControllerRestartClassification {
  if (diagnostics.length === 0) return { kind: "rejected", outcome: "restart_rejected_unclassified", offendingLanes: [] };
  const rejectedAuth: string[] = [];
  const rejectedSchema: string[] = [];
  const rejectedDeterministic: string[] = [];
  const unclassified: string[] = [];
  const transient: string[] = [];
  const knownFixed: string[] = [];
  for (const diagnostic of diagnostics) {
    const lane = diagnostic.lane;
    const category = diagnostic.category;
    const text = [diagnostic.rootError, diagnostic.rootCause, diagnostic.evidence, diagnostic.errorStatus === undefined ? undefined : String(diagnostic.errorStatus)].filter((value): value is string => typeof value === "string").join(" ");
    if (AUTH_EVIDENCE_PATTERN.test(text)) {
      rejectedAuth.push(lane);
      continue;
    }
    if (category !== undefined && SCHEMA_CATEGORIES.has(category)) {
      rejectedSchema.push(lane);
      continue;
    }
    const defect = KNOWN_FIXED_HARNESS_DEFECTS.find((entry) =>
      diagnostic.legacySignature === entry.signature
      && category === entry.category
      && entry.rootErrors.includes(diagnostic.rootError ?? ""),
    );
    if (defect !== undefined) {
      knownFixed.push(defect.name);
      continue;
    }
    // The old generic serialization text is intentionally deterministic.  It
    // does not prove the fixed undefined-field defect; functions, symbols,
    // bigint values, and arbitrary malformed context retain a hard block.
    if (GENERIC_NON_JSON_CONTEXT_PATTERN.test(text)) {
      rejectedDeterministic.push(lane);
      continue;
    }
    if (category !== undefined && TRANSIENT_CATEGORIES.has(category) && diagnostic.retryable === true) {
      transient.push(lane);
      continue;
    }
    if (category === undefined) {
      unclassified.push(lane);
      continue;
    }
    if (category === "bounded_diagnostic" || category === "unknown" || category === "truncated") {
      unclassified.push(lane);
      continue;
    }
    rejectedDeterministic.push(lane);
  }
  if (rejectedAuth.length > 0) return { kind: "rejected", outcome: "restart_rejected_auth", offendingLanes: rejectedAuth };
  if (rejectedSchema.length > 0) return { kind: "rejected", outcome: "restart_rejected_schema", offendingLanes: rejectedSchema };
  if (unclassified.length > 0) return { kind: "rejected", outcome: "restart_rejected_unclassified", offendingLanes: unclassified };
  if (rejectedDeterministic.length > 0) return { kind: "rejected", outcome: "restart_rejected_deterministic", offendingLanes: rejectedDeterministic };
  if (knownFixed.length > 0 && transient.length > 0) return { kind: "rejected", outcome: "restart_rejected_deterministic", offendingLanes: [...knownFixed, ...transient] };
  if (knownFixed.length > 0 && transient.length === 0) return { kind: "restartable", reason: "known_fixed_harness_defect", matchedDefects: [...new Set(knownFixed)] };
  if (transient.length > 0 && knownFixed.length === 0) return { kind: "restartable", reason: "transient" };
  return { kind: "rejected", outcome: "restart_rejected_unclassified", offendingLanes: diagnostics.map((diagnostic) => diagnostic.lane) };
}

export const CONTROLLER_LANES_RESTART_BUDGET = 3;

/** Matches both typed completion codes and legacy text-only exhausted rows. */
export function isControllerLanesExhaustedFailure(error: string | undefined, completionCode?: string): boolean {
  return completionCode === "controller_lanes_exhausted"
    || /(?:controller[_ -]+)?lanes[_ -]+exhausted/i.test(error ?? "")
    || /lane context (?:is not JSON data|contains a non-(?:JSON value|finite number))/i.test(error ?? "");
}

export interface ControllerRestartRequest {
  readonly jobId: string;
  readonly ciSnapshotId: string;
  readonly priority: number;
  readonly baseSha: string;
  readonly evidenceEpoch: string;
}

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
export interface RestartableControllerJob extends RetryableFailedJob {
  readonly classification: Extract<ControllerRestartClassification, { readonly kind: "restartable" }>;
  readonly restartCount: number;
  readonly lastRestartedAt?: string;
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
  "request_not_active", "review_request_removed", "head_changed", "base_changed", "description_changed", "review_config_changed",
  "controller_policy_changed", "ci_running", "ci_not_authorized", "controller_lanes_exhausted", "snapshot_capacity_exceeded",
  "publication_ambiguous", "publication_duplicate_active", "publication_reconciliation", "publication_retry_exhausted", "legacy_publication_unprovable",
  "self_review_unpublishable", "claim_cancelled", "operator_stopped", "cancelled_by_dashboard", "cancelled_by_chat",
]);

/** Single server-side retry allow-list shared by dashboard projection and retry controller. */
export function isRetryableReviewFailure(error: string | undefined, completionCode?: string): boolean {
  if (error === "owner_confirmation_required") return true;
  if (completionCode !== undefined && NON_RETRYABLE_COMPLETION_CODES.has(completionCode)) return false;
  if (error === undefined || error.length === 0) return false;
  if (isControllerLanesExhaustedFailure(error, completionCode)) return false;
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
