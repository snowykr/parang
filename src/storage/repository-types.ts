import { canonicalizeJson, type JsonValue, sha256Hex } from "../contracts/canonical.js";
import { redactCredentialMaterial } from "../review/renderer.js";
import type { ReviewSourceFailure } from "../runtime/review-source-identity.js";

export type Provider = "github";

export interface EnvironmentRequeueTarget {
  readonly jobId: string;
  readonly attempt: number;
}

export interface EnvironmentRequeueConfirmationTarget extends EnvironmentRequeueTarget {
  readonly pullRequestNumber: number;
}

export interface LocalReviewDrainConvergence {
  readonly kind: "local_supervisor_drained";
  readonly resultObserved: boolean;
  readonly jobId: string;
  readonly claimToken: string;
  readonly workspaceRoot: string;
  readonly checkoutName: string;
}

export interface LocalReviewNotStarted {
  readonly kind: "local_not_started";
  readonly resultObserved: boolean;
  readonly jobId: string;
  readonly claimToken: string;
  readonly workspaceRoot: string;
  readonly checkoutName: string;
}

export interface EnvironmentRequeueOperation {
  readonly id: string;
  readonly environmentId: string;
  readonly environmentRevision: number;
  readonly items: readonly (EnvironmentRequeueConfirmationTarget & {
    readonly state: "checking" | "requeued" | "excluded";
    readonly reason: string | null;
  })[];
}

/** Stable implicit request identity, not an event timestamp or a sortable time. */
export function makeAutoSelfReviewEpoch(identity: {
  readonly host: string;
  readonly userId: string;
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  readonly headSha: string;
}): string {
  if (
    !identity.host ||
    identity.host.trim() !== identity.host ||
    !/^[0-9]+$/.test(identity.userId) ||
    BigInt(identity.userId) < 1n ||
    !identity.repositoryId ||
    identity.repositoryId.trim() !== identity.repositoryId ||
    !Number.isSafeInteger(identity.pullRequestNumber) ||
    identity.pullRequestNumber < 1 ||
    !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(identity.headSha)
  )
    throw new TypeError("invalid auto-self review identity");
  const digest = sha256Hex(
    canonicalizeJson({
      schemaVersion: 1,
      authority: "auto_self",
      host: identity.host.toLowerCase(),
      userId: BigInt(identity.userId).toString(),
      repositoryId: identity.repositoryId,
      pullRequestNumber: identity.pullRequestNumber,
      headSha: identity.headSha.toLowerCase(),
    }),
  );
  // Retain all 256 bits. Date parsing truncates this fraction to milliseconds,
  // so compare the complete epoch string and never round-trip it through Date.
  return `1970-01-01T00:00:00.${BigInt(`0x${digest}`).toString().padStart(78, "0")}Z`;
}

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
export type CiRollupState = "SUCCESS" | "FAILURE" | "ERROR" | "PENDING" | "EXPECTED" | null;
export type CiPolicyResult = "SATISFIED" | "NO_EVIDENCE" | "MISSING" | "DUPLICATE" | "UNSATISFIED";
export type CiActivity = "queued" | "pending" | "in_progress";
/** Persisted evaluator proof. Activity is display-only and never part of any fingerprint. */
export interface CiProofFields {
  readonly ciEvaluatorVersion: 1;
  readonly rollupState: CiRollupState;
  readonly ciPolicyResult: CiPolicyResult;
  readonly ciActivity?: CiActivity;
}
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

/** The executable direct-entry guard only; prompt and runtime versions are not policy identity. */
export const CHECKOUT_POLICY_DIGEST = sha256Hex(
  canonicalizeJson({ version: 1, directory: ".gjc", allowedDirectEntries: ["agents"] }),
);

export interface CheckoutPolicyBlock {
  readonly schemaVersion: 1;
  readonly checkoutPolicyDigest: string;
  readonly blockedInputsDigest: string;
  readonly paths: readonly string[];
  readonly omittedPathCount: number;
}

/** Public evidence is a direct relative filename, never escaped or truncated into a different path. */
export function isCheckoutPolicyDisplayPath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.startsWith(".gjc/") &&
    value.length > 5 &&
    !/[^A-Za-z0-9._-]/.test(value.slice(5)) &&
    value !== ".gjc/." &&
    value !== ".gjc/.." &&
    value !== ".gjc/agents" &&
    Buffer.byteLength(value, "utf8") <= 160 &&
    redactCredentialMaterial(value) === value
  );
}

/** Validate the bounded host-authored payload before accepting it as a domain result. */
export function assertCheckoutPolicyBlock(value: unknown): asserts value is CheckoutPolicyBlock {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new TypeError("checkout policy block must be an object");
  const block = value as Record<string, unknown>;
  const fields = new Set(["schemaVersion", "checkoutPolicyDigest", "blockedInputsDigest", "paths", "omittedPathCount"]);
  if (
    Object.keys(block).some((field) => !fields.has(field)) ||
    block.schemaVersion !== 1 ||
    block.checkoutPolicyDigest !== CHECKOUT_POLICY_DIGEST ||
    typeof block.blockedInputsDigest !== "string" ||
    block.blockedInputsDigest.length !== 64 ||
    !/^[0-9a-f]{64}$/.test(block.blockedInputsDigest) ||
    !Array.isArray(block.paths) ||
    block.paths.length > 8 ||
    Array.from(block.paths).some((path) => !isCheckoutPolicyDisplayPath(path)) ||
    new Set(block.paths).size !== block.paths.length ||
    Buffer.byteLength(JSON.stringify(block.paths), "utf8") > 2_048 ||
    typeof block.omittedPathCount !== "number" ||
    !Number.isSafeInteger(block.omittedPathCount) ||
    block.omittedPathCount < 0 ||
    !Number.isSafeInteger(block.paths.length + block.omittedPathCount) ||
    block.paths.length + block.omittedPathCount === 0
  )
    throw new TypeError("invalid checkout policy block");
}

