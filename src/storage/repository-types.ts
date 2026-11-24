import { canonicalizeJson, type JsonValue, sha256Hex } from "../contracts/canonical.js";

export type Provider = "github";
export interface LegacyRepositoryHostBindingRequestV1 {
  readonly repositoryId: string;
  readonly expectedIdentity: {
    readonly id: string;
    readonly provider: Provider;
    readonly externalId: string;
  };
  readonly fromHost: null;
  readonly toHost: string;
  /** Operator identity attesting that the legacy repository belongs to this host. */
  readonly operator: string;
  readonly reason: string;
  readonly requestReceiptId: string;
}

export interface LegacyRepositoryHostBindingV1 extends LegacyRepositoryHostBindingRequestV1 {
  readonly schemaVersion: 1;
  readonly createdAt: string;
}

export type CiStatus = "PENDING" | "PASSED" | "FAILED" | "CANCELLED";
export type JobState = "QUEUED" | "RUNNING" | "COMPLETED" | "FAILED" | "CANCELLED";
export type Verdict = "OWNER_CONFIRMATION_REQUIRED" | "CHANGES_REQUESTED" | "APPROVED";

export interface PublicationReviewResult {
  readonly reviewId: number;
  readonly reviewHeadSha: string;
  readonly reviewState: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED";
  readonly submittedAt: string;
}

