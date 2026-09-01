import { canonicalizeJson, type JsonValue, sha256Hex } from "../contracts/canonical.js";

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

/** Rejects contradictory typed outcomes before they can become durable state. */
export function assertReviewCompletion(outcome: ReviewCompletion): void {
  const staleCodes = new Set([
    "head_changed",
    "base_changed",
    "description_changed",
    "request_not_active",
    "review_config_changed",
    "controller_policy_changed",
    "ci_not_authorized",
    "publication_marker_absent",
    "publication_authority_mismatch",
    "self_review_unpublishable",
  ]);
  if (
    outcome.kind === "completed_publication" &&
    (outcome.retry !== "none" || !new Set(["publication_confirmed", "publication_reconciled"]).has(outcome.code))
  )
    throw new TypeError("completed publication has an invalid code or retry direction");
  if (
    (outcome.kind === "stale_head" ||
      outcome.kind === "stale_base" ||
      outcome.kind === "stale_request" ||
      outcome.kind === "stale_policy" ||
      outcome.kind === "review_request_removed") &&
    (!staleCodes.has(outcome.code) || outcome.retry !== "none")
  )
    throw new TypeError("stale review outcome has an invalid code or retry direction");
  if (outcome.kind === "ci_running" && (outcome.code !== "ci_running" || outcome.retry !== "defer"))
    throw new TypeError("CI-running outcome must defer with ci_running code");
  if (outcome.kind === "publication_reconciliation" && outcome.code !== "publication_ambiguous")
    throw new TypeError("publication reconciliation requires publication_ambiguous code");
  if (outcome.kind === "publication_duplicate" && outcome.code !== "publication_duplicate_active")
    throw new TypeError("publication duplicate requires publication_duplicate_active code");
  if (
    (outcome.kind === "publication_reconciliation" || outcome.kind === "publication_duplicate") &&
    outcome.retry !== "publication"
  )
    throw new TypeError("publication reconciliation outcome must remain publication-only");
  if (
    outcome.kind === "lane_exhausted" &&
    (outcome.code !== "controller_lanes_exhausted" ||
      outcome.retry !== "none" ||
      outcome.phase !== "controller" ||
      outcome.detail === null ||
      Array.isArray(outcome.detail) ||
      typeof outcome.detail !== "object" ||
      ((outcome.detail as { readonly phase?: unknown }).phase !== undefined &&
        (outcome.detail as { readonly phase?: unknown }).phase !== "controller") ||
      ((outcome.detail as { readonly code?: unknown }).code !== undefined &&
        (outcome.detail as { readonly code?: unknown }).code !== "controller_lanes_exhausted"))
  )
    throw new TypeError("lane exhaustion must be a closed controller disposition");

  if (outcome.kind === "operator_stopped" || outcome.kind === "claim_cancelled") {
    if (outcome.retry !== "none") throw new TypeError("operator/claim cancellation cannot retry");
  }
}

export type PublicationIntentState = "PENDING" | "DEFERRED" | "AMBIGUOUS" | "RECONCILING" | "COMPLETED" | "RELEASED";

/** Canonical, target-independent v2 publication identity. */
export interface PublicationIntentV2Identity {
  readonly channel: "review" | "ci_failure";
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  readonly headSha: string;
  readonly baseSha: string;
  readonly verdict: Exclude<Verdict, "OWNER_CONFIRMATION_REQUIRED">;
  readonly evidenceEpoch: string;
  readonly requestEpoch?: string;
  readonly ciFingerprint?: string;
  readonly reviewConfigId: string;
  readonly policyDigest: string;
  readonly observedDescriptionDigest: string;
  readonly projectionDigest: string;
  readonly descriptionSnapshotKey: string;
}

export type PublicationActionStateV2 =
  | "PENDING"
  | "DEFERRED"
  | "RESERVED"
  | "POST_FENCED"
  | "AMBIGUOUS"
  | "RECONCILING"
  | "CONFIRMED"
  | "ABSENT"
  | "RELEASED";
export type PublicationTarget = "formal_review" | "pr_comment";

export class PublicationIdentityConflictError extends Error {
  constructor() {
    super("publication identity conflicts with durable payload provenance");
    this.name = "PublicationIdentityConflictError";
  }
}

/** Minimal durable storage boundary required by the v2 publication worker. */
export interface PublicationStoreV2 {
  materializePublicationIntentV2(
    input: PublicationIntentV2Identity & {
      readonly body: string;
      readonly sourceTreeId?: string;
      readonly sourceSnapshotDigest?: string;
      readonly acceptedSynthesisDigest?: string;
      readonly sourceAuthority?: AcceptedReviewTreePublicationAuthorityV1;
    },
  ): { readonly intentId: string; readonly actionId: string; readonly identityDigest: string };
  reservePublicationIntentV2(
    intentId: string,
    actionId: string,
    owner?: { readonly jobId: string; readonly jobEpoch: string; readonly jobClaimToken: string },
  ): { readonly claimToken: string } | null;
  publicationActionIsActiveV2(intentId: string, actionId: string): boolean;
  fencePublicationV2(input: {
    readonly intentId: string;
    readonly actionId: string;
    readonly identityDigest: string;
    readonly actionKey: string;
    readonly bodyDigest: string;
    readonly claimToken: string;
    readonly target: PublicationTarget;
  }): boolean;
  deferPublicationReservationV2(
    intentId: string,
    actionId: string,
    claimToken: string,
    retryNotBefore: string,
    error: string,
  ): boolean;
  releasePublicationReservationV2(intentId: string, actionId: string, claimToken: string): boolean;
  confirmPublicationPostV2(input: {
    readonly intentId: string;
    readonly actionId: string;
    readonly identityDigest: string;
    readonly publicationTarget: PublicationTarget;
  }): boolean;
  markPublicationPostAmbiguousV2(
    intentId: string,
    actionId: string,
    target: PublicationTarget,
    detail?: JsonValue,
  ): boolean;
}