/** Stable condition identity; attempt, authorization, account and template metadata are not notice identity. */
export interface CheckoutPolicyNoticeIdentity {
  readonly version: 1;
  readonly purpose: "checkout_policy_notice";
  readonly githubHost: string;
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  readonly headSha: string;
  readonly baseSha: string;
  readonly checkoutPolicyDigest: string;
  readonly reasonCode: "checkout_policy_blocked";
  readonly blockedInputsDigest: string;
}

export const CHECKOUT_POLICY_NOTICE_TEMPLATE_VERSION = 1;

/** Require the already-canonical bare host used by HTTPS GitHub bindings, without importing the gateway. */
function assertCheckoutPolicyNoticeHost(host: string): void {
  if (typeof host !== "string" || !host || host === "api.github.com")
    throw new TypeError("invalid checkout policy notice host");
  const url = new URL(`https://${host}`);
  if (
    url.protocol !== "https:" ||
    url.username !== "" ||
    url.password !== "" ||
    url.pathname !== "/" ||
    url.search !== "" ||
    url.hash !== "" ||
    !url.hostname ||
    url.host !== host
  )
    throw new TypeError("checkout policy notice host must already be canonical");
}

/** Exact condition bytes. Historical guard digests remain valid without reinterpreting old proofs. */
export function canonicalCheckoutPolicyNoticeIdentity(identity: CheckoutPolicyNoticeIdentity): string {
  if (
    identity.version !== 1 ||
    identity.purpose !== "checkout_policy_notice" ||
    identity.reasonCode !== "checkout_policy_blocked" ||
    typeof identity.repositoryId !== "string" ||
    !identity.repositoryId ||
    identity.repositoryId.trim() !== identity.repositoryId ||
    /[\u0000-\u001F\u007F]/.test(identity.repositoryId) ||
    !Number.isSafeInteger(identity.pullRequestNumber) ||
    identity.pullRequestNumber < 1 ||
    typeof identity.headSha !== "string" ||
    !V2_COMMIT.test(identity.headSha) ||
    typeof identity.baseSha !== "string" ||
    !V2_COMMIT.test(identity.baseSha) ||
    typeof identity.checkoutPolicyDigest !== "string" ||
    !V2_SHA256.test(identity.checkoutPolicyDigest) ||
    typeof identity.blockedInputsDigest !== "string" ||
    !V2_SHA256.test(identity.blockedInputsDigest)
  )
    throw new TypeError("invalid checkout policy notice identity");
  assertCheckoutPolicyNoticeHost(identity.githubHost);
  return canonicalizeJson({
    version: identity.version,
    purpose: identity.purpose,
    githubHost: identity.githubHost,
    repositoryId: identity.repositoryId,
    pullRequestNumber: identity.pullRequestNumber,
    headSha: identity.headSha,
    baseSha: identity.baseSha,
    checkoutPolicyDigest: identity.checkoutPolicyDigest,
    reasonCode: identity.reasonCode,
    blockedInputsDigest: identity.blockedInputsDigest,
  });
}

export function checkoutPolicyNoticeConditionDigest(identity: CheckoutPolicyNoticeIdentity): string {
  return sha256Hex(canonicalCheckoutPolicyNoticeIdentity(identity));
}

export function checkoutPolicyNoticeActionKey(identity: CheckoutPolicyNoticeIdentity): string {
  return `blocked.v1:${checkoutPolicyNoticeConditionDigest(identity)}`;
}

export function checkoutPolicyNoticeMarker(identity: CheckoutPolicyNoticeIdentity): string {
  return `<!-- parang:blocked.v1:${checkoutPolicyNoticeConditionDigest(identity)} -->`;
}

/** New notices use only the current host-authored template and strictly validated current block proof. */
export function renderCheckoutPolicyNotice(identity: CheckoutPolicyNoticeIdentity, block: CheckoutPolicyBlock): string {
  assertCheckoutPolicyBlock(block);
  const marker = checkoutPolicyNoticeMarker(identity);
  if (
    block.checkoutPolicyDigest !== identity.checkoutPolicyDigest ||
    block.blockedInputsDigest !== identity.blockedInputsDigest
  )
    throw new TypeError("checkout policy notice proof does not match its condition");
  const body = [
    "Checkout policy blocked the reviewer before analysis.",
    "",
    "No analysis, verdict, or code review was produced.",
    "",
    "The `.gjc` direct-entry policy allows only `agents`; other entries prevented reviewer launch.",
    "",
    "Unsupported entries:",
    ...(block.paths.length ? block.paths.map((path) => `- \`${path}\``) : ["No safe paths can be displayed."]),
    `Additional unsupported entries omitted: ${block.omittedPathCount}.`,
    "",
    "Resolve unsupported entries and Retry.",
    "",
    "Reported by parang",
    "",
    marker,
  ].join("\n");
  assertCheckoutPolicyNoticePayload(identity, checkoutPolicyNoticeActionKey(identity), marker, body, sha256Hex(body));
  return body;
}