/**
 * Stable evidence used to decide whether a requested exact-head review may
 * start the review. Observation timestamps and CI row ids are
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
  | "review_submitted"
  | "stale_head"
  | "stale_base"
  | "stale_request"
  | "stale_policy"
  | "review_request_removed"
  | "runtime_failure"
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
  readonly phase: "admission" | "agent" | "controller" | "publication" | "reconciliation" | "operator";
  readonly evidenceEpoch?: string;
  readonly requestEpoch?: string;
  readonly ciFingerprint?: string;
  readonly policyDigest?: string;
  readonly retryNotBefore?: string;
}
export type ReviewExecutionOutcome = ReviewCompletion;

/** Rejects contradictory typed outcomes before they can become durable state. */
export function assertReviewCompletion(outcome: ReviewCompletion): void {
  const staleCodes = new Set([
    "head_changed",
    "base_changed",
    "description_changed",
    "request_not_active",
    "review_request_removed",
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
    outcome.kind === "review_submitted" &&
    (outcome.code !== "gjc_formal_review_submitted" || outcome.retry !== "none" || outcome.phase !== "agent")
  )
    throw new TypeError("submitted GJC review has an invalid disposition");
  if (
    (outcome.kind === "stale_head" ||
      outcome.kind === "stale_base" ||
      outcome.kind === "stale_request" ||
      outcome.kind === "stale_policy" ||
      outcome.kind === "review_request_removed") &&
    (!staleCodes.has(outcome.code) || outcome.retry !== "none")
  )
    throw new TypeError("stale review outcome has an invalid code or retry direction");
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
  retireSupersededNativePublicationsV2(input: {
    readonly jobId: string;
    readonly jobEpoch: string;
    readonly jobClaimToken: string;
  }): number;
  readSealedNativePublicationV2(
    input: Omit<PublicationIntentV2Identity, "verdict"> & {
      readonly jobId: string;
      readonly jobClaimToken: string;
    },
  ): {
    readonly verdict: PublicationIntentV2Identity["verdict"];
    readonly body: string;
    readonly sourceSnapshotDigest: string;
    readonly acceptedSynthesisDigest: string;
  } | null;
  materializePublicationIntentV2(
    input: PublicationIntentV2Identity & {
      readonly body: string;
      readonly publisherLogin?: string;
      readonly publisherHost: string;
      readonly publisherUserId: string;
      readonly sourceSnapshotDigest?: string;
      readonly acceptedSynthesisDigest?: string;
      readonly nativeAuthority?: {
        readonly jobId: string;
        readonly jobClaimToken: string;
        readonly sourceSnapshotDigest: string;
        readonly acceptedSynthesisDigest: string;
        readonly bodyDigest: string;
      };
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
    readonly publisherUserId: string;
    readonly publisherHost: string;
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
    readonly review: PublicationReviewResult;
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

/** Redacted local inspection only; this is not a claim or permission to publish. */
export interface LegacyPublicationPublisherAttestationCandidateV1 {
  readonly intentId: string;
  readonly actionId: string;
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  readonly headSha: string;
  readonly verdict: "APPROVED" | "CHANGES_REQUESTED";
  readonly identityDigest: string;
  readonly actionKey: string;
  readonly bodyDigest: string;
  readonly publicationTarget: PublicationTarget;
  readonly publicationProtocol: "github_review_v1";
  readonly repositoryHost: string;
  readonly publisherLogin: string | null;
  readonly publisherHost: string | null;
  readonly actionState: "POST_FENCED" | "AMBIGUOUS" | "RECONCILING";
  readonly publisherAttestationReceiptId: string | null;
}

export interface LegacyPublicationPublisherAttestationRequestV1 {
  readonly intentId: string;
  readonly actionId: string;
  readonly identityDigest: string;
  readonly actionKey: string;
  readonly bodyDigest: string;
  readonly publicationTarget: PublicationTarget;
  readonly publicationProtocol: "github_review_v1";
  readonly publisherLogin: string;
  readonly publisherHost: string;
  readonly operator: string;
  readonly reason: string;
  readonly evidenceReference: string;
  readonly requestReceiptId: string;
}

export interface LegacyPublicationPublisherAttestationV1 extends LegacyPublicationPublisherAttestationRequestV1 {
  readonly repositoryId: string;
  readonly marker: string;
  readonly createdAt: string;
}

export interface LegacyPublicationPublisherAttestationCandidateV2
  extends Omit<LegacyPublicationPublisherAttestationCandidateV1, "publisherAttestationReceiptId"> {
  readonly marker: string;
  readonly postFencedAt: string;
  readonly legacyReceiptId: string | null;
  readonly prePostReceiptId: string | null;
  readonly publisherAttestationReceiptId: string | null;
}

export interface LegacyPublicationPublisherAttestationRequestV2 extends LegacyPublicationPublisherAttestationRequestV1 {
  readonly publisherUserId: string;
  readonly marker: string;
  readonly postFencedAt: string;
  readonly legacyReceiptId?: string | null;
  readonly prePostReceiptId?: string | null;
}

export interface LegacyPublicationPublisherAttestationV2 extends LegacyPublicationPublisherAttestationRequestV2 {
  readonly repositoryId: string;
  readonly createdAt: string;
}

export interface PublicationReconciliationWorkItem {
  readonly reconciliationToken: string;
  readonly actionId: string;
  readonly intentId: string;
  readonly actionState: "RECONCILING";
  readonly publicationTarget: PublicationTarget;
  readonly publicationProtocol?: "github_review_v1";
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
  readonly publisherLogin?: string;
  readonly publisherHost?: string;
  readonly publisherUserId?: string;
  readonly publisherAttestationReceiptId?: string;
  readonly ownerJobId?: string;
  readonly ownerJobEpoch?: string;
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
  /** Automatic reviews on; only automatic admission paths read it. */
  readonly enabled?: boolean;
  /** Shown in the repository list (default true); manual reviews of unlisted rows still run. */
  readonly listed?: boolean;
  readonly useWebhook?: boolean;
  readonly ciSource?: "rest_check_runs" | "graphql_status_check_rollup";
  readonly requirePassedCi?: boolean;
  readonly requiredCiChecks?: readonly string[];
  readonly commentOnSelfReview?: boolean;

  readonly reviewConfigId?: string;
  /** Current controller policy identity; omitted only by legacy fixtures. */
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
/** Public per-attempt execution history; no claim or controller-session authority. */
export interface DashboardReviewExecution {
  readonly jobId: string;
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  readonly pullRequestUrl: string;
  readonly headSha: string;
  readonly attempt: number;
  readonly state: "RUNNING" | "COMPLETED" | "FAILED" | "CANCELLED";
  readonly startedAt: string;
  readonly finishedAt?: string;
  readonly cancellable: boolean;
  readonly outcomeCode?: string;
  readonly summary: string;
  readonly result?: {
    readonly reviewState: CompletedReviewState;
    readonly headSha: string;
    readonly submittedAt: string;
    readonly reviewUrl: string;
  };
}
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

export type DashboardCancellationTarget =
  | { readonly kind: "execution"; readonly attempt: number }
  | { readonly kind: "queued"; readonly queuedAt: string; readonly afterAttempt: number };

export interface DashboardCardBase {
  readonly repositoryId: string;
  /** Display-only owner/name from repository metadata, preserving casing; absent when unavailable or invalid. */
  readonly repositoryLabel?: string;
  readonly pullRequestNumber: number;
  readonly pullRequestUrl: string;
  readonly headSha: string;
  readonly authorLogin?: string;
  readonly requestedAt?: string;
  /** Latest recorded meaningful change of this card's authority, normalized to UTC; absent when unknown. */
  readonly updatedAt?: string;
  readonly requestEpoch?: string;
  readonly evidenceEpoch?: string;
  readonly jobId?: string;
  readonly priority?: number;
  readonly cancellable: boolean;
  readonly cancellation?: DashboardCancellationTarget;
  readonly retryable?: boolean;
  /**
   * Retry is refused only because a review POST of the head is unresolved: the card offers Retry behind a
   * confirmation that the operator checked the pull request on GitHub and no review of this head was posted.
   */
  readonly unresolvedPost?: boolean;
  /** Durable publication boundary state, when publication rather than request admission owns the card. */
  readonly publicationState?: PublicationIntentState;
}

export interface DashboardRequestedAwaitingCiCard extends DashboardCardBase {
  readonly kind: "REQUESTED_AWAITING_CI";
  readonly lane: "Queued";
  readonly tag: "REVIEW REQUESTED";
  readonly copy: "Review requested · awaiting CI observation.";
  /** Whether current-head CI is pending or running; stale request metadata is not evidence. */
  readonly ciRunning: boolean;
  readonly ciStatus?: CiStatus;
}

export interface DashboardRequestedAwaitingAdmissionCard extends DashboardCardBase {
  readonly kind: "REQUESTED_AWAITING_ADMISSION";
  readonly lane: "Queued";
  readonly tag: "CI OBSERVED";
  readonly copy: "CI observed · awaiting admission.";
  /** Whether current-head CI is still running, independent of its terminal status. */
  readonly ciRunning: boolean;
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
  /** Explicit admission bypass for a known manual queue, never inferred from missing CI evidence. */
  readonly ciBypass?: true;
  /** Latest exact-head CI evidence; eligibility is never inferred from job history. */
  readonly ciObservation?: {
    readonly status: CiStatus;
    readonly running: boolean;
    /** Effective requirement for this request authority, including manual admission bypass. */
    readonly requirePassedCi: boolean;
    /** Current-policy evidence or an explicit manual CI-policy bypass. */
    readonly policyCurrent: boolean;
  };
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
  /** Audit identity for hiding this observed stop, never execution authority. */
  readonly stopToken?: string;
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
  /** The review is queued or running: there is nothing to retry. */
  | "terminal"
  /** The review was already published for that head and request. */
  | "blocked_publication_committed"
  /** A review POST for the head it would review is still being reconciled. */
  | "blocked_publication_unresolved"
  /** The pull request is closed or merged. */
  | "blocked_closed"
  /** A confirmed unresolved-POST retry: GitHub's head is no longer the head the operator confirmed. */
  | "blocked_head_changed"
  /** The pull request's current state did not admit a new attempt. */
  | "blocked_stale";

/** The operator confirmed an unresolved review POST was not posted, but recording it as absent failed. */
export class UnresolvedPostSettleError extends Error {
  constructor(cause: unknown) {
    super(
      `The unresolved review POST could not be recorded as not posted: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
    this.name = "UnresolvedPostSettleError";
  }
}

export interface CompletedReviewSnapshot {
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  readonly headSha: string;
  /** Exact sealed request epoch answered by this publication, when proven. */
  readonly requestEpoch?: string;
  /** The exact review request answered when publication was bound to a newer current head. */
  readonly answeredHeadSha?: string;
  /** Authenticated reviewer, authorized COMMENT mode, native commit ID and marker were verified. */
  readonly verifiedCommentReview?: boolean;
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
  /** Exact sealed request epoch answered by this publication, when proven. */
  readonly requestEpoch?: string;
  /** The exact review request answered when publication was bound to a newer current head. */
  readonly answeredHeadSha?: string;
  /** Authenticated reviewer, authorized COMMENT mode, native commit ID and marker were verified. */
  readonly verifiedCommentReview?: boolean;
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

/**
 * The one definition of "the operator may retry this review now", from durable
 * state alone. The dashboard card draws its Retry button from it and the retry
 * itself re-evaluates it inside its transaction. `stopToken` is present when
 * the retry also releases an operator stop.
 */
export type OperatorRetryDisposition =
  | {
      readonly outcome: "retryable";
      readonly jobId: string;
      readonly repositoryId: string;
      readonly pullRequestNumber: number;
      readonly pullRequestUrl: string;
      readonly stopToken?: string;
    }
  | { readonly outcome: Exclude<RetryReviewOutcome, "requeued"> };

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

export type SeverityV1 = "P0" | "P1" | "P2" | "P3";
export type SourceRoleV1 = "A1" | "A2" | "A3" | "A4" | "A5";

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

export type LimitationCategoryV1 =
  | "environment_unavailable"
  | "evidence_unavailable"
  | "verification_not_run"
  | "ci_unavailable"
  | "platform_unknown"
  | "binary_unsupported";
export interface TypedLimitationV1 {
  readonly limitationId: string;
  readonly schemaVersion: 1;
  readonly category: LimitationCategoryV1;
  readonly fact: string;
  readonly preventedClaim: string;
  readonly evidence?: BinaryUnsupportedEvidenceV1 | HostPolicyEvidenceV1;
  readonly relatedRawFindingIndex?: number;
  readonly sourceRole: SourceRoleV1;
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

export class DeliverySecurityError extends Error {
  constructor(deliveryId: string) {
    super(`Webhook delivery ${deliveryId} was replayed with a different payload hash`);
    this.name = "DeliverySecurityError";
  }
}

export class ReviewIngressPayloadConflictError extends Error {
  constructor(source: string, dedupeKey: string) {
    super(`Review ingress ${source}:${dedupeKey} was replayed with a different payload hash`);
    this.name = "ReviewIngressPayloadConflictError";
  }
}

/** Attempts one evidence epoch gets before a review that exceeds its deadline fails instead of deferring again. */
export const REVIEW_DEADLINE_MAX_ATTEMPTS = 3;