const V2_SHA256 = /^[0-9a-f]{64}$/;
const V2_COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** Stable v2 bytes. Auxiliary validation/fence metadata deliberately does not participate. */
export function canonicalPublicationIdentityV2(identity: PublicationIntentV2Identity): string {
  if (
    !Number.isSafeInteger(identity.pullRequestNumber) ||
    identity.pullRequestNumber < 1 ||
    !V2_COMMIT.test(identity.headSha) ||
    !V2_COMMIT.test(identity.baseSha) ||
    !V2_SHA256.test(identity.evidenceEpoch) ||
    !V2_SHA256.test(identity.policyDigest) ||
    !V2_SHA256.test(identity.observedDescriptionDigest) ||
    !V2_SHA256.test(identity.projectionDigest) ||
    (identity.ciFingerprint !== undefined && !V2_SHA256.test(identity.ciFingerprint))
  )
    throw new TypeError("invalid publication v2 identity");
  if (identity.channel !== "review" && identity.channel !== "ci_failure")
    throw new TypeError("invalid publication channel");
  if (identity.verdict !== "APPROVED" && identity.verdict !== "CHANGES_REQUESTED")
    throw new TypeError("invalid publication verdict");
  if (!identity.repositoryId || !identity.reviewConfigId || !identity.descriptionSnapshotKey)
    throw new TypeError("incomplete publication v2 identity");
  return canonicalizeJson({
    version: 2,
    channel: identity.channel,
    repositoryId: identity.repositoryId,
    pullRequestNumber: identity.pullRequestNumber,
    headSha: identity.headSha,
    baseSha: identity.baseSha,
    verdict: identity.verdict,
    evidenceEpoch: identity.evidenceEpoch,
  });
}

export function publicationIdentityDigestV2(identity: PublicationIntentV2Identity): string {
  return sha256Hex(canonicalPublicationIdentityV2(identity));
}
export function publicationActionKeyV2(identity: PublicationIntentV2Identity): string {
  return `pub.v2:${identity.channel}:${identity.verdict}:${publicationIdentityDigestV2(identity)}`;
}
export function publicationMarkerV2(identity: PublicationIntentV2Identity): string {
  return `<!-- parang:pub.v2:${publicationIdentityDigestV2(identity)} -->`;
}
export function publicationBodyDigestV2(body: string): string {
  return sha256Hex(body);
}

/** Rejects marker ambiguity and payload/key drift before materialization. */
export function assertPublicationPayloadV2(
  identity: PublicationIntentV2Identity,
  actionKey: string,
  marker: string,
  body: string,
  bodyDigest: string,
): void {
  const digest = publicationIdentityDigestV2(identity);
  if (
    actionKey !== publicationActionKeyV2(identity) ||
    marker !== publicationMarkerV2(identity) ||
    !V2_SHA256.test(bodyDigest) ||
    publicationBodyDigestV2(body) !== bodyDigest
  )
    throw new TypeError("publication v2 payload does not bind identity");
  const markers = body.match(/<!-- parang:[A-Za-z0-9._:-]+ -->/g) ?? [];
  if (markers.length !== 1 || markers[0] !== marker || !body.includes(marker) || !digest)
    throw new TypeError("publication v2 body must contain exactly its marker");
}

export interface PublicationReconciliationWorkItem {
  readonly reconciliationToken: string;
  readonly actionId: string;
  readonly intentId: string;
  readonly actionState: "RECONCILING";
  readonly publicationTarget: PublicationTarget;
  readonly identityDigest: string;
  readonly channel: "review" | "ci_failure";
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  readonly headSha: string;
  readonly baseSha: string;
  readonly verdict: Exclude<Verdict, "OWNER_CONFIRMATION_REQUIRED">;
  readonly actionKey: string;
  readonly marker: string;
  readonly body: string;
  readonly bodyDigest: string;
  readonly evidenceEpoch: string;
  readonly requestEpoch?: string;
  readonly ciFingerprint?: string;
  readonly reviewConfigId: string;
  readonly policyDigest: string;
  readonly descriptionSnapshotKey: string;
  readonly observedDescriptionDigest: string;
  readonly projectionDigest: string;
  readonly ownerJobId?: string;
  readonly ownerJobEpoch?: string;
  readonly sourceTreeId?: string;
  readonly sourceSnapshotDigest?: string;
  readonly acceptedSynthesisDigest?: string;
}
export type PublicationReconciliationObservation = "MATCH" | "NOT_OBSERVED" | "INCONCLUSIVE";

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
  readonly publicationTarget?: PublicationTarget;
  readonly actions: readonly LegacyPublicationStaleAction[];
  readonly intents: readonly LegacyPublicationStaleIntent[];
}

export type LegacyPublicationStaleLocalClassification =
  | {
      readonly kind: "reconciling";
      readonly actionKey: string;
      readonly verdict: Exclude<Verdict, "OWNER_CONFIRMATION_REQUIRED">;
      readonly body: string;
      readonly evidenceEpoch: string;
      readonly publicationTarget: PublicationTarget;
      readonly detail: JsonValue;
    }
  | { readonly kind: "unprovable"; readonly code: "legacy_publication_unprovable"; readonly detail: JsonValue };

export type LegacyPublicationStaleRemoteDecision =
  | { readonly kind: "publication_observed"; readonly detail: JsonValue }
  | { readonly kind: "publication_absent"; readonly detail: JsonValue }
  /** The remote read was rate/transient limited; leave the candidate for a later turn. */
  | { readonly kind: "defer"; readonly detail?: JsonValue };