/** Validate retained purpose-specific seals, never rerender or rewrite a historical body. */
export function assertCheckoutPolicyNoticePayload(
  identity: CheckoutPolicyNoticeIdentity,
  actionKey: string,
  marker: string,
  body: string,
  bodyDigest: string,
): void {
  const conditionDigest = checkoutPolicyNoticeConditionDigest(identity);
  if (
    actionKey !== `blocked.v1:${conditionDigest}` ||
    marker !== `<!-- parang:blocked.v1:${conditionDigest} -->` ||
    typeof body !== "string" ||
    typeof bodyDigest !== "string" ||
    !V2_SHA256.test(bodyDigest) ||
    sha256Hex(body) !== bodyDigest
  )
    throw new TypeError("checkout policy notice payload does not bind its condition");
  if (
    Buffer.byteLength(body, "utf8") > 4_096 ||
    Buffer.from(body, "utf8").toString("utf8") !== body ||
    redactCredentialMaterial(body) !== body ||
    /[\u0000-\u0009\u000B-\u001F\u007F]/.test(body) ||
    !body.includes("Checkout policy blocked") ||
    !body.includes("before analysis") ||
    !body.includes("No analysis, verdict, or code review was produced.") ||
    body.includes("Reviewed the exact remote head:") ||
    body.includes("parang:pub.v2") ||
    (body.match(/<!--/g) ?? []).length !== 1 ||
    (body.match(/^Reported by parang$/gm) ?? []).length !== 1 ||
    !body.endsWith(`\n\nReported by parang\n\n${marker}`)
  )
    throw new TypeError(
      "checkout policy notice must be a bounded redacted blocked-purpose body with one marker and footer",
    );
}

export interface CheckoutPolicyNoticePublisher {
  readonly publisherUserId: string;
  readonly publisherHost: string;
  readonly publisherLogin: string;
}

export type CheckoutPolicyNoticeState =
  | "PENDING"
  | "RESERVED"
  | "DEFERRED"
  | "POST_FENCED"
  | "AMBIGUOUS"
  | "RECONCILING"
  | "CONFIRMED"
  | "ABSENT"
  | "STOPPED";

/** Internal fresh-verifier evidence derived only from the authorizing receipt. */
export interface CheckoutPolicyNoticeAuthority {
  readonly jobId: string;
  readonly runId: string;
  readonly evidenceEpoch: string;
  readonly requestEpoch?: string;
  readonly ciFingerprint?: string;
  readonly reviewConfigId: string;
  readonly policyDigest: string;
  readonly observedDescriptionDigest: string;
  readonly projectionDigest: string;
  readonly requestAuthority: "assignment" | "auto_self" | "manual";
}

/** A purpose-specific immutable seal, never a normal review or review lease. */
export interface CheckoutPolicyNotice extends CheckoutPolicyNoticePublisher {
  readonly id: string;
  readonly identity: CheckoutPolicyNoticeIdentity;
  readonly conditionDigest: string;
  readonly actionKey: string;
  readonly marker: string;
  readonly body: string;
  readonly bodyDigest: string;
  readonly templateVersion: number;
  readonly publicationTarget: "pr_comment";
  readonly originBlockReceiptId: string;
  readonly authorizingBlockReceiptId: string;
  readonly state: CheckoutPolicyNoticeState;
}

export interface CheckoutPolicyNoticeClaim extends CheckoutPolicyNotice {
  readonly authority: CheckoutPolicyNoticeAuthority;
  readonly claimToken: string;
  readonly leaseExpiresAt: string;
  readonly claimKind: "delivery" | "reconciliation";
}

export interface CheckoutPolicyNoticePublication {
  readonly reviewId: number;
  readonly reviewHeadSha: string;
  readonly reviewState: "COMMENTED";
  readonly submittedAt: string;
  readonly body: string;
  readonly publication: "pr_comment";
}

export type CheckoutPolicyNoticeSafeCode =
  | "checkout_policy_notice_transient"
  | "checkout_policy_notice_ambiguous"
  | "checkout_policy_notice_stopped"
  | "checkout_policy_notice_authority_revoked"
  | "checkout_policy_notice_retry_exhausted";

export type ReviewCompletionKind =
  | "blocked"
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

/** Evidence verified by the coordinator against the original authenticated journal owner. */
export interface RemoteReviewDrainConvergence {
  readonly claimToken: string;
  readonly jobId: string;
  readonly attemptId: string;
  readonly environmentId: string;
  readonly agentId: string;
  readonly agentIncarnation: string;
  readonly descriptorDigest: string;
  readonly evidence: "supervisor_drained" | "not_started";
  readonly admissionReceipt?: {
    readonly attemptId: string;
    readonly descriptorDigest: string;
    readonly environmentId: string;
    readonly agentId: string;
    readonly agentIncarnation: string;
    readonly decision: "admitted" | "never_admit";
    readonly closedNoResult: boolean;
  };
  /** Authenticated resident fenced late results after the executor ended without a result or closure. */
  readonly terminalUnknown?: boolean;
  /** Why this attempt could not prepare its source, from the same inventory entry. */
  readonly sourceFailure?: ReviewSourceFailure;
  /** Digest delivered with this exact authenticated drained inventory entry. */
  readonly retainedResultDigest?: string;
  /** Explicit retained-result absence from drained inventory or a durable unknown-attempt fence. */
  readonly noResult: boolean;
}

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
  readonly checkoutPolicyBlock?: CheckoutPolicyBlock;
}