export type LegacyPublicationStaleMigrationOutcome =
  | "resolved"
  | "terminal"
  | "already_applied"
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
  readonly policyDigest?: string;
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
  | "OWNER_CONFIRMATION"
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
  | {
      readonly kind: "NONE";
      readonly tag: "QUEUED";
      readonly copy: "Queued for review.";
      readonly retryNotBefore?: never;
    }
  | {
      readonly kind: "CI_RUNNING";
      readonly tag: "CI RUNNING";
      readonly copy: "Waiting for CI checks to finish.";
      readonly retryNotBefore?: string;
    }
  | {
      readonly kind: "RATE_LIMITED";
      readonly tag: "RATE LIMITED";
      readonly copy: "Retry deferred by the controller.";
      readonly retryNotBefore: string;
    }
  | {
      readonly kind: "PUBLICATION_RETRY";
      readonly tag: "PUBLICATION RETRY";
      readonly copy: "Publication retry is deferred.";
      readonly retryNotBefore?: string;
    }
  | {
      readonly kind: "PUBLICATION_RECONCILIATION";
      readonly tag: "PUBLICATION RECONCILIATION";
      readonly copy: "Publication requires reconciliation.";
      readonly retryNotBefore?: never;
    };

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

export interface DashboardOwnerConfirmationCard extends DashboardCardBase {
  readonly kind: "OWNER_CONFIRMATION";
  readonly lane: "Inactive";
  readonly tag: "OWNER CONFIRMATION REQUIRED";
  readonly copy: "Owner confirmation required; no formal verdict was published.";
  readonly reasonCode: string;
  readonly treeId: string;
  readonly findingCount: number;
  readonly createdAt: string;
  readonly cancellable: false;
  readonly retryable: false;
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
  | DashboardOwnerConfirmationCard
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
  readonly publicationFenced: boolean;
}

const NON_RETRYABLE_COMPLETION_CODES = new Set([
  "request_not_active",
  "review_request_removed",
  "head_changed",
  "base_changed",
  "description_changed",
  "review_config_changed",
  "controller_policy_changed",
  "ci_running",
  "ci_not_authorized",
  "controller_lanes_exhausted",
  "snapshot_capacity_exceeded",
  "native_tree_runtime_failure",
  "native_tree_incomplete",
  "completed_tree_synthesis_unavailable",
  "publication_ambiguous",
  "publication_duplicate_active",
  "publication_reconciliation",
  "publication_retry_exhausted",
  "legacy_publication_unprovable",
  "self_review_unpublishable",
  "claim_cancelled",
  "operator_stopped",
  "cancelled_by_dashboard",
  "cancelled_by_chat",
  "review_owner_confirmation_required",
]);

/** Single server-side retry allow-list shared by dashboard projection and retry controller. */
export function isRetryableReviewFailure(error: string | undefined, completionCode?: string): boolean {
  // Owner confirmation is a terminal human decision. It is deliberately not
  // a retry authority; only durable native lane permits may re-enter work.
  if (error === "owner_confirmation_required" || error === "review_owner_confirmation_required") return false;
  if (completionCode !== undefined && NON_RETRYABLE_COMPLETION_CODES.has(completionCode)) return false;
  if (error === undefined || error.length === 0) return false;
  if (
    /(?:cancelled|publication|duplicate|ambiguous|committed|stale|merged|closed|draft|review request|ci\b|check\b|policy|review[_ -]?config|config drift)/i.test(
      error,
    )
  )
    return false;
  if (
    /(?:all (?:review )?lanes exhausted|transient retry budgets|controller[_ -]+lanes[_ -]+exhausted|lane context (?:is not JSON data|contains a non-(?:JSON value|finite number))|(?:native|completed)[_ -]tree)/i.test(
      error,
    )
  )
    return false;
  if (
    /(?:synthesis rejected|synthesis could not be durably accepted|evidence digest|schema|malformed|must be|exactly one|controller (?:omitted|capability|must)|capability catalog)/i.test(
      error,
    )
  )
    return false;
  return /(?:lane|sandbox|broker|timeout|timed out|network|github|gh\b|transport|worker|protocol|synthesis|controller|5\d\d|ECONN|EAI_)/i.test(
    error,
  );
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
  return (
    typeof identity.observedDescriptionDigest === "string" &&
    typeof identity.projectionDigest === "string" &&
    /^[0-9a-f]{64}$/.test(identity.observedDescriptionDigest) &&
    /^[0-9a-f]{64}$/.test(identity.projectionDigest)
  );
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

function snapshotKeyParts(value: string):
  | {
      readonly repositoryId: string;
      readonly pullRequestNumber: number;
      readonly headSha: string;
      readonly baseSha: string;
      readonly observedDescriptionDigest: string;
    }
  | undefined {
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
  if (
    !Number.isSafeInteger(pullRequestNumber) ||
    !snapshotSha(headSha) ||
    !snapshotSha(baseSha) ||
    observedDescriptionDigest.length !== 64 ||
    !snapshotSha(observedDescriptionDigest)
  )
    return undefined;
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
  if (
    typeof observedDescriptionDigest !== "string" ||
    typeof projectionDigest !== "string" ||
    !descriptionIdentityIsCurrent({ observedDescriptionDigest, projectionDigest }) ||
    typeof descriptionSnapshotKey !== "string"
  )
    return false;
  const context = [identity.repositoryId, identity.pullRequestNumber, identity.headSha, identity.baseSha];
  if (context.some((component) => component !== undefined)) {
    if (
      typeof identity.repositoryId !== "string" ||
      identity.repositoryId.length === 0 ||
      typeof identity.pullRequestNumber !== "number" ||
      !Number.isSafeInteger(identity.pullRequestNumber) ||
      identity.pullRequestNumber < 1 ||
      typeof identity.headSha !== "string" ||
      typeof identity.baseSha !== "string" ||
      !snapshotSha(identity.headSha.toLowerCase()) ||
      !snapshotSha(identity.baseSha.toLowerCase())
    )
      return false;
    return (
      descriptionSnapshotKey ===
      makeDescriptionSnapshotKey({
        repositoryId: identity.repositoryId,
        pullRequestNumber: identity.pullRequestNumber,
        headSha: identity.headSha,
        baseSha: identity.baseSha,
        observedDescriptionDigest,
      })
    );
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
    super(
      `Review description snapshot conflicts for ${identity.repositoryId}:${identity.pullRequestNumber}:${identity.headSha}:${identity.baseSha}`,
    );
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
  | "ADMITTED"
  | "RUNNING"
  | "ADJUDICATION_READY"
  | "ADJUDICATING"
  | "ADJUDICATED"
  | "SYNTHESIS_READY"
  | "SYNTHESIZING"
  | "FINALIZING"
  | "COMPLETED"
  | "OWNER_CONFIRMATION"
  | "FAILED"
  | "CANCELLED";
export type LaneAttemptStateV2 =
  | "ALLOCATED"
  | "BOUND"
  | "RUNNING"
  | "TERMINAL"
  | "CHECKPOINTED"
  | "RETRYABLE"
  | "EXHAUSTED"
  | "CANCELLED";
export type LaneArtifactStatusV2 = "COMPLETE" | "INCONCLUSIVE" | "FAILED" | "CANCELLED";
export type SynthesisAttemptStateV2 = "ALLOCATED" | "SUBMITTED" | "ACCEPTED" | "REJECTED" | "EXHAUSTED";
export type SynthesisRejectionCodeV2 =
  | "schema_invalid"
  | "evidence_digest_mismatch"
  | "axis_verdict_mismatch"
  | "summary_binding_mismatch"
  | "stale_authority"
  | "sdk_protocol_failure";

export const MAX_REVIEW_TREE_FINDINGS_V2 = 25;
export const MAX_REVIEW_TREE_LIMITATIONS_V2 = 25;
export const MAX_REVIEW_TREE_TEXT_BYTES_V2 = 16_000;
export const MAX_REVIEW_TREE_DIAGNOSTIC_BYTES_V2 = 8_192;
export const MAX_REVIEW_TREE_SNAPSHOT_BYTES_V2 = 1_048_576;
/** Maximum canonical candidate payload retained for one synthesis attempt. */
export const MAX_REVIEW_TREE_CANDIDATE_BYTES_V2 = 262_144;
/** Initial lane execution plus nineteen lane-local retries. */
export const REVIEW_TREE_LANE_MAX_ATTEMPTS_V2 = 20;
export const REVIEW_TREE_SYNTHESIS_MAX_ATTEMPTS_V2 = 2;
export const REVIEW_TREE_ADJUDICATION_MAX_ATTEMPTS_V1 = 10;

export type SeverityV1 = "P0" | "P1" | "P2" | "P3";
export type SourceRoleV1 = ReviewTreeLaneV2;

export interface ExactTextEvidenceV1 {
  readonly type: "exact_text";
  readonly snapshotDigest: string;
  readonly path: string;
  readonly startByte: number;
  readonly endByte: number;
  readonly startLine: number;
  readonly endLine: number;
  readonly receiptSequence: number;
  readonly receiptDigest: string;
}
export interface DiffHunkEvidenceV1 {
  readonly type: "diff_hunk";
  readonly snapshotDigest: string;
  readonly oldPath: string | null;
  readonly newPath: string | null;
  readonly side: "preimage" | "postimage";
  readonly diffStartByte: number;
  readonly diffEndByte: number;
  readonly startLine: number;
  readonly endLine: number;
  readonly receiptSequence: number;
  readonly receiptDigest: string;
}
export interface DeletedPreimageEvidenceV1 {
  readonly type: "deleted_preimage";
  readonly snapshotDigest: string;
  readonly oldPath: string;
  readonly deletionManifestEntryDigest: string;
  readonly diffStartByte: number;
  readonly diffEndByte: number;
  readonly startLine: number;
  readonly endLine: number;
  readonly receiptSequence: number;
  readonly receiptDigest: string;
}
export interface BinaryUnsupportedEvidenceV1 {
  readonly type: "binary_unsupported";
  readonly snapshotDigest: string;
  readonly path: string;
  readonly manifestEntryDigest: string;
  readonly preventedClaim: string;
}
export interface HostPolicyEvidenceV1 {
  readonly type: "host_policy";
  readonly policyBundleDigest: string;
  readonly ruleId: string;
  readonly ruleVersion: number;
  readonly ruleDigest: string;
}
export type RepositoryEvidenceV1 = ExactTextEvidenceV1 | DiffHunkEvidenceV1 | DeletedPreimageEvidenceV1;
export interface RepositoryPlusPolicyEvidenceV1 {
  readonly type: "repository_plus_policy";
  readonly repository: RepositoryEvidenceV1;
  readonly policy: HostPolicyEvidenceV1;
}
export interface IntentEvidenceV1 {
  readonly type: "intent";
  readonly snapshotDigest: string;
  readonly field: "title" | "body";
  readonly projectionDigest: string;
  readonly startByte: number;
  readonly endByte: number;
  readonly receiptSequence: number;
  readonly receiptDigest: string;
}
export interface IntentPlusImplementationEvidenceV1 {
  readonly type: "intent_plus_implementation";
  readonly intent: IntentEvidenceV1;
  readonly implementation: RepositoryEvidenceV1 | HostPolicyEvidenceV1;
}
/** Closed, nonrecursive source proof used byte-for-byte by every finding stage. */
export type SourceEvidenceV1 =
  | RepositoryEvidenceV1
  | BinaryUnsupportedEvidenceV1
  | HostPolicyEvidenceV1
  | RepositoryPlusPolicyEvidenceV1
  | IntentPlusImplementationEvidenceV1;

/** Lane wire shape. rawFindingId is host-derived and is never accepted from a model. */
export interface RawFindingWireV1 {
  readonly schemaVersion: 1;
  readonly targetId: string;
  readonly action: string;
  readonly severity: SeverityV1;
  readonly title: string;
  readonly explanation: string;
  readonly evidence: SourceEvidenceV1;
  readonly sourceRole: SourceRoleV1;
}
export interface RawFindingV1 extends RawFindingWireV1 {
  readonly rawFindingId: string;
}

export type LimitationCategoryV1 =
  | "environment_unavailable"
  | "evidence_unavailable"
  | "verification_not_run"
  | "ci_unavailable"
  | "platform_unknown"
  | "binary_unsupported";
export interface TypedLimitationWireV1 {
  readonly schemaVersion: 1;
  readonly category: LimitationCategoryV1;
  readonly fact: string;
  readonly preventedClaim: string;
  readonly evidence?: BinaryUnsupportedEvidenceV1 | HostPolicyEvidenceV1;
  readonly relatedRawFindingIndex?: number;
  readonly sourceRole: SourceRoleV1;
}
export interface TypedLimitationV1 extends TypedLimitationWireV1 {
  readonly limitationId: string;
}

export type DispositionV1 = "preserve" | "demote" | "reject" | "owner_confirmation";
export interface DispositionEligibilityV1 {
  readonly allowed: readonly DispositionV1[];
  readonly hostClass: "mandatory_blocker" | "bounded_verification_gap" | "forced_non_actionable" | "duplicate_origin";
  readonly hostReasonCode: string;
}
export type ValidatedFindingKindV1 =
  | "repository_defect"
  | "policy_violation"
  | "claim_implementation_mismatch"
  | "verification_gap";
export interface ValidatedFindingV1 {
  readonly schemaVersion: 1;
  readonly findingId: string;
  readonly rawFindingIds: readonly string[];
  readonly targetId: string;
  readonly action: string;
  readonly severity: SeverityV1;
  readonly title: string;
  readonly explanation: string;
  readonly evidence: SourceEvidenceV1;
  readonly evidenceDigest: string;
  readonly sourceRoles: readonly SourceRoleV1[];
  readonly kind: ValidatedFindingKindV1;
  readonly eligibility: DispositionEligibilityV1;
}
export interface FindingAdjudicationV1 {
  readonly schemaVersion: 1;
  readonly findingId: string;
  readonly disposition: DispositionV1;
  readonly finalSeverity?: "P3";
  readonly reasonCode: string;
  readonly rationale: string;
}
export interface FinalFindingV1 {
  readonly schemaVersion: 1;
  readonly findingId: string;
  readonly originRawFindingIds: readonly string[];
  readonly targetId: string;
  readonly action: string;
  readonly severity: SeverityV1;
  readonly title: string;
  readonly explanation: string;
  readonly evidence: SourceEvidenceV1;
  readonly evidenceDigest: string;
  readonly sourceRoles: readonly SourceRoleV1[];
  readonly adjudicationReasonCode: string;
}

export interface EngineBindingV1 {
  readonly schema: "parang.review-engine-binding.v1";
  readonly protocolVersion: 3;
  readonly sdkPin: "@gajae-code/coding-agent@0.14.0";
  readonly lanePromptDigest: string;
  readonly masterSystemPromptDigest: string;
  readonly masterTaskPromptDigest: string;
  readonly masterAdjudicationPromptDigest: string;
  readonly workerToolSchemaDigest: string;
  readonly brokerFrameSchemaDigest: string;
  readonly rawFindingSchemaVersion: 1;
  readonly sourceProofSchemaVersion: 1;
  readonly typedLimitationSchemaVersion: 1;
  readonly validatedFindingSchemaVersion: 1;
  readonly adjudicationSchemaVersion: 1;
  readonly finalFindingSchemaVersion: 1;
  readonly receiptLedgerVersion: 1;
  readonly sourceValidatorVersion: 1;
  readonly hostPolicyBundleDigest: string;
  readonly eligibilityTableVersion: 1;
  readonly limitationTaxonomyVersion: 1;
  readonly normalizationVersion: 1;
  readonly dedupVersion: 1;
  readonly verdictAlgorithmVersion: 1;
  readonly rendererContractVersion: 1;
  readonly publicationProvenanceVersion: 1;
}
/** Runtime-owned component digests accepted by the storage-facing binding constructor. */
export interface EngineBindingComponentsV1 {
  readonly lanePromptDigest: string;
  readonly masterSystemPromptDigest: string;
  readonly masterTaskPromptDigest: string;
  readonly masterAdjudicationPromptDigest: string;
  readonly workerToolSchemaDigest: string;
  readonly brokerFrameSchemaDigest: string;
  readonly hostPolicyBundleDigest: string;
}
export function makeEngineBindingV1(components: EngineBindingComponentsV1): EngineBindingV1 {
  return Object.freeze({
    schema: "parang.review-engine-binding.v1",
    protocolVersion: 3,
    sdkPin: "@gajae-code/coding-agent@0.14.0",
    ...components,
    rawFindingSchemaVersion: 1,
    sourceProofSchemaVersion: 1,
    typedLimitationSchemaVersion: 1,
    validatedFindingSchemaVersion: 1,
    adjudicationSchemaVersion: 1,
    finalFindingSchemaVersion: 1,
    receiptLedgerVersion: 1,
    sourceValidatorVersion: 1,
    eligibilityTableVersion: 1,
    limitationTaxonomyVersion: 1,
    normalizationVersion: 1,
    dedupVersion: 1,
    verdictAlgorithmVersion: 1,
    rendererContractVersion: 1,
    publicationProvenanceVersion: 1,
  });
}
export function engineBindingV1Digest(binding: EngineBindingV1): string {
  return sha256Hex(canonicalizeJson(binding as unknown as JsonValue));
}

export interface ReviewTreeRootGenerationV1 {
  readonly kind: "root";
  readonly baseAuthorityDigest: string;
  readonly retryGeneration: 0;
  readonly rootTreeId: string;
  readonly createdAt: string;
}
export interface ReviewTreeRetryGenerationV1 {
  readonly kind: "retry";
  readonly baseAuthorityDigest: string;
  readonly retryGeneration: number;
  readonly retryNonce: string;
  readonly previousTreeId: string;
  readonly rootTreeId: string;
  readonly authorizationId: string;
  readonly operatorRequestId: string;
  readonly createdAt: string;
}
export type ReviewTreeGenerationV1 = ReviewTreeRootGenerationV1 | ReviewTreeRetryGenerationV1;
export function assertReviewTreeGenerationV1(generation: ReviewTreeGenerationV1, treeId: string): void {
  if (
    !generation.baseAuthorityDigest.match(/^[0-9a-f]{64}$/) ||
    !generation.createdAt ||
    generation.rootTreeId.length > 256
  )
    throw new TypeError("review tree generation has invalid base authority metadata");
  if (generation.kind === "root") {
    if (
      generation.retryGeneration !== 0 ||
      generation.rootTreeId !== treeId ||
      treeId !== `review-tree-${generation.baseAuthorityDigest}`
    )
      throw new TypeError("root generation does not preserve canonical generation-zero identity");
    return;
  }
  if (
    !Number.isSafeInteger(generation.retryGeneration) ||
    generation.retryGeneration < 1 ||
    !/^[0-9a-f]{32}$/.test(generation.retryNonce) ||
    !generation.previousTreeId ||
    !generation.authorizationId ||
    !generation.operatorRequestId ||
    generation.previousTreeId === treeId
  )
    throw new TypeError("retry generation is incomplete or invalid");
}
export function reviewTreeRetryAuthorityDigestV1(generation: ReviewTreeRetryGenerationV1): string {
  return sha256Hex(
    canonicalizeJson({
      authorityVersion: 3,
      kind: "retry",
      baseAuthorityDigest: generation.baseAuthorityDigest,
      retryGeneration: generation.retryGeneration,
      retryNonce: generation.retryNonce,
      previousTreeId: generation.previousTreeId,
      rootTreeId: generation.rootTreeId,
      authorizationId: generation.authorizationId,
    }),
  );
}

export type AdjudicationAttemptStateV1 = "ALLOCATED" | "SUBMITTED" | "ACCEPTED" | "REJECTED" | "EXHAUSTED";
export interface AdjudicationAttemptV1 {
  readonly id: string;
  readonly treeId: string;
  readonly attempt: number;
  readonly state: AdjudicationAttemptStateV1;
  readonly engineBindingDigest: string;
  readonly rawEvidenceDigest: string;
  readonly receiptLedgerDigest: string;
  readonly validatedFindingsDigest: string;
  readonly candidateDigest?: string;
  readonly acceptedAdjudicationDigest?: string;
}
/** A safe host projection: it intentionally excludes raw artifacts and receipt ledgers. */
export interface AdjudicationHostExcerptV1 {
  readonly schemaVersion: 1;
  readonly findingId: string;
  readonly evidenceDigest: string;
  readonly sourceRoles: readonly SourceRoleV1[];
  readonly excerpt: string;
}
export interface ReviewTreeAdjudicationRequestV1 {
  readonly schemaVersion: 1;
  readonly treeId: string;
  readonly adjudicationAttemptId: string;
  readonly engineBindingDigest: string;
  readonly rawEvidenceDigest: string;
  readonly receiptLedgerDigest: string;
  readonly validatedFindingsDigest: string;
  readonly laneConclusions: readonly {
    readonly lane: SourceRoleV1;
    readonly conclusion: LaneSemanticConclusionV1;
  }[];
  readonly validatedFindings: readonly ValidatedFindingV1[];
  readonly limitations: readonly TypedLimitationV1[];
  readonly excerpts: readonly AdjudicationHostExcerptV1[];
}
/** Immutable digest chain required before a worker can materialize publication provenance. */
export interface ReviewTreePublicationSourceAuthorityInputV1 {
  readonly treeId: string;
  readonly engineBindingDigest: string;
  readonly rawEvidenceDigest: string;
  readonly receiptLedgerDigest: string;
  readonly validatedFindingsDigest: string;
  readonly acceptedAdjudicationDigest: string;
  readonly finalEvidenceDigest: string;
  readonly acceptedSynthesisDigest: string;
}
/** Sole current-engine publication authority. Axis verdict scans are not authority. */
export interface AcceptedReviewTreePublicationAuthorityV1 extends ReviewTreePublicationSourceAuthorityInputV1 {
  readonly schemaVersion: 1;
  readonly verdict: Exclude<Verdict, "OWNER_CONFIRMATION_REQUIRED">;
  readonly finalFindings: readonly FinalFindingV1[];
  readonly limitations: readonly TypedLimitationV1[];
  readonly coverage: Readonly<Record<ReviewTreeLaneV2, string>>;
}
export interface ReviewPublicationSourceProvenanceV1 {
  readonly schema: "parang.review-publication-source-provenance.v1";
  readonly publicationIntentId: string;
  readonly publicationIdentityDigest: string;
  readonly sourceTreeId: string;
  readonly sourceSnapshotDigest: string;
  readonly engineBindingDigest: string;
  readonly rawEvidenceDigest: string;
  readonly receiptLedgerDigest: string;
  readonly validatedFindingsDigest: string;
  readonly acceptedAdjudicationDigest: string;
  readonly finalEvidenceDigest: string;
  readonly acceptedSynthesisDigest: string;
}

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
  /** Materially new evidence epoch used only after a prior generation terminally failed. */
  readonly generationEpoch?: string;
  readonly leaseMs?: number;
}

/** Canonical identity used by admission and the single-live-tree constraint. */
export function reviewTreeAuthorityDigestV2(
  input: Pick<
    ReviewAgentTreeAdmissionV2,
    | "repositoryId"
    | "pullRequestNumber"
    | "headSha"
    | "baseSha"
    | "presetId"
    | "reviewConfigId"
    | "policyDigest"
    | "engineDigest"
    | "snapshotDigest"
    | "generationEpoch"
  >,
): string {
  return sha256Hex(
    canonicalizeJson({
      repositoryId: input.repositoryId,
      pullRequestNumber: input.pullRequestNumber,
      headSha: input.headSha.toLowerCase(),
      baseSha: input.baseSha.toLowerCase(),
      presetId: input.presetId,
      reviewConfigId: input.reviewConfigId,
      policyDigest: input.policyDigest === undefined ? null : input.policyDigest.toLowerCase(),
      ...(input.engineDigest === undefined ? {} : { engineDigest: input.engineDigest.toLowerCase() }),
      snapshotDigest: input.snapshotDigest.toLowerCase(),
      ...(input.generationEpoch === undefined ? {} : { generationEpoch: input.generationEpoch.toLowerCase() }),
    } as unknown as JsonValue),
  );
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
export function withAttemptDescriptorV2Digest(
  descriptor: Omit<AttemptDescriptorV2, "descriptorDigest">,
): AttemptDescriptorV2 {
  return { ...descriptor, descriptorDigest: attemptDescriptorV2Digest(descriptor) };
}

export interface LaneCoverageProofV2 {
  readonly complete: boolean;
  readonly missingCoverage: readonly string[];
  readonly receiptsDigest?: string;
}
export interface LaneSemanticConclusionV1 {
  readonly verdict: "DEFECTS_FOUND" | "NO_DEFECT" | "INCONCLUSIVE";
  readonly rationale: string;
  readonly evidence: SourceEvidenceV1;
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
  readonly conclusion: LaneSemanticConclusionV1;
  readonly findings: readonly RawFindingWireV1[];
  readonly limitations: readonly TypedLimitationWireV1[];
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
  readonly engineBindingDigest?: string;
  readonly rawEvidenceDigest?: string;
  readonly receiptLedgerDigest?: string;
  readonly validatedFindingsDigest?: string;
  readonly orderedOriginRawFindingIds?: readonly string[];
  readonly adjudication?: AdjudicationAttemptV1 | null;
  readonly acceptedAdjudicationDigest?: string;
  readonly finalEvidenceDigest?: string;
  readonly ownerConfirmation?: {
    readonly reasonCode: string;
    readonly findingCount: number;
    readonly createdAt: string;
  } | null;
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
  readonly findings: readonly FinalFindingV1[];
  readonly limitations: readonly TypedLimitationV1[];
  readonly coverage: Readonly<Record<ReviewTreeLaneV2, string>>;
  readonly axisVerdicts: Readonly<Record<ReviewTreeLaneV2, "APPROVED" | "CHANGES_REQUESTED">>;
  readonly evidenceDigest: string;
  readonly acceptedAdjudicationDigest: string;
  readonly finalEvidenceDigest: string;
  readonly engineBindingDigest: string;
}
export interface ReviewTreeAdjudicationAllocateV1 {
  readonly treeId: string;
  readonly leaseToken: string;
  readonly leaseEpoch: number;
  readonly engineBindingDigest: string;
  readonly rawEvidenceDigest: string;
  readonly receiptLedgerDigest: string;
  readonly validatedFindingsDigest: string;
}
export interface ReviewTreeAdjudicationSubmitV1 extends ReviewTreeAdjudicationAllocateV1 {
  readonly adjudicationAttemptId: string;
  readonly adjudications: readonly FindingAdjudicationV1[];
  readonly candidateDigest: string;
}
export interface ReviewTreeAdjudicationAcceptanceV1 extends ReviewTreeAdjudicationSubmitV1 {
  readonly acceptedAdjudicationDigest: string;
  readonly finalFindings: readonly FinalFindingV1[];
  readonly finalEvidenceDigest: string;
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

/** Semantic-only host artifact. LaneArtifactV2 remains the immutable child byte contract. */
export interface HostLaneArtifactV3 {
  readonly schemaVersion: 3;
  readonly treeId: string;
  readonly lane: ReviewTreeLaneV2;
  readonly attempt: number;
  readonly descriptorDigest: string;
  readonly disposition: "accepted" | "malformed" | "completed_invalid" | "failed" | "aborted";
  readonly artifactDigest?: string;
  readonly detailDigest: string;
}
export interface ReviewTreeLaunchMaterialV1 {
  readonly schemaVersion: 1;
  readonly treeId: string;
  readonly launchId: string;
  readonly snapshotDigest: string;
  readonly materialDigest: string;
  readonly material: ReviewTreeExecutableLaunchMaterialV2;
  readonly snapshotContentDigest?: string;
  readonly createdAt: string;
}
/** Closed execution authority. Every byte or protocol surface that can alter a
 * native worker's behavior is named and content-bound before it may launch. */
export interface ReviewTreeExecutableLaunchMaterialV2 {
  readonly schemaVersion: 3;
  readonly registrationSource: "initial_launch" | "repair_resume";
  readonly treeId: string;
  readonly launchId: string;
  readonly authorityDigest: string;
  readonly snapshotDigest: string;
  readonly engineDigest: string;
  readonly owner: Readonly<{
    readonly jobId: string;
    readonly claimToken: string;
    readonly claimEpoch: string;
    readonly evidenceEpoch: string;
  }>;
  readonly request: Readonly<{
    readonly requestEpoch: string | null;
    readonly ciFingerprint: string | null;
    readonly observedDescriptionDigest: string;
    readonly projectionDigest: string;
  }>;
  readonly checkout: Readonly<{
    readonly schemaVersion: 1;
    readonly workspaceRoot: string;
    readonly checkoutName: string;
    readonly headSha: string;
    readonly baseSha: string;
    readonly mergeBase: string;
    readonly snapshotDigest: string;
  }>;
  readonly presetId: string;
  readonly protocolVersion: string;
  readonly protocolDigest: string;
  readonly semanticSchemaVersion: string;
  readonly semanticSchemaDigest: string;
  readonly toolSchemaVersion: string;
  readonly toolSchemaDigest: string;
  readonly engineVersion: string;
  readonly workerBundle: Readonly<{ readonly rootPath: string; readonly digest: string }>;
  readonly stateCustody: Readonly<{
    readonly mode: "preserved_session" | "reconstructed";
    readonly version: number;
    readonly statePath: string;
    readonly masterSessionId: string;
  }>;
}
export interface ReviewTreeStateCustodyReceiptV1 {
  readonly schemaVersion: 1;
  readonly treeId: string;
  readonly launchId: string;
  readonly statePath: string;
  readonly masterSessionId: string;
  readonly custodyVersion: number;
  readonly stateDigest: string;
  readonly receiptDigest: string;
  readonly createdAt: string;
}
export interface ReviewTreeStateCustodyReceiptRegistrationV1 {
  readonly treeId: string;
  readonly launchId: string;
  readonly statePath: string;
  readonly masterSessionId: string;
  readonly custodyVersion: number;
  readonly stateDigest: string;
  readonly receiptDigest: string;
}
export interface ReviewTreeLaunchMaterialRegistrationV1 {
  readonly treeId: string;
  readonly launchId: string;
  readonly snapshotDigest: string;
  readonly materialDigest: string;
  readonly material: ReviewTreeExecutableLaunchMaterialV2;
  readonly masterSessionId: string;
  readonly leaseToken: string;
  readonly leaseEpoch: number;
  readonly ownerJobId: string;
  readonly ownerClaimToken: string;
  readonly ownerClaimEpoch: string;
  readonly evidenceEpoch: string;
  /** Canonical authenticated ReviewFactSnapshotV1 bytes, never a checkout path. */
  readonly snapshotBytes?: Uint8Array;
}
export interface ReviewTreeSnapshotBytesV1 {
  readonly digest: string;
  readonly bytes: Uint8Array;
  readonly createdAt: string;
}
export interface ReviewTreeChildTerminalOutcomeV2 {
  readonly schemaVersion: 2;
  readonly treeId: string;
  readonly launchId: string;
  readonly attemptId: string;
  readonly descriptorDigest: string;
  readonly childSessionId: string;
  readonly taskId: string;
  readonly disposition: HostLaneArtifactV3["disposition"];
  readonly detailDigest: string;
  readonly artifactDigest?: string;
  readonly createdAt: string;
}
export interface ReviewTreeObservedEventV2 {
  readonly schemaVersion: 2;
  readonly treeId: string;
  readonly launchId: string;
  readonly streamId: string;
  readonly sequence: number;
  readonly kind: "evidence_read" | "protocol" | "irc" | "worker_launch" | "worker_exit";
  readonly payloadDigest: string;
  readonly createdAt: string;
}
export interface ReviewTreeDurableWatermarkV2 {
  readonly streamId: string;
  readonly sequence: number;
  readonly eventDigest: string;
}
export interface ReviewTreeWorkerExitReconciliationV2 {
  readonly kind:
    | "terminal_completed"
    | "publication_fenced"
    | "continuation_assigned"
    | "owner_confirmation"
    | "failed"
    | "stale_exit";
  readonly treeId: string;
  readonly launchId: string;
  readonly repairWorkId?: string;
}
export interface ReviewTreeWorkerExitReconciliationInputV2 {
  readonly treeId: string;
  readonly launchId: string;
  readonly masterSessionId: string;
  readonly ownerJobId: string;
  readonly ownerClaimToken: string;
  readonly ownerClaimEpoch: string;
  readonly evidenceEpoch: string;
  readonly leaseToken: string;
  readonly leaseEpoch: number;
  readonly outcome: "completed" | "publication_fenced" | "owner_confirmation" | "failed" | "aborted";
  readonly exitCode: number;
  readonly detailDigest: string;
  readonly idempotencyKey: string;
}
export interface ReviewTreeRepairCandidateV2 {
  readonly treeId: string;
  readonly launchId: string;
  readonly reason: "worker_exit_missing" | "lease_expired" | "material_missing";
}
export interface ReviewTreeRepairWorkV2 {
  readonly id: string;
  readonly treeId: string;
  readonly launchId: string;
  readonly resumeLaunchId: string;
  readonly claimToken: string;
  readonly claimEpoch: number;
  readonly state: "CLAIMED" | "BOUND" | "TERMINAL";
}
export interface ReviewTreeRepairLaunchV2 extends ReviewTreeRepairWorkV2 {
  readonly masterSessionId: string;
  readonly leaseToken: string;
  readonly leaseEpoch: number;
}
export interface ReviewTreeRepairClaimInputV2 {
  readonly treeId: string;
  readonly launchId: string;
  readonly workerId: string;
  readonly leaseMs?: number;
}
export interface ReviewTreeRepairBindInputV2 {
  readonly repairWorkId: string;
  readonly claimToken: string;
  readonly masterSessionId: string;
  readonly leaseToken: string;
  readonly leaseEpoch: number;
}
export interface ReviewTreeOwnerContinuationAuthorityV1 {
  readonly treeId: string;
  readonly jobId: string;
  readonly claimToken: string;
  readonly claimEpoch: string;
  readonly evidenceEpoch: string;
}

export class DeliverySecurityError extends Error {
  constructor(deliveryId: string) {
    super(`Webhook delivery ${deliveryId} was replayed with a different payload hash`);
    this.name = "DeliverySecurityError";
  }
}