/** Rejects contradictory typed outcomes before they can become durable state. */
export function assertReviewCompletion(outcome: ReviewCompletion): void {
  if (outcome.kind === "blocked") {
    const fields = new Set([
      "kind",
      "code",
      "detail",
      "retry",
      "phase",
      "evidenceEpoch",
      "requestEpoch",
      "ciFingerprint",
      "policyDigest",
      "checkoutPolicyBlock",
    ]);
    if (
      outcome.code !== "checkout_policy_blocked" ||
      outcome.retry !== "none" ||
      outcome.phase !== "controller" ||
      Object.keys(outcome).some((field) => !fields.has(field)) ||
      outcome.detail === null ||
      typeof outcome.detail !== "object" ||
      Array.isArray(outcome.detail) ||
      Object.keys(outcome.detail).some((field) => field !== "phase" && field !== "code") ||
      ((outcome.detail as { readonly phase?: unknown }).phase !== undefined &&
        (outcome.detail as { readonly phase?: unknown }).phase !== "controller") ||
      ((outcome.detail as { readonly code?: unknown }).code !== undefined &&
        (outcome.detail as { readonly code?: unknown }).code !== "checkout_policy_blocked")
    )
      throw new TypeError("checkout policy block must be a closed terminal controller disposition");
    assertCheckoutPolicyBlock(outcome.checkoutPolicyBlock);
  } else if (outcome.checkoutPolicyBlock !== undefined) {
    throw new TypeError("only blocked review outcomes may carry a checkout policy block");
  }
  const staleCodes = new Set([
    "head_changed",
    "base_changed",
    "description_changed",
    "request_not_active",
    "review_request_removed",
    "pull_request_closed",
    "pull_request_draft",
    "review_config_changed",
    "controller_policy_changed",
    "ci_not_authorized",
    "publication_marker_absent",
    "publication_authority_mismatch",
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

/** Read-only operator classification of a native review pair before any POST boundary. */
export type PublicationPrePostDisposition = "LIVE" | "SUPERSEDED_PRE_POST" | "UNKNOWN";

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

export type PublicationTarget = "formal_review" | "pr_comment";

export type PublicationFenceRejectionCode = "head_changed" | "claim_revoked" | "required_ci" | "duplicate" | "rejected";

export interface PublicationFenceRejection {
  readonly code: PublicationFenceRejectionCode;
  readonly reason: string;
}

export interface PublicationFenceInputV2 {
  readonly intentId: string;
  readonly actionId: string;
  readonly identityDigest: string;
  readonly actionKey: string;
  readonly bodyDigest: string;
  readonly claimToken: string;
  readonly target: PublicationTarget;
  readonly publisherUserId: string;
  readonly publisherHost: string;
  readonly ciSnapshotCursor?: string | null;
}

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
  captureCiObservationCursor(repositoryId: string, pullRequestNumber: number): string | null;
  withPublicationFenceLock<T>(operation: () => T): T;
  fencePublicationV2(input: PublicationFenceInputV2): boolean;
  publicationFenceRejectionReasonV2(input: PublicationFenceInputV2): PublicationFenceRejection;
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

export type RequestedReviewCiDisposition = "awaiting_ci" | "awaiting_admission";

export type RepositoryManagementUpdate =
  | { readonly kind: "updated"; readonly managed: boolean; readonly revision: number }
  | { readonly kind: "conflict"; readonly managed: boolean; readonly revision: number }
  | { readonly kind: "not_found" };

export interface RepositoryInput {
  readonly id: string;
  readonly provider: Provider;
  readonly externalId: string;
  readonly owner: string;
  readonly name: string;
  readonly defaultBranch: string;
  /** Independent durable management state, returned by repository reads. */
  readonly managed?: boolean;
  readonly managementRevision?: number;
  /** Automatic reviews on; only automatic admission paths read it. */
  readonly enabled?: boolean;
  /** Shown in the repository list (default true); manual reviews of unlisted rows still run. */
  readonly listed?: boolean;
  readonly useWebhook?: boolean;
  readonly ciSource?: "rest_check_runs" | "graphql_status_check_rollup";
  readonly requirePassedCi?: boolean;
  /** Monotonic policy-edit revision; false<->true CI policy transitions advance it. */
  readonly ciPolicyRevision?: number;
  /** Last CI-strengthening generation; passed-CI identity uses it, never the switch. */
  readonly ciEnforcementGeneration?: number;
  readonly requiredCiChecks?: readonly string[];
  /** New automatic self admission defaults ON; OFF leaves admitted work intact. */
  readonly autoSelfReview?: boolean;
  /** CI-failed and merge-conflict PR comments; display only, never review identity or scheduling. */
  readonly prNotices?: boolean;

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
  /** Durable admission authority, independent of poll/webhook transport. */
  readonly requestAuthority?: "assignment" | "auto_self" | "manual";
  readonly claimToken?: string;
  /** Absolute controller deadline; only on newly claimed, undispatched remote work. */
  readonly preparationDeadline?: string;
  /** Immutable placement for this claim; never inferred from transport availability. */
  readonly environmentId?: string;
  readonly environmentIncarnation?: string;
  /** Controller-only recovery of a sealed same-epoch payload; consumes no compute lane. */
  readonly publicationOnly?: boolean;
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
/** Public projection only; durable jobs and runs retain their physical state. */
export type PublicReviewState = "QUEUED" | "RUNNING" | "COMPLETED" | "FAILED" | "CANCELLED" | "BLOCKED";
export const CHECKOUT_POLICY_BLOCK_SUMMARY = "Review blocked by checkout policy; no analysis or verdict was produced.";
export interface DashboardJob {
  readonly id: string;
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  /** Exact GitHub pull-request URL derived from the configured repository. */
  readonly pullRequestUrl: string;
  readonly headSha: string;
  readonly baseSha: string;
  readonly state: PublicReviewState;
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
/** Allowlisted first failure for one execution, independent of its eventual disposition. */
export interface DashboardFirstFailure {
  readonly stage: string;
  readonly reason: string;
}
/** Public per-attempt execution history; no claim or controller-session authority. */
export interface DashboardReviewExecution {
  /** Latest observed PR author, when metadata is available. */
  readonly authorLogin?: string;
  readonly jobId: string;
  readonly environmentId?: string;
  readonly environmentLabel?: string;
  readonly repositoryId: string;
  /** Display-only owner/name from repository metadata, preserving casing; absent when unavailable or invalid. */
  readonly repositoryLabel?: string;
  readonly pullRequestNumber: number;
  readonly pullRequestUrl: string;
  readonly headSha: string;
  readonly attempt: number;
  readonly state: Exclude<PublicReviewState, "QUEUED">;
  readonly startedAt: string;
  readonly finishedAt?: string;
  readonly cancellable: boolean;
  readonly outcomeCode?: string;
  readonly firstFailure?: DashboardFirstFailure;
  readonly summary: string;
  readonly result?: {
    readonly reviewState: CompletedReviewState;
    readonly headSha: string;
    readonly submittedAt: string;
    readonly reviewUrl: string;
  };
}
/** Selects durable attempts for the paged per-attempt projection; predicates apply before the page. */
export interface DashboardReviewExecutionFilter {
  readonly repositoryId?: string;
  readonly jobId?: string;
  readonly limit: number;
  readonly offset: number;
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
  /** Latest attempt for scoping Retry feedback, not retry authority. Zero before the first claim. */
  readonly retryAttempt?: number;
  /**
   * Retry is refused only because a review POST of the head is unresolved: the card offers Retry behind a
   * confirmation that the operator checked the pull request on GitHub and no review of this head was posted.
   */
  readonly unresolvedPost?: boolean;
  /** Durable publication boundary state, when publication rather than request admission owns the card. */
  readonly publicationState?: PublicationIntentState;
  /** First failure of the displayed attempt, absent when not recorded. */
  readonly firstFailure?: DashboardFirstFailure;
}

/** A PR notice shows at most this many failing check names, each at most this many characters. */
export const NOTICE_CHECK_NAME_LIMIT = 20;
export const NOTICE_CHECK_NAME_MAX_LENGTH = 100;

/** Failing check names one CI observation saw, bounded for display. Never CI or admission authority. */
export interface FailedCheckNames {
  readonly names: readonly string[];
  /** Distinct failing checks, including any beyond the display limit. */
  readonly total: number;
}

/**
 * Distinct, sorted and bounded names; undefined when there are none. The checks are counted
 * before their names are clipped, so names that differ only past the clip stay separate checks.
 */
export function boundedFailedCheckNames(names: readonly string[] | undefined): FailedCheckNames | undefined {
  if (names === undefined) return undefined;
  const distinct = [
    ...new Set(
      names
        .map((name) =>
          name
            .replace(/[\p{Cc}\p{Cf}]/gu, " ")
            .replace(/\s+/g, " ")
            .trim(),
        )
        .filter((name) => name.length > 0),
    ),
  ].sort();
  if (distinct.length === 0) return undefined;
  const shown = new Set(distinct.map((name) => [...name].slice(0, NOTICE_CHECK_NAME_MAX_LENGTH).join("")));
  return { names: [...shown].slice(0, NOTICE_CHECK_NAME_LIMIT), total: distinct.length };
}

export function parseFailedCheckNames(json: string | null): FailedCheckNames | undefined {
  if (json === null) return undefined;
  const value = JSON.parse(json) as { names?: unknown; total?: unknown };
  if (
    !Array.isArray(value.names) ||
    value.names.length === 0 ||
    !value.names.every((name) => typeof name === "string") ||
    typeof value.total !== "number"
  )
    return undefined;
  return { names: value.names as string[], total: value.total };
}

/** One dated statement of a PR notice; every entry was true when it was written. */
export type PullRequestNoticeEntry =
  | {
      readonly kind: "ci_failed";
      readonly headSha: string;
      readonly snapshotId: string;
      readonly observedAt: string;
      readonly checks: FailedCheckNames;
    }
  | {
      readonly kind: "merge_conflict";
      readonly headSha: string;
      readonly baseSha: string;
      readonly observedAt: string;
    }
  | {
      readonly kind: "fixed";
      readonly headSha: string;
      readonly snapshotId: string;
      readonly observedAt: string;
      /** Absent when the review of the passing head failed or was cancelled. */
      readonly review?: "queued" | "running" | "done";
    }
  | {
      /** GitHub reported no merge conflict on this head; ends a merge-conflict notice like `fixed`. */
      readonly kind: "mergeable";
      readonly headSha: string;
      readonly observedAt: string;
    };

export type PullRequestNoticeState = "PENDING" | "POSTING" | "ACTIVE" | "RESOLVED" | "ABANDONED";

/** What a notice reports; also the kind of the entry that starts it. */
export type PullRequestNoticeKind = "ci_failed" | "merge_conflict";

/** An open PR notice: one editable issue comment per pull request and kind. */
export interface PullRequestNotice {
  readonly id: string;
  readonly repositoryId: string;
  readonly owner: string;
  readonly name: string;
  readonly pullRequestNumber: number;
  readonly kind: PullRequestNoticeKind;
  readonly state: PullRequestNoticeState;
  readonly entries: readonly PullRequestNoticeEntry[];
  readonly commentId?: number;
  readonly publisherUserId?: string;
  readonly appliedBodyDigest?: string;
}

/**
 * What committed state says about one pull request's notice of one kind. A subject carries
 * only the facts of its kind: `failing` for `ci_failed`, `conflicting` and `mergeable` for
 * `merge_conflict`; `fixed` and `ending` are judged alike for both.
 */
export interface PullRequestNoticeSubject {
  readonly repositoryId: string;
  readonly owner: string;
  readonly name: string;
  readonly pullRequestNumber: number;
  readonly kind: PullRequestNoticeKind;
  readonly notice?: PullRequestNotice;
  /**
   * The dashboard's CI failed card holds for a waiting request, with at least one failing name,
   * and no review asked for by hand is queued or running for the request's head.
   */
  readonly failing?: Extract<PullRequestNoticeEntry, { kind: "ci_failed" }>;
  /**
   * The dashboard's CONFLICTING card holds for a waiting request, and the read that stored
   * the conflict also read the head's checks and found none at all. Nothing stored since says
   * otherwise: the pull request's latest snapshot is of that head, `PENDING` with nothing
   * running and no workflow waiting for approval. For a daemon pass, that read was made in
   * the pass itself. The card under
   * the tag must be the request waiting for CI, not a review already queued, and no review
   * asked for by hand is queued or running for the request's head.
   */
  readonly conflicting?: Extract<PullRequestNoticeEntry, { kind: "merge_conflict" }>;
  /**
   * The head last asked for passed with nothing running, and a review exists for it, both
   * under the repository's current review policy.
   */
  readonly fixed?: Extract<PullRequestNoticeEntry, { kind: "fixed" }>;
  /**
   * The committed, still current display observation of the head last asked for is an explicit
   * `MERGEABLE` read. A display row that is cleared, invalidated or expired says nothing.
   */
  readonly mergeable?: Extract<PullRequestNoticeEntry, { kind: "mergeable" }>;
  /**
   * Tracking stops without an edit. `repository`: removed, off, unlisted, switch off or CI no
   * longer required; it outranks `fixed`. `pull_request`: closed, no open request, or stopped.
   */
  readonly ending?: "repository" | "pull_request";
}

/**
 * The entries a notice's next GitHub write carries, judged from the subject a reservation
 * derives inside its transaction; undefined when no write is due any more.
 */
export type PullRequestNoticeDecision = (
  subject: PullRequestNoticeSubject,
) => readonly PullRequestNoticeEntry[] | undefined;

export const WAITING_MERGEABILITY_POLL_INTERVAL_MS = 30_000;
export const WAITING_MERGEABILITY_POLL_CYCLE_SIZE = 4;
/**
 * How old an authenticated read may be when its result is committed. A committed
 * row without a stamped expiry also stays current only this long.
 */
export const WAITING_MERGEABILITY_MAX_AGE_MS =
  WAITING_MERGEABILITY_POLL_INTERVAL_MS * WAITING_MERGEABILITY_POLL_CYCLE_SIZE;

/**
 * How long a committed display observation stays current: one polling cycle of the
 * reconciliation cadence that revisits it. The daemon stamps the expiry on the row,
 * so a reader needs neither this nor the cadence.
 */
export function waitingMergeabilityLifetimeMs(
  reconciliationIntervalMs = WAITING_MERGEABILITY_POLL_INTERVAL_MS,
): number {
  return reconciliationIntervalMs * WAITING_MERGEABILITY_POLL_CYCLE_SIZE;
}

/** Display-only captured authority. Never admission or execution permission. */
export interface WaitingMergeabilityAuthority {
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  readonly headSha: string;
  readonly baseSha: string | null;
  readonly githubHost: string | null;
  readonly requestAuthority: "assignment" | "auto_self" | "manual";
  readonly authorityDigest: string;
  readonly expectedDisplayCursor: string | null;
  readonly conflictRevocation?: string;
}

export interface WaitingMergeabilityObservation {
  readonly headSha: string;
  readonly baseSha: string | null;
  readonly mergeability: string | null;
  readonly observedAt: string;
  /**
   * The same read also read the head's checks and GitHub reported none at all. Left out by a
   * read of the pull request alone, and by a read that found any check, whatever its state.
   */
  readonly noChecks?: boolean;
}

export interface DashboardCiProofFields {
  readonly ciEvaluatorVersion?: 1;
  readonly rollupState?: CiRollupState;
  readonly ciPolicyResult?: CiPolicyResult;
  readonly ciActivity?: CiActivity;
}

export interface DashboardCiObservation extends DashboardCiProofFields {
  readonly status: CiStatus;
  readonly running: boolean;
  /** Effective requirement for this request authority, including manual admission bypass. */
  readonly requirePassedCi: boolean;
  /** Current-policy evidence or an explicit manual CI-policy bypass. */
  readonly policyCurrent: boolean;
  /** Display-only: the head's workflows await maintainer approval, whatever else is pending. */
  readonly ciApprovalWaiting?: true;
}

export interface DashboardConflictingCard extends DashboardCardBase {
  readonly kind: "CONFLICTING";
  readonly lane: "Inactive";
  readonly tag: "CONFLICTING";
  readonly copy: "Pull request has merge conflicts.";
  readonly baseSha: string;
  readonly mergeabilityObservedAt: string;
  readonly ciStatus?: CiStatus;
  readonly ciRunning?: boolean;
  readonly ciObservation?: DashboardQueuedCard["ciObservation"];
  readonly ciBypass?: true;
  readonly gate?: DashboardQueuedGate;
  readonly retryNotBefore?: string;
  readonly error?: string;
}

export interface DashboardRequestedAwaitingCiCard extends DashboardCardBase, DashboardCiProofFields {
  readonly kind: "REQUESTED_AWAITING_CI";
  /** Inactive only while confirmed current-head evidence shows required CI held for approval. */
  readonly lane: "Queued" | "Inactive";
  /** CI APPROVAL WAITING: the head's workflows await maintainer approval on GitHub. */
  readonly tag: "REVIEW REQUESTED" | "CI APPROVAL WAITING";
  readonly copy: "Review requested · awaiting CI observation.";
  /** Whether current-head CI is pending or running; stale request metadata is not evidence. */
  readonly ciRunning: boolean;
  readonly ciStatus?: CiStatus;
  /** Proof-bearing current-head observation, when an evaluator-versioned row exists. */
  readonly ciObservation?: DashboardCiObservation;
}

export interface DashboardRequestedAwaitingAdmissionCard extends DashboardCardBase, DashboardCiProofFields {
  readonly kind: "REQUESTED_AWAITING_ADMISSION";
  readonly lane: "Queued";
  readonly tag: "CI OBSERVED";
  readonly copy: "CI observed · awaiting admission.";
  /** Whether current-head CI is still running, independent of its terminal status. */
  readonly ciRunning: boolean;
  readonly ciStatus: CiStatus;
  readonly ciObservation?: DashboardCiObservation;
}

export interface DashboardCiBlockedCard extends DashboardCardBase, DashboardCiProofFields {
  readonly kind: "CI_BLOCKED";
  readonly lane: "Queued" | "Inactive";
  readonly tag: "CI BLOCKED";
  readonly copy: "CI checks are not authorized for review.";
  readonly ciStatus: Exclude<CiStatus, "PASSED" | "PENDING">;
  readonly ciRunning?: boolean;
  readonly ciObservation?: DashboardCiObservation;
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
      readonly ciActivity?: CiActivity;
    }
  | {
      /** Settled current-policy required CI failed on the confirmed current head. */
      readonly kind: "CI_FAILED";
      readonly tag: "CI FAILED";
      readonly copy: "CI failed.";
      readonly retryNotBefore?: string;
      readonly ciActivity?: CiActivity;
    }
  | {
      /** Deferred until a GitHub rate limit (or the identity read it blocked) clears. */
      readonly kind: "RATE_LIMITED";
      readonly tag: "RATE LIMITED";
      readonly copy: "Retry deferred by the controller.";
      readonly retryNotBefore: string;
    }
  | {
      /** Deferred for another run for any other reason, such as a deadline overrun or a failed analysis. */
      readonly kind: "RETRYING";
      readonly tag: "RETRYING";
      readonly copy: "Runs again after its retry time.";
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

export interface DashboardQueuedCard extends DashboardCardBase, DashboardCiProofFields {
  readonly kind: "QUEUED";
  readonly lane: "Queued" | "Inactive";
  readonly gate: DashboardQueuedGate;
  /** Explicit admission bypass for a known manual queue, never inferred from missing CI evidence. */
  readonly ciBypass?: true;
  readonly ciRunning?: boolean;
  readonly ciStatus?: CiStatus;
  /** Latest exact-head CI evidence; eligibility is never inferred from job history. */
  readonly ciObservation?: DashboardCiObservation;
  readonly tag: DashboardQueuedGate["tag"];
  readonly copy: DashboardQueuedGate["copy"];
  readonly retryNotBefore?: string;
  readonly error?: string;
  /** The one named reason this queued review is not starting; display only, never authority. */
  readonly waitReason?: QueuedWaitReason;
}

/**
 * Human description of a source-preparation wait shared by the Overview card and the CLI's
 * `review show` / `review status` rows.
 */
export const QUEUED_WAIT_REASONS = {
  SOURCE_PREPARATION: "Waiting for repository source preparation.",
} as const;
export type QueuedWaitReasonCode = keyof typeof QUEUED_WAIT_REASONS;
export type QueuedWaitReason = (typeof QUEUED_WAIT_REASONS)[QueuedWaitReasonCode];

/**
 * Current-head CI evidence for one queued or requested automatic review. Callers pass it only
 * after checking it against the confirmed current head, that head's freshness and the CI
 * observation's own display freshness.
 */
export interface QueuedCiEvidence extends Partial<CiProofFields> {
  readonly status: CiStatus;
  readonly running: boolean;
  /** Effective requirement: false for CI Off and for a manual admission bypass. */
  readonly requirePassedCi: boolean;
  readonly policyCurrent: boolean;
  readonly ciApprovalWaiting: boolean;
}
/**
 * What holds a review on CI for the Overview lanes.
 * A v1 FAILURE/ERROR rollup outranks unfinished activity; legacy rows keep their old order.
 * APPROVAL_WAITING outranks running checks; FAILED moves a held review to Inactive as the
 * CI FAILED gate, and CANCELLED keeps its existing Inactive placement; neither names a wait
 * reason. CI Off never holds.
 */
export type QueuedCiHold = "APPROVAL_WAITING" | "FAILED" | "CANCELLED";
export function queuedCiHold(evidence: QueuedCiEvidence): QueuedCiHold | undefined {
  if (!evidence.requirePassedCi || !evidence.policyCurrent) return undefined;
  if (evidence.ciEvaluatorVersion === 1 && (evidence.rollupState === "FAILURE" || evidence.rollupState === "ERROR"))
    return "FAILED";
  if (evidence.status === "PENDING" && evidence.ciApprovalWaiting) return "APPROVAL_WAITING";
  if (evidence.running) return undefined;
  if (evidence.status === "FAILED") return "FAILED";
  if (evidence.status === "CANCELLED") return "CANCELLED";
  return undefined;
}

/**
 * Display-only phase of one In progress card, derived from the exact current attempt's
 * evidence. Preparing: claimed, before verified execution admission. In progress:
 * execution admitted, no result or publication handoff yet. Finalizing: result obtained
 * or publication handoff, retry or reconciliation; never a verdict or publication proof.
 * It grants no execution, cancellation, retry or publication authority.
 */
export type DashboardActivePhase = "Preparing" | "In progress" | "Finalizing";

export interface DashboardRunningCard extends DashboardCardBase {
  readonly kind: "RUNNING";
  readonly lane: "In progress";
  readonly tag: "IN PROGRESS";
  readonly copy: "Review is running.";
  readonly claimEpoch: string;
  /** Display label for the current placement, not proof that execution started. */
  readonly environmentLabel?: string;
  /** Absent when the attempt's evidence is unknown (legacy or no longer current). */
  readonly phase?: DashboardActivePhase;
}

export interface DashboardPublicationReconcilingCard extends DashboardCardBase {
  readonly kind: "PUBLICATION_RECONCILING";
  readonly lane: "In progress";
  readonly tag: "PUBLICATION RECONCILIATION";
  readonly copy: "Publication requires reconciliation.";
  readonly phase?: "Finalizing";
}

export interface DashboardPublicationRetryingCard extends DashboardCardBase {
  readonly kind: "PUBLICATION_RETRYING";
  readonly lane: "In progress";
  readonly tag: "PUBLICATION RETRY";
  readonly copy: "Publication retry is deferred.";
  readonly retryNotBefore?: string;
  readonly phase?: "Finalizing";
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
  readonly dismissalEpoch: string;
  readonly mergedWithoutFix?: boolean;
  /** Whether completion is locally observed before remote verification or marker-verified. */
  readonly completionSource?: DashboardCompletionSource;
}

export type DashboardCompletionSource = "LOCAL_PROVISIONAL" | "LOCAL_VERIFIED" | "REMOTE_VERIFIED";

export interface DashboardInactiveCard extends DashboardCardBase {
  readonly kind: "INACTIVE";
  readonly lane: "Inactive";
  readonly tag: "FAILED" | "STOPPED" | "CANCELLED" | "BLOCKED";
  /** Delivery detail only; never normal review completion or execution authority. */
  readonly checkoutPolicyNotice?: {
    readonly state: CheckoutPolicyNoticeState;
    readonly reviewUrl?: string;
  };
  /** Audit identity for hiding this observed stop, never execution authority. */
  readonly stopToken?: string;
  readonly reason: string;
  readonly error?: string;
}

export type DashboardCard =
  | DashboardConflictingCard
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
  readonly requestAuthority: "assignment" | "auto_self";
  /** Explicit authenticated principal required for new auto_self admission. */
  readonly autoSelfReviewUserId?: string;
  readonly autoSelfReviewHost?: string;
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
/**
 * Outcome of hiding one dashboard card by its exact identity. `already_dismissed`
 * is an exact replay of a recorded dismissal: nothing is written, and a stale
 * identity is still a `conflict`.
 */
export type DismissCardOutcome = "dismissed" | "already_dismissed" | "not_found" | "conflict";
export type DismissMergedReviewOutcome = DismissCardOutcome;
/** Dashboard-only completed-card presentation dismissal; it never changes PR or review lifecycle state. */
export type DismissCompletedCardOutcome = DismissCardOutcome;
/** Hiding a stopped card never releases its execution stop. */
export type DismissStoppedCardOutcome = DismissCardOutcome;
export class RepositoryPausedError extends Error {
  constructor(readonly repositoryId: string) {
    super(`Repository ${repositoryId} is paused`);
    this.name = "RepositoryPausedError";
  }
}

export type RetryReviewOutcome =
  | "paused"
  | "requeued"
  | "not_found"
  /** The review is queued or running: there is nothing to retry. */
  | "terminal"
  /** The review was already published for that head and request. */
  | "blocked_publication_committed"
  /** A rollback cancelled the review because its head was published before the rollback. */
  | "blocked_published_before_rollback"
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
  /** Verified stable publisher principal and canonical host; absent means unproven provenance. */
  readonly publisherUserId?: string;
  readonly githubHost?: string;
  readonly status: CompletedReviewStatus;
  readonly reviewState?: CompletedReviewState;
  readonly staleReason?: string;
  readonly submittedAt?: string;
  /** Verified start of the pull request state GET for this observation; absent when only the snapshot write time is known. */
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
  /** Verified stable publisher principal and canonical host; absent means unproven provenance. */
  readonly publisherUserId?: string;
  readonly githubHost?: string;
  readonly status: CompletedReviewStatus;
  readonly reviewState?: CompletedReviewState;
  readonly staleReason?: string;
  readonly submittedAt?: string;
  /** Verified start of the pull request state GET for this observation; absent when only the snapshot write time is known. */
  readonly observedAt?: string;
}
export interface DashboardReviewActivity {
  /** Only current executions with a confirmed start, excluding preparation and settlement. */
  readonly runningOnEnabled: number;
  readonly runningOnDisabled: readonly {
    readonly environmentId: string;
    readonly label: string;
    readonly count: number;
  }[];
  readonly starting: number;
  readonly unresolved: number;
  readonly finishing: number;
  readonly publicationRecovery: number;
  readonly unplaced: number;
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
  readonly reviewActivity: DashboardReviewActivity;
  readonly queueDepth: number;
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
  readonly ambiguousActions: number;
}
export interface PendingCiObservation {
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  readonly headSha: string;
  /** Current verified request timestamp, when this exact head is requested. */
  readonly reviewRequestAt?: string;
  readonly requestEpoch?: string;
  readonly ciFingerprint?: string;
  readonly requestAuthority?: "assignment" | "auto_self" | "manual";
  /** Explicit authenticated principal required for new auto_self admission. */
  readonly autoSelfReviewUserId?: string;
  readonly autoSelfReviewHost?: string;
}
export interface ReviewIdentity {
  /** Explicit authenticated principal required for new auto_self admission. */
  readonly autoSelfReviewUserId?: string;
  readonly autoSelfReviewHost?: string;
  readonly baseSha: string;
  readonly reviewConfigId: string;
  readonly policyDigest?: string;
  readonly requestEpoch?: string;
  readonly ciFingerprint?: string;
  readonly observedDescriptionDigest?: string;
  readonly projectionDigest?: string;
}

/**
 * Domain-separated non-proof fingerprint for a PR-only admission while passed CI
 * is not required. It occupies the existing 64-hex identity field without
 * claiming any CI conclusion; no consumer may interpret it as PASSED evidence.
 */
export function optionalCiFingerprint(headSha: string, baseSha: string): string {
  return sha256Hex(
    canonicalizeJson({
      kind: "ci-not-required-v1",
      headSha: headSha.toLowerCase(),
      baseSha: baseSha.toLowerCase(),
    }),
  );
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

/**
 * Runs one evidence epoch gets for a failure kind before it fails instead of
 * deferring again: a deadline overrun or failed analysis, a failed GitHub read
 * or a failed publication check before the intent exists.
 */
export const REVIEW_DEADLINE_MAX_ATTEMPTS = 3;

/**
 * Failures of the analysis itself, which share one budget: each spends a
 * whole review session, so a review alternating between them still gets
 * REVIEW_DEADLINE_MAX_ATTEMPTS runs in all.
 */
export const REVIEW_ANALYSIS_RETRY_CODES: readonly string[] = ["review_session_stale", "review_analysis_failed"];
