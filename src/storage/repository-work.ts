import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { requiresPassedCi } from "../config/types.js";
import { canonicalizeJson, type JsonValue, sha256Hex } from "../contracts/canonical.js";
import { isGitHubRepositoryName, isGitHubRepositoryOwner, isGitHubUserLogin } from "../github-user/types.js";
import { DEFAULT_LEASE_MS, leaseExpiry, now } from "./lease.js";
import { RepositoryLifecycle } from "./repository-lifecycle.js";
import type {
  AcceptedReviewTreePublicationAuthorityV1,
  AdjudicationAttemptV1,
  AdjudicationHostExcerptV1,
  AttemptDescriptorV2,
  CiStatus,
  CompletedReviewObservation,
  CompletedReviewSnapshot,
  CompletedReviewState,
  DashboardCancellationTarget,
  DashboardCard,
  DashboardCompletedCard,
  DashboardInactiveCard,
  DashboardQueuedCard,
  DashboardReviewExecution,
  DashboardStatus,
  DismissCompletedCardOutcome,
  DismissMergedReviewOutcome,
  EngineBindingComponentsV1,
  EngineBindingV1,
  FinalFindingV1,
  FindingAdjudicationV1,
  JobState,
  LaneArtifactStatusV2,
  LaneArtifactV2,
  LaneAttemptV2,
  LaneReviewDocument,
  LaneSemanticConclusionV1,
  NormalizedReviewDocument,
  OperatorRetryDisposition,
  OperatorStoppedReview,
  PendingCiObservation,
  PublicationIntentState,
  PullRequestSummaryDocument,
  RawFindingV1,
  RawFindingWireV1,
  RetryableFailedJob,
  RetryReviewOutcome,
  ReviewAgentTreeAdmissionV2,
  ReviewAgentTreeStateV2,
  ReviewAgentTreeV2,
  ReviewArtifactFileReceipt,
  ReviewCompletion,
  ReviewDescriptionProjection,
  ReviewDescriptionSnapshot,
  ReviewDescriptionSnapshotIdentity,
  ReviewDescriptionSnapshotInput,
  ReviewEvidenceEpoch,
  ReviewFailureReceipt,
  ReviewIdentity,
  ReviewJob,
  ReviewLaneCheckpointInput,
  ReviewLeaseRenewal,
  ReviewPublicationSourceProvenanceV1,
  ReviewRequestProjection,
  ReviewSessionBinding,
  ReviewSessionBindingAuthority,
  ReviewSessionBindingFailureInput,
  ReviewSessionBindingRequest,
  ReviewSessionBindingRetryInput,
  ReviewSessionBindingRole,
  ReviewSessionBindingState,
  ReviewTree,
  ReviewTreeAdjudicationAcceptanceV1,
  ReviewTreeAdjudicationAllocateV1,
  ReviewTreeAdjudicationRequestV1,
  ReviewTreeAdjudicationSubmitV1,
  ReviewTreeArtifactCheckpointV2,
  ReviewTreeAttemptBatchRequestV2,
  ReviewTreeAttemptBindV2,
  ReviewTreeAttemptLifecycleV2,
  ReviewTreeChildTerminalOutcomeV2,
  ReviewTreeDurableWatermarkV2,
  ReviewTreeExecutableLaunchMaterialV2,
  ReviewTreeGenerationV1,
  ReviewTreeLaneV2,
  ReviewTreeLaunchMaterialRegistrationV1,
  ReviewTreeLaunchMaterialV1,
  ReviewTreeMasterBindV2,
  ReviewTreeObservedEventV2,
  ReviewTreeOwnerContinuationAuthorityV1,
  ReviewTreeRepairBindInputV2,
  ReviewTreeRepairCandidateV2,
  ReviewTreeRepairClaimInputV2,
  ReviewTreeRepairLaunchV2,
  ReviewTreeRepairWorkV2,
  ReviewTreeRetryGenerationV1,
  ReviewTreeRetryPermitV2,
  ReviewTreeRetryRequestV2,
  ReviewTreeSnapshotBytesV1,
  ReviewTreeState,
  ReviewTreeStateCustodyReceiptRegistrationV1,
  ReviewTreeStateCustodyReceiptV1,
  ReviewTreeSynthesisAcceptV2,
  ReviewTreeSynthesisCandidateV2,
  ReviewTreeSynthesisSubmitV2,
  ReviewTreeTerminalV2,
  ReviewTreeWorkerExitReconciliationInputV2,
  ReviewTreeWorkerExitReconciliationV2,
  ReviewWrapUpAttemptRequest,
  ReviewWrapUpCheckpointInput,
  ReviewWrapUpDocument,
  ReviewWrapUpPhase,
  SourceEvidenceV1,
  SourceRoleV1,
  SynthesisAttemptV2,
  SynthesisRejectionCodeV2,
  TreeRecoverySnapshotV2,
  TypedLimitationV1,
  TypedLimitationWireV1,
  ValidatedFindingKindV1,
  ValidatedFindingV1,
  Verdict,
} from "./repository-types.js";
import {
  assertReviewCompletion,
  attemptDescriptorV2Digest,
  decodeLaneReviewDocument,
  decodeNormalizedReviewDocument,
  decodePullRequestSummaryDocument,
  decodeReviewFailureReceipt,
  descriptionIdentityIsCurrent,
  encodeLaneReviewDocument,
  encodeNormalizedReviewDocument,
  encodePullRequestSummaryDocument,
  encodeReviewFailureReceipt,
  engineBindingV1Digest,
  LEGACY_PUBLICATION_STALE_ERROR,
  laneReviewDocumentDigest,
  MAX_REVIEW_DESCRIPTION_PROJECTION_BYTES,
  MAX_REVIEW_TREE_CANDIDATE_BYTES_V2,
  MAX_REVIEW_TREE_DIAGNOSTIC_BYTES_V2,
  MAX_REVIEW_TREE_FINDINGS_V2,
  MAX_REVIEW_TREE_LIMITATIONS_V2,
  MAX_REVIEW_TREE_SNAPSHOT_BYTES_V2,
  MAX_REVIEW_TREE_TEXT_BYTES_V2,
  makeDescriptionSnapshotKey,
  makeEngineBindingV1,
  normalizedReviewDocumentDigest,
  publicationDescriptionIdentityIsCurrent,
  pullRequestSummaryDocumentDigest,
  REVIEW_DEADLINE_MAX_ATTEMPTS,
  REVIEW_NORMALIZED_DOCUMENT_MAX_BYTES,
  REVIEW_SESSION_BINDING_ROLES,
  REVIEW_TREE_ADJUDICATION_MAX_ATTEMPTS_V1,
  REVIEW_TREE_LANE_MAX_ATTEMPTS_V2,
  REVIEW_TREE_LANES_V2,
  REVIEW_TREE_STATES,
  REVIEW_TREE_SYNTHESIS_MAX_ATTEMPTS_V2,
  REVIEW_WRAP_UP_MAX_ATTEMPTS,
  REVIEW_WRAP_UP_PHASES,
  ReviewArtifactConflictError,
  ReviewDescriptionSnapshotConflictError,
  reviewFailureReceiptDigest,
  reviewTreeRetryAuthorityDigestV1,
  withAttemptDescriptorV2Digest,
} from "./repository-types.js";

export const REVIEW_TREE_DURABLE_SEMANTIC_AUTHORITY_V1 = Object.freeze({
  schemaVersion: 1,
  completeLaneLimitations: "prohibited_at_all_parse_and_durable_boundaries",
});
export const REVIEW_TREE_DURABLE_SEMANTIC_IMPLEMENTATION_DIGEST_V1 = sha256Hex(
  readFileSync(fileURLToPath(import.meta.url), "utf8"),
);
export const REVIEW_TREE_DURABLE_SEMANTIC_AUTHORITY_DIGEST_V1 = sha256Hex(
  canonicalizeJson({
    binding: REVIEW_TREE_DURABLE_SEMANTIC_AUTHORITY_V1,
    implementationDigest: REVIEW_TREE_DURABLE_SEMANTIC_IMPLEMENTATION_DIGEST_V1,
  } as unknown as JsonValue),
);

type JobRow = {
  id: string;
  repository_id: string;
  pull_request_number: number;
  head_sha: string;
  base_sha: string;
  review_config_id: string;
  state: JobState;
  priority: number;
  requested_at: string;
  finished_at?: string | null;
  evidence_epoch?: string | null;
  request_epoch?: string | null;
  ci_fingerprint?: string | null;
  policy_digest?: string | null;
  observed_description_digest?: string | null;
  projection_digest?: string | null;
  completion_code?: string | null;
  retry_not_before?: string | null;
  request_authority?: "assignment" | "manual" | null;
};
type DashboardJobRow = {
  id: string;
  repository_id: string;
  pull_request_number: number;
  owner: string;
  name: string;
  github_host: string | null;
  head_sha: string;
  base_sha: string;
  state: JobState;
  priority: number;
  requested_at: string;
  started_at: string | null;
  finished_at: string | null;
  error: string | null;
  completion_code: string | null;
  retry_not_before: string | null;
  publication_state: PublicationIntentState | null;
  publication_fenced: number;
};
type DashboardReviewExecutionRow = {
  job_id: string;
  repository_id: string;
  pull_request_number: number;
  owner: string;
  name: string;
  github_host: string | null;
  head_sha: string;
  attempt: number;
  state: DashboardReviewExecution["state"];
  started_at: string;
  finished_at: string | null;
  outcome_kind: string | null;
  outcome_code: string | null;
  error: string | null;
  detail_json: string | null;
  cancellable: number;
};
type DashboardCardJobRow = {
  id: string;
  repository_id: string;
  pull_request_number: number;
  head_sha: string;
  base_sha: string;
  review_config_id: string;
  state: JobState;
  priority: number;
  requested_at: string;
  started_at: string | null;
  finished_at: string | null;
  run_started_at: string | null;
  run_finished_at: string | null;
  error: string | null;
  completion_code: string | null;
  retry_not_before: string | null;
  evidence_epoch: string | null;
  request_epoch: string | null;
  policy_digest: string | null;
  observed_description_digest: string | null;
  projection_digest: string | null;
  ci_snapshot_id: string | null;
  ci_fingerprint: string | null;
  publication_state: PublicationIntentState | null;
  claim_token: string | null;
  lease_expires_at: string | null;
  request_authority: "assignment" | "manual";
  require_passed_ci: number;
  completed_verdict: Verdict | null;
  completed_action_key: string | null;
  completed_publication_code: string | null;
  completed_submitted_at: string | null;
  owner: string;
  name: string;
  github_host: string | null;
  current_review_config_id: string | null;
  current_policy_digest: string | null;
  live_run: number;
  live_tree: number;
  cancellation_attempt: number | null;
  max_attempt: number;
  has_running_run: number;
  publication_fenced: number;
};
type DashboardPublicationRow = {
  repository_id: string;
  pull_request_number: number;
  head_sha: string;
  base_sha: string;
  review_config_id: string;
  policy_digest: string;
  observed_description_digest: string;
  projection_digest: string;
  description_snapshot_key: string;
  action_key: string;
  state: PublicationIntentState;
  verdict: Exclude<Verdict, "OWNER_CONFIRMATION_REQUIRED">;
  evidence_epoch: string;
  request_epoch: string | null;
  ci_fingerprint: string | null;
  job_id: string | null;
  owner_job_epoch: string | null;
  updated_at: string;
  changed_at: string | null;
  completed_at: string | null;
  retry_not_before: string | null;
  detail_json: string | null;
  owner: string;
  name: string;
  github_host: string | null;
  current_review_config_id: string | null;
  current_policy_digest: string | null;
  current_require_passed_ci: number;
};

function ciAllowsReview(
  requirePassedCi: boolean,
  status: CiStatus,
  running: boolean,
  authority: "assignment" | "manual",
): boolean {
  if (authority === "manual") return true;
  if (running) return false;
  return !requirePassedCi || status === "PASSED";
}
type DashboardRequestRow = {
  repository_id: string;
  pull_request_number: number;
  head_sha: string;
  requested_at: string | null;
  request_epoch: string | null;
  observed_at: string;
  source: "webhook" | "poll";
  owner: string;
  name: string;
  github_host: string | null;
  ci_status: CiStatus | null;
  ci_running: number | null;
  require_passed_ci: number;
  review_config_id: string | null;
  policy_digest: string | null;
};
type DashboardDescriptionSnapshotRow = {
  repository_id: string;
  pull_request_number: number;
  head_sha: string;
  base_sha: string;
  observed_description_digest: string;
  projection_digest: string;
};
type DashboardCurrentCiRow = {
  repository_id: string;
  pull_request_number: number;
  head_sha: string;
  status: CiStatus;
  running: number;
  changed_at: string | null;
  authorization_fingerprint: string | null;
  review_config_id: string | null;
  policy_digest: string | null;
  id: string;
  rowid: number;
};
type ClaimJobRow = JobRow & {
  authorization_id: string;
  authorization_fingerprint: string | null;
  authorization_rowid: number;
};
const mapJob = (row: JobRow): ReviewJob => ({
  id: row.id,
  repositoryId: row.repository_id,
  pullRequestNumber: row.pull_request_number,
  headSha: row.head_sha,
  baseSha: row.base_sha,
  reviewConfigId: row.review_config_id,
  state: row.state,
  priority: row.priority,
  requestedAt: row.requested_at,
  ...(row.evidence_epoch === null || row.evidence_epoch === undefined ? {} : { evidenceEpoch: row.evidence_epoch }),
  ...(row.request_epoch === null || row.request_epoch === undefined ? {} : { requestEpoch: row.request_epoch }),
  ...(row.ci_fingerprint === null || row.ci_fingerprint === undefined ? {} : { ciFingerprint: row.ci_fingerprint }),
  ...(row.policy_digest === null || row.policy_digest === undefined ? {} : { policyDigest: row.policy_digest }),
  ...(row.observed_description_digest === null || row.observed_description_digest === undefined
    ? {}
    : { observedDescriptionDigest: row.observed_description_digest.toLowerCase() }),
  ...(row.projection_digest === null || row.projection_digest === undefined
    ? {}
    : { projectionDigest: row.projection_digest.toLowerCase() }),
  ...(row.completion_code === null || row.completion_code === undefined ? {} : { completionCode: row.completion_code }),
  ...(row.retry_not_before === null || row.retry_not_before === undefined
    ? {}
    : { retryNotBefore: row.retry_not_before }),
  ...(row.request_authority === null || row.request_authority === undefined
    ? {}
    : { requestAuthority: row.request_authority }),
});
const TERMINAL_ERROR_LIMIT = 2_000;
const DASHBOARD_JOB_LIMIT = 200;
const LOCAL_COMPLETION_CONTINUITY_MS = 5 * 60 * 1_000;
const DASHBOARD_STOPPED_JOB_LIMIT = 50;
export const MERGED_WITHOUT_FIX_TAG = "MERGED WITHOUT FIX" as const;
export const DASHBOARD_STOP_REASONS = ["cancelled_by_dashboard", "cancelled_by_chat"] as const;
const OPERATOR_STOP_EVENT = "review.operator_stopped" as const;
const OPERATOR_STOP_RELEASE_EVENT = "review.operator_stop_released" as const;
const STOPPED_CARD_DISMISSED_EVENT = "dashboard.stopped_card_dismissed" as const;
export const MAX_DASHBOARD_CONCURRENCY = 32;
/** Maximum number of queued/running jobs inspected during one request reconciliation turn. */
export const REVIEW_REQUEST_RECONCILIATION_LIMIT = 200;
export type DiscoveryHealthComponent = "completed_reviews" | "open_prs" | "ci";

type ActiveOperatorStop = {
  readonly stopToken: string;
  readonly jobId: string;
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  readonly headSha: string;
  readonly reason: (typeof DASHBOARD_STOP_REASONS)[number];
  readonly observedAt: string | null;
};

/** Authenticated exact-head observation used only by the edited lifecycle admission. */
export interface AutomaticDescriptionEditAdmission {
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  readonly headSha: string;
  readonly baseSha: string;
  /** Review policy identity captured from the CI source, not a current-policy fallback. */
  readonly reviewConfigId?: string;
  readonly requestAuthority: "assignment";
  /** Fresh authenticated assignment epoch observed after the PR refresh. */
  readonly requestEpoch: string;
  readonly policyDigest?: string;
  readonly ciFingerprint?: string;
  readonly status: CiStatus;
  readonly running?: boolean;
  readonly sourceUrl?: string;
  readonly observedDescriptionDigest: string;
  readonly projectionDigest: string;
  readonly projection?: ReviewDescriptionProjection;
}

export type AutomaticDescriptionEditAdmissionOutcome =
  | { readonly outcome: "unchanged" }
  | { readonly outcome: "requeued"; readonly job: ReviewJob }
  | { readonly outcome: "not_admitted" }
  | { readonly outcome: "stale" };

export interface CiObservationAdmissionInput {
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  readonly headSha: string;
  readonly status: CiStatus;
  readonly sourceUrl?: string;
  readonly identity?: ReviewIdentity;
  readonly running?: boolean;
  readonly force?: boolean;
  readonly priority?: number;
  readonly authorizationFingerprint?: string;
  /** Original captured source metadata; absent values remain absent in CI evidence. */
  readonly observationPolicy?: { readonly reviewConfigId?: string; readonly policyDigest?: string };
  readonly descriptionSnapshot?: ReviewDescriptionSnapshotInput;
}

export interface CiCancelledReviewClaim {
  readonly jobId: string;
  readonly claimToken: string;
  readonly evidenceEpoch: string;
  readonly requestEpoch?: string;
  readonly ciFingerprint?: string;
}

export interface CiObservationAdmissionOutcome {
  readonly policy: "current" | "stale" | "unavailable";
  readonly job: ReviewJob | null;
  readonly cancelledClaims: readonly CiCancelledReviewClaim[];
}

function terminalError(error: string): string {
  const sanitized = error
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .trim()
    .slice(0, TERMINAL_ERROR_LIMIT);
  return sanitized || "Unknown review execution failure";
}
function completionCodeForReason(reason: string): string {
  if (/review request|request .*active|request .*removed/i.test(reason)) return "request_not_active";
  if (/ci .*running|checks? .*running/i.test(reason)) return "ci_running";
  if (/dashboard|chat/i.test(reason)) return reason;
  if (/operator|shutdown|stop/i.test(reason)) return "operator_stopped";
  return terminalError(reason);
}

const canonicalEvidence = (value: Omit<ReviewEvidenceEpoch, "digest">): string =>
  canonicalizeJson({
    repositoryId: value.repositoryId,
    pullRequestNumber: value.pullRequestNumber,
    headSha: value.headSha.toLowerCase(),
    baseSha: value.baseSha.toLowerCase(),
    reviewConfigId: value.reviewConfigId,
    ...(value.policyDigest === undefined ? {} : { policyDigest: value.policyDigest }),
    ...(value.requestEpoch === undefined ? {} : { requestEpoch: value.requestEpoch }),
    ...(value.ciFingerprint === undefined ? {} : { ciFingerprint: value.ciFingerprint }),
    ...(value.observedDescriptionDigest === undefined
      ? {}
      : { observedDescriptionDigest: value.observedDescriptionDigest.toLowerCase() }),
    ...(value.projectionDigest === undefined ? {} : { projectionDigest: value.projectionDigest.toLowerCase() }),
  });

function evidenceEpoch(value: Omit<ReviewEvidenceEpoch, "digest">): ReviewEvidenceEpoch {
  return { ...value, digest: sha256Hex(canonicalEvidence(value)) };
}

function normalizedDescriptionIdentity(
  identity: ReviewIdentity,
): Pick<ReviewIdentity, "observedDescriptionDigest" | "projectionDigest"> {
  const observedDescriptionDigest = identity.observedDescriptionDigest;
  const projectionDigest = identity.projectionDigest;
  if (observedDescriptionDigest === undefined && projectionDigest === undefined) return {};
  if (typeof observedDescriptionDigest !== "string" || typeof projectionDigest !== "string")
    throw new TypeError("review identity requires both description digests");
  const normalized = {
    observedDescriptionDigest: observedDescriptionDigest.toLowerCase(),
    projectionDigest: projectionDigest.toLowerCase(),
  };
  if (!descriptionIdentityIsCurrent(normalized))
    throw new TypeError("review identity description digests must be SHA-256 values");
  return normalized;
}

function ciFingerprint(headSha: string, status: CiStatus, running: boolean, supplied?: string): string {
  if (supplied !== undefined && /^[0-9a-f]{64}$/i.test(supplied)) return supplied.toLowerCase();
  return sha256Hex(canonicalizeJson({ headSha: headSha.toLowerCase(), status, running }));
}

function boundedOutcomeDetail(detail: JsonValue): JsonValue {
  const encoded = canonicalizeJson(detail);
  if (Buffer.byteLength(encoded) <= TERMINAL_ERROR_LIMIT * 4) return detail;
  return { category: "bounded_diagnostic", detail: encoded.slice(0, TERMINAL_ERROR_LIMIT * 4 - 96) };
}

const reviewDescriptionCommitPattern = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;
const reviewDescriptionDigestPattern = /^[0-9a-f]{64}$/i;
const reviewDescriptionProjectionFieldKeys = [
  "text",
  "retainedUtf8Bytes",
  "totalUtf8Bytes",
  "omittedUtf8Bytes",
] as const;

function parsedDetail(value: string | null | undefined): JsonValue | undefined {
  if (value === null || value === undefined) return undefined;
  try {
    return JSON.parse(value) as JsonValue;
  } catch {
    return undefined;
  }
}

function detailRecord(value: JsonValue | undefined): Readonly<Record<string, JsonValue>> | undefined {
  return value !== undefined && value !== null && !Array.isArray(value) && typeof value === "object"
    ? (value as Readonly<Record<string, JsonValue>>)
    : undefined;
}

const DASHBOARD_EXECUTION_DIAGNOSES = new Map<string, string>([
  ["runtime_failure", "Review execution failed."],
  ["retryable_lane_runtime_failure", "Review execution failed."],
  ["gjc_no_review_submitted", "GJC ended without submitting a review."],
  ["review_session_stale", "Review execution exceeded its deadline."],
  ["timeout", "Review execution timed out."],
  ["rate_limited", "Rate limiting interrupted review execution."],
  ["cancelled_by_dashboard", "Stopped from the dashboard."],
  ["cancelled_by_chat", "Stopped from chat."],
  ["operator_stopped", "Stopped by the operator."],
  ["claim_cancelled", "Review execution was cancelled."],
  ["lease_expired", "Worker lease expired before review execution completed."],
  ["superseded_evidence_epoch", "Review evidence changed; this attempt was superseded."],
  ["head_changed", "Pull request head changed after admission."],
  ["base_changed", "Pull request base changed after admission."],
  ["description_changed", "Pull request description changed after admission."],
  ["review_config_changed", "Review configuration changed after admission."],
  ["controller_policy_changed", "Review policy changed after admission."],
  ["request_not_active", "Review request is no longer active."],
  ["review_request_removed", "Pull request closed, merged, or no longer requests this review."],
  ["pull_request_closed", "Pull request was closed or merged."],
  ["ci_running", "Review deferred while CI is running."],
  ["ci_not_authorized", "CI no longer authorizes this review."],
  ["self_review_unpublishable", "Self-review comments are disabled for this repository."],
  ["owner_confirmation_required", "Review requires owner confirmation."],
  ["publication_retry_exhausted", "Review publication retries were exhausted."],
  ["publication_reconciliation", "Review publication requires reconciliation."],
  ["publication_ambiguous", "Review publication could not be confirmed."],
  ["publication_prepost_transient", "Review publication was interrupted before submission."],
  ["publication_duplicate_active", "Another execution already owns this review publication."],
  ["lane_exhausted", "Review execution exhausted its lane attempts."],
]);

function dashboardExecutionDiagnosis(row: DashboardReviewExecutionRow): { outcomeCode?: string; summary: string } {
  if (row.state === "RUNNING")
    return { summary: row.cancellable === 1 ? "Review is running." : "Running attempt no longer owns a live claim." };
  if (row.state === "COMPLETED") {
    return {
      ...(row.outcome_kind === "review_submitted" && row.outcome_code === "gjc_formal_review_submitted"
        ? { outcomeCode: "gjc_formal_review_submitted" }
        : row.outcome_kind === "completed_publication" &&
            (row.outcome_code === "publication_confirmed" || row.outcome_code === "publication_reconciled")
          ? { outcomeCode: row.outcome_code }
          : {}),
      summary: "Review execution completed; verified submission details are unavailable.",
    };
  }
  // Runtime failures currently retain human diagnostics, not typed GJC codes.
  // Recognize only bounded known shapes and reconstruct all public text.
  if (
    row.outcome_code === null ||
    row.outcome_code === "runtime_failure" ||
    row.outcome_code === "retryable_lane_runtime_failure" ||
    !DASHBOARD_EXECUTION_DIAGNOSES.has(row.outcome_code)
  ) {
    for (const value of [row.error, row.outcome_code]) {
      if (value === null) continue;
      const message = value.slice(0, TERMINAL_ERROR_LIMIT);
      const exit = /^GJC review session exited with code (-?[1-9][0-9]{0,2})(?::|$)/.exec(message);
      if (exit !== null && Math.abs(Number(exit[1])) <= 255) {
        const code = Number(exit[1]);
        return { outcomeCode: `gjc_exit_${code}`, summary: `GJC review process exited with code ${code}.` };
      }
      if (/^GJC main turn ended before submitting a formal review(?::|$)/.test(message))
        return {
          outcomeCode: "gjc_no_review_submitted",
          summary: DASHBOARD_EXECUTION_DIAGNOSES.get("gjc_no_review_submitted")!,
        };
      if (/^(?:Command timed out|Review session exceeded its 30 minute deadline\.)(?::|$)/.test(message))
        return { outcomeCode: "timeout", summary: DASHBOARD_EXECUTION_DIAGNOSES.get("timeout")! };
      if (/rate[- ]limit(?: exceeded| gate is open)|secondary rate limit|too many requests/i.test(message))
        return { outcomeCode: "rate_limited", summary: DASHBOARD_EXECUTION_DIAGNOSES.get("rate_limited")! };
      if (message === "Worker lease expired during recovery")
        return { outcomeCode: "lease_expired", summary: DASHBOARD_EXECUTION_DIAGNOSES.get("lease_expired")! };
    }
  }
  const outcomeCode = [row.outcome_code, row.error].find(
    (code) => code !== null && DASHBOARD_EXECUTION_DIAGNOSES.has(code),
  );
  const summary = outcomeCode == null ? undefined : DASHBOARD_EXECUTION_DIAGNOSES.get(outcomeCode);
  return summary === undefined
    ? { summary: row.state === "FAILED" ? "Review execution failed." : "Review execution was cancelled." }
    : { outcomeCode: outcomeCode!, summary };
}

function validRfc3339Timestamp(value: JsonValue | undefined): value is string {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,3})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(
      value,
    ) ||
    !Number.isFinite(Date.parse(value))
  )
    return false;
  // Date.parse normalizes impossible calendar dates such as February 30.
  return new Date(`${value.slice(0, 10)}T00:00:00Z`).toISOString().slice(0, 10) === value.slice(0, 10);
}

function dashboardExecutionResult(
  row: DashboardReviewExecutionRow,
  pullRequestUrl: string,
  detail: Readonly<Record<string, JsonValue>> | undefined,
): DashboardReviewExecution["result"] {
  if (
    row.state !== "COMPLETED" ||
    !(
      (row.outcome_kind === "review_submitted" && row.outcome_code === "gjc_formal_review_submitted") ||
      (row.outcome_kind === "completed_publication" &&
        (row.outcome_code === "publication_confirmed" || row.outcome_code === "publication_reconciled"))
    )
  )
    return undefined;
  if (
    detail === undefined ||
    (detail.reviewState !== "APPROVED" &&
      detail.reviewState !== "CHANGES_REQUESTED" &&
      detail.reviewState !== "COMMENTED") ||
    typeof detail.reviewId !== "number" ||
    !Number.isSafeInteger(detail.reviewId) ||
    detail.reviewId <= 0 ||
    typeof detail.reviewHeadSha !== "string" ||
    !reviewDescriptionCommitPattern.test(detail.reviewHeadSha) ||
    !validRfc3339Timestamp(detail.submittedAt)
  )
    return undefined;
  return {
    reviewState: detail.reviewState,
    headSha: detail.reviewHeadSha,
    submittedAt: detail.submittedAt,
    reviewUrl: `${pullRequestUrl}#pullrequestreview-${detail.reviewId}`,
  };
}

const REVIEW_TREE_LANE_SET_V2 = new Set<ReviewTreeLaneV2>(REVIEW_TREE_LANES_V2);
const REVIEW_TREE_TERMINAL_ATTEMPT_STATES_V2 = new Set(["CHECKPOINTED", "RETRYABLE", "EXHAUSTED", "CANCELLED"]);
const REVIEW_TREE_LIVE_ATTEMPT_STATES_V2 = new Set(["ALLOCATED", "BOUND", "RUNNING", "TERMINAL"]);
const REVIEW_TREE_BATCH_REPLAY_ATTEMPT_STATES_V2 = new Set(["ALLOCATED", "BOUND", "RUNNING"]);
const REVIEW_TREE_ARTIFACT_KEYS_V2 = [
  "attempt",
  "coverageProof",
  "coverageProofDigest",
  "conclusion",
  "findings",
  "ircDigest",
  "lane",
  "limitations",
  "outputDigest",
  "schemaVersion",
  "snapshotDigest",
  "status",
  "terminalSdkSessionId",
  "terminalTaskId",
  "treeId",
] as const;
const REVIEW_TREE_COVERAGE_KEYS_V2 = ["complete", "missingCoverage", "receiptsDigest"] as const;

function assertReviewTreeLaneV2(lane: string): asserts lane is ReviewTreeLaneV2 {
  if (!REVIEW_TREE_LANE_SET_V2.has(lane as ReviewTreeLaneV2))
    throw new TypeError("review tree lane must be A1 through A5");
}
function assertSha256(value: string, label: string): string {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/i.test(value))
    throw new TypeError(`${label} must be a SHA-256 digest`);
  return value.toLowerCase();
}
function boundedTreeText(value: string, label: string, maxBytes = MAX_REVIEW_TREE_TEXT_BYTES_V2): string {
  if (typeof value !== "string" || value.length === 0 || Buffer.byteLength(value, "utf8") > maxBytes)
    throw new TypeError(`${label} exceeds its bounded text limit`);
  return value;
}
function boundedTreeStrings(
  values: readonly string[],
  label: string,
  max: number,
  maxBytes: number,
): readonly string[] {
  if (!Array.isArray(values) || values.length > max) throw new TypeError(`${label} exceeds its bounded item limit`);
  const result = values.map((value) => boundedTreeText(value, label, maxBytes));
  if (Buffer.byteLength(canonicalizeJson(result), "utf8") > maxBytes * 2)
    throw new TypeError(`${label} exceeds its bounded payload limit`);
  return result;
}
function assertExactObjectKeys(
  value: unknown,
  keys: readonly string[],
  label: string,
  optionalKeys: readonly string[] = [],
): asserts value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new TypeError(`${label} must be an object`);
  const record = value as Record<string, unknown>;
  const allowed = new Set([...keys, ...optionalKeys]);
  if (Object.keys(record).some((key) => !allowed.has(key)) || keys.some((key) => !(key in record)))
    throw new TypeError(`${label} has unknown or missing fields`);
}

function validateReviewTreeExecutableLaunchMaterialV2(
  value: ReviewTreeExecutableLaunchMaterialV2,
  tree: ReviewTreeRowV2,
  launchId: string,
  snapshotDigest: string,
  masterSessionId: string,
): void {
  assertExactObjectKeys(
    value,
    [
      "schemaVersion",
      "registrationSource",
      "treeId",
      "launchId",
      "authorityDigest",
      "snapshotDigest",
      "engineDigest",
      "owner",
      "request",
      "checkout",
      "presetId",
      "protocolVersion",
      "protocolDigest",
      "semanticSchemaVersion",
      "semanticSchemaDigest",
      "toolSchemaVersion",
      "toolSchemaDigest",
      "engineVersion",
      "workerBundle",
      "stateCustody",
    ],
    "executable launch material",
  );
  if (
    value.schemaVersion !== 3 ||
    (value.registrationSource !== "initial_launch" && value.registrationSource !== "repair_resume") ||
    value.treeId !== tree.id ||
    value.launchId !== launchId ||
    value.authorityDigest !== tree.authority_digest ||
    value.snapshotDigest !== snapshotDigest ||
    value.engineDigest !== tree.engine_digest ||
    value.presetId !== tree.preset_id
  )
    throw new TypeError("executable launch material authority is mismatched");
  assertExactObjectKeys(value.owner, ["jobId", "claimToken", "claimEpoch", "evidenceEpoch"], "launch owner");
  for (const [label, field] of Object.entries(value.owner)) boundedTreeText(field, `launch owner ${label}`, 256);
  assertExactObjectKeys(
    value.request,
    ["requestEpoch", "ciFingerprint", "observedDescriptionDigest", "projectionDigest"],
    "launch request",
  );
  if (
    (value.request.requestEpoch !== null && typeof value.request.requestEpoch !== "string") ||
    (value.request.ciFingerprint !== null && typeof value.request.ciFingerprint !== "string")
  )
    throw new TypeError("launch request epochs are invalid");
  assertSha256(value.request.observedDescriptionDigest, "launch description digest");
  assertSha256(value.request.projectionDigest, "launch projection digest");
  assertExactObjectKeys(
    value.checkout,
    ["schemaVersion", "workspaceRoot", "checkoutName", "headSha", "baseSha", "mergeBase", "snapshotDigest"],
    "exact checkout descriptor",
  );
  if (
    value.checkout.schemaVersion !== 1 ||
    value.checkout.headSha !== tree.head_sha ||
    value.checkout.baseSha !== tree.base_sha ||
    value.checkout.snapshotDigest !== snapshotDigest
  )
    throw new TypeError("exact checkout descriptor authority is mismatched");
  for (const [label, field] of [
    ["checkout workspace", value.checkout.workspaceRoot],
    ["checkout name", value.checkout.checkoutName],
    ["checkout merge base", value.checkout.mergeBase],
    ["preset", value.presetId],
  ] as const)
    boundedTreeText(field, label, 4_096);
  for (const [label, field] of [
    ["protocol version", value.protocolVersion],
    ["semantic schema version", value.semanticSchemaVersion],
    ["tool schema version", value.toolSchemaVersion],
    ["engine version", value.engineVersion],
  ] as const)
    boundedTreeText(field, label, 256);
  assertSha256(value.protocolDigest, "protocol digest");
  assertSha256(value.semanticSchemaDigest, "semantic schema digest");
  assertSha256(value.toolSchemaDigest, "tool schema digest");
  assertExactObjectKeys(value.workerBundle, ["rootPath", "digest"], "worker bundle");
  boundedTreeText(value.workerBundle.rootPath, "worker bundle root path", 4_096);
  assertSha256(value.workerBundle.digest, "worker bundle digest");
  assertExactObjectKeys(value.stateCustody, ["mode", "version", "statePath", "masterSessionId"], "state custody");
  if (
    (value.stateCustody.mode !== "preserved_session" && value.stateCustody.mode !== "reconstructed") ||
    !Number.isSafeInteger(value.stateCustody.version) ||
    value.stateCustody.version < 1 ||
    value.stateCustody.masterSessionId !== masterSessionId
  )
    throw new TypeError("state custody authority is invalid");
  boundedTreeText(value.stateCustody.statePath, "state custody path", 4_096);
}

function assertPreCanonicalJsonBound(value: unknown, label: string, maxBytes: number): void {
  let encoded: string | undefined;
  try {
    encoded = JSON.stringify(value);
  } catch {
    throw new TypeError(`${label} is not serializable`);
  }
  if (encoded === undefined || Buffer.byteLength(encoded, "utf8") > maxBytes)
    throw new TypeError(`${label} exceeds its pre-canonical size bound`);
}

/** Converts only recursively verified JSON data to the canonicalizer input type. */
function verifiedJsonValue(value: unknown, label = "value"): JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new TypeError(`${label} contains a non-finite number`);
    return value;
  }
  if (Array.isArray(value)) return value.map((item, index) => verifiedJsonValue(item, `${label}[${index}]`));
  if (typeof value === "object") {
    const result: Record<string, JsonValue> = {};
    for (const [key, item] of Object.entries(value)) result[key] = verifiedJsonValue(item, `${label}.${key}`);
    return result;
  }
  throw new TypeError(`${label} is not JSON data`);
}

const SOURCE_EVIDENCE_TYPES_V1 = new Set([
  "exact_text",
  "diff_hunk",
  "deleted_preimage",
  "binary_unsupported",
  "host_policy",
  "repository_plus_policy",
  "intent_plus_implementation",
]);
const SEVERITY_ORDER_V1 = new Map([
  ["P0", 0],
  ["P1", 1],
  ["P2", 2],
  ["P3", 3],
]);
const DISPOSITION_REASONS_V1 = Object.freeze({
  preserve: new Set([
    "source_proven_repository_action",
    "source_proven_policy_violation",
    "source_proven_claim_mismatch",
    "verification_gap_actionable",
  ]),
  demote: new Set(["impact_informational_by_host_rule"]),
  reject: new Set([
    "host_forced_non_actionable",
    "host_duplicate_origin",
    "informational_not_material",
    "evidence_does_not_establish_defect",
  ]),
  owner_confirmation: new Set(["semantic_disagreement", "conflicting_attempts", "insufficient_semantic_confidence"]),
});

function boundedSemanticTextV1(value: unknown, label: string, maxBytes = 8_192): string {
  if (typeof value !== "string") throw new TypeError(`${label} must be text`);
  const normalized = value.trim().replace(/\s+/g, " ");
  if (normalized.length === 0 || Buffer.byteLength(normalized, "utf8") > maxBytes || normalized.includes("\0"))
    throw new TypeError(`${label} is empty or exceeds its bound`);
  return normalized;
}
function safePositiveV1(value: unknown, label: string, allowZero = false): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < (allowZero ? 0 : 1))
    throw new TypeError(`${label} must be a safe integer`);
  return value;
}
function exactEvidenceKeysV1(value: unknown, required: readonly string[], label: string): Record<string, unknown> {
  assertExactObjectKeys(value, required, label);
  return value as Record<string, unknown>;
}

/** Structural source-proof validation; receipt/span byte authentication is supplied by the launcher validator. */
export function validateSourceEvidenceV1(value: unknown, expectedSnapshotDigest?: string): SourceEvidenceV1 {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new TypeError("source evidence must be an object");
  const type = (value as { type?: unknown }).type;
  if (typeof type !== "string" || !SOURCE_EVIDENCE_TYPES_V1.has(type))
    throw new TypeError("source evidence has an unsupported discriminant");
  const digest = (candidate: unknown, label: string) => assertSha256(candidate as string, label);
  const snapshot = (candidate: unknown) => {
    const result = digest(candidate, "source snapshot digest");
    if (
      expectedSnapshotDigest !== undefined &&
      result !== assertSha256(expectedSnapshotDigest, "expected snapshot digest")
    )
      throw new TypeError("source evidence binds a foreign snapshot");
    return result;
  };
  const path = (candidate: unknown, label: string) => boundedSemanticTextV1(candidate, label, 4_096);
  const receipt = (record: Record<string, unknown>) => {
    safePositiveV1(record.receiptSequence, "receipt sequence");
    digest(record.receiptDigest, "receipt digest");
  };
  if (type === "exact_text") {
    const record = exactEvidenceKeysV1(
      value,
      [
        "type",
        "snapshotDigest",
        "path",
        "startByte",
        "endByte",
        "startLine",
        "endLine",
        "receiptSequence",
        "receiptDigest",
      ],
      type,
    );
    snapshot(record.snapshotDigest);
    path(record.path, "source path");
    const start = safePositiveV1(record.startByte, "start byte", true);
    const end = safePositiveV1(record.endByte, "end byte");
    const startLine = safePositiveV1(record.startLine, "start line");
    const endLine = safePositiveV1(record.endLine, "end line");
    if (end <= start || endLine < startLine) throw new TypeError("exact text evidence span is empty or reversed");
    receipt(record);
  } else if (type === "diff_hunk") {
    const record = exactEvidenceKeysV1(
      value,
      [
        "type",
        "snapshotDigest",
        "oldPath",
        "newPath",
        "side",
        "diffStartByte",
        "diffEndByte",
        "startLine",
        "endLine",
        "receiptSequence",
        "receiptDigest",
      ],
      type,
    );
    snapshot(record.snapshotDigest);
    if (record.oldPath !== null) path(record.oldPath, "old path");
    if (record.newPath !== null) path(record.newPath, "new path");
    if (record.oldPath === null && record.newPath === null) throw new TypeError("diff evidence requires a path");
    if (record.side !== "preimage" && record.side !== "postimage") throw new TypeError("diff evidence side is invalid");
    const start = safePositiveV1(record.diffStartByte, "diff start byte", true);
    const end = safePositiveV1(record.diffEndByte, "diff end byte");
    if (end <= start || safePositiveV1(record.endLine, "end line") < safePositiveV1(record.startLine, "start line"))
      throw new TypeError("diff evidence span is empty or reversed");
    receipt(record);
  } else if (type === "deleted_preimage") {
    const record = exactEvidenceKeysV1(
      value,
      [
        "type",
        "snapshotDigest",
        "oldPath",
        "deletionManifestEntryDigest",
        "diffStartByte",
        "diffEndByte",
        "startLine",
        "endLine",
        "receiptSequence",
        "receiptDigest",
      ],
      type,
    );
    snapshot(record.snapshotDigest);
    path(record.oldPath, "deleted path");
    digest(record.deletionManifestEntryDigest, "deletion manifest digest");
    const start = safePositiveV1(record.diffStartByte, "diff start byte", true);
    const end = safePositiveV1(record.diffEndByte, "diff end byte");
    if (end <= start || safePositiveV1(record.endLine, "end line") < safePositiveV1(record.startLine, "start line"))
      throw new TypeError("deleted evidence span is empty or reversed");
    receipt(record);
  } else if (type === "binary_unsupported") {
    const record = exactEvidenceKeysV1(
      value,
      ["type", "snapshotDigest", "path", "manifestEntryDigest", "preventedClaim"],
      type,
    );
    snapshot(record.snapshotDigest);
    path(record.path, "binary path");
    digest(record.manifestEntryDigest, "manifest entry digest");
    boundedSemanticTextV1(record.preventedClaim, "prevented claim", 2_000);
  } else if (type === "host_policy") {
    const record = exactEvidenceKeysV1(
      value,
      ["type", "policyBundleDigest", "ruleId", "ruleVersion", "ruleDigest"],
      type,
    );
    digest(record.policyBundleDigest, "policy bundle digest");
    boundedSemanticTextV1(record.ruleId, "policy rule id", 256);
    safePositiveV1(record.ruleVersion, "policy rule version");
    digest(record.ruleDigest, "policy rule digest");
  } else if (type === "repository_plus_policy") {
    const record = exactEvidenceKeysV1(value, ["type", "repository", "policy"], type);
    const repository = validateSourceEvidenceV1(record.repository, expectedSnapshotDigest);
    const policy = validateSourceEvidenceV1(record.policy);
    if (!new Set(["exact_text", "diff_hunk", "deleted_preimage"]).has(repository.type) || policy.type !== "host_policy")
      throw new TypeError("repository-plus-policy evidence has invalid nested proofs");
  } else {
    const record = exactEvidenceKeysV1(value, ["type", "intent", "implementation"], type);
    const intent = exactEvidenceKeysV1(
      record.intent,
      [
        "type",
        "snapshotDigest",
        "field",
        "projectionDigest",
        "startByte",
        "endByte",
        "receiptSequence",
        "receiptDigest",
      ],
      "intent evidence",
    );
    if (intent.type !== "intent" || (intent.field !== "title" && intent.field !== "body"))
      throw new TypeError("intent evidence is invalid");
    snapshot(intent.snapshotDigest);
    digest(intent.projectionDigest, "intent projection digest");
    const start = safePositiveV1(intent.startByte, "intent start byte", true);
    const end = safePositiveV1(intent.endByte, "intent end byte");
    if (end <= start) throw new TypeError("intent evidence span is empty");
    receipt(intent);
    const implementation = validateSourceEvidenceV1(record.implementation, expectedSnapshotDigest);
    if (!new Set(["exact_text", "diff_hunk", "deleted_preimage", "host_policy"]).has(implementation.type))
      throw new TypeError("intent implementation evidence is invalid");
  }
  return value as SourceEvidenceV1;
}

function validateSourceReceiptBindingV1(evidence: SourceEvidenceV1, ledgerValue: JsonValue): void {
  const ledger = Array.isArray(ledgerValue)
    ? ledgerValue
    : ledgerValue !== null &&
        typeof ledgerValue === "object" &&
        Array.isArray((ledgerValue as { receipts?: JsonValue }).receipts)
      ? (ledgerValue as { receipts: JsonValue[] }).receipts
      : undefined;
  if (ledger === undefined) throw new TypeError("receipt ledger has no closed receipt array");
  const requireReceipt = (
    sequence: number,
    digest: string,
    operation: string,
    snapshotDigest: string,
    path?: string,
    start?: number,
    end?: number,
  ) => {
    const receipt = ledger.find(
      (candidate) =>
        candidate !== null &&
        typeof candidate === "object" &&
        !Array.isArray(candidate) &&
        (candidate as Record<string, JsonValue>).sequence === sequence,
    ) as Record<string, JsonValue> | undefined;
    if (
      receipt === undefined ||
      (receipt.receiptDigest ?? receipt.digest) !== digest ||
      receipt.operation !== operation ||
      receipt.snapshotDigest !== snapshotDigest
    )
      throw new TypeError("source evidence receipt identity is missing or mismatched");
    if (path !== undefined && receipt.path !== path) throw new TypeError("source evidence receipt path is mismatched");
    if (start !== undefined && end !== undefined) {
      const offset = receipt.offset;
      const bytesRead = receipt.bytesRead;
      if (
        typeof offset !== "number" ||
        typeof bytesRead !== "number" ||
        !Number.isSafeInteger(offset) ||
        !Number.isSafeInteger(bytesRead) ||
        offset < 0 ||
        bytesRead < 1 ||
        start < offset ||
        end > offset + bytesRead
      )
        throw new TypeError("source evidence span is not covered by its receipt");
    }
  };
  if (evidence.type === "exact_text")
    requireReceipt(
      evidence.receiptSequence,
      evidence.receiptDigest,
      "read_file",
      evidence.snapshotDigest,
      evidence.path,
      evidence.startByte,
      evidence.endByte,
    );
  else if (evidence.type === "diff_hunk")
    requireReceipt(
      evidence.receiptSequence,
      evidence.receiptDigest,
      "read_diff",
      evidence.snapshotDigest,
      undefined,
      evidence.diffStartByte,
      evidence.diffEndByte,
    );
  else if (evidence.type === "deleted_preimage")
    requireReceipt(
      evidence.receiptSequence,
      evidence.receiptDigest,
      "read_diff",
      evidence.snapshotDigest,
      undefined,
      evidence.diffStartByte,
      evidence.diffEndByte,
    );
  else if (evidence.type === "repository_plus_policy") validateSourceReceiptBindingV1(evidence.repository, ledgerValue);
  else if (evidence.type === "intent_plus_implementation") {
    requireReceipt(
      evidence.intent.receiptSequence,
      evidence.intent.receiptDigest,
      "intent_projection",
      evidence.intent.snapshotDigest,
      undefined,
      evidence.intent.startByte,
      evidence.intent.endByte,
    );
    if (evidence.implementation.type !== "host_policy")
      validateSourceReceiptBindingV1(evidence.implementation, ledgerValue);
  }
}

function sourcePolicyDigestsV1(evidence: SourceEvidenceV1): readonly string[] {
  if (evidence.type === "host_policy") return [evidence.policyBundleDigest];
  if (evidence.type === "repository_plus_policy") return [evidence.policy.policyBundleDigest];
  if (evidence.type === "intent_plus_implementation" && evidence.implementation.type === "host_policy")
    return [evidence.implementation.policyBundleDigest];
  return [];
}

function hasRepositoryConclusionEvidenceV1(evidence: SourceEvidenceV1): boolean {
  if (["exact_text", "diff_hunk", "deleted_preimage"].includes(evidence.type)) return true;
  if (evidence.type === "repository_plus_policy") return true;
  return evidence.type === "intent_plus_implementation" && evidence.implementation.type !== "host_policy";
}

function canonicalWireFindingV1(wire: RawFindingWireV1, lane: SourceRoleV1, snapshotDigest: string): string {
  assertExactObjectKeys(
    wire,
    ["schemaVersion", "targetId", "action", "severity", "title", "explanation", "evidence", "sourceRole"],
    "raw finding",
  );
  if (wire.schemaVersion !== 1 || wire.sourceRole !== lane || !SEVERITY_ORDER_V1.has(wire.severity))
    throw new TypeError("raw finding schema, severity, or source role is invalid");
  boundedSemanticTextV1(wire.targetId, "finding target", 2_000);
  boundedSemanticTextV1(wire.action, "finding action", 4_000);
  boundedSemanticTextV1(wire.title, "finding title", 1_000);
  boundedSemanticTextV1(wire.explanation, "finding explanation", 8_000);
  const evidence = validateSourceEvidenceV1(wire.evidence, snapshotDigest);
  if (evidence.type === "intent_plus_implementation" && lane !== "A1")
    throw new TypeError("intent-plus-implementation evidence is A1-only");
  if (wire.severity !== "P3" && evidence.type === "binary_unsupported")
    throw new TypeError("binary-unsupported evidence cannot support an actionable finding");
  return canonicalizeJson(wire as unknown as JsonValue);
}

export function hostRawFindingIdV1(
  treeId: string,
  snapshotDigest: string,
  lane: SourceRoleV1,
  rawIndex: number,
  wire: RawFindingWireV1,
): string {
  safePositiveV1(rawIndex, "raw finding index", true);
  const canonicalWireFindingDigest = sha256Hex(canonicalWireFindingV1(wire, lane, snapshotDigest));
  return sha256Hex(
    canonicalizeJson({
      idVersion: 1,
      treeId,
      snapshotDigest: assertSha256(snapshotDigest, "snapshot digest"),
      lane,
      rawIndex,
      canonicalWireFindingDigest,
    }),
  );
}

export function hostTypedLimitationV1(
  treeId: string,
  snapshotDigest: string,
  lane: SourceRoleV1,
  wire: TypedLimitationWireV1,
): TypedLimitationV1 {
  assertExactObjectKeys(
    wire,
    ["schemaVersion", "category", "fact", "preventedClaim", "sourceRole"],
    "typed limitation",
    ["evidence", "relatedRawFindingIndex"],
  );
  if (
    wire.schemaVersion !== 1 ||
    wire.sourceRole !== lane ||
    !new Set([
      "environment_unavailable",
      "evidence_unavailable",
      "verification_not_run",
      "ci_unavailable",
      "platform_unknown",
      "binary_unsupported",
    ]).has(wire.category)
  )
    throw new TypeError("typed limitation is invalid");
  const fact = boundedSemanticTextV1(wire.fact, "limitation fact", 4_000);
  const preventedClaim = boundedSemanticTextV1(wire.preventedClaim, "limitation prevented claim", 4_000);
  if (wire.relatedRawFindingIndex !== undefined)
    safePositiveV1(wire.relatedRawFindingIndex, "related finding index", true);
  if (wire.evidence !== undefined) {
    const evidence = validateSourceEvidenceV1(wire.evidence, snapshotDigest);
    if (evidence.type !== "binary_unsupported" && evidence.type !== "host_policy")
      throw new TypeError("limitation evidence is not permitted");
  }
  const limitationId = sha256Hex(
    canonicalizeJson({
      idVersion: 1,
      treeId,
      snapshotDigest,
      lane,
      category: wire.category,
      fact: fact.toLowerCase(),
      preventedClaim: preventedClaim.toLowerCase(),
      evidenceDigest:
        wire.evidence === undefined ? null : sha256Hex(canonicalizeJson(wire.evidence as unknown as JsonValue)),
    }),
  );
  return Object.freeze({ ...wire, limitationId });
}

function findingKindV1(evidence: SourceEvidenceV1): ValidatedFindingKindV1 {
  if (evidence.type === "intent_plus_implementation") return "claim_implementation_mismatch";
  if (evidence.type === "host_policy") return "policy_violation";
  if (evidence.type === "binary_unsupported") return "verification_gap";
  return "repository_defect";
}
function eligibilityV1(
  kind: ValidatedFindingKindV1,
  severity: RawFindingV1["severity"],
): ValidatedFindingV1["eligibility"] {
  if (severity !== "P3" && kind !== "verification_gap")
    return {
      allowed: ["preserve", "reject", "owner_confirmation"],
      hostClass: "mandatory_blocker",
      hostReasonCode: "source_proven_mandatory_blocker",
    };
  return {
    allowed:
      severity === "P3" ? ["preserve", "reject", "owner_confirmation"] : ["preserve", "demote", "owner_confirmation"],
    hostClass: "bounded_verification_gap",
    hostReasonCode: severity === "P3" ? "informational_finding" : "host_rule_required_for_demotion",
  };
}

/** Assigns host IDs, deduplicates only equal source/action identities, and retains every ordered origin. */
export function normalizeValidatedFindingsV1(
  treeId: string,
  snapshotDigest: string,
  lanes: Readonly<Partial<Record<SourceRoleV1, readonly RawFindingWireV1[]>>>,
): readonly ValidatedFindingV1[] {
  const grouped = new Map<string, Array<{ raw: RawFindingV1; laneIndex: number }>>();
  for (const lane of REVIEW_TREE_LANES_V2)
    for (const [rawIndex, wire] of (lanes[lane] ?? []).entries()) {
      const rawFindingId = hostRawFindingIdV1(treeId, snapshotDigest, lane, rawIndex, wire);
      const raw = Object.freeze({ ...wire, rawFindingId });
      const kind = findingKindV1(raw.evidence);
      const target = boundedSemanticTextV1(raw.targetId, "finding target").toLowerCase();
      const action = boundedSemanticTextV1(raw.action, "finding action").toLowerCase();
      const sourceIdentity = canonicalizeJson(raw.evidence as unknown as JsonValue);
      const key = canonicalizeJson({ normalizationVersion: 1, kind, target, action, sourceIdentity });
      const origins = grouped.get(key) ?? [];
      origins.push({ raw, laneIndex: rawIndex });
      grouped.set(key, origins);
    }
  const result = [...grouped.entries()].map(([identity, origins]) => {
    origins.sort(
      (left, right) =>
        SEVERITY_ORDER_V1.get(left.raw.severity)! - SEVERITY_ORDER_V1.get(right.raw.severity)! ||
        REVIEW_TREE_LANES_V2.indexOf(left.raw.sourceRole) - REVIEW_TREE_LANES_V2.indexOf(right.raw.sourceRole) ||
        left.laneIndex - right.laneIndex,
    );
    const chosen = origins[0]!.raw;
    const kind = findingKindV1(chosen.evidence);
    const evidenceDigest = sha256Hex(canonicalizeJson(chosen.evidence as unknown as JsonValue));
    const findingId = sha256Hex(
      canonicalizeJson({
        idVersion: 1,
        normalizationVersion: 1,
        kind,
        normalizedTargetId: chosen.targetId.trim().toLowerCase(),
        normalizedAction: chosen.action.trim().replace(/\s+/g, " ").toLowerCase(),
        sourceIdentity: JSON.parse(identity).sourceIdentity,
      }),
    );
    return Object.freeze({
      schemaVersion: 1 as const,
      findingId,
      rawFindingIds: origins.map(({ raw }) => raw.rawFindingId),
      targetId: chosen.targetId,
      action: chosen.action,
      severity: chosen.severity,
      title: chosen.title,
      explanation: chosen.explanation,
      evidence: chosen.evidence,
      evidenceDigest,
      sourceRoles: [...new Set(origins.map(({ raw }) => raw.sourceRole))],
      kind,
      eligibility: eligibilityV1(kind, chosen.severity),
    });
  });
  return Object.freeze(
    result.sort(
      (left, right) =>
        SEVERITY_ORDER_V1.get(left.severity)! - SEVERITY_ORDER_V1.get(right.severity)! ||
        canonicalizeJson(left.evidence as unknown as JsonValue).localeCompare(
          canonicalizeJson(right.evidence as unknown as JsonValue),
        ) ||
        left.findingId.localeCompare(right.findingId),
    ),
  );
}

export function acceptFindingAdjudicationsV1(
  validated: readonly ValidatedFindingV1[],
  adjudications: readonly FindingAdjudicationV1[],
): { readonly finalFindings: readonly FinalFindingV1[]; readonly ownerConfirmation: boolean } {
  const ordered = [...validated].sort((left, right) => left.findingId.localeCompare(right.findingId));
  if (adjudications.length !== ordered.length)
    throw new TypeError("adjudication must contain exactly one disposition per finding");
  const finalFindings: FinalFindingV1[] = [];
  let ownerConfirmation = false;
  adjudications.forEach((decision, index) => {
    assertExactObjectKeys(
      decision,
      ["schemaVersion", "findingId", "disposition", "reasonCode", "rationale"],
      "finding adjudication",
      ["finalSeverity"],
    );
    const finding = ordered[index]!;
    if (
      decision.schemaVersion !== 1 ||
      decision.findingId !== finding.findingId ||
      !finding.eligibility.allowed.includes(decision.disposition)
    )
      throw new TypeError("adjudication is missing, reordered, or outside host eligibility");
    if (!DISPOSITION_REASONS_V1[decision.disposition].has(decision.reasonCode))
      throw new TypeError("adjudication reason code is not valid for its disposition");
    boundedSemanticTextV1(decision.rationale, "adjudication rationale", 4_000);
    if (decision.disposition === "demote" && decision.finalSeverity !== "P3")
      throw new TypeError("demotion must produce P3");
    if (decision.disposition !== "demote" && decision.finalSeverity !== undefined)
      throw new TypeError("only demotion may set final severity");
    if (decision.disposition === "owner_confirmation") {
      ownerConfirmation = true;
      return;
    }
    if (decision.disposition === "reject") return;
    finalFindings.push(
      Object.freeze({
        schemaVersion: 1,
        findingId: finding.findingId,
        originRawFindingIds: finding.rawFindingIds,
        targetId: finding.targetId,
        action: finding.action,
        severity: decision.disposition === "demote" ? "P3" : finding.severity,
        title: finding.title,
        explanation: finding.explanation,
        evidence: finding.evidence,
        evidenceDigest: finding.evidenceDigest,
        sourceRoles: finding.sourceRoles,
        adjudicationReasonCode: decision.reasonCode,
      }),
    );
  });
  return { finalFindings: Object.freeze(finalFindings), ownerConfirmation };
}

/** Sole verdict authority: limitations and raw/validated findings are deliberately absent. */
export function deriveFinalVerdictV1(finalFindings: readonly FinalFindingV1[]): {
  readonly overall: Exclude<Verdict, "OWNER_CONFIRMATION_REQUIRED">;
  readonly axes: Readonly<Record<SourceRoleV1, "APPROVED" | "CHANGES_REQUESTED">>;
} {
  const actionable = finalFindings.filter((finding) => finding.severity !== "P3");
  const axes = Object.fromEntries(
    REVIEW_TREE_LANES_V2.map((lane) => [
      lane,
      actionable.some((finding) => finding.sourceRoles.includes(lane)) ? "CHANGES_REQUESTED" : "APPROVED",
    ]),
  ) as Record<SourceRoleV1, "APPROVED" | "CHANGES_REQUESTED">;
  return { overall: actionable.length === 0 ? "APPROVED" : "CHANGES_REQUESTED", axes };
}

export function reviewFinalEvidenceDigestV2(
  treeId: string,
  engineBindingDigest: string,
  finalFindings: readonly FinalFindingV1[],
): string {
  return sha256Hex(
    canonicalizeJson({
      schemaVersion: 2,
      treeId,
      engineBindingDigest: assertSha256(engineBindingDigest, "engine binding digest"),
      finalFindings: verifiedJsonValue(finalFindings, "final findings"),
    }),
  );
}

function validateEngineBindingV1(binding: EngineBindingV1): void {
  const digestKeys = [
    "lanePromptDigest",
    "masterSystemPromptDigest",
    "masterTaskPromptDigest",
    "masterAdjudicationPromptDigest",
    "workerToolSchemaDigest",
    "brokerFrameSchemaDigest",
    "hostPolicyBundleDigest",
  ] as const;
  const versionKeys = [
    "rawFindingSchemaVersion",
    "sourceProofSchemaVersion",
    "typedLimitationSchemaVersion",
    "validatedFindingSchemaVersion",
    "adjudicationSchemaVersion",
    "finalFindingSchemaVersion",
    "receiptLedgerVersion",
    "sourceValidatorVersion",
    "eligibilityTableVersion",
    "limitationTaxonomyVersion",
    "normalizationVersion",
    "dedupVersion",
    "verdictAlgorithmVersion",
    "rendererContractVersion",
    "publicationProvenanceVersion",
  ] as const;
  assertExactObjectKeys(
    binding,
    ["schema", "protocolVersion", "sdkPin", ...digestKeys, ...versionKeys],
    "engine binding",
  );
  if (
    binding.schema !== "parang.review-engine-binding.v1" ||
    binding.protocolVersion !== 3 ||
    binding.sdkPin !== "@gajae-code/coding-agent@0.14.0"
  )
    throw new TypeError("engine binding constants are invalid");
  for (const key of digestKeys) assertSha256(binding[key], `engine binding ${key}`);
  for (const key of versionKeys) if (binding[key] !== 1) throw new TypeError(`engine binding ${key} must be version 1`);
}

const ADJUDICATION_SECRET_PATTERNS_V1 = [
  /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----/i,
  /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\b(?:sk|pk)_(?:live|test)_[A-Za-z0-9]{16,}\b/i,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}\b/i,
  /\b(?:api[_-]?key|token|password|secret)\s*[:=]\s*[^\s]{8,}/i,
];

function assertAdjudicationSafeTextV1(value: JsonValue, label: string): void {
  if (typeof value === "string") {
    if (ADJUDICATION_SECRET_PATTERNS_V1.some((pattern) => pattern.test(value)))
      throw new TypeError(`${label} contains secret-like material`);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) assertAdjudicationSafeTextV1(item, label);
    return;
  }
  if (value !== null && typeof value === "object")
    for (const item of Object.values(value)) assertAdjudicationSafeTextV1(item, label);
}

function hostAdjudicationExcerptV1(finding: ValidatedFindingV1): AdjudicationHostExcerptV1 {
  const evidence = finding.evidence;
  const proof =
    evidence.type === "repository_plus_policy"
      ? "repository-plus-policy"
      : evidence.type === "intent_plus_implementation"
        ? "intent-plus-implementation"
        : evidence.type.replace(/_/g, "-");
  return Object.freeze({
    schemaVersion: 1,
    findingId: finding.findingId,
    evidenceDigest: finding.evidenceDigest,
    sourceRoles: finding.sourceRoles,
    excerpt: `Host-validated ${proof} evidence; source bytes remain sealed.`,
  });
}
type ReviewTreeRowV2 = {
  id: string;
  authority_digest: string;
  repository_id: string;
  pull_request_number: number;
  head_sha: string;
  base_sha: string;
  preset_id: string;
  review_config_id: string;
  policy_digest: string | null;
  engine_digest: string | null;
  snapshot_digest: string;
  state: ReviewAgentTreeV2["state"];
  master_session_id: string | null;
  state_path: string | null;
  lease_token: string | null;
  lease_epoch: number;
  lease_expires_at: string | null;
  accepted_synthesis_digest: string | null;
  publication_intent_id: string | null;
  failure_code: string | null;
  created_at: string;
  updated_at: string;
};

function mapReviewTreeV2(row: ReviewTreeRowV2): ReviewAgentTreeV2 {
  const canonicalAuthorityDigest = sha256Hex(
    canonicalizeJson({
      repositoryId: row.repository_id,
      pullRequestNumber: row.pull_request_number,
      headSha: row.head_sha.toLowerCase(),
      baseSha: row.base_sha.toLowerCase(),
      presetId: row.preset_id,
      reviewConfigId: row.review_config_id,
      policyDigest: row.policy_digest === null ? null : row.policy_digest.toLowerCase(),
      ...(row.engine_digest === null ? {} : { engineDigest: row.engine_digest.toLowerCase() }),
      snapshotDigest: row.snapshot_digest.toLowerCase(),
    }),
  );
  if (row.authority_digest !== canonicalAuthorityDigest && row.id !== `review-tree-${row.authority_digest}`)
    throw new Error(`review tree ${row.id} has an invalid authority digest`);
  return {
    schemaVersion: 2,
    id: row.id,
    authorityDigest: row.authority_digest,
    repositoryId: row.repository_id,
    pullRequestNumber: row.pull_request_number,
    headSha: row.head_sha,
    baseSha: row.base_sha,
    presetId: row.preset_id,
    reviewConfigId: row.review_config_id,
    snapshotDigest: row.snapshot_digest,
    state: row.state,
    leaseEpoch: row.lease_epoch,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.policy_digest === null ? {} : { policyDigest: row.policy_digest }),
    ...(row.engine_digest === null ? {} : { engineDigest: row.engine_digest }),
    ...(row.master_session_id === null ? {} : { masterSessionId: row.master_session_id }),
    ...(row.state_path === null ? {} : { statePath: row.state_path }),
    ...(row.lease_token === null ? {} : { leaseToken: row.lease_token }),
    ...(row.lease_expires_at === null ? {} : { leaseExpiresAt: row.lease_expires_at }),
    ...(row.accepted_synthesis_digest === null ? {} : { acceptedSynthesisDigest: row.accepted_synthesis_digest }),
    ...(row.publication_intent_id === null ? {} : { publicationIntentId: row.publication_intent_id }),
    ...(row.failure_code === null ? {} : { failureCode: row.failure_code }),
  };
}

type ReviewTreeAttemptRowV2 = {
  id: string;
  tree_id: string;
  lane: ReviewTreeLaneV2;
  attempt: number;
  max_attempts: number;
  state: LaneAttemptV2["state"];
  child_session_id: string | null;
  task_id: string | null;
  launch_nonce: string;
  checkpoint_key: string;
  descriptor_digest: string;
  lease_epoch: number;
  lease_expires_at: string | null;
  descriptor_expires_at: string;
  failure_class: string | null;
  artifact_digest: string | null;
  terminal_status: LaneArtifactStatusV2 | null;
  created_at: string;
  updated_at: string;
  snapshot_digest: string;
};

function descriptorFromAttemptRowV2(row: ReviewTreeAttemptRowV2): AttemptDescriptorV2 {
  const descriptor = {
    schemaVersion: 2 as const,
    treeAuthorityId: row.tree_id,
    lane: row.lane,
    attemptId: row.id,
    attempt: row.attempt,
    maxAttempts: row.max_attempts,
    launchNonce: row.launch_nonce,
    checkpointKey: row.checkpoint_key,
    leaseEpoch: row.lease_epoch,
    snapshotDigest: row.snapshot_digest,
    expiresAt: row.descriptor_expires_at,
  };
  const descriptorDigest = attemptDescriptorV2Digest(descriptor);
  if (descriptorDigest !== row.descriptor_digest)
    throw new Error(`review tree attempt ${row.id} has an invalid descriptor digest`);
  return { ...descriptor, descriptorDigest };
}

function mapReviewTreeAttemptV2(row: ReviewTreeAttemptRowV2): LaneAttemptV2 {
  const descriptor = descriptorFromAttemptRowV2(row);
  return {
    schemaVersion: 2,
    id: row.id,
    treeId: row.tree_id,
    lane: row.lane,
    attempt: row.attempt,
    maxAttempts: row.max_attempts,
    state: row.state,
    launchNonce: row.launch_nonce,
    checkpointKey: row.checkpoint_key,
    leaseEpoch: row.lease_epoch,
    descriptorDigest: row.descriptor_digest,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    descriptor,
    ...(row.child_session_id === null ? {} : { childSessionId: row.child_session_id }),
    ...(row.task_id === null ? {} : { taskId: row.task_id }),
    ...(row.lease_expires_at === null ? {} : { leaseExpiresAt: row.lease_expires_at }),
    ...(row.failure_class === null ? {} : { failureClass: row.failure_class }),
    ...(row.artifact_digest === null ? {} : { artifactDigest: row.artifact_digest }),
  };
}

function publicationVerdictFromAction(
  actionKey: string,
  detail?: JsonValue,
): Exclude<Verdict, "OWNER_CONFIRMATION_REQUIRED"> | undefined {
  const explicit = detailRecord(detail)?.verdict;
  if (explicit === "APPROVED" || explicit === "CHANGES_REQUESTED") return explicit;
  const match = /^(?:publish|publish-ci):([^:]+)(?::|$)/.exec(actionKey);
  return match?.[1] === "APPROVED" || match?.[1] === "CHANGES_REQUESTED" ? match[1] : undefined;
}

function reviewDescriptionIdentity(identity: ReviewDescriptionSnapshotIdentity): ReviewDescriptionSnapshotIdentity {
  if (typeof identity.repositoryId !== "string" || identity.repositoryId.length === 0)
    throw new TypeError("review description snapshot requires a repository id");
  if (!Number.isSafeInteger(identity.pullRequestNumber) || identity.pullRequestNumber < 1)
    throw new TypeError("review description snapshot pull request number must be a positive safe integer");
  if (!reviewDescriptionCommitPattern.test(identity.headSha) || !reviewDescriptionCommitPattern.test(identity.baseSha))
    throw new TypeError("review description snapshot requires valid head and base commit IDs");
  if (!reviewDescriptionDigestPattern.test(identity.observedDescriptionDigest))
    throw new TypeError("review description observed digest must be a SHA-256 digest");
  return {
    ...identity,
    headSha: identity.headSha.toLowerCase(),
    baseSha: identity.baseSha.toLowerCase(),
    observedDescriptionDigest: identity.observedDescriptionDigest.toLowerCase(),
  };
}

function boundedReviewDescriptionProjection(projection: ReviewDescriptionProjection, projectionDigest: string): string {
  if (!reviewDescriptionDigestPattern.test(projectionDigest))
    throw new TypeError("review description projection digest must be a SHA-256 digest");
  if (projection === null || Array.isArray(projection) || typeof projection !== "object")
    throw new TypeError("review description projection must be an object");
  const record = projection as unknown as Readonly<Record<string, JsonValue>>;
  if (
    record.schemaVersion !== 1 ||
    record.untrustedData !== true ||
    typeof record.projectionDigest !== "string" ||
    record.projectionDigest.toLowerCase() !== projectionDigest.toLowerCase()
  )
    throw new TypeError("review description projection has an invalid schema or digest");
  for (const field of ["title", "body"] as const) {
    const value = record[field];
    if (value === null || Array.isArray(value) || typeof value !== "object")
      throw new TypeError(`review description ${field} projection is invalid`);
    const fieldRecord = value as Readonly<Record<string, JsonValue>>;
    if (
      Object.keys(fieldRecord).some((key) => !(reviewDescriptionProjectionFieldKeys as readonly string[]).includes(key))
    )
      throw new TypeError(`review description ${field} projection has unexpected fields`);
    const text = fieldRecord.text;
    const retainedUtf8Bytes = fieldRecord.retainedUtf8Bytes;
    const totalUtf8Bytes = fieldRecord.totalUtf8Bytes;
    const omittedUtf8Bytes = fieldRecord.omittedUtf8Bytes;
    if (
      typeof text !== "string" ||
      typeof retainedUtf8Bytes !== "number" ||
      typeof totalUtf8Bytes !== "number" ||
      typeof omittedUtf8Bytes !== "number" ||
      !Number.isSafeInteger(retainedUtf8Bytes) ||
      !Number.isSafeInteger(totalUtf8Bytes) ||
      !Number.isSafeInteger(omittedUtf8Bytes) ||
      retainedUtf8Bytes < 0 ||
      totalUtf8Bytes < 0 ||
      omittedUtf8Bytes < 0 ||
      retainedUtf8Bytes > totalUtf8Bytes ||
      omittedUtf8Bytes !== totalUtf8Bytes - retainedUtf8Bytes
    )
      throw new TypeError(`review description ${field} projection bounds are invalid`);
    const retainedBytes = Buffer.byteLength(text, "utf8");
    const maxRetainedBytes = field === "title" ? 1_024 : 16_384;
    if (
      retainedBytes !== retainedUtf8Bytes ||
      retainedBytes > maxRetainedBytes ||
      totalUtf8Bytes > (field === "title" ? 4_096 : 1_048_576)
    )
      throw new TypeError(`review description ${field} projection exceeds its retention bound`);
  }
  if (
    Object.keys(record).some(
      (key) => !["schemaVersion", "untrustedData", "title", "body", "projectionDigest"].includes(key),
    )
  )
    throw new TypeError("review description projection has unexpected fields");
  const title = record.title as Readonly<Record<string, JsonValue>>;
  const body = record.body as Readonly<Record<string, JsonValue>>;
  const expectedProjectionDigest = sha256Hex(
    canonicalizeJson({ schemaVersion: 1, untrustedData: true, title: title.text as string, body: body.text as string }),
  );
  if (projectionDigest.toLowerCase() !== expectedProjectionDigest)
    throw new TypeError("review description projection digest does not match its retained projection");
  const encoded = canonicalizeJson(projection as unknown as JsonValue);
  if (Buffer.byteLength(encoded, "utf8") > MAX_REVIEW_DESCRIPTION_PROJECTION_BYTES)
    throw new TypeError("review description projection exceeds the storage bound");
  return encoded;
}

type ReviewDescriptionSnapshotRow = {
  repository_id: string;
  pull_request_number: number;
  head_sha: string;
  base_sha: string;
  observed_description_digest: string;
  projection_digest: string;
  projection_json: string;
  observed_at: string;
};

function mapReviewDescriptionSnapshot(row: ReviewDescriptionSnapshotRow): ReviewDescriptionSnapshot {
  let projection: ReviewDescriptionProjection;
  try {
    projection = JSON.parse(row.projection_json) as ReviewDescriptionProjection;
  } catch {
    throw new Error("stored review description projection is invalid JSON");
  }
  boundedReviewDescriptionProjection(projection, row.projection_digest);
  return {
    repositoryId: row.repository_id,
    pullRequestNumber: row.pull_request_number,
    headSha: row.head_sha.toLowerCase(),
    baseSha: row.base_sha.toLowerCase(),
    observedDescriptionDigest: row.observed_description_digest.toLowerCase(),
    projectionDigest: row.projection_digest.toLowerCase(),
    projection,
    observedAt: row.observed_at,
  };
}

export type ReviewHeartbeatOutcome = "renewed" | "revoked" | "expired";
type DashboardCancellationOutcome = "cancelled" | "not_found" | "terminal";
export interface DashboardCancellationResult {
  readonly outcome: DashboardCancellationOutcome;
  readonly jobId?: string;
  readonly sessionId?: string;
}

type IndependentBindingRow = {
  session_binding_id: string;
  tree_id: string;
  repository_id: string;
  pull_request_number: number;
  head_sha: string;
  base_sha: string;
  snapshot_digest: string;
  role: ReviewSessionBindingRole;
  lane: ReviewTreeLaneV2 | null;
  phase: ReviewWrapUpPhase | null;
  attempt: number;
  attempt_id: string;
  sdk_session_id: string;
  state_path_digest: string;
  prompt_digest: string;
  engine_binding_digest: string;
  input_set_digest: string;
  lease_token_hash: string;
  lease_epoch: number;
  lease_expires_at: string;
  state: ReviewSessionBindingState;
  artifact_digest: string | null;
  failure_receipt_digest: string | null;
  failure_class: string | null;
  created_at: string;
  updated_at: string;
};

function mapIndependentBinding(row: IndependentBindingRow, leaseToken = ""): ReviewSessionBinding {
  return {
    schemaVersion: 1,
    sessionBindingId: row.session_binding_id,
    treeId: row.tree_id,
    repositoryId: row.repository_id,
    pullRequestNumber: row.pull_request_number,
    headSha: row.head_sha,
    baseSha: row.base_sha,
    snapshotDigest: row.snapshot_digest,
    role: row.role,
    ...(row.lane === null ? {} : { lane: row.lane }),
    ...(row.phase === null ? {} : { phase: row.phase }),
    attempt: row.attempt,
    attemptId: row.attempt_id,
    sdkSessionId: row.sdk_session_id,
    statePathDigest: row.state_path_digest,
    promptDigest: row.prompt_digest,
    engineBindingDigest: row.engine_binding_digest,
    inputSetDigest: row.input_set_digest,
    leaseToken,
    leaseEpoch: row.lease_epoch,
    leaseExpiresAt: row.lease_expires_at,
    state: row.state,
    ...(row.artifact_digest === null ? {} : { artifactDigest: row.artifact_digest }),
    ...(row.failure_receipt_digest === null ? {} : { failureReceiptDigest: row.failure_receipt_digest }),
    ...(row.failure_class === null ? {} : { failureClass: row.failure_class }),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function independentLeaseMs(value: number | undefined): number {
  const leaseMs = value ?? DEFAULT_LEASE_MS;
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 1 || leaseMs > 30 * 60 * 1_000)
    throw new TypeError("independent session lease must be between 1ms and 30 minutes");
  return leaseMs;
}

function encodeWrapUpDocument(document: ReviewWrapUpDocument, phase: ReviewWrapUpPhase): string {
  if (phase === "SUMMARY") {
    if (document.phase !== "SUMMARY") throw new TypeError("summary checkpoint requires a SUMMARY document");
    return encodePullRequestSummaryDocument(document);
  }
  if (document.phase !== "NORMALIZE") throw new TypeError("normalization checkpoint requires a NORMALIZE document");
  return encodeNormalizedReviewDocument(document);
}

const encodePullRequestSummaryDocumentSafe = (document: PullRequestSummaryDocument): string =>
  encodePullRequestSummaryDocument(document);
const encodeNormalizedReviewDocumentSafe = (document: NormalizedReviewDocument): string =>
  encodeNormalizedReviewDocument(document);

// Correlates with the candidate `intents` identity at admission and at the
// POST fence. Request coverage is neither a new sealed epoch nor a property
// of the mutable job row or its CI fingerprint.
export const confirmedReviewAnswersProjectedRequestSql = `EXISTS (
  SELECT 1 FROM review_requests AS projected
  JOIN review_publication_intents AS predecessor
    ON predecessor.repository_id = projected.repository_id
    AND predecessor.pull_request_number = projected.pull_request_number
    AND lower(predecessor.head_sha) = lower(projected.head_sha)
  JOIN action_reservations AS confirmed ON confirmed.publication_intent_id = predecessor.id
    AND confirmed.identity_digest = predecessor.identity_digest AND confirmed.action_key = predecessor.action_key
  WHERE projected.repository_id = intents.repository_id
    AND projected.pull_request_number = intents.pull_request_number
    AND lower(projected.head_sha) = lower(intents.head_sha)
    AND lower(predecessor.base_sha) = lower(intents.base_sha)
    AND predecessor.review_config_id = intents.review_config_id AND predecessor.policy_digest IS intents.policy_digest
    AND predecessor.observed_description_digest IS intents.observed_description_digest
    AND predecessor.projection_digest IS intents.projection_digest
    AND predecessor.channel = 'review' AND predecessor.state = 'CONFIRMED' AND confirmed.state = 'CONFIRMED'
    AND confirmed.owner_job_epoch = predecessor.evidence_epoch
    AND confirmed.publication_target IN ('formal_review','pr_comment')
    AND CASE WHEN json_valid(confirmed.detail_json) THEN
      json_extract(confirmed.detail_json, '$.projectedRequestEpochAtFence') =
        COALESCE(projected.request_epoch, projected.requested_at, projected.observed_at)
    END
)`;

/**
 * Recognises, for a correlated `review_jobs AS jobs` row, an attempt that a
 * worker shutdown interrupted: the job is cancelled as `claim_cancelled` and
 * its latest run records that reason. An interruption is not a result.
 */
const workerShutdownInterruptedReviewSql = `jobs.state = 'CANCELLED' AND jobs.completion_code = 'claim_cancelled'
          AND EXISTS (SELECT 1 FROM review_runs AS runs
            WHERE runs.id = (
              SELECT latest.id FROM review_runs AS latest WHERE latest.job_id = jobs.id
              ORDER BY latest.attempt DESC LIMIT 1
            )
            AND runs.state = 'CANCELLED' AND runs.outcome_kind = 'claim_cancelled'
            AND runs.outcome_code = 'claim_cancelled'
            AND CASE WHEN json_valid(runs.detail_json) THEN json_extract(runs.detail_json, '$.reason') END = 'review worker shutdown')`;

export class RepositoryWork extends RepositoryLifecycle {
  /** Queue incarnation identity, not a wall-clock event or admission epoch. */
  private nextQueueRequestedAt(jobId: string): string {
    const current = now();
    const prior = this.database.sqlite
      .query<{ requested_at: string }, [string]>("SELECT requested_at FROM review_jobs WHERE id = ?")
      .get(jobId);
    if (!prior) return current;
    const previousTime = Date.parse(prior.requested_at);
    if (!Number.isFinite(previousTime) || new Date(previousTime).toISOString() !== prior.requested_at)
      throw new TypeError("persisted queue timestamp is invalid");
    if (Date.parse(current) > previousTime) return current;
    const next = new Date(previousTime + 1);
    if (!Number.isFinite(next.getTime())) throw new TypeError("queue timestamp cannot advance");
    return next.toISOString();
  }

  /**
   * Operator stop/release events and durable cancellation records establish
   * PR-scoped authority independently of the current job's admission epoch.
   * A release remains an acknowledgment even after the job is rewritten.
   */
  private activeOperatorStops(): readonly ActiveOperatorStop[] {
    const rows = this.database.sqlite
      .query<
        {
          stop_token: string;
          job_id: string;
          repository_id: string;
          pull_request_number: number;
          head_sha: string;
          reason: (typeof DASHBOARD_STOP_REASONS)[number];
          observed_at: string | null;
        },
        []
      >(
        `WITH candidates AS (
          SELECT CASE WHEN stop.event_type = 'review.operator_stop_released'
            THEN json_extract(stop.detail_json, '$.stopToken') ELSE stop.id END AS stop_token,
            json_extract(stop.detail_json, '$.jobId') AS job_id,
            stop.repository_id,
            CAST(json_extract(stop.detail_json, '$.pullRequestNumber') AS INTEGER) AS pull_request_number,
            json_extract(stop.detail_json, '$.headSha') AS head_sha,
            json_extract(stop.detail_json, '$.reason') AS reason,
            stop.created_at AS observed_at, 3 AS source_rank, stop.rowid AS sequence
          FROM audit_log AS stop
          WHERE stop.event_type IN ('review.operator_stopped', 'review.operator_stop_released')
            AND stop.repository_id IS NOT NULL AND json_valid(stop.detail_json) = 1
          UNION ALL
          SELECT 'run:' || runs.id, runs.job_id, jobs.repository_id,
            jobs.pull_request_number, jobs.head_sha, runs.outcome_code,
            runs.finished_at, 2, jobs.rowid
          FROM review_runs AS runs
          JOIN review_jobs AS jobs ON jobs.id = runs.job_id
          WHERE runs.state = 'CANCELLED'
            AND runs.outcome_code IN ('cancelled_by_dashboard', 'cancelled_by_chat')
          UNION ALL
          SELECT 'job:' || jobs.id || ':' || COALESCE(jobs.finished_at, jobs.requested_at),
            jobs.id, jobs.repository_id, jobs.pull_request_number, jobs.head_sha,
            jobs.completion_code, jobs.finished_at, 1, jobs.rowid
          FROM review_jobs AS jobs
          WHERE jobs.state = 'CANCELLED'
            AND jobs.completion_code IN ('cancelled_by_dashboard', 'cancelled_by_chat')
        ), released AS (
          SELECT json_extract(detail_json, '$.stopToken') AS stop_token
          FROM audit_log
          WHERE event_type = 'review.operator_stop_released' AND json_valid(detail_json) = 1
        ), ranked AS (
          SELECT candidates.*,
            ROW_NUMBER() OVER (
              PARTITION BY repository_id, pull_request_number
              ORDER BY observed_at DESC, (source_rank = 3) DESC, sequence DESC, source_rank DESC
            ) AS rank
          FROM candidates
          WHERE reason IN ('cancelled_by_dashboard', 'cancelled_by_chat')
            AND pull_request_number > 0
        ), active AS (
          SELECT ranked.*
          FROM ranked
          WHERE ranked.rank = 1
            AND NOT EXISTS (
              SELECT 1 FROM released
              WHERE released.stop_token = ranked.stop_token
            )
        )
        SELECT stop_token, job_id, repository_id, pull_request_number, head_sha, reason, observed_at
        FROM active`,
      )
      .all();
    return rows
      .filter(
        (row) =>
          typeof row.job_id === "string" &&
          row.job_id.length > 0 &&
          typeof row.head_sha === "string" &&
          /^[0-9a-f]{40}$/i.test(row.head_sha),
      )
      .map((row) => ({
        stopToken: row.stop_token,
        jobId: row.job_id,
        repositoryId: row.repository_id,
        pullRequestNumber: row.pull_request_number,
        headSha: row.head_sha,
        reason: row.reason,
        observedAt: row.observed_at,
      }));
  }

  private activeOperatorStopForPullRequest(
    repositoryId: string,
    pullRequestNumber: number,
  ): ActiveOperatorStop | undefined {
    return this.activeOperatorStops().find(
      (stop) => stop.repositoryId === repositoryId && stop.pullRequestNumber === pullRequestNumber,
    );
  }

  private activeOperatorStopForJob(jobId: string): ActiveOperatorStop | undefined {
    return this.activeOperatorStops().find((stop) => stop.jobId === jobId);
  }

  /** Hiding a stopped card never releases its PR-scoped execution stop. */
  dismissStoppedCard(jobId: string, stopToken: string): "dismissed" | "not_found" | "conflict" {
    return this.database.transaction(() => {
      const job = this.database.sqlite
        .query<{ id: string }, [string]>("SELECT id FROM review_jobs WHERE id = ?")
        .get(jobId);
      if (job === null) return "not_found";
      const stop = this.activeOperatorStopForJob(jobId);
      if (stop === undefined || stop.stopToken !== stopToken) return "conflict";
      const live = this.database.sqlite
        .query<{ id: string }, [string, number]>(
          "SELECT id FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND state IN ('RUNNING','QUEUED') LIMIT 1",
        )
        .get(stop.repositoryId, stop.pullRequestNumber);
      if (live !== null) return "conflict";
      const key = `dashboard.stopped_card_dismissed:${stop.stopToken}`;
      if (this.database.sqlite.query("SELECT 1 FROM audit_log WHERE reconciliation_key = ?").get(key) !== null)
        return "dismissed";
      this.database.sqlite
        .query(`INSERT INTO audit_log (id, repository_id, event_type, subject, detail_json, created_at, reconciliation_key)
          VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(
          randomUUID(),
          stop.repositoryId,
          STOPPED_CARD_DISMISSED_EVENT,
          `${stop.repositoryId}:${stop.pullRequestNumber}`,
          canonicalizeJson({ jobId, stopToken: stop.stopToken, pullRequestNumber: stop.pullRequestNumber }),
          now(),
          key,
        );
      return "dismissed";
    });
  }

  private appendOperatorStopRelease(stop: ActiveOperatorStop, timestamp: string): void {
    this.database.sqlite
      .query(
        `INSERT INTO audit_log (id, repository_id, event_type, subject, detail_json, created_at, reconciliation_key)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        randomUUID(),
        stop.repositoryId,
        OPERATOR_STOP_RELEASE_EVENT,
        `${stop.repositoryId}:${stop.pullRequestNumber}`,
        canonicalizeJson({
          repositoryId: stop.repositoryId,
          pullRequestNumber: stop.pullRequestNumber,
          jobId: stop.jobId,
          stopToken: stop.stopToken,
          headSha: stop.headSha,
          reason: stop.reason,
        }),
        timestamp,
        `review.operator_stop_release:${stop.stopToken}`,
      );
  }

  /** Returns a safe server-side identity for one still-stopped dashboard job. */
  getOperatorStoppedReview(jobId: string): OperatorStoppedReview | undefined {
    if (typeof jobId !== "string" || jobId.length === 0) return undefined;
    const stop = this.activeOperatorStopForJob(jobId);
    if (stop === undefined) return undefined;
    const row = this.database.sqlite
      .query<
        {
          id: string;
          repository_id: string;
          pull_request_number: number;
          owner: string;
          name: string;
          github_host: string | null;
          state: JobState;
        },
        [string]
      >(
        `SELECT jobs.id, jobs.repository_id, jobs.pull_request_number, repositories.owner,
          repositories.name, repositories.github_host, jobs.state
         FROM review_jobs AS jobs
         JOIN repositories ON repositories.id = jobs.repository_id
         WHERE jobs.id = ?`,
      )
      .get(jobId);
    if (
      row === null ||
      row === undefined ||
      (row.state !== "CANCELLED" && row.state !== "QUEUED") ||
      row.repository_id !== stop.repositoryId ||
      row.pull_request_number !== stop.pullRequestNumber
    )
      return undefined;
    return {
      jobId: row.id,
      repositoryId: row.repository_id,
      pullRequestNumber: row.pull_request_number,
      pullRequestUrl: `https://${row.github_host ?? "github.com"}/${row.owner}/${row.name}/pull/${row.pull_request_number}`,
      stopToken: stop.stopToken,
    };
  }

  /**
   * Whether a manual admission for the pull request would meet a review POST
   * that is fenced or being reconciled, or a settled one whose owner is live.
   */
  private manualAdmissionPublicationFenced(repositoryId: string, pullRequestNumber: number): boolean {
    return (
      this.database.sqlite
        .query<{ id: string }, [string, number]>(`SELECT actions.id FROM action_reservations actions
          LEFT JOIN review_jobs owner ON owner.id = actions.owner_job_id
          WHERE actions.repository_id = ? AND actions.pull_request_number = ? AND (
            actions.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING')
            OR (actions.state IN ('CONFIRMED','ABSENT') AND actions.owner_job_epoch IS owner.evidence_epoch
              AND owner.state IN ('QUEUED','RUNNING'))
          ) LIMIT 1`)
        .get(repositoryId, pullRequestNumber) != null
    );
  }

  /**
   * The one definition of "the operator may retry this review now". A job id
   * names its pull request; the newest attempt of that pull request decides.
   * Retryable is every review that is neither live nor published: failed,
   * cancelled, stopped, or deferred and not yet claimable. The only refusals
   * are a live review, a published one, and an unresolved review POST.
   */
  operatorRetryDisposition(
    jobId: string,
    activeStops: readonly ActiveOperatorStop[] = this.activeOperatorStops(),
  ): OperatorRetryDisposition {
    if (typeof jobId !== "string" || jobId.length === 0) return { outcome: "not_found" };
    const job = this.database.sqlite
      .query<
        {
          repository_id: string;
          pull_request_number: number;
          owner: string;
          name: string;
          github_host: string | null;
          enabled: number;
        },
        [string]
      >(
        `SELECT jobs.repository_id, jobs.pull_request_number, repositories.owner, repositories.name,
          repositories.github_host, repositories.enabled
         FROM review_jobs AS jobs
         JOIN repositories ON repositories.id = jobs.repository_id
         WHERE jobs.id = ?`,
      )
      .get(jobId);
    if (job === null || job === undefined) return { outcome: "not_found" };
    const stop = activeStops.find(
      (candidate) =>
        candidate.repositoryId === job.repository_id && candidate.pullRequestNumber === job.pull_request_number,
    );
    // A stop closes queued rows before any claim, so only a running review is
    // live under it. Otherwise a queued review is live once it is claimable.
    const live = this.database.sqlite
      .query<{ id: string }, [string, number, number, string]>(
        `SELECT id FROM review_jobs WHERE repository_id = ? AND pull_request_number = ?
          AND (state = 'RUNNING'
            OR (? = 0 AND state = 'QUEUED' AND (retry_not_before IS NULL OR retry_not_before <= ?)))
         LIMIT 1`,
      )
      .get(job.repository_id, job.pull_request_number, stop === undefined ? 0 : 1, now());
    if (live !== null && live !== undefined) return { outcome: "terminal" };
    // Published: the newest attempt completed, or the pull request's current
    // formal review answers it - the same exact-head evidence that keeps a
    // queued job from being claimed.
    const attempt = this.database.sqlite
      .query<{ state: JobState; answered: number }, [string, number]>(
        `SELECT attempt.state, EXISTS (
            SELECT 1 FROM completed_review_snapshots AS completed
            WHERE completed.repository_id = attempt.repository_id
              AND completed.pull_request_number = attempt.pull_request_number
              AND completed.rowid = (SELECT MAX(current.rowid) FROM completed_review_snapshots AS current
                WHERE current.repository_id = completed.repository_id
                  AND current.pull_request_number = completed.pull_request_number)
              AND lower(completed.head_sha) = lower(attempt.head_sha)
              AND completed.status = 'RESOLVED'
              AND (completed.review_state IN ('APPROVED','CHANGES_REQUESTED')
                OR (completed.review_state = 'COMMENTED' AND completed.verified_comment_review = 1))
              AND (completed.request_epoch = attempt.request_epoch
                OR (completed.request_epoch IS NULL
                  AND julianday(COALESCE(attempt.request_epoch, attempt.requested_at)) <= julianday(completed.submitted_at)
                  AND NOT EXISTS (
                    SELECT 1 FROM review_requests AS newer_request
                    WHERE newer_request.repository_id = attempt.repository_id
                      AND newer_request.pull_request_number = attempt.pull_request_number
                      AND lower(newer_request.head_sha) = lower(attempt.head_sha)
                      AND COALESCE(julianday(newer_request.request_epoch), julianday(newer_request.requested_at), julianday(newer_request.observed_at))
                        > julianday(completed.submitted_at)
                  )))
          ) AS answered
         FROM review_jobs AS attempt
         WHERE attempt.repository_id = ? AND attempt.pull_request_number = ?
         ORDER BY attempt.requested_at DESC, attempt.rowid DESC LIMIT 1`,
      )
      .get(job.repository_id, job.pull_request_number);
    if (attempt === null || attempt === undefined) return { outcome: "not_found" };
    if (attempt.state === "COMPLETED" || attempt.answered === 1) return { outcome: "blocked_publication_committed" };
    if (this.manualAdmissionPublicationFenced(job.repository_id, job.pull_request_number))
      return { outcome: "blocked_publication_unresolved" };
    if (job.enabled !== 1) return { outcome: "blocked_stale" };
    return {
      outcome: "retryable",
      jobId,
      repositoryId: job.repository_id,
      pullRequestNumber: job.pull_request_number,
      pullRequestUrl: `https://${job.github_host ?? "github.com"}/${job.owner}/${job.name}/pull/${job.pull_request_number}`,
      ...(stop === undefined ? {} : { stopToken: stop.stopToken }),
    };
  }

  /**
   * Atomically retries one review for the operator: re-evaluates the retry
   * disposition, releases the captured operator stop when there is one, and
   * admits the caller's freshly GitHub-validated manual request. The callback
   * runs inside this transaction, so its nested storage writes roll back when
   * it does not return the same repository/PR in QUEUED state.
   */
  retryOperatorReview(
    jobId: string,
    stopToken: string | undefined,
    enqueue: () => ReviewJob | null,
  ): RetryReviewOutcome {
    const rollback = Symbol("operator_retry_rollback");
    try {
      return this.database.transaction(() => {
        const stops = this.activeOperatorStops();
        const disposition = this.operatorRetryDisposition(jobId, stops);
        if (disposition.outcome !== "retryable") return disposition.outcome;
        // A stop recorded or released since the caller looked is a newer
        // operator decision; this retry no longer speaks for it.
        if (disposition.stopToken !== stopToken) return "blocked_stale";
        const stop = stops.find((candidate) => candidate.stopToken === stopToken);

        // The release event is intentionally written before the callback. The
        // enclosing transaction makes it visible to the callback's nested
        // enqueue transaction, and rolls it back with all callback writes on
        // any admission mismatch.
        if (stop !== undefined) this.appendOperatorStopRelease(stop, now());
        // A policy-readmission placeholder can end before it is sealed.
        // Only this explicit transaction may reopen it for fresh admission;
        // it must gain evidence below or the entire transition rolls back.
        this.database.sqlite
          .query(
            "UPDATE review_jobs SET state = 'QUEUED' WHERE id = ? AND state = 'CANCELLED' AND evidence_epoch IS NULL",
          )
          .run(jobId);
        const queued = enqueue();
        if (
          queued === null ||
          queued.state !== "QUEUED" ||
          queued.repositoryId !== disposition.repositoryId ||
          queued.pullRequestNumber !== disposition.pullRequestNumber
        )
          throw rollback;
        const persisted = this.database.sqlite
          .query<
            { state: JobState; repository_id: string; pull_request_number: number; evidence_epoch: string | null },
            [string]
          >("SELECT state, repository_id, pull_request_number, evidence_epoch FROM review_jobs WHERE id = ?")
          .get(queued.id);
        if (
          persisted === null ||
          persisted === undefined ||
          persisted.state !== "QUEUED" ||
          !persisted.evidence_epoch ||
          persisted.repository_id !== disposition.repositoryId ||
          persisted.pull_request_number !== disposition.pullRequestNumber
        )
          throw rollback;
        return "requeued";
      });
    } catch (error) {
      if (error === rollback) return "blocked_stale";
      throw error;
    }
  }

  /** Inserts one bounded exact-head description projection, or returns its existing row. */
  insertOrGetReviewDescriptionSnapshot(input: ReviewDescriptionSnapshotInput): ReviewDescriptionSnapshot {
    const identity = reviewDescriptionIdentity(input);
    const observedDescriptionDigest = identity.observedDescriptionDigest;
    const projectionDigest = input.projectionDigest.toLowerCase();
    const projectionJson = boundedReviewDescriptionProjection(input.projection, projectionDigest);
    const observedAt = input.observedAt ?? now();
    if (typeof observedAt !== "string" || observedAt.length === 0)
      throw new TypeError("review description observation time must be a non-empty string");
    return this.database.transaction(() => {
      const select = (): ReviewDescriptionSnapshotRow | null =>
        this.database.sqlite
          .query<ReviewDescriptionSnapshotRow, [string, number, string, string, string]>(
            `SELECT repository_id, pull_request_number, head_sha, base_sha, observed_description_digest, projection_digest, projection_json, observed_at
         FROM review_description_snapshots
         WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND base_sha = ? AND observed_description_digest = ?`,
          )
          .get(
            identity.repositoryId,
            identity.pullRequestNumber,
            identity.headSha,
            identity.baseSha,
            observedDescriptionDigest,
          );
      const assertCompatible = (row: ReviewDescriptionSnapshotRow): ReviewDescriptionSnapshot => {
        if (
          row.observed_description_digest.toLowerCase() !== observedDescriptionDigest ||
          row.projection_digest.toLowerCase() !== projectionDigest ||
          row.projection_json !== projectionJson
        )
          throw new ReviewDescriptionSnapshotConflictError(identity);
        return mapReviewDescriptionSnapshot(row);
      };
      const existing = select();
      if (existing !== null && existing !== undefined) return assertCompatible(existing);
      this.database.sqlite
        .query(`INSERT INTO review_description_snapshots (repository_id, pull_request_number, head_sha, base_sha, observed_description_digest, projection_digest, projection_json, observed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(repository_id, pull_request_number, head_sha, base_sha, observed_description_digest) DO NOTHING`)
        .run(
          identity.repositoryId,
          identity.pullRequestNumber,
          identity.headSha,
          identity.baseSha,
          observedDescriptionDigest,
          projectionDigest,
          projectionJson,
          observedAt,
        );
      const inserted = select();
      if (inserted === null || inserted === undefined)
        throw new Error("review description snapshot insert did not produce a row");
      return assertCompatible(inserted);
    });
  }

  /** Reads one bounded exact-head description projection without exposing raw prose. */
  readReviewDescriptionSnapshot(
    identityInput: ReviewDescriptionSnapshotIdentity,
  ): ReviewDescriptionSnapshot | undefined {
    const identity = reviewDescriptionIdentity(identityInput);
    return this.database.transaction(() => {
      const row = this.database.sqlite
        .query<ReviewDescriptionSnapshotRow, [string, number, string, string, string]>(
          `SELECT repository_id, pull_request_number, head_sha, base_sha, observed_description_digest, projection_digest, projection_json, observed_at
         FROM review_description_snapshots
         WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND base_sha = ? AND observed_description_digest = ?`,
        )
        .get(
          identity.repositoryId,
          identity.pullRequestNumber,
          identity.headSha,
          identity.baseSha,
          identity.observedDescriptionDigest,
        );
      return row === null || row === undefined ? undefined : mapReviewDescriptionSnapshot(row);
    });
  }

  /**
   * Whether a repeated manual request for the head reopens its newest attempt
   * instead of being a duplicate: the attempt failed or was cancelled, under
   * either authority, and no review POST of it landed or is unresolved. A
   * POST proven ABSENT is a non-publication, not a fence.
   */
  manualReviewCanRetry(repositoryId: string, pullRequestNumber: number, headSha: string): boolean {
    if (this.activeOperatorStopForPullRequest(repositoryId, pullRequestNumber) !== undefined) return false;
    const job = this.database.sqlite
      .query<
        {
          state: JobState;
          completion_code: string | null;
          publication_fenced: number;
        },
        [string, number, string]
      >(
        `SELECT state, completion_code,
          EXISTS (SELECT 1 FROM action_reservations actions
            WHERE actions.owner_job_id = review_jobs.id AND actions.owner_job_epoch IS review_jobs.evidence_epoch
              AND actions.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED')) AS publication_fenced
        FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND lower(head_sha) = lower(?)
        ORDER BY requested_at DESC LIMIT 1`,
      )
      .get(repositoryId, pullRequestNumber, headSha);
    return (
      job === null ||
      job === undefined ||
      ((job.state === "FAILED" || job.state === "CANCELLED") &&
        job.publication_fenced === 0 &&
        job.completion_code !== "controller_summary_rejected")
    );
  }

  /** Prevent policy reseeding from leaving a replacement row claimable. */
  reconcileRepositoryPolicy(
    id: string,
    reviewConfigId: string | null,
    commentOnSelfReview = true,
    policyDigest?: string,
    githubHost?: string,
  ): boolean {
    return this.database.transaction(() => {
      const previous = this.database.sqlite
        .query<
          { review_config_id: string | null; comment_on_self_review: number; github_host: string | null },
          [string]
        >("SELECT review_config_id, comment_on_self_review, github_host FROM repositories WHERE id = ?")
        .get(id);
      const reviewIdentityChanged =
        previous !== null &&
        (previous.review_config_id !== reviewConfigId ||
          (previous.comment_on_self_review === 1) !== commentOnSelfReview ||
          (previous.github_host === null && githubHost !== undefined));
      const changed = super.reconcileRepositoryPolicy(
        id,
        reviewConfigId,
        commentOnSelfReview,
        policyDigest,
        githubHost,
      );
      if (!changed) return false;
      if (!reviewIdentityChanged) return true;
      const timestamp = now();
      for (const stop of this.activeOperatorStops().filter((candidate) => candidate.repositoryId === id)) {
        this.database.sqlite
          .query(
            `UPDATE review_jobs
             SET state = 'CANCELLED', finished_at = COALESCE(finished_at, ?),
               error = ?, completion_code = ?, heartbeat_at = NULL,
               lease_expires_at = NULL, claim_token = NULL
             WHERE repository_id = ? AND pull_request_number = ? AND state = 'QUEUED'
               AND NOT EXISTS (
                 SELECT 1 FROM action_reservations AS actions
                 WHERE actions.owner_job_id = review_jobs.id
                   AND actions.owner_job_epoch IS review_jobs.evidence_epoch
                   AND actions.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED','ABSENT')
               )`,
          )
          .run(timestamp, stop.reason, "operator_stopped", stop.repositoryId, stop.pullRequestNumber);
      }
      return true;
    });
  }

  recordPullRequestAuthor(repositoryId: string, pullRequestNumber: number, authorLogin: string): void {
    if (!Number.isSafeInteger(pullRequestNumber) || pullRequestNumber < 1 || !isGitHubUserLogin(authorLogin))
      throw new TypeError("pull request author metadata requires a valid PR number and GitHub login");
    this.database.sqlite
      .query(`INSERT INTO pull_request_metadata (repository_id, pull_request_number, author_login, observed_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(repository_id, pull_request_number) DO UPDATE SET author_login = excluded.author_login, observed_at = excluded.observed_at`)
      .run(repositoryId, pullRequestNumber, authorLogin, now());
  }
  reviewJobRequestAuthority(jobId: string): "assignment" | "manual" {
    return (
      this.database.sqlite
        .query<{ request_authority: "assignment" | "manual" }, [string]>(
          "SELECT request_authority FROM review_jobs WHERE id = ?",
        )
        .get(jobId)?.request_authority ?? "assignment"
    );
  }
  /** Returns a bounded, exact-head view of active jobs for request reconciliation. */
  listActiveReviewJobs(repositoryId: string, limit = REVIEW_REQUEST_RECONCILIATION_LIMIT): readonly ReviewJob[] {
    if (!Number.isSafeInteger(limit) || limit < 1)
      throw new TypeError("active review job limit must be a positive safe integer");
    const boundedLimit = Math.min(limit, REVIEW_REQUEST_RECONCILIATION_LIMIT);
    const rows = this.database.sqlite
      .query<JobRow, [string, number]>(
        `SELECT id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, priority, requested_at, evidence_epoch, request_epoch, ci_fingerprint, policy_digest, observed_description_digest, projection_digest, completion_code, retry_not_before, request_authority
       FROM review_jobs
       WHERE repository_id = ? AND state IN ('QUEUED', 'RUNNING')
       ORDER BY requested_at, rowid, id
       LIMIT ?`,
      )
      .all(repositoryId, boundedLimit);
    return rows.map(mapJob);
  }

  /** Returns the oldest live job for one exact head, independent of request visibility. */
  getActiveReviewJobForHead(repositoryId: string, pullRequestNumber: number, headSha: string): ReviewJob | undefined {
    const row = this.database.sqlite
      .query<JobRow, [string, number, string]>(
        `SELECT id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, priority, requested_at, evidence_epoch, request_epoch, ci_fingerprint, policy_digest, observed_description_digest, projection_digest, completion_code, retry_not_before, request_authority
       FROM review_jobs
       WHERE repository_id = ? AND pull_request_number = ? AND lower(head_sha) = lower(?)
         AND state IN ('QUEUED', 'RUNNING')
       ORDER BY requested_at, rowid, id
       LIMIT 1`,
      )
      .get(repositoryId, pullRequestNumber, headSha);
    return row === null || row === undefined ? undefined : mapJob(row);
  }

  runningReviewJobIds(repositoryId: string, pullRequestNumber: number, headSha: string): readonly string[] {
    return this.database.sqlite
      .query<{ id: string }, [string, number, string]>(
        "SELECT id FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND state = 'RUNNING' AND request_authority != 'manual'",
      )
      .all(repositoryId, pullRequestNumber, headSha)
      .map((row) => row.id);
  }

  /** Returns every non-terminal job for a pull request so closure can cancel queued and running work. */
  reviewJobIdsForPullRequest(repositoryId: string, pullRequestNumber: number): readonly string[] {
    return this.database.sqlite
      .query<{ id: string }, [string, number]>(
        "SELECT id FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND state IN ('QUEUED', 'RUNNING') ORDER BY requested_at, id",
      )
      .all(repositoryId, pullRequestNumber)
      .map((row) => row.id);
  }
  queuedReviewDepth(): number {
    const row = this.database.sqlite
      .query<{ repository_id: string; pull_request_number: number }, []>(
        "SELECT repository_id, pull_request_number FROM review_jobs WHERE state = 'QUEUED'",
      )
      .all();
    const stopped = new Set(this.activeOperatorStops().map((stop) => `${stop.repositoryId}:${stop.pullRequestNumber}`));
    return row.filter((job) => !stopped.has(`${job.repository_id}:${job.pull_request_number}`)).length;
  }

  /** Returns the operator-selected concurrency target, or undefined when unset. */
  getDashboardConcurrencyTarget(): number | undefined {
    const row = this.database.sqlite
      .query<{ max_concurrent_reviews: number }, []>(
        "SELECT max_concurrent_reviews FROM dashboard_settings WHERE id = 1",
      )
      .get();
    return row?.max_concurrent_reviews;
  }

  /** Alias used by lifecycle integrations that treat the setting as a live target. */
  dashboardConcurrencyTarget(): number | undefined {
    return this.getDashboardConcurrencyTarget();
  }

  getDashboardConcurrency(): number | undefined {
    return this.getDashboardConcurrencyTarget();
  }

  setDashboardConcurrencyTarget(target: number): number {
    if (!Number.isSafeInteger(target) || target < 0 || target > MAX_DASHBOARD_CONCURRENCY)
      throw new TypeError(`dashboard concurrency target must be an integer between 0 and ${MAX_DASHBOARD_CONCURRENCY}`);
    const timestamp = now();
    this.database.sqlite
      .query(`INSERT INTO dashboard_settings (id, max_concurrent_reviews, updated_at)
      VALUES (1, ?, ?)
      ON CONFLICT(id) DO UPDATE SET max_concurrent_reviews = excluded.max_concurrent_reviews, updated_at = excluded.updated_at`)
      .run(target, timestamp);
    return target;
  }

  dashboardConcurrency(defaultConcurrency = 3): {
    readonly limit: number;
    readonly active: number;
    readonly queued: number;
  } {
    const status = this.dashboardStatus(defaultConcurrency);
    return { limit: status.concurrency.target, active: status.concurrency.active, queued: status.queueDepth };
  }

  /** Records discovery health without touching any GitHub-derived snapshot. */
  recordDiscoveryHealth(
    repositoryId: string,
    component: DiscoveryHealthComponent,
    result: "success" | "rate_limited" | "transient" | "error",
  ): void {
    const timestamp = now();
    this.database.sqlite
      .query(`INSERT INTO discovery_health (repository_id, component, last_attempt_at, last_success_at, last_error_kind)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(repository_id, component) DO UPDATE SET last_attempt_at = excluded.last_attempt_at,
        last_success_at = CASE WHEN excluded.last_success_at IS NOT NULL THEN excluded.last_success_at ELSE discovery_health.last_success_at END,
        last_error_kind = excluded.last_error_kind`)
      .run(
        repositoryId,
        component,
        timestamp,
        result === "success" ? timestamp : null,
        result === "success" ? null : result,
      );
  }

  /** Stores only the non-secret authenticated GitHub login. Tokens never enter SQLite. */
  recordGitHubIdentity(host: string, login: string): void {
    if (host.length === 0 || !isGitHubUserLogin(login))
      throw new TypeError("GitHub identity cache requires a valid host and login");
    this.database.sqlite
      .query(`INSERT INTO github_identity_cache (host, login, verified_at) VALUES (?, ?, ?)
      ON CONFLICT(host) DO UPDATE SET login = excluded.login, verified_at = excluded.verified_at`)
      .run(host, login, now());
  }

  getGitHubIdentity(host: string): string | undefined {
    if (host.length === 0) return undefined;
    return this.database.sqlite
      .query<{ login: string }, [string]>("SELECT login FROM github_identity_cache WHERE host = ?")
      .get(host)?.login;
  }

  /** Upserts only positively verified current review-request evidence. */
  upsertReviewRequest(request: Omit<ReviewRequestProjection, "observedAt">): void {
    if (!Number.isSafeInteger(request.pullRequestNumber) || request.pullRequestNumber < 1)
      throw new TypeError("review request pull request number must be a positive safe integer");
    if (!/^[0-9a-f]{40}$/i.test(request.headSha))
      throw new TypeError("review request head SHA must be a 40-character Git commit ID");
    if (request.source !== "webhook" && request.source !== "poll")
      throw new TypeError("review request source must be webhook or poll");
    this.database.transaction(() => {
      const previous = this.database.sqlite
        .query<{ head_sha: string; cleared_at: string | null }, [string, number]>(
          "SELECT head_sha, cleared_at FROM review_requests WHERE repository_id = ? AND pull_request_number = ?",
        )
        .get(request.repositoryId, request.pullRequestNumber);
      // A delayed review_requested delivery must not resurrect a consumed
      // request after local publication already owns this exact-head card.
      // The webhook is still accepted for a genuinely newer request epoch.
      if (
        previous !== null &&
        previous !== undefined &&
        previous.cleared_at !== null &&
        previous.head_sha.toLowerCase() === request.headSha.toLowerCase()
      ) {
        const local = this.database.sqlite
          .query<{ request_epoch: string | null }, [string, number, string]>(
            "SELECT MAX(j.request_epoch) AS request_epoch FROM review_jobs AS j WHERE j.repository_id = ? AND j.pull_request_number = ? AND lower(j.head_sha) = lower(?) AND j.state = 'COMPLETED' AND j.completion_code IN ('publication_confirmed', 'publication_reconciled')",
          )
          .get(request.repositoryId, request.pullRequestNumber, request.headSha);
        const intent = this.database.sqlite
          .query<{ request_epoch: string | null }, [string, number, string]>(
            `SELECT MAX(intents.request_epoch) AS request_epoch
           FROM action_reservations AS actions JOIN review_publication_intents AS intents ON intents.id = actions.publication_intent_id
           WHERE intents.repository_id = ? AND intents.pull_request_number = ? AND lower(intents.head_sha) = lower(?)
             AND actions.state = 'CONFIRMED' AND intents.state = 'CONFIRMED'`,
          )
          .get(request.repositoryId, request.pullRequestNumber, request.headSha);
        const remote = this.database.sqlite
          .query<{ request_epoch: string | null }, [string, number, string]>(
            "SELECT MAX(request_epoch) AS request_epoch FROM completed_review_snapshots WHERE repository_id = ? AND pull_request_number = ? AND lower(head_sha) = lower(?) AND status IN ('RESOLVED', 'MERGED')",
          )
          .get(request.repositoryId, request.pullRequestNumber, request.headSha);
        // Confirmation clears the projection its POST fence observed, which a
        // same-head re-request during the run leaves later than the admitted
        // epoch the job, intent, and snapshot keep. That fence-observed epoch
        // is consumed too; only a strictly later request reopens the head.
        const fenced = this.database.sqlite
          .query<{ request_epoch: string | null }, [string, number, string]>(
            `SELECT MAX(CASE WHEN json_valid(actions.detail_json) THEN
               json_extract(actions.detail_json, '$.projectedRequestEpochAtFence') END) AS request_epoch
           FROM action_reservations AS actions JOIN review_publication_intents AS intents ON intents.id = actions.publication_intent_id
           WHERE intents.repository_id = ? AND intents.pull_request_number = ? AND lower(intents.head_sha) = lower(?)
             AND intents.channel = 'review' AND actions.publication_target IN ('formal_review','pr_comment')
             AND actions.state = 'CONFIRMED' AND intents.state = 'CONFIRMED'`,
          )
          .get(request.repositoryId, request.pullRequestNumber, request.headSha);
        const durableRequestEpoch = [
          local?.request_epoch,
          intent?.request_epoch,
          remote?.request_epoch,
          fenced?.request_epoch,
        ]
          .filter((value): value is string => typeof value === "string")
          .sort()
          .at(-1);
        const requestAt = request.requestedAt === undefined ? undefined : Date.parse(request.requestedAt);
        const durableAt = durableRequestEpoch === undefined ? Number.NaN : Date.parse(durableRequestEpoch);
        if (
          durableRequestEpoch !== undefined &&
          (requestAt === undefined ||
            !Number.isFinite(requestAt) ||
            !Number.isFinite(durableAt) ||
            requestAt <= durableAt)
        )
          return;
      }
      const timestamp = now();
      const requestEpoch = request.requestedAt ?? timestamp;
      this.database.sqlite
        .query(`INSERT INTO review_requests (repository_id, pull_request_number, head_sha, requested_at, request_epoch, source, observed_at, cleared_at, cleared_reason)
        VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL)
        ON CONFLICT(repository_id, pull_request_number) DO UPDATE SET
          head_sha = excluded.head_sha,
          requested_at = COALESCE(excluded.requested_at, review_requests.requested_at),
          request_epoch = CASE
            WHEN review_requests.cleared_at IS NOT NULL THEN excluded.request_epoch
            WHEN excluded.head_sha <> review_requests.head_sha THEN excluded.request_epoch
            WHEN excluded.requested_at IS NOT NULL AND excluded.requested_at <> review_requests.requested_at THEN excluded.request_epoch
            WHEN review_requests.request_epoch IS NULL THEN excluded.request_epoch
            ELSE review_requests.request_epoch
          END,
          source = excluded.source,
          -- Webhook/poll rediscovery of the same request must not manufacture a
          -- new epoch or move dashboard precedence by mutating observed_at.
          observed_at = CASE
            WHEN review_requests.cleared_at IS NOT NULL OR excluded.head_sha <> review_requests.head_sha OR (excluded.requested_at IS NOT NULL AND excluded.requested_at <> review_requests.requested_at) THEN excluded.observed_at
            ELSE review_requests.observed_at
          END,
          cleared_at = NULL, cleared_reason = NULL`)
        .run(
          request.repositoryId,
          request.pullRequestNumber,
          request.headSha,
          request.requestedAt ?? null,
          requestEpoch,
          request.source,
          timestamp,
        );
      // A same-head request epoch change is projection evidence only: an
      // admitted analysis keeps its original epoch and the final publication
      // boundary reads live GitHub state. Only a true active different-head
      // request supersedes live work here.
      const headChanged =
        previous !== null &&
        previous.cleared_at === null &&
        previous.head_sha.toLowerCase() !== request.headSha.toLowerCase();
      if (headChanged) this.cancelLiveReviewJobs(request.repositoryId, request.pullRequestNumber, "head_changed");
      // A withdrawal is projection-only, so live work can outlive a cleared
      // (or never recorded) projection. A request this upsert establishes for
      // a different head is the same positive evidence that the head moved:
      // without it the old-head job stays QUEUED but unclaimable until the new
      // head becomes eligible. Rediscovery of an already open same-head
      // projection establishes nothing and supersedes nothing. Work already
      // admitted for the requested head is untouched.
      else if (previous === null || previous === undefined || previous.cleared_at !== null)
        this.cancelLiveReviewJobsForOtherHeads(request.repositoryId, request.pullRequestNumber, request.headSha);
    });
  }

  /** Clears visibility only after verified positive removal/closure evidence. */
  clearReviewRequest(repositoryId: string, pullRequestNumber: number, reason: string, headSha?: string): void {
    if (!Number.isSafeInteger(pullRequestNumber) || pullRequestNumber < 1)
      throw new TypeError("review request pull request number must be a positive safe integer");
    if (headSha !== undefined && !/^[0-9a-f]{40}$/i.test(headSha))
      throw new TypeError("review request head SHA must be a 40-character Git commit ID");
    const boundedReason = terminalError(reason);
    this.database.transaction(() => {
      const timestamp = now();
      // Projection-only clear: lifecycle closure/draft handling owns job
      // cancellation. An already admitted exact-head analysis must survive a
      // request removal while the final publication boundary revalidates live
      // GitHub state.
      this.database.sqlite
        .query(
          "UPDATE review_requests SET cleared_at = ?, cleared_reason = ? WHERE repository_id = ? AND pull_request_number = ? AND cleared_at IS NULL AND (? IS NULL OR lower(head_sha) = lower(?))",
        )
        .run(timestamp, boundedReason, repositoryId, pullRequestNumber, headSha ?? null, headSha ?? null);
    });
  }

  listOpenReviewRequests(repositoryId?: string): readonly ReviewRequestProjection[] {
    const rows =
      repositoryId === undefined
        ? this.database.sqlite
            .query<
              {
                repository_id: string;
                pull_request_number: number;
                head_sha: string;
                requested_at: string | null;
                request_epoch: string | null;
                source: "webhook" | "poll";
                observed_at: string;
              },
              []
            >(
              "SELECT repository_id, pull_request_number, head_sha, requested_at, request_epoch, source, observed_at FROM review_requests WHERE cleared_at IS NULL ORDER BY observed_at DESC, repository_id, pull_request_number",
            )
            .all()
        : this.database.sqlite
            .query<
              {
                repository_id: string;
                pull_request_number: number;
                head_sha: string;
                requested_at: string | null;
                request_epoch: string | null;
                source: "webhook" | "poll";
                observed_at: string;
              },
              [string]
            >(
              "SELECT repository_id, pull_request_number, head_sha, requested_at, request_epoch, source, observed_at FROM review_requests WHERE repository_id = ? AND cleared_at IS NULL ORDER BY observed_at DESC, pull_request_number",
            )
            .all(repositoryId);
    return rows.map(
      (row) =>
        ({
          repositoryId: row.repository_id,
          pullRequestNumber: row.pull_request_number,
          headSha: row.head_sha,
          ...(row.requested_at === null ? {} : { requestedAt: row.requested_at }),
          source: row.source,
          observedAt: row.observed_at,
          ...(row.request_epoch === null ? {} : { requestEpoch: row.request_epoch }),
        }) as ReviewRequestProjection,
    );
  }

  /** Current request rows whose exact-head CI/job lifecycle needs refresh. */
  listReviewRequestsNeedingCi(repositoryId: string, limit = DASHBOARD_JOB_LIMIT): readonly ReviewRequestProjection[] {
    if (!Number.isSafeInteger(limit) || limit < 1)
      throw new TypeError("review request CI bootstrap limit must be a positive safe integer");
    const boundedLimit = Math.min(limit, DASHBOARD_JOB_LIMIT);
    const rows = this.database.sqlite
      .query<
        {
          repository_id: string;
          pull_request_number: number;
          head_sha: string;
          requested_at: string | null;
          request_epoch: string | null;
          source: "webhook" | "poll";
          observed_at: string;
        },
        [string, number]
      >(`SELECT requests.repository_id, requests.pull_request_number, requests.head_sha, requests.requested_at, requests.request_epoch, requests.source, requests.observed_at
      FROM review_requests AS requests
      WHERE requests.repository_id = ? AND requests.cleared_at IS NULL
        -- A failed job is an explicit retry boundary until a newer verified
        -- request epoch arrives. Poll/webhook rediscovery of the same request
        -- must not re-enter CI admission.
        AND (
          NOT EXISTS (
            SELECT 1 FROM review_jobs AS failed
            WHERE failed.repository_id = requests.repository_id
              AND failed.pull_request_number = requests.pull_request_number
              AND failed.head_sha = requests.head_sha
              AND failed.state = 'FAILED'
          )
          OR EXISTS (
            SELECT 1 FROM review_jobs AS failed
            WHERE failed.repository_id = requests.repository_id
              AND failed.pull_request_number = requests.pull_request_number
              AND failed.head_sha = requests.head_sha
              AND failed.state = 'FAILED'
              AND (
                (failed.request_epoch IS NOT NULL AND COALESCE(requests.request_epoch, requests.requested_at, requests.observed_at) > failed.request_epoch)
                OR (failed.request_epoch IS NULL AND requests.requested_at IS NOT NULL AND requests.requested_at > COALESCE(failed.finished_at, failed.requested_at))
              )
          )
        )
        AND NOT EXISTS (
          SELECT 1 FROM review_jobs AS terminal
          WHERE terminal.repository_id = requests.repository_id
            AND terminal.pull_request_number = requests.pull_request_number
            AND terminal.head_sha = requests.head_sha
            AND terminal.state IN ('CANCELLED', 'FAILED', 'COMPLETED')
            AND terminal.evidence_epoch IS NULL
            AND terminal.request_epoch IS NULL
            AND terminal.finished_at IS NOT NULL
        )
        AND NOT EXISTS (
          SELECT 1 FROM review_jobs AS terminal_epoch
          WHERE terminal_epoch.repository_id = requests.repository_id
            AND terminal_epoch.pull_request_number = requests.pull_request_number
            AND terminal_epoch.head_sha = requests.head_sha
            AND terminal_epoch.state IN ('CANCELLED', 'FAILED')
            AND terminal_epoch.request_epoch = COALESCE(requests.request_epoch, requests.requested_at, requests.observed_at)
            AND (terminal_epoch.ci_fingerprint IS NULL OR terminal_epoch.ci_fingerprint = (
              SELECT latest.authorization_fingerprint FROM ci_snapshots AS latest
              WHERE latest.repository_id = requests.repository_id AND latest.pull_request_number = requests.pull_request_number AND latest.head_sha = requests.head_sha
              ORDER BY latest.rowid DESC LIMIT 1
            ))
        )
        AND (
          -- No exact-head observation exists, or the latest exact-head
          -- observation predates a newer verified request.
          NOT EXISTS (
            SELECT 1 FROM ci_snapshots AS snapshots
            WHERE snapshots.repository_id = requests.repository_id
              AND snapshots.pull_request_number = requests.pull_request_number
              AND snapshots.head_sha = requests.head_sha
          )
          OR (
            requests.requested_at IS NOT NULL
            AND EXISTS (
              SELECT 1 FROM ci_snapshots AS snapshots
              WHERE snapshots.repository_id = requests.repository_id
                AND snapshots.pull_request_number = requests.pull_request_number
                AND snapshots.head_sha = requests.head_sha
                AND snapshots.rowid = (
                  SELECT latest.rowid FROM ci_snapshots AS latest
                  WHERE latest.repository_id = requests.repository_id
                    AND latest.pull_request_number = requests.pull_request_number
                    AND latest.head_sha = requests.head_sha
                  ORDER BY latest.rowid DESC LIMIT 1
                )
                AND snapshots.observed_at < requests.requested_at
            )
          )
          OR (
            -- A PASSED/FAILED/CANCELLED snapshot can be stranded without a job when
            -- request evidence arrived later. Revalidate it, but leave active
            -- CI and completed/current review evidence to their own lifecycles.
            NOT EXISTS (
              SELECT 1 FROM review_jobs AS current_job
              WHERE current_job.repository_id = requests.repository_id
                AND current_job.pull_request_number = requests.pull_request_number
                AND current_job.head_sha = requests.head_sha
                AND current_job.state IN ('RUNNING', 'QUEUED', 'COMPLETED')
            )
            AND NOT EXISTS (
              SELECT 1 FROM completed_review_snapshots AS completed
              WHERE completed.repository_id = requests.repository_id
                AND completed.pull_request_number = requests.pull_request_number
                AND completed.head_sha = requests.head_sha
                AND completed.status IN ('RESOLVED', 'MERGED')
                AND completed.request_epoch = requests.request_epoch
            )
            AND NOT EXISTS (
              SELECT 1 FROM ci_snapshots AS pending
              WHERE pending.repository_id = requests.repository_id
                AND pending.pull_request_number = requests.pull_request_number
                AND pending.head_sha = requests.head_sha
                AND pending.rowid = (
                  SELECT latest.rowid FROM ci_snapshots AS latest
                  WHERE latest.repository_id = requests.repository_id
                    AND latest.pull_request_number = requests.pull_request_number
                    AND latest.head_sha = requests.head_sha
                  ORDER BY latest.rowid DESC LIMIT 1
                )
                AND pending.status = 'PENDING'
            )
          )
        )
      ORDER BY requests.observed_at, requests.pull_request_number
      LIMIT ?`)
      .all(repositoryId, boundedLimit);
    return rows
      .filter((row) => this.activeOperatorStopForPullRequest(row.repository_id, row.pull_request_number) === undefined)
      .map((row) => ({
        repositoryId: row.repository_id,
        pullRequestNumber: row.pull_request_number,
        headSha: row.head_sha,
        ...(row.requested_at === null ? {} : { requestedAt: row.requested_at }),
        ...(row.request_epoch === null ? {} : { requestEpoch: row.request_epoch }),
        source: row.source,
        observedAt: row.observed_at,
      }));
  }

  setDashboardConcurrency(target: number): {
    readonly limit: number;
    readonly active: number;
    readonly queued: number;
  } {
    this.setDashboardConcurrencyTarget(target);
    return this.dashboardConcurrency(target);
  }

  /**
   * Projects all dashboard evidence into one typed card per PR.  The legacy
   * feed arrays are still returned by dashboardStatus for internal callers,
   * but this projection is the only source consumed by the browser.
   */
  private dashboardCards(
    requests: readonly DashboardRequestRow[],
    completedReviews: readonly {
      readonly repositoryId: string;
      readonly pullRequestNumber: number;
      readonly pullRequestUrl: string;
      readonly headSha: string;
      readonly reviewState: CompletedReviewState;
      readonly submittedAt: string;
      readonly tag?: "MERGED WITHOUT FIX";
    }[],
    terminalExactHeadKeys: ReadonlySet<string>,
  ): readonly DashboardCard[] {
    const terminalPullRequestKeys = new Set(
      [...terminalExactHeadKeys].map((key) => key.slice(0, key.lastIndexOf(":"))),
    );
    const authorByKey = new Map<string, string>(
      this.database.sqlite
        .query<{ repository_id: string; pull_request_number: number; author_login: string }, []>(
          "SELECT repository_id, pull_request_number, author_login FROM pull_request_metadata",
        )
        .all()
        .map((row) => [`${row.repository_id}:${row.pull_request_number}`, row.author_login] as const),
    );
    const timestamp = now();
    const localCompletionCutoff = Date.now() - LOCAL_COMPLETION_CONTINUITY_MS;
    const remoteCompletedKeys = new Set(
      completedReviews
        .filter((review) => review.tag !== MERGED_WITHOUT_FIX_TAG)
        .map((review) => `${review.repositoryId}:${review.pullRequestNumber}`),
    );
    const currentSnapshots = this.database.sqlite
      .query<
        {
          repository_id: string;
          pull_request_number: number;
          head_sha: string;
          status: string;
          stale_reason: string | null;
          observed_at: string;
        },
        []
      >(
        `SELECT repository_id, pull_request_number, head_sha, status, stale_reason, observed_at FROM completed_review_snapshots
         WHERE rowid IN (SELECT MAX(rowid) FROM completed_review_snapshots GROUP BY repository_id, pull_request_number)`,
      )
      .all();
    const observedHeads = new Map<string, string>(
      currentSnapshots.map((row) => [`${row.repository_id}:${row.pull_request_number}`, row.head_sha] as const),
    );
    const terminalManualFailureKeys = new Set(
      currentSnapshots
        .filter(
          (row) =>
            row.status === "MERGED" ||
            (row.status === "STALE" &&
              ["closed", "merged", "merged_with_fix", "dismissed"].includes(row.stale_reason ?? "")),
        )
        .map((row) => `${row.repository_id}:${row.pull_request_number}`),
    );
    const activeStops = this.activeOperatorStops();
    const jobs = this.database.sqlite
      .query<DashboardCardJobRow, [string, string]>(`WITH operator_stops AS (
        SELECT value AS job_id FROM json_each(?)
      ), relevant_job_rows AS (
        SELECT rowid FROM review_jobs WHERE state IN ('RUNNING','QUEUED')
        UNION
        SELECT MAX(rowid) FROM review_jobs GROUP BY repository_id, pull_request_number
        UNION
        SELECT jobs.rowid
        FROM review_jobs AS jobs
        JOIN review_requests AS requests
          ON requests.repository_id = jobs.repository_id
          AND requests.pull_request_number = jobs.pull_request_number
          AND lower(requests.head_sha) = lower(jobs.head_sha)
          AND requests.cleared_at IS NULL
        UNION
        SELECT jobs.rowid
        FROM review_jobs AS jobs
        JOIN action_reservations AS actions ON actions.owner_job_id = jobs.id
        WHERE actions.state NOT IN ('ABSENT','RELEASED')
        UNION
        SELECT rowid FROM review_jobs WHERE id IN (SELECT job_id FROM operator_stops)
      )
      SELECT jobs.id, jobs.repository_id, jobs.pull_request_number,
      jobs.head_sha, jobs.base_sha, jobs.review_config_id, jobs.state, jobs.priority,
      jobs.requested_at, jobs.started_at, jobs.finished_at, jobs.error,
      card_run.started_at AS run_started_at, card_run.finished_at AS run_finished_at,
      jobs.completion_code, jobs.retry_not_before, jobs.evidence_epoch,
      jobs.request_epoch, jobs.ci_fingerprint, jobs.policy_digest, jobs.observed_description_digest, jobs.projection_digest, jobs.ci_snapshot_id, jobs.request_authority,
      jobs.claim_token, jobs.lease_expires_at,
      (SELECT runs.attempt FROM review_runs AS runs
        WHERE runs.job_id = jobs.id AND runs.id = jobs.claim_token
          AND runs.state = 'RUNNING' AND jobs.state = 'RUNNING'
          AND runs.evidence_epoch = jobs.evidence_epoch
          AND runs.request_epoch IS jobs.request_epoch AND runs.ci_fingerprint IS jobs.ci_fingerprint
          AND jobs.lease_expires_at > ?) AS cancellation_attempt,
      (SELECT COALESCE(MAX(runs.attempt), 0) FROM review_runs AS runs WHERE runs.job_id = jobs.id) AS max_attempt,
      EXISTS (SELECT 1 FROM review_runs AS runs WHERE runs.job_id = jobs.id AND runs.state = 'RUNNING') AS has_running_run,
      EXISTS (SELECT 1 FROM action_reservations AS actions
        WHERE actions.owner_job_id = jobs.id AND actions.owner_job_epoch IS jobs.evidence_epoch
          AND actions.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED','ABSENT')) AS publication_fenced,
      (SELECT CASE
          WHEN actions.state = 'CONFIRMED' THEN 'COMPLETED'
          WHEN actions.state IN ('POST_FENCED','AMBIGUOUS') THEN 'AMBIGUOUS'
          WHEN actions.state = 'RECONCILING' THEN 'RECONCILING'
          WHEN intents.state = 'DEFERRED' THEN 'DEFERRED'
          ELSE 'PENDING' END
        FROM action_reservations AS actions
        JOIN review_publication_intents AS intents ON intents.id = actions.publication_intent_id
        WHERE actions.owner_job_id = jobs.id AND actions.owner_job_epoch IS jobs.evidence_epoch
        ORDER BY actions.updated_at DESC, actions.id DESC LIMIT 1) AS publication_state,
      (SELECT runs.verdict FROM review_runs AS runs WHERE runs.job_id = jobs.id AND runs.state = 'COMPLETED' ORDER BY runs.attempt DESC LIMIT 1) AS completed_verdict,
      (SELECT actions.action_key FROM action_reservations AS actions WHERE actions.owner_job_id = jobs.id AND actions.owner_job_epoch IS jobs.evidence_epoch AND actions.state = 'CONFIRMED' ORDER BY actions.confirmed_at DESC, actions.id DESC LIMIT 1) AS completed_action_key,
      (SELECT json_extract(actions.detail_json, '$.code') FROM action_reservations AS actions WHERE actions.owner_job_id = jobs.id AND actions.owner_job_epoch IS jobs.evidence_epoch AND actions.state = 'CONFIRMED' ORDER BY actions.confirmed_at DESC, actions.id DESC LIMIT 1) AS completed_publication_code,
      (SELECT actions.confirmed_at FROM action_reservations AS actions WHERE actions.owner_job_id = jobs.id AND actions.owner_job_epoch IS jobs.evidence_epoch AND actions.state = 'CONFIRMED' ORDER BY actions.confirmed_at DESC, actions.id DESC LIMIT 1) AS completed_submitted_at,
      repositories.owner, repositories.name, repositories.github_host,
      repositories.review_config_id AS current_review_config_id,
      repositories.policy_digest AS current_policy_digest,
      repositories.require_passed_ci,
      EXISTS (SELECT 1 FROM review_runs AS live_run WHERE live_run.id = jobs.claim_token AND live_run.job_id = jobs.id AND live_run.state = 'RUNNING') AS live_run,
      EXISTS (
        SELECT 1 FROM review_tree_job_owners_v1 AS tree_owner
        JOIN review_agent_trees_v2 AS tree ON tree.id = tree_owner.tree_id
        WHERE tree_owner.job_id = jobs.id
          AND tree_owner.claim_token = jobs.claim_token
          AND tree_owner.evidence_epoch = jobs.evidence_epoch
          AND tree.state = 'RUNNING'
          AND tree.lease_expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      ) AS live_tree
      FROM relevant_job_rows
      JOIN review_jobs AS jobs ON jobs.rowid = relevant_job_rows.rowid
      JOIN repositories ON repositories.id = jobs.repository_id
      LEFT JOIN review_runs AS card_run ON card_run.id = (
        SELECT runs.id FROM review_runs AS runs
        WHERE runs.job_id = jobs.id
          AND runs.evidence_epoch IS jobs.evidence_epoch
          AND runs.request_epoch IS jobs.request_epoch
          AND ((jobs.state = 'RUNNING' AND runs.id = jobs.claim_token)
            OR (jobs.state <> 'RUNNING' AND julianday(runs.started_at) >= julianday(jobs.requested_at)))
        ORDER BY runs.attempt DESC LIMIT 1
      )
      ORDER BY CASE
        WHEN jobs.state = 'RUNNING'
          AND jobs.claim_token IS NOT NULL
          AND jobs.lease_expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
          AND (
            EXISTS (SELECT 1 FROM review_runs AS live_run
              WHERE live_run.id = jobs.claim_token AND live_run.job_id = jobs.id AND live_run.state = 'RUNNING')
            OR EXISTS (SELECT 1 FROM review_tree_job_owners_v1 AS tree_owner
              JOIN review_agent_trees_v2 AS tree ON tree.id = tree_owner.tree_id
              WHERE tree_owner.job_id = jobs.id
                AND tree_owner.claim_token = jobs.claim_token
                AND tree_owner.evidence_epoch = jobs.evidence_epoch
                AND tree.state = 'RUNNING'
                AND tree.lease_expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
          ) THEN 0
        WHEN jobs.state = 'RUNNING' THEN 1
        WHEN jobs.id IN (SELECT job_id FROM operator_stops) THEN 2
        WHEN jobs.state = 'QUEUED' THEN 3
        ELSE 4
      END, jobs.rowid DESC LIMIT ${DASHBOARD_JOB_LIMIT * 5}`)
      .all(JSON.stringify(activeStops.map((stop) => stop.jobId)), timestamp);
    const currentCi = this.database.sqlite
      .query<DashboardCurrentCiRow, []>(`WITH current_ci_snapshots AS (
        SELECT repository_id, pull_request_number, MAX(rowid) AS rowid
        FROM ci_snapshots
        GROUP BY repository_id, pull_request_number
      ), current_boundaries AS MATERIALIZED (
        SELECT current.*, current.rowid AS snapshot_rowid,
          COALESCE((SELECT MAX(previous.rowid) FROM ci_snapshots AS previous
            WHERE previous.repository_id = current.repository_id AND previous.pull_request_number = current.pull_request_number
              AND previous.rowid < current.rowid
              AND (lower(previous.head_sha) <> lower(current.head_sha)
                OR previous.status <> current.status OR previous.running <> current.running
                OR previous.review_config_id IS NOT current.review_config_id
                OR previous.policy_digest IS NOT current.policy_digest)
          ), 0) AS boundary_rowid
        FROM current_ci_snapshots
        JOIN ci_snapshots AS current ON current.rowid = current_ci_snapshots.rowid
      )
      SELECT current.id, current.snapshot_rowid AS rowid, current.repository_id,
      current.pull_request_number, current.head_sha, current.status, current.running,
      current.authorization_fingerprint, current.review_config_id, current.policy_digest,
      (SELECT first.observed_at FROM ci_snapshots AS first
        WHERE first.repository_id = current.repository_id AND first.pull_request_number = current.pull_request_number
          AND first.rowid > current.boundary_rowid
        ORDER BY first.rowid LIMIT 1) AS changed_at
      FROM current_boundaries AS current`)
      .all();
    const ciByKey = new Map(currentCi.map((row) => [`${row.repository_id}:${row.pull_request_number}`, row]));
    const currentDescriptions = this.database.sqlite
      .query<DashboardDescriptionSnapshotRow, []>(`WITH current_description_snapshots AS (
        SELECT repository_id, pull_request_number, head_sha, base_sha, MAX(rowid) AS rowid
        FROM review_description_snapshots
        GROUP BY repository_id, pull_request_number, head_sha, base_sha
      )
      SELECT current.repository_id,
      current.pull_request_number, current.head_sha, current.base_sha,
      current.observed_description_digest, current.projection_digest
      FROM current_description_snapshots
      JOIN review_description_snapshots AS current ON current.rowid = current_description_snapshots.rowid`)
      .all();
    const descriptionByKey = new Map(
      currentDescriptions.map((row) => [
        `${row.repository_id}:${row.pull_request_number}:${row.head_sha.toLowerCase()}:${row.base_sha.toLowerCase()}`,
        row,
      ]),
    );
    const publicationIntents = this.database.sqlite
      .query<DashboardPublicationRow, []>(`SELECT intents.repository_id, intents.pull_request_number, intents.head_sha,
      intents.base_sha, intents.review_config_id, intents.policy_digest, intents.observed_description_digest, intents.projection_digest, intents.description_snapshot_key,
      intents.action_key, CASE
        WHEN actions.state = 'CONFIRMED' THEN 'COMPLETED'
        WHEN actions.state IN ('POST_FENCED','AMBIGUOUS') THEN 'AMBIGUOUS'
        WHEN actions.state = 'RECONCILING' THEN 'RECONCILING'
        WHEN intents.state = 'DEFERRED' THEN 'DEFERRED'
        ELSE 'PENDING' END AS state,
      intents.verdict, intents.evidence_epoch, intents.request_epoch, intents.ci_fingerprint,
      actions.owner_job_id AS job_id, actions.owner_job_epoch, intents.updated_at, actions.confirmed_at AS completed_at, intents.retry_not_before, COALESCE(actions.detail_json, intents.detail_json) AS detail_json,
      CASE WHEN actions.state = 'CONFIRMED' THEN actions.confirmed_at
        WHEN actions.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING') THEN actions.post_fenced_at
        ELSE intents.updated_at END AS changed_at,
      repositories.owner, repositories.name, repositories.github_host,
      repositories.review_config_id AS current_review_config_id,
      repositories.policy_digest AS current_policy_digest,
      repositories.require_passed_ci AS current_require_passed_ci
      FROM review_publication_intents AS intents
      JOIN action_reservations AS actions ON actions.publication_intent_id = intents.id AND actions.identity_digest = intents.identity_digest
      JOIN repositories ON repositories.id = intents.repository_id
      WHERE actions.state NOT IN ('ABSENT','RELEASED')
        AND (actions.state <> 'CONFIRMED' OR actions.confirmed_at IS NOT NULL)
      ORDER BY intents.updated_at DESC, intents.id DESC
      LIMIT ${DASHBOARD_JOB_LIMIT * 5}`)
      .all();
    const publicationStateRank = (state: PublicationIntentState): number =>
      state === "COMPLETED" ? 4 : state === "AMBIGUOUS" ? 3 : state === "RECONCILING" ? 2 : 1;
    const publicationEvidenceRank = (publication: DashboardPublicationRow): number => {
      const code = detailRecord(parsedDetail(publication.detail_json))?.code;
      return (
        publicationStateRank(publication.state) * 10 +
        (code === "publication_reconciled" ? 2 : code === "publication_confirmed" ? 1 : 0)
      );
    };
    const publicationByKey = new Map<string, DashboardPublicationRow>();
    for (const candidate of publicationIntents) {
      const key = `${candidate.repository_id}:${candidate.pull_request_number}`;
      const current = publicationByKey.get(key);
      const exactHead = current !== undefined && candidate.head_sha.toLowerCase() === current.head_sha.toLowerCase();
      if (
        current === undefined ||
        (!exactHead && candidate.updated_at > current.updated_at) ||
        (exactHead &&
          (publicationEvidenceRank(candidate) > publicationEvidenceRank(current) ||
            (publicationEvidenceRank(candidate) === publicationEvidenceRank(current) &&
              candidate.updated_at > current.updated_at)))
      )
        publicationByKey.set(key, candidate);
    }
    const requestByKey = new Map(requests.map((row) => [`${row.repository_id}:${row.pull_request_number}`, row]));
    const repositoryById = new Map(
      this.database.sqlite
        .query<{ id: string; owner: string; name: string; github_host: string | null }, []>(
          "SELECT id, owner, name, github_host FROM repositories",
        )
        .all()
        .map((row) => [row.id, row] as const),
    );
    const cards = new Map<string, DashboardCard>();
    const keyOf = (repositoryId: string, pullRequestNumber: number): string => `${repositoryId}:${pullRequestNumber}`;
    const urlOf = (
      repositoryId: string,
      pullRequestNumber: number,
      owner?: string,
      name?: string,
      host?: string | null,
    ): string => {
      if (owner !== undefined && name !== undefined)
        return `https://${host ?? "github.com"}/${owner}/${name}/pull/${pullRequestNumber}`;
      const request = requestByKey.get(keyOf(repositoryId, pullRequestNumber));
      if (request)
        return `https://${request.github_host ?? "github.com"}/${request.owner}/${request.name}/pull/${pullRequestNumber}`;
      const repository = repositoryById.get(repositoryId);
      return repository === undefined
        ? `https://github.com/${repositoryId}/pull/${pullRequestNumber}`
        : `https://${repository.github_host ?? "github.com"}/${repository.owner}/${repository.name}/pull/${pullRequestNumber}`;
    };
    const sameHead = (left: string | undefined, right: string | undefined): boolean =>
      left !== undefined && right !== undefined && left.toLowerCase() === right.toLowerCase();
    const changedAt = (...events: readonly (string | null | undefined)[]): Pick<DashboardCard, "updatedAt"> => {
      let latest: number | undefined;
      for (const event of events) {
        if (event === null || event === undefined || !validRfc3339Timestamp(event)) continue;
        const parsed = Date.parse(event);
        if (Number.isFinite(parsed) && (latest === undefined || parsed > latest)) latest = parsed;
      }
      return latest === undefined ? {} : { updatedAt: new Date(latest).toISOString() };
    };
    const jobChangedAt = (job: DashboardCardJobRow): Pick<DashboardCard, "updatedAt"> =>
      changedAt(
        job.requested_at,
        job.started_at,
        job.run_started_at,
        ...(job.state === "RUNNING" ? [] : [job.finished_at, job.run_finished_at]),
      );
    // CI observations append on every poll. Only the first observation of the
    // current displayed head/status/running streak is a card change.
    const requestChangedAt = (request: DashboardRequestRow, ci?: DashboardCurrentCiRow) =>
      changedAt(
        request.requested_at,
        request.observed_at,
        ci !== undefined && sameHead(ci.head_sha, request.head_sha) ? ci.changed_at : undefined,
      );
    const ciPolicyMatchesCurrent = (
      ci: DashboardCurrentCiRow | undefined,
      reviewConfigId: string | null,
      policyDigest: string | null,
    ): boolean =>
      ci !== undefined &&
      reviewConfigId !== null &&
      ci.review_config_id === reviewConfigId &&
      ci.policy_digest === policyDigest;
    const manualPolicyIsCurrent = (job: DashboardCardJobRow | undefined): boolean => {
      if (
        job === undefined ||
        job.request_authority !== "manual" ||
        job.current_review_config_id === null ||
        job.review_config_id !== job.current_review_config_id ||
        job.policy_digest === null
      )
        return false;
      // Manual admission defaults an unset policy digest to reviewConfigId.
      return job.policy_digest === (job.current_policy_digest ?? job.current_review_config_id);
    };
    const currentDescriptionFor = (job: DashboardCardJobRow): DashboardDescriptionSnapshotRow | undefined =>
      descriptionByKey.get(
        `${job.repository_id}:${job.pull_request_number}:${job.head_sha.toLowerCase()}:${job.base_sha.toLowerCase()}`,
      );
    const liveReviewRun = (job: DashboardCardJobRow): boolean =>
      job.state === "RUNNING" &&
      job.claim_token !== null &&
      job.lease_expires_at !== null &&
      job.lease_expires_at > timestamp &&
      (job.live_run === 1 || job.live_tree === 1);
    const currentCiObservationForJob = (
      job: DashboardCardJobRow | undefined,
      ci: DashboardCurrentCiRow | undefined,
      fallback?: {
        readonly headSha: string;
        readonly requirePassedCi: boolean;
        readonly reviewConfigId: string | null;
        readonly policyDigest: string | null;
      },
    ): DashboardQueuedCard["ciObservation"] => {
      if (fallback !== undefined && job !== undefined && !sameHead(job.head_sha, fallback.headSha)) return undefined;
      const headSha = job?.head_sha ?? fallback?.headSha;
      if (headSha === undefined || ci === undefined || !sameHead(ci.head_sha, headSha)) return undefined;
      const manualBypass = manualPolicyIsCurrent(job);
      const reviewConfigId = job === undefined ? (fallback?.reviewConfigId ?? null) : job.current_review_config_id;
      const policyDigest = job === undefined ? (fallback?.policyDigest ?? null) : job.current_policy_digest;
      return {
        status: ci.status,
        running: ci.running === 1,
        requirePassedCi: manualBypass
          ? false
          : job === undefined
            ? fallback?.requirePassedCi === true
            : job.require_passed_ci === 1,
        policyCurrent:
          job?.request_authority === "manual" ? manualBypass : ciPolicyMatchesCurrent(ci, reviewConfigId, policyDigest),
      };
    };
    // The card's Retry button and the retry itself share one definition.
    const retryableJob = (jobId: string, state: JobState): boolean =>
      state !== "RUNNING" &&
      state !== "COMPLETED" &&
      this.operatorRetryDisposition(jobId, activeStops).outcome === "retryable";
    const actionFields = (
      job: DashboardCardJobRow,
      allowCancellation = true,
    ): Pick<DashboardCard, "jobId" | "priority" | "cancellable" | "cancellation" | "retryable"> => {
      let cancellation: DashboardCancellationTarget | undefined;
      if (allowCancellation && job.publication_fenced === 0) {
        if (
          job.cancellation_attempt !== null &&
          Number.isSafeInteger(job.cancellation_attempt) &&
          job.cancellation_attempt > 0
        ) {
          cancellation = { kind: "execution", attempt: job.cancellation_attempt };
        } else if (
          job.state === "QUEUED" &&
          job.claim_token === null &&
          job.has_running_run === 0 &&
          job.requested_at.trim().length > 0 &&
          Number.isSafeInteger(job.max_attempt) &&
          job.max_attempt >= 0
        ) {
          cancellation = { kind: "queued", queuedAt: job.requested_at, afterAttempt: job.max_attempt };
        }
      }
      return {
        jobId: job.id,
        priority: job.priority,
        cancellable: cancellation !== undefined,
        ...(cancellation === undefined ? {} : { cancellation }),
        ...(retryableJob(job.id, job.state) ? { retryable: true } : {}),
      };
    };
    const runningCard = (job: DashboardCardJobRow, requestedAt?: string): DashboardCard => ({
      kind: "RUNNING",
      lane: "In progress",
      tag: "IN PROGRESS",
      copy: "Review is running.",
      claimEpoch: job.evidence_epoch ?? "",
      ...(job.request_epoch === null ? {} : { requestEpoch: job.request_epoch }),
      ...(job.evidence_epoch === null ? {} : { evidenceEpoch: job.evidence_epoch }),
      ...(job.publication_state === null ? {} : { publicationState: job.publication_state }),
      repositoryId: job.repository_id,
      pullRequestNumber: job.pull_request_number,
      pullRequestUrl: urlOf(job.repository_id, job.pull_request_number, job.owner, job.name, job.github_host),
      headSha: job.head_sha,
      ...(requestedAt === undefined ? {} : { requestedAt }),
      ...jobChangedAt(job),
      ...actionFields(job),
    });
    const queuedCard = (
      job: DashboardCardJobRow,
      ci: DashboardCurrentCiRow | undefined,
      requestedAt?: string,
    ): DashboardCard => {
      const gate: DashboardQueuedCard["gate"] =
        job.request_authority !== "manual" &&
        ((ci !== undefined && sameHead(ci.head_sha, job.head_sha) && (ci.running === 1 || ci.status === "PENDING")) ||
          job.completion_code === "ci_running")
          ? {
              kind: "CI_RUNNING",
              tag: "CI RUNNING",
              copy: "Waiting for CI checks to finish.",
              ...(job.retry_not_before === null ? {} : { retryNotBefore: job.retry_not_before }),
            }
          : job.retry_not_before === null
            ? { kind: "NONE", tag: "QUEUED", copy: "Queued for review." }
            : {
                kind: "RATE_LIMITED",
                tag: "RATE LIMITED",
                copy: "Retry deferred by the controller.",
                retryNotBefore: job.retry_not_before,
              };
      const ciObservation = job.request_authority === "manual" ? undefined : currentCiObservationForJob(job, ci);
      return {
        kind: "QUEUED",
        lane: "Queued",
        gate,
        ...(manualPolicyIsCurrent(job) ? { ciBypass: true } : {}),
        ...(ciObservation === undefined ? {} : { ciObservation }),
        tag: gate.tag,
        copy: gate.copy,
        ...(gate.retryNotBefore === undefined ? {} : { retryNotBefore: gate.retryNotBefore }),
        repositoryId: job.repository_id,
        pullRequestNumber: job.pull_request_number,
        pullRequestUrl: urlOf(job.repository_id, job.pull_request_number, job.owner, job.name, job.github_host),
        headSha: job.head_sha,
        ...(requestedAt === undefined ? {} : { requestedAt }),
        ...changedAt(
          jobChangedAt(job).updatedAt,
          job.request_authority !== "manual" && ci !== undefined && sameHead(ci.head_sha, job.head_sha)
            ? ci.changed_at
            : undefined,
        ),
        ...(job.request_epoch === null ? {} : { requestEpoch: job.request_epoch }),
        ...(job.evidence_epoch === null ? {} : { evidenceEpoch: job.evidence_epoch }),
        ...actionFields(job),
        ...(job.publication_state === null ? {} : { publicationState: job.publication_state }),
        ...(job.error === null ? {} : { error: job.error }),
      };
    };
    const inactiveCard = (
      job: DashboardCardJobRow,
      requestedAt?: string,
      operatorStopped = false,
    ): DashboardInactiveCard => ({
      kind: "INACTIVE",
      lane: "Inactive",
      tag:
        operatorStopped || job.completion_code === "operator_stopped"
          ? "STOPPED"
          : job.state === "FAILED"
            ? "FAILED"
            : job.completion_code === "cancelled_by_dashboard" || job.completion_code === "cancelled_by_chat"
              ? "STOPPED"
              : "CANCELLED",
      reason:
        operatorStopped ||
        job.completion_code === "operator_stopped" ||
        job.completion_code === "cancelled_by_dashboard" ||
        job.completion_code === "cancelled_by_chat"
          ? "Stopped by operator."
          : (job.completion_code ?? job.error ?? job.state),
      repositoryId: job.repository_id,
      pullRequestNumber: job.pull_request_number,
      pullRequestUrl: urlOf(job.repository_id, job.pull_request_number, job.owner, job.name, job.github_host),
      headSha: job.head_sha,
      ...(requestedAt === undefined ? {} : { requestedAt }),
      ...jobChangedAt(job),
      ...(job.request_epoch === null ? {} : { requestEpoch: job.request_epoch }),
      ...(job.evidence_epoch === null ? {} : { evidenceEpoch: job.evidence_epoch }),
      ...actionFields(job),
      ...(job.error === null ? {} : { error: job.error }),
      ...(job.publication_state === null ? {} : { publicationState: job.publication_state }),
    });
    const completedCard = (
      review: {
        readonly repositoryId: string;
        readonly pullRequestNumber: number;
        readonly pullRequestUrl: string;
        readonly headSha: string;
        readonly reviewState: CompletedReviewState;
        readonly submittedAt: string;
        readonly tag?: "MERGED WITHOUT FIX";
        readonly completionSource?: import("./repository-types.js").DashboardCompletionSource;
        readonly updatedAt?: string;
      },
      requestedAt?: string,
    ): DashboardCard => ({
      kind: "COMPLETED",
      lane: review.tag === "MERGED WITHOUT FIX" ? "Inactive" : "Completed",
      tag: review.tag ?? (review.reviewState === "CHANGES_REQUESTED" ? "CHANGES REQUESTED" : review.reviewState),
      copy: review.tag === "MERGED WITHOUT FIX" ? "Merged without a fix." : "Review completed.",
      reviewState: review.reviewState,
      submittedAt: review.submittedAt,
      ...changedAt(
        review.updatedAt,
        review.submittedAt,
        review.tag === "MERGED WITHOUT FIX"
          ? this.database.sqlite
              .query<{ observed_at: string }, [string, number, string, string]>(
                `SELECT observed_at FROM completed_review_snapshots
                WHERE repository_id = ? AND pull_request_number = ? AND lower(head_sha) = lower(?)
                  AND status = 'MERGED' AND julianday(submitted_at) = julianday(?)
                ORDER BY rowid LIMIT 1`,
              )
              .get(review.repositoryId, review.pullRequestNumber, review.headSha, review.submittedAt)?.observed_at
          : undefined,
      ),
      ...(review.tag === "MERGED WITHOUT FIX" ? { mergedWithoutFix: true } : {}),
      ...(review.completionSource === undefined ? {} : { completionSource: review.completionSource }),
      repositoryId: review.repositoryId,
      pullRequestNumber: review.pullRequestNumber,
      pullRequestUrl: review.pullRequestUrl,
      headSha: review.headSha,
      ...(requestedAt === undefined ? {} : { requestedAt }),
      cancellable: false,
    });
    const publicationCard = (publication: DashboardPublicationRow, requestedAt?: string): DashboardCard => {
      const job =
        publication.job_id === null
          ? undefined
          : jobs.find(
              (candidate) =>
                candidate.id === publication.job_id &&
                candidate.repository_id === publication.repository_id &&
                candidate.pull_request_number === publication.pull_request_number &&
                publication.owner_job_epoch !== null &&
                candidate.evidence_epoch === publication.owner_job_epoch &&
                publication.evidence_epoch === publication.owner_job_epoch &&
                sameHead(candidate.head_sha, publication.head_sha),
            );
      const live = job !== undefined && liveReviewRun(job);
      const terminal = job !== undefined && (job.state === "FAILED" || job.state === "CANCELLED");
      const identity = {
        repositoryId: publication.repository_id,
        pullRequestNumber: publication.pull_request_number,
        pullRequestUrl: urlOf(
          publication.repository_id,
          publication.pull_request_number,
          publication.owner,
          publication.name,
          publication.github_host,
        ),
        headSha: publication.head_sha,
        ...(requestedAt === undefined ? {} : { requestedAt }),
        // Reconciliation updated_at also records lease claims and inconclusive
        // polls. The durable post fence is stable until confirmation.
        ...changedAt(publication.changed_at, job === undefined ? undefined : jobChangedAt(job).updatedAt),
        ...(publication.request_epoch === null ? {} : { requestEpoch: publication.request_epoch }),
        evidenceEpoch: publication.evidence_epoch,
        publicationState: publication.state,
        ...(job === undefined
          ? { cancellable: false }
          : actionFields(
              job,
              publication.state !== "AMBIGUOUS" &&
                publication.state !== "RECONCILING" &&
                publication.state !== "COMPLETED",
            )),
      };
      const ci = ciByKey.get(keyOf(publication.repository_id, publication.pull_request_number));
      const ciChangedAt = (ciObservation: DashboardQueuedCard["ciObservation"]) =>
        changedAt(identity.updatedAt, ciObservation === undefined ? undefined : ci?.changed_at);
      if (terminal && publication.state === "PENDING") return inactiveCard(job!, requestedAt);
      if (publication.state === "PENDING" && live)
        return {
          kind: "RUNNING",
          lane: "In progress",
          tag: "IN PROGRESS",
          copy: "Review is running.",
          ...identity,
          claimEpoch: publication.evidence_epoch,
        };
      if (publication.state === "DEFERRED") {
        const retryNotBefore = publication.retry_not_before ?? job?.retry_not_before;
        const waitingForCi = job?.completion_code === "ci_running";
        if (waitingForCi) {
          const ciObservation = currentCiObservationForJob(job, ci);
          const gate: DashboardQueuedCard["gate"] = {
            kind: "CI_RUNNING",
            tag: "CI RUNNING",
            copy: "Waiting for CI checks to finish.",
            ...(retryNotBefore === null || retryNotBefore === undefined ? {} : { retryNotBefore }),
          };
          return {
            kind: "QUEUED",
            lane: "Queued",
            gate,
            ...(ciObservation === undefined ? {} : { ciObservation }),
            tag: gate.tag,
            copy: gate.copy,
            ...(gate.retryNotBefore === undefined ? {} : { retryNotBefore: gate.retryNotBefore }),
            ...identity,
            ...ciChangedAt(ciObservation),
          };
        }
        return {
          kind: "PUBLICATION_RETRYING",
          lane: "In progress",
          tag: "PUBLICATION RETRY",
          copy: "Publication retry is deferred.",
          ...(retryNotBefore === null || retryNotBefore === undefined ? {} : { retryNotBefore }),
          ...identity,
        };
      }
      if (publication.state === "AMBIGUOUS" || publication.state === "RECONCILING") {
        return {
          kind: "PUBLICATION_RECONCILING",
          lane: "In progress",
          tag: "PUBLICATION RECONCILIATION",
          copy: "Publication requires reconciliation.",
          ...identity,
        };
      }
      const ciObservation =
        job?.request_authority === "manual"
          ? undefined
          : currentCiObservationForJob(job, ci, {
              headSha: publication.head_sha,
              requirePassedCi: publication.current_require_passed_ci === 1,
              reviewConfigId: publication.current_review_config_id,
              policyDigest: publication.current_policy_digest,
            });
      return {
        kind: "QUEUED",
        lane: "Queued",
        gate: { kind: "NONE", tag: "QUEUED", copy: "Queued for review." },
        ...(manualPolicyIsCurrent(job) ? { ciBypass: true } : {}),
        ...(ciObservation === undefined ? {} : { ciObservation }),
        tag: "QUEUED",
        copy: "Queued for review.",
        ...identity,
        ...ciChangedAt(ciObservation),
      };
    };
    const reviewStateFromVerdict = (verdict: Verdict | undefined | null): CompletedReviewState =>
      verdict === "APPROVED" ? "APPROVED" : verdict === "CHANGES_REQUESTED" ? "CHANGES_REQUESTED" : "COMMENTED";
    const publicationCompletionSource = (
      _publication: DashboardPublicationRow,
    ): import("./repository-types.js").DashboardCompletionSource => "LOCAL_VERIFIED";
    const localCompletedCard = (job: DashboardCardJobRow, requestedAt?: string): DashboardCard | undefined => {
      const observedHead = observedHeads.get(keyOf(job.repository_id, job.pull_request_number));
      if (observedHead !== undefined && !sameHead(observedHead, job.head_sha)) return undefined;
      const actionVerdict =
        job.completed_action_key === null ? undefined : publicationVerdictFromAction(job.completed_action_key);
      const verdict = job.completed_verdict ?? actionVerdict;
      if (verdict === null || verdict === undefined || verdict === "OWNER_CONFIRMATION_REQUIRED") return undefined;
      const source =
        job.completed_action_key !== null ||
        job.completion_code === "publication_reconciled" ||
        job.completed_publication_code === "publication_reconciled"
          ? ("LOCAL_VERIFIED" as const)
          : ("LOCAL_PROVISIONAL" as const);
      return completedCard(
        {
          repositoryId: job.repository_id,
          pullRequestNumber: job.pull_request_number,
          pullRequestUrl: urlOf(job.repository_id, job.pull_request_number, job.owner, job.name, job.github_host),
          headSha: job.head_sha,
          reviewState: reviewStateFromVerdict(verdict),
          submittedAt: job.completed_submitted_at ?? job.finished_at ?? job.requested_at,
          completionSource: source,
          ...jobChangedAt(job),
        },
        requestedAt,
      );
    };
    const requestedCard = (request: DashboardRequestRow, ci: DashboardCurrentCiRow | undefined): DashboardCard => {
      const currentPolicyCi =
        ci !== undefined &&
        sameHead(ci.head_sha, request.head_sha) &&
        ciPolicyMatchesCurrent(ci, request.review_config_id, request.policy_digest);
      const base = {
        repositoryId: request.repository_id,
        pullRequestNumber: request.pull_request_number,
        pullRequestUrl: urlOf(
          request.repository_id,
          request.pull_request_number,
          request.owner,
          request.name,
          request.github_host,
        ),
        headSha: request.head_sha,
        ...(request.requested_at === null ? {} : { requestedAt: request.requested_at }),
        ...requestChangedAt(request, ci),
        ...(request.request_epoch === null ? {} : { requestEpoch: request.request_epoch }),
        cancellable: false,
      };
      if (
        request.require_passed_ci === 1 &&
        currentPolicyCi &&
        ci !== undefined &&
        ci.status !== "PASSED" &&
        ci.status !== "PENDING" &&
        ci.running === 0
      )
        return {
          ...base,
          kind: "CI_BLOCKED",
          lane: "Queued",
          tag: "CI BLOCKED",
          copy: "CI checks are not authorized for review.",
          ciStatus: ci.status,
        };
      if (currentPolicyCi && ci !== undefined && ci.status === "PENDING")
        return {
          ...base,
          kind: "REQUESTED_AWAITING_CI",
          lane: "Queued",
          tag: "REVIEW REQUESTED",
          copy: "Review requested · awaiting CI observation.",
          ciRunning: true,
          ciStatus: ci.status,
        };
      if (currentPolicyCi && ci !== undefined)
        return {
          ...base,
          kind: "REQUESTED_AWAITING_ADMISSION",
          lane: "Queued",
          tag: "CI OBSERVED",
          copy: "CI observed · awaiting admission.",
          ciRunning: ci.running === 1,
          ciStatus: ci.status,
        };
      return {
        ...base,
        kind: "REQUESTED_AWAITING_CI",
        lane: "Queued",
        tag: "REVIEW REQUESTED",
        copy: "Review requested · awaiting CI observation.",
        ciRunning: false,
      };
    };

    // Operator stop is PR-scoped and outranks every later open-PR head, CI,
    // policy, publication, or remote-completion observation until explicit
    // retry. A closed or merged PR is terminal and has no actionable retry.
    for (const stop of activeStops) {
      const key = keyOf(stop.repositoryId, stop.pullRequestNumber);
      if (terminalPullRequestKeys.has(key)) continue;
      const job = jobs.find((candidate) => candidate.id === stop.jobId);
      if (job === undefined) continue;
      const request = requestByKey.get(key);
      const requestedAt =
        request !== undefined && sameHead(request.head_sha, job.head_sha)
          ? (request.requested_at ?? undefined)
          : undefined;
      cards.set(key, {
        ...inactiveCard(job, requestedAt, true),
        ...changedAt(stop.observedAt),
        stopToken: stop.stopToken,
      });
    }

    // A currently owned claim is the strongest dashboard authority.  Populate
    // these cards before request, publication, completion, or terminal evidence
    // can select a PR-keyed alternative; a live execution remains visible while
    // discovery catches up and the runtime settles any stale observation.
    for (const job of jobs) {
      if (!liveReviewRun(job)) continue;
      const key = keyOf(job.repository_id, job.pull_request_number);
      if (cards.has(key)) continue;
      const request = requestByKey.get(key);
      const requestedAt =
        request !== undefined && sameHead(request.head_sha, job.head_sha)
          ? (request.requested_at ?? undefined)
          : undefined;
      cards.set(key, runningCard(job, requestedAt));
    }

    for (const request of requests) {
      const key = keyOf(request.repository_id, request.pull_request_number);
      if (cards.has(key)) continue;
      if (terminalExactHeadKeys.has(`${key}:${request.head_sha.toLowerCase()}`)) continue;
      const ci = ciByKey.get(key);
      const exactJobs = jobs.filter(
        (job) =>
          job.repository_id === request.repository_id &&
          job.pull_request_number === request.pull_request_number &&
          sameHead(job.head_sha, request.head_sha),
      );
      const currentJobs = exactJobs.filter(
        (job) =>
          request.request_epoch !== null &&
          job.request_epoch === request.request_epoch &&
          request.review_config_id !== null &&
          job.review_config_id === request.review_config_id &&
          (request.policy_digest === null || job.policy_digest === request.policy_digest) &&
          job.observed_description_digest !== null &&
          job.projection_digest !== null &&
          currentDescriptionFor(job)?.observed_description_digest.toLowerCase() ===
            job.observed_description_digest.toLowerCase() &&
          currentDescriptionFor(job)?.projection_digest.toLowerCase() === job.projection_digest.toLowerCase() &&
          ci !== undefined &&
          sameHead(ci.head_sha, request.head_sha),
      );
      const currentJob = currentJobs.length === 1 ? currentJobs[0] : undefined;
      const currentDescription = currentJob === undefined ? undefined : currentDescriptionFor(currentJob);
      const requestedAt = request.requested_at ?? undefined;
      // An operator retry is a manual attempt at the request's exact head under
      // its own, later request epoch. When it ended without publishing, that
      // ending - not "awaiting admission" - is the state of the pull request.
      const endedRetry =
        currentJob !== undefined || request.request_epoch === null
          ? undefined
          : exactJobs
              .filter(
                (job) =>
                  job.request_authority === "manual" &&
                  (job.state === "FAILED" || job.state === "CANCELLED") &&
                  job.request_epoch !== null &&
                  Date.parse(job.request_epoch) >= Date.parse(request.request_epoch!),
              )
              .sort((left, right) => right.requested_at.localeCompare(left.requested_at))[0];
      if (endedRetry !== undefined) {
        cards.set(key, inactiveCard(endedRetry, requestedAt));
        continue;
      }
      const matchingPublications =
        currentJob === undefined
          ? []
          : publicationIntents.filter(
              (candidate) =>
                candidate.repository_id === currentJob.repository_id &&
                candidate.pull_request_number === currentJob.pull_request_number &&
                sameHead(candidate.head_sha, currentJob.head_sha) &&
                candidate.base_sha.toLowerCase() === currentJob.base_sha.toLowerCase() &&
                candidate.review_config_id === currentJob.current_review_config_id &&
                candidate.policy_digest === currentJob.policy_digest &&
                candidate.evidence_epoch === currentJob.evidence_epoch &&
                candidate.request_epoch === currentJob.request_epoch &&
                candidate.ci_fingerprint === ci?.authorization_fingerprint &&
                (candidate.job_id === null
                  ? candidate.owner_job_epoch === null
                  : candidate.job_id === currentJob.id && candidate.owner_job_epoch === currentJob.evidence_epoch) &&
                currentDescription !== undefined &&
                candidate.observed_description_digest.toLowerCase() ===
                  currentDescription.observed_description_digest.toLowerCase() &&
                candidate.projection_digest.toLowerCase() === currentDescription.projection_digest.toLowerCase() &&
                candidate.description_snapshot_key ===
                  makeDescriptionSnapshotKey({
                    repositoryId: candidate.repository_id,
                    pullRequestNumber: candidate.pull_request_number,
                    headSha: candidate.head_sha,
                    baseSha: candidate.base_sha,
                    observedDescriptionDigest: currentDescription.observed_description_digest,
                  }),
            );
      const publication = matchingPublications.length === 1 ? matchingPublications[0] : undefined;
      if (
        publication !== undefined &&
        sameHead(publication.head_sha, request.head_sha) &&
        publication.state === "COMPLETED"
      ) {
        cards.set(
          key,
          completedCard(
            {
              repositoryId: publication.repository_id,
              pullRequestNumber: publication.pull_request_number,
              pullRequestUrl: urlOf(
                publication.repository_id,
                publication.pull_request_number,
                publication.owner,
                publication.name,
                publication.github_host,
              ),
              headSha: publication.head_sha,
              reviewState: reviewStateFromVerdict(publication.verdict),
              submittedAt: publication.completed_at!,
              completionSource: publicationCompletionSource(publication),
            },
            requestedAt,
          ),
        );
        continue;
      }
      if (
        publication !== undefined &&
        sameHead(publication.head_sha, request.head_sha) &&
        publication.state !== "COMPLETED"
      ) {
        cards.set(key, publicationCard(publication, requestedAt));
        continue;
      }
      const exactCompletedJob = currentJob?.state === "COMPLETED" ? currentJob : undefined;
      const exactLocalCompleted =
        exactCompletedJob === undefined ? undefined : localCompletedCard(exactCompletedJob, requestedAt);
      if (exactLocalCompleted !== undefined) {
        cards.set(key, exactLocalCompleted);
        continue;
      }
      if (currentJob !== undefined && (currentJob.state === "QUEUED" || currentJob.state === "RUNNING")) {
        cards.set(key, queuedCard(currentJob, ci, requestedAt));
        continue;
      }
      if (currentJob !== undefined && (currentJob.state === "FAILED" || currentJob.state === "CANCELLED")) {
        if (ci?.running === 1 && sameHead(ci.head_sha, request.head_sha))
          cards.set(key, queuedCard(currentJob, ci, requestedAt));
        else cards.set(key, inactiveCard(currentJob, requestedAt));
        continue;
      }
      if (ci?.running === 1 && sameHead(ci.head_sha, request.head_sha))
        cards.set(key, {
          kind: "QUEUED",
          lane: "Queued",
          gate: { kind: "CI_RUNNING", tag: "CI RUNNING", copy: "Waiting for CI checks to finish." },
          ...(sameHead(ci.head_sha, request.head_sha)
            ? {
                ciObservation: {
                  status: ci.status,
                  running: ci.running === 1,
                  requirePassedCi: request.require_passed_ci === 1,
                  policyCurrent: ciPolicyMatchesCurrent(ci, request.review_config_id, request.policy_digest),
                },
              }
            : {}),
          tag: "CI RUNNING",
          copy: "Waiting for CI checks to finish.",
          repositoryId: request.repository_id,
          pullRequestNumber: request.pull_request_number,
          pullRequestUrl: urlOf(
            request.repository_id,
            request.pull_request_number,
            request.owner,
            request.name,
            request.github_host,
          ),
          headSha: request.head_sha,
          ...(requestedAt === undefined ? {} : { requestedAt }),
          ...requestChangedAt(request, ci),
          ...(request.request_epoch === null ? {} : { requestEpoch: request.request_epoch }),
          cancellable: false,
        });
      else cards.set(key, requestedCard(request, ci));
    }

    // Publication intents/actions and locally completed jobs remain card
    // authorities after request cleanup.  Their identity is still the PR key,
    // so this loop fills the no-request gap without creating a second card.
    for (const publication of publicationByKey.values()) {
      const key = keyOf(publication.repository_id, publication.pull_request_number);
      if (terminalPullRequestKeys.has(key)) continue;
      if (cards.has(key)) continue;
      const observedHead = observedHeads.get(key);
      if (observedHead !== undefined && !sameHead(observedHead, publication.head_sha)) continue;
      const publicationJob =
        publication.job_id === null ? undefined : jobs.find((job) => job.id === publication.job_id);
      if (
        !remoteCompletedKeys.has(key) &&
        publicationJob?.request_authority !== "manual" &&
        Date.parse(publication.completed_at ?? publication.updated_at) < localCompletionCutoff
      )
        continue;
      if (publication.state === "COMPLETED")
        cards.set(
          key,
          completedCard({
            repositoryId: publication.repository_id,
            pullRequestNumber: publication.pull_request_number,
            pullRequestUrl: urlOf(
              publication.repository_id,
              publication.pull_request_number,
              publication.owner,
              publication.name,
              publication.github_host,
            ),
            headSha: publication.head_sha,
            reviewState: reviewStateFromVerdict(publication.verdict),
            submittedAt: publication.completed_at!,
            completionSource: publicationCompletionSource(publication),
          }),
        );
      else cards.set(key, publicationCard(publication));
    }
    for (const job of jobs) {
      const key = keyOf(job.repository_id, job.pull_request_number);
      if (terminalPullRequestKeys.has(key)) continue;
      if (cards.has(key)) continue;
      if (
        job.state === "FAILED" &&
        job.request_authority === "manual" &&
        job.completion_code === "controller_summary_rejected"
      ) {
        cards.set(key, inactiveCard(job));
        continue;
      }
      if (
        !remoteCompletedKeys.has(key) &&
        job.request_authority !== "manual" &&
        Date.parse(job.completed_submitted_at ?? job.finished_at ?? job.requested_at) < localCompletionCutoff
      )
        continue;
      const ci = ciByKey.get(key);
      if (job.request_authority === "manual" && (job.state === "RUNNING" || job.state === "QUEUED")) {
        cards.set(key, queuedCard(job, ci));
        continue;
      }
      const completed = localCompletedCard(job);
      if (completed !== undefined) cards.set(key, completed);
      else if (job.state === "FAILED" && job.request_authority === "manual" && !terminalManualFailureKeys.has(key)) {
        const observedHead = observedHeads.get(key);
        // stale_head invalidates an older remote review, not matching-head
        // manual work. Both head observations below must agree with the job.
        const invalidation = currentSnapshots.find(
          (row) =>
            keyOf(row.repository_id, row.pull_request_number) === key &&
            row.status === "STALE" &&
            row.stale_reason === "new_request",
        );
        const latestJob = jobs.find(
          (candidate) => keyOf(candidate.repository_id, candidate.pull_request_number) === key,
        );
        const remoteReview = completedReviews.some(
          (review) => keyOf(review.repositoryId, review.pullRequestNumber) === key,
        );
        if (
          latestJob?.id === job.id &&
          (invalidation === undefined || Date.parse(job.requested_at) > Date.parse(invalidation.observed_at)) &&
          !remoteReview &&
          (observedHead === undefined || sameHead(observedHead, job.head_sha)) &&
          (ci === undefined || sameHead(ci.head_sha, job.head_sha))
        )
          cards.set(key, inactiveCard(job, job.requested_at));
      }
    }
    for (const review of completedReviews) {
      const key = keyOf(review.repositoryId, review.pullRequestNumber);
      if (terminalPullRequestKeys.has(key)) continue;
      if (!cards.has(key)) cards.set(key, completedCard({ ...review, completionSource: "REMOTE_VERIFIED" }));
    }
    for (const ci of currentCi) {
      const key = keyOf(ci.repository_id, ci.pull_request_number);
      if (cards.has(key) || ci.running !== 1 || !requestByKey.has(key)) continue;
      cards.set(key, {
        kind: "QUEUED",
        lane: "Queued",
        gate: { kind: "CI_RUNNING", tag: "CI RUNNING", copy: "Waiting for CI checks to finish." },
        tag: "CI RUNNING",
        copy: "Waiting for CI checks to finish.",
        repositoryId: ci.repository_id,
        pullRequestNumber: ci.pull_request_number,
        pullRequestUrl: urlOf(ci.repository_id, ci.pull_request_number),
        headSha: ci.head_sha,
        ...changedAt(ci.changed_at),
        cancellable: false,
      });
    }
    // Local completion is the continuity authority until remote evidence is
    // available. A current remote completion replaces historical local verdicts
    // even on another head; a PR-keyed local card must not mask the new head.
    // Preserve newer requests and unrelated live work.
    for (const review of completedReviews) {
      if (review.tag === MERGED_WITHOUT_FIX_TAG) continue;
      const key = keyOf(review.repositoryId, review.pullRequestNumber);
      if (activeStops.some((stop) => keyOf(stop.repositoryId, stop.pullRequestNumber) === key)) continue;
      const current = cards.get(key);
      if (current === undefined) continue;
      const request = requestByKey.get(key);
      if (request !== undefined) continue;
      if (
        current.kind === "COMPLETED" &&
        current.completionSource !== "LOCAL_PROVISIONAL" &&
        current.completionSource !== "LOCAL_VERIFIED"
      )
        continue;
      // A durable execution request outranks a rediscovered completion.  Keep
      // orphan publication cards replaceable so a matching remote verdict can
      // still settle work which no longer has a job owner.
      if (current.kind === "RUNNING" || (current.kind === "QUEUED" && current.jobId !== undefined)) continue;
      if (current.kind !== "COMPLETED" && !sameHead(current.headSha, review.headSha)) continue;
      cards.set(key, completedCard({ ...review, completionSource: "REMOTE_VERIFIED" }));
    }
    const completedDismissals = this.database.sqlite
      .query<
        {
          repository_id: string;
          pull_request_number: number;
          head_sha: string;
          submitted_at: string;
          request_epoch: string;
        },
        []
      >(
        "SELECT repository_id, pull_request_number, head_sha, submitted_at, request_epoch FROM completed_review_card_dismissals",
      )
      .all();
    const dismissedStops = new Set(
      this.database.sqlite
        .query<{ stop_token: string }, [string]>(
          "SELECT json_extract(detail_json, '$.stopToken') AS stop_token FROM audit_log WHERE event_type = ? AND json_valid(detail_json) = 1",
        )
        .all(STOPPED_CARD_DISMISSED_EVENT)
        .map((row) => row.stop_token),
    );
    return [...cards.values()]
      .filter((card) => {
        if (card.kind === "INACTIVE" && card.tag === "STOPPED") {
          const stop = activeStops.find((candidate) => candidate.jobId === card.jobId);
          if (stop !== undefined && dismissedStops.has(stop.stopToken)) return false;
        }
        if (card.kind !== "COMPLETED") return true;
        const dismissal = completedDismissals.find(
          (candidate) =>
            candidate.repository_id === card.repositoryId &&
            candidate.pull_request_number === card.pullRequestNumber &&
            sameHead(candidate.head_sha, card.headSha) &&
            candidate.submitted_at === card.submittedAt,
        );
        if (dismissal === undefined) return true;
        const request = requestByKey.get(keyOf(card.repositoryId, card.pullRequestNumber));
        return (
          request !== undefined && request.request_epoch !== null && request.request_epoch !== dismissal.request_epoch
        );
      })
      .map((card) => {
        const authorLogin = authorByKey.get(keyOf(card.repositoryId, card.pullRequestNumber));
        const repository = repositoryById.get(card.repositoryId);
        const repositoryLabel =
          repository !== undefined &&
          isGitHubRepositoryOwner(repository.owner) &&
          isGitHubRepositoryName(repository.name)
            ? `${repository.owner}/${repository.name}`
            : undefined;
        return {
          ...card,
          ...(authorLogin === undefined ? {} : { authorLogin }),
          ...(repositoryLabel === undefined ? {} : { repositoryLabel }),
        };
      });
  }

  /** Actual durable attempts, independent of controller sessions and mutable review snapshots. */
  dashboardReviewExecutions(): readonly DashboardReviewExecution[] {
    const rows = this.database.sqlite
      .query<DashboardReviewExecutionRow, [string]>(`SELECT runs.job_id, jobs.repository_id,
        jobs.pull_request_number, repositories.owner, repositories.name, repositories.github_host,
        jobs.head_sha, runs.attempt, runs.state, runs.started_at, runs.finished_at,
        runs.outcome_kind, runs.outcome_code, runs.error, runs.detail_json,
        CASE WHEN runs.state = 'RUNNING' AND jobs.state = 'RUNNING'
          AND runs.id = jobs.claim_token AND runs.evidence_epoch = jobs.evidence_epoch
          AND runs.request_epoch IS jobs.request_epoch AND runs.ci_fingerprint IS jobs.ci_fingerprint
          AND jobs.lease_expires_at > ? THEN 1 ELSE 0 END AS cancellable
      FROM review_runs AS runs
      JOIN review_jobs AS jobs ON jobs.id = runs.job_id
      JOIN repositories ON repositories.id = jobs.repository_id
      ORDER BY CASE runs.state WHEN 'RUNNING' THEN 0 ELSE 1 END,
        runs.started_at DESC, runs.job_id, runs.attempt DESC
      LIMIT ${DASHBOARD_JOB_LIMIT}`)
      .all(now());
    return rows.map((row) => {
      const pullRequestUrl = `https://${row.github_host ?? "github.com"}/${row.owner}/${row.name}/pull/${row.pull_request_number}`;
      const detail = detailRecord(parsedDetail(row.detail_json));
      const result = dashboardExecutionResult(row, pullRequestUrl, detail);
      const admittedHeadSha = detail?.admittedHeadSha;
      return {
        jobId: row.job_id,
        repositoryId: row.repository_id,
        pullRequestNumber: row.pull_request_number,
        pullRequestUrl,
        headSha:
          typeof admittedHeadSha === "string" && reviewDescriptionCommitPattern.test(admittedHeadSha)
            ? admittedHeadSha
            : row.head_sha,
        attempt: row.attempt,
        state: row.state,
        startedAt: row.started_at,
        ...(row.finished_at === null ? {} : { finishedAt: row.finished_at }),
        cancellable: row.cancellable === 1,
        ...dashboardExecutionDiagnosis(row),
        ...(result === undefined ? {} : { result, summary: "Review submitted to GitHub." }),
      };
    });
  }

  /**
   * A deliberately bounded, read-only dashboard projection. It excludes claim
   * tokens and controller internals so status cannot expose execution authority.
   */
  dashboardStatus(defaultConcurrency = 3): DashboardStatus {
    if (!Number.isSafeInteger(defaultConcurrency) || defaultConcurrency < 0)
      throw new TypeError("default dashboard concurrency must be a nonnegative safe integer");
    const target = this.getDashboardConcurrencyTarget() ?? defaultConcurrency;
    const rows = this.database.sqlite
      .query<
        DashboardJobRow,
        []
      >(`SELECT review_jobs.id, review_jobs.repository_id, review_jobs.pull_request_number, repositories.owner, repositories.name, repositories.github_host, review_jobs.head_sha, review_jobs.base_sha, review_jobs.state, review_jobs.priority, review_jobs.requested_at, review_jobs.started_at, review_jobs.finished_at, review_jobs.error, review_jobs.completion_code, review_jobs.retry_not_before,
      (SELECT CASE WHEN actions.state = 'CONFIRMED' THEN 'COMPLETED' WHEN actions.state IN ('POST_FENCED','AMBIGUOUS') THEN 'AMBIGUOUS' WHEN actions.state = 'RECONCILING' THEN 'RECONCILING' WHEN intents.state = 'DEFERRED' THEN 'DEFERRED' ELSE 'PENDING' END FROM action_reservations actions JOIN review_publication_intents intents ON intents.id = actions.publication_intent_id WHERE actions.owner_job_id = review_jobs.id AND actions.owner_job_epoch IS review_jobs.evidence_epoch ORDER BY actions.updated_at DESC LIMIT 1) AS publication_state,
      EXISTS (SELECT 1 FROM action_reservations actions WHERE actions.owner_job_id = review_jobs.id AND actions.owner_job_epoch IS review_jobs.evidence_epoch AND actions.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED','ABSENT')) AS publication_fenced
      FROM review_jobs JOIN repositories ON repositories.id = review_jobs.repository_id
      WHERE review_jobs.state IN ('RUNNING', 'QUEUED')
      ORDER BY CASE review_jobs.state WHEN 'RUNNING' THEN 0 WHEN 'QUEUED' THEN 1 ELSE 2 END, review_jobs.priority DESC, review_jobs.requested_at, review_jobs.rowid, review_jobs.id
      LIMIT ${DASHBOARD_JOB_LIMIT}`)
      .all();
    const inactive = this.database.sqlite
      .query<DashboardJobRow, [string]>(`WITH current_completed_snapshots AS (
        SELECT repository_id, pull_request_number, MAX(rowid) AS rowid
        FROM completed_review_snapshots
        GROUP BY repository_id, pull_request_number
      ), newer_active_jobs AS (
        SELECT repository_id, pull_request_number, MAX(rowid) AS rowid
        FROM review_jobs
        WHERE state IN ('QUEUED', 'RUNNING', 'COMPLETED')
        GROUP BY repository_id, pull_request_number
      )
      SELECT review_jobs.id, review_jobs.repository_id, review_jobs.pull_request_number, repositories.owner, repositories.name, repositories.github_host, review_jobs.head_sha, review_jobs.base_sha, review_jobs.state, review_jobs.priority, review_jobs.requested_at, review_jobs.started_at, review_jobs.finished_at, review_jobs.error, review_jobs.completion_code, review_jobs.retry_not_before,
      (SELECT CASE WHEN actions.state = 'CONFIRMED' THEN 'COMPLETED' WHEN actions.state IN ('POST_FENCED','AMBIGUOUS') THEN 'AMBIGUOUS' WHEN actions.state = 'RECONCILING' THEN 'RECONCILING' WHEN intents.state = 'DEFERRED' THEN 'DEFERRED' ELSE 'PENDING' END FROM action_reservations actions JOIN review_publication_intents intents ON intents.id = actions.publication_intent_id WHERE actions.owner_job_id = review_jobs.id AND actions.owner_job_epoch IS review_jobs.evidence_epoch ORDER BY actions.updated_at DESC LIMIT 1) AS publication_state,
      EXISTS (SELECT 1 FROM action_reservations actions WHERE actions.owner_job_id = review_jobs.id AND actions.owner_job_epoch IS review_jobs.evidence_epoch AND actions.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED','ABSENT')) AS publication_fenced
      FROM review_jobs JOIN repositories ON repositories.id = review_jobs.repository_id
      WHERE review_jobs.state IN ('FAILED', 'CANCELLED')
      AND (review_jobs.state = 'FAILED' OR review_jobs.completion_code IN ('request_not_active', 'review_request_removed', 'publication_prepost_transient', 'publication_ambiguous', 'publication_duplicate_active', 'publication_reconciliation', 'publication_retry_exhausted', 'self_review_unpublishable', 'publication_reconciled', 'legacy_publication_unprovable', 'head_changed', 'base_changed', 'description_changed', 'review_config_changed', 'controller_policy_changed', 'ci_running', 'ci_not_authorized') OR (review_jobs.state = 'CANCELLED' AND (review_jobs.error IN ('cancelled_by_dashboard', 'cancelled_by_chat') OR (review_jobs.error = ? AND review_jobs.completion_code IS NULL))))
      AND (review_jobs.completion_code IS NULL OR review_jobs.completion_code <> 'request_not_active' OR EXISTS (
        SELECT 1 FROM review_requests AS active_request
        WHERE active_request.repository_id = review_jobs.repository_id
          AND active_request.pull_request_number = review_jobs.pull_request_number
          AND active_request.head_sha = review_jobs.head_sha
          AND active_request.cleared_at IS NULL
      ))
      AND NOT EXISTS (
        SELECT 1
        FROM current_completed_snapshots
        JOIN completed_review_snapshots AS snapshot ON snapshot.rowid = current_completed_snapshots.rowid
        WHERE current_completed_snapshots.repository_id = review_jobs.repository_id
          AND current_completed_snapshots.pull_request_number = review_jobs.pull_request_number
          AND snapshot.status IN ('STALE', 'MERGED', 'RESOLVED')
      )
      AND NOT EXISTS (
        SELECT 1 FROM newer_active_jobs
        WHERE newer_active_jobs.repository_id = review_jobs.repository_id
          AND newer_active_jobs.pull_request_number = review_jobs.pull_request_number
          AND newer_active_jobs.rowid > review_jobs.rowid
      )
      ORDER BY review_jobs.finished_at DESC, review_jobs.rowid DESC, review_jobs.id
      LIMIT ${DASHBOARD_STOPPED_JOB_LIMIT}`)
      .all(LEGACY_PUBLICATION_STALE_ERROR);
    const jobListStops = this.activeOperatorStops();
    const mapDashboardJob = (row: DashboardJobRow, cancellable: boolean) => ({
      id: row.id,
      repositoryId: row.repository_id,
      pullRequestNumber: row.pull_request_number,
      pullRequestUrl: `https://${row.github_host ?? "github.com"}/${row.owner}/${row.name}/pull/${row.pull_request_number}`,
      headSha: row.head_sha,
      baseSha: row.base_sha,
      state: row.state,
      priority: row.priority,
      requestedAt: row.requested_at,
      ...(row.started_at === null ? {} : { startedAt: row.started_at }),
      ...(row.finished_at === null ? {} : { finishedAt: row.finished_at }),
      ...(row.error === null ? {} : { error: row.error.slice(0, TERMINAL_ERROR_LIMIT) }),
      ...(row.completion_code === null ? {} : { completionCode: row.completion_code }),
      ...(row.retry_not_before === null ? {} : { retryNotBefore: row.retry_not_before }),
      ...(row.publication_state === null ? {} : { publicationState: row.publication_state }),
      cancellable,
      ...(row.state !== "RUNNING" &&
      row.state !== "COMPLETED" &&
      this.operatorRetryDisposition(row.id, jobListStops).outcome === "retryable"
        ? { retryable: true }
        : {}),
    });
    const rawJobs = rows.map((row) => mapDashboardJob(row, true));
    const exactRequestedInactive = this.database.sqlite
      .query<
        DashboardJobRow,
        [string]
      >(`SELECT review_jobs.id, review_jobs.repository_id, review_jobs.pull_request_number, repositories.owner, repositories.name, repositories.github_host, review_jobs.head_sha, review_jobs.base_sha, review_jobs.state, review_jobs.priority, review_jobs.requested_at, review_jobs.started_at, review_jobs.finished_at, review_jobs.error, review_jobs.completion_code, review_jobs.retry_not_before,
      (SELECT CASE WHEN actions.state = 'CONFIRMED' THEN 'COMPLETED' WHEN actions.state IN ('POST_FENCED','AMBIGUOUS') THEN 'AMBIGUOUS' WHEN actions.state = 'RECONCILING' THEN 'RECONCILING' WHEN intents.state = 'DEFERRED' THEN 'DEFERRED' ELSE 'PENDING' END FROM action_reservations actions JOIN review_publication_intents intents ON intents.id = actions.publication_intent_id WHERE actions.owner_job_id = review_jobs.id AND actions.owner_job_epoch IS review_jobs.evidence_epoch ORDER BY actions.updated_at DESC LIMIT 1) AS publication_state,
      EXISTS (SELECT 1 FROM action_reservations actions WHERE actions.owner_job_id = review_jobs.id AND actions.owner_job_epoch IS review_jobs.evidence_epoch AND actions.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED','ABSENT')) AS publication_fenced
      FROM review_jobs JOIN repositories ON repositories.id = review_jobs.repository_id
      JOIN review_requests ON review_requests.repository_id = review_jobs.repository_id AND review_requests.pull_request_number = review_jobs.pull_request_number AND review_requests.head_sha = review_jobs.head_sha
      WHERE review_requests.cleared_at IS NULL AND review_jobs.state IN ('FAILED', 'CANCELLED')
      AND (review_jobs.state = 'FAILED' OR review_jobs.completion_code IN ('request_not_active', 'review_request_removed', 'publication_prepost_transient', 'publication_ambiguous', 'publication_duplicate_active', 'publication_reconciliation', 'publication_retry_exhausted', 'self_review_unpublishable', 'publication_reconciled', 'legacy_publication_unprovable', 'head_changed', 'base_changed', 'description_changed', 'review_config_changed', 'controller_policy_changed', 'ci_running', 'ci_not_authorized') OR (review_jobs.state = 'CANCELLED' AND (review_jobs.error IN ('cancelled_by_dashboard', 'cancelled_by_chat') OR (review_jobs.error = ? AND review_jobs.completion_code IS NULL))))
      ORDER BY review_jobs.finished_at DESC, review_jobs.rowid DESC, review_jobs.id
      LIMIT ${DASHBOARD_STOPPED_JOB_LIMIT}`)
      .all(LEGACY_PUBLICATION_STALE_ERROR);
    const rawInactive = inactive
      .map((row) => mapDashboardJob(row, false))
      .concat(exactRequestedInactive.map((row) => mapDashboardJob(row, false)))
      .filter((job, index, all) => all.findIndex((candidate) => candidate.id === job.id) === index);
    const rawWaitingForCi = this.database.sqlite
      .query<
        {
          repository_id: string;
          pull_request_number: number;
          owner: string;
          name: string;
          github_host: string | null;
          head_sha: string;
          status: "PENDING" | "FAILED";
        },
        []
      >(`SELECT ci.repository_id, ci.pull_request_number, repositories.owner, repositories.name, repositories.github_host, ci.head_sha, ci.status
      FROM (
        SELECT repository_id, pull_request_number, MAX(rowid) AS rowid
        FROM ci_snapshots
        GROUP BY repository_id, pull_request_number
      ) AS current_ci_snapshots
      JOIN ci_snapshots AS ci ON ci.rowid = current_ci_snapshots.rowid
      JOIN repositories ON repositories.id = ci.repository_id
      WHERE ci.running = 1 AND ci.status IN ('PENDING', 'FAILED')
      AND NOT EXISTS (SELECT 1 FROM review_jobs job WHERE job.repository_id = ci.repository_id AND job.pull_request_number = ci.pull_request_number AND job.head_sha = ci.head_sha AND job.state IN ('RUNNING', 'QUEUED'))
      ORDER BY ci.rowid DESC LIMIT ${DASHBOARD_JOB_LIMIT}`)
      .all()
      .map((row) => ({
        repositoryId: row.repository_id,
        pullRequestNumber: row.pull_request_number,
        pullRequestUrl: `https://${row.github_host ?? "github.com"}/${row.owner}/${row.name}/pull/${row.pull_request_number}`,
        headSha: row.head_sha,
        status: row.status,
      }));
    const rawCompletedReviews = this.database.sqlite
      .query<
        {
          repository_id: string;
          pull_request_number: number;
          owner: string;
          name: string;
          github_host: string | null;
          head_sha: string;
          status: "RESOLVED" | "MERGED";
          review_state: CompletedReviewState;
          submitted_at: string;
          dismissed: number;
        },
        []
      >(`SELECT current.repository_id, current.pull_request_number, repositories.owner, repositories.name, repositories.github_host, current.head_sha, current.status, current.review_state, current.submitted_at,
      EXISTS (
        SELECT 1 FROM completed_review_card_dismissals AS dismissed
        WHERE dismissed.repository_id = current.repository_id
          AND dismissed.pull_request_number = current.pull_request_number
          AND dismissed.head_sha = current.head_sha
          AND dismissed.submitted_at = current.submitted_at
          AND NOT EXISTS (
            SELECT 1 FROM review_requests AS newer_request
            WHERE newer_request.repository_id = dismissed.repository_id
              AND newer_request.pull_request_number = dismissed.pull_request_number
              AND COALESCE(newer_request.request_epoch, newer_request.requested_at, newer_request.observed_at) > dismissed.request_epoch
          )
      ) AS dismissed
      FROM completed_review_snapshots AS current
      JOIN repositories ON repositories.id = current.repository_id
      WHERE current.status IN ('RESOLVED', 'MERGED')
      AND current.review_state IS NOT NULL AND current.submitted_at IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM completed_review_snapshots AS newer
        WHERE newer.repository_id = current.repository_id AND newer.pull_request_number = current.pull_request_number
          AND newer.rowid > current.rowid
          AND (lower(newer.head_sha) <> lower(current.head_sha) OR newer.status IN ('RESOLVED', 'MERGED') OR (newer.status = 'STALE' AND newer.stale_reason IN ('closed', 'merged', 'merged_with_fix', 'dismissed', 'new_request', 'stale_head')))
      )
      AND NOT EXISTS (
        SELECT 1 FROM merged_review_dismissals AS dismissed
        WHERE dismissed.repository_id = current.repository_id
          AND dismissed.pull_request_number = current.pull_request_number
          AND current.status = 'MERGED'
          AND dismissed.head_sha = current.head_sha
          AND dismissed.submitted_at = current.submitted_at
      )
      ORDER BY current.rowid DESC
      LIMIT ${DASHBOARD_JOB_LIMIT}`)
      .all()
      .map((row) => ({
        repositoryId: row.repository_id,
        pullRequestNumber: row.pull_request_number,
        pullRequestUrl: `https://${row.github_host ?? "github.com"}/${row.owner}/${row.name}/pull/${row.pull_request_number}`,
        headSha: row.head_sha,
        reviewState: row.review_state,
        submittedAt: row.submitted_at,
        dismissed: row.dismissed === 1,
        ...(row.status === "MERGED" ? { tag: MERGED_WITHOUT_FIX_TAG } : {}),
      }));

    // A current request owns one dashboard identity. Select exact-head evidence
    // once for cards; legacy feeds remain available to internal callers.
    const requestedRows = this.database.sqlite
      .query<
        DashboardRequestRow,
        []
      >(`SELECT requests.repository_id, requests.pull_request_number, requests.head_sha, requests.requested_at, requests.request_epoch, requests.observed_at, requests.source,
      repositories.owner, repositories.name, repositories.github_host, repositories.require_passed_ci, repositories.review_config_id, repositories.policy_digest,
      (SELECT snapshots.status FROM ci_snapshots AS snapshots WHERE snapshots.repository_id = requests.repository_id AND snapshots.pull_request_number = requests.pull_request_number AND snapshots.head_sha = requests.head_sha ORDER BY snapshots.rowid DESC LIMIT 1) AS ci_status,
      (SELECT snapshots.running FROM ci_snapshots AS snapshots WHERE snapshots.repository_id = requests.repository_id AND snapshots.pull_request_number = requests.pull_request_number AND snapshots.head_sha = requests.head_sha ORDER BY snapshots.rowid DESC LIMIT 1) AS ci_running
      FROM review_requests AS requests JOIN repositories ON repositories.id = requests.repository_id
      WHERE requests.cleared_at IS NULL ORDER BY requests.observed_at DESC, requests.repository_id, requests.pull_request_number
      LIMIT ${DASHBOARD_JOB_LIMIT}`)
      .all();
    const terminalPullRequestKeys = new Set(
      this.database.sqlite
        .query<
          { repository_id: string; pull_request_number: number; head_sha: string },
          []
        >(`WITH current_completed_snapshots AS (
        SELECT repository_id, pull_request_number, MAX(rowid) AS rowid
        FROM completed_review_snapshots
        GROUP BY repository_id, pull_request_number
      )
      SELECT current.repository_id, current.pull_request_number, current.head_sha
      FROM current_completed_snapshots
      JOIN completed_review_snapshots AS current ON current.rowid = current_completed_snapshots.rowid
      WHERE current.status = 'STALE'
      AND current.stale_reason IN ('closed', 'merged', 'merged_with_fix')
      `)
        .all()
        .map((row) => `${row.repository_id}:${row.pull_request_number}:${row.head_sha.toLowerCase()}`),
    );
    // Select the authoritative card before applying dismissal. Otherwise closing
    // a current review can resurrect an older local verdict on another head.
    const cards = this.dashboardCards(
      requestedRows,
      rawCompletedReviews.map(({ dismissed: _dismissed, ...review }) => review),
      terminalPullRequestKeys,
    );
    const active = cards.filter((card) => card.kind === "RUNNING").length;
    const cardByKey = new Map(cards.map((card) => [`${card.repositoryId}:${card.pullRequestNumber}`, card]));
    const jobs = [...new Map([...rawJobs, ...rawInactive].map((job) => [job.id, job] as const)).values()];
    const waitingForCi = rawWaitingForCi;
    const completedReviews = rawCompletedReviews
      .filter((review) => !review.dismissed)
      .map(({ dismissed: _dismissed, ...review }) => review);
    const requested = requestedRows
      .filter((row) => {
        const card = cardByKey.get(`${row.repository_id}:${row.pull_request_number}`);
        return (
          card?.kind === "REQUESTED_AWAITING_CI" ||
          card?.kind === "REQUESTED_AWAITING_ADMISSION" ||
          card?.kind === "CI_BLOCKED"
        );
      })
      .map((row): import("./repository-types.js").DashboardRequestedReview => ({
        repositoryId: row.repository_id,
        pullRequestNumber: row.pull_request_number,
        pullRequestUrl: `https://${row.github_host ?? "github.com"}/${row.owner}/${row.name}/pull/${row.pull_request_number}`,
        headSha: row.head_sha,
        ...(row.requested_at === null ? {} : { requestedAt: row.requested_at }),
        ...(row.request_epoch === null ? {} : { requestEpoch: row.request_epoch }),
        source: row.source,
        ...(row.ci_status === null
          ? {}
          : {
              ciStatus: row.ci_status,
              ciDisposition:
                row.ci_running === 1 || row.ci_status === "PENDING"
                  ? ("awaiting_ci" as const)
                  : ("awaiting_admission" as const),
            }),
      }));
    return {
      cards,
      jobs,
      waitingForCi,
      completedReviews,
      requested,
      queueDepth: this.queuedReviewDepth(),
      concurrency: { target, active },
    };
  }

  /** Read-only authority for the dashboard retry control. */
  private retryableFailedJobFromRow(row: {
    id: string;
    repository_id: string;
    pull_request_number: number;
    head_sha: string;
    base_sha: string;
    review_config_id: string;
    priority: number;
    error: string | null;
    completion_code: string | null;
    evidence_epoch?: string | null;
    request_epoch?: string | null;
    ci_fingerprint?: string | null;
    policy_digest?: string | null;
    observed_description_digest?: string | null;
    projection_digest?: string | null;
    publication_fenced: number;
  }): RetryableFailedJob {
    return {
      id: row.id,
      repositoryId: row.repository_id,
      pullRequestNumber: row.pull_request_number,
      headSha: row.head_sha,
      baseSha: row.base_sha,
      reviewConfigId: row.review_config_id,
      priority: row.priority,
      ...(row.error === null ? {} : { error: row.error }),
      ...(row.completion_code === null ? {} : { completionCode: row.completion_code }),
      ...(row.evidence_epoch === null || row.evidence_epoch === undefined ? {} : { evidenceEpoch: row.evidence_epoch }),
      ...(row.request_epoch === null || row.request_epoch === undefined ? {} : { requestEpoch: row.request_epoch }),
      ...(row.ci_fingerprint === null || row.ci_fingerprint === undefined ? {} : { ciFingerprint: row.ci_fingerprint }),
      ...(row.policy_digest === null || row.policy_digest === undefined ? {} : { policyDigest: row.policy_digest }),
      ...(row.observed_description_digest === null || row.observed_description_digest === undefined
        ? {}
        : { observedDescriptionDigest: row.observed_description_digest.toLowerCase() }),
      ...(row.projection_digest === null || row.projection_digest === undefined
        ? {}
        : { projectionDigest: row.projection_digest.toLowerCase() }),
      publicationFenced: row.publication_fenced === 1,
    };
  }

  getRetryableFailedJob(jobId: string): RetryableFailedJob | undefined {
    const row = this.database.sqlite
      .query<
        {
          id: string;
          repository_id: string;
          pull_request_number: number;
          head_sha: string;
          base_sha: string;
          review_config_id: string;
          priority: number;
          error: string | null;
          completion_code: string | null;
          evidence_epoch: string | null;
          request_epoch: string | null;
          ci_fingerprint: string | null;
          policy_digest: string | null;
          observed_description_digest: string | null;
          projection_digest: string | null;
          publication_fenced: number;
        },
        [string]
      >(`SELECT jobs.id, jobs.repository_id, jobs.pull_request_number, jobs.head_sha, jobs.base_sha, jobs.review_config_id, jobs.priority, jobs.error, jobs.completion_code, jobs.evidence_epoch, jobs.request_epoch, jobs.ci_fingerprint, jobs.policy_digest, jobs.observed_description_digest, jobs.projection_digest,
      EXISTS (SELECT 1 FROM action_reservations actions WHERE actions.owner_job_id = jobs.id AND actions.owner_job_epoch IS jobs.evidence_epoch AND actions.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED','ABSENT')) AS publication_fenced
      FROM review_jobs jobs WHERE jobs.id = ? AND jobs.state = 'FAILED'`)
      .get(jobId);
    if (row === null || row === undefined) return undefined;
    return this.retryableFailedJobFromRow(row);
  }

  /** Requeues only a currently failed, uncommitted job; claims remain queue-owned. */
  retryFailedReviewJob(jobId: string, ciSnapshotId: string, priority: number, baseSha?: string): RetryReviewOutcome {
    if (!Number.isSafeInteger(priority) || priority < -100 || priority > 100)
      throw new TypeError("review priority must be an integer between -100 and 100");
    return this.database.transaction(() => {
      const current = this.database.sqlite
        .query<
          {
            repository_id: string;
            pull_request_number: number;
            state: JobState;
            evidence_epoch: string | null;
            completion_code: string | null;
            observed_description_digest: string | null;
            projection_digest: string | null;
          },
          [string]
        >(
          "SELECT repository_id, pull_request_number, state, evidence_epoch, completion_code, observed_description_digest, projection_digest FROM review_jobs WHERE id = ?",
        )
        .get(jobId);
      if (current === null || current === undefined) return "not_found";
      if (current.state !== "FAILED") return "terminal";
      const fenced = this.database.sqlite
        .query<{ id: string }, [string, string | null]>(
          "SELECT id FROM action_reservations WHERE owner_job_id = ? AND owner_job_epoch IS ? AND state IN ('POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED','ABSENT') LIMIT 1",
        )
        .get(jobId, current.evidence_epoch);
      if (fenced !== null) return "blocked_publication_committed";
      if (
        !descriptionIdentityIsCurrent({
          observedDescriptionDigest: current.observed_description_digest,
          projectionDigest: current.projection_digest,
        })
      )
        return "blocked_stale";
      if (
        [
          "request_not_active",
          "head_changed",
          "base_changed",
          "description_changed",
          "review_config_changed",
          "controller_policy_changed",
          "ci_running",
          "ci_not_authorized",
          "controller_lanes_exhausted",
          "snapshot_capacity_exceeded",
          "publication_ambiguous",
          "publication_duplicate_active",
          "self_review_unpublishable",
          "claim_cancelled",
          "operator_stopped",
        ].includes(current.completion_code ?? "")
      )
        return "blocked_stale";
      const conflicting = this.database.sqlite
        .query<{ id: string }, [string, number, string]>(
          "SELECT id FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND id != ? AND state IN ('QUEUED', 'RUNNING') LIMIT 1",
        )
        .get(current.repository_id, current.pull_request_number, jobId);
      if (conflicting !== null && conflicting !== undefined) {
        this.auditLiveConstraintOutcome(
          current.repository_id,
          current.pull_request_number,
          "retry_blocked_live_job",
          jobId,
          conflicting.id,
        );
        return "blocked_stale";
      }
      const requestedAt = this.nextQueueRequestedAt(jobId);
      const result = this.database.sqlite
        .query(`UPDATE review_jobs SET state = 'QUEUED', priority = ?, requested_at = ?, started_at = NULL, finished_at = NULL, error = NULL, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL, ci_snapshot_id = ?, base_sha = COALESCE(?, base_sha) WHERE id = ? AND state = 'FAILED'
        AND NOT EXISTS (SELECT 1 FROM action_reservations actions WHERE actions.owner_job_id = review_jobs.id AND actions.owner_job_epoch IS review_jobs.evidence_epoch AND actions.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED','ABSENT'))`)
        .run(priority, requestedAt, ciSnapshotId, baseSha ?? null, jobId);
      return result.changes === 1 ? "requeued" : "terminal";
    });
  }

  /** Changes only queued work; an active claim remains governed by its lease. */
  setReviewPriority(jobId: string, priority: number): "updated" | "not_found" | "terminal" {
    if (!Number.isSafeInteger(priority) || priority < -100 || priority > 100)
      throw new TypeError("review priority must be an integer between -100 and 100");
    const result = this.database.sqlite
      .query("UPDATE review_jobs SET priority = ? WHERE id = ? AND state = 'QUEUED'")
      .run(priority, jobId);
    if (result.changes === 1) return "updated";
    const row = this.database.sqlite
      .query<{ state: JobState }, [string]>("SELECT state FROM review_jobs WHERE id = ?")
      .get(jobId);
    return row === null || row === undefined ? "not_found" : "terminal";
  }

  setReviewJobPriority(jobId: string, priority: number): "updated" | "not_found" | "terminal" {
    return this.setReviewPriority(jobId, priority);
  }

  /**
   * Dashboard cancellation is job-led: first make the durable job terminal,
   * then the daemon may abort its in-memory execution by job identity.
   */
  private cancelDashboardJobInternal(
    jobId: string,
    reason: string,
    expected?: DashboardCancellationTarget,
  ): DashboardCancellationResult {
    if (expected?.kind === "execution" && (!Number.isSafeInteger(expected.attempt) || expected.attempt < 1))
      return { outcome: "terminal" };
    if (
      expected?.kind === "queued" &&
      (typeof expected.queuedAt !== "string" ||
        expected.queuedAt.trim().length === 0 ||
        !Number.isSafeInteger(expected.afterAttempt) ||
        expected.afterAttempt < 0)
    )
      return { outcome: "terminal" };
    const cancellation = terminalError(reason);
    const code = completionCodeForReason(reason);
    return this.database.transaction(() => {
      const existing = this.database.sqlite
        .query<
          {
            repository_id: string;
            pull_request_number: number;
            head_sha: string;
            state: JobState;
          },
          [string]
        >("SELECT repository_id, pull_request_number, head_sha, state FROM review_jobs WHERE id = ?")
        .get(jobId);
      if (!existing) return { outcome: "not_found" };
      if (existing.state !== "QUEUED" && existing.state !== "RUNNING") return { outcome: "terminal" };
      const timestamp = now();
      if (expected?.kind === "execution") {
        const current = this.database.sqlite
          .query<{ attempt: number }, [string, number, string]>(`SELECT runs.attempt
            FROM review_runs AS runs JOIN review_jobs AS jobs ON jobs.id = runs.job_id
            WHERE jobs.id = ? AND runs.attempt = ? AND runs.state = 'RUNNING' AND jobs.state = 'RUNNING'
              AND runs.id = jobs.claim_token AND runs.evidence_epoch = jobs.evidence_epoch
              AND runs.request_epoch IS jobs.request_epoch AND runs.ci_fingerprint IS jobs.ci_fingerprint
              AND jobs.lease_expires_at > ?`)
          .get(jobId, expected.attempt, timestamp);
        if (current === null) return { outcome: "terminal" };
      } else if (expected?.kind === "queued") {
        const current = this.database.sqlite
          .query<{ id: string }, [string, string, number]>(`SELECT jobs.id FROM review_jobs AS jobs
            WHERE jobs.id = ? AND jobs.state = 'QUEUED' AND jobs.requested_at = ? AND jobs.claim_token IS NULL
              AND (SELECT COALESCE(MAX(runs.attempt), 0) FROM review_runs AS runs WHERE runs.job_id = jobs.id) = ?
              AND NOT EXISTS (SELECT 1 FROM review_runs AS runs WHERE runs.job_id = jobs.id AND runs.state = 'RUNNING')`)
          .get(jobId, expected.queuedAt, expected.afterAttempt);
        if (current === null) return { outcome: "terminal" };
      }
      const updated = this.database.sqlite
        .query(`UPDATE review_jobs SET state = 'CANCELLED', finished_at = ?, error = ?, completion_code = ?, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL
        WHERE id = ? AND state IN ('QUEUED', 'RUNNING')
          AND NOT EXISTS (SELECT 1 FROM action_reservations actions WHERE actions.owner_job_id = review_jobs.id AND actions.owner_job_epoch IS review_jobs.evidence_epoch AND actions.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED','ABSENT'))`)
        .run(timestamp, code === reason ? cancellation : code, code, jobId);
      if (updated.changes !== 1) return { outcome: "terminal" };
      const detail = canonicalizeJson({
        phase: code === "operator_stopped" ? "operator" : "admission",
        code,
        reason: cancellation,
      });
      this.database.sqlite
        .query(
          "UPDATE review_runs SET state = 'CANCELLED', finished_at = ?, error = ?, detail_json = ?, outcome_kind = ?, outcome_code = ?, phase = ? WHERE job_id = ? AND state = 'RUNNING'",
        )
        .run(
          timestamp,
          code === reason ? cancellation : code,
          detail,
          code === "request_not_active"
            ? "review_request_removed"
            : code === "operator_stopped"
              ? "operator_stopped"
              : "claim_cancelled",
          code,
          code === "operator_stopped" ? "operator" : "admission",
          jobId,
        );
      // A job owns at most one current controller generation. Mark that
      // generation terminal as part of the same durable transition; the
      // runtime abort hook then stops its in-memory work by job identity.
      const session = this.database.sqlite
        .query<{ id: string; generation: number }, [string]>(
          "SELECT id, generation FROM review_sessions WHERE job_id = ? AND state IN ('ADMITTED', 'SYNTHESIZING') LIMIT 1",
        )
        .get(jobId);
      if (session) {
        this.database.sqlite
          .query(
            "UPDATE review_lane_allocations SET state = 'CANCELLED', error = ?, lease_token = NULL, lease_expires_at = NULL, updated_at = ?, finished_at = ? WHERE session_id = ? AND generation = ? AND state IN ('ALLOCATED', 'RUNNING')",
          )
          .run(cancellation, timestamp, timestamp, session.id, session.generation);
        this.database.sqlite
          .query(
            "UPDATE review_sessions SET state = 'CANCELLED', cancellation_reason = ?, updated_at = ?, finished_at = ? WHERE id = ? AND generation = ? AND state IN ('ADMITTED', 'SYNTHESIZING')",
          )
          .run(cancellation, timestamp, timestamp, session.id, session.generation);
      }
      if ((DASHBOARD_STOP_REASONS as readonly string[]).includes(code)) {
        const stopToken = randomUUID();
        this.database.sqlite
          .query(
            `INSERT INTO audit_log (id, repository_id, event_type, subject, detail_json, created_at, reconciliation_key)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            stopToken,
            existing.repository_id,
            OPERATOR_STOP_EVENT,
            `${existing.repository_id}:${existing.pull_request_number}`,
            canonicalizeJson({
              repositoryId: existing.repository_id,
              pullRequestNumber: existing.pull_request_number,
              jobId,
              headSha: existing.head_sha,
              reason: code,
            }),
            timestamp,
            `review.operator_stop:${stopToken}`,
          );
      }
      return { outcome: "cancelled", jobId, ...(session == null ? {} : { sessionId: session.id }) };
    });
  }

  cancelReviewJobById(jobId: string, reason: string): DashboardCancellationOutcome {
    return this.cancelDashboardJobInternal(jobId, reason).outcome;
  }

  cancelDashboardExecution(jobId: string, reason: string, attempt: number): DashboardCancellationResult {
    return this.cancelDashboardJobInternal(jobId, reason, { kind: "execution", attempt });
  }

  cancelDashboardQueuedJob(
    jobId: string,
    reason: string,
    queuedAt: string,
    afterAttempt: number,
  ): DashboardCancellationResult {
    return this.cancelDashboardJobInternal(jobId, reason, { kind: "queued", queuedAt, afterAttempt });
  }

  cancelDashboardJob(jobId: string, reason: string, expectedAttempt?: number): DashboardCancellationResult {
    return this.cancelDashboardJobInternal(
      jobId,
      reason,
      expectedAttempt === undefined ? undefined : { kind: "execution", attempt: expectedAttempt },
    );
  }

  cancelDashboardReview(jobId: string, reason: string, expectedAttempt?: number): DashboardCancellationResult {
    return this.cancelDashboardJob(jobId, reason, expectedAttempt);
  }

  recordCiSnapshot(
    repositoryId: string,
    pullRequestNumber: number,
    headSha: string,
    status: CiStatus,
    sourceUrl?: string,
    running = false,
    authorizationFingerprint?: string,
    observationPolicy?: { readonly reviewConfigId?: string; readonly policyDigest?: string },
  ): string {
    const id = randomUUID();
    this.database.sqlite
      .query(
        "INSERT INTO ci_snapshots (id, repository_id, pull_request_number, head_sha, status, observed_at, source_url, running, authorization_fingerprint, review_config_id, policy_digest) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        id,
        repositoryId,
        pullRequestNumber,
        headSha,
        status,
        now(),
        sourceUrl ?? null,
        running ? 1 : 0,
        ciFingerprint(headSha, status, running, authorizationFingerprint),
        observationPolicy?.reviewConfigId ?? null,
        observationPolicy?.policyDigest ?? null,
      );
    return id;
  }
  recordCompletedReviewSnapshot(snapshot: CompletedReviewObservation | CompletedReviewSnapshot): string {
    if (!Number.isSafeInteger(snapshot.pullRequestNumber) || snapshot.pullRequestNumber < 1)
      throw new TypeError("completed review pull request number must be a positive safe integer");
    if (!/^[0-9a-f]{40}$/i.test(snapshot.headSha))
      throw new TypeError("completed review head SHA must be a 40-character Git commit ID");
    if (snapshot.status === "RESOLVED" && snapshot.reviewState === undefined)
      throw new TypeError("resolved completed review requires a review state");
    if (
      snapshot.status === "MERGED" &&
      (snapshot.reviewState !== "CHANGES_REQUESTED" || snapshot.submittedAt === undefined)
    )
      throw new TypeError("merged completed review requires CHANGES_REQUESTED review state and submitted time");
    if (snapshot.requestEpoch !== undefined && !Number.isFinite(Date.parse(snapshot.requestEpoch)))
      throw new TypeError("completed review request epoch must be a valid timestamp");
    if (
      snapshot.status === "STALE" &&
      !/^(?:closed|merged|merged_with_fix|dismissed|new_request|stale_head)$/i.test(snapshot.staleReason ?? "")
    ) {
      const current = this.database.sqlite
        .query<{ id: string; head_sha: string; status: "RESOLVED" | "STALE" | "MERGED" }, [string, number]>(
          "SELECT id, head_sha, status FROM completed_review_snapshots WHERE repository_id = ? AND pull_request_number = ? ORDER BY rowid DESC LIMIT 1",
        )
        .get(snapshot.repositoryId, snapshot.pullRequestNumber);
      if (
        current !== null &&
        current !== undefined &&
        (current.status === "RESOLVED" || current.status === "MERGED") &&
        current.head_sha.toLowerCase() === snapshot.headSha.toLowerCase()
      )
        return current.id;
    }
    const id = randomUUID();
    this.database.sqlite
      .query(
        "INSERT INTO completed_review_snapshots (id, repository_id, pull_request_number, head_sha, status, review_state, stale_reason, submitted_at, observed_at, verified_comment_review, request_epoch) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        id,
        snapshot.repositoryId,
        snapshot.pullRequestNumber,
        snapshot.headSha,
        snapshot.status,
        snapshot.reviewState ?? null,
        snapshot.staleReason ?? null,
        snapshot.submittedAt ?? null,
        snapshot.observedAt ?? now(),
        snapshot.verifiedCommentReview === true ? 1 : 0,
        snapshot.requestEpoch ?? null,
      );
    if (
      snapshot.status === "RESOLVED" &&
      (snapshot.reviewState === "APPROVED" ||
        snapshot.reviewState === "CHANGES_REQUESTED" ||
        (snapshot.reviewState === "COMMENTED" && snapshot.verifiedCommentReview === true)) &&
      snapshot.submittedAt !== undefined &&
      Number.isFinite(Date.parse(snapshot.submittedAt))
    ) {
      const submittedAt = snapshot.submittedAt;
      const requestEpoch = snapshot.requestEpoch;
      const answeredHeadSha = snapshot.answeredHeadSha ?? snapshot.headSha;
      this.database.transaction(() => {
        // A formal review consumes only the request it answers, never a later
        // re-request. Do not cancel a running GJC turn: its review monitor owns
        // process shutdown and its claimed completion.
        if (requestEpoch !== undefined) {
          this.database.sqlite
            .query(`UPDATE review_requests SET cleared_at = ?, cleared_reason = 'review_submitted'
          WHERE repository_id = ? AND pull_request_number = ? AND lower(head_sha) = lower(?)
            AND cleared_at IS NULL
            AND request_epoch = ?`)
            .run(
              snapshot.observedAt ?? now(),
              snapshot.repositoryId,
              snapshot.pullRequestNumber,
              answeredHeadSha,
              requestEpoch,
            );
        }
        // Settle work which has not started, or whose successful outcome was
        // overwritten by erroneous CI readmission. Without an exact epoch,
        // only an older manual request with no newer assignment is answered.
        // Keep this correlation identical to the claim-time guard below.
        // Preserve attempt history; a running job belongs to its monitor.
        if (this.activeOperatorStopForPullRequest(snapshot.repositoryId, snapshot.pullRequestNumber) === undefined)
          this.database.sqlite
            .query(`UPDATE review_jobs SET state = 'COMPLETED', finished_at = ?,
          completion_code = CASE WHEN EXISTS (
            SELECT 1 FROM review_runs WHERE job_id = review_jobs.id AND state = 'COMPLETED'
              AND outcome_kind = 'review_submitted'
          ) THEN 'gjc_formal_review_submitted' ELSE 'remote_review_verified' END,
          error = NULL, retry_not_before = NULL, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL
          WHERE repository_id = ? AND pull_request_number = ? AND lower(head_sha) = lower(?)
            AND state IN ('QUEUED', 'FAILED', 'CANCELLED')
            AND EXISTS (
              SELECT 1 FROM completed_review_snapshots AS completed
              WHERE completed.id = ? AND (
                completed.request_epoch = review_jobs.request_epoch
                OR (completed.request_epoch IS NULL
                  AND review_jobs.request_authority = 'manual'
                  AND lower(completed.head_sha) = lower(review_jobs.head_sha)
                  AND julianday(CASE WHEN review_jobs.request_epoch IS NULL THEN review_jobs.requested_at
                    ELSE review_jobs.request_epoch END) <= julianday(completed.submitted_at)
                  AND NOT EXISTS (
                    SELECT 1 FROM review_requests AS newer_request
                    WHERE newer_request.repository_id = review_jobs.repository_id
                      AND newer_request.pull_request_number = review_jobs.pull_request_number
                      AND lower(newer_request.head_sha) = lower(review_jobs.head_sha)
                      AND COALESCE(julianday(newer_request.request_epoch), julianday(newer_request.requested_at), julianday(newer_request.observed_at))
                        > julianday(completed.submitted_at)
                  ))
              )
            )`)
            .run(submittedAt, snapshot.repositoryId, snapshot.pullRequestNumber, answeredHeadSha, id);
      });
    }
    return id;
  }

  hasEffectiveFormalReview(
    repositoryId: string,
    pullRequestNumber: number,
    headSha: string,
    requestEpoch?: string,
  ): boolean {
    const snapshot = this.database.sqlite
      .query<
        {
          submitted_at: string | null;
          request_epoch: string | null;
        },
        [string, number, string, string | null, string | null]
      >(`WITH latest AS (
        SELECT head_sha, status, review_state, submitted_at, verified_comment_review, request_epoch
        FROM completed_review_snapshots WHERE repository_id = ? AND pull_request_number = ?
        ORDER BY rowid DESC LIMIT 1
      )
      SELECT submitted_at, request_epoch FROM latest
      WHERE lower(head_sha) = lower(?) AND status = 'RESOLVED'
        AND (review_state IN ('APPROVED', 'CHANGES_REQUESTED') OR (review_state = 'COMMENTED' AND verified_comment_review = 1))
        AND submitted_at IS NOT NULL AND (? IS NULL OR request_epoch = ?)`)
      .get(repositoryId, pullRequestNumber, headSha, requestEpoch ?? null, requestEpoch ?? null);
    return snapshot !== null && snapshot.submitted_at !== null && Number.isFinite(Date.parse(snapshot.submitted_at));
  }
  /** Latest completed-review observations used to seed bounded GitHub revalidation. */
  listOpenCompletedReviewSnapshots(maxAgeMs = Number.POSITIVE_INFINITY): readonly CompletedReviewSnapshot[] {
    const rows = Number.isFinite(maxAgeMs)
      ? this.database.sqlite
          .query<
            {
              repository_id: string;
              pull_request_number: number;
              head_sha: string;
              status: "RESOLVED" | "STALE" | "MERGED";
              review_state: CompletedReviewState | null;
              stale_reason: string | null;
              submitted_at: string | null;
              observed_at: string;
              request_epoch: string | null;
            },
            [string]
          >(`SELECT current.repository_id, current.pull_request_number, current.head_sha, current.status, current.review_state, current.stale_reason, current.submitted_at, current.observed_at, current.request_epoch
        FROM completed_review_snapshots AS current
        WHERE current.status = 'RESOLVED' AND current.observed_at >= ? AND NOT EXISTS (
          SELECT 1 FROM completed_review_snapshots AS newer
          WHERE newer.repository_id = current.repository_id AND newer.pull_request_number = current.pull_request_number
            AND newer.rowid > current.rowid
            AND (lower(newer.head_sha) <> lower(current.head_sha) OR newer.status IN ('RESOLVED', 'MERGED') OR (newer.status = 'STALE' AND newer.stale_reason IN ('closed', 'merged', 'merged_with_fix', 'dismissed', 'new_request', 'stale_head')))
        ) ORDER BY current.rowid DESC`)
          .all(new Date(Date.now() - maxAgeMs).toISOString())
      : this.database.sqlite
          .query<
            {
              repository_id: string;
              pull_request_number: number;
              head_sha: string;
              status: "RESOLVED" | "STALE" | "MERGED";
              review_state: CompletedReviewState | null;
              stale_reason: string | null;
              submitted_at: string | null;
              observed_at: string;
              request_epoch: string | null;
            },
            []
          >(`SELECT current.repository_id, current.pull_request_number, current.head_sha, current.status, current.review_state, current.stale_reason, current.submitted_at, current.observed_at, current.request_epoch
        FROM completed_review_snapshots AS current
        WHERE current.status = 'RESOLVED' AND NOT EXISTS (
          SELECT 1 FROM completed_review_snapshots AS newer
          WHERE newer.repository_id = current.repository_id AND newer.pull_request_number = current.pull_request_number
            AND newer.rowid > current.rowid
            AND (lower(newer.head_sha) <> lower(current.head_sha) OR newer.status IN ('RESOLVED', 'MERGED') OR (newer.status = 'STALE' AND newer.stale_reason IN ('closed', 'merged', 'merged_with_fix', 'dismissed', 'new_request', 'stale_head')))
        ) ORDER BY current.rowid DESC`)
          .all();
    return rows.map((row) => ({
      repositoryId: row.repository_id,
      pullRequestNumber: row.pull_request_number,
      headSha: row.head_sha,
      status: row.status,
      ...(row.review_state === null ? {} : { reviewState: row.review_state }),
      ...(row.stale_reason === null ? {} : { staleReason: row.stale_reason }),
      ...(row.submitted_at === null ? {} : { submittedAt: row.submitted_at }),
      ...(row.request_epoch === null ? {} : { requestEpoch: row.request_epoch }),
      observedAt: row.observed_at,
    }));
  }
  dismissMergedCompletedReview(
    repositoryId: string,
    pullRequestNumber: number,
    headSha: string,
  ): DismissMergedReviewOutcome {
    if (!Number.isSafeInteger(pullRequestNumber) || pullRequestNumber < 1)
      throw new TypeError("merged review pull request number must be a positive safe integer");
    if (!/^[0-9a-f]{40}$/i.test(headSha))
      throw new TypeError("merged review head SHA must be a 40-character Git commit ID");
    return this.database.transaction((): DismissMergedReviewOutcome => {
      const repository = this.database.sqlite
        .query<{ id: string }, [string]>("SELECT id FROM repositories WHERE id = ?")
        .get(repositoryId);
      if (!repository) return "not_found";
      const current = this.database.sqlite
        .query<
          { head_sha: string; status: "RESOLVED" | "STALE" | "MERGED"; submitted_at: string | null },
          [string, number]
        >(
          "SELECT head_sha, status, submitted_at FROM completed_review_snapshots WHERE repository_id = ? AND pull_request_number = ? ORDER BY rowid DESC LIMIT 1",
        )
        .get(repositoryId, pullRequestNumber);
      if (!current) return "not_found";
      const submittedAt = current.submitted_at;
      if (current.status !== "MERGED" || current.head_sha !== headSha || submittedAt === null) return "conflict";
      const dismissal = this.database.sqlite
        .query<{ head_sha: string; submitted_at: string }, [string, number]>(
          "SELECT head_sha, submitted_at FROM merged_review_dismissals WHERE repository_id = ? AND pull_request_number = ?",
        )
        .get(repositoryId, pullRequestNumber);
      if (dismissal?.head_sha === current.head_sha && dismissal.submitted_at === submittedAt) return "dismissed";
      const dismissedAt = now();
      this.database.sqlite
        .query(`INSERT INTO merged_review_dismissals (id, repository_id, pull_request_number, head_sha, submitted_at, dismissed_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(repository_id, pull_request_number) DO UPDATE SET head_sha = excluded.head_sha, submitted_at = excluded.submitted_at, dismissed_at = excluded.dismissed_at`)
        .run(randomUUID(), repositoryId, pullRequestNumber, current.head_sha, submittedAt, dismissedAt);
      const detail = canonicalizeJson({ headSha: current.head_sha, submittedAt });
      this.database.sqlite
        .query(`INSERT INTO audit_log (id, repository_id, event_type, subject, detail_json, created_at, reconciliation_key)
        VALUES (?, ?, 'dashboard.merged_review_dismissed', ?, ?, ?, ?) ON CONFLICT DO NOTHING`)
        .run(
          randomUUID(),
          repositoryId,
          `${pullRequestNumber}:${current.head_sha}`,
          detail,
          dismissedAt,
          `dismissed:${repositoryId}:${pullRequestNumber}:${current.head_sha}:${submittedAt}`,
        );
      return "dismissed";
    });
  }
  dismissCompletedCard(repositoryId: string, pullRequestNumber: number, headSha: string): DismissCompletedCardOutcome {
    if (!Number.isSafeInteger(pullRequestNumber) || pullRequestNumber < 1)
      throw new TypeError("completed card pull request number must be a positive safe integer");
    if (!/^[0-9a-f]{40}$/i.test(headSha))
      throw new TypeError("completed card head SHA must be a 40-character Git commit ID");
    return this.database.transaction((): DismissCompletedCardOutcome => {
      const repository = this.database.sqlite
        .query<{ id: string }, [string]>("SELECT id FROM repositories WHERE id = ?")
        .get(repositoryId);
      if (!repository) return "not_found";
      const projected = this.dashboardStatus().cards.filter(
        (card): card is DashboardCompletedCard =>
          card.kind === "COMPLETED" &&
          card.lane === "Completed" &&
          card.repositoryId === repositoryId &&
          card.pullRequestNumber === pullRequestNumber,
      );
      const projectedCurrent = projected.find((card) => card.headSha.toLowerCase() === headSha.toLowerCase());
      const snapshotCurrent = this.database.sqlite
        .query<{ head_sha: string; submitted_at: string }, [string, number, string]>(
          "SELECT head_sha, submitted_at FROM completed_review_snapshots WHERE repository_id = ? AND pull_request_number = ? AND lower(head_sha) = lower(?) AND status IN ('RESOLVED','MERGED') AND submitted_at IS NOT NULL ORDER BY rowid DESC LIMIT 1",
        )
        .get(repositoryId, pullRequestNumber, headSha);
      const current =
        projectedCurrent === undefined
          ? snapshotCurrent === null
            ? undefined
            : { headSha: snapshotCurrent.head_sha, submittedAt: snapshotCurrent.submitted_at }
          : { headSha: projectedCurrent.headSha, submittedAt: projectedCurrent.submittedAt };
      if (current === undefined) {
        const dismissed = this.database.sqlite
          .query<{ found: number }, [string, number, string]>(
            "SELECT 1 AS found FROM completed_review_card_dismissals WHERE repository_id = ? AND pull_request_number = ? AND lower(head_sha) = lower(?) LIMIT 1",
          )
          .get(repositoryId, pullRequestNumber, headSha);
        if (dismissed) return "dismissed";
        return projected.length === 0 ? "not_found" : "conflict";
      }
      const dismissedAt = now();
      const request = this.database.sqlite
        .query<{ request_epoch: string | null; observed_at: string }, [string, number]>(
          "SELECT request_epoch, observed_at FROM review_requests WHERE repository_id = ? AND pull_request_number = ?",
        )
        .get(repositoryId, pullRequestNumber);
      const requestEpoch = request?.request_epoch ?? request?.observed_at ?? current.submittedAt;
      this.database.sqlite
        .query(`INSERT INTO completed_review_card_dismissals (repository_id, pull_request_number, head_sha, submitted_at, request_epoch, dismissed_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(repository_id, pull_request_number, head_sha, submitted_at) DO UPDATE SET request_epoch = excluded.request_epoch, dismissed_at = excluded.dismissed_at`)
        .run(repositoryId, pullRequestNumber, current.headSha, current.submittedAt, requestEpoch, dismissedAt);
      return "dismissed";
    });
  }
  /** Historical terminal jobs are candidate seeds only; they never render directly. */
  listTerminalReviewCandidates(
    repositoryId: string,
  ): readonly { readonly repositoryId: string; readonly pullRequestNumber: number; readonly headSha: string }[] {
    return this.database.sqlite
      .query<{ repository_id: string; pull_request_number: number; head_sha: string }, [string]>(
        `SELECT jobs.repository_id, jobs.pull_request_number, jobs.head_sha
       FROM review_jobs AS jobs
       WHERE jobs.repository_id = ?
         AND (jobs.state = 'COMPLETED' OR jobs.state = 'FAILED' OR (jobs.state = 'CANCELLED' AND jobs.error IN ('cancelled_by_dashboard', 'cancelled_by_chat')))
         AND NOT EXISTS (
           SELECT 1 FROM completed_review_snapshots AS terminal
           WHERE terminal.repository_id = jobs.repository_id
             AND terminal.pull_request_number = jobs.pull_request_number
             AND (terminal.status = 'MERGED' OR (terminal.status = 'STALE' AND terminal.stale_reason IN ('closed', 'merged', 'merged_with_fix', 'dismissed')))
             AND NOT EXISTS (
               SELECT 1 FROM completed_review_snapshots AS newer
               WHERE newer.repository_id = terminal.repository_id
                 AND newer.pull_request_number = terminal.pull_request_number
                 AND newer.rowid > terminal.rowid
             )
         )
       ORDER BY jobs.finished_at DESC, jobs.rowid DESC LIMIT 100`,
      )
      .all(repositoryId)
      .map((row) => ({
        repositoryId: row.repository_id,
        pullRequestNumber: row.pull_request_number,
        headSha: row.head_sha,
      }));
  }

  /**
   * Atomically admits an authenticated PR-description edit for automatic work.
   * Webhook prose is intentionally absent: only the refreshed two-digest
   * identity, fresh assignment epoch, and durable request/CI evidence
   * participate in this transition.
   */
  reconcileAutomaticDescriptionEdit(
    input: AutomaticDescriptionEditAdmission,
  ): AutomaticDescriptionEditAdmissionOutcome {
    if (input.requestAuthority !== "assignment") return { outcome: "not_admitted" };
    if (
      !Number.isSafeInteger(input.pullRequestNumber) ||
      input.pullRequestNumber < 1 ||
      !/^[0-9a-f]{40}$/i.test(input.headSha) ||
      !/^[0-9a-f]{40}$/i.test(input.baseSha) ||
      (input.reviewConfigId !== undefined && !/^[0-9a-f]{64}$/i.test(input.reviewConfigId)) ||
      typeof input.requestEpoch !== "string" ||
      input.requestEpoch.length === 0 ||
      !descriptionIdentityIsCurrent({
        observedDescriptionDigest: input.observedDescriptionDigest,
        projectionDigest: input.projectionDigest,
      })
    )
      return { outcome: "stale" };
    if (input.projection !== undefined) {
      // Validate the bounded projection against the supplied digest before the
      // transaction can mutate lifecycle state.
      boundedReviewDescriptionProjection(input.projection, input.projectionDigest);
    }
    return this.database.transaction((): AutomaticDescriptionEditAdmissionOutcome => {
      const repository = this.getEnabledRepository(input.repositoryId);
      if (!repository) return { outcome: "stale" };
      if (
        (repository.reviewConfigId !== undefined && repository.reviewConfigId !== input.reviewConfigId) ||
        (repository.policyDigest !== undefined && repository.policyDigest !== input.policyDigest) ||
        input.reviewConfigId === undefined ||
        (repository.policyDigest !== undefined && input.policyDigest === undefined)
      ) {
        this.recordCiSnapshot(
          input.repositoryId,
          input.pullRequestNumber,
          input.headSha,
          input.status,
          input.sourceUrl,
          input.running === true,
          input.ciFingerprint,
          input,
        );
        return { outcome: "stale" };
      }
      const request = this.database.sqlite
        .query<
          { request_epoch: string | null; requested_at: string | null; observed_at: string },
          [string, number, string]
        >(
          "SELECT request_epoch, requested_at, observed_at FROM review_requests WHERE repository_id = ? AND pull_request_number = ? AND lower(head_sha) = lower(?) AND cleared_at IS NULL",
        )
        .get(input.repositoryId, input.pullRequestNumber, input.headSha);
      if (!request) return { outcome: "not_admitted" };
      const durableRequestEpoch = request.request_epoch ?? request.requested_at ?? request.observed_at;
      if (durableRequestEpoch !== input.requestEpoch) return { outcome: "not_admitted" };
      if (this.activeOperatorStopForPullRequest(input.repositoryId, input.pullRequestNumber) !== undefined)
        return { outcome: "not_admitted" };

      const snapshotId = this.recordCiSnapshot(
        input.repositoryId,
        input.pullRequestNumber,
        input.headSha,
        input.status,
        input.sourceUrl,
        input.running === true,
        input.ciFingerprint,
        input,
      );
      if (input.projection !== undefined)
        this.insertOrGetReviewDescriptionSnapshot({
          repositoryId: input.repositoryId,
          pullRequestNumber: input.pullRequestNumber,
          headSha: input.headSha,
          baseSha: input.baseSha,
          observedDescriptionDigest: input.observedDescriptionDigest,
          projectionDigest: input.projectionDigest,
          projection: input.projection,
        });

      const current = this.database.sqlite
        .query<JobRow, [string, number, string]>(
          "SELECT id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, priority, requested_at, finished_at, evidence_epoch, request_epoch, ci_fingerprint, policy_digest, observed_description_digest, projection_digest, completion_code, retry_not_before, request_authority FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND lower(head_sha) = lower(?) ORDER BY requested_at DESC, rowid DESC LIMIT 1",
        )
        .get(input.repositoryId, input.pullRequestNumber, input.headSha);
      if (current?.request_authority === "manual" && (current.state === "QUEUED" || current.state === "RUNNING"))
        return { outcome: "not_admitted" };
      const identityMatches =
        current !== null &&
        current !== undefined &&
        current.observed_description_digest?.toLowerCase() === input.observedDescriptionDigest.toLowerCase() &&
        current.projection_digest?.toLowerCase() === input.projectionDigest.toLowerCase();
      if (identityMatches) return { outcome: "unchanged" };

      // A changed identity supersedes every live automatic job for this PR,
      // while the inherited cancellation primitive deliberately leaves manual
      // work untouched.
      const liveAutomatic = this.database.sqlite
        .query<{ id: string }, [string, number]>(
          "SELECT id FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND (request_authority IS NULL OR request_authority = 'assignment') AND state IN ('QUEUED', 'RUNNING')",
        )
        .all(input.repositoryId, input.pullRequestNumber);
      for (const row of liveAutomatic) this.cancelLiveReviewJob(row.id, "description_changed");
      this.releaseDescriptionChangedPublicationState(input.repositoryId, input.pullRequestNumber, input.headSha);
      const manualLive = this.database.sqlite
        .query<{ id: string }, [string, number]>(
          "SELECT id FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND request_authority = 'manual' AND state IN ('QUEUED', 'RUNNING') LIMIT 1",
        )
        .get(input.repositoryId, input.pullRequestNumber);
      if (manualLive || input.running === true || (requiresPassedCi(repository) && input.status !== "PASSED"))
        return { outcome: "not_admitted" };

      const requestEpoch = input.requestEpoch;
      const policyDigest = input.policyDigest ?? input.reviewConfigId;
      const identity: ReviewIdentity = {
        baseSha: input.baseSha,
        reviewConfigId: input.reviewConfigId,
        policyDigest,
        ...(requestEpoch === undefined ? {} : { requestEpoch }),
        ...(input.ciFingerprint === undefined ? {} : { ciFingerprint: input.ciFingerprint }),
        observedDescriptionDigest: input.observedDescriptionDigest,
        projectionDigest: input.projectionDigest,
      };
      const epoch = this.getReviewEvidenceEpoch(
        input.repositoryId,
        input.pullRequestNumber,
        input.headSha,
        identity,
        snapshotId,
      );
      const blockingLive = this.database.sqlite
        .query<{ id: string }, [string, number]>(
          "SELECT id FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND state IN ('QUEUED', 'RUNNING') LIMIT 1",
        )
        .get(input.repositoryId, input.pullRequestNumber);
      if (blockingLive) return { outcome: "not_admitted" };
      const jobId =
        current !== null &&
        current !== undefined &&
        current.base_sha.toLowerCase() === input.baseSha.toLowerCase() &&
        current.review_config_id === input.reviewConfigId
          ? current.id
          : randomUUID();
      const requestedAt = this.nextQueueRequestedAt(jobId);
      const job: ReviewJob = {
        id: jobId,
        repositoryId: input.repositoryId,
        pullRequestNumber: input.pullRequestNumber,
        headSha: input.headSha,
        baseSha: input.baseSha,
        reviewConfigId: input.reviewConfigId,
        state: "QUEUED",
        priority: 0,
        requestedAt,
        evidenceEpoch: epoch.digest,
        ...(epoch.requestEpoch === undefined ? {} : { requestEpoch: epoch.requestEpoch }),
        ...(epoch.ciFingerprint === undefined ? {} : { ciFingerprint: epoch.ciFingerprint }),
        policyDigest,
        observedDescriptionDigest: input.observedDescriptionDigest,
        projectionDigest: input.projectionDigest,
        requestAuthority: "assignment",
      };
      if (current !== null && current !== undefined && current.id === job.id) {
        this.database.sqlite
          .query(
            "UPDATE review_jobs SET ci_snapshot_id = ?, state = 'QUEUED', priority = ?, requested_at = ?, started_at = NULL, finished_at = NULL, error = NULL, evidence_epoch = ?, request_epoch = ?, ci_fingerprint = ?, policy_digest = ?, observed_description_digest = ?, projection_digest = ?, request_authority = 'assignment', completion_code = NULL, retry_not_before = NULL WHERE id = ?",
          )
          .run(
            snapshotId,
            job.priority,
            job.requestedAt,
            epoch.digest,
            job.requestEpoch ?? null,
            job.ciFingerprint ?? null,
            policyDigest,
            input.observedDescriptionDigest,
            input.projectionDigest,
            job.id,
          );
      } else {
        this.database.sqlite
          .query(
            "INSERT INTO review_jobs (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, ci_snapshot_id, state, priority, requested_at, evidence_epoch, request_epoch, ci_fingerprint, policy_digest, observed_description_digest, projection_digest, request_authority) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          )
          .run(
            job.id,
            job.repositoryId,
            job.pullRequestNumber,
            job.headSha,
            job.baseSha,
            job.reviewConfigId,
            snapshotId,
            job.state,
            job.priority,
            job.requestedAt,
            epoch.digest,
            job.requestEpoch ?? null,
            job.ciFingerprint ?? null,
            policyDigest,
            input.observedDescriptionDigest,
            input.projectionDigest,
            "assignment",
          );
      }
      return { outcome: "requeued", job };
    });
  }

  /**
   * Commits the captured CI evidence, optional canonical PR-description snapshot,
   * and queue decision against one authoritative repository-policy read.
   */
  recordCiObservationWithAuthority(input: CiObservationAdmissionInput): CiObservationAdmissionOutcome {
    const identity = input.identity;
    const description = input.descriptionSnapshot;
    if (
      description !== undefined &&
      (identity === undefined ||
        description.repositoryId !== input.repositoryId ||
        description.pullRequestNumber !== input.pullRequestNumber ||
        description.headSha.toLowerCase() !== input.headSha.toLowerCase() ||
        description.baseSha.toLowerCase() !== identity.baseSha.toLowerCase() ||
        description.observedDescriptionDigest !== identity.observedDescriptionDigest ||
        description.projectionDigest !== identity.projectionDigest)
    )
      throw new TypeError("CI description snapshot must match its admission identity");
    const carriesDescriptionIdentity =
      identity?.observedDescriptionDigest !== undefined || identity?.projectionDigest !== undefined;
    if (input.status !== "CANCELLED" && carriesDescriptionIdentity && !descriptionIdentityIsCurrent(identity!))
      throw new TypeError("CI admission requires both description digests");
    if (
      identity !== undefined &&
      (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(identity.baseSha) || !/^[0-9a-f]{64}$/i.test(identity.reviewConfigId))
    )
      throw new TypeError("current base SHA and review policy identity are required");

    return this.database.transaction((): CiObservationAdmissionOutcome => {
      const repository = this.getEnabledRepository(input.repositoryId);
      if (!repository) {
        this.recordCiSnapshot(
          input.repositoryId,
          input.pullRequestNumber,
          input.headSha,
          input.status,
          input.sourceUrl,
          input.running === true,
          input.authorizationFingerprint ?? identity?.ciFingerprint,
          input.observationPolicy ?? identity,
        );
        return { policy: "unavailable", job: null, cancelledClaims: [] };
      }

      const sourcePolicy = input.observationPolicy ?? identity;
      const policyContradiction =
        (repository.reviewConfigId !== undefined &&
          ((identity?.reviewConfigId !== undefined && identity.reviewConfigId !== repository.reviewConfigId) ||
            (sourcePolicy?.reviewConfigId !== undefined &&
              sourcePolicy.reviewConfigId !== repository.reviewConfigId))) ||
        (repository.policyDigest !== undefined &&
          ((identity?.policyDigest !== undefined && identity.policyDigest !== repository.policyDigest) ||
            (sourcePolicy?.policyDigest !== undefined && sourcePolicy.policyDigest !== repository.policyDigest)));
      if (policyContradiction) {
        this.recordCiSnapshot(
          input.repositoryId,
          input.pullRequestNumber,
          input.headSha,
          input.status,
          input.sourceUrl,
          input.running === true,
          input.authorizationFingerprint ?? identity?.ciFingerprint,
          input.observationPolicy ?? identity,
        );
        return { policy: "stale", job: null, cancelledClaims: [] };
      }

      const priorClaims = this.database.sqlite
        .query<
          {
            job_id: string;
            claim_token: string;
            evidence_epoch: string;
            request_epoch: string | null;
            ci_fingerprint: string | null;
          },
          [string, number, string]
        >(`SELECT jobs.id AS job_id, jobs.claim_token, runs.evidence_epoch, runs.request_epoch, runs.ci_fingerprint
          FROM review_jobs AS jobs
          JOIN review_runs AS runs ON runs.id = jobs.claim_token AND runs.job_id = jobs.id
          WHERE jobs.repository_id = ? AND jobs.pull_request_number = ? AND lower(jobs.head_sha) = lower(?)
            AND jobs.state = 'RUNNING' AND runs.state = 'RUNNING'
            AND length(jobs.claim_token) > 0 AND length(runs.evidence_epoch) > 0
            AND runs.evidence_epoch = jobs.evidence_epoch AND runs.request_epoch IS jobs.request_epoch
            AND (jobs.request_authority IS NULL OR jobs.request_authority != 'manual')`)
        .all(input.repositoryId, input.pullRequestNumber, input.headSha);

      if (input.descriptionSnapshot) this.insertOrGetReviewDescriptionSnapshot(input.descriptionSnapshot);
      const job = this.recordCiAndEnqueue(
        input.repositoryId,
        input.pullRequestNumber,
        input.headSha,
        input.status,
        input.sourceUrl,
        input.identity,
        input.running === true,
        input.force ?? false,
        input.priority ?? 0,
        input.authorizationFingerprint,
        input.observationPolicy,
      );
      const cancelledClaims = priorClaims.flatMap((claim): CiCancelledReviewClaim[] => {
        const run = this.database.sqlite
          .query<{ state: string }, [string, string, string, string | null, string | null]>(
            "SELECT state FROM review_runs WHERE id = ? AND job_id = ? AND evidence_epoch = ? AND request_epoch IS ? AND ci_fingerprint IS ?",
          )
          .get(claim.claim_token, claim.job_id, claim.evidence_epoch, claim.request_epoch, claim.ci_fingerprint);
        if (run?.state !== "CANCELLED") return [];
        return [
          {
            jobId: claim.job_id,
            claimToken: claim.claim_token,
            evidenceEpoch: claim.evidence_epoch,
            ...(claim.request_epoch === null ? {} : { requestEpoch: claim.request_epoch }),
            ...(claim.ci_fingerprint === null ? {} : { ciFingerprint: claim.ci_fingerprint }),
          },
        ];
      });
      return { policy: "current", job, cancelledClaims };
    });
  }

  recordCiAndEnqueue(
    repositoryId: string,
    pullRequestNumber: number,
    headSha: string,
    status: CiStatus,
    sourceUrl?: string,
    identity?: ReviewIdentity,
    running = false,
    force = false,
    priority = 0,
    authorizationFingerprint?: string,
    observationPolicy?: { readonly reviewConfigId?: string; readonly policyDigest?: string },
  ): ReviewJob | null {
    // A supplied identity must be complete. Legacy fixture/recovery callers
    // may still create readable unsealed rows; production ingress rejects
    // those before this store boundary and execution fails them closed.
    const carriesDescriptionIdentity =
      identity?.observedDescriptionDigest !== undefined || identity?.projectionDigest !== undefined;
    if (status !== "CANCELLED" && carriesDescriptionIdentity && !descriptionIdentityIsCurrent(identity!)) {
      throw new TypeError("CI admission requires both description digests");
    }
    if (
      identity !== undefined &&
      (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(identity.baseSha) || !/^[0-9a-f]{64}$/i.test(identity.reviewConfigId))
    ) {
      throw new TypeError("current base SHA and review policy identity are required");
    }
    return this.database.transaction(() => {
      const snapshotId = this.recordCiSnapshot(
        repositoryId,
        pullRequestNumber,
        headSha,
        status,
        sourceUrl,
        running,
        authorizationFingerprint ?? identity?.ciFingerprint,
        observationPolicy ?? identity,
      );
      const repository = this.getEnabledRepository(repositoryId);
      if (!repository) return null;
      // Keep source provenance as captured; only an explicit contradiction with known current policy fences mutation.
      const sourcePolicy = observationPolicy ?? identity;
      if (
        (repository.reviewConfigId !== undefined &&
          ((identity?.reviewConfigId !== undefined && identity.reviewConfigId !== repository.reviewConfigId) ||
            (sourcePolicy?.reviewConfigId !== undefined &&
              sourcePolicy.reviewConfigId !== repository.reviewConfigId))) ||
        (repository.policyDigest !== undefined &&
          ((identity?.policyDigest !== undefined && identity.policyDigest !== repository.policyDigest) ||
            (sourcePolicy?.policyDigest !== undefined && sourcePolicy.policyDigest !== repository.policyDigest)))
      ) {
        return null;
      }
      // CI rediscovery is evidence only while an operator stop is active. It
      // must not recreate automatic or ordinary manual work for this PR.
      if (this.activeOperatorStopForPullRequest(repositoryId, pullRequestNumber) !== undefined) return null;
      const existingRequest = this.database.sqlite
        .query<{ request_authority: "assignment" | "manual"; request_epoch: string | null }, [string, number, string]>(
          "SELECT request_authority, request_epoch FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND state IN ('QUEUED','RUNNING') ORDER BY requested_at DESC LIMIT 1",
        )
        .get(repositoryId, pullRequestNumber, headSha);
      const existingAuthority = existingRequest?.request_authority ?? "assignment";
      const removedRequest = this.database.sqlite
        .query<{ cleared_at: string | null }, [string, number, string]>(
          "SELECT cleared_at FROM review_requests WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ?",
        )
        .get(repositoryId, pullRequestNumber, headSha);
      // A cleared projection blocks new automatic admission but must not
      // revoke an already admitted live attempt; the final publication
      // boundary revalidates live GitHub state.
      if (
        existingAuthority !== "manual" &&
        removedRequest &&
        removedRequest.cleared_at !== null &&
        status !== "CANCELLED" &&
        existingRequest === null
      )
        return null;
      if (running) {
        if (existingAuthority !== "manual") {
          this.cancelLiveReviewJobsForHead(repositoryId, pullRequestNumber, headSha, "ci_running");
          return null;
        }
      }
      const activeRequest = this.database.sqlite
        .query<{ head_sha: string }, [string, number, string]>(
          "SELECT head_sha FROM review_requests WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND cleared_at IS NULL",
        )
        .get(repositoryId, pullRequestNumber, headSha);
      if (status === "CANCELLED" && !activeRequest) {
        this.cancelLiveReviewJobsForHead(repositoryId, pullRequestNumber, headSha, "request_not_active");
        return null;
      }
      if (!ciAllowsReview(requiresPassedCi(repository), status, false, existingAuthority)) {
        const code = status === "PENDING" ? "ci_running" : "ci_not_authorized";
        this.cancelLiveReviewJobsForHead(repositoryId, pullRequestNumber, headSha, code);
        return null;
      }
      if (!identity) {
        throw new TypeError("current base SHA and review policy identity are required");
      }
      const fingerprint = ciFingerprint(headSha, status, running, authorizationFingerprint ?? identity.ciFingerprint);
      return this.enqueueReviewForPassedHead(
        repositoryId,
        pullRequestNumber,
        headSha,
        {
          ...identity,
          ...(existingRequest?.request_authority === "manual" && existingRequest.request_epoch !== null
            ? { requestEpoch: existingRequest.request_epoch }
            : {}),
          ciFingerprint: fingerprint,
        },
        snapshotId,
        force,
        priority,
        existingAuthority,
      );
    });
  }

  /** Returns each PR's latest exact-head observation that can still affect a review. */
  listPendingCiObservations(
    limit = REVIEW_REQUEST_RECONCILIATION_LIMIT,
    pollableOnly = false,
  ): readonly PendingCiObservation[] {
    if (!Number.isSafeInteger(limit) || limit < 1)
      throw new TypeError("pending CI observation limit must be a positive safe integer");
    const rows = this.database.sqlite
      .query<
        {
          repository_id: string;
          pull_request_number: number;
          head_sha: string;
          review_request_at: string | null;
          request_epoch: string | null;
          ci_fingerprint: string | null;
          request_authority: "assignment" | "manual" | null;
        },
        [number, number]
      >(`WITH latest_ci_by_pr AS (
      SELECT repository_id, pull_request_number, MAX(rowid) AS rowid
      FROM ci_snapshots GROUP BY repository_id, pull_request_number
    ), latest_ci_by_head AS (
      SELECT repository_id, pull_request_number, head_sha, MAX(rowid) AS rowid
      FROM ci_snapshots GROUP BY repository_id, pull_request_number, head_sha
    ), authorities AS (
      SELECT requests.repository_id, requests.pull_request_number, requests.head_sha,
        COALESCE(requests.requested_at, requests.observed_at) AS review_request_at, requests.request_epoch
      FROM review_requests AS requests WHERE requests.cleared_at IS NULL
      UNION
      SELECT jobs.repository_id, jobs.pull_request_number, jobs.head_sha, NULL, jobs.request_epoch
      FROM review_jobs AS jobs WHERE jobs.request_authority = 'manual'
        AND NOT EXISTS (SELECT 1 FROM review_requests requests WHERE requests.repository_id = jobs.repository_id
          AND requests.pull_request_number = jobs.pull_request_number AND requests.cleared_at IS NULL)
      UNION
      SELECT current.repository_id, current.pull_request_number, current.head_sha, NULL, NULL
      FROM latest_ci_by_pr AS latest JOIN ci_snapshots AS current ON current.rowid = latest.rowid
      WHERE NOT EXISTS (SELECT 1 FROM review_requests requests WHERE requests.repository_id = current.repository_id
          AND requests.pull_request_number = current.pull_request_number AND requests.cleared_at IS NULL)
    )
    SELECT current.repository_id, current.pull_request_number, current.head_sha,
      authorities.review_request_at, authorities.request_epoch, current.authorization_fingerprint AS ci_fingerprint,
      (SELECT jobs.request_authority FROM review_jobs AS jobs WHERE jobs.repository_id = current.repository_id
        AND jobs.pull_request_number = current.pull_request_number AND jobs.head_sha = current.head_sha
        ORDER BY jobs.requested_at DESC LIMIT 1) AS request_authority
    FROM authorities JOIN ci_snapshots AS current ON current.repository_id = authorities.repository_id
      AND current.pull_request_number = authorities.pull_request_number AND current.head_sha = authorities.head_sha
      JOIN latest_ci_by_head AS latest ON latest.rowid = current.rowid
    WHERE current.status IN ('PENDING','FAILED','PASSED')
      AND (? = 0 OR authorities.review_request_at IS NOT NULL OR EXISTS (
        SELECT 1 FROM review_jobs AS admitted WHERE admitted.repository_id = current.repository_id
          AND admitted.pull_request_number = current.pull_request_number AND lower(admitted.head_sha) = lower(current.head_sha)
          AND admitted.state IN ('QUEUED','RUNNING')
      ))
    ORDER BY authorities.review_request_at IS NULL, current.rowid LIMIT ?`)
      .all(pollableOnly ? 1 : 0, Math.min(limit, REVIEW_REQUEST_RECONCILIATION_LIMIT));
    return rows
      .filter((row) => this.activeOperatorStopForPullRequest(row.repository_id, row.pull_request_number) === undefined)
      .map((row) => ({
        repositoryId: row.repository_id,
        pullRequestNumber: row.pull_request_number,
        headSha: row.head_sha,
        ...(row.review_request_at === null ? {} : { reviewRequestAt: row.review_request_at }),
        ...(row.request_authority === "manual" ? { requestAuthority: "manual" as const } : {}),
      }));
  }
  getCompletedReviewDetail(repositoryId: string, pullRequestNumber: number, headSha: string): JsonValue | undefined {
    const row = this.database.sqlite
      .query<{ detail_json: string }, [string, number, string]>(
        "SELECT runs.detail_json FROM review_runs AS runs JOIN review_jobs AS jobs ON jobs.id = runs.job_id WHERE jobs.repository_id = ? AND jobs.pull_request_number = ? AND jobs.head_sha = ? AND runs.state = 'COMPLETED' AND runs.detail_json IS NOT NULL ORDER BY runs.attempt DESC LIMIT 1",
      )
      .get(repositoryId, pullRequestNumber, headSha);
    return row === null || row === undefined ? undefined : (JSON.parse(row.detail_json) as JsonValue);
  }
  getReviewIdentity(repositoryId: string, pullRequestNumber: number, headSha: string): ReviewIdentity | undefined {
    const row = this.database.sqlite
      .query<
        {
          base_sha: string;
          review_config_id: string;
          policy_digest: string | null;
          observed_description_digest: string | null;
          projection_digest: string | null;
        },
        [string, number, string]
      >(
        "SELECT base_sha, review_config_id, policy_digest, observed_description_digest, projection_digest FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? ORDER BY requested_at DESC LIMIT 1",
      )
      .get(repositoryId, pullRequestNumber, headSha);
    return row === null || row === undefined
      ? undefined
      : {
          baseSha: row.base_sha,
          reviewConfigId: row.review_config_id,
          ...(row.policy_digest === null ? {} : { policyDigest: row.policy_digest }),
          ...(row.observed_description_digest === null
            ? {}
            : { observedDescriptionDigest: row.observed_description_digest.toLowerCase() }),
          ...(row.projection_digest === null ? {} : { projectionDigest: row.projection_digest.toLowerCase() }),
        };
  }

  /** Builds the stable exact-head/request/CI evidence epoch for admission. */
  getReviewEvidenceEpoch(
    repositoryId: string,
    pullRequestNumber: number,
    headSha: string,
    identity: ReviewIdentity,
    snapshotId?: string,
  ): ReviewEvidenceEpoch {
    const request = this.database.sqlite
      .query<
        { request_epoch: string | null; requested_at: string | null; observed_at: string },
        [string, number, string]
      >(
        "SELECT request_epoch, requested_at, observed_at FROM review_requests WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND cleared_at IS NULL",
      )
      .get(repositoryId, pullRequestNumber, headSha);
    const snapshot =
      snapshotId === undefined
        ? this.database.sqlite
            .query<
              { authorization_fingerprint: string | null; status: CiStatus; running: number },
              [string, number, string]
            >(
              "SELECT authorization_fingerprint, status, running FROM ci_snapshots WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? ORDER BY rowid DESC LIMIT 1",
            )
            .get(repositoryId, pullRequestNumber, headSha)
        : this.database.sqlite
            .query<{ authorization_fingerprint: string | null; status: CiStatus; running: number }, [string]>(
              "SELECT authorization_fingerprint, status, running FROM ci_snapshots WHERE id = ?",
            )
            .get(snapshotId);
    const requestEpoch =
      identity.requestEpoch ?? request?.request_epoch ?? request?.requested_at ?? request?.observed_at;
    const fingerprint =
      identity.ciFingerprint ??
      snapshot?.authorization_fingerprint ??
      (snapshot == null ? undefined : ciFingerprint(headSha, snapshot.status, snapshot.running === 1));
    const descriptionIdentity = normalizedDescriptionIdentity(identity);
    return evidenceEpoch({
      repositoryId,
      pullRequestNumber,
      headSha,
      baseSha: identity.baseSha,
      reviewConfigId: identity.reviewConfigId,
      policyDigest: identity.policyDigest ?? identity.reviewConfigId,
      ...(requestEpoch === undefined ? {} : { requestEpoch }),
      ...(fingerprint === undefined ? {} : { ciFingerprint: fingerprint }),
      ...descriptionIdentity,
    });
  }

  /** Explicitly re-evaluates a completed review after a policy-relevant review event. */
  requeueCompletedReviewForExactHead(
    repositoryId: string,
    pullRequestNumber: number,
    headSha: string,
  ): ReviewJob | null {
    return this.database.transaction(() => {
      const repository = this.getEnabledRepository(repositoryId);
      if (!repository) return null;
      if (this.activeOperatorStopForPullRequest(repositoryId, pullRequestNumber) !== undefined) return null;
      const request = this.database.sqlite
        .query<{ cleared_at: string | null }, [string, number, string]>(
          "SELECT cleared_at FROM review_requests WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ?",
        )
        .get(repositoryId, pullRequestNumber, headSha);
      if (request && request.cleared_at !== null) return null;
      const current = this.database.sqlite
        .query<{ id: string; head_sha: string; status: CiStatus; running: number }, [string, number]>(
          "SELECT id, head_sha, status, running FROM ci_snapshots WHERE repository_id = ? AND pull_request_number = ? ORDER BY rowid DESC LIMIT 1",
        )
        .get(repositoryId, pullRequestNumber);
      if (
        !current ||
        current.head_sha !== headSha ||
        current.running === 1 ||
        (requiresPassedCi(repository) && current.status !== "PASSED")
      )
        return null;
      const completed = this.database.sqlite
        .query<JobRow, [string, number, string]>(
          "SELECT id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, priority, requested_at, evidence_epoch, request_epoch, ci_fingerprint, policy_digest, observed_description_digest, projection_digest, completion_code, retry_not_before, request_authority FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND state = 'COMPLETED' ORDER BY finished_at DESC LIMIT 1",
        )
        .get(repositoryId, pullRequestNumber, headSha);
      if (!completed) return null;
      if (
        !descriptionIdentityIsCurrent({
          observedDescriptionDigest: completed.observed_description_digest ?? null,
          projectionDigest: completed.projection_digest ?? null,
        })
      )
        return null;
      const conflicting = this.database.sqlite
        .query<{ id: string }, [string, number, string]>(
          "SELECT id FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND id != ? AND state IN ('QUEUED', 'RUNNING') LIMIT 1",
        )
        .get(repositoryId, pullRequestNumber, completed.id);
      if (conflicting !== null && conflicting !== undefined) {
        this.auditLiveConstraintOutcome(
          repositoryId,
          pullRequestNumber,
          "requeue_completed_blocked_live_job",
          completed.id,
          conflicting.id,
        );
        return null;
      }
      const epoch = this.getReviewEvidenceEpoch(
        repositoryId,
        pullRequestNumber,
        headSha,
        {
          baseSha: completed.base_sha,
          reviewConfigId: completed.review_config_id,
          ...(completed.policy_digest === null || completed.policy_digest === undefined
            ? {}
            : { policyDigest: completed.policy_digest }),
          ...(completed.observed_description_digest === null || completed.observed_description_digest === undefined
            ? {}
            : { observedDescriptionDigest: completed.observed_description_digest }),
          ...(completed.projection_digest === null || completed.projection_digest === undefined
            ? {}
            : { projectionDigest: completed.projection_digest }),
        },
        current.id,
      );
      if (
        completed.evidence_epoch !== null &&
        completed.evidence_epoch !== undefined &&
        completed.evidence_epoch === epoch.digest
      )
        return null;
      const requestedAt = this.nextQueueRequestedAt(completed.id);
      const result = this.database.sqlite
        .query(
          "UPDATE review_jobs SET state = 'QUEUED', requested_at = ?, started_at = NULL, finished_at = NULL, error = NULL, completion_code = NULL, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL, ci_snapshot_id = ?, evidence_epoch = ?, request_epoch = ?, ci_fingerprint = ? WHERE id = ? AND state = 'COMPLETED'",
        )
        .run(
          requestedAt,
          current.id,
          epoch.digest,
          epoch.requestEpoch ?? null,
          epoch.ciFingerprint ?? null,
          completed.id,
        );
      return result.changes === 1
        ? {
            ...mapJob(completed),
            state: "QUEUED",
            requestedAt,
            evidenceEpoch: epoch.digest,
            ...(epoch.requestEpoch === undefined ? {} : { requestEpoch: epoch.requestEpoch }),
            ...(epoch.ciFingerprint === undefined ? {} : { ciFingerprint: epoch.ciFingerprint }),
          }
        : null;
    });
  }
  /**
   * The head's latest material transition into revoked CI authority under the
   * current policy, or nothing when passed CI is not required or CI was never
   * revoked for the head.
   */
  private latestCiRevocationTransition(
    repository: Readonly<{ requirePassedCi?: boolean }>,
    repositoryId: string,
    pullRequestNumber: number,
    headSha: string,
  ): { authorization_fingerprint: string | null; status: CiStatus; running: number; rowid: number } | null {
    if (!requiresPassedCi(repository)) return null;
    return this.database.sqlite
      .query<
        { authorization_fingerprint: string | null; status: CiStatus; running: number; rowid: number },
        [string, number, string]
      >(`SELECT snapshot.authorization_fingerprint, snapshot.status, snapshot.running, snapshot.rowid
      FROM ci_snapshots snapshot JOIN repositories ON repositories.id = snapshot.repository_id
      WHERE snapshot.repository_id = ? AND snapshot.pull_request_number = ?
        AND snapshot.head_sha = ? AND snapshot.status <> 'PASSED'
        AND (repositories.review_config_id IS NULL OR snapshot.review_config_id IS NULL OR snapshot.review_config_id = repositories.review_config_id)
        AND (repositories.policy_digest IS NULL OR snapshot.policy_digest IS NULL OR snapshot.policy_digest = repositories.policy_digest)
        AND NOT EXISTS (SELECT 1 FROM ci_snapshots prior WHERE prior.repository_id = snapshot.repository_id
          AND prior.pull_request_number = snapshot.pull_request_number AND prior.head_sha = snapshot.head_sha
          AND (repositories.review_config_id IS NULL OR prior.review_config_id IS NULL OR prior.review_config_id = repositories.review_config_id)
          AND (repositories.policy_digest IS NULL OR prior.policy_digest IS NULL OR prior.policy_digest = repositories.policy_digest)
          AND prior.rowid = (SELECT MAX(previous.rowid) FROM ci_snapshots previous
            WHERE previous.repository_id = snapshot.repository_id AND previous.pull_request_number = snapshot.pull_request_number
              AND previous.head_sha = snapshot.head_sha AND previous.rowid < snapshot.rowid
              AND (repositories.review_config_id IS NULL OR previous.review_config_id IS NULL OR previous.review_config_id = repositories.review_config_id)
              AND (repositories.policy_digest IS NULL OR previous.policy_digest IS NULL OR previous.policy_digest = repositories.policy_digest))
          AND prior.status = snapshot.status AND prior.running = snapshot.running
          AND prior.authorization_fingerprint IS snapshot.authorization_fingerprint)
      ORDER BY snapshot.rowid DESC LIMIT 1`)
      .get(repositoryId, pullRequestNumber, headSha);
  }

  /** Whether the job's latest attempt is the worker-shutdown interruption the startup replay looks for. */
  private reviewJobWasInterruptedByWorkerShutdown(jobId: string): boolean {
    const interrupted = this.database.sqlite
      .query<{ id: string }, [string]>(
        `SELECT jobs.id FROM review_jobs AS jobs WHERE jobs.id = ? AND ${workerShutdownInterruptedReviewSql}`,
      )
      .get(jobId);
    return interrupted !== null && interrupted !== undefined;
  }

  /** Whether the CI snapshot a job last ran under is newer than the head's latest CI revocation. */
  private reviewJobRanAfterLatestCiRevocation(
    repository: Readonly<{ requirePassedCi?: boolean }>,
    job: Pick<JobRow, "id" | "repository_id" | "pull_request_number" | "head_sha">,
  ): boolean {
    const revocation = this.latestCiRevocationTransition(
      repository,
      job.repository_id,
      job.pull_request_number,
      job.head_sha,
    );
    if (revocation === null || revocation === undefined) return true;
    const ranUnder = this.database.sqlite
      .query<{ rowid: number }, [string]>(
        "SELECT snapshot.rowid FROM review_jobs AS jobs JOIN ci_snapshots AS snapshot ON snapshot.id = jobs.ci_snapshot_id WHERE jobs.id = ?",
      )
      .get(job.id);
    return ranUnder !== null && ranUnder !== undefined && revocation.rowid < ranUnder.rowid;
  }

  /**
   * Binds a raw CI authorization fingerprint to the head's latest material
   * transition into revoked CI authority. A job row holds either form of the
   * same authorization: admission stores this bound form and a claim seals the
   * raw fingerprint of the snapshot it ran under.
   */
  private revocationBoundCiFingerprint(
    repository: Readonly<{ requirePassedCi?: boolean }>,
    repositoryId: string,
    pullRequestNumber: number,
    headSha: string,
    baseFingerprint: string,
  ): string {
    const lastRevocationTransition = this.latestCiRevocationTransition(
      repository,
      repositoryId,
      pullRequestNumber,
      headSha,
    );
    // Bind only the latest material transition into revoked CI authority.
    // Equivalent polling rows compare equal to their predecessor and cannot
    // churn the evidence epoch, while a real pass→revoke→pass cycle can
    // authorize one fresh evaluation. When passed CI is not required, failed
    // or pending CI does not revoke authority: retain the raw fingerprint
    // used at claim time so identical observations cannot requeue the job.
    return lastRevocationTransition == null
      ? baseFingerprint
      : sha256Hex(
          canonicalizeJson({
            current: baseFingerprint,
            lastRevocation:
              lastRevocationTransition.authorization_fingerprint ??
              ciFingerprint(headSha, lastRevocationTransition.status, lastRevocationTransition.running === 1),
            transition: lastRevocationTransition.rowid,
          }),
        );
  }

  enqueueReviewForPassedHead(
    repositoryId: string,
    pullRequestNumber: number,
    headSha: string,
    identity?: ReviewIdentity,
    snapshotId?: string,
    force = false,
    priority = 0,
    requestAuthority: "assignment" | "manual" = "assignment",
  ): ReviewJob | null {
    if (!identity?.baseSha || !identity.reviewConfigId)
      throw new TypeError("current base SHA and review policy identity are required");
    if (!Number.isSafeInteger(priority) || priority < -100 || priority > 100)
      throw new TypeError("review priority must be an integer between -100 and 100");
    const requestedDescriptionIdentity = normalizedDescriptionIdentity(identity);
    const carriesDescriptionIdentity =
      requestedDescriptionIdentity.observedDescriptionDigest !== undefined ||
      requestedDescriptionIdentity.projectionDigest !== undefined;
    if (carriesDescriptionIdentity && !descriptionIdentityIsCurrent(requestedDescriptionIdentity))
      throw new TypeError("review admission requires both description digests");
    return this.database.transaction(() => {
      const repository = this.getEnabledRepository(repositoryId);
      if (!repository) return null;
      if (this.activeOperatorStopForPullRequest(repositoryId, pullRequestNumber) !== undefined) return null;
      const effectiveAuthority = requestAuthority;
      const existing = this.database.sqlite
        .query<JobRow, [string, number, string, string, string]>(
          "SELECT id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, priority, requested_at, finished_at, evidence_epoch, request_epoch, ci_fingerprint, policy_digest, observed_description_digest, projection_digest, completion_code, retry_not_before, request_authority FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND base_sha = ? AND review_config_id = ?",
        )
        .get(repositoryId, pullRequestNumber, headSha, identity.baseSha, identity.reviewConfigId);
      const admittedLive =
        existing !== null && existing !== undefined && (existing.state === "QUEUED" || existing.state === "RUNNING");
      const removedRequest = this.database.sqlite
        .query<{ cleared_at: string | null }, [string, number, string]>(
          "SELECT cleared_at FROM review_requests WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ?",
        )
        .get(repositoryId, pullRequestNumber, headSha);
      // Projection-only clear evidence blocks a fresh automatic admission but
      // never revokes exact-head analysis that was already admitted. Lifecycle
      // closure/draft handling owns cancellation of live work.
      if (effectiveAuthority !== "manual" && removedRequest && removedRequest.cleared_at !== null && !admittedLive)
        return null;
      const activeRequest = this.database.sqlite
        .query<{ head_sha: string }, [string, number]>(
          "SELECT head_sha FROM review_requests WHERE repository_id = ? AND pull_request_number = ? AND cleared_at IS NULL",
        )
        .get(repositoryId, pullRequestNumber);
      if (
        effectiveAuthority !== "manual" &&
        activeRequest !== null &&
        activeRequest !== undefined &&
        activeRequest.head_sha.toLowerCase() !== headSha.toLowerCase()
      )
        return null;
      const current = this.database.sqlite
        .query<
          { id: string; head_sha: string; status: CiStatus; running: number; authorization_fingerprint: string | null },
          [string, number]
        >(
          "SELECT id, head_sha, status, running, authorization_fingerprint FROM ci_snapshots WHERE repository_id = ? AND pull_request_number = ? ORDER BY rowid DESC LIMIT 1",
        )
        .get(repositoryId, pullRequestNumber);
      if (
        !current ||
        current.head_sha.toLowerCase() !== headSha.toLowerCase() ||
        !ciAllowsReview(requiresPassedCi(repository), current.status, current.running === 1, effectiveAuthority)
      )
        return null;
      const baseFingerprint =
        identity.ciFingerprint ??
        current.authorization_fingerprint ??
        ciFingerprint(headSha, current.status, current.running === 1);
      const fingerprint = this.revocationBoundCiFingerprint(
        repository,
        repositoryId,
        pullRequestNumber,
        headSha,
        baseFingerprint,
      );
      // An unresolved same-head review POST keeps its original job and epoch.
      // Automatic rediscovery must not mint a new evidence epoch or overwrite
      // the terminal owner row, whether or not CI authority changed meanwhile:
      // the publication fence stays closed until the prior action settles, so
      // an admitted successor could only analyze, reserve, and be rejected.
      // The successor waits for reconciliation; once the action is CONFIRMED or
      // ABSENT the next CI observation is evaluated normally. Manual admission
      // is fenced separately below.
      if (effectiveAuthority !== "manual") {
        const unresolvedPost = this.database.sqlite
          .query<{ id: string }, [string, number, string]>(`SELECT actions.id
            FROM action_reservations AS actions
            JOIN review_publication_intents AS intents ON intents.id = actions.publication_intent_id
            WHERE actions.repository_id = ? AND actions.pull_request_number = ?
              AND lower(actions.head_sha) = lower(?) AND intents.channel = 'review'
              AND actions.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING')
            LIMIT 1`)
          .get(repositoryId, pullRequestNumber, headSha);
        if (unresolvedPost !== null && unresolvedPost !== undefined)
          return existing === null || existing === undefined ? null : mapJob(existing);
      }
      const descriptionIdentity =
        requestedDescriptionIdentity.observedDescriptionDigest === undefined &&
        requestedDescriptionIdentity.projectionDigest === undefined &&
        existing !== null &&
        existing !== undefined &&
        typeof existing.observed_description_digest === "string" &&
        typeof existing.projection_digest === "string"
          ? {
              observedDescriptionDigest: existing.observed_description_digest.toLowerCase(),
              projectionDigest: existing.projection_digest.toLowerCase(),
            }
          : requestedDescriptionIdentity;
      const descriptionIdentityMatches =
        existing === null || existing === undefined
          ? false
          : (existing.observed_description_digest?.toLowerCase() ?? undefined) ===
              (descriptionIdentity.observedDescriptionDigest ?? undefined) &&
            (existing.projection_digest?.toLowerCase() ?? undefined) ===
              (descriptionIdentity.projectionDigest ?? undefined);
      const policyDigest = identity.policyDigest ?? identity.reviewConfigId;
      const request = this.database.sqlite
        .query<
          { request_epoch: string | null; requested_at: string | null; observed_at: string },
          [string, number, string]
        >(
          "SELECT request_epoch, requested_at, observed_at FROM review_requests WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND cleared_at IS NULL",
        )
        .get(repositoryId, pullRequestNumber, headSha);
      const durableRequestEpoch = request?.request_epoch ?? request?.requested_at ?? request?.observed_at;
      // An admitted automatic attempt keeps its original request epoch. A
      // same-head projection update (or projection-only clear) cannot reset
      // analysis that already passed the independent base, policy,
      // description, and CI authorization gates above. A genuine CI
      // fingerprint change remains an independent guard; the row may hold the
      // raw claim-time fingerprint or its revocation-bound admission form.
      const preservesAdmittedEpoch =
        admittedLive &&
        effectiveAuthority !== "manual" &&
        existing !== null &&
        existing !== undefined &&
        existing.request_epoch !== null &&
        descriptionIdentityMatches &&
        (existing.policy_digest ?? null) === policyDigest &&
        (existing.ci_fingerprint === fingerprint || existing.ci_fingerprint === baseFingerprint);
      if (
        effectiveAuthority !== "manual" &&
        !preservesAdmittedEpoch &&
        identity.requestEpoch !== undefined &&
        durableRequestEpoch !== identity.requestEpoch
      )
        return null;
      const requestEpoch = preservesAdmittedEpoch
        ? (existing?.request_epoch ?? undefined)
        : (identity.requestEpoch ?? request?.request_epoch ?? request?.requested_at ?? request?.observed_at);
      if (this.hasEffectiveFormalReview(repositoryId, pullRequestNumber, headSha, requestEpoch)) return null;
      const epoch = evidenceEpoch({
        repositoryId,
        pullRequestNumber,
        headSha,
        baseSha: identity.baseSha,
        reviewConfigId: identity.reviewConfigId,
        policyDigest,
        ...(requestEpoch === undefined ? {} : { requestEpoch }),
        ciFingerprint: fingerprint,
        ...descriptionIdentity,
      });
      if (effectiveAuthority === "manual" && this.manualAdmissionPublicationFenced(repositoryId, pullRequestNumber))
        return null;
      if (
        existing !== null &&
        existing.state === "RUNNING" &&
        this.database.sqlite
          .query<{ id: string }, [string, string | null]>(
            "SELECT id FROM action_reservations WHERE owner_job_id = ? AND owner_job_epoch IS ? AND state IN ('POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED','ABSENT') LIMIT 1",
          )
          .get(existing.id, existing.evidence_epoch ?? null) !== null
      )
        return mapJob(existing);
      if (effectiveAuthority !== "manual") {
        const covered = this.database.sqlite
          .query<{ covered: number }, [string, number, string, string, string, string, string | null, string | null]>(
            `SELECT ${confirmedReviewAnswersProjectedRequestSql} AS covered FROM (
              SELECT ? AS repository_id, ? AS pull_request_number, ? AS head_sha, ? AS base_sha,
                ? AS review_config_id, ? AS policy_digest, ? AS observed_description_digest, ? AS projection_digest
            ) AS intents`,
          )
          .get(
            repositoryId,
            pullRequestNumber,
            headSha,
            identity.baseSha,
            identity.reviewConfigId,
            policyDigest,
            descriptionIdentity.observedDescriptionDigest ?? null,
            descriptionIdentity.projectionDigest ?? null,
          );
        if (covered?.covered === 1)
          return existing?.state === "COMPLETED" && existing.completion_code === "completed_publication"
            ? mapJob(existing)
            : null;
      }
      if (
        existing !== null &&
        existing.state === "COMPLETED" &&
        (existing.completion_code === "completed_publication" ||
          existing.completion_code === "gjc_formal_review_submitted" ||
          existing.completion_code === "remote_review_verified") &&
        descriptionIdentityMatches &&
        (requestEpoch === undefined ||
          (existing.request_epoch !== null &&
            existing.request_epoch !== undefined &&
            Date.parse(requestEpoch) <= Date.parse(existing.request_epoch)))
      )
        return mapJob(existing);
      if (
        existing !== null &&
        existing.state === "RUNNING" &&
        descriptionIdentityMatches &&
        (existing.request_epoch ?? null) === (epoch.requestEpoch ?? null)
      ) {
        this.cancelLiveReviewJobs(repositoryId, pullRequestNumber, "head_changed", existing.id);
        // The claim sealed the raw fingerprint into the identity its worker
        // publishes under. Rediscovery of that same authorization must not
        // swap in the revocation-bound form: the exact-owner publication
        // checks compare the row with the sealed identity.
        const runningFingerprint = existing.ci_fingerprint === baseFingerprint ? baseFingerprint : fingerprint;
        this.database.sqlite
          .query("UPDATE review_jobs SET ci_snapshot_id = ?, ci_fingerprint = ? WHERE id = ? AND state = 'RUNNING'")
          .run(current.id, runningFingerprint, existing.id);
        return { ...mapJob(existing), ciFingerprint: runningFingerprint };
      }
      if (existing !== null && existing.state === "RUNNING" && existing.evidence_epoch === epoch.digest) {
        this.cancelLiveReviewJobs(repositoryId, pullRequestNumber, "head_changed", existing.id);
        return mapJob(existing);
      }
      if (existing !== null && existing.state === "RUNNING")
        this.cancelLiveReviewJob(existing.id, "head_changed", "head_changed");
      this.cancelLiveReviewJobs(repositoryId, pullRequestNumber, "head_changed", existing?.id);
      // A terminal controller/publication result owns its evidence epoch. A
      // repeated webhook/poll/CI row may not re-admit it, even when callers
      // pass the historical `force` flag. Only a materially newer request,
      // CI authorization, head, base, policy, or description identity changes
      // the epoch.
      //
      // A claim reseals the epoch from the raw fingerprint of the snapshot it
      // ran under, while `epoch` binds that fingerprint to the head's latest
      // CI revocation. The claimed row therefore owns this evidence as well
      // when its raw epoch matches and it ran after that revocation; a
      // revocation newer than its snapshot is the pass→revoke→pass cycle that
      // authorizes one fresh evaluation. A worker-shutdown interruption is not
      // a result: the startup replay skips it after a quick restart, and this
      // observation is then what runs the review of the still-open request.
      //
      // A failed operator retry owns it too. Its row carries the retry's own
      // request epoch, so it differs from this observation by that epoch
      // alone; when the retry is not older than the request observed here,
      // the request has had its answer and only the operator, or a newer
      // request, runs the review again.
      const failedRetryRequestEpoch =
        existing !== null &&
        existing !== undefined &&
        effectiveAuthority !== "manual" &&
        existing.state === "FAILED" &&
        existing.request_authority === "manual" &&
        existing.request_epoch !== null &&
        existing.request_epoch !== undefined &&
        requestEpoch !== undefined &&
        Date.parse(requestEpoch) <= Date.parse(existing.request_epoch)
          ? existing.request_epoch
          : undefined;
      const ownsEvidenceEpoch =
        existing !== null &&
        existing !== undefined &&
        [
          epoch,
          ...(failedRetryRequestEpoch === undefined ? [] : [{ ...epoch, requestEpoch: failedRetryRequestEpoch }]),
        ].some(
          (candidate) =>
            existing.evidence_epoch === evidenceEpoch(candidate).digest ||
            (fingerprint !== baseFingerprint &&
              existing.evidence_epoch === evidenceEpoch({ ...candidate, ciFingerprint: baseFingerprint }).digest &&
              !this.reviewJobWasInterruptedByWorkerShutdown(existing.id) &&
              this.reviewJobRanAfterLatestCiRevocation(repository, existing)),
        );
      if (existing !== null && existing !== undefined && ownsEvidenceEpoch) {
        // Equivalent CI rediscovery advances the queued job's authorization
        // pointer without advancing its evidence epoch. Otherwise the claim
        // query rejects the job because its older snapshot has a newer sibling.
        if (existing.state === "QUEUED") {
          this.database.sqlite
            .query(
              "UPDATE review_jobs SET ci_snapshot_id = ?, ci_fingerprint = ?, retry_not_before = NULL, error = CASE WHEN completion_code = 'ci_running' THEN NULL ELSE error END, completion_code = CASE WHEN completion_code = 'ci_running' THEN NULL ELSE completion_code END WHERE id = ? AND state = 'QUEUED'",
            )
            .run(snapshotId ?? current.id, fingerprint, existing.id);
        }
        return mapJob(existing);
      }
      if (existing !== null && (existing.evidence_epoch === null || existing.evidence_epoch === undefined)) {
        // Legacy terminal rows have no trustworthy epoch. Keep them terminal;
        // a new request/head/policy identity creates a new durable row.
        if (!force || existing.state !== "QUEUED") return mapJob(existing);
      }
      if (existing) {
        const requestedAt = this.nextQueueRequestedAt(existing.id);
        this.database.sqlite
          .query(
            "UPDATE review_runs SET state = 'CANCELLED', finished_at = ?, error = 'superseded_evidence_epoch', outcome_kind = 'claim_cancelled', outcome_code = 'superseded_evidence_epoch', phase = 'admission' WHERE job_id = ? AND state = 'RUNNING'",
          )
          .run(now(), existing.id);
        this.database.sqlite
          .query(
            "UPDATE review_jobs SET state = 'QUEUED', priority = ?, requested_at = ?, started_at = NULL, finished_at = NULL, error = NULL, completion_code = NULL, retry_not_before = NULL, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL, ci_snapshot_id = ?, evidence_epoch = ?, request_epoch = ?, ci_fingerprint = ?, policy_digest = ?, observed_description_digest = COALESCE(?, observed_description_digest), projection_digest = COALESCE(?, projection_digest), request_authority = ? WHERE id = ?",
          )
          .run(
            priority,
            requestedAt,
            snapshotId ?? current.id,
            epoch.digest,
            requestEpoch ?? null,
            fingerprint,
            policyDigest,
            descriptionIdentity.observedDescriptionDigest ?? null,
            descriptionIdentity.projectionDigest ?? null,
            effectiveAuthority,
            existing.id,
          );
        return {
          ...mapJob(existing),
          state: "QUEUED",
          priority,
          requestedAt,
          evidenceEpoch: epoch.digest,
          ...(requestEpoch === undefined ? {} : { requestEpoch }),
          ciFingerprint: fingerprint,
          policyDigest,
          ...(descriptionIdentity.observedDescriptionDigest === undefined
            ? {}
            : { observedDescriptionDigest: descriptionIdentity.observedDescriptionDigest }),
          ...(descriptionIdentity.projectionDigest === undefined
            ? {}
            : { projectionDigest: descriptionIdentity.projectionDigest }),
          requestAuthority: effectiveAuthority,
        };
      }
      const blockingLive = this.database.sqlite
        .query<{ id: string }, [string, number]>(
          "SELECT id FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND state IN ('QUEUED', 'RUNNING') LIMIT 1",
        )
        .get(repositoryId, pullRequestNumber);
      if (blockingLive !== null && blockingLive !== undefined) {
        this.auditLiveConstraintOutcome(
          repositoryId,
          pullRequestNumber,
          "enqueue_blocked_live_job",
          undefined,
          blockingLive.id,
        );
        return null;
      }
      const job: ReviewJob = {
        id: randomUUID(),
        repositoryId,
        pullRequestNumber,
        headSha,
        baseSha: identity.baseSha,
        reviewConfigId: identity.reviewConfigId,
        state: "QUEUED",
        priority,
        requestedAt: now(),
        evidenceEpoch: epoch.digest,
        ...(requestEpoch === undefined ? {} : { requestEpoch }),
        ciFingerprint: fingerprint,
        policyDigest,
        ...(descriptionIdentity.observedDescriptionDigest === undefined
          ? {}
          : { observedDescriptionDigest: descriptionIdentity.observedDescriptionDigest }),
        ...(descriptionIdentity.projectionDigest === undefined
          ? {}
          : { projectionDigest: descriptionIdentity.projectionDigest }),
        requestAuthority: effectiveAuthority,
      };
      this.database.sqlite
        .query(
          "INSERT INTO review_jobs (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, ci_snapshot_id, state, priority, requested_at, evidence_epoch, request_epoch, ci_fingerprint, policy_digest, observed_description_digest, projection_digest, request_authority) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          job.id,
          job.repositoryId,
          job.pullRequestNumber,
          job.headSha,
          job.baseSha,
          job.reviewConfigId,
          snapshotId ?? current.id,
          job.state,
          job.priority,
          job.requestedAt,
          epoch.digest,
          requestEpoch ?? null,
          fingerprint,
          policyDigest,
          descriptionIdentity.observedDescriptionDigest ?? null,
          descriptionIdentity.projectionDigest ?? null,
          effectiveAuthority,
        );
      return job;
    });
  }

  claimNextReviewJob(leaseMs = DEFAULT_LEASE_MS): ReviewJob | null {
    // Empty polls must not reserve the WAL writer or rebuild operator-stop
    // history. Admission may race this read; the next poll will observe it.
    // A positive result grants no authority: all claim checks remain inside
    // the immediate transaction below, including concurrent-worker exclusion.
    const candidate = this.database.sqlite
      .query<{ id: string }, [string]>(`SELECT id FROM review_jobs
        WHERE state = 'QUEUED'
          OR (state = 'RUNNING' AND claim_token IS NOT NULL AND lease_expires_at <= ?)
        LIMIT 1`)
      .get(now());
    if (candidate === null) return null;
    return this.database.transaction(() => {
      // Policy reseeding and delayed CI writers may have inserted a fresh
      // queued row after an operator stop. Close those rows before the claim
      // query can allocate a lease; the stop remains scoped to the PR.
      const timestamp = now();
      for (const stop of this.activeOperatorStops()) {
        this.database.sqlite
          .query(
            `UPDATE review_jobs
             SET state = 'CANCELLED', finished_at = COALESCE(finished_at, ?),
               error = ?, completion_code = ?, heartbeat_at = NULL,
               lease_expires_at = NULL, claim_token = NULL
             WHERE repository_id = ? AND pull_request_number = ? AND state = 'QUEUED'
               AND NOT EXISTS (
                 SELECT 1 FROM action_reservations AS actions
                 WHERE actions.owner_job_id = review_jobs.id
                   AND actions.owner_job_epoch IS review_jobs.evidence_epoch
                   AND actions.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED','ABSENT')
               )`,
          )
          .run(timestamp, stop.reason, "operator_stopped", stop.repositoryId, stop.pullRequestNumber);
      }
      // Legacy rows may still be readable after migration, but they must not
      // reach a controller. Terminalize them in this transaction before any
      // claim, lease allocation, or RUNNING transition can occur.
      this.database.sqlite
        .query(`UPDATE review_jobs
        SET state = 'CANCELLED', finished_at = COALESCE(finished_at, ?),
          error = 'description_changed', completion_code = 'description_changed',
          heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL
        WHERE state = 'QUEUED'
          AND (
            observed_description_digest IS NULL
            OR length(observed_description_digest) <> 64
            OR observed_description_digest GLOB '*[^0-9a-fA-F]*'
            OR observed_description_digest <> lower(observed_description_digest)
            OR projection_digest IS NULL
            OR length(projection_digest) <> 64
            OR projection_digest GLOB '*[^0-9a-fA-F]*'
            OR projection_digest <> lower(projection_digest)
          )`)
        .run(timestamp);
      const continuation = this.database.sqlite
        .query<JobRow & { claim_token: string | null }, [string]>(`SELECT jobs.* FROM review_jobs jobs
        JOIN review_tree_job_owners_v1 owner ON owner.job_id = jobs.id AND owner.claim_token = jobs.claim_token
          AND owner.evidence_epoch = jobs.evidence_epoch
        JOIN review_agent_trees_v2 tree ON tree.id = owner.tree_id
        WHERE jobs.state = 'RUNNING' AND jobs.claim_token IS NOT NULL AND jobs.lease_expires_at <= ?
          AND tree.state = 'FINALIZING' AND NOT EXISTS (
            SELECT 1 FROM action_reservations action WHERE action.owner_job_id = jobs.id
              AND action.owner_job_epoch = jobs.evidence_epoch
              AND action.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED','ABSENT')
          ) ORDER BY jobs.requested_at, jobs.id LIMIT 1`)
        .get(timestamp);
      if (continuation?.claim_token) {
        const renewed = this.database.sqlite
          .query(
            "UPDATE review_jobs SET heartbeat_at = ?, lease_expires_at = ? WHERE id = ? AND state = 'RUNNING' AND claim_token = ? AND lease_expires_at <= ?",
          )
          .run(timestamp, leaseExpiry(leaseMs), continuation.id, continuation.claim_token, timestamp);
        if (renewed.changes === 1)
          return { ...mapJob(continuation), state: "RUNNING", claimToken: continuation.claim_token };
      }
      const durableTarget = this.getDashboardConcurrencyTarget();
      if (durableTarget !== undefined) {
        const active =
          this.database.sqlite
            .query<{ count: number }, [string]>(`SELECT COUNT(*) AS count
              FROM review_jobs AS jobs
              WHERE jobs.state = 'RUNNING'
                AND jobs.claim_token IS NOT NULL
                AND jobs.lease_expires_at > ?
                AND EXISTS (
                  SELECT 1 FROM review_runs AS runs
                  WHERE runs.job_id = jobs.id
                    AND runs.id = jobs.claim_token
                    AND runs.state = 'RUNNING'
                )`)
            .get(timestamp)?.count ?? 0;
        if (active >= durableTarget) return null;
      }
      // Resolve latest CI once per queued job. Correlating MAX(rowid) to each
      // historical snapshot instead makes candidate claims quadratic in that
      // PR's history while the immediate transaction excludes other writers.
      const job = this.database.sqlite
        .query<
          ClaimJobRow,
          [string]
        >(`SELECT review_jobs.id, review_jobs.repository_id, review_jobs.pull_request_number,
        review_jobs.head_sha, review_jobs.base_sha, review_jobs.review_config_id,
        review_jobs.state, review_jobs.priority, review_jobs.requested_at,
        review_jobs.evidence_epoch, review_jobs.request_epoch,
        review_jobs.ci_fingerprint, review_jobs.policy_digest,
        review_jobs.observed_description_digest, review_jobs.projection_digest,
        review_jobs.completion_code, review_jobs.retry_not_before, review_jobs.request_authority,
        latest_ci.id AS authorization_id,
        latest_ci.authorization_fingerprint,
        latest_ci.rowid AS authorization_rowid
      FROM review_jobs
      JOIN repositories ON repositories.id = review_jobs.repository_id
      JOIN ci_snapshots AS latest_ci ON latest_ci.rowid = (
        SELECT MAX(current.rowid) FROM ci_snapshots AS current
        WHERE current.repository_id = review_jobs.repository_id
          AND current.pull_request_number = review_jobs.pull_request_number
          AND (repositories.review_config_id IS NULL OR current.review_config_id IS NULL OR current.review_config_id = repositories.review_config_id)
          AND (repositories.policy_digest IS NULL OR current.policy_digest IS NULL OR current.policy_digest = repositories.policy_digest)
      )
      WHERE review_jobs.state = 'QUEUED'
        AND (review_jobs.retry_not_before IS NULL OR review_jobs.retry_not_before <= ?)
        AND repositories.enabled = 1
        AND (repositories.review_config_id IS NULL OR review_jobs.review_config_id = repositories.review_config_id)
        AND (repositories.policy_digest IS NULL OR review_jobs.policy_digest IS NULL OR review_jobs.policy_digest = repositories.policy_digest)
        AND lower(latest_ci.head_sha) = lower(review_jobs.head_sha)
        AND (review_jobs.request_authority = 'manual' OR latest_ci.running = 0)
        AND (review_jobs.request_authority = 'manual' OR repositories.require_passed_ci = 0 OR latest_ci.status = 'PASSED')
        AND NOT EXISTS (
          SELECT 1 FROM completed_review_snapshots AS completed
          WHERE completed.repository_id = review_jobs.repository_id
            AND completed.pull_request_number = review_jobs.pull_request_number
            AND lower(completed.head_sha) = lower(review_jobs.head_sha)
            AND completed.status = 'RESOLVED'
            AND (completed.review_state IN ('APPROVED','CHANGES_REQUESTED')
              OR (completed.review_state = 'COMMENTED' AND completed.verified_comment_review = 1))
            AND (
              completed.request_epoch = review_jobs.request_epoch
              OR (completed.request_epoch IS NULL
                AND review_jobs.request_authority = 'manual'
                AND lower(completed.head_sha) = lower(review_jobs.head_sha)
                AND julianday(CASE WHEN review_jobs.request_epoch IS NULL THEN review_jobs.requested_at
                  ELSE review_jobs.request_epoch END) <= julianday(completed.submitted_at)
                AND NOT EXISTS (
                  SELECT 1 FROM review_requests AS newer_request
                  WHERE newer_request.repository_id = review_jobs.repository_id
                    AND newer_request.pull_request_number = review_jobs.pull_request_number
                    AND lower(newer_request.head_sha) = lower(review_jobs.head_sha)
                    AND COALESCE(julianday(newer_request.request_epoch), julianday(newer_request.requested_at), julianday(newer_request.observed_at))
                      > julianday(completed.submitted_at)
                ))
            )
            AND completed.rowid = (SELECT MAX(current.rowid) FROM completed_review_snapshots AS current
              WHERE current.repository_id = completed.repository_id AND current.pull_request_number = completed.pull_request_number)
        )
        AND NOT EXISTS (
          -- A same-head review POST that is fenced or being reconciled keeps
          -- the publication fence closed, so a successor queued meanwhile (for
          -- example by a description edit, which bypasses CI admission) could
          -- only analyze, reserve, and be denied in a one-second defer loop.
          -- It waits unclaimed until that action settles. The action's own
          -- owner epoch is not a successor.
          SELECT 1 FROM action_reservations AS unresolved
          JOIN review_publication_intents AS unresolved_intents
            ON unresolved_intents.id = unresolved.publication_intent_id
          WHERE unresolved.repository_id = review_jobs.repository_id
            AND unresolved.pull_request_number = review_jobs.pull_request_number
            AND lower(unresolved.head_sha) = lower(review_jobs.head_sha)
            AND unresolved.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING')
            AND unresolved_intents.channel = 'review'
            AND NOT (unresolved.owner_job_id IS review_jobs.id
              AND unresolved.owner_job_epoch IS review_jobs.evidence_epoch)
        )
        AND (review_jobs.completion_code IS NULL
          OR review_jobs.completion_code <> 'ci_running'
          OR (latest_ci.rowid > COALESCE(
            (SELECT prior.rowid FROM ci_snapshots AS prior WHERE prior.id = review_jobs.ci_snapshot_id), -1)))
        AND (review_jobs.request_authority = 'manual' OR (
          NOT EXISTS (
            SELECT 1 FROM review_requests AS active_request
            WHERE active_request.repository_id = review_jobs.repository_id
              AND active_request.pull_request_number = review_jobs.pull_request_number
              AND active_request.cleared_at IS NULL
          )
          OR EXISTS (
            SELECT 1 FROM review_requests AS active_request
            WHERE active_request.repository_id = review_jobs.repository_id
              AND active_request.pull_request_number = review_jobs.pull_request_number
              AND active_request.cleared_at IS NULL
              AND lower(active_request.head_sha) = lower(review_jobs.head_sha)
          )
        ))
      ORDER BY review_jobs.priority DESC, review_jobs.requested_at,
        review_jobs.rowid, review_jobs.id LIMIT 1`)
        .get(now());
      if (!job) return null;
      const epoch = this.getReviewEvidenceEpoch(
        job.repository_id,
        job.pull_request_number,
        job.head_sha,
        {
          baseSha: job.base_sha,
          reviewConfigId: job.review_config_id,
          ...(job.request_epoch !== null && job.request_epoch !== undefined ? { requestEpoch: job.request_epoch } : {}),
          ...(job.policy_digest === null || job.policy_digest === undefined ? {} : { policyDigest: job.policy_digest }),
          ...(job.authorization_fingerprint === null ? {} : { ciFingerprint: job.authorization_fingerprint }),
          ...(job.observed_description_digest === null || job.observed_description_digest === undefined
            ? {}
            : { observedDescriptionDigest: job.observed_description_digest }),
          ...(job.projection_digest === null || job.projection_digest === undefined
            ? {}
            : { projectionDigest: job.projection_digest }),
        },
        job.authorization_id,
      );
      this.database.sqlite
        .query(
          "UPDATE review_jobs SET ci_snapshot_id = ?, evidence_epoch = ?, request_epoch = ?, ci_fingerprint = ?, completion_code = NULL, error = NULL WHERE id = ? AND state = 'QUEUED'",
        )
        .run(job.authorization_id, epoch.digest, epoch.requestEpoch ?? null, job.authorization_fingerprint, job.id);
      const claimJob: JobRow = {
        ...job,
        evidence_epoch: epoch.digest,
        request_epoch: epoch.requestEpoch ?? null,
        ci_fingerprint: job.authorization_fingerprint,
        completion_code: null,
        retry_not_before: null,
      };
      const startedAt = now();
      const claimToken = randomUUID();
      const result = this.database.sqlite
        .query(
          "UPDATE review_jobs SET state = 'RUNNING', started_at = ?, heartbeat_at = ?, lease_expires_at = ?, claim_token = ?, error = NULL, completion_code = NULL, retry_not_before = NULL WHERE id = ? AND state = 'QUEUED'",
        )
        .run(startedAt, startedAt, leaseExpiry(leaseMs), claimToken, job.id);
      if (result.changes !== 1) return null;
      this.database.sqlite
        .query(
          "INSERT INTO review_runs (id, job_id, attempt, state, started_at, evidence_epoch, request_epoch, ci_fingerprint, phase) VALUES (?, ?, ?, 'RUNNING', ?, ?, ?, ?, 'controller')",
        )
        .run(
          claimToken,
          job.id,
          this.nextAttempt(job.id),
          startedAt,
          claimJob.evidence_epoch ?? null,
          claimJob.request_epoch ?? null,
          claimJob.ci_fingerprint ?? null,
        );
      return { ...mapJob(claimJob), state: "RUNNING", claimToken };
    });
  }
  heartbeatReviewJob(jobId: string, claimToken: string, leaseMs = DEFAULT_LEASE_MS): ReviewHeartbeatOutcome {
    return this.database.transaction(() => {
      const timestamp = now();
      const result = this.database.sqlite
        .query(
          "UPDATE review_jobs SET heartbeat_at = ?, lease_expires_at = ? WHERE id = ? AND state = 'RUNNING' AND claim_token = ? AND lease_expires_at > ?",
        )
        .run(timestamp, leaseExpiry(leaseMs), jobId, claimToken, timestamp);
      if (result.changes === 1) return "renewed";
      const job = this.database.sqlite
        .query<{ state: JobState; claim_token: string | null; lease_expires_at: string | null }, [string]>(
          "SELECT state, claim_token, lease_expires_at FROM review_jobs WHERE id = ?",
        )
        .get(jobId);
      if (!job || job.state !== "RUNNING" || job.claim_token !== claimToken) return "revoked";
      if (job.lease_expires_at !== null && job.lease_expires_at <= timestamp) return "expired";
      throw new Error(`Review job ${jobId} heartbeat could not be classified`);
    });
  }

  getRunningReviewAttempt(jobId: string, claimToken: string): Readonly<{ runId: string; attempt: number }> | undefined {
    const row = this.database.sqlite
      .query<{ id: string; attempt: number }, [string, string]>(
        "SELECT id, attempt FROM review_runs WHERE id = ? AND job_id = ? AND state = 'RUNNING'",
      )
      .get(claimToken, jobId);
    return row === null || row === undefined ? undefined : { runId: row.id, attempt: row.attempt };
  }
  hasLiveReviewClaim(jobId: string, claimToken: string): boolean {
    return (
      this.database.sqlite
        .query<{ id: string }, [string, string, string]>(
          "SELECT id FROM review_jobs WHERE id = ? AND state = 'RUNNING' AND claim_token = ? AND lease_expires_at > ?",
        )
        .get(jobId, claimToken, now()) !== null
    );
  }

  completeReviewJob(
    jobId: string,
    claimToken: string,
    verdict: Verdict,
    detail: JsonValue,
    completion?: ReviewCompletion,
  ): void {
    this.finishReviewJob(
      jobId,
      claimToken,
      "COMPLETED",
      verdict,
      canonicalizeJson(boundedOutcomeDetail(detail)),
      null,
      completion,
    );
  }

  completeReviewJobAfterGjc(jobId: string, claimToken: string, detail: JsonValue, completion: ReviewCompletion): void {
    if (completion.kind !== "review_submitted")
      throw new TypeError("GJC completion requires a submitted formal review");
    this.finishReviewJob(
      jobId,
      claimToken,
      "COMPLETED",
      null,
      canonicalizeJson(boundedOutcomeDetail(detail)),
      null,
      completion,
    );
  }

  /**
   * Replays only a proven worker shutdown, without manufacturing new admission evidence.
   * The interrupted automatic attempt was already admitted for this exact head, so its
   * request projection only has to still name that head: a later clear or same-head
   * epoch change is projection evidence the final publication boundary revalidates live.
   */
  requeueWorkerShutdownReviews(): number {
    return this.database.transaction(() => {
      const candidates = this.database.sqlite
        .query<
          {
            id: string;
            repository_id: string;
            pull_request_number: number;
            head_sha: string;
            request_epoch: string;
            ci_fingerprint: string | null;
            evidence_epoch: string | null;
            review_config_id: string;
            policy_digest: string | null;
          },
          []
        >(`SELECT jobs.id, jobs.repository_id, jobs.pull_request_number, jobs.head_sha, jobs.request_epoch, jobs.ci_fingerprint, jobs.evidence_epoch, jobs.review_config_id, jobs.policy_digest
        FROM review_jobs AS jobs
        JOIN review_requests AS requests ON requests.repository_id = jobs.repository_id
          AND requests.pull_request_number = jobs.pull_request_number
          AND requests.head_sha = jobs.head_sha
        JOIN discovery_health AS completed_reviews ON completed_reviews.repository_id = jobs.repository_id
          AND completed_reviews.component = 'completed_reviews'
          AND completed_reviews.last_success_at > jobs.finished_at
        WHERE ${workerShutdownInterruptedReviewSql}
          AND jobs.request_epoch IS NOT NULL
          AND (jobs.request_authority IS NULL OR jobs.request_authority != 'manual')
          AND NOT EXISTS (SELECT 1 FROM action_reservations AS actions
            WHERE actions.owner_job_id = jobs.id)
          AND NOT EXISTS (SELECT 1 FROM review_tree_job_owners_v1 AS owners
            WHERE owners.job_id = jobs.id)
        ORDER BY jobs.requested_at, jobs.id`)
        .all();
      let requeued = 0;
      for (const job of candidates) {
        const repository = this.getEnabledRepository(job.repository_id);
        if (!repository || this.activeOperatorStopForPullRequest(job.repository_id, job.pull_request_number)) continue;
        if (
          (repository.reviewConfigId !== undefined && job.review_config_id !== repository.reviewConfigId) ||
          (repository.policyDigest !== undefined &&
            job.policy_digest !== null &&
            job.policy_digest !== repository.policyDigest)
        )
          continue;
        const current = this.database.sqlite
          .query<
            { head_sha: string; status: CiStatus; running: number; authorization_fingerprint: string | null },
            [string, number]
          >(
            `SELECT current.head_sha, current.status, current.running, current.authorization_fingerprint
            FROM ci_snapshots AS current JOIN repositories ON repositories.id = current.repository_id
            WHERE current.repository_id = ? AND current.pull_request_number = ?
              AND current.rowid = (
                SELECT MAX(latest.rowid) FROM ci_snapshots AS latest
                WHERE latest.repository_id = current.repository_id
                  AND latest.pull_request_number = current.pull_request_number
                  AND (repositories.review_config_id IS NULL OR latest.review_config_id IS NULL OR latest.review_config_id = repositories.review_config_id)
                  AND (repositories.policy_digest IS NULL OR latest.policy_digest IS NULL OR latest.policy_digest = repositories.policy_digest)
              )`,
          )
          .get(job.repository_id, job.pull_request_number);
        if (
          !current ||
          current.head_sha.toLowerCase() !== job.head_sha.toLowerCase() ||
          // The interrupted row holds the raw claim-time fingerprint or, after
          // a CI rediscovery during the run, its revocation-bound form.
          (job.ci_fingerprint !== null &&
            job.ci_fingerprint !== current.authorization_fingerprint &&
            (current.authorization_fingerprint === null ||
              job.ci_fingerprint !==
                this.revocationBoundCiFingerprint(
                  repository,
                  job.repository_id,
                  job.pull_request_number,
                  job.head_sha,
                  current.authorization_fingerprint,
                ))) ||
          !ciAllowsReview(requiresPassedCi(repository), current.status, current.running === 1, "assignment") ||
          this.hasEffectiveFormalReview(job.repository_id, job.pull_request_number, job.head_sha, job.request_epoch)
        )
          continue;
        requeued += this.database.sqlite
          .query(`UPDATE review_jobs SET state = 'QUEUED', requested_at = ?, started_at = NULL,
            finished_at = NULL, error = NULL, completion_code = NULL, retry_not_before = NULL,
            heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL
          WHERE id = ? AND state = 'CANCELLED'
            AND NOT EXISTS (SELECT 1 FROM review_jobs AS other
              WHERE other.repository_id = review_jobs.repository_id
                AND other.pull_request_number = review_jobs.pull_request_number
                AND other.id <> review_jobs.id AND other.state IN ('QUEUED','RUNNING'))`)
          .run(this.nextQueueRequestedAt(job.id), job.id).changes;
      }
      return requeued;
    });
  }

  cancelReviewJob(
    jobId: string,
    claimToken: string,
    reason: string,
    detail?: JsonValue,
    completion?: ReviewCompletion,
  ): void {
    const bounded = detail ?? { phase: "operator", code: "claim_cancelled", reason: terminalError(reason) };
    this.finishReviewJob(
      jobId,
      claimToken,
      "CANCELLED",
      null,
      canonicalizeJson(boundedOutcomeDetail(bounded)),
      terminalError(reason),
      completion,
    );
  }

  failReviewJob(
    jobId: string,
    claimToken: string,
    error: string,
    detail?: JsonValue,
    completion?: ReviewCompletion,
  ): void {
    this.finishReviewJob(
      jobId,
      claimToken,
      "FAILED",
      null,
      detail === undefined ? null : canonicalizeJson(boundedOutcomeDetail(detail)),
      terminalError(error),
      completion,
    );
  }

  /**
   * Defers only the current claimed execution; CI admission remains durable.
   * A review that exceeds its deadline is bounded: once its evidence epoch has
   * had REVIEW_DEADLINE_MAX_ATTEMPTS attempts it fails, visibly, instead.
   */
  deferReviewJob(jobId: string, claimToken: string, completion: ReviewCompletion, retryNotBefore?: string): boolean {
    assertReviewCompletion(completion);
    return this.database.transaction(() => {
      if (completion.code === "review_session_stale" && this.hasLiveReviewClaim(jobId, claimToken)) {
        const attempts =
          this.database.sqlite
            .query<{ count: number }, [string, string]>(
              `SELECT COUNT(*) AS count FROM review_runs AS runs
               JOIN review_runs AS current ON current.id = ? AND current.job_id = runs.job_id
               WHERE runs.job_id = ? AND runs.evidence_epoch IS current.evidence_epoch`,
            )
            .get(claimToken, jobId)?.count ?? 0;
        if (attempts >= REVIEW_DEADLINE_MAX_ATTEMPTS) {
          const { retryNotBefore: _deferral, ...terminal } = completion;
          this.failReviewJob(jobId, claimToken, completion.code, completion.detail, { ...terminal, retry: "none" });
          return false;
        }
      }
      const timestamp = now();
      const detail = canonicalizeJson(boundedOutcomeDetail(completion.detail));
      const intent = this.database.sqlite
        .query<
          { retry_count: number; retry_limit: number; retry_not_before: string | null },
          [string]
        >(`SELECT intents.retry_count, intents.retry_limit, intents.retry_not_before
        FROM action_reservations AS actions JOIN review_publication_intents AS intents ON intents.id = actions.publication_intent_id
        JOIN review_jobs AS jobs ON jobs.id = actions.owner_job_id
        WHERE actions.owner_job_id = ? AND actions.owner_job_epoch = jobs.evidence_epoch
          AND actions.state = 'DEFERRED' AND intents.state = 'DEFERRED'
        ORDER BY intents.updated_at DESC LIMIT 1`)
        .get(jobId);
      const exhausted = intent !== null && intent.retry_count >= intent.retry_limit;
      if (exhausted) {
        const updated = this.database.sqlite
          .query(
            "UPDATE review_jobs SET state = 'FAILED', started_at = NULL, finished_at = ?, error = 'publication_retry_exhausted', completion_code = 'publication_retry_exhausted', retry_not_before = NULL, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE id = ? AND state = 'RUNNING' AND claim_token = ? AND lease_expires_at > ?",
          )
          .run(timestamp, jobId, claimToken, timestamp);
        if (updated.changes !== 1) return false;
        this.database.sqlite
          .query(
            "UPDATE review_runs SET state = 'FAILED', finished_at = ?, detail_json = ?, error = 'publication_retry_exhausted', outcome_kind = 'retryable_lane_runtime_failure', outcome_code = 'publication_retry_exhausted', phase = 'publication' WHERE id = ? AND job_id = ? AND state = 'RUNNING'",
          )
          .run(timestamp, detail, claimToken, jobId);
        return false;
      }
      const effectiveNotBefore =
        retryNotBefore ??
        intent?.retry_not_before ??
        new Date(
          Date.now() + Math.min(15 * 60_000, 1_000 * 2 ** Math.max(0, (intent?.retry_count ?? 1) - 1)),
        ).toISOString();
      const updated = this.database.sqlite
        .query(
          "UPDATE review_jobs SET state = 'QUEUED', started_at = NULL, finished_at = NULL, error = ?, completion_code = ?, retry_not_before = ?, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE id = ? AND state = 'RUNNING' AND claim_token = ? AND lease_expires_at > ?",
        )
        .run(terminalError(completion.code), completion.code, effectiveNotBefore, jobId, claimToken, timestamp);
      if (updated.changes !== 1) return false;
      this.database.sqlite
        .query(
          "UPDATE review_runs SET state = 'CANCELLED', finished_at = ?, detail_json = ?, error = ?, outcome_kind = ?, outcome_code = ?, phase = ? WHERE id = ? AND job_id = ? AND state = 'RUNNING'",
        )
        .run(
          timestamp,
          detail,
          terminalError(completion.code),
          completion.kind,
          completion.code,
          completion.phase,
          claimToken,
          jobId,
        );
      this.database.sqlite
        .query(
          "INSERT INTO audit_log (id, repository_id, event_type, subject, detail_json, created_at, reconciliation_key) SELECT ?, repository_id, 'review.deferred', id, ?, ?, ? FROM review_jobs WHERE id = ? ON CONFLICT DO NOTHING",
        )
        .run(
          randomUUID(),
          detail,
          timestamp,
          `review.deferred:${jobId}:${completion.evidenceEpoch ?? "unknown"}`,
          jobId,
        );
      return true;
    });
  }
  /** Requeues a failed execution while attempts remain; otherwise records terminal failure. */
  retryReviewJob(
    jobId: string,
    claimToken: string,
    error: string,
    maxAttempts = 3,
    detail?: JsonValue,
    completion?: ReviewCompletion,
  ): boolean {
    if (completion !== undefined) assertReviewCompletion(completion);
    return this.database.transaction(() => {
      const run = this.getRunningReviewAttempt(jobId, claimToken);
      if (!run) throw new Error(`Review job ${jobId} has no running attempt`);
      const timestamp = now();
      const failure = terminalError(error);
      if (run.attempt >= maxAttempts) {
        const job = this.database.sqlite
          .query<{ repository_id: string; pull_request_number: number; head_sha: string }, [string]>(
            "SELECT repository_id, pull_request_number, head_sha FROM review_jobs WHERE id = ?",
          )
          .get(jobId);
        if (!job) throw new Error(`Review job ${jobId} does not exist`);
        const updated = this.database.sqlite
          .query(
            "UPDATE review_jobs SET state = 'FAILED', finished_at = ?, error = ?, completion_code = ?, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE id = ? AND state = 'RUNNING' AND claim_token = ? AND lease_expires_at > ?",
          )
          .run(timestamp, completion?.code ?? failure, completion?.code ?? failure, jobId, claimToken, timestamp);
        if (updated.changes !== 1) throw new Error(`Review job ${jobId} cannot transition to FAILED`);
        const durableDetail =
          detail === undefined
            ? canonicalizeJson({ phase: "controller", code: completion?.code ?? "runtime_failure", error: failure })
            : canonicalizeJson(boundedOutcomeDetail(detail));
        this.database.sqlite
          .query(
            "UPDATE review_runs SET state = 'FAILED', finished_at = ?, error = ?, detail_json = ?, outcome_kind = ?, outcome_code = ?, phase = ? WHERE id = ? AND job_id = ? AND state = 'RUNNING'",
          )
          .run(
            timestamp,
            failure,
            durableDetail,
            completion?.kind ?? "retryable_lane_runtime_failure",
            completion?.code ?? failure,
            completion?.phase ?? "controller",
            claimToken,
            jobId,
          );
        const payload = {
          repositoryId: job.repository_id,
          pullRequestNumber: job.pull_request_number,
          headSha: job.head_sha,
          attempt: run.attempt,
          error: failure,
          ...(completion === undefined ? {} : { outcome: completion.kind, code: completion.code }),
          detail: JSON.parse(durableDetail) as JsonValue,
        };
        this.database.sqlite
          .query(
            "INSERT INTO audit_log (id, repository_id, event_type, subject, detail_json, created_at, reconciliation_key) VALUES (?, ?, 'review.failed', ?, ?, ?, ?) ON CONFLICT DO NOTHING",
          )
          .run(
            randomUUID(),
            job.repository_id,
            `${job.pull_request_number}:${job.head_sha}`,
            canonicalizeJson(payload),
            timestamp,
            `review.failed:${jobId}:${run.attempt}`,
          );
        this.database.sqlite
          .query(
            "INSERT INTO outbox (id, topic, payload_json, state, available_at, created_at) VALUES (?, 'review.failed', ?, 'PENDING', ?, ?)",
          )
          .run(randomUUID(), canonicalizeJson(payload), timestamp, timestamp);
        return false;
      }
      // Job ownership is advisory; only an exact owner epoch on a fenced v2
      // action can prevent this same execution from being retried.
      const committed =
        this.database.sqlite
          .query<{ id: string }, [string]>(`SELECT actions.id
        FROM action_reservations AS actions JOIN review_jobs AS jobs ON jobs.id = actions.owner_job_id
        WHERE actions.owner_job_id = ? AND actions.owner_job_epoch = jobs.evidence_epoch
          AND actions.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED','ABSENT')`)
          .get(jobId) !== null;
      if (committed) {
        const updated = this.database.sqlite
          .query(
            "UPDATE review_jobs SET state = 'FAILED', finished_at = ?, error = ?, completion_code = ?, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE id = ? AND state = 'RUNNING' AND claim_token = ? AND lease_expires_at > ?",
          )
          .run(timestamp, completion?.code ?? failure, completion?.code ?? failure, jobId, claimToken, timestamp);
        if (updated.changes !== 1) throw new Error(`Review job ${jobId} cannot retain committed publication failure`);
        this.database.sqlite
          .query(
            "UPDATE review_runs SET state = 'FAILED', finished_at = ?, error = ?, detail_json = ?, outcome_kind = ?, outcome_code = ?, phase = ? WHERE id = ? AND job_id = ? AND state = 'RUNNING'",
          )
          .run(
            timestamp,
            failure,
            detail === undefined
              ? canonicalizeJson({ phase: "controller", code: completion?.code ?? "runtime_failure", error: failure })
              : canonicalizeJson(boundedOutcomeDetail(detail)),
            completion?.kind ?? "retryable_lane_runtime_failure",
            completion?.code ?? failure,
            completion?.phase ?? "controller",
            claimToken,
            jobId,
          );
        return false;
      }
      const updated = this.database.sqlite
        .query(
          "UPDATE review_jobs SET state = 'QUEUED', started_at = NULL, finished_at = NULL, error = ?, completion_code = ?, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE id = ? AND state = 'RUNNING' AND claim_token = ? AND lease_expires_at > ?",
        )
        .run(completion?.code ?? failure, completion?.code ?? failure, jobId, claimToken, timestamp);
      if (updated.changes !== 1) throw new Error(`Review job ${jobId} cannot be retried`);
      this.database.sqlite
        .query(
          "UPDATE review_runs SET state = 'FAILED', finished_at = ?, error = ?, detail_json = ?, outcome_kind = ?, outcome_code = ?, phase = ? WHERE id = ? AND job_id = ? AND state = 'RUNNING'",
        )
        .run(
          timestamp,
          failure,
          detail === undefined
            ? canonicalizeJson({ phase: "controller", code: completion?.code ?? "runtime_failure", error: failure })
            : canonicalizeJson(boundedOutcomeDetail(detail)),
          completion?.kind ?? "retryable_lane_runtime_failure",
          completion?.code ?? failure,
          completion?.phase ?? "controller",
          claimToken,
          jobId,
        );
      return true;
    });
  }

  protected finishReviewJob(
    jobId: string,
    claimToken: string,
    state: "COMPLETED" | "FAILED" | "CANCELLED",
    verdict: Verdict | null,
    detailJson: string | null,
    error: string | null,
    completion?: ReviewCompletion,
  ): void {
    if (completion !== undefined) assertReviewCompletion(completion);
    this.database.transaction(() => {
      const timestamp = now();
      if (state === "COMPLETED" && completion?.kind === "completed_publication") {
        const proof = this.database.sqlite
          .query<{ id: string }, [string, string, string]>(`SELECT action.id FROM action_reservations action
          JOIN review_publication_intents publication ON publication.id = action.publication_intent_id
          LEFT JOIN review_agent_trees_v2 tree ON tree.id = publication.source_tree_id
          LEFT JOIN review_tree_publication_intents_v2 binding ON binding.tree_id = tree.id
            AND binding.action_key = publication.action_key AND binding.evidence_epoch = publication.evidence_epoch
            AND binding.request_epoch IS publication.request_epoch AND binding.ci_fingerprint IS publication.ci_fingerprint
          WHERE action.owner_job_id = ? AND action.owner_claim_token = ? AND action.owner_job_epoch = ?
            AND action.state = 'CONFIRMED' AND publication.state = 'CONFIRMED'
            AND (publication.source_tree_id IS NULL OR (tree.state = 'COMPLETED' AND binding.state = 'COMPLETED'
              AND binding.tree_id = tree.id AND binding.evidence_epoch = publication.evidence_epoch
              AND binding.request_epoch IS publication.request_epoch AND binding.ci_fingerprint IS publication.ci_fingerprint
              AND binding.action_key = publication.action_key)) LIMIT 1`)
          .get(jobId, claimToken, completion.evidenceEpoch ?? "");
        if (proof == null) throw new Error("completed publication has no exact confirmed action proof");
      }
      const code = completion?.code ?? (error === null ? null : terminalError(error));
      const updated = this.database.sqlite
        .query(
          "UPDATE review_jobs SET state = ?, finished_at = ?, error = ?, completion_code = ?, retry_not_before = NULL, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE id = ? AND state = 'RUNNING' AND claim_token = ? AND lease_expires_at > ?",
        )
        .run(state, timestamp, error, code, jobId, claimToken, timestamp);
      if (updated.changes !== 1) throw new Error(`Review job ${jobId} cannot transition to ${state}`);
      const run = this.database.sqlite
        .query<{ id: string }, [string, string]>(
          "SELECT id FROM review_runs WHERE id = ? AND job_id = ? AND state = 'RUNNING'",
        )
        .get(claimToken, jobId);
      if (!run) throw new Error(`Review job ${jobId} has no running attempt`);
      this.database.sqlite
        .query(
          "UPDATE review_runs SET state = ?, finished_at = ?, verdict = ?, detail_json = ?, error = ?, outcome_kind = ?, outcome_code = ?, evidence_epoch = COALESCE(?, evidence_epoch), request_epoch = COALESCE(?, request_epoch), ci_fingerprint = COALESCE(?, ci_fingerprint), phase = COALESCE(?, phase) WHERE id = ?",
        )
        .run(
          state,
          timestamp,
          verdict,
          detailJson,
          error,
          completion?.kind ?? null,
          code,
          completion?.evidenceEpoch ?? null,
          completion?.requestEpoch ?? null,
          completion?.ciFingerprint ?? null,
          completion?.phase ?? null,
          run.id,
        );
      if (completion) {
        const detail = detailJson ?? canonicalizeJson(boundedOutcomeDetail(completion.detail));
        this.database.sqlite
          .query(
            "INSERT INTO audit_log (id, repository_id, event_type, subject, detail_json, created_at, reconciliation_key) SELECT ?, repository_id, ?, id, ?, ?, ? FROM review_jobs WHERE id = ? ON CONFLICT DO NOTHING",
          )
          .run(
            randomUUID(),
            `review.${completion.kind}`,
            detail,
            timestamp,
            `review.${jobId}:${completion.evidenceEpoch ?? "unknown"}:${completion.code}`,
            jobId,
          );
      }
    });
  }

  /** Creates or returns the durable v2 tree for one exact review authority. */
  admitReviewAgentTreeV2(input: ReviewAgentTreeAdmissionV2): ReviewAgentTreeV2 {
    if (!Number.isSafeInteger(input.pullRequestNumber) || input.pullRequestNumber < 1)
      throw new TypeError("review tree pull request number is invalid");
    const repositoryId = boundedTreeText(input.repositoryId, "repositoryId", 256);
    const presetId = boundedTreeText(input.presetId, "presetId", 256);
    const reviewConfigId = boundedTreeText(input.reviewConfigId, "reviewConfigId", 256);
    if (input.id !== undefined) boundedTreeText(input.id, "treeId", 256);
    const snapshotDigest = assertSha256(input.snapshotDigest, "snapshotDigest");
    const policyDigest =
      input.policyDigest === undefined ? undefined : assertSha256(input.policyDigest, "policyDigest");
    const engineDigest =
      input.engineDigest === undefined ? undefined : assertSha256(input.engineDigest, "engineDigest");
    const generationEpoch =
      input.generationEpoch === undefined ? undefined : assertSha256(input.generationEpoch, "generationEpoch");
    if (
      typeof input.headSha !== "string" ||
      !reviewDescriptionCommitPattern.test(input.headSha) ||
      typeof input.baseSha !== "string" ||
      !reviewDescriptionCommitPattern.test(input.baseSha)
    )
      throw new TypeError("review tree head/base must be exact commit IDs");
    const headSha = input.headSha.toLowerCase();
    const baseSha = input.baseSha.toLowerCase();
    const canonicalAuthorityDigest = sha256Hex(
      canonicalizeJson({
        repositoryId,
        pullRequestNumber: input.pullRequestNumber,
        headSha,
        baseSha,
        presetId,
        reviewConfigId,
        policyDigest: policyDigest ?? null,
        ...(engineDigest === undefined ? {} : { engineDigest }),
        snapshotDigest,
        ...(generationEpoch === undefined ? {} : { generationEpoch }),
      }),
    );
    const authorityDigest =
      input.authorityDigest === undefined
        ? canonicalAuthorityDigest
        : assertSha256(input.authorityDigest, "authorityDigest");
    if (authorityDigest !== canonicalAuthorityDigest)
      throw new TypeError("authorityDigest does not match canonical review tree identity");
    if (input.id !== undefined && input.id !== `review-tree-${authorityDigest}`)
      throw new TypeError("root review tree id must preserve canonical generation-zero identity");
    const leaseToken = randomUUID();
    const leaseMs = input.leaseMs ?? DEFAULT_LEASE_MS;
    if (!Number.isSafeInteger(leaseMs) || leaseMs < 1) throw new TypeError("review tree lease must be positive");
    return this.database.transaction(() => {
      const existing = this.database.sqlite
        .query<ReviewTreeRowV2, [string]>(
          "SELECT * FROM review_agent_trees_v2 WHERE authority_digest = ? AND state NOT IN ('COMPLETED','FAILED','CANCELLED') ORDER BY rowid DESC LIMIT 1",
        )
        .get(authorityDigest);
      if (existing !== null && existing !== undefined) {
        if (
          existing.repository_id !== repositoryId ||
          existing.pull_request_number !== input.pullRequestNumber ||
          existing.head_sha.toLowerCase() !== headSha ||
          existing.base_sha.toLowerCase() !== baseSha ||
          existing.preset_id !== presetId ||
          existing.review_config_id !== reviewConfigId ||
          (existing.policy_digest ?? undefined) !== policyDigest ||
          existing.snapshot_digest.toLowerCase() !== snapshotDigest
        )
          throw new Error("review tree authority conflicts with existing identity");
        const terminalFence = this.database.sqlite
          .query<{ terminal_kind: string }, [string]>(
            "SELECT terminal_kind FROM review_tree_execution_fences_v1 WHERE tree_id = ? AND terminal_kind IS NOT NULL",
          )
          .get(existing.id);
        if (terminalFence !== null && terminalFence !== undefined)
          throw new Error(`review tree authority is terminally fenced: ${terminalFence.terminal_kind}`);
        if (
          existing.state === "ADMITTED" &&
          existing.master_session_id === null &&
          (existing.lease_expires_at === null || existing.lease_expires_at <= now())
        ) {
          const timestamp = now();
          const nextToken = randomUUID();
          const changed = this.database.sqlite
            .query(
              "UPDATE review_agent_trees_v2 SET lease_token = ?, lease_epoch = ?, lease_expires_at = ?, updated_at = ? WHERE id = ? AND state = 'ADMITTED' AND master_session_id IS NULL AND lease_epoch = ? AND (lease_expires_at IS NULL OR lease_expires_at <= ?)",
            )
            .run(
              nextToken,
              existing.lease_epoch + 1,
              leaseExpiry(leaseMs),
              timestamp,
              existing.id,
              existing.lease_epoch,
              timestamp,
            );
          if (changed.changes !== 1) throw new Error("review tree admission lease recovery CAS failed");
          this.appendAudit(existing.repository_id, "review.tree.admission_lease_recovered", existing.id, {
            priorLeaseEpoch: existing.lease_epoch,
            leaseEpoch: existing.lease_epoch + 1,
          });
          const recovered = this.database.sqlite
            .query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE id = ?")
            .get(existing.id);
          if (recovered === null || recovered === undefined)
            throw new Error("review tree admission lease recovery did not persist");
          return mapReviewTreeV2(recovered);
        }
        return mapReviewTreeV2(existing);
      }
      const timestamp = now();
      const id = `review-tree-${authorityDigest}`;
      if (
        engineDigest === undefined ||
        this.database.sqlite
          .query<{ digest: string }, [string]>("SELECT digest FROM review_engine_bindings_v1 WHERE digest = ?")
          .get(engineDigest) == null
      )
        throw new Error("current review tree admission requires a persisted engine binding");
      this.database.sqlite
        .query(`INSERT INTO review_agent_trees_v2
        (id, authority_digest, repository_id, pull_request_number, head_sha, base_sha, preset_id, review_config_id, policy_digest, engine_digest, snapshot_digest, state, lease_token, lease_epoch, lease_expires_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ADMITTED', ?, 1, ?, ?, ?)`)
        .run(
          id,
          authorityDigest,
          repositoryId,
          input.pullRequestNumber,
          headSha,
          baseSha,
          presetId,
          reviewConfigId,
          policyDigest ?? null,
          engineDigest ?? null,
          snapshotDigest,
          leaseToken,
          leaseExpiry(leaseMs),
          timestamp,
          timestamp,
        );
      this.database.sqlite
        .query(
          "INSERT INTO review_tree_generations_v1 (tree_id, kind, base_authority_digest, retry_generation, root_tree_id, created_at) VALUES (?, 'root', ?, 0, ?, ?)",
        )
        .run(id, authorityDigest, id, timestamp);
      this.database.sqlite
        .query(
          "INSERT INTO review_tree_adjudication_states_v1 (tree_id, state, engine_binding_digest, lease_token, lease_epoch, lease_expires_at, created_at, updated_at) VALUES (?, 'RUNNING', ?, ?, 1, ?, ?, ?)",
        )
        .run(id, engineDigest, leaseToken, leaseExpiry(leaseMs), timestamp, timestamp);
      this.appendAudit(repositoryId, "review.tree.admitted", id, { authorityDigest, snapshotDigest });
      const row = this.database.sqlite
        .query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE id = ?")
        .get(id);
      if (row === null || row === undefined) throw new Error("review tree admission did not persist");
      return mapReviewTreeV2(row);
    });
  }

  /** Inserts one canonical immutable engine binding and returns its content digest. */
  insertOrGetReviewEngineBindingV1(binding: EngineBindingV1): string {
    validateEngineBindingV1(binding);
    const digest = engineBindingV1Digest(binding);
    const bindingJson = canonicalizeJson(binding as unknown as JsonValue);
    if (Buffer.byteLength(bindingJson, "utf8") > 32_768)
      throw new TypeError("engine binding exceeds its canonical bound");
    return this.database.transaction(() => {
      this.database.sqlite
        .query(
          "INSERT INTO review_engine_bindings_v1 (digest, binding_json, created_at) VALUES (?, ?, ?) ON CONFLICT(digest) DO NOTHING",
        )
        .run(digest, bindingJson, now());
      const row = this.database.sqlite
        .query<{ binding_json: string }, [string]>(
          "SELECT binding_json FROM review_engine_bindings_v1 WHERE digest = ?",
        )
        .get(digest);
      if (row === null || row === undefined || row.binding_json !== bindingJson)
        throw new Error("engine binding digest conflicts with immutable canonical bytes");
      return digest;
    });
  }

  /** Constructs and persists the current frozen binding from runtime component digests. */
  insertOrGetReviewEngineBindingComponentsV1(components: EngineBindingComponentsV1): string {
    return this.insertOrGetReviewEngineBindingV1(makeEngineBindingV1(components));
  }

  admitReviewTreeV2(input: ReviewAgentTreeAdmissionV2): ReviewAgentTreeV2 {
    return this.admitReviewAgentTreeV2(input);
  }

  /** Issues one idempotent host-authorized successor; terminal owner trees are never rearmed. */
  issueReviewTreeRetryGenerationV1(input: {
    readonly previousTreeId: string;
    readonly operatorRequestId: string;
    readonly leaseMs?: number;
  }): { readonly tree: ReviewAgentTreeV2; readonly generation: ReviewTreeGenerationV1 } {
    const operatorRequestId = boundedTreeText(input.operatorRequestId, "operator request id", 256);
    const leaseMs = input.leaseMs ?? DEFAULT_LEASE_MS;
    if (!Number.isSafeInteger(leaseMs) || leaseMs < 1) throw new TypeError("review tree retry lease must be positive");
    return this.database.transaction(() => {
      const idempotent = this.database.sqlite
        .query<
          {
            tree_id: string;
            kind: "retry";
            base_authority_digest: string;
            retry_generation: number;
            retry_nonce: string;
            previous_tree_id: string;
            root_tree_id: string;
            authorization_id: string;
            operator_request_id: string;
            created_at: string;
          },
          [string]
        >("SELECT * FROM review_tree_generations_v1 WHERE operator_request_id = ?")
        .get(operatorRequestId);
      if (idempotent != null) {
        if (idempotent.previous_tree_id !== input.previousTreeId)
          throw new Error("operator request id is already bound to another predecessor");
        const tree = this.readReviewAgentTreeV2(idempotent.tree_id);
        if (tree === undefined) throw new Error("retry generation lost its successor tree");
        return {
          tree,
          generation: {
            kind: "retry",
            baseAuthorityDigest: idempotent.base_authority_digest,
            retryGeneration: idempotent.retry_generation,
            retryNonce: idempotent.retry_nonce,
            previousTreeId: idempotent.previous_tree_id,
            rootTreeId: idempotent.root_tree_id,
            authorizationId: idempotent.authorization_id,
            operatorRequestId: idempotent.operator_request_id,
            createdAt: idempotent.created_at,
          },
        };
      }
      const prior = this.database.sqlite
        .query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE id = ?")
        .get(input.previousTreeId);
      if (
        prior == null ||
        prior.state !== "FAILED" ||
        prior.failure_code !== "review_owner_confirmation_required" ||
        prior.engine_digest === null ||
        !this.database.sqlite.query("SELECT tree_id FROM review_owner_confirmations_v1 WHERE tree_id = ?").get(prior.id)
      )
        throw new Error("retry predecessor is not a terminal owner-confirmation tree");
      const priorGeneration = this.database.sqlite
        .query<{ base_authority_digest: string; retry_generation: number; root_tree_id: string }, [string]>(
          "SELECT base_authority_digest, retry_generation, root_tree_id FROM review_tree_generations_v1 WHERE tree_id = ?",
        )
        .get(prior.id);
      if (priorGeneration == null) throw new Error("retry predecessor has no immutable generation metadata");
      const latest = this.database.sqlite
        .query<{ tree_id: string }, [string]>(
          "SELECT tree_id FROM review_tree_generations_v1 WHERE root_tree_id = ? ORDER BY retry_generation DESC LIMIT 1",
        )
        .get(priorGeneration.root_tree_id);
      if (latest?.tree_id !== prior.id) throw new Error("retry predecessor is not the latest generation");
      const currentRequest = this.database.sqlite
        .query<{ head_sha: string }, [string, number]>(
          "SELECT head_sha FROM review_requests WHERE repository_id = ? AND pull_request_number = ? AND cleared_at IS NULL",
        )
        .get(prior.repository_id, prior.pull_request_number);
      if (currentRequest == null || currentRequest.head_sha.toLowerCase() !== prior.head_sha.toLowerCase())
        throw new Error("retry predecessor is not exact-current review authority");
      const publication = this.database.sqlite
        .query<{ id: string }, [string, number, string]>(
          "SELECT id FROM review_publication_intents WHERE repository_id = ? AND pull_request_number = ? AND lower(head_sha) = lower(?) AND state <> 'RELEASED' LIMIT 1",
        )
        .get(prior.repository_id, prior.pull_request_number, prior.head_sha);
      const legacy = this.database.sqlite
        .query<
          { forensic_id: string },
          [string, number, string]
        >(`SELECT fence.forensic_id FROM legacy_engine_adjudication_fences_v1 fence JOIN legacy_publication_forensics_v49 forensic ON forensic.id = fence.forensic_id
        WHERE fence.classification IN ('LEGACY_GET_ONLY','LEGACY_PUBLICATION_UNPROVABLE','LEGACY_TERMINAL_CONFIRMED')
          AND json_extract(forensic.job_snapshot_json, '$.repository_id') = ? AND json_extract(forensic.job_snapshot_json, '$.pull_request_number') = ? AND lower(json_extract(forensic.job_snapshot_json, '$.head_sha')) = lower(?) LIMIT 1`)
        .get(prior.repository_id, prior.pull_request_number, prior.head_sha);
      if (publication != null || legacy != null)
        throw new Error("retry is blocked by publication or post-fence authority");
      const retryNonce = randomBytes(16).toString("hex");
      const authorizationId = randomUUID();
      const timestamp = now();
      const generation: ReviewTreeRetryGenerationV1 = {
        kind: "retry",
        baseAuthorityDigest: priorGeneration.base_authority_digest,
        retryGeneration: priorGeneration.retry_generation + 1,
        retryNonce,
        previousTreeId: prior.id,
        rootTreeId: priorGeneration.root_tree_id,
        authorizationId,
        operatorRequestId,
        createdAt: timestamp,
      };
      const authorityDigest = reviewTreeRetryAuthorityDigestV1(generation);
      const treeId = `review-tree-${authorityDigest}`;
      const leaseToken = randomUUID();
      this.database.sqlite
        .query(`INSERT INTO review_agent_trees_v2
        (id, authority_digest, repository_id, pull_request_number, head_sha, base_sha, preset_id, review_config_id, policy_digest, engine_digest, snapshot_digest, state, lease_token, lease_epoch, lease_expires_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ADMITTED', ?, 1, ?, ?, ?)`)
        .run(
          treeId,
          authorityDigest,
          prior.repository_id,
          prior.pull_request_number,
          prior.head_sha,
          prior.base_sha,
          prior.preset_id,
          prior.review_config_id,
          prior.policy_digest,
          prior.engine_digest,
          prior.snapshot_digest,
          leaseToken,
          leaseExpiry(leaseMs),
          timestamp,
          timestamp,
        );
      this.database.sqlite
        .query(
          "INSERT INTO review_tree_generations_v1 (tree_id, kind, base_authority_digest, retry_generation, retry_nonce, previous_tree_id, root_tree_id, authorization_id, operator_request_id, created_at) VALUES (?, 'retry', ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          treeId,
          generation.baseAuthorityDigest,
          generation.retryGeneration,
          retryNonce,
          prior.id,
          generation.rootTreeId,
          authorizationId,
          operatorRequestId,
          timestamp,
        );
      this.database.sqlite
        .query(
          "INSERT INTO review_tree_adjudication_states_v1 (tree_id, state, engine_binding_digest, lease_token, lease_epoch, lease_expires_at, created_at, updated_at) VALUES (?, 'RUNNING', ?, ?, 1, ?, ?, ?)",
        )
        .run(treeId, prior.engine_digest, leaseToken, leaseExpiry(leaseMs), timestamp, timestamp);
      const row = this.database.sqlite
        .query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE id = ?")
        .get(treeId);
      if (row == null) throw new Error("retry successor did not persist");
      return { tree: mapReviewTreeV2(row), generation };
    });
  }

  readReviewAgentTreeV2(treeId: string): ReviewAgentTreeV2 | undefined {
    const row = this.database.sqlite
      .query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE id = ?")
      .get(treeId);
    return row === null || row === undefined ? undefined : mapReviewTreeV2(row);
  }

  bindReviewAgentTreeMasterV2(input: ReviewTreeMasterBindV2): ReviewAgentTreeV2 {
    const sessionId = boundedTreeText(input.masterSessionId, "masterSessionId", 256);
    const statePath = boundedTreeText(input.statePath, "statePath", 4096);
    if (!input.leaseToken || !Number.isSafeInteger(input.leaseEpoch) || input.leaseEpoch < 0)
      throw new TypeError("review tree lease authority is invalid");
    const leaseMs = input.leaseMs ?? DEFAULT_LEASE_MS;
    if (!Number.isSafeInteger(leaseMs) || leaseMs < 1) throw new TypeError("review tree lease must be positive");
    return this.database.transaction(() => {
      const row = this.database.sqlite
        .query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE id = ?")
        .get(input.treeId);
      if (row === null || row === undefined) throw new Error("review tree does not exist");
      if (row.master_session_id !== null) {
        if (row.master_session_id !== sessionId || row.state_path !== statePath)
          throw new Error("review tree master identity is already bound");
        if (row.lease_token !== input.leaseToken || row.lease_epoch !== input.leaseEpoch)
          throw new Error("review tree lease is stale or foreign");
        if (row.state !== "RUNNING" && row.state !== "SYNTHESIS_READY" && row.state !== "SYNTHESIZING")
          throw new Error("review tree is not live");
        const timestamp = now();
        if (row.lease_expires_at !== null && row.lease_expires_at > timestamp) {
          const renewed = this.database.sqlite
            .query(
              "UPDATE review_agent_trees_v2 SET lease_expires_at = ?, updated_at = ? WHERE id = ? AND master_session_id = ? AND lease_token = ? AND lease_epoch = ? AND state IN ('RUNNING','SYNTHESIS_READY','SYNTHESIZING')",
            )
            .run(leaseExpiry(leaseMs), timestamp, input.treeId, sessionId, input.leaseToken, input.leaseEpoch);
          if (renewed.changes !== 1) throw new Error("review tree live reconnect CAS failed");
          const recovery = this.recoverLostReviewTreeAttemptsV2(row, input.leaseEpoch, leaseMs, timestamp);
          this.appendAudit(row.repository_id, "review.tree.master_reconnected", input.treeId, {
            masterSessionId: sessionId,
            leaseEpoch: input.leaseEpoch,
            preservedCompleteArtifacts: true,
            processLostLanes: recovery.processLostLanes,
            replacementLanes: recovery.replacementLanes,
            exhaustedLanes: recovery.exhaustedLanes,
          });
          const reconnected = this.database.sqlite
            .query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE id = ?")
            .get(input.treeId);
          if (reconnected === null || reconnected === undefined)
            throw new Error("review tree live reconnect did not persist");
          return mapReviewTreeV2(reconnected);
        }
        const nextToken = randomUUID();
        const expiresAt = leaseExpiry(leaseMs);
        const changed = this.database.sqlite
          .query(
            "UPDATE review_agent_trees_v2 SET lease_token = ?, lease_expires_at = ?, updated_at = ? WHERE id = ? AND master_session_id = ? AND state IN ('RUNNING','SYNTHESIS_READY','SYNTHESIZING') AND lease_token = ? AND lease_epoch = ? AND (lease_expires_at IS NULL OR lease_expires_at <= ?)",
          )
          .run(nextToken, expiresAt, timestamp, input.treeId, sessionId, input.leaseToken, input.leaseEpoch, timestamp);
        if (changed.changes !== 1) throw new Error("review tree expired lease recovery CAS failed");
        const recovery = this.recoverLostReviewTreeAttemptsV2(row, input.leaseEpoch, leaseMs, timestamp);
        this.appendAudit(row.repository_id, "review.tree.master_recovered", input.treeId, {
          masterSessionId: sessionId,
          leaseEpoch: input.leaseEpoch,
          preservedCompleteArtifacts: true,
          processLostLanes: recovery.processLostLanes,
          replacementLanes: recovery.replacementLanes,
          exhaustedLanes: recovery.exhaustedLanes,
        });
        const recovered = this.database.sqlite
          .query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE id = ?")
          .get(input.treeId);
        if (recovered === null || recovered === undefined)
          throw new Error("review tree expired lease recovery did not persist");
        return mapReviewTreeV2(recovered);
      }
      if (row.state !== "ADMITTED") throw new Error("review tree master bind is not allowed in its current state");
      const timestamp = now();
      const expired = row.lease_expires_at === null || row.lease_expires_at <= timestamp;
      const nextToken = expired ? randomUUID() : input.leaseToken;
      const nextEpoch = expired ? row.lease_epoch + 1 : input.leaseEpoch;
      const changed = this.database.sqlite
        .query(
          "UPDATE review_agent_trees_v2 SET master_session_id = ?, state_path = ?, state = 'RUNNING', lease_token = ?, lease_epoch = ?, lease_expires_at = ?, updated_at = ? WHERE id = ? AND state = 'ADMITTED' AND lease_token = ? AND lease_epoch = ? AND master_session_id IS NULL AND (? = 1 OR lease_expires_at > ?)",
        )
        .run(
          sessionId,
          statePath,
          nextToken,
          nextEpoch,
          leaseExpiry(leaseMs),
          timestamp,
          input.treeId,
          input.leaseToken,
          input.leaseEpoch,
          expired ? 1 : 0,
          timestamp,
        );
      if (changed.changes !== 1) throw new Error("review tree master bind CAS failed");
      this.database.sqlite
        .query(
          "UPDATE review_tree_adjudication_states_v1 SET lease_token = ?, lease_epoch = ?, lease_expires_at = ?, updated_at = ? WHERE tree_id = ? AND lease_token = ? AND lease_epoch = ?",
        )
        .run(nextToken, nextEpoch, leaseExpiry(leaseMs), timestamp, input.treeId, input.leaseToken, input.leaseEpoch);
      this.appendAudit(row.repository_id, "review.tree.master_bound", input.treeId, {
        masterSessionId: sessionId,
        recoveredExpiredLease: expired,
        ...(expired ? { priorLeaseEpoch: row.lease_epoch, leaseEpoch: nextEpoch } : {}),
      });
      const bound = this.database.sqlite
        .query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE id = ?")
        .get(input.treeId);
      if (bound === null || bound === undefined) throw new Error("review tree master bind did not persist");
      return mapReviewTreeV2(bound);
    });
  }

  /**
   * Reclaims an expired master lease and atomically fences attempts owned by
   * the dead worker. COMPLETE artifacts remain immutable; only unfinished
   * lanes receive replacement descriptors. The lease token is the fencing
   * value, while the epoch stays stable because it is part of every durable
   * AttemptDescriptorV2 digest. A different master identity is always a
   * dual-owner conflict, and a live matching owner is an idempotent no-op.
   */
  recoverExpiredReviewAgentTreeMasterV2(input: ReviewTreeMasterBindV2): ReviewAgentTreeV2 {
    const sessionId = boundedTreeText(input.masterSessionId, "masterSessionId", 256);
    const statePath = boundedTreeText(input.statePath, "statePath", 4096);
    if (!input.leaseToken || !Number.isSafeInteger(input.leaseEpoch) || input.leaseEpoch < 0)
      throw new TypeError("review tree lease authority is invalid");
    const leaseMs = input.leaseMs ?? DEFAULT_LEASE_MS;
    if (!Number.isSafeInteger(leaseMs) || leaseMs < 1) throw new TypeError("review tree lease must be positive");
    return this.database.transaction(() => {
      const row = this.database.sqlite
        .query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE id = ?")
        .get(input.treeId);
      if (row === null || row === undefined) throw new Error("review tree does not exist");
      if (row.master_session_id === null || row.state_path === null)
        throw new Error("review tree master identity is not bound");
      if (row.master_session_id !== sessionId || row.state_path !== statePath)
        throw new Error("review tree master identity is already bound to another owner");
      if (row.lease_token !== input.leaseToken || row.lease_epoch !== input.leaseEpoch)
        throw new Error("review tree lease is stale or foreign");
      if (row.state !== "RUNNING" && row.state !== "SYNTHESIS_READY" && row.state !== "SYNTHESIZING")
        throw new Error("review tree is not live");
      const timestamp = now();
      if (row.lease_expires_at !== null && row.lease_expires_at > timestamp) return mapReviewTreeV2(row);
      const nextToken = randomUUID();
      const expiresAt = leaseExpiry(leaseMs);
      const changed = this.database.sqlite
        .query(
          "UPDATE review_agent_trees_v2 SET lease_token = ?, lease_expires_at = ?, updated_at = ? WHERE id = ? AND master_session_id = ? AND state IN ('RUNNING','SYNTHESIS_READY','SYNTHESIZING') AND lease_token = ? AND lease_epoch = ? AND (lease_expires_at IS NULL OR lease_expires_at <= ?)",
        )
        .run(nextToken, expiresAt, timestamp, input.treeId, sessionId, input.leaseToken, input.leaseEpoch, timestamp);
      if (changed.changes !== 1) throw new Error("review tree expired master recovery CAS failed");
      this.database.sqlite
        .query(
          "UPDATE review_tree_adjudication_states_v1 SET lease_token = ?, lease_expires_at = ?, updated_at = ? WHERE tree_id = ? AND lease_token = ? AND lease_epoch = ? AND state NOT IN ('COMPLETED','OWNER_CONFIRMATION','FAILED','CANCELLED')",
        )
        .run(nextToken, expiresAt, timestamp, input.treeId, input.leaseToken, input.leaseEpoch);
      const recovery = this.recoverLostReviewTreeAttemptsV2(row, input.leaseEpoch, leaseMs, timestamp);
      this.appendAudit(row.repository_id, "review.tree.master_recovered", input.treeId, {
        masterSessionId: sessionId,
        leaseEpoch: input.leaseEpoch,
        preservedCompleteArtifacts: true,
        processLostLanes: recovery.processLostLanes,
        replacementLanes: recovery.replacementLanes,
        exhaustedLanes: recovery.exhaustedLanes,
      });
      const recovered = this.database.sqlite
        .query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE id = ?")
        .get(input.treeId);
      if (recovered === null || recovered === undefined)
        throw new Error("review tree expired master recovery did not persist");
      return mapReviewTreeV2(recovered);
    });
  }

  /**
   * Atomically fences every uncheckpointed live lane after a worker loss.
   * COMPLETE artifacts are immutable and remain accepted; only their missing
   * lanes receive a new descriptor and a durable, lane-local retry permit.
   */
  private recoverLostReviewTreeAttemptsV2(
    tree: ReviewTreeRowV2,
    leaseEpoch: number,
    leaseMs: number,
    timestamp: string,
  ): {
    readonly processLostLanes: readonly ReviewTreeLaneV2[];
    readonly replacementLanes: readonly ReviewTreeLaneV2[];
    readonly exhaustedLanes: readonly ReviewTreeLaneV2[];
  } {
    const acceptedRows = this.database.sqlite
      .query<{ lane: ReviewTreeLaneV2 }, [string]>(
        "SELECT lane FROM review_lane_artifacts_v2 WHERE tree_id = ? AND status = 'COMPLETE'",
      )
      .all(tree.id);
    const acceptedLanes = new Set(acceptedRows.map((row) => row.lane));
    const liveRows = this.database.sqlite
      .query<ReviewTreeAttemptRowV2, [string, number]>(
        "SELECT a.*, t.snapshot_digest FROM review_lane_attempts_v2 a JOIN review_agent_trees_v2 t ON t.id = a.tree_id WHERE a.tree_id = ? AND a.lease_epoch = ? AND a.state IN ('ALLOCATED','BOUND','RUNNING','TERMINAL') ORDER BY a.lane, a.attempt",
      )
      .all(tree.id, leaseEpoch);
    // A live row is never a durable COMPLETE artifact. Fence every such row;
    // rows for an already accepted lane are tombstoned without replacement,
    // while genuinely unfinished lanes receive the bounded replacement.
    const processLost = liveRows;
    const processLostLanes = [...new Set(processLost.map((row) => row.lane))].sort() as ReviewTreeLaneV2[];
    if (processLost.length === 0) return { processLostLanes, replacementLanes: [], exhaustedLanes: [] };

    const exhaustedLanes: ReviewTreeLaneV2[] = [];
    const replacementLanes: ReviewTreeLaneV2[] = [];
    for (const row of processLost) {
      const markerDigest = sha256Hex(
        canonicalizeJson({ reason: "process_lost", treeId: tree.id, attemptId: row.id } as unknown as JsonValue),
      );
      const tombstoned = this.database.sqlite
        .query(
          "UPDATE review_lane_attempts_v2 SET state = ?, child_session_id = NULL, task_id = NULL, failure_class = ?, artifact_digest = NULL, terminal_status = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ? AND tree_id = ? AND lease_epoch = ? AND state IN ('ALLOCATED','BOUND','RUNNING','TERMINAL')",
        )
        .run(
          row.attempt >= row.max_attempts ? "EXHAUSTED" : "RETRYABLE",
          "process_lost",
          timestamp,
          row.id,
          tree.id,
          leaseEpoch,
        );
      if (tombstoned.changes !== 1) throw new Error("review tree process-lost tombstone CAS failed");
      this.appendAudit(tree.repository_id, "review.tree.child.process_lost", row.id, {
        treeId: tree.id,
        lane: row.lane,
        attempt: row.attempt,
        failureClass: "process_lost",
        artifactDigest: markerDigest,
      });
      if (acceptedLanes.has(row.lane)) continue;
      if (row.attempt >= row.max_attempts) {
        exhaustedLanes.push(row.lane);
        continue;
      }
      const replacement = this.allocateReviewTreeAttemptV2(tree, row.lane, row.attempt + 1, row.max_attempts, leaseMs);
      const permitId = `recovery:${sha256Hex(`${tree.id}:${row.id}`)}`;
      this.database.sqlite
        .query(
          "INSERT INTO review_tree_retry_permits_v2 (id, tree_id, lane, prior_attempt_id, prior_artifact_digest, failure_class, descriptor_json, descriptor_digest, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          permitId,
          tree.id,
          row.lane,
          row.id,
          markerDigest,
          "process_lost",
          canonicalizeJson(replacement.descriptor as unknown as JsonValue),
          replacement.descriptor.descriptorDigest,
          timestamp,
        );
      replacementLanes.push(row.lane);
      this.appendAudit(tree.repository_id, "review.tree.child.replacement_issued", replacement.id, {
        treeId: tree.id,
        lane: row.lane,
        priorAttemptId: row.id,
        permitId,
        failureClass: "process_lost",
      });
    }
    if (exhaustedLanes.length > 0) {
      this.closeAllLiveTreeAttemptsV2(tree.id, "lane_exhausted");
      this.database.sqlite
        .query(
          "UPDATE review_agent_trees_v2 SET state = 'FAILED', failure_code = 'lane_exhausted', lease_token = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ? AND state NOT IN ('COMPLETED','FAILED','CANCELLED')",
        )
        .run(timestamp, tree.id);
    }
    return {
      processLostLanes,
      replacementLanes: [...new Set(replacementLanes)].sort() as ReviewTreeLaneV2[],
      exhaustedLanes: [...new Set(exhaustedLanes)].sort() as ReviewTreeLaneV2[],
    };
  }

  private reviewTreeLeaseV2(
    treeId: string,
    leaseToken: string,
    leaseEpoch: number,
    snapshotDigest?: string,
  ): ReviewTreeRowV2 {
    const row = this.database.sqlite
      .query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE id = ?")
      .get(treeId);
    if (row === null || row === undefined) throw new Error("review tree does not exist");
    if (
      !leaseToken ||
      row.lease_token !== leaseToken ||
      row.lease_epoch !== leaseEpoch ||
      row.lease_expires_at === null ||
      row.lease_expires_at <= now()
    )
      throw new Error("review tree lease is stale or foreign");
    if (snapshotDigest !== undefined && row.snapshot_digest !== assertSha256(snapshotDigest, "snapshotDigest"))
      throw new Error("review tree snapshot digest is stale");
    if (
      !new Set(["RUNNING", "ADJUDICATION_READY", "ADJUDICATING", "ADJUDICATED", "SYNTHESIS_READY", "SYNTHESIZING"]).has(
        row.state,
      )
    )
      throw new Error("review tree is not live");
    return row;
  }

  private reviewTreeAttemptRowV2(treeId: string, attemptId: string): ReviewTreeAttemptRowV2 {
    const row = this.database.sqlite
      .query<ReviewTreeAttemptRowV2, [string, string]>(
        `SELECT a.*, t.snapshot_digest FROM review_lane_attempts_v2 a JOIN review_agent_trees_v2 t ON t.id = a.tree_id WHERE a.tree_id = ? AND a.id = ?`,
      )
      .get(treeId, attemptId);
    if (row === null || row === undefined) throw new Error("review tree attempt does not exist");
    return row;
  }

  private assertChildIdentityV2(value: string, label: string): string {
    return boundedTreeText(value, label, 256);
  }

  private reviewTreeAttemptAuthorityV2(
    row: ReviewTreeAttemptRowV2,
    input: {
      readonly treeId: string;
      readonly descriptorDigest: string;
      readonly leaseToken?: string;
      readonly leaseEpoch: number;
      readonly snapshotDigest?: string;
    },
  ): ReviewTreeRowV2 {
    const tree = this.reviewTreeLeaseV2(input.treeId, input.leaseToken ?? "", input.leaseEpoch, input.snapshotDigest);
    if (
      row.lease_epoch !== input.leaseEpoch ||
      row.descriptor_digest !== input.descriptorDigest ||
      (row.descriptor_expires_at <= now() &&
        row.state !== "TERMINAL" &&
        (row.lease_expires_at === null || row.lease_expires_at <= now()))
    )
      throw new Error("review tree attempt authority is stale or expired");
    if (
      (row.state === "ALLOCATED" || row.state === "BOUND" || row.state === "RUNNING") &&
      (row.lease_expires_at === null || row.lease_expires_at <= now())
    )
      throw new Error("review tree attempt lease is stale or expired");
    return tree;
  }

  private canonicalReviewTreeArtifactV2(artifact: LaneArtifactV2): {
    readonly artifact: LaneArtifactV2;
    readonly findings: readonly RawFindingWireV1[];
    readonly limitations: readonly TypedLimitationWireV1[];
    readonly missingCoverage: readonly string[];
    readonly canonical: string;
  } {
    assertExactObjectKeys(artifact, REVIEW_TREE_ARTIFACT_KEYS_V2, "review tree lane artifact", [
      "failureClass",
      "summary",
      "coverageSummary",
    ]);
    assertPreCanonicalJsonBound(artifact, "review tree lane artifact", MAX_REVIEW_TREE_SNAPSHOT_BYTES_V2);
    if (
      artifact.schemaVersion !== 2 ||
      typeof artifact.treeId !== "string" ||
      typeof artifact.lane !== "string" ||
      typeof artifact.attempt !== "number" ||
      !Number.isSafeInteger(artifact.attempt) ||
      typeof artifact.status !== "string"
    )
      throw new TypeError("review tree lane artifact identity is invalid");
    if (!new Set(["COMPLETE", "INCONCLUSIVE", "FAILED", "CANCELLED"]).has(artifact.status))
      throw new TypeError("review tree lane artifact status is invalid");
    const coverageProof = artifact.coverageProof;
    assertExactObjectKeys(coverageProof, REVIEW_TREE_COVERAGE_KEYS_V2.slice(0, 2), "review tree coverage proof", [
      REVIEW_TREE_COVERAGE_KEYS_V2[2],
    ]);
    if (typeof coverageProof.complete !== "boolean") throw new TypeError("artifact coverage proof is invalid");
    if (!Array.isArray(artifact.findings) || artifact.findings.length > MAX_REVIEW_TREE_FINDINGS_V2)
      throw new TypeError("artifact findings exceeds its bounded item limit");
    const findings = artifact.findings.map((finding) => {
      canonicalWireFindingV1(finding, artifact.lane, artifact.snapshotDigest);
      return finding;
    });
    if (!Array.isArray(artifact.limitations) || artifact.limitations.length > MAX_REVIEW_TREE_LIMITATIONS_V2)
      throw new TypeError("artifact limitations exceeds its bounded item limit");
    const limitations = artifact.limitations.map((limitation) => {
      hostTypedLimitationV1(artifact.treeId, artifact.snapshotDigest, artifact.lane, limitation);
      return limitation;
    });

    if (
      Buffer.byteLength(canonicalizeJson(findings as unknown as JsonValue), "utf8") >
        MAX_REVIEW_TREE_DIAGNOSTIC_BYTES_V2 * 4 ||
      Buffer.byteLength(canonicalizeJson(limitations as unknown as JsonValue), "utf8") >
        MAX_REVIEW_TREE_DIAGNOSTIC_BYTES_V2 * 4
    )
      throw new TypeError("artifact evidence exceeds its bounded payload limit");
    const missingCoverage = boundedTreeStrings(
      coverageProof.missingCoverage,
      "artifact missing coverage",
      MAX_REVIEW_TREE_LIMITATIONS_V2,
      1_000,
    );
    if (artifact.failureClass !== undefined) boundedTreeText(artifact.failureClass, "artifact failureClass", 128);
    if (artifact.summary !== undefined) boundedTreeText(artifact.summary, "artifact summary", 4_000);
    if (artifact.coverageSummary !== undefined)
      boundedTreeText(artifact.coverageSummary, "artifact coverageSummary", 1_000);
    assertExactObjectKeys(artifact.conclusion, ["verdict", "rationale", "evidence"], "artifact conclusion");
    boundedTreeText(artifact.conclusion.rationale, "artifact conclusion rationale", 4_000);
    validateSourceEvidenceV1(artifact.conclusion.evidence, artifact.snapshotDigest);
    if (
      artifact.status === "COMPLETE" &&
      artifact.conclusion.verdict !== (findings.length === 0 ? "NO_DEFECT" : "DEFECTS_FOUND")
    )
      throw new TypeError("COMPLETE artifact conclusion does not match its finding set");
    if (artifact.status !== "COMPLETE" && artifact.conclusion.verdict !== "INCONCLUSIVE")
      throw new TypeError("non-COMPLETE artifact conclusion must be INCONCLUSIVE");
    if (artifact.conclusion.verdict === "NO_DEFECT" && !hasRepositoryConclusionEvidenceV1(artifact.conclusion.evidence))
      throw new TypeError("NO_DEFECT artifact conclusion requires exact repository evidence");
    if (
      artifact.outputDigest !== assertSha256(artifact.outputDigest, "outputDigest") ||
      artifact.snapshotDigest !== assertSha256(artifact.snapshotDigest, "snapshotDigest") ||
      artifact.coverageProofDigest !== assertSha256(artifact.coverageProofDigest, "coverageProofDigest") ||
      artifact.ircDigest !== assertSha256(artifact.ircDigest, "ircDigest")
    )
      throw new TypeError("review tree lane artifact digests must be lowercase SHA-256 values");
    if (
      coverageProof.receiptsDigest !== undefined &&
      coverageProof.receiptsDigest !== assertSha256(coverageProof.receiptsDigest, "coverage proof receiptsDigest")
    )
      throw new TypeError("coverage proof receiptsDigest must be a lowercase SHA-256 value");
    const canonical = canonicalizeJson({
      ...artifact,
      findings,
      limitations,
      coverageProof: { ...coverageProof, missingCoverage },
    } as unknown as JsonValue);
    if (Buffer.byteLength(canonical, "utf8") > MAX_REVIEW_TREE_SNAPSHOT_BYTES_V2)
      throw new TypeError("review tree lane artifact exceeds its canonical size bound");
    return { artifact, findings, limitations, missingCoverage, canonical };
  }

  private closeLiveTreeAttemptsV2(treeId: string, failureClass: string, epoch?: number): void {
    boundedTreeText(failureClass, "failureClass", 128);
    const rows = this.database.sqlite
      .query<{ id: string; lane: ReviewTreeLaneV2 }, [string, number | null, number | null]>(
        "SELECT id, lane FROM review_lane_attempts_v2 WHERE tree_id = ? AND state IN ('ALLOCATED','BOUND','RUNNING','TERMINAL') AND (? IS NULL OR lease_epoch = ?) ORDER BY lane, attempt",
      )
      .all(treeId, epoch ?? null, epoch ?? null);
    const timestamp = now();
    this.database.sqlite
      .query(
        "UPDATE review_lane_attempts_v2 SET state = 'CANCELLED', failure_class = ?, lease_expires_at = NULL, updated_at = ? WHERE tree_id = ? AND state IN ('ALLOCATED','BOUND','RUNNING','TERMINAL') AND (? IS NULL OR lease_epoch = ?)",
      )
      .run(failureClass, timestamp, treeId, epoch ?? null, epoch ?? null);
    for (const row of rows)
      this.appendAudit(null, "review.tree.child.cancelled", row.id, { treeId, lane: row.lane, failureClass });
  }

  private closeAllLiveTreeAttemptsV2(treeId: string, failureClass: string): void {
    this.closeLiveTreeAttemptsV2(treeId, failureClass);
  }

  private clearReviewTreeAttemptBatchReceiptsV2(treeId: string): void {
    this.database.sqlite.query("DELETE FROM review_tree_attempt_batches_v2 WHERE tree_id = ?").run(treeId);
  }

  private failReviewTreeAfterAuthorityLossV2(treeId: string, failureCode: string, epoch?: number): void {
    boundedTreeText(failureCode, "failureCode", 128);
    this.closeLiveTreeAttemptsV2(treeId, failureCode, epoch);
    this.clearReviewTreeAttemptBatchReceiptsV2(treeId);
    this.database.sqlite
      .query(
        "UPDATE review_agent_trees_v2 SET state = 'FAILED', failure_code = ?, lease_token = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ? AND state NOT IN ('COMPLETED','FAILED','CANCELLED')",
      )
      .run(failureCode, now(), treeId);
    this.database.sqlite
      .query(
        "UPDATE review_tree_adjudication_states_v1 SET state = 'FAILED', lease_token = NULL, lease_expires_at = NULL, updated_at = ? WHERE tree_id = ? AND state NOT IN ('COMPLETED','OWNER_CONFIRMATION','FAILED','CANCELLED')",
      )
      .run(now(), treeId);
  }

  private failExpiredReviewTreeAttemptAuthorityV2(input: ReviewTreeArtifactCheckpointV2): void {
    this.database.transaction(() => {
      const tree = this.database.sqlite
        .query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE id = ?")
        .get(input.treeId);
      if (
        tree === null ||
        tree === undefined ||
        tree.lease_token !== input.leaseToken ||
        tree.lease_epoch !== input.leaseEpoch ||
        tree.lease_expires_at === null ||
        tree.lease_expires_at <= now() ||
        (tree.state !== "RUNNING" && tree.state !== "SYNTHESIS_READY" && tree.state !== "SYNTHESIZING")
      )
        return;
      const row = this.database.sqlite
        .query<ReviewTreeAttemptRowV2, [string, string]>(
          "SELECT a.*, t.snapshot_digest FROM review_lane_attempts_v2 a JOIN review_agent_trees_v2 t ON t.id = a.tree_id WHERE a.tree_id = ? AND a.id = ?",
        )
        .get(input.treeId, input.attemptId);
      if (
        row === null ||
        row === undefined ||
        row.lease_epoch !== input.leaseEpoch ||
        row.descriptor_digest !== input.descriptorDigest ||
        (row.descriptor_expires_at <= now() && (row.lease_expires_at === null || row.lease_expires_at <= now()))
      )
        return;
      this.failReviewTreeAfterAuthorityLossV2(input.treeId, "lease_expired", input.leaseEpoch);
    });
  }

  private allocateReviewTreeAttemptV2(
    tree: ReviewTreeRowV2,
    lane: ReviewTreeLaneV2,
    attempt: number,
    maxAttempts: number,
    leaseMs: number,
  ): LaneAttemptV2 {
    this.assertReviewTreePreFenceAllocationV2(tree);
    const timestamp = now();
    const id = randomUUID();
    const launchNonce = randomUUID();
    const checkpointKey = randomUUID();
    const expiresAt = leaseExpiry(leaseMs);
    const descriptor = withAttemptDescriptorV2Digest({
      schemaVersion: 2,
      treeAuthorityId: tree.id,
      lane,
      attemptId: id,
      attempt,
      maxAttempts,
      launchNonce,
      checkpointKey,
      leaseEpoch: tree.lease_epoch,
      snapshotDigest: tree.snapshot_digest,
      expiresAt,
    });
    this.database.sqlite
      .query(`INSERT INTO review_lane_attempts_v2
      (id, tree_id, lane, attempt, max_attempts, state, launch_nonce, checkpoint_key, descriptor_expires_at, descriptor_digest, lease_epoch, lease_expires_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'ALLOCATED', ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        id,
        tree.id,
        lane,
        attempt,
        maxAttempts,
        launchNonce,
        checkpointKey,
        expiresAt,
        descriptor.descriptorDigest,
        tree.lease_epoch,
        expiresAt,
        timestamp,
        timestamp,
      );
    this.appendAudit(tree.repository_id, "review.tree.child.allocated", id, {
      treeId: tree.id,
      lane,
      attempt,
      descriptorDigest: descriptor.descriptorDigest,
    });
    return mapReviewTreeAttemptV2(this.reviewTreeAttemptRowV2(tree.id, id));
  }

  /** Single host-side gate: no lane allocation may cross accepted/publication authority. */
  private assertReviewTreePreFenceAllocationV2(tree: ReviewTreeRowV2): void {
    const adjudicated = this.database.sqlite
      .query<{ tree_id: string }, [string]>(
        "SELECT tree_id FROM review_tree_adjudication_states_v1 WHERE tree_id = ? AND (accepted_adjudication_digest IS NOT NULL OR final_evidence_digest IS NOT NULL OR state IN ('ADJUDICATED','SYNTHESIS_READY','SYNTHESIZING','FINALIZING','COMPLETED','OWNER_CONFIRMATION','FAILED','CANCELLED'))",
      )
      .get(tree.id);
    const treeIntent = this.database.sqlite
      .query<{ id: string }, [string]>(
        "SELECT id FROM review_tree_publication_intents_v2 WHERE tree_id = ? AND state <> 'RELEASED'",
      )
      .get(tree.id);
    const fenced = this.database.sqlite
      .query<{ id: string }, [string]>(`SELECT actions.id FROM action_reservations actions
      JOIN review_publication_intents intents ON intents.id = actions.publication_intent_id
      WHERE intents.source_tree_id = ? AND (actions.publication_target IS NOT NULL OR actions.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED','ABSENT')) LIMIT 1`)
      .get(tree.id);
    const legacy = this.database.sqlite
      .query<
        { forensic_id: string },
        [string, number, string]
      >(`SELECT fence.forensic_id FROM legacy_engine_adjudication_fences_v1 fence JOIN legacy_publication_forensics_v49 forensic ON forensic.id = fence.forensic_id
      WHERE fence.classification IN ('LEGACY_GET_ONLY','LEGACY_PUBLICATION_UNPROVABLE','LEGACY_TERMINAL_CONFIRMED')
        AND json_extract(forensic.job_snapshot_json, '$.repository_id') = ? AND json_extract(forensic.job_snapshot_json, '$.pull_request_number') = ? AND lower(json_extract(forensic.job_snapshot_json, '$.head_sha')) = lower(?) LIMIT 1`)
      .get(tree.repository_id, tree.pull_request_number, tree.head_sha);
    if (
      adjudicated != null ||
      treeIntent != null ||
      fenced != null ||
      legacy != null ||
      tree.state === "FINALIZING" ||
      tree.state === "COMPLETED" ||
      tree.state === "FAILED" ||
      tree.state === "CANCELLED" ||
      tree.accepted_synthesis_digest !== null
    )
      throw new Error("review tree allocation is post-fence or terminal");
  }

  /** Master recovery may continue accepted adjudication/synthesis work, but no
   * continuation may cross the durable publication POST fence. */
  private assertReviewTreeMasterContinuationV2(tree: ReviewTreeRowV2): void {
    const fenced = this.database.sqlite
      .query<{ id: string }, [string]>(`SELECT actions.id FROM action_reservations actions
      JOIN review_publication_intents intents ON intents.id = actions.publication_intent_id
      WHERE intents.source_tree_id = ? AND (actions.publication_target IS NOT NULL OR actions.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED','ABSENT')) LIMIT 1`)
      .get(tree.id);
    if (fenced != null || tree.state === "COMPLETED" || tree.state === "FAILED" || tree.state === "CANCELLED")
      throw new Error("review tree master continuation is publication-fenced or terminal");
  }

  private recycleCancelledReviewTreeAttemptV2(
    tree: ReviewTreeRowV2,
    row: ReviewTreeAttemptRowV2,
    leaseMs: number,
  ): LaneAttemptV2 {
    this.assertReviewTreePreFenceAllocationV2(tree);
    const timestamp = now();
    const expiresAt = leaseExpiry(leaseMs);
    const launchNonce = randomUUID();
    const checkpointKey = randomUUID();
    const descriptor = withAttemptDescriptorV2Digest({
      schemaVersion: 2,
      treeAuthorityId: tree.id,
      lane: row.lane,
      attemptId: row.id,
      attempt: row.attempt,
      maxAttempts: row.max_attempts,
      launchNonce,
      checkpointKey,
      leaseEpoch: tree.lease_epoch,
      snapshotDigest: tree.snapshot_digest,
      expiresAt,
    });
    const changed = this.database.sqlite
      .query(
        "UPDATE review_lane_attempts_v2 SET state = 'ALLOCATED', child_session_id = NULL, task_id = NULL, launch_nonce = ?, checkpoint_key = ?, descriptor_expires_at = ?, descriptor_digest = ?, lease_epoch = ?, lease_expires_at = ?, terminal_status = NULL, failure_class = NULL, artifact_digest = NULL, updated_at = ? WHERE id = ? AND state = 'CANCELLED'",
      )
      .run(
        launchNonce,
        checkpointKey,
        expiresAt,
        descriptor.descriptorDigest,
        tree.lease_epoch,
        expiresAt,
        timestamp,
        row.id,
      );
    if (changed.changes !== 1) throw new Error("review tree retry allocation recovery CAS failed");
    this.appendAudit(tree.repository_id, "review.tree.child.allocated", row.id, {
      treeId: tree.id,
      lane: row.lane,
      attempt: row.attempt,
      descriptorDigest: descriptor.descriptorDigest,
      recycled: true,
    });
    return mapReviewTreeAttemptV2(this.reviewTreeAttemptRowV2(tree.id, row.id));
  }

  allocateReviewTreeAttemptBatchV2(input: ReviewTreeAttemptBatchRequestV2): readonly AttemptDescriptorV2[] {
    const lanes = [...(input.lanes ?? REVIEW_TREE_LANES_V2)].sort();
    lanes.forEach(assertReviewTreeLaneV2);
    const maxAttempts = input.maxAttempts ?? REVIEW_TREE_LANE_MAX_ATTEMPTS_V2;
    const leaseMs = input.leaseMs ?? DEFAULT_LEASE_MS;
    if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 20)
      throw new TypeError("review tree attempt budget is invalid");
    if (!Number.isSafeInteger(leaseMs) || leaseMs < 1) throw new TypeError("review tree lease must be positive");
    if (input.idempotencyKey !== undefined) boundedTreeText(input.idempotencyKey, "idempotencyKey", 256);
    let rejection: string | undefined;
    const result = this.database.transaction(() => {
      const tree = this.reviewTreeLeaseV2(input.treeId, input.leaseToken, input.leaseEpoch, input.snapshotDigest);
      const requestJson = canonicalizeJson({
        lanes,
        snapshotDigest: tree.snapshot_digest,
        maxAttempts,
        leaseMs,
      } as unknown as JsonValue);
      if (input.idempotencyKey !== undefined) {
        const prior = this.database.sqlite
          .query<{ request_json: string; descriptors_json: string }, [string, string]>(
            "SELECT request_json, descriptors_json FROM review_tree_attempt_batches_v2 WHERE tree_id = ? AND idempotency_key = ?",
          )
          .get(tree.id, input.idempotencyKey);
        if (prior !== null && prior !== undefined) {
          if (prior.request_json !== requestJson)
            throw new Error("review tree attempt batch idempotency key conflicts");
          let parsed: unknown;
          try {
            parsed = JSON.parse(prior.descriptors_json) as unknown;
          } catch {
            this.database.sqlite
              .query("DELETE FROM review_tree_attempt_batches_v2 WHERE tree_id = ? AND idempotency_key = ?")
              .run(tree.id, input.idempotencyKey);
            rejection = "review tree attempt batch receipt is invalid";
            return [];
          }
          if (!Array.isArray(parsed)) {
            this.database.sqlite
              .query("DELETE FROM review_tree_attempt_batches_v2 WHERE tree_id = ? AND idempotency_key = ?")
              .run(tree.id, input.idempotencyKey);
            rejection = "review tree attempt batch receipt is invalid";
            return [];
          }
          const timestamp = now();
          const descriptors: AttemptDescriptorV2[] = [];
          let stale = false;
          let authorityExpired = false;
          for (const value of parsed) {
            if (value === null || typeof value !== "object" || Array.isArray(value)) {
              stale = true;
              break;
            }
            const descriptor = value as AttemptDescriptorV2;
            if (
              !REVIEW_TREE_LANE_SET_V2.has(descriptor.lane) ||
              descriptor.treeAuthorityId !== tree.id ||
              typeof descriptor.attemptId !== "string"
            ) {
              stale = true;
              break;
            }
            const row = this.database.sqlite
              .query<ReviewTreeAttemptRowV2, [string, string]>(
                "SELECT a.*, t.snapshot_digest FROM review_lane_attempts_v2 a JOIN review_agent_trees_v2 t ON t.id = a.tree_id WHERE a.tree_id = ? AND a.id = ?",
              )
              .get(tree.id, descriptor.attemptId);
            if (row === null || row === undefined) {
              stale = true;
              break;
            }
            let expected: AttemptDescriptorV2;
            try {
              expected = descriptorFromAttemptRowV2(row);
            } catch {
              stale = true;
              break;
            }
            if (
              canonicalizeJson(descriptor as unknown as JsonValue) !==
              canonicalizeJson(expected as unknown as JsonValue)
            ) {
              stale = true;
              break;
            }
            if (row.lease_epoch !== tree.lease_epoch) {
              stale = true;
              break;
            }
            if (REVIEW_TREE_BATCH_REPLAY_ATTEMPT_STATES_V2.has(row.state)) {
              // A replay can only launch an attempt while that attempt retains
              // live lane authority. Terminal/checkpointed attempts clear their
              // lane lease as part of their normal durable progression.
              if (
                row.lease_expires_at === null ||
                row.lease_expires_at <= timestamp ||
                row.descriptor_expires_at <= timestamp
              ) {
                authorityExpired = true;
                stale = true;
                break;
              }
              descriptors.push(expected);
              continue;
            }
            // A completed or otherwise terminal lane is no longer launchable.
            // It is nevertheless a valid idempotent batch member: do not turn
            // its intentionally-null lease into tree-wide authority loss, and
            // never allocate a successor from replay handling.
            if (row.state === "TERMINAL" || REVIEW_TREE_TERMINAL_ATTEMPT_STATES_V2.has(row.state)) continue;
            stale = true;
            break;
          }
          if (stale) {
            this.database.sqlite
              .query("DELETE FROM review_tree_attempt_batches_v2 WHERE tree_id = ? AND idempotency_key = ?")
              .run(tree.id, input.idempotencyKey);
            if (authorityExpired) this.failReviewTreeAfterAuthorityLossV2(tree.id, "lease_expired");
            rejection = "review tree attempt batch receipt is stale or expired";
            return [];
          }
          return descriptors;
        }
      }
      const descriptors: AttemptDescriptorV2[] = [];
      for (const lane of lanes) {
        const complete = this.database.sqlite
          .query<{ id: string }, [string, string]>(
            "SELECT id FROM review_lane_artifacts_v2 WHERE tree_id = ? AND lane = ? AND status = 'COMPLETE' LIMIT 1",
          )
          .get(tree.id, lane);
        if (complete !== null && complete !== undefined) continue;
        const current = this.database.sqlite
          .query<ReviewTreeAttemptRowV2, [string, string]>(
            "SELECT a.*, t.snapshot_digest FROM review_lane_attempts_v2 a JOIN review_agent_trees_v2 t ON t.id = a.tree_id WHERE a.tree_id = ? AND a.lane = ? AND a.state IN ('ALLOCATED','BOUND','RUNNING','TERMINAL') ORDER BY a.attempt DESC LIMIT 1",
          )
          .get(tree.id, lane);
        if (current !== null && current !== undefined) {
          if (
            (current.lease_expires_at !== null &&
              current.lease_expires_at <= now() &&
              REVIEW_TREE_LIVE_ATTEMPT_STATES_V2.has(current.state)) ||
            current.lease_expires_at === null ||
            current.lease_expires_at <= now()
          ) {
            this.failReviewTreeAfterAuthorityLossV2(tree.id, "lease_expired");
            this.appendAudit(tree.repository_id, "review.tree.child.reaped", current.id, {
              treeId: tree.id,
              lane,
              reason: "lease_expired",
              treeTerminal: true,
            });
            rejection = "review tree attempt lease expired; tree was terminalized";
            return [];
          }
          if (current.lease_expires_at !== null && current.lease_expires_at > now())
            descriptors.push(descriptorFromAttemptRowV2(current));
          continue;
        }
        const latest = this.database.sqlite
          .query<{ attempt: number }, [string, string]>(
            "SELECT attempt FROM review_lane_attempts_v2 WHERE tree_id = ? AND lane = ? ORDER BY attempt DESC LIMIT 1",
          )
          .get(tree.id, lane);
        if (latest !== null && latest !== undefined) continue;
        descriptors.push(this.allocateReviewTreeAttemptV2(tree, lane, 1, maxAttempts, leaseMs).descriptor);
      }
      if (input.idempotencyKey !== undefined)
        this.database.sqlite
          .query(
            "INSERT INTO review_tree_attempt_batches_v2 (tree_id, idempotency_key, request_json, descriptors_json, created_at) VALUES (?, ?, ?, ?, ?)",
          )
          .run(
            tree.id,
            input.idempotencyKey,
            requestJson,
            canonicalizeJson(descriptors as unknown as JsonValue),
            now(),
          );
      return descriptors;
    });
    if (rejection !== undefined) throw new Error(rejection);
    return result;
  }

  allocateReviewTreeAttemptsV2(input: ReviewTreeAttemptBatchRequestV2): readonly AttemptDescriptorV2[] {
    return this.allocateReviewTreeAttemptBatchV2(input);
  }

  bindReviewTreeAttemptV2(input: ReviewTreeAttemptBindV2): LaneAttemptV2 {
    const childSessionId = this.assertChildIdentityV2(input.childSessionId, "childSessionId");
    const taskId = this.assertChildIdentityV2(input.taskId, "taskId");
    if (childSessionId === taskId) throw new Error("review tree child session and task identities must differ");
    return this.database.transaction(() => {
      const row = this.reviewTreeAttemptRowV2(input.treeId, input.attemptId);
      this.reviewTreeAttemptAuthorityV2(row, input);
      if (row.descriptor_digest !== input.descriptorDigest || row.launch_nonce !== input.launchNonce)
        throw new Error("review tree attempt descriptor is stale or foreign");
      if (row.attempt === 1 && input.permitId !== undefined)
        throw new Error("initial review tree attempt cannot consume a retry permit");
      if (row.child_session_id !== null || row.task_id !== null) {
        if (row.child_session_id === childSessionId && row.task_id === taskId) return mapReviewTreeAttemptV2(row);
        throw new Error("review tree attempt is already bound to another child");
      }
      const permit =
        row.attempt > 1
          ? input.permitId !== undefined
            ? this.database.sqlite
                .query<
                  {
                    id: string;
                    tree_id: string;
                    lane: ReviewTreeLaneV2;
                    prior_attempt_id: string;
                    prior_artifact_digest: string;
                    failure_class: string;
                    descriptor_json: string;
                    descriptor_digest: string;
                    consumed_at: string | null;
                  },
                  [string, string]
                >("SELECT * FROM review_tree_retry_permits_v2 WHERE id = ? AND tree_id = ?")
                .get(input.permitId, input.treeId)
            : this.database.sqlite
                .query<
                  {
                    id: string;
                    tree_id: string;
                    lane: ReviewTreeLaneV2;
                    prior_attempt_id: string;
                    prior_artifact_digest: string;
                    failure_class: string;
                    descriptor_json: string;
                    descriptor_digest: string;
                    consumed_at: string | null;
                  },
                  [string, string]
                >(
                  "SELECT * FROM review_tree_retry_permits_v2 WHERE tree_id = ? AND descriptor_digest = ? AND consumed_at IS NULL ORDER BY created_at DESC LIMIT 1",
                )
                .get(input.treeId, row.descriptor_digest)
          : null;
      if (row.attempt > 1) {
        if (permit === null || permit === undefined) throw new Error("retry attempts require a retry permit");
        const prior = this.reviewTreeAttemptRowV2(input.treeId, permit.prior_attempt_id);
        const descriptor = descriptorFromAttemptRowV2(row);
        const priorArtifactMatches =
          prior.artifact_digest === permit.prior_artifact_digest ||
          (prior.artifact_digest === null &&
            permit.prior_artifact_digest === sha256Hex(`${prior.id}:${permit.failure_class}`));
        if (
          permit.lane !== row.lane ||
          prior.attempt + 1 !== row.attempt ||
          prior.lane !== row.lane ||
          prior.state !== "RETRYABLE" ||
          !priorArtifactMatches ||
          prior.failure_class !== permit.failure_class ||
          permit.descriptor_digest !== row.descriptor_digest ||
          permit.descriptor_json !== canonicalizeJson(descriptor as unknown as JsonValue)
        )
          throw new Error("review tree retry permit does not match attempt descriptor");
        if (permit.consumed_at !== null && (row.child_session_id === null || row.task_id === null))
          throw new Error("review tree retry permit was already consumed");
        if (permit.consumed_at === null) {
          const consumed = this.database.sqlite
            .query(
              "UPDATE review_tree_retry_permits_v2 SET consumed_at = ? WHERE id = ? AND tree_id = ? AND consumed_at IS NULL",
            )
            .run(now(), permit.id, input.treeId);
          if (consumed.changes !== 1) throw new Error("review tree retry permit was already consumed");
        }
      }
      const changed = this.database.sqlite
        .query(
          "UPDATE review_lane_attempts_v2 SET child_session_id = ?, task_id = ?, state = 'BOUND', updated_at = ? WHERE id = ? AND state = 'ALLOCATED' AND descriptor_digest = ? AND launch_nonce = ? AND lease_epoch = ? AND (descriptor_expires_at > ? OR lease_expires_at > ?) AND lease_expires_at > ?",
        )
        .run(
          childSessionId,
          taskId,
          now(),
          input.attemptId,
          input.descriptorDigest,
          input.launchNonce,
          input.leaseEpoch,
          now(),
          now(),
          now(),
        );
      if (changed.changes !== 1) throw new Error("review tree attempt bind CAS failed");
      this.appendAudit(null, "review.tree.child.bound", input.attemptId, {
        treeId: input.treeId,
        childSessionId,
        taskId,
      });
      return mapReviewTreeAttemptV2(this.reviewTreeAttemptRowV2(input.treeId, input.attemptId));
    });
  }

  transitionReviewTreeAttemptV2(input: ReviewTreeAttemptLifecycleV2): LaneAttemptV2 {
    const childSessionId = this.assertChildIdentityV2(input.childSessionId, "childSessionId");
    const taskId = this.assertChildIdentityV2(input.taskId, "taskId");
    if (childSessionId === taskId) throw new Error("review tree child session and task identities must differ");
    return this.database.transaction(() => {
      const row = this.reviewTreeAttemptRowV2(input.treeId, input.attemptId);
      this.reviewTreeAttemptAuthorityV2(row, input);
      if (
        row.descriptor_digest !== input.descriptorDigest ||
        row.child_session_id !== childSessionId ||
        row.task_id !== taskId
      )
        throw new Error("review tree child lifecycle identity is foreign or stale");
      if (input.status === undefined) {
        if (row.state === "RUNNING") return mapReviewTreeAttemptV2(row);
        if (row.state !== "BOUND") throw new Error("review tree attempt cannot start from its current state");
        const started = this.database.sqlite
          .query(
            "UPDATE review_lane_attempts_v2 SET state = 'RUNNING', updated_at = ? WHERE id = ? AND state = 'BOUND' AND (descriptor_expires_at > ? OR lease_expires_at > ?) AND lease_expires_at > ?",
          )
          .run(now(), input.attemptId, now(), now(), now());
        if (started.changes !== 1) throw new Error("review tree attempt start CAS failed");
      } else {
        if (row.state === "TERMINAL" && row.artifact_digest === null) {
          if (
            row.terminal_status === input.status &&
            (input.status === "COMPLETE" ||
              row.failure_class === (input.status === "CANCELLED" ? "cancelled" : input.failureClass))
          )
            return mapReviewTreeAttemptV2(row);
          throw new Error("review tree attempt terminal status conflicts with durable lifecycle");
        }
        if (row.state !== "RUNNING") throw new Error("review tree attempt cannot terminalize from its current state");
        const status = input.status;
        const failureClass = status === "CANCELLED" ? "cancelled" : input.failureClass;
        if (status !== "COMPLETE" && status !== "CANCELLED" && !failureClass)
          throw new Error("terminal retryable attempt requires failureClass");
        if (failureClass !== undefined) boundedTreeText(failureClass, "failureClass", 128);
        const terminalized = this.database.sqlite
          .query(
            "UPDATE review_lane_attempts_v2 SET state = 'TERMINAL', terminal_status = ?, failure_class = ?, lease_expires_at = NULL, updated_at = ? WHERE id = ? AND state = 'RUNNING' AND descriptor_digest = ? AND (descriptor_expires_at > ? OR lease_expires_at > ?) AND lease_expires_at > ?",
          )
          .run(status, failureClass ?? null, now(), input.attemptId, input.descriptorDigest, now(), now(), now());
        if (terminalized.changes !== 1) throw new Error("review tree attempt terminal CAS failed");
      }
      this.appendAudit(null, "review.tree.child.lifecycle", input.attemptId, {
        treeId: input.treeId,
        status: input.status ?? "RUNNING",
      });
      return mapReviewTreeAttemptV2(this.reviewTreeAttemptRowV2(input.treeId, input.attemptId));
    });
  }

  /** Persists the host-owned read receipt ledger before artifact checkpoint. */
  recordReviewTreeReceiptLedgerV1(input: {
    readonly treeId: string;
    readonly lane: ReviewTreeLaneV2;
    readonly attempt: number;
    readonly ledger: JsonValue;
    readonly ledgerDigest: string;
  }): string {
    assertReviewTreeLaneV2(input.lane);
    safePositiveV1(input.attempt, "receipt ledger attempt");
    const digest = assertSha256(input.ledgerDigest, "receipt ledger digest");
    const ledgerJson = canonicalizeJson(input.ledger);
    if (Buffer.byteLength(ledgerJson, "utf8") > 262_144 || sha256Hex(ledgerJson) !== digest)
      throw new TypeError("receipt ledger canonical bytes do not match its digest or bound");
    return this.database.transaction(() => {
      const legacyAttempt = this.database.sqlite
        .query<{ id: string }, [string, string, number]>(
          "SELECT id FROM review_lane_attempts_v2 WHERE tree_id = ? AND lane = ? AND attempt = ?",
        )
        .get(input.treeId, input.lane, input.attempt);
      const independentAttempt = this.database.sqlite
        .query<{ session_binding_id: string }, [string, string, number]>(
          "SELECT session_binding_id FROM review_session_bindings_v1 WHERE tree_id = ? AND role = 'LANE' AND lane = ? AND attempt = ?",
        )
        .get(input.treeId, input.lane, input.attempt);
      if (legacyAttempt === null && independentAttempt === null)
        throw new Error("receipt ledger binds a foreign attempt");
      this.database.sqlite
        .query(
          "INSERT INTO review_tree_receipt_ledgers_v1 (tree_id, lane, attempt, ledger_digest, ledger_json, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(tree_id, lane, attempt) DO NOTHING",
        )
        .run(input.treeId, input.lane, input.attempt, digest, ledgerJson, now());
      const existing = this.database.sqlite
        .query<{ ledger_digest: string; ledger_json: string }, [string, string, number]>(
          "SELECT ledger_digest, ledger_json FROM review_tree_receipt_ledgers_v1 WHERE tree_id = ? AND lane = ? AND attempt = ?",
        )
        .get(input.treeId, input.lane, input.attempt);
      if (existing == null || existing.ledger_digest !== digest || existing.ledger_json !== ledgerJson)
        throw new Error("receipt ledger conflicts with immutable bytes");
      return digest;
    });
  }

  private rejectMalformedReviewTreeArtifactV1(input: ReviewTreeArtifactCheckpointV2, error: TypeError): void {
    this.database.transaction(() => {
      this.reviewTreeLeaseV2(input.treeId, input.leaseToken ?? "", input.leaseEpoch);
      const row = this.reviewTreeAttemptRowV2(input.treeId, input.attemptId);
      if (row.state !== "TERMINAL") return;
      const artifactDigest = /^[0-9a-f]{64}$/.test(input.artifactDigest)
        ? input.artifactDigest
        : sha256Hex(JSON.stringify(input.artifact) ?? "unserializable");
      const diagnostic = boundedTreeText(error.message, "artifact rejection diagnostic", 1_000);
      this.database.sqlite
        .query(`INSERT INTO review_tree_artifact_rejections_v1
        (id, tree_id, attempt_id, artifact_digest, rejection_code, diagnostic_digest, created_at)
        VALUES (?, ?, ?, ?, 'schema_invalid', ?, ?) ON CONFLICT(tree_id, attempt_id, artifact_digest) DO NOTHING`)
        .run(randomUUID(), input.treeId, input.attemptId, artifactDigest, sha256Hex(diagnostic), now());
      const exhausted = row.attempt >= row.max_attempts;
      this.database.sqlite
        .query(
          "UPDATE review_lane_attempts_v2 SET state = ?, failure_class = 'artifact_reject:schema_invalid', artifact_digest = ?, updated_at = ? WHERE id = ? AND state = 'TERMINAL'",
        )
        .run(exhausted ? "EXHAUSTED" : "RETRYABLE", artifactDigest, now(), row.id);
      this.database.sqlite.query("DELETE FROM review_tree_attempt_batches_v2 WHERE tree_id = ?").run(input.treeId);
      if (!exhausted) {
        const tree = this.database.sqlite
          .query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE id = ?")
          .get(input.treeId);
        if (tree == null) throw new Error("review tree disappeared during malformed artifact rejection");
        this.assertReviewTreePreFenceAllocationV2(tree);
        this.allocateReviewTreeAttemptV2(tree, row.lane, row.attempt + 1, row.max_attempts, DEFAULT_LEASE_MS);
        return;
      }
      this.closeAllLiveTreeAttemptsV2(input.treeId, "raw_artifact_exhausted");
      const descriptor = canonicalizeJson({
        schemaVersion: 1,
        reasonCode: "raw_artifact_exhausted",
        lane: row.lane,
        attempt: row.attempt,
        artifactDigest,
      });
      this.database.sqlite
        .query(
          "INSERT INTO review_owner_confirmations_v1 (tree_id, reason_code, descriptor_json, finding_count, created_at) VALUES (?, 'raw_artifact_exhausted', ?, 0, ?) ON CONFLICT(tree_id) DO NOTHING",
        )
        .run(input.treeId, descriptor, now());
      this.database.sqlite
        .query(
          "UPDATE review_tree_adjudication_states_v1 SET state = 'OWNER_CONFIRMATION', lease_token = NULL, lease_expires_at = NULL, updated_at = ? WHERE tree_id = ? AND state NOT IN ('COMPLETED','OWNER_CONFIRMATION')",
        )
        .run(now(), input.treeId);
      this.database.sqlite
        .query(
          "UPDATE review_agent_trees_v2 SET state = 'FAILED', failure_code = 'review_owner_confirmation_required', lease_token = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ? AND state NOT IN ('COMPLETED','FAILED','CANCELLED')",
        )
        .run(now(), input.treeId);
      this.terminalizeOwnerJobForTreeV1(input.treeId, now());
    });
  }

  private terminalizeOwnerJobForTreeV1(treeId: string, timestamp: string): void {
    this.database.sqlite
      .query(`UPDATE review_jobs SET state = 'FAILED', finished_at = ?, error = 'review_owner_confirmation_required',
      completion_code = 'review_owner_confirmation_required', retry_not_before = NULL, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL
      WHERE state = 'RUNNING'
        AND (SELECT COUNT(*) FROM review_runs run WHERE run.job_id = review_jobs.id) >= 10
        AND EXISTS (
        SELECT 1 FROM review_tree_job_owners_v1 owner
        WHERE owner.tree_id = ? AND owner.job_id = review_jobs.id
          AND owner.claim_token = review_jobs.claim_token
          AND owner.evidence_epoch = review_jobs.evidence_epoch
      )`)
      .run(timestamp, treeId);
    this.database.sqlite
      .query(`UPDATE review_jobs SET state = 'QUEUED', started_at = NULL, finished_at = NULL,
      error = 'native_tree_material_retry', completion_code = 'native_tree_material_retry',
      retry_not_before = ?, heartbeat_at = NULL,
      lease_expires_at = NULL, claim_token = NULL
      WHERE state = 'RUNNING'
        AND (SELECT COUNT(*) FROM review_runs run WHERE run.job_id = review_jobs.id) < 10
        AND EXISTS (
        SELECT 1 FROM review_tree_job_owners_v1 owner
        WHERE owner.tree_id = ? AND owner.job_id = review_jobs.id
          AND owner.claim_token = review_jobs.claim_token
          AND owner.evidence_epoch = review_jobs.evidence_epoch
      )`)
      .run(timestamp, treeId);
  }

  checkpointReviewTreeArtifactV2(input: ReviewTreeArtifactCheckpointV2): LaneAttemptV2 {
    let result: LaneAttemptV2 | undefined;
    try {
      result = this.database.transaction(() => {
        const row = this.reviewTreeAttemptRowV2(input.treeId, input.attemptId);
        if (row.descriptor_digest !== input.descriptorDigest || row.checkpoint_key !== input.checkpointKey) {
          this.failReviewTreeAfterAuthorityLossV2(input.treeId, "descriptor_conflict");
          return undefined;
        }
        const artifactDigest = assertSha256(input.artifactDigest, "artifactDigest");
        const artifact = input.artifact;
        const normalized = this.canonicalReviewTreeArtifactV2(artifact);
        const canonical = normalized.canonical;
        const terminalSessionId = this.assertChildIdentityV2(artifact.terminalSdkSessionId, "terminalSdkSessionId");
        const terminalTaskId = this.assertChildIdentityV2(artifact.terminalTaskId, "terminalTaskId");
        if (terminalSessionId === terminalTaskId)
          throw new Error("review tree artifact session and task identities must differ");
        if (
          artifact.treeId !== row.tree_id ||
          artifact.lane !== row.lane ||
          artifact.attempt !== row.attempt ||
          artifact.snapshotDigest !== row.snapshot_digest ||
          row.child_session_id === null ||
          row.task_id === null ||
          terminalSessionId !== row.child_session_id ||
          terminalTaskId !== row.task_id
        )
          throw new Error("review tree artifact identity is invalid");
        if (row.terminal_status !== artifact.status)
          throw new Error("review tree artifact status does not match durable lifecycle");
        if ((artifact.failureClass ?? null) !== row.failure_class)
          throw new Error("review tree artifact failure class does not match durable lifecycle");
        const findings = normalized.findings;
        const limitations = normalized.limitations;
        const missingCoverage = normalized.missingCoverage;
        if (
          artifact.status === "COMPLETE" &&
          (!artifact.coverageProof.complete || artifact.coverageProof.missingCoverage.length > 0)
        )
          throw new Error("COMPLETE artifact lacks complete coverage proof");
        if (artifact.status === "INCONCLUSIVE" && missingCoverage.length === 0)
          throw new Error("INCONCLUSIVE artifact requires missing coverage");
        if (artifact.status === "INCONCLUSIVE" && !artifact.failureClass)
          throw new Error("INCONCLUSIVE artifact requires failureClass");
        if (artifact.status === "FAILED" && !artifact.failureClass)
          throw new Error("FAILED artifact requires failureClass");
        let rawFindings: readonly RawFindingV1[] = [];
        let typedLimitations: readonly TypedLimitationV1[] = [];
        let validatedFindings: readonly ValidatedFindingV1[] = [];
        let rawEvidenceDigest: string | undefined;
        let validatedFindingsDigest: string | undefined;
        let typedLimitationsDigest: string | undefined;
        let receiptLedgerDigest: string | undefined;
        let receiptLedgerJson: string | undefined;
        if (artifact.status === "COMPLETE") {
          const receiptLedger = this.database.sqlite
            .query<{ ledger_digest: string; ledger_json: string }, [string, string, number]>(
              "SELECT ledger_digest, ledger_json FROM review_tree_receipt_ledgers_v1 WHERE tree_id = ? AND lane = ? AND attempt = ?",
            )
            .get(row.tree_id, row.lane, row.attempt);
          receiptLedgerDigest =
            artifact.coverageProof.receiptsDigest === undefined
              ? undefined
              : assertSha256(artifact.coverageProof.receiptsDigest, "coverage receipt digest");
          if (
            receiptLedger == null ||
            receiptLedgerDigest === undefined ||
            receiptLedger.ledger_digest !== receiptLedgerDigest
          )
            throw new TypeError("COMPLETE artifact requires its authenticated receipt ledger");
          receiptLedgerJson = receiptLedger.ledger_json;
          const ledger = JSON.parse(receiptLedgerJson) as JsonValue;
          for (const finding of findings) validateSourceReceiptBindingV1(finding.evidence, ledger);
          validateSourceReceiptBindingV1(artifact.conclusion.evidence, ledger);
          rawFindings = findings.map((wire, rawIndex) =>
            Object.freeze({
              ...wire,
              rawFindingId: hostRawFindingIdV1(row.tree_id, row.snapshot_digest, row.lane, rawIndex, wire),
            }),
          );
          typedLimitations = limitations.map((wire) =>
            hostTypedLimitationV1(row.tree_id, row.snapshot_digest, row.lane, wire),
          );
          validatedFindings = normalizeValidatedFindingsV1(row.tree_id, row.snapshot_digest, { [row.lane]: findings });
          rawEvidenceDigest = sha256Hex(
            canonicalizeJson(
              verifiedJsonValue({ rawFindings, conclusion: artifact.conclusion }, "raw findings and lane conclusion"),
            ),
          );
          validatedFindingsDigest = sha256Hex(
            canonicalizeJson(verifiedJsonValue(validatedFindings, "validated findings")),
          );
          typedLimitationsDigest = sha256Hex(
            canonicalizeJson(verifiedJsonValue(typedLimitations, "typed limitations")),
          );
        }
        const digest = sha256Hex(canonical);
        if (digest !== artifactDigest) throw new Error("review tree artifact digest mismatch");
        const existing = this.database.sqlite
          .query<{ artifact_digest: string; canonical_json: string }, [string, string, number]>(
            "SELECT artifact_digest, canonical_json FROM review_lane_artifacts_v2 WHERE tree_id = ? AND lane = ? AND attempt = ?",
          )
          .get(row.tree_id, row.lane, row.attempt);
        if (existing !== null && existing !== undefined) {
          if (
            existing.artifact_digest === artifactDigest &&
            existing.canonical_json === canonical &&
            REVIEW_TREE_TERMINAL_ATTEMPT_STATES_V2.has(row.state) &&
            row.artifact_digest === artifactDigest
          )
            return mapReviewTreeAttemptV2(row);
          // A conflicting replay is a tree-fatal integrity violation even when
          // the descriptor lease has expired. Recovery may extend the lease for
          // byte-identical replay, but it never permits descriptor/artifact
          // tampering to pass through the authority gate.
          let tree: ReviewTreeRowV2;
          try {
            tree = this.reviewTreeAttemptAuthorityV2(row, input);
          } catch {
            this.failReviewTreeAfterAuthorityLossV2(row.tree_id, "artifact_checksum_conflict");
            return undefined;
          }
          this.closeAllLiveTreeAttemptsV2(tree.id, "artifact_checksum_conflict");
          this.database.sqlite
            .query(
              "UPDATE review_agent_trees_v2 SET state = 'FAILED', failure_code = 'artifact_checksum_conflict', lease_token = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ? AND state NOT IN ('COMPLETED','FAILED','CANCELLED')",
            )
            .run(now(), tree.id);
          this.appendAudit(tree.repository_id, "review.tree.artifact.rejected", row.id, {
            treeId: tree.id,
            lane: row.lane,
            reason: "artifact_checksum_conflict",
          });
          return undefined;
        }
        const tree = this.reviewTreeAttemptAuthorityV2(row, input);
        if (artifact.status === "COMPLETE") {
          if (tree.engine_digest === null) throw new TypeError("COMPLETE artifact requires current engine binding");
          const bindingRow = this.database.sqlite
            .query<{ binding_json: string }, [string]>(
              "SELECT binding_json FROM review_engine_bindings_v1 WHERE digest = ?",
            )
            .get(tree.engine_digest);
          if (bindingRow == null) throw new TypeError("COMPLETE artifact engine binding is missing");
          const binding = JSON.parse(bindingRow.binding_json) as EngineBindingV1;
          validateEngineBindingV1(binding);
          const policyDigests = findings
            .flatMap((finding) => sourcePolicyDigestsV1(finding.evidence))
            .concat(
              limitations.flatMap((limitation) =>
                limitation.evidence === undefined ? [] : sourcePolicyDigestsV1(limitation.evidence),
              ),
              sourcePolicyDigestsV1(artifact.conclusion.evidence),
            );
          if (policyDigests.some((digest) => digest !== binding.hostPolicyBundleDigest))
            throw new TypeError("source evidence binds an unauthenticated host policy bundle");
        }
        if (row.state !== "TERMINAL") throw new Error("review tree attempt is not awaiting a checkpoint");
        const timestamp = now();
        this.database.sqlite
          .query(`INSERT INTO review_lane_artifacts_v2
        (id, tree_id, lane, attempt, status, snapshot_digest, output_digest, findings_json, limitations_json, coverage_proof_json, coverage_proof_digest, irc_digest, terminal_sdk_session_id, terminal_task_id, checkpoint_key, artifact_digest, canonical_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(
            randomUUID(),
            tree.id,
            row.lane,
            row.attempt,
            artifact.status,
            tree.snapshot_digest,
            artifact.outputDigest,
            canonicalizeJson(verifiedJsonValue(findings, "raw findings")),
            canonicalizeJson(verifiedJsonValue(limitations, "typed limitations")),
            canonicalizeJson(verifiedJsonValue(artifact.coverageProof, "coverage proof")),
            artifact.coverageProofDigest,
            artifact.ircDigest,
            terminalSessionId,
            terminalTaskId,
            row.checkpoint_key,
            artifactDigest,
            canonical,
            timestamp,
          );
        if (artifact.status === "COMPLETE") {
          for (const [rawIndex, raw] of rawFindings.entries()) {
            const finding = validatedFindings.find((candidate) => candidate.rawFindingIds.includes(raw.rawFindingId));
            if (finding === undefined) throw new Error("validated finding lost a raw origin");
            this.database.sqlite
              .query(
                "INSERT INTO review_finding_origins_v1 (tree_id, finding_id, raw_finding_id, lane, raw_index, wire_finding_digest, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
              )
              .run(
                tree.id,
                finding.findingId,
                raw.rawFindingId,
                row.lane,
                rawIndex,
                sha256Hex(canonicalizeJson(findings[rawIndex] as unknown as JsonValue)),
                timestamp,
              );
          }
          this.database.sqlite
            .query(`INSERT INTO review_tree_validations_v1
          (tree_id, lane, attempt, artifact_digest, raw_evidence_digest, receipt_ledger_digest, validated_findings_digest, typed_limitations_digest, validation_json, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(
              tree.id,
              row.lane,
              row.attempt,
              artifactDigest,
              rawEvidenceDigest!,
              receiptLedgerDigest!,
              validatedFindingsDigest!,
              typedLimitationsDigest!,
              canonicalizeJson({
                rawFindings,
                conclusion: artifact.conclusion,
                typedLimitations,
                validatedFindings,
              } as unknown as JsonValue),
              timestamp,
            );
        }
        const nextState: LaneAttemptV2["state"] =
          artifact.status === "COMPLETE"
            ? "CHECKPOINTED"
            : artifact.status === "CANCELLED"
              ? "CANCELLED"
              : row.attempt >= row.max_attempts
                ? "EXHAUSTED"
                : "RETRYABLE";
        const checkpointFailureClass =
          artifact.status === "COMPLETE"
            ? null
            : (artifact.failureClass ?? (artifact.status === "CANCELLED" ? "cancelled" : row.failure_class));
        const checkpointed = this.database.sqlite
          .query(
            "UPDATE review_lane_attempts_v2 SET state = ?, artifact_digest = ?, failure_class = ?, updated_at = ? WHERE id = ? AND state = 'TERMINAL' AND terminal_status = ?",
          )
          .run(nextState, artifactDigest, checkpointFailureClass, timestamp, row.id, artifact.status);
        if (checkpointed.changes !== 1) throw new Error("review tree artifact checkpoint CAS failed");
        if (artifact.status === "COMPLETE") {
          const count =
            this.database.sqlite
              .query<{ count: number }, [string]>(
                "SELECT COUNT(*) AS count FROM review_lane_artifacts_v2 WHERE tree_id = ? AND status = 'COMPLETE'",
              )
              .get(tree.id)?.count ?? 0;
          if (count === 5) {
            const rows = this.database.sqlite
              .query<
                { raw_evidence_digest: string; receipt_ledger_digest: string; validated_findings_digest: string },
                [string]
              >(
                "SELECT raw_evidence_digest, receipt_ledger_digest, validated_findings_digest FROM review_tree_validations_v1 WHERE tree_id = ? ORDER BY lane",
              )
              .all(tree.id);
            if (rows.length !== 5)
              throw new Error("review tree adjudication readiness requires five validation ledgers");
            const aggregate = (key: keyof (typeof rows)[number]) =>
              sha256Hex(canonicalizeJson(rows.map((value) => value[key])));
            const ready = this.database.sqlite
              .query(
                "UPDATE review_tree_adjudication_states_v1 SET raw_evidence_digest = ?, receipt_ledger_digest = ?, validated_findings_digest = ?, updated_at = ? WHERE tree_id = ? AND state = 'ADJUDICATION_READY'",
              )
              .run(
                aggregate("raw_evidence_digest"),
                aggregate("receipt_ledger_digest"),
                aggregate("validated_findings_digest"),
                timestamp,
                tree.id,
              );
            if (ready.changes !== 1) throw new Error("review tree adjudication readiness CAS failed");
          }
        } else if (nextState === "CANCELLED") {
          this.closeAllLiveTreeAttemptsV2(tree.id, "lane_cancelled");
          this.database.sqlite
            .query(
              "UPDATE review_agent_trees_v2 SET state = 'CANCELLED', failure_code = 'lane_cancelled', lease_token = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ? AND state NOT IN ('COMPLETED','FAILED','CANCELLED')",
            )
            .run(timestamp, tree.id);
        } else if (nextState === "EXHAUSTED") {
          this.closeAllLiveTreeAttemptsV2(tree.id, "lane_exhausted");
          this.database.sqlite
            .query(
              "UPDATE review_agent_trees_v2 SET state = 'FAILED', failure_code = 'lane_exhausted', lease_token = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ? AND state NOT IN ('COMPLETED','FAILED','CANCELLED')",
            )
            .run(timestamp, tree.id);
        }
        this.appendAudit(tree.repository_id, "review.tree.artifact.accepted", row.id, {
          treeId: tree.id,
          lane: row.lane,
          status: artifact.status,
          artifactDigest: input.artifactDigest,
        });
        return mapReviewTreeAttemptV2(this.reviewTreeAttemptRowV2(tree.id, row.id));
      });
    } catch (error) {
      if (
        error instanceof Error &&
        (error.message === "review tree attempt authority is stale or expired" ||
          error.message === "review tree attempt lease is stale or expired")
      )
        this.failExpiredReviewTreeAttemptAuthorityV2(input);
      if (error instanceof Error && error.message === "review tree artifact digest mismatch")
        this.failReviewTreeAfterAuthorityLossV2(input.treeId, "artifact_checksum_conflict");
      if (error instanceof TypeError && !error.message.startsWith("artifactDigest must be"))
        this.rejectMalformedReviewTreeArtifactV1(input, error);
      if (error instanceof TypeError && error.message.startsWith("artifactDigest must be"))
        this.failReviewTreeAfterAuthorityLossV2(input.treeId, "artifact_checksum_conflict");
      throw error;
    }
    if (result === undefined) throw new Error("review tree artifact checkpoint conflicts with immutable evidence");
    return result;
  }

  issueReviewTreeRetryPermitV2(input: ReviewTreeRetryRequestV2): ReviewTreeRetryPermitV2 | undefined {
    assertReviewTreeLaneV2(input.lane);
    const maxAttempts = input.maxAttempts ?? REVIEW_TREE_LANE_MAX_ATTEMPTS_V2;
    const leaseMs = input.leaseMs ?? DEFAULT_LEASE_MS;
    boundedTreeText(input.failureClass, "failureClass", 128);
    if (input.permitId !== undefined) boundedTreeText(input.permitId, "permitId", 256);
    if (
      !Number.isSafeInteger(maxAttempts) ||
      maxAttempts < 1 ||
      maxAttempts > 20 ||
      !Number.isSafeInteger(leaseMs) ||
      leaseMs < 1
    )
      throw new TypeError("review tree retry budget or lease is invalid");
    return this.database.transaction(() => {
      const tree = this.reviewTreeLeaseV2(input.treeId, input.leaseToken, input.leaseEpoch);
      const prior = this.reviewTreeAttemptRowV2(input.treeId, input.priorAttemptId);
      const priorArtifactDigest = assertSha256(input.priorArtifactDigest, "priorArtifactDigest");
      if (
        prior.lane !== input.lane ||
        prior.state !== "RETRYABLE" ||
        prior.artifact_digest !== priorArtifactDigest ||
        prior.failure_class !== input.failureClass
      )
        throw new Error("review tree retry request does not bind a retryable attempt");
      const existing = this.database.sqlite
        .query<
          {
            id: string;
            lane: ReviewTreeLaneV2;
            prior_artifact_digest: string;
            failure_class: string;
            descriptor_json: string;
            descriptor_digest: string;
            consumed_at: string | null;
          },
          [string, string]
        >(
          "SELECT id, lane, prior_artifact_digest, failure_class, descriptor_json, descriptor_digest, consumed_at FROM review_tree_retry_permits_v2 WHERE tree_id = ? AND prior_attempt_id = ?",
        )
        .get(tree.id, prior.id);
      if (existing !== null && existing !== undefined) {
        if (existing.consumed_at !== null) throw new Error("review tree retry permit was already consumed");
        let target = this.database.sqlite
          .query<ReviewTreeAttemptRowV2, [string, string]>(
            "SELECT a.*, t.snapshot_digest FROM review_lane_attempts_v2 a JOIN review_agent_trees_v2 t ON t.id = a.tree_id WHERE a.id = ? AND a.tree_id = ?",
          )
          .get(JSON.parse(existing.descriptor_json).attemptId as string, tree.id);
        if (
          target === null ||
          target === undefined ||
          existing.lane !== prior.lane ||
          existing.prior_artifact_digest !== priorArtifactDigest ||
          existing.failure_class !== input.failureClass ||
          existing.descriptor_digest !== target.descriptor_digest ||
          existing.descriptor_json !== canonicalizeJson(descriptorFromAttemptRowV2(target) as unknown as JsonValue)
        )
          throw new Error("review tree retry permit conflicts with its target descriptor");
        if (
          target.state === "CANCELLED" ||
          target.lease_expires_at === null ||
          target.lease_expires_at <= now() ||
          target.descriptor_expires_at <= now()
        ) {
          if (target.state !== "CANCELLED") {
            const cancelled = this.database.sqlite
              .query(
                "UPDATE review_lane_attempts_v2 SET state = 'CANCELLED', failure_class = 'lease_expired', lease_expires_at = NULL, updated_at = ? WHERE id = ? AND state IN ('ALLOCATED','BOUND','RUNNING','TERMINAL')",
              )
              .run(now(), target.id);
            if (cancelled.changes !== 1) throw new Error("review tree expired retry allocation CAS failed");
          }
          target = this.reviewTreeAttemptRowV2(tree.id, target.id);
          const recycled = this.recycleCancelledReviewTreeAttemptV2(tree, target, leaseMs);
          const descriptorJson = canonicalizeJson(recycled.descriptor as unknown as JsonValue);
          const refreshed = this.database.sqlite
            .query(
              "UPDATE review_tree_retry_permits_v2 SET descriptor_json = ?, descriptor_digest = ? WHERE id = ? AND consumed_at IS NULL",
            )
            .run(descriptorJson, recycled.descriptor.descriptorDigest, existing.id);
          if (refreshed.changes !== 1) throw new Error("review tree retry permit recovery CAS failed");
          return {
            permitId: existing.id,
            treeId: tree.id,
            lane: prior.lane,
            priorAttemptId: prior.id,
            priorArtifactDigest,
            descriptor: recycled.descriptor,
            failureClass: existing.failure_class,
          };
        }
        const descriptor = JSON.parse(existing.descriptor_json) as AttemptDescriptorV2;
        return {
          permitId: existing.id,
          treeId: tree.id,
          lane: prior.lane,
          priorAttemptId: prior.id,
          priorArtifactDigest,
          descriptor,
          failureClass: existing.failure_class,
        };
      }
      if (prior.attempt >= prior.max_attempts) {
        this.database.sqlite
          .query(
            "UPDATE review_lane_attempts_v2 SET state = 'EXHAUSTED', updated_at = ? WHERE id = ? AND state = 'RETRYABLE'",
          )
          .run(now(), prior.id);
        this.closeAllLiveTreeAttemptsV2(tree.id, "lane_exhausted");
        this.database.sqlite
          .query(
            "UPDATE review_agent_trees_v2 SET state = 'FAILED', failure_code = 'lane_exhausted', lease_token = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ? AND state NOT IN ('COMPLETED','FAILED','CANCELLED')",
          )
          .run(now(), tree.id);
        return undefined;
      }
      const priorBudget = prior.max_attempts || maxAttempts;
      const cancelledTarget = this.database.sqlite
        .query<ReviewTreeAttemptRowV2, [string, string, number]>(
          "SELECT a.*, t.snapshot_digest FROM review_lane_attempts_v2 a JOIN review_agent_trees_v2 t ON t.id = a.tree_id WHERE a.tree_id = ? AND a.lane = ? AND a.attempt = ? AND a.state = 'CANCELLED'",
        )
        .get(tree.id, prior.lane, prior.attempt + 1);
      const next =
        cancelledTarget === null || cancelledTarget === undefined
          ? this.allocateReviewTreeAttemptV2(tree, prior.lane, prior.attempt + 1, priorBudget, leaseMs)
          : this.recycleCancelledReviewTreeAttemptV2(tree, cancelledTarget, leaseMs);
      const permitId = input.permitId ?? randomUUID();
      this.database.sqlite
        .query(
          "INSERT INTO review_tree_retry_permits_v2 (id, tree_id, lane, prior_attempt_id, prior_artifact_digest, failure_class, descriptor_json, descriptor_digest, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          permitId,
          tree.id,
          prior.lane,
          prior.id,
          priorArtifactDigest,
          input.failureClass,
          canonicalizeJson(next.descriptor as unknown as JsonValue),
          next.descriptor.descriptorDigest,
          now(),
        );
      this.appendAudit(tree.repository_id, "review.tree.child.retried", next.id, {
        treeId: tree.id,
        lane: prior.lane,
        priorAttemptId: prior.id,
        permitId,
      });
      return {
        permitId,
        treeId: tree.id,
        lane: prior.lane,
        priorAttemptId: prior.id,
        priorArtifactDigest,
        descriptor: next.descriptor,
        failureClass: input.failureClass,
      };
    });
  }

  private assertLimitationFreeCompleteAuthorityV1(treeId: string, boundary: string): void {
    const rows = this.database.sqlite
      .query<{ typed_limitations_digest: string; validation_json: string }, [string]>(
        "SELECT typed_limitations_digest, validation_json FROM review_tree_validations_v1 WHERE tree_id = ?",
      )
      .all(treeId);
    for (const row of rows) {
      let typedLimitations: unknown;
      try {
        typedLimitations = (JSON.parse(row.validation_json) as { typedLimitations?: unknown }).typedLimitations;
      } catch {
        throw new Error(`${boundary} limitation ledger is malformed`);
      }
      if (
        !Array.isArray(typedLimitations) ||
        sha256Hex(canonicalizeJson(verifiedJsonValue(typedLimitations, "typed limitations"))) !==
          assertSha256(row.typed_limitations_digest, "typed limitations digest")
      )
        throw new Error(`${boundary} limitation ledger is mismatched`);
      if (typedLimitations.length > 0) throw new Error(`${boundary} COMPLETE lane cannot carry limitations`);
    }
  }

  readReviewTreeRecoverySnapshotV2(treeId: string): TreeRecoverySnapshotV2 {
    return this.database.transaction(() => {
      const treeRow = this.database.sqlite
        .query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE id = ?")
        .get(treeId);
      if (treeRow === null || treeRow === undefined) throw new Error("review tree does not exist");
      this.assertLimitationFreeCompleteAuthorityV1(treeId, "review tree recovery");
      const tree = mapReviewTreeV2(treeRow);
      const acceptedRows = this.database.sqlite
        .query<
          {
            lane: ReviewTreeLaneV2;
            attempt: number;
            id: string;
            artifact_digest: string;
            checkpoint_key: string;
            terminal_sdk_session_id: string;
            terminal_task_id: string;
            attempt_id: string;
            child_session_id: string | null;
            task_id: string | null;
          },
          [string]
        >(
          "SELECT a.lane, a.attempt, a.id, a.artifact_digest, a.checkpoint_key, a.terminal_sdk_session_id, a.terminal_task_id, l.id AS attempt_id, l.child_session_id, l.task_id FROM review_lane_artifacts_v2 a LEFT JOIN review_lane_attempts_v2 l ON l.tree_id = a.tree_id AND l.lane = a.lane AND l.attempt = a.attempt WHERE a.tree_id = ? AND a.status = 'COMPLETE' ORDER BY a.lane",
        )
        .all(treeId);
      const acceptedArtifacts = acceptedRows.map((row) => {
        if (
          row.attempt_id === null ||
          row.child_session_id === null ||
          row.task_id === null ||
          row.child_session_id !== row.terminal_sdk_session_id ||
          row.task_id !== row.terminal_task_id
        )
          throw new Error("review tree recovery found an unbound accepted artifact");
        return {
          lane: row.lane,
          attemptId: row.attempt_id,
          artifactDigest: row.artifact_digest,
          checkpointKey: row.checkpoint_key,
          childSessionId: row.terminal_sdk_session_id,
          taskId: row.terminal_task_id,
        };
      });
      const attemptRows = this.database.sqlite
        .query<ReviewTreeAttemptRowV2, [string]>(
          "SELECT a.*, t.snapshot_digest FROM review_lane_attempts_v2 a JOIN review_agent_trees_v2 t ON t.id = a.tree_id WHERE a.tree_id = ? AND a.state IN ('ALLOCATED','BOUND','RUNNING','TERMINAL') ORDER BY a.lane, a.attempt",
        )
        .all(treeId);
      const currentAttempts = attemptRows.map((row) => ({
        descriptor: descriptorFromAttemptRowV2(row),
        state: row.state,
        ...(row.child_session_id === null ? {} : { childSessionId: row.child_session_id }),
        ...(row.task_id === null ? {} : { taskId: row.task_id }),
        ...(row.lease_expires_at === null ? {} : { leaseExpiresAt: row.lease_expires_at }),
        ...(row.artifact_digest === null ? {} : { artifactDigest: row.artifact_digest }),
      }));
      const remainingAttempts = Object.fromEntries(
        REVIEW_TREE_LANES_V2.map((lane) => {
          const row = this.database.sqlite
            .query<{ attempt: number; max_attempts: number }, [string, string]>(
              "SELECT attempt, max_attempts FROM review_lane_attempts_v2 WHERE tree_id = ? AND lane = ? ORDER BY attempt DESC LIMIT 1",
            )
            .get(treeId, lane);
          const complete = acceptedRows.some((artifact) => artifact.lane === lane);
          return [lane, complete ? 0 : Math.max(0, (row?.max_attempts ?? 2) - (row?.attempt ?? 0))];
        }),
      ) as Record<ReviewTreeLaneV2, number>;
      const synthesisRow = this.database.sqlite
        .query<
          {
            id: string;
            attempt: number;
            state: SynthesisAttemptV2["state"];
            candidate_digest: string | null;
            accepted_digest: string | null;
          },
          [string]
        >(
          "SELECT id, attempt, state, candidate_digest, accepted_digest FROM review_synthesis_attempts_v2 WHERE tree_id = ? ORDER BY attempt DESC LIMIT 1",
        )
        .get(treeId);
      const publicationRow = this.database.sqlite
        .query<{ id: string; state: string; action_key: string; evidence_epoch: string }, [string]>(
          "SELECT binding.id, binding.state, binding.action_key, binding.evidence_epoch FROM review_agent_trees_v2 tree JOIN review_tree_publication_intents_v2 binding ON binding.id = tree.publication_intent_id WHERE tree.id = ?",
        )
        .get(treeId);
      const adjudicationState = this.database.sqlite
        .query<
          {
            engine_binding_digest: string;
            raw_evidence_digest: string | null;
            receipt_ledger_digest: string | null;
            validated_findings_digest: string | null;
            accepted_adjudication_digest: string | null;
            final_evidence_digest: string | null;
          },
          [string]
        >(
          "SELECT engine_binding_digest, raw_evidence_digest, receipt_ledger_digest, validated_findings_digest, accepted_adjudication_digest, final_evidence_digest FROM review_tree_adjudication_states_v1 WHERE tree_id = ?",
        )
        .get(treeId);
      const adjudicationRow = this.database.sqlite
        .query<
          {
            id: string;
            attempt: number;
            state: AdjudicationAttemptV1["state"];
            engine_binding_digest: string;
            raw_evidence_digest: string;
            receipt_ledger_digest: string;
            validated_findings_digest: string;
            candidate_digest: string | null;
            accepted_adjudication_digest: string | null;
          },
          [string]
        >(
          "SELECT id, attempt, state, engine_binding_digest, raw_evidence_digest, receipt_ledger_digest, validated_findings_digest, candidate_digest, accepted_adjudication_digest FROM review_adjudication_attempts_v1 WHERE tree_id = ? ORDER BY attempt DESC LIMIT 1",
        )
        .get(treeId);
      const owner = this.database.sqlite
        .query<{ reason_code: string; finding_count: number; created_at: string }, [string]>(
          "SELECT reason_code, finding_count, created_at FROM review_owner_confirmations_v1 WHERE tree_id = ?",
        )
        .get(treeId);
      const origins = this.database.sqlite
        .query<{ raw_finding_id: string }, [string]>(
          "SELECT raw_finding_id FROM review_finding_origins_v1 WHERE tree_id = ? ORDER BY lane, raw_index",
        )
        .all(treeId)
        .map((row) => row.raw_finding_id);
      if (
        (adjudicationState?.accepted_adjudication_digest === null) !==
        (adjudicationState?.final_evidence_digest === null)
      )
        throw new Error("review tree recovery found a partial accepted adjudication");
      const snapshot: TreeRecoverySnapshotV2 = {
        schemaVersion: 2,
        tree,
        acceptedArtifacts,
        currentAttempts,
        remainingAttempts,
        synthesis:
          synthesisRow === null || synthesisRow === undefined
            ? null
            : {
                id: synthesisRow.id,
                attempt: synthesisRow.attempt,
                state: synthesisRow.state,
                ...(synthesisRow.candidate_digest === null ? {} : { candidateDigest: synthesisRow.candidate_digest }),
                ...(synthesisRow.accepted_digest === null ? {} : { acceptedDigest: synthesisRow.accepted_digest }),
              },
        publication:
          publicationRow === null || publicationRow === undefined
            ? null
            : {
                intentId: publicationRow.id,
                state: publicationRow.state,
                actionKey: publicationRow.action_key,
                evidenceEpoch: publicationRow.evidence_epoch,
              },
        lastDurableSequences: [],
        ...(adjudicationState == null
          ? {}
          : {
              engineBindingDigest: adjudicationState.engine_binding_digest,
              ...(adjudicationState.raw_evidence_digest === null
                ? {}
                : { rawEvidenceDigest: adjudicationState.raw_evidence_digest }),
              ...(adjudicationState.receipt_ledger_digest === null
                ? {}
                : { receiptLedgerDigest: adjudicationState.receipt_ledger_digest }),
              ...(adjudicationState.validated_findings_digest === null
                ? {}
                : { validatedFindingsDigest: adjudicationState.validated_findings_digest }),
              ...(adjudicationState.accepted_adjudication_digest === null
                ? {}
                : { acceptedAdjudicationDigest: adjudicationState.accepted_adjudication_digest }),
              ...(adjudicationState.final_evidence_digest === null
                ? {}
                : { finalEvidenceDigest: adjudicationState.final_evidence_digest }),
            }),
        orderedOriginRawFindingIds: origins,
        adjudication:
          adjudicationRow == null
            ? null
            : {
                id: adjudicationRow.id,
                treeId,
                attempt: adjudicationRow.attempt,
                state: adjudicationRow.state,
                engineBindingDigest: adjudicationRow.engine_binding_digest,
                rawEvidenceDigest: adjudicationRow.raw_evidence_digest,
                receiptLedgerDigest: adjudicationRow.receipt_ledger_digest,
                validatedFindingsDigest: adjudicationRow.validated_findings_digest,
                ...(adjudicationRow.candidate_digest === null
                  ? {}
                  : { candidateDigest: adjudicationRow.candidate_digest }),
                ...(adjudicationRow.accepted_adjudication_digest === null
                  ? {}
                  : { acceptedAdjudicationDigest: adjudicationRow.accepted_adjudication_digest }),
              },
        ownerConfirmation:
          owner == null
            ? null
            : { reasonCode: owner.reason_code, findingCount: owner.finding_count, createdAt: owner.created_at },
      };
      if (
        Buffer.byteLength(canonicalizeJson(snapshot as unknown as JsonValue), "utf8") >
        MAX_REVIEW_TREE_SNAPSHOT_BYTES_V2
      )
        throw new Error("review tree recovery snapshot exceeds bounded size");
      return snapshot;
    });
  }

  allocateReviewTreeAdjudicationV1(input: ReviewTreeAdjudicationAllocateV1): AdjudicationAttemptV1 {
    const engine = assertSha256(input.engineBindingDigest, "engine binding digest");
    const raw = assertSha256(input.rawEvidenceDigest, "raw evidence digest");
    const receipts = assertSha256(input.receiptLedgerDigest, "receipt ledger digest");
    const validated = assertSha256(input.validatedFindingsDigest, "validated findings digest");
    return this.database.transaction(() => {
      this.assertLimitationFreeCompleteAuthorityV1(input.treeId, "adjudication allocation");
      const tree = this.reviewTreeLeaseV2(input.treeId, input.leaseToken, input.leaseEpoch);
      const state = this.database.sqlite
        .query<
          {
            state: string;
            engine_binding_digest: string;
            raw_evidence_digest: string | null;
            receipt_ledger_digest: string | null;
            validated_findings_digest: string | null;
          },
          [string]
        >(
          "SELECT state, engine_binding_digest, raw_evidence_digest, receipt_ledger_digest, validated_findings_digest FROM review_tree_adjudication_states_v1 WHERE tree_id = ?",
        )
        .get(tree.id);
      if (
        state == null ||
        state.engine_binding_digest !== engine ||
        state.raw_evidence_digest !== raw ||
        state.receipt_ledger_digest !== receipts ||
        state.validated_findings_digest !== validated
      )
        throw new Error("adjudication allocation does not bind current immutable evidence");
      const existing = this.database.sqlite
        .query<
          {
            id: string;
            attempt: number;
            state: AdjudicationAttemptV1["state"];
            candidate_digest: string | null;
            accepted_adjudication_digest: string | null;
          },
          [string]
        >(
          "SELECT id, attempt, state, candidate_digest, accepted_adjudication_digest FROM review_adjudication_attempts_v1 WHERE tree_id = ? AND state IN ('ALLOCATED','SUBMITTED')",
        )
        .get(tree.id);
      if (existing != null)
        return {
          id: existing.id,
          treeId: tree.id,
          attempt: existing.attempt,
          state: existing.state,
          engineBindingDigest: engine,
          rawEvidenceDigest: raw,
          receiptLedgerDigest: receipts,
          validatedFindingsDigest: validated,
          ...(existing.candidate_digest === null ? {} : { candidateDigest: existing.candidate_digest }),
          ...(existing.accepted_adjudication_digest === null
            ? {}
            : { acceptedAdjudicationDigest: existing.accepted_adjudication_digest }),
        };
      if (state.state !== "ADJUDICATION_READY") throw new Error("review tree is not adjudication-ready");
      const attempt =
        (this.database.sqlite
          .query<{ attempt: number }, [string]>(
            "SELECT MAX(attempt) AS attempt FROM review_adjudication_attempts_v1 WHERE tree_id = ?",
          )
          .get(tree.id)?.attempt ?? 0) + 1;
      if (attempt > REVIEW_TREE_ADJUDICATION_MAX_ATTEMPTS_V1)
        throw new Error("review adjudication attempt budget is exhausted");
      const id = randomUUID();
      const timestamp = now();
      this.database.sqlite
        .query(
          "INSERT INTO review_adjudication_attempts_v1 (id, tree_id, attempt, state, engine_binding_digest, raw_evidence_digest, receipt_ledger_digest, validated_findings_digest, created_at, updated_at) VALUES (?, ?, ?, 'ALLOCATED', ?, ?, ?, ?, ?, ?)",
        )
        .run(id, tree.id, attempt, engine, raw, receipts, validated, timestamp, timestamp);
      const changed = this.database.sqlite
        .query(
          "UPDATE review_tree_adjudication_states_v1 SET state = 'ADJUDICATING', lease_token = ?, lease_epoch = ?, lease_expires_at = ?, updated_at = ? WHERE tree_id = ? AND state = 'ADJUDICATION_READY'",
        )
        .run(input.leaseToken, input.leaseEpoch, tree.lease_expires_at, timestamp, tree.id);
      if (changed.changes !== 1) throw new Error("adjudication allocation CAS failed");
      return {
        id,
        treeId: tree.id,
        attempt,
        state: "ALLOCATED",
        engineBindingDigest: engine,
        rawEvidenceDigest: raw,
        receiptLedgerDigest: receipts,
        validatedFindingsDigest: validated,
      };
    });
  }

  submitReviewTreeAdjudicationV1(input: ReviewTreeAdjudicationSubmitV1): AdjudicationAttemptV1 {
    return this.database.transaction(() => {
      this.assertLimitationFreeCompleteAuthorityV1(input.treeId, "adjudication submission");
      const tree = this.reviewTreeLeaseV2(input.treeId, input.leaseToken, input.leaseEpoch);
      const candidateJson = canonicalizeJson(input.adjudications as unknown as JsonValue);
      const candidateDigest = assertSha256(input.candidateDigest, "adjudication candidate digest");
      if (sha256Hex(candidateJson) !== candidateDigest || Buffer.byteLength(candidateJson, "utf8") > 262_144)
        throw new TypeError("adjudication candidate bytes do not match their digest or bound");
      const row = this.database.sqlite
        .query<
          {
            attempt: number;
            state: string;
            engine_binding_digest: string;
            raw_evidence_digest: string;
            receipt_ledger_digest: string;
            validated_findings_digest: string;
            candidate_digest: string | null;
            candidate_json: string | null;
          },
          [string, string]
        >(
          "SELECT attempt, state, engine_binding_digest, raw_evidence_digest, receipt_ledger_digest, validated_findings_digest, candidate_digest, candidate_json FROM review_adjudication_attempts_v1 WHERE tree_id = ? AND id = ?",
        )
        .get(tree.id, input.adjudicationAttemptId);
      if (
        row == null ||
        row.engine_binding_digest !== input.engineBindingDigest ||
        row.raw_evidence_digest !== input.rawEvidenceDigest ||
        row.receipt_ledger_digest !== input.receiptLedgerDigest ||
        row.validated_findings_digest !== input.validatedFindingsDigest
      )
        throw new Error("adjudication submission binds foreign evidence");
      if (row.state === "SUBMITTED") {
        if (row.candidate_digest !== candidateDigest || row.candidate_json !== candidateJson)
          throw new Error("adjudication replay conflicts with submitted bytes");
      } else {
        const changed = this.database.sqlite
          .query(
            "UPDATE review_adjudication_attempts_v1 SET state = 'SUBMITTED', candidate_digest = ?, candidate_json = ?, submitted_at = ?, updated_at = ? WHERE id = ? AND state = 'ALLOCATED'",
          )
          .run(candidateDigest, candidateJson, now(), now(), input.adjudicationAttemptId);
        if (changed.changes !== 1) throw new Error("adjudication submission CAS failed");
      }
      return {
        id: input.adjudicationAttemptId,
        treeId: tree.id,
        attempt: row.attempt,
        state: "SUBMITTED",
        engineBindingDigest: row.engine_binding_digest,
        rawEvidenceDigest: row.raw_evidence_digest,
        receiptLedgerDigest: row.receipt_ledger_digest,
        validatedFindingsDigest: row.validated_findings_digest,
        candidateDigest,
      };
    });
  }

  acceptReviewTreeAdjudicationV1(input: ReviewTreeAdjudicationAcceptanceV1):
    | {
        readonly finalFindings: readonly FinalFindingV1[];
        readonly verdict: Exclude<Verdict, "OWNER_CONFIRMATION_REQUIRED">;
      }
    | { readonly ownerConfirmation: true } {
    return this.database.transaction(() => {
      this.assertLimitationFreeCompleteAuthorityV1(input.treeId, "adjudication acceptance");
      this.submitReviewTreeAdjudicationV1(input);
      const validations = this.database.sqlite
        .query<{ validation_json: string }, [string]>(
          "SELECT validation_json FROM review_tree_validations_v1 WHERE tree_id = ? ORDER BY lane",
        )
        .all(input.treeId);
      if (validations.length !== 5) throw new Error("accepted adjudication requires five current validation ledgers");
      const validated = validations.flatMap(
        (row) => (JSON.parse(row.validation_json) as { validatedFindings: ValidatedFindingV1[] }).validatedFindings,
      );
      const normalized = new Map<string, ValidatedFindingV1>();
      for (const finding of validated) {
        const prior = normalized.get(finding.findingId);
        if (prior === undefined) {
          normalized.set(finding.findingId, finding);
          continue;
        }
        const immutablePrior = { ...prior, rawFindingIds: [], sourceRoles: [] };
        const immutableFinding = { ...finding, rawFindingIds: [], sourceRoles: [] };
        if (
          canonicalizeJson(verifiedJsonValue(immutablePrior, "prior validated finding")) !==
          canonicalizeJson(verifiedJsonValue(immutableFinding, "current validated finding"))
        )
          throw new Error("validated finding identity conflicts across lanes");
        normalized.set(finding.findingId, {
          ...prior,
          rawFindingIds: [...prior.rawFindingIds, ...finding.rawFindingIds],
          sourceRoles: [...new Set([...prior.sourceRoles, ...finding.sourceRoles])],
        });
      }
      const accepted = acceptFindingAdjudicationsV1([...normalized.values()], input.adjudications);
      if (accepted.ownerConfirmation) {
        const timestamp = now();
        this.database.sqlite
          .query(
            "UPDATE review_adjudication_attempts_v1 SET state = 'EXHAUSTED', finished_at = ?, updated_at = ? WHERE id = ? AND state = 'SUBMITTED'",
          )
          .run(timestamp, timestamp, input.adjudicationAttemptId);
        this.database.sqlite
          .query(
            "INSERT INTO review_owner_confirmations_v1 (tree_id, reason_code, descriptor_json, finding_count, created_at) VALUES (?, 'semantic_disagreement', ?, ?, ?) ON CONFLICT(tree_id) DO NOTHING",
          )
          .run(
            input.treeId,
            canonicalizeJson({
              schemaVersion: 1,
              candidateDigest: input.candidateDigest,
              reasonCode: "semantic_disagreement",
            }),
            validated.length,
            timestamp,
          );
        this.database.sqlite
          .query(
            "UPDATE review_tree_adjudication_states_v1 SET state = 'OWNER_CONFIRMATION', lease_token = NULL, lease_expires_at = NULL, updated_at = ? WHERE tree_id = ? AND state = 'ADJUDICATING'",
          )
          .run(timestamp, input.treeId);
        this.database.sqlite
          .query(
            "UPDATE review_agent_trees_v2 SET state = 'FAILED', failure_code = 'review_owner_confirmation_required', lease_token = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ? AND state = 'RUNNING'",
          )
          .run(timestamp, input.treeId);
        this.terminalizeOwnerJobForTreeV1(input.treeId, timestamp);
        return { ownerConfirmation: true };
      }
      const finalJson = canonicalizeJson(verifiedJsonValue(accepted.finalFindings, "accepted final findings"));
      const finalDigest = assertSha256(input.finalEvidenceDigest, "final evidence digest");
      if (
        finalJson !== canonicalizeJson(verifiedJsonValue(input.finalFindings, "submitted final findings")) ||
        reviewFinalEvidenceDigestV2(input.treeId, input.engineBindingDigest, accepted.finalFindings) !== finalDigest
      )
        throw new TypeError("final evidence does not match deterministic adjudication");
      const acceptedDigest = assertSha256(input.acceptedAdjudicationDigest, "accepted adjudication digest");
      const expectedAccepted = sha256Hex(
        canonicalizeJson(
          verifiedJsonValue(
            {
              schemaVersion: 1,
              treeId: input.treeId,
              engineBindingDigest: input.engineBindingDigest,
              rawEvidenceDigest: input.rawEvidenceDigest,
              receiptLedgerDigest: input.receiptLedgerDigest,
              validatedFindingsDigest: input.validatedFindingsDigest,
              candidateDigest: input.candidateDigest,
              adjudications: input.adjudications,
            },
            "accepted adjudication evidence",
          ),
        ),
      );
      if (acceptedDigest !== expectedAccepted)
        throw new TypeError("accepted adjudication digest does not match its evidence chain");
      const verdict = deriveFinalVerdictV1(accepted.finalFindings);
      const timestamp = now();
      this.database.sqlite
        .query(
          "INSERT INTO review_adjudication_final_v1 (tree_id, attempt_id, accepted_adjudication_digest, adjudication_json, final_evidence_digest, final_findings_json, overall_verdict, axis_verdicts_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          input.treeId,
          input.adjudicationAttemptId,
          acceptedDigest,
          canonicalizeJson(verifiedJsonValue(input.adjudications, "accepted adjudications")),
          finalDigest,
          finalJson,
          verdict.overall,
          canonicalizeJson(verdict.axes),
          timestamp,
        );
      this.database.sqlite
        .query(
          "UPDATE review_adjudication_attempts_v1 SET state = 'ACCEPTED', accepted_adjudication_digest = ?, finished_at = ?, updated_at = ? WHERE id = ? AND state = 'SUBMITTED'",
        )
        .run(acceptedDigest, timestamp, timestamp, input.adjudicationAttemptId);
      this.database.sqlite
        .query(
          "UPDATE review_tree_adjudication_states_v1 SET state = 'ADJUDICATED', accepted_adjudication_digest = ?, final_evidence_digest = ?, updated_at = ? WHERE tree_id = ? AND state = 'ADJUDICATING'",
        )
        .run(acceptedDigest, finalDigest, timestamp, input.treeId);
      const ready = this.database.sqlite
        .query(
          "UPDATE review_tree_adjudication_states_v1 SET state = 'SYNTHESIS_READY', updated_at = ? WHERE tree_id = ? AND state = 'ADJUDICATED' AND accepted_adjudication_digest = ? AND final_evidence_digest = ?",
        )
        .run(timestamp, input.treeId, acceptedDigest, finalDigest);
      if (ready.changes !== 1) throw new Error("accepted adjudication readiness CAS failed");
      this.database.sqlite
        .query(
          "UPDATE review_agent_trees_v2 SET state = 'SYNTHESIS_READY', updated_at = ? WHERE id = ? AND state = 'RUNNING'",
        )
        .run(timestamp, input.treeId);
      return { finalFindings: accepted.finalFindings, verdict: verdict.overall };
    });
  }

  requireReviewTreeOwnerConfirmationV1(input: ReviewTreeAdjudicationSubmitV1): void {
    const result = this.acceptReviewTreeAdjudicationV1({
      ...input,
      acceptedAdjudicationDigest: "0".repeat(64),
      finalFindings: [],
      finalEvidenceDigest: "0".repeat(64),
    });
    if (!("ownerConfirmation" in result))
      throw new Error("owner confirmation request unexpectedly produced accepted adjudication authority");
  }

  rejectReviewTreeAdjudicationV1(
    input: ReviewTreeAdjudicationAllocateV1 & {
      readonly adjudicationAttemptId: string;
      readonly rejectionCode:
        | "schema_invalid"
        | "evidence_digest_mismatch"
        | "ineligible_disposition"
        | "semantic_disagreement"
        | "timeout";
    },
  ): { readonly state: "ADJUDICATION_READY" | "OWNER_CONFIRMATION" } {
    return this.database.transaction(() => {
      const tree = this.reviewTreeLeaseV2(input.treeId, input.leaseToken, input.leaseEpoch);
      const row = this.database.sqlite
        .query<
          {
            attempt: number;
            state: string;
            engine_binding_digest: string;
            raw_evidence_digest: string;
            receipt_ledger_digest: string;
            validated_findings_digest: string;
          },
          [string, string]
        >(
          "SELECT attempt, state, engine_binding_digest, raw_evidence_digest, receipt_ledger_digest, validated_findings_digest FROM review_adjudication_attempts_v1 WHERE tree_id = ? AND id = ?",
        )
        .get(tree.id, input.adjudicationAttemptId);
      if (
        row == null ||
        !new Set(["ALLOCATED", "SUBMITTED"]).has(row.state) ||
        row.engine_binding_digest !== input.engineBindingDigest ||
        row.raw_evidence_digest !== input.rawEvidenceDigest ||
        row.receipt_ledger_digest !== input.receiptLedgerDigest ||
        row.validated_findings_digest !== input.validatedFindingsDigest
      )
        throw new Error("adjudication rejection binds foreign or terminal work");
      const exhausted = row.attempt >= REVIEW_TREE_ADJUDICATION_MAX_ATTEMPTS_V1;
      const timestamp = now();
      this.database.sqlite
        .query(
          "UPDATE review_adjudication_attempts_v1 SET state = ?, rejection_code = ?, finished_at = ?, updated_at = ? WHERE id = ? AND state IN ('ALLOCATED','SUBMITTED')",
        )
        .run(
          exhausted ? "EXHAUSTED" : "REJECTED",
          input.rejectionCode,
          timestamp,
          timestamp,
          input.adjudicationAttemptId,
        );
      if (!exhausted) {
        this.database.sqlite
          .query(
            "UPDATE review_tree_adjudication_states_v1 SET state = 'ADJUDICATION_READY', updated_at = ? WHERE tree_id = ? AND state = 'ADJUDICATING'",
          )
          .run(timestamp, tree.id);
        return { state: "ADJUDICATION_READY" };
      }
      const reasonCode =
        input.rejectionCode === "semantic_disagreement"
          ? "semantic_disagreement"
          : input.rejectionCode === "timeout"
            ? "adjudication_timeout"
            : "adjudication_exhausted";
      this.database.sqlite
        .query(
          "INSERT INTO review_owner_confirmations_v1 (tree_id, reason_code, descriptor_json, finding_count, created_at) VALUES (?, ?, ?, 0, ?) ON CONFLICT(tree_id) DO NOTHING",
        )
        .run(
          tree.id,
          reasonCode,
          canonicalizeJson({
            schemaVersion: 1,
            adjudicationAttemptId: input.adjudicationAttemptId,
            rejectionCode: input.rejectionCode,
          }),
          timestamp,
        );
      this.database.sqlite
        .query(
          "UPDATE review_tree_adjudication_states_v1 SET state = 'OWNER_CONFIRMATION', lease_token = NULL, lease_expires_at = NULL, updated_at = ? WHERE tree_id = ? AND state = 'ADJUDICATING'",
        )
        .run(timestamp, tree.id);
      this.database.sqlite
        .query(
          "UPDATE review_agent_trees_v2 SET state = 'FAILED', failure_code = 'review_owner_confirmation_required', lease_token = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ? AND state = 'RUNNING'",
        )
        .run(timestamp, tree.id);
      this.terminalizeOwnerJobForTreeV1(tree.id, timestamp);
      return { state: "OWNER_CONFIRMATION" };
    });
  }

  /** Deterministic post-process-loss adjudication recovery; submitted bytes resume, accepted bytes only advance. */
  recoverReviewTreeAdjudicationV1(treeId: string): AdjudicationAttemptV1 | undefined {
    return this.database.transaction(() => {
      this.assertLimitationFreeCompleteAuthorityV1(treeId, "adjudication recovery");
      const state = this.database.sqlite
        .query<
          {
            state: string;
            engine_binding_digest: string;
            raw_evidence_digest: string | null;
            receipt_ledger_digest: string | null;
            validated_findings_digest: string | null;
            accepted_adjudication_digest: string | null;
            final_evidence_digest: string | null;
          },
          [string]
        >(
          "SELECT state, engine_binding_digest, raw_evidence_digest, receipt_ledger_digest, validated_findings_digest, accepted_adjudication_digest, final_evidence_digest FROM review_tree_adjudication_states_v1 WHERE tree_id = ?",
        )
        .get(treeId);
      if (state == null) return undefined;
      const row = this.database.sqlite
        .query<
          {
            id: string;
            attempt: number;
            state: AdjudicationAttemptV1["state"];
            candidate_digest: string | null;
            accepted_adjudication_digest: string | null;
          },
          [string]
        >(
          "SELECT id, attempt, state, candidate_digest, accepted_adjudication_digest FROM review_adjudication_attempts_v1 WHERE tree_id = ? ORDER BY attempt DESC LIMIT 1",
        )
        .get(treeId);
      if (
        state.state === "ADJUDICATED" &&
        state.accepted_adjudication_digest !== null &&
        state.final_evidence_digest !== null
      )
        this.database.sqlite
          .query(
            "UPDATE review_tree_adjudication_states_v1 SET state = 'SYNTHESIS_READY', updated_at = ? WHERE tree_id = ? AND state = 'ADJUDICATED'",
          )
          .run(now(), treeId);
      if (
        row == null ||
        state.raw_evidence_digest === null ||
        state.receipt_ledger_digest === null ||
        state.validated_findings_digest === null
      )
        return undefined;
      return {
        id: row.id,
        treeId,
        attempt: row.attempt,
        state: row.state,
        engineBindingDigest: state.engine_binding_digest,
        rawEvidenceDigest: state.raw_evidence_digest,
        receiptLedgerDigest: state.receipt_ledger_digest,
        validatedFindingsDigest: state.validated_findings_digest,
        ...(row.candidate_digest === null ? {} : { candidateDigest: row.candidate_digest }),
        ...(row.accepted_adjudication_digest === null
          ? {}
          : { acceptedAdjudicationDigest: row.accepted_adjudication_digest }),
      };
    });
  }

  /**
   * Returns only the immutable host-adjudication surface for one ALLOCATED
   * attempt. Raw lane artifacts and receipt ledgers remain sealed; IDs are read
   * from host provenance and are never regenerated from lane prose here.
   */
  readReviewTreeAdjudicationRequestV1(treeId: string, adjudicationAttemptId: string): ReviewTreeAdjudicationRequestV1 {
    boundedTreeText(treeId, "review tree id", 256);
    boundedTreeText(adjudicationAttemptId, "adjudication attempt id", 256);
    return this.database.transaction(() => {
      const state = this.database.sqlite
        .query<
          {
            state: string;
            engine_binding_digest: string;
            raw_evidence_digest: string | null;
            receipt_ledger_digest: string | null;
            validated_findings_digest: string | null;
          },
          [string]
        >(`SELECT state, engine_binding_digest, raw_evidence_digest, receipt_ledger_digest, validated_findings_digest
        FROM review_tree_adjudication_states_v1 WHERE tree_id = ?`)
        .get(treeId);
      const attempt = this.database.sqlite
        .query<
          {
            tree_id: string;
            attempt: number;
            state: AdjudicationAttemptV1["state"];
            engine_binding_digest: string;
            raw_evidence_digest: string;
            receipt_ledger_digest: string;
            validated_findings_digest: string;
          },
          [string]
        >(`SELECT tree_id, attempt, state, engine_binding_digest, raw_evidence_digest, receipt_ledger_digest, validated_findings_digest
        FROM review_adjudication_attempts_v1 WHERE id = ?`)
        .get(adjudicationAttemptId);
      const tree = this.database.sqlite
        .query<{ engine_digest: string | null; snapshot_digest: string }, [string]>(
          "SELECT engine_digest, snapshot_digest FROM review_agent_trees_v2 WHERE id = ?",
        )
        .get(treeId);
      if (
        state == null ||
        attempt == null ||
        tree == null ||
        attempt.tree_id !== treeId ||
        attempt.state !== "ALLOCATED" ||
        state.state !== "ADJUDICATING" ||
        tree.engine_digest === null
      )
        throw new Error("adjudication request is not allocated against a live host authority");
      if (
        state.raw_evidence_digest === null ||
        state.receipt_ledger_digest === null ||
        state.validated_findings_digest === null ||
        tree.engine_digest !== state.engine_binding_digest ||
        attempt.engine_binding_digest !== state.engine_binding_digest ||
        attempt.raw_evidence_digest !== state.raw_evidence_digest ||
        attempt.receipt_ledger_digest !== state.receipt_ledger_digest ||
        attempt.validated_findings_digest !== state.validated_findings_digest
      )
        throw new Error("adjudication request digest chain is mismatched");
      const binding = this.database.sqlite
        .query<{ binding_json: string }, [string]>(
          "SELECT binding_json FROM review_engine_bindings_v1 WHERE digest = ?",
        )
        .get(state.engine_binding_digest);
      if (binding == null || sha256Hex(binding.binding_json) !== state.engine_binding_digest)
        throw new Error("adjudication request engine binding is absent or corrupted");
      let parsedBinding: EngineBindingV1;
      try {
        parsedBinding = JSON.parse(binding.binding_json) as EngineBindingV1;
      } catch {
        throw new Error("adjudication request engine binding is malformed");
      }
      validateEngineBindingV1(parsedBinding);
      if (canonicalizeJson(parsedBinding as unknown as JsonValue) !== binding.binding_json)
        throw new Error("adjudication request engine binding is noncanonical");

      const rows = this.database.sqlite
        .query<
          {
            lane: SourceRoleV1;
            attempt: number;
            raw_evidence_digest: string;
            receipt_ledger_digest: string;
            validated_findings_digest: string;
            typed_limitations_digest: string;
            validation_json: string;
          },
          [string]
        >(`SELECT lane, attempt, raw_evidence_digest, receipt_ledger_digest, validated_findings_digest, typed_limitations_digest, validation_json
        FROM review_tree_validations_v1 WHERE tree_id = ? ORDER BY lane`)
        .all(treeId);
      if (
        rows.length !== REVIEW_TREE_LANES_V2.length ||
        rows.some((row, index) => row.lane !== REVIEW_TREE_LANES_V2[index])
      )
        throw new Error("adjudication request requires exactly five current validation ledgers");
      const aggregate = (key: "raw_evidence_digest" | "receipt_ledger_digest" | "validated_findings_digest") =>
        sha256Hex(canonicalizeJson(rows.map((row) => row[key])));
      if (
        aggregate("raw_evidence_digest") !== state.raw_evidence_digest ||
        aggregate("receipt_ledger_digest") !== state.receipt_ledger_digest ||
        aggregate("validated_findings_digest") !== state.validated_findings_digest
      )
        throw new Error("adjudication request aggregate validation digest is mismatched");

      const byFinding = new Map<string, ValidatedFindingV1>();
      const byLimitation = new Map<string, TypedLimitationV1>();
      const laneConclusions: Array<{ lane: SourceRoleV1; conclusion: LaneSemanticConclusionV1 }> = [];
      for (const row of rows) {
        const receipt = this.database.sqlite
          .query<{ ledger_digest: string; ledger_json: string }, [string, string, number]>(
            "SELECT ledger_digest, ledger_json FROM review_tree_receipt_ledgers_v1 WHERE tree_id = ? AND lane = ? AND attempt = ?",
          )
          .get(treeId, row.lane, row.attempt);
        if (
          receipt == null ||
          receipt.ledger_digest !== row.receipt_ledger_digest ||
          sha256Hex(receipt.ledger_json) !== receipt.ledger_digest
        )
          throw new Error("adjudication request receipt ledger is absent or mismatched");
        let parsedReceipt: JsonValue;
        try {
          parsedReceipt = JSON.parse(receipt.ledger_json) as JsonValue;
        } catch {
          throw new Error("adjudication request receipt ledger is malformed");
        }
        if (canonicalizeJson(parsedReceipt) !== receipt.ledger_json)
          throw new Error("adjudication request receipt ledger is noncanonical");
        let stored: {
          rawFindings?: unknown;
          conclusion?: unknown;
          typedLimitations?: unknown;
          validatedFindings?: unknown;
        };
        try {
          stored = JSON.parse(row.validation_json) as {
            rawFindings?: unknown;
            conclusion?: unknown;
            typedLimitations?: unknown;
            validatedFindings?: unknown;
          };
        } catch {
          throw new Error("adjudication request validation ledger is malformed");
        }
        if (
          canonicalizeJson(stored as unknown as JsonValue) !== row.validation_json ||
          !Array.isArray(stored.rawFindings) ||
          stored.conclusion === null ||
          typeof stored.conclusion !== "object" ||
          Array.isArray(stored.conclusion) ||
          !Array.isArray(stored.typedLimitations) ||
          !Array.isArray(stored.validatedFindings)
        )
          throw new Error("adjudication request validation ledger is noncanonical or incomplete");
        if (
          stored.rawFindings.length > MAX_REVIEW_TREE_FINDINGS_V2 ||
          stored.typedLimitations.length > MAX_REVIEW_TREE_LIMITATIONS_V2 ||
          stored.validatedFindings.length > MAX_REVIEW_TREE_FINDINGS_V2
        )
          throw new Error("adjudication request validation ledger exceeds its bounded size");
        if (stored.typedLimitations.length > 0)
          throw new Error("adjudication request COMPLETE lane cannot carry limitations");
        if (
          sha256Hex(
            canonicalizeJson({
              rawFindings: stored.rawFindings,
              conclusion: stored.conclusion,
            } as unknown as JsonValue),
          ) !== row.raw_evidence_digest ||
          sha256Hex(canonicalizeJson(stored.typedLimitations as unknown as JsonValue)) !==
            row.typed_limitations_digest ||
          sha256Hex(canonicalizeJson(stored.validatedFindings as unknown as JsonValue)) !==
            row.validated_findings_digest
        )
          throw new Error("adjudication request validation ledger digest is mismatched");
        const conclusion = stored.conclusion as unknown as LaneSemanticConclusionV1;
        assertExactObjectKeys(conclusion, ["verdict", "rationale", "evidence"], "stored lane conclusion");
        if (!["DEFECTS_FOUND", "NO_DEFECT", "INCONCLUSIVE"].includes(conclusion.verdict))
          throw new Error("adjudication request lane conclusion verdict is malformed");
        boundedTreeText(conclusion.rationale, "stored lane conclusion rationale", 4_000);
        validateSourceEvidenceV1(conclusion.evidence, tree.snapshot_digest);
        validateSourceReceiptBindingV1(conclusion.evidence, parsedReceipt);
        if (
          sourcePolicyDigestsV1(conclusion.evidence).some((digest) => digest !== parsedBinding.hostPolicyBundleDigest)
        )
          throw new Error("adjudication request lane conclusion policy is foreign to its engine binding");
        laneConclusions.push({ lane: row.lane, conclusion });
        const rawIds = new Set<string>();
        for (const raw of stored.rawFindings as RawFindingV1[]) {
          assertExactObjectKeys(
            raw,
            [
              "schemaVersion",
              "rawFindingId",
              "targetId",
              "action",
              "severity",
              "title",
              "explanation",
              "evidence",
              "sourceRole",
            ],
            "stored raw finding",
          );
          if (raw.schemaVersion !== 1 || raw.sourceRole !== row.lane)
            throw new Error("adjudication request raw provenance is malformed");
          assertSha256(raw.rawFindingId, "stored raw finding id");
          validateSourceEvidenceV1(raw.evidence, tree.snapshot_digest);
          rawIds.add(raw.rawFindingId);
        }
        for (const limitation of stored.typedLimitations as TypedLimitationV1[]) {
          assertExactObjectKeys(
            limitation,
            ["schemaVersion", "limitationId", "category", "fact", "preventedClaim", "sourceRole"],
            "stored typed limitation",
            ["evidence", "relatedRawFindingIndex"],
          );
          if (limitation.schemaVersion !== 1 || limitation.sourceRole !== row.lane)
            throw new Error("adjudication request limitation provenance is malformed");
          if (
            !new Set([
              "environment_unavailable",
              "evidence_unavailable",
              "verification_not_run",
              "ci_unavailable",
              "platform_unknown",
              "binary_unsupported",
            ]).has(limitation.category)
          )
            throw new Error("adjudication request limitation category is invalid");
          boundedSemanticTextV1(limitation.fact, "stored limitation fact", 4_000);
          boundedSemanticTextV1(limitation.preventedClaim, "stored limitation prevented claim", 4_000);
          assertSha256(limitation.limitationId, "stored limitation id");
          if (limitation.evidence !== undefined) {
            validateSourceEvidenceV1(limitation.evidence, tree.snapshot_digest);
            if (
              sourcePolicyDigestsV1(limitation.evidence).some(
                (digest) => digest !== parsedBinding.hostPolicyBundleDigest,
              )
            )
              throw new Error("adjudication request limitation policy evidence is foreign to its engine binding");
          }
          assertAdjudicationSafeTextV1(limitation as unknown as JsonValue, "typed limitation");
          const previous = byLimitation.get(limitation.limitationId);
          if (
            previous !== undefined &&
            canonicalizeJson(previous as unknown as JsonValue) !== canonicalizeJson(limitation as unknown as JsonValue)
          )
            throw new Error("adjudication request limitation identity conflicts");
          byLimitation.set(limitation.limitationId, Object.freeze(limitation));
        }
        for (const finding of stored.validatedFindings as ValidatedFindingV1[]) {
          assertExactObjectKeys(
            finding,
            [
              "schemaVersion",
              "findingId",
              "rawFindingIds",
              "targetId",
              "action",
              "severity",
              "title",
              "explanation",
              "evidence",
              "evidenceDigest",
              "sourceRoles",
              "kind",
              "eligibility",
            ],
            "stored validated finding",
          );
          if (
            finding.schemaVersion !== 1 ||
            !Array.isArray(finding.rawFindingIds) ||
            !Array.isArray(finding.sourceRoles) ||
            finding.rawFindingIds.length === 0 ||
            finding.sourceRoles.length === 0 ||
            !finding.sourceRoles.includes(row.lane)
          )
            throw new Error("adjudication request validated finding provenance is incomplete");
          boundedSemanticTextV1(finding.targetId, "stored finding target", 2_000);
          boundedSemanticTextV1(finding.action, "stored finding action", 4_000);
          boundedSemanticTextV1(finding.title, "stored finding title", 1_000);
          boundedSemanticTextV1(finding.explanation, "stored finding explanation", 8_000);
          assertSha256(finding.findingId, "stored validated finding id");
          if (
            sha256Hex(canonicalizeJson(finding.evidence as unknown as JsonValue)) !==
            assertSha256(finding.evidenceDigest, "stored evidence digest")
          )
            throw new Error("adjudication request evidence digest is mismatched");
          validateSourceEvidenceV1(finding.evidence, tree.snapshot_digest);
          validateSourceReceiptBindingV1(finding.evidence, parsedReceipt);
          if (sourcePolicyDigestsV1(finding.evidence).some((digest) => digest !== parsedBinding.hostPolicyBundleDigest))
            throw new Error("adjudication request policy evidence is foreign to its engine binding");
          assertExactObjectKeys(
            finding.eligibility,
            ["allowed", "hostClass", "hostReasonCode"],
            "stored disposition eligibility",
          );
          if (
            !SEVERITY_ORDER_V1.has(finding.severity) ||
            finding.kind !== findingKindV1(finding.evidence) ||
            canonicalizeJson(finding.eligibility as unknown as JsonValue) !==
              canonicalizeJson(eligibilityV1(finding.kind, finding.severity) as unknown as JsonValue)
          )
            throw new Error("adjudication request disposition eligibility is incomplete or mismatched");
          if (finding.rawFindingIds.some((id) => typeof id !== "string" || !rawIds.has(id)))
            throw new Error("adjudication request finding references a foreign raw origin");
          assertAdjudicationSafeTextV1(finding as unknown as JsonValue, "validated finding");
          const previous = byFinding.get(finding.findingId);
          if (previous === undefined) byFinding.set(finding.findingId, Object.freeze(finding));
          else {
            const left = { ...previous, rawFindingIds: [], sourceRoles: [] };
            const right = { ...finding, rawFindingIds: [], sourceRoles: [] };
            if (canonicalizeJson(left as unknown as JsonValue) !== canonicalizeJson(right as unknown as JsonValue))
              throw new Error("adjudication request finding identity conflicts");
            byFinding.set(
              finding.findingId,
              Object.freeze({
                ...previous,
                rawFindingIds: [...new Set([...previous.rawFindingIds, ...finding.rawFindingIds])].sort(),
                sourceRoles: [...new Set([...previous.sourceRoles, ...finding.sourceRoles])].sort() as SourceRoleV1[],
              }),
            );
          }
        }
      }
      const validatedFindings = [...byFinding.values()].sort((left, right) =>
        left.findingId.localeCompare(right.findingId),
      );
      const limitations = [...byLimitation.values()].sort((left, right) =>
        left.limitationId.localeCompare(right.limitationId),
      );
      const origins = this.database.sqlite
        .query<{ finding_id: string; raw_finding_id: string }, [string]>(
          "SELECT finding_id, raw_finding_id FROM review_finding_origins_v1 WHERE tree_id = ? ORDER BY finding_id, raw_finding_id",
        )
        .all(treeId);
      const originsByFinding = new Map<string, string[]>();
      for (const origin of origins) {
        const values = originsByFinding.get(origin.finding_id) ?? [];
        values.push(origin.raw_finding_id);
        originsByFinding.set(origin.finding_id, values);
      }
      for (const finding of validatedFindings) {
        const durableOrigins = originsByFinding.get(finding.findingId);
        if (
          durableOrigins === undefined ||
          canonicalizeJson([...new Set(durableOrigins)].sort()) !==
            canonicalizeJson([...new Set(finding.rawFindingIds)].sort())
        )
          throw new Error("adjudication request origin map is incomplete or mismatched");
      }
      if (
        originsByFinding.size !== validatedFindings.length ||
        [...originsByFinding.keys()].some((findingId) => !byFinding.has(findingId))
      )
        throw new Error("adjudication request origin map contains an unpresented finding");
      const request: ReviewTreeAdjudicationRequestV1 = Object.freeze({
        schemaVersion: 1,
        treeId,
        adjudicationAttemptId,
        engineBindingDigest: state.engine_binding_digest,
        rawEvidenceDigest: state.raw_evidence_digest,
        receiptLedgerDigest: state.receipt_ledger_digest,
        validatedFindingsDigest: state.validated_findings_digest,
        laneConclusions: Object.freeze(laneConclusions),
        validatedFindings: Object.freeze(validatedFindings),
        limitations: Object.freeze(limitations),
        excerpts: Object.freeze(validatedFindings.map(hostAdjudicationExcerptV1)),
      });
      if (
        Buffer.byteLength(canonicalizeJson(request as unknown as JsonValue), "utf8") >
        MAX_REVIEW_TREE_CANDIDATE_BYTES_V2
      )
        throw new Error("adjudication request exceeds its bounded canonical size");
      return request;
    });
  }

  /**
   * Reads the sole accepted current-engine publication authority. It derives
   * verdict from immutable final findings, never from raw findings or axes.
   */
  readAcceptedReviewTreePublicationAuthorityV1(treeId: string): AcceptedReviewTreePublicationAuthorityV1 {
    boundedTreeText(treeId, "review tree id", 256);
    return this.database.transaction(() => {
      this.assertLimitationFreeCompleteAuthorityV1(treeId, "publication authority");
      const row = this.database.sqlite
        .query<
          {
            tree_state: ReviewAgentTreeStateV2;
            engine_digest: string | null;
            snapshot_digest: string;
            accepted_synthesis_digest: string | null;
            synthesis_state: SynthesisAttemptV2["state"];
            candidate_digest: string;
            candidate_json: string;
            accepted_digest: string;
            engine_binding_digest: string;
            raw_evidence_digest: string | null;
            receipt_ledger_digest: string | null;
            validated_findings_digest: string | null;
            state_accepted_adjudication_digest: string | null;
            state_final_evidence_digest: string | null;
            adjudication_state: string;
            adjudication_attempt_id: string;
            adjudication_attempt_state: AdjudicationAttemptV1["state"];
            attempt_accepted_adjudication_digest: string | null;
            final_accepted_adjudication_digest: string;
            final_evidence_digest: string;
            final_findings_json: string;
            overall_verdict: Exclude<Verdict, "OWNER_CONFIRMATION_REQUIRED">;
            axis_verdicts_json: string;
          },
          [string]
        >(`SELECT tree.state AS tree_state, tree.engine_digest, tree.snapshot_digest, tree.accepted_synthesis_digest,
          synthesis.state AS synthesis_state, synthesis.candidate_digest, synthesis.candidate_json, synthesis.accepted_digest,
          state.engine_binding_digest, state.raw_evidence_digest, state.receipt_ledger_digest, state.validated_findings_digest,
          state.accepted_adjudication_digest AS state_accepted_adjudication_digest, state.final_evidence_digest AS state_final_evidence_digest,
          state.state AS adjudication_state, attempt.id AS adjudication_attempt_id, attempt.state AS adjudication_attempt_state,
          attempt.accepted_adjudication_digest AS attempt_accepted_adjudication_digest,
          final.accepted_adjudication_digest AS final_accepted_adjudication_digest, final.final_evidence_digest,
          final.final_findings_json, final.overall_verdict, final.axis_verdicts_json
        FROM review_agent_trees_v2 AS tree
        JOIN review_tree_adjudication_states_v1 AS state ON state.tree_id = tree.id
        JOIN review_adjudication_final_v1 AS final ON final.tree_id = tree.id
        JOIN review_adjudication_attempts_v1 AS attempt ON attempt.id = final.attempt_id
        JOIN review_synthesis_attempts_v2 AS synthesis ON synthesis.tree_id = tree.id AND synthesis.state = 'ACCEPTED'
        WHERE tree.id = ? ORDER BY synthesis.attempt DESC LIMIT 1`)
        .get(treeId);
      if (
        row == null ||
        !["FINALIZING", "COMPLETED"].includes(row.tree_state) ||
        row.engine_digest === null ||
        row.accepted_synthesis_digest === null ||
        row.synthesis_state !== "ACCEPTED" ||
        row.adjudication_state === "OWNER_CONFIRMATION" ||
        !["FINALIZING", "COMPLETED"].includes(row.adjudication_state) ||
        row.adjudication_attempt_state !== "ACCEPTED"
      )
        throw new Error("publication authority has no accepted current-engine final state");
      if (
        row.accepted_synthesis_digest !== row.accepted_digest ||
        row.accepted_synthesis_digest !== assertSha256(row.accepted_synthesis_digest, "accepted synthesis digest") ||
        row.engine_digest !== row.engine_binding_digest ||
        row.raw_evidence_digest === null ||
        row.receipt_ledger_digest === null ||
        row.validated_findings_digest === null ||
        row.state_accepted_adjudication_digest === null ||
        row.state_final_evidence_digest === null ||
        row.state_accepted_adjudication_digest !== row.final_accepted_adjudication_digest ||
        row.attempt_accepted_adjudication_digest !== row.final_accepted_adjudication_digest ||
        row.state_final_evidence_digest !== row.final_evidence_digest
      )
        throw new Error("publication authority digest chain is incomplete or mismatched");
      for (const [label, digest] of [
        ["engine binding", row.engine_binding_digest],
        ["raw evidence", row.raw_evidence_digest],
        ["receipt ledger", row.receipt_ledger_digest],
        ["validated findings", row.validated_findings_digest],
        ["accepted adjudication", row.final_accepted_adjudication_digest],
        ["final evidence", row.final_evidence_digest],
        ["accepted synthesis", row.accepted_synthesis_digest],
      ] as const)
        assertSha256(digest, `${label} digest`);
      const binding = this.database.sqlite
        .query<{ binding_json: string }, [string]>(
          "SELECT binding_json FROM review_engine_bindings_v1 WHERE digest = ?",
        )
        .get(row.engine_binding_digest);
      if (binding == null || sha256Hex(binding.binding_json) !== row.engine_binding_digest)
        throw new Error("publication authority engine binding is absent or corrupted");
      let engine: EngineBindingV1;
      try {
        engine = JSON.parse(binding.binding_json) as EngineBindingV1;
      } catch {
        throw new Error("publication authority engine binding is malformed");
      }
      validateEngineBindingV1(engine);
      if (canonicalizeJson(verifiedJsonValue(engine, "engine binding")) !== binding.binding_json)
        throw new Error("publication authority engine binding is noncanonical");
      let candidate: ReviewTreeSynthesisCandidateV2;
      let finalFindings: FinalFindingV1[];
      let axes: Record<ReviewTreeLaneV2, "APPROVED" | "CHANGES_REQUESTED">;
      try {
        candidate = JSON.parse(row.candidate_json) as ReviewTreeSynthesisCandidateV2;
        finalFindings = JSON.parse(row.final_findings_json) as FinalFindingV1[];
        axes = JSON.parse(row.axis_verdicts_json) as Record<ReviewTreeLaneV2, "APPROVED" | "CHANGES_REQUESTED">;
      } catch {
        throw new Error("publication authority accepted evidence is malformed");
      }
      const canonicalCandidate = this.canonicalReviewTreeSynthesisCandidateV2(candidate);
      if (
        canonicalCandidate !== row.candidate_json ||
        sha256Hex(canonicalCandidate) !== row.candidate_digest ||
        candidate.acceptedAdjudicationDigest !== row.final_accepted_adjudication_digest ||
        candidate.finalEvidenceDigest !== row.final_evidence_digest ||
        candidate.engineBindingDigest !== row.engine_binding_digest
      )
        throw new Error("publication authority synthesis evidence is mismatched");
      const canonicalFinal = canonicalizeJson(verifiedJsonValue(finalFindings, "final findings"));
      if (
        canonicalFinal !== row.final_findings_json ||
        reviewFinalEvidenceDigestV2(treeId, row.engine_binding_digest, finalFindings) !== row.final_evidence_digest ||
        canonicalizeJson(verifiedJsonValue(candidate.findings, "candidate final findings")) !== canonicalFinal
      )
        throw new Error("publication authority final evidence is mismatched");
      for (const finding of finalFindings) {
        assertExactObjectKeys(
          finding,
          [
            "schemaVersion",
            "findingId",
            "originRawFindingIds",
            "targetId",
            "action",
            "severity",
            "title",
            "explanation",
            "evidence",
            "evidenceDigest",
            "sourceRoles",
            "adjudicationReasonCode",
          ],
          "final finding",
        );
        if (
          finding.schemaVersion !== 1 ||
          !SEVERITY_ORDER_V1.has(finding.severity) ||
          !Array.isArray(finding.originRawFindingIds) ||
          finding.originRawFindingIds.length === 0 ||
          !Array.isArray(finding.sourceRoles) ||
          finding.sourceRoles.length === 0
        )
          throw new Error("publication authority final finding is malformed");
        assertSha256(finding.findingId, "final finding id");
        if (
          sha256Hex(canonicalizeJson(verifiedJsonValue(finding.evidence, "final finding evidence"))) !==
          assertSha256(finding.evidenceDigest, "final finding evidence digest")
        )
          throw new Error("publication authority final finding evidence is mismatched");
        validateSourceEvidenceV1(finding.evidence, row.snapshot_digest);
        if (sourcePolicyDigestsV1(finding.evidence).some((digest) => digest !== engine.hostPolicyBundleDigest))
          throw new Error("publication authority final finding policy is foreign to its engine binding");
        assertAdjudicationSafeTextV1(verifiedJsonValue(finding, "final finding"), "final finding");
      }
      const verdict = deriveFinalVerdictV1(finalFindings);
      if (
        verdict.overall !== row.overall_verdict ||
        canonicalizeJson(verifiedJsonValue(verdict.axes, "derived axis verdicts")) !==
          canonicalizeJson(verifiedJsonValue(axes, "stored axis verdicts")) ||
        canonicalizeJson(verifiedJsonValue(candidate.axisVerdicts, "candidate axis verdicts")) !==
          canonicalizeJson(verifiedJsonValue(verdict.axes, "derived candidate axis verdicts"))
      )
        throw new Error("publication authority verdict is not derived from final evidence");
      const validationRows = this.database.sqlite
        .query<{ lane: SourceRoleV1; typed_limitations_digest: string; validation_json: string }, [string]>(
          "SELECT lane, typed_limitations_digest, validation_json FROM review_tree_validations_v1 WHERE tree_id = ? ORDER BY lane",
        )
        .all(treeId);
      if (
        validationRows.length !== REVIEW_TREE_LANES_V2.length ||
        validationRows.some((value, index) => value.lane !== REVIEW_TREE_LANES_V2[index])
      )
        throw new Error("publication authority requires five current validation ledgers");
      const limitations = validationRows.flatMap((validation) => {
        let value: { typedLimitations?: unknown };
        try {
          value = JSON.parse(validation.validation_json) as { typedLimitations?: unknown };
        } catch {
          throw new Error("publication authority limitation ledger is malformed");
        }
        if (
          !Array.isArray(value.typedLimitations) ||
          sha256Hex(canonicalizeJson(verifiedJsonValue(value.typedLimitations, "typed limitations"))) !==
            assertSha256(validation.typed_limitations_digest, "typed limitations digest")
        )
          throw new Error("publication authority limitations are mismatched");
        return value.typedLimitations as TypedLimitationV1[];
      });
      const canonicalLimitations = canonicalizeJson(verifiedJsonValue(limitations, "publication limitations"));
      if (canonicalLimitations !== canonicalizeJson(verifiedJsonValue(candidate.limitations, "candidate limitations")))
        throw new Error("publication authority candidate limitations are mismatched");
      for (const limitation of limitations)
        assertAdjudicationSafeTextV1(verifiedJsonValue(limitation, "typed limitation"), "typed limitation");
      const coverage = candidate.coverage;
      if (
        Object.keys(coverage).sort().join(",") !== [...REVIEW_TREE_LANES_V2].sort().join(",") ||
        Object.values(coverage).some(
          (value) =>
            typeof value !== "string" ||
            Buffer.byteLength(value, "utf8") > 2_000 ||
            ADJUDICATION_SECRET_PATTERNS_V1.some((pattern) => pattern.test(value)),
        )
      )
        throw new Error("publication authority coverage is malformed or unsafe");
      return Object.freeze({
        schemaVersion: 1,
        treeId,
        verdict: verdict.overall,
        finalFindings: Object.freeze(finalFindings),
        limitations: Object.freeze(limitations),
        coverage: Object.freeze({ ...coverage }),
        engineBindingDigest: row.engine_binding_digest,
        rawEvidenceDigest: row.raw_evidence_digest,
        receiptLedgerDigest: row.receipt_ledger_digest,
        validatedFindingsDigest: row.validated_findings_digest,
        acceptedAdjudicationDigest: row.final_accepted_adjudication_digest,
        finalEvidenceDigest: row.final_evidence_digest,
        acceptedSynthesisDigest: row.accepted_synthesis_digest,
      });
    });
  }

  reviewTreeSynthesisEvidenceDigestV2(treeId: string): string {
    const rows = this.database.sqlite
      .query<{ lane: ReviewTreeLaneV2; artifact_digest: string }, [string]>(
        "SELECT lane, artifact_digest FROM review_lane_artifacts_v2 WHERE tree_id = ? AND status = 'COMPLETE' ORDER BY lane",
      )
      .all(treeId);
    if (
      rows.length !== REVIEW_TREE_LANES_V2.length ||
      rows.some((row, index) => row.lane !== REVIEW_TREE_LANES_V2[index])
    )
      throw new Error("review synthesis requires exactly one COMPLETE artifact for each lane");
    return sha256Hex(
      canonicalizeJson(
        rows.map((row) => ({ lane: row.lane, artifactDigest: row.artifact_digest })) as unknown as JsonValue,
      ),
    );
  }

  private canonicalReviewTreeSynthesisCandidateV2(candidate: ReviewTreeSynthesisCandidateV2): string {
    if (candidate === null || typeof candidate !== "object" || Array.isArray(candidate))
      throw new TypeError("synthesis candidate must be an object");
    const keys = Object.keys(candidate).sort();
    if (
      keys.join(",") !==
      "acceptedAdjudicationDigest,axisVerdicts,coverage,engineBindingDigest,evidenceDigest,finalEvidenceDigest,findings,limitations,summary"
    )
      throw new TypeError("synthesis candidate has unknown or missing fields");
    boundedTreeText(candidate.summary, "synthesis summary", MAX_REVIEW_TREE_TEXT_BYTES_V2);
    if (
      !Array.isArray(candidate.findings) ||
      candidate.findings.length > MAX_REVIEW_TREE_FINDINGS_V2 ||
      !Array.isArray(candidate.limitations) ||
      candidate.limitations.length > MAX_REVIEW_TREE_LIMITATIONS_V2
    )
      throw new TypeError("synthesis final evidence exceeds its item bound");
    const coverage = candidate.coverage;
    const axisVerdicts = candidate.axisVerdicts;
    if (
      coverage === null ||
      typeof coverage !== "object" ||
      Array.isArray(coverage) ||
      axisVerdicts === null ||
      typeof axisVerdicts !== "object" ||
      Array.isArray(axisVerdicts)
    )
      throw new TypeError("synthesis lane maps are invalid");
    const laneKeys = [...REVIEW_TREE_LANES_V2].sort().join(",");
    if (Object.keys(coverage).sort().join(",") !== laneKeys || Object.keys(axisVerdicts).sort().join(",") !== laneKeys)
      throw new TypeError("synthesis lane maps have unknown or missing lanes");
    for (const lane of REVIEW_TREE_LANES_V2) {
      boundedTreeText(coverage[lane], `synthesis coverage ${lane}`, 2_000);
      if (axisVerdicts[lane] !== "APPROVED" && axisVerdicts[lane] !== "CHANGES_REQUESTED")
        throw new TypeError("synthesis axis verdict is invalid");
    }
    assertSha256(candidate.evidenceDigest, "evidenceDigest");
    assertSha256(candidate.acceptedAdjudicationDigest, "acceptedAdjudicationDigest");
    assertSha256(candidate.finalEvidenceDigest, "finalEvidenceDigest");
    assertSha256(candidate.engineBindingDigest, "engineBindingDigest");
    const canonical = canonicalizeJson(candidate as unknown as JsonValue);
    if (Buffer.byteLength(canonical, "utf8") > MAX_REVIEW_TREE_CANDIDATE_BYTES_V2)
      throw new TypeError("synthesis candidate is too large");
    return canonical;
  }

  /**
   * Rebuilds the synthesis payload from the immutable COMPLETE artifacts.  A
   * native master may propose a candidate, but it cannot choose the verdict,
   * findings, coverage, or summary that cross the host publication boundary.
   */
  private hostReviewTreeSynthesisCandidateV2(treeId: string): ReviewTreeSynthesisCandidateV2 {
    const tree = this.database.sqlite
      .query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE id = ?")
      .get(treeId);
    if (tree === null || tree === undefined) throw new Error("review tree does not exist");
    if (tree.state === "FINALIZING" || tree.state === "COMPLETED") {
      const accepted = this.database.sqlite
        .query<{ accepted_digest: string | null }, [string]>(
          "SELECT accepted_digest FROM review_synthesis_attempts_v2 WHERE tree_id = ? AND state = 'ACCEPTED' ORDER BY attempt DESC LIMIT 1",
        )
        .get(treeId);
      if (
        accepted === null ||
        accepted === undefined ||
        accepted.accepted_digest === null ||
        tree.accepted_synthesis_digest !== accepted.accepted_digest
      )
        throw new Error("review synthesis acceptance is not durably bound to the tree");
    }
    const rows = this.database.sqlite
      .query<
        { lane: ReviewTreeLaneV2; artifact_digest: string; output_digest: string; canonical_json: string },
        [string]
      >(
        "SELECT lane, artifact_digest, output_digest, canonical_json FROM review_lane_artifacts_v2 WHERE tree_id = ? AND status = 'COMPLETE' ORDER BY lane",
      )
      .all(treeId);
    if (
      rows.length !== REVIEW_TREE_LANES_V2.length ||
      rows.some((row, index) => row.lane !== REVIEW_TREE_LANES_V2[index])
    ) {
      throw new Error("review synthesis requires exactly one COMPLETE artifact for each lane");
    }
    let publicSummary: string | undefined;
    const coverageEntries = rows.map((row) => {
      let value: unknown;
      try {
        value = JSON.parse(row.canonical_json) as unknown;
      } catch {
        throw new Error("review synthesis found malformed canonical artifact");
      }
      const artifact = this.canonicalReviewTreeArtifactV2(value as LaneArtifactV2);
      if (row.lane === "A1") publicSummary = artifact.artifact.summary;
      if (
        artifact.artifact.status !== "COMPLETE" ||
        !artifact.artifact.coverageProof.complete ||
        artifact.artifact.coverageProof.missingCoverage.length > 0 ||
        artifact.artifact.lane !== row.lane ||
        artifact.artifact.treeId !== treeId ||
        artifact.artifact.snapshotDigest !== tree.snapshot_digest
      )
        throw new Error("review synthesis found a foreign COMPLETE artifact");
      if (sha256Hex(artifact.canonical) !== row.artifact_digest)
        throw new Error("review synthesis found a tampered COMPLETE artifact");
      if (artifact.artifact.outputDigest !== row.output_digest)
        throw new Error("review synthesis found a tampered COMPLETE output");
      return [
        row.lane,
        artifact.artifact.coverageSummary ??
          (row.lane === "A1"
            ? "Complete — host verified the manifest, PR metadata, intent projection, CI summary, full diff, and every changed file."
            : "Complete — host verified the manifest, PR metadata, CI summary, full diff, and every changed file."),
      ] as const;
    });
    const final = this.database.sqlite
      .query<
        {
          accepted_adjudication_digest: string;
          final_evidence_digest: string;
          final_findings_json: string;
          axis_verdicts_json: string;
          overall_verdict: string;
          engine_binding_digest: string;
        },
        [string]
      >(`SELECT final.accepted_adjudication_digest, final.final_evidence_digest, final.final_findings_json, final.axis_verdicts_json, final.overall_verdict, state.engine_binding_digest
      FROM review_adjudication_final_v1 AS final JOIN review_tree_adjudication_states_v1 AS state ON state.tree_id = final.tree_id
      JOIN review_adjudication_attempts_v1 AS attempt ON attempt.id = final.attempt_id
      WHERE final.tree_id = ? AND attempt.state = 'ACCEPTED' AND state.state IN ('SYNTHESIS_READY','SYNTHESIZING','FINALIZING','COMPLETED')
        AND state.accepted_adjudication_digest = final.accepted_adjudication_digest AND state.final_evidence_digest = final.final_evidence_digest`)
      .get(treeId);
    if (final == null) throw new Error("review synthesis requires accepted current-engine adjudication");
    const findings = JSON.parse(final.final_findings_json) as FinalFindingV1[];
    if (reviewFinalEvidenceDigestV2(treeId, final.engine_binding_digest, findings) !== final.final_evidence_digest)
      throw new Error("review synthesis final evidence digest mismatch");
    const axisVerdicts = JSON.parse(final.axis_verdicts_json) as Record<
      ReviewTreeLaneV2,
      "APPROVED" | "CHANGES_REQUESTED"
    >;
    const derived = deriveFinalVerdictV1(findings);
    if (canonicalizeJson(axisVerdicts) !== canonicalizeJson(derived.axes) || final.overall_verdict !== derived.overall)
      throw new Error("review synthesis stored verdict conflicts with final evidence");
    const validationRows = this.database.sqlite
      .query<{ validation_json: string }, [string]>(
        "SELECT validation_json FROM review_tree_validations_v1 WHERE tree_id = ? ORDER BY lane",
      )
      .all(treeId);
    const limitations = validationRows.flatMap(
      (row) => (JSON.parse(row.validation_json) as { typedLimitations: TypedLimitationV1[] }).typedLimitations,
    );
    const coverage = Object.fromEntries(coverageEntries) as Record<ReviewTreeLaneV2, string>;
    return {
      summary:
        publicSummary ??
        (derived.overall === "APPROVED"
          ? "The five-axis review completed without source-proven blockers."
          : "The five-axis review completed with source-proven blockers that require changes."),
      findings,
      limitations,
      coverage,
      axisVerdicts,
      evidenceDigest: sha256Hex(
        canonicalizeJson({
          artifactsDigest: this.reviewTreeSynthesisEvidenceDigestV2(treeId),
          acceptedAdjudicationDigest: final.accepted_adjudication_digest,
          finalEvidenceDigest: final.final_evidence_digest,
          engineBindingDigest: final.engine_binding_digest,
        }),
      ),
      acceptedAdjudicationDigest: final.accepted_adjudication_digest,
      finalEvidenceDigest: final.final_evidence_digest,
      engineBindingDigest: final.engine_binding_digest,
    };
  }

  /** Returns the host-composed candidate for diagnostics and crash recovery. */
  reviewTreeSynthesisCandidateV2(treeId: string): ReviewTreeSynthesisCandidateV2 {
    return this.database.transaction(() => this.hostReviewTreeSynthesisCandidateV2(treeId));
  }

  /** Resolves a sealed native publication binding by the reconciler action key. */
  reviewTreePublicationBindingV2(
    repositoryId: string,
    pullRequestNumber: number,
    headSha: string,
    actionKey: string,
  ): Readonly<{ readonly treeId: string; readonly publicationIntentId: string }> | undefined {
    const row = this.database.sqlite
      .query<{ tree_id: string; publication_intent_id: string }, [string, number, string, string]>(
        "SELECT trees.id AS tree_id, trees.publication_intent_id FROM review_agent_trees_v2 AS trees JOIN review_tree_publication_intents_v2 AS intents ON intents.tree_id = trees.id WHERE trees.repository_id = ? AND trees.pull_request_number = ? AND trees.head_sha = ? AND intents.action_key = ? AND trees.publication_intent_id = intents.id LIMIT 1",
      )
      .get(repositoryId, pullRequestNumber, headSha, actionKey);
    return row === null || row === undefined
      ? undefined
      : { treeId: row.tree_id, publicationIntentId: row.publication_intent_id };
  }

  /** Binds unchanged pub.v2 identity to immutable accepted adjudication provenance. */
  insertReviewPublicationSourceProvenanceV1(input: ReviewPublicationSourceProvenanceV1): void {
    assertExactObjectKeys(
      input,
      [
        "schema",
        "publicationIntentId",
        "publicationIdentityDigest",
        "sourceTreeId",
        "sourceSnapshotDigest",
        "engineBindingDigest",
        "rawEvidenceDigest",
        "receiptLedgerDigest",
        "validatedFindingsDigest",
        "acceptedAdjudicationDigest",
        "finalEvidenceDigest",
        "acceptedSynthesisDigest",
      ],
      "publication source provenance",
    );
    if (input.schema !== "parang.review-publication-source-provenance.v1")
      throw new TypeError("publication source provenance schema is invalid");
    for (const [label, digest] of Object.entries(input).filter(([key]) => key.endsWith("Digest")))
      assertSha256(digest as string, label);
    const provenanceJson = canonicalizeJson(input as unknown as JsonValue);
    this.database.transaction(() => {
      const independent = this.database.sqlite
        .query<{ tree_id: string }, [string]>("SELECT tree_id FROM review_independent_trees_v1 WHERE tree_id = ?")
        .get(input.sourceTreeId);
      const authority = independent
        ? this.database.sqlite
            .query<
              {
                identity_digest: string;
                source_snapshot_digest: string | null;
                accepted_synthesis_digest: string | null;
                engine_binding_digest: string;
                raw_evidence_digest: string;
                receipt_ledger_digest: string;
                validated_findings_digest: string;
                accepted_adjudication_digest: string;
                final_evidence_digest: string;
              },
              [string, string]
            >(`SELECT intent.identity_digest, intent.source_snapshot_digest, intent.accepted_synthesis_digest,
              tree.engine_digest AS engine_binding_digest,
              json_extract(artifact.canonical_json, '$.rawEvidenceDigest') AS raw_evidence_digest,
              json_extract(artifact.canonical_json, '$.receiptLedgerDigest') AS receipt_ledger_digest,
              json_extract(artifact.canonical_json, '$.laneSetDigest') AS validated_findings_digest,
              json_extract(artifact.canonical_json, '$.summaryDigest') AS accepted_adjudication_digest,
              json_extract(artifact.canonical_json, '$.finalEvidenceDigest') AS final_evidence_digest
            FROM review_publication_intents AS intent
            JOIN review_agent_trees_v2 AS tree ON tree.id = intent.source_tree_id
            JOIN review_wrapup_artifacts_v1 AS artifact ON artifact.tree_id = tree.id AND artifact.phase = 'NORMALIZE'
            WHERE intent.id = ? AND tree.id = ? AND artifact.artifact_digest = intent.accepted_synthesis_digest`)
            .get(input.publicationIntentId, input.sourceTreeId)
        : this.database.sqlite
            .query<
              {
                identity_digest: string;
                source_snapshot_digest: string | null;
                accepted_synthesis_digest: string | null;
                engine_binding_digest: string;
                raw_evidence_digest: string;
                receipt_ledger_digest: string;
                validated_findings_digest: string;
                accepted_adjudication_digest: string;
                final_evidence_digest: string;
              },
              [string, string]
            >(`SELECT intent.identity_digest, intent.source_snapshot_digest, intent.accepted_synthesis_digest,
          state.engine_binding_digest, state.raw_evidence_digest, state.receipt_ledger_digest, state.validated_findings_digest,
          final.accepted_adjudication_digest, final.final_evidence_digest
        FROM review_publication_intents AS intent JOIN review_tree_adjudication_states_v1 AS state ON state.tree_id = intent.source_tree_id
        JOIN review_adjudication_final_v1 AS final ON final.tree_id = state.tree_id
        JOIN review_synthesis_attempts_v2 AS synthesis ON synthesis.tree_id = state.tree_id AND synthesis.state = 'ACCEPTED'
        WHERE intent.id = ? AND state.tree_id = ?`)
            .get(input.publicationIntentId, input.sourceTreeId);
      if (
        authority == null ||
        authority.identity_digest !== input.publicationIdentityDigest ||
        authority.source_snapshot_digest !== input.sourceSnapshotDigest ||
        authority.accepted_synthesis_digest !== input.acceptedSynthesisDigest ||
        authority.engine_binding_digest !== input.engineBindingDigest ||
        authority.raw_evidence_digest !== input.rawEvidenceDigest ||
        authority.receipt_ledger_digest !== input.receiptLedgerDigest ||
        authority.validated_findings_digest !== input.validatedFindingsDigest ||
        authority.accepted_adjudication_digest !== input.acceptedAdjudicationDigest ||
        authority.final_evidence_digest !== input.finalEvidenceDigest
      )
        throw new Error("publication source provenance does not match accepted current-engine authority");
      const legacyBlocker = this.database.sqlite
        .query<
          { forensic_id: string },
          [string]
        >(`SELECT fence.forensic_id FROM legacy_engine_adjudication_fences_v1 AS fence
        JOIN legacy_publication_forensics_v49 AS forensic ON forensic.id = fence.forensic_id
        JOIN review_agent_trees_v2 AS tree ON tree.id = ?
        WHERE fence.classification IN ('LEGACY_GET_ONLY','LEGACY_PUBLICATION_UNPROVABLE')
          AND json_extract(forensic.job_snapshot_json, '$.repository_id') = tree.repository_id
          AND json_extract(forensic.job_snapshot_json, '$.pull_request_number') = tree.pull_request_number
          AND lower(json_extract(forensic.job_snapshot_json, '$.head_sha')) = lower(tree.head_sha) LIMIT 1`)
        .get(input.sourceTreeId);
      if (legacyBlocker != null)
        throw new Error("legacy publication authority is GET-only or unprovable; current publication is fenced");
      const existing = this.database.sqlite
        .query<{ provenance_json: string }, [string]>(
          `SELECT provenance_json FROM ${independent ? "review_independent_publication_provenance_v1" : "review_publication_source_provenance_v1"} WHERE publication_intent_id = ?`,
        )
        .get(input.publicationIntentId);
      if (existing !== null && existing !== undefined) {
        if (existing.provenance_json !== provenanceJson)
          throw new Error("publication source provenance conflicts with immutable authority");
        return;
      }
      this.database.sqlite
        .query(`INSERT INTO ${independent ? "review_independent_publication_provenance_v1" : "review_publication_source_provenance_v1"}
        (publication_intent_id, publication_identity_digest, source_tree_id, source_snapshot_digest, engine_binding_digest, raw_evidence_digest, receipt_ledger_digest, validated_findings_digest, accepted_adjudication_digest, final_evidence_digest, accepted_synthesis_digest, provenance_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(
          input.publicationIntentId,
          input.publicationIdentityDigest,
          input.sourceTreeId,
          input.sourceSnapshotDigest,
          input.engineBindingDigest,
          input.rawEvidenceDigest,
          input.receiptLedgerDigest,
          input.validatedFindingsDigest,
          input.acceptedAdjudicationDigest,
          input.finalEvidenceDigest,
          input.acceptedSynthesisDigest,
          provenanceJson,
          now(),
        );
    });
  }

  allocateReviewTreeSynthesisV2(treeId: string, leaseToken: string, leaseEpoch: number): SynthesisAttemptV2 {
    return this.database.transaction(() => {
      this.assertLimitationFreeCompleteAuthorityV1(treeId, "synthesis allocation");
      const tree = this.reviewTreeLeaseV2(treeId, leaseToken, leaseEpoch);
      if (tree.state !== "SYNTHESIS_READY") throw new Error("review tree is not synthesis-ready");
      const complete =
        this.database.sqlite
          .query<{ count: number }, [string]>(
            "SELECT COUNT(*) AS count FROM review_lane_artifacts_v2 WHERE tree_id = ? AND status = 'COMPLETE'",
          )
          .get(treeId)?.count ?? 0;
      if (complete !== 5) throw new Error("review synthesis requires exactly five COMPLETE artifacts");
      const existing = this.database.sqlite
        .query<
          {
            id: string;
            attempt: number;
            max_attempts: number;
            state: SynthesisAttemptV2["state"];
            candidate_digest: string | null;
            accepted_digest: string | null;
            rejection_code: SynthesisRejectionCodeV2 | null;
            created_at: string;
            updated_at: string;
          },
          [string]
        >("SELECT * FROM review_synthesis_attempts_v2 WHERE tree_id = ? AND state IN ('ALLOCATED','SUBMITTED') LIMIT 1")
        .get(treeId);
      if (existing !== null && existing !== undefined)
        return {
          schemaVersion: 2,
          id: existing.id,
          treeId,
          attempt: existing.attempt,
          maxAttempts: existing.max_attempts,
          state: existing.state,
          createdAt: existing.created_at,
          updatedAt: existing.updated_at,
          ...(existing.candidate_digest === null ? {} : { candidateDigest: existing.candidate_digest }),
          ...(existing.accepted_digest === null ? {} : { acceptedDigest: existing.accepted_digest }),
          ...(existing.rejection_code === null ? {} : { rejectionCode: existing.rejection_code }),
        };
      const prior = this.database.sqlite
        .query<{ attempt: number }, [string]>(
          "SELECT MAX(attempt) AS attempt FROM review_synthesis_attempts_v2 WHERE tree_id = ?",
        )
        .get(treeId);
      const attempt = (prior?.attempt ?? 0) + 1;
      if (attempt > REVIEW_TREE_SYNTHESIS_MAX_ATTEMPTS_V2) throw new Error("review synthesis budget exhausted");
      const timestamp = now();
      const id = randomUUID();
      this.database.sqlite
        .query(
          "INSERT INTO review_synthesis_attempts_v2 (id, tree_id, attempt, max_attempts, state, created_at, updated_at) VALUES (?, ?, ?, 2, 'ALLOCATED', ?, ?)",
        )
        .run(id, treeId, attempt, timestamp, timestamp);
      const adjudicationState = this.database.sqlite
        .query(
          "UPDATE review_tree_adjudication_states_v1 SET state = 'SYNTHESIZING', updated_at = ? WHERE tree_id = ? AND state = 'SYNTHESIS_READY' AND accepted_adjudication_digest IS NOT NULL AND final_evidence_digest IS NOT NULL",
        )
        .run(timestamp, treeId);
      if (adjudicationState.changes !== 1)
        throw new Error("review synthesis allocation lacks accepted adjudication authority");
      const synthesizing = this.database.sqlite
        .query(
          "UPDATE review_agent_trees_v2 SET state = 'SYNTHESIZING', updated_at = ? WHERE id = ? AND state = 'SYNTHESIS_READY'",
        )
        .run(timestamp, treeId);
      if (synthesizing.changes !== 1) throw new Error("review synthesis allocation CAS failed");
      this.appendAudit(tree.repository_id, "review.tree.synthesis.allocated", id, { treeId, attempt });
      return {
        schemaVersion: 2,
        id,
        treeId,
        attempt,
        maxAttempts: 2,
        state: "ALLOCATED",
        createdAt: timestamp,
        updatedAt: timestamp,
      };
    });
  }

  submitReviewTreeSynthesisV2(input: ReviewTreeSynthesisSubmitV2): SynthesisAttemptV2 {
    return this.database.transaction(() => {
      this.assertLimitationFreeCompleteAuthorityV1(input.treeId, "synthesis submission");
      const tree = this.reviewTreeLeaseV2(input.treeId, input.leaseToken, input.leaseEpoch);
      if (tree.state !== "SYNTHESIZING") throw new Error("review tree is not synthesizing");
      const row = this.database.sqlite
        .query<
          {
            id: string;
            attempt: number;
            max_attempts: number;
            state: SynthesisAttemptV2["state"];
            candidate_digest: string | null;
            candidate_json: string | null;
            accepted_digest: string | null;
            rejection_code: SynthesisRejectionCodeV2 | null;
            created_at: string;
            updated_at: string;
          },
          [string, string]
        >("SELECT * FROM review_synthesis_attempts_v2 WHERE tree_id = ? AND id = ?")
        .get(input.treeId, input.synthesisAttemptId);
      if (row === null || row === undefined) throw new Error("review synthesis attempt does not exist");
      const canonicalCandidate = this.canonicalReviewTreeSynthesisCandidateV2(input.candidate);
      const candidateDigest = sha256Hex(canonicalCandidate);
      if (candidateDigest !== assertSha256(input.candidateDigest, "candidateDigest"))
        throw new Error("review synthesis candidate digest mismatch");
      if (
        row.state === "SUBMITTED" &&
        row.candidate_digest === candidateDigest &&
        row.candidate_json === canonicalCandidate
      )
        return {
          schemaVersion: 2,
          id: row.id,
          treeId: input.treeId,
          attempt: row.attempt,
          maxAttempts: row.max_attempts,
          state: row.state,
          candidateDigest,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        };
      if (row.state !== "ALLOCATED") throw new Error("review synthesis attempt cannot be submitted");
      const timestamp = now();
      const changed = this.database.sqlite
        .query(
          "UPDATE review_synthesis_attempts_v2 SET state = 'SUBMITTED', candidate_digest = ?, candidate_json = ?, updated_at = ? WHERE id = ? AND state = 'ALLOCATED'",
        )
        .run(candidateDigest, canonicalCandidate, timestamp, row.id);
      if (changed.changes !== 1) throw new Error("review synthesis submission CAS failed");
      this.appendAudit(tree.repository_id, "review.tree.synthesis.submitted", row.id, {
        treeId: input.treeId,
        candidateDigest,
      });
      return {
        schemaVersion: 2,
        id: row.id,
        treeId: input.treeId,
        attempt: row.attempt,
        maxAttempts: row.max_attempts,
        state: "SUBMITTED",
        candidateDigest,
        createdAt: row.created_at,
        updatedAt: timestamp,
      };
    });
  }

  acceptReviewTreeSynthesisV2(
    input: ReviewTreeSynthesisAcceptV2 &
      Readonly<{ readonly publicationBody?: string; readonly publicationJobId?: string }>,
  ): ReviewAgentTreeV2 {
    return this.database.transaction(() => {
      this.assertLimitationFreeCompleteAuthorityV1(input.treeId, "synthesis acceptance");
      const committedTree = this.database.sqlite
        .query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE id = ?")
        .get(input.treeId);
      if (committedTree === null || committedTree === undefined) throw new Error("review tree does not exist");
      const acceptedDigest = assertSha256(input.acceptedSynthesisDigest, "acceptedSynthesisDigest");
      boundedTreeText(input.actionKey, "publication action key", 512);
      boundedTreeText(input.evidenceEpoch, "evidenceEpoch", 256);
      if (input.requestEpoch !== undefined) boundedTreeText(input.requestEpoch, "requestEpoch", 256);
      if (input.ciFingerprint !== undefined) boundedTreeText(input.ciFingerprint, "ciFingerprint", 256);
      if (input.publicationBody !== undefined)
        boundedTreeText(input.publicationBody, "publication body", MAX_REVIEW_TREE_CANDIDATE_BYTES_V2);
      if (input.publicationJobId !== undefined) boundedTreeText(input.publicationJobId, "publication job id", 256);
      let descriptionIdentityJson: string | null = null;
      if (input.descriptionIdentity !== undefined) {
        const identity = input.descriptionIdentity;
        if (identity === null || typeof identity !== "object" || Array.isArray(identity))
          throw new TypeError("description identity is invalid");
        const identityRecord = identity as Readonly<Record<string, JsonValue>>;
        const identityKeys = Object.keys(identityRecord).sort();
        if (
          identityKeys.join(",") !== "descriptionSnapshotKey,observedDescriptionDigest,projectionDigest" &&
          identityKeys.join(",") !== "observedDescriptionDigest,projectionDigest,snapshotKey"
        )
          throw new TypeError("description identity has unknown or missing fields");
        const observedDescriptionDigest = identityRecord.observedDescriptionDigest;
        const projectionDigest = identityRecord.projectionDigest;
        const snapshotKey = identityRecord.descriptionSnapshotKey ?? identityRecord.snapshotKey;
        if (
          typeof observedDescriptionDigest !== "string" ||
          typeof projectionDigest !== "string" ||
          typeof snapshotKey !== "string" ||
          !publicationDescriptionIdentityIsCurrent({
            observedDescriptionDigest,
            projectionDigest,
            descriptionSnapshotKey: snapshotKey,
            repositoryId: committedTree.repository_id,
            pullRequestNumber: committedTree.pull_request_number,
            headSha: committedTree.head_sha,
            baseSha: committedTree.base_sha,
          })
        )
          throw new TypeError("description identity does not match exact review head");
        descriptionIdentityJson = canonicalizeJson({
          observedDescriptionDigest: observedDescriptionDigest.toLowerCase(),
          projectionDigest: projectionDigest.toLowerCase(),
          descriptionSnapshotKey: snapshotKey,
        });
        if (Buffer.byteLength(descriptionIdentityJson, "utf8") > MAX_REVIEW_TREE_DIAGNOSTIC_BYTES_V2)
          throw new TypeError("description identity is too large");
      }
      const row = this.database.sqlite
        .query<
          {
            id: string;
            attempt: number;
            state: SynthesisAttemptV2["state"];
            candidate_digest: string | null;
            candidate_json: string | null;
            accepted_digest: string | null;
          },
          [string, string]
        >(
          "SELECT id, attempt, state, candidate_digest, candidate_json, accepted_digest FROM review_synthesis_attempts_v2 WHERE tree_id = ? AND id = ?",
        )
        .get(input.treeId, input.synthesisAttemptId);
      if (row === null) throw new Error("review synthesis attempt does not exist");
      const canonicalCandidate = this.canonicalReviewTreeSynthesisCandidateV2(input.candidate);
      if (
        canonicalCandidate !==
        canonicalizeJson(this.hostReviewTreeSynthesisCandidateV2(input.treeId) as unknown as JsonValue)
      )
        throw new Error("review synthesis candidate is not host-composed");
      const candidateDigest = sha256Hex(canonicalCandidate);
      if (
        input.candidateDigest !== candidateDigest ||
        row.candidate_digest !== candidateDigest ||
        row.candidate_json !== canonicalCandidate
      )
        throw new Error("review synthesis candidate does not match submitted bytes");
      if (acceptedDigest !== candidateDigest)
        throw new Error("accepted synthesis digest does not match canonical host candidate");
      const committedIntent = this.database.sqlite
        .query<
          {
            id: string;
            authority_digest: string;
            snapshot_digest: string;
            accepted_synthesis_digest: string;
            evidence_epoch: string;
            request_epoch: string | null;
            ci_fingerprint: string | null;
            description_identity_json: string | null;
            action_key: string;
            state: "PENDING" | "COMPLETED" | "RELEASED";
          },
          [string]
        >(
          "SELECT binding.id, binding.authority_digest, binding.snapshot_digest, binding.accepted_synthesis_digest, binding.evidence_epoch, binding.request_epoch, binding.ci_fingerprint, binding.description_identity_json, binding.action_key, binding.state FROM review_agent_trees_v2 tree JOIN review_tree_publication_intents_v2 binding ON binding.id = tree.publication_intent_id WHERE tree.id = ?",
        )
        .get(input.treeId);
      const committedMatches =
        committedIntent !== null &&
        (committedIntent.state === "PENDING" || committedIntent.state === "COMPLETED") &&
        committedIntent.authority_digest === committedTree.authority_digest &&
        committedIntent.snapshot_digest === committedTree.snapshot_digest &&
        committedIntent.accepted_synthesis_digest === acceptedDigest &&
        committedIntent.evidence_epoch === input.evidenceEpoch &&
        committedIntent.request_epoch === (input.requestEpoch ?? null) &&
        committedIntent.ci_fingerprint === (input.ciFingerprint ?? null) &&
        committedIntent.description_identity_json === descriptionIdentityJson &&
        committedIntent.action_key === input.actionKey &&
        committedTree.accepted_synthesis_digest === acceptedDigest &&
        committedTree.publication_intent_id === committedIntent.id &&
        row.state === "ACCEPTED" &&
        row.accepted_digest === acceptedDigest;
      if (committedTree.state === "FINALIZING" || committedTree.state === "COMPLETED") {
        if (!committedMatches)
          throw new Error("review synthesis acceptance conflicts with committed publication identity");
        return mapReviewTreeV2(committedTree);
      }
      const tree = this.reviewTreeLeaseV2(input.treeId, input.leaseToken, input.leaseEpoch);
      if (row.state !== "SUBMITTED") throw new Error("review synthesis attempt is not submitted");
      const intentId = randomUUID();
      const timestamp = now();
      const accepted = this.database.sqlite
        .query(
          "UPDATE review_synthesis_attempts_v2 SET state = 'ACCEPTED', accepted_digest = ?, updated_at = ? WHERE id = ? AND state = 'SUBMITTED' AND candidate_digest = ? AND candidate_json = ?",
        )
        .run(acceptedDigest, timestamp, row.id, candidateDigest, canonicalCandidate);
      if (accepted.changes !== 1) throw new Error("review synthesis acceptance CAS failed");
      const intent = this.database.sqlite
        .query<{ id: string }, [string]>(
          "SELECT publication_intent_id AS id FROM review_agent_trees_v2 WHERE id = ? AND publication_intent_id IS NOT NULL",
        )
        .get(tree.id);
      const publicationId = intent?.id ?? intentId;
      if (intent === null || intent === undefined) {
        this.database.sqlite
          .query(`INSERT INTO review_tree_publication_intents_v2
          (id, tree_id, authority_digest, snapshot_digest, accepted_synthesis_digest, evidence_epoch, request_epoch, ci_fingerprint, description_identity_json, action_key, state, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?)`)
          .run(
            publicationId,
            tree.id,
            tree.authority_digest,
            tree.snapshot_digest,
            acceptedDigest,
            input.evidenceEpoch,
            input.requestEpoch ?? null,
            input.ciFingerprint ?? null,
            descriptionIdentityJson,
            input.actionKey,
            timestamp,
            timestamp,
          );
      } else {
        const existing = this.database.sqlite
          .query<
            {
              authority_digest: string;
              snapshot_digest: string;
              accepted_synthesis_digest: string;
              evidence_epoch: string;
              request_epoch: string | null;
              ci_fingerprint: string | null;
              description_identity_json: string | null;
              action_key: string;
            },
            [string]
          >(
            "SELECT authority_digest, snapshot_digest, accepted_synthesis_digest, evidence_epoch, request_epoch, ci_fingerprint, description_identity_json, action_key FROM review_tree_publication_intents_v2 WHERE id = ?",
          )
          .get(publicationId);
        if (
          existing === null ||
          existing.authority_digest !== tree.authority_digest ||
          existing.snapshot_digest !== tree.snapshot_digest ||
          existing.accepted_synthesis_digest !== acceptedDigest ||
          existing.evidence_epoch !== input.evidenceEpoch ||
          existing.request_epoch !== (input.requestEpoch ?? null) ||
          existing.ci_fingerprint !== (input.ciFingerprint ?? null) ||
          existing.description_identity_json !== descriptionIdentityJson ||
          existing.action_key !== input.actionKey
        )
          throw new Error("review publication intent conflicts with accepted synthesis");
      }

      const finalized = this.database.sqlite
        .query(
          "UPDATE review_agent_trees_v2 SET state = 'FINALIZING', accepted_synthesis_digest = ?, publication_intent_id = ?, lease_token = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ? AND state = 'SYNTHESIZING'",
        )
        .run(acceptedDigest, publicationId, timestamp, tree.id);
      if (finalized.changes !== 1) throw new Error("review synthesis finalization CAS failed");
      const adjudicationFinalized = this.database.sqlite
        .query(
          "UPDATE review_tree_adjudication_states_v1 SET state = 'FINALIZING', lease_token = NULL, lease_expires_at = NULL, updated_at = ? WHERE tree_id = ? AND state = 'SYNTHESIZING' AND accepted_adjudication_digest = ? AND final_evidence_digest = ?",
        )
        .run(timestamp, tree.id, input.candidate.acceptedAdjudicationDigest, input.candidate.finalEvidenceDigest);
      if (adjudicationFinalized.changes !== 1)
        throw new Error("review synthesis finalization lost adjudication authority");
      this.appendAudit(tree.repository_id, "review.tree.synthesis.accepted", row.id, {
        treeId: tree.id,
        acceptedSynthesisDigest: acceptedDigest,
        publicationIntentId: publicationId,
      });
      const updated = this.database.sqlite
        .query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE id = ?")
        .get(tree.id);
      if (updated === null || updated === undefined) throw new Error("review synthesis acceptance did not persist");
      return mapReviewTreeV2(updated);
    });
  }

  rejectReviewTreeSynthesisV2(
    treeId: string,
    synthesisAttemptId: string,
    code: SynthesisRejectionCodeV2,
    leaseToken: string,
    leaseEpoch: number,
  ): SynthesisAttemptV2 {
    return this.database.transaction(() => {
      const treeRow = this.database.sqlite
        .query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE id = ?")
        .get(treeId);
      if (treeRow === null || treeRow === undefined) throw new Error("review tree does not exist");
      const row = this.database.sqlite
        .query<
          {
            id: string;
            attempt: number;
            max_attempts: number;
            state: SynthesisAttemptV2["state"];
            candidate_digest: string | null;
            accepted_digest: string | null;
            rejection_code: SynthesisRejectionCodeV2 | null;
            created_at: string;
            updated_at: string;
          },
          [string, string]
        >("SELECT * FROM review_synthesis_attempts_v2 WHERE tree_id = ? AND id = ?")
        .get(treeId, synthesisAttemptId);
      if (row === null) throw new Error("review synthesis attempt cannot be rejected");
      if ((row.state === "REJECTED" || row.state === "EXHAUSTED") && row.rejection_code === code)
        return {
          schemaVersion: 2,
          id: row.id,
          treeId,
          attempt: row.attempt,
          maxAttempts: row.max_attempts,
          state: row.state,
          ...(row.candidate_digest === null ? {} : { candidateDigest: row.candidate_digest }),
          ...(row.accepted_digest === null ? {} : { acceptedDigest: row.accepted_digest }),
          rejectionCode: code,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        };
      const tree = this.reviewTreeLeaseV2(treeId, leaseToken, leaseEpoch);
      const rejectableState =
        row.state === "SUBMITTED"
          ? "SUBMITTED"
          : row.state === "ALLOCATED" && code === "schema_invalid"
            ? "ALLOCATED"
            : undefined;
      if (rejectableState === undefined) throw new Error("review synthesis attempt cannot be rejected");
      const terminal =
        code === "stale_authority" ||
        code === "sdk_protocol_failure" ||
        row.attempt >= REVIEW_TREE_SYNTHESIS_MAX_ATTEMPTS_V2;
      const state: SynthesisAttemptV2["state"] = terminal ? "EXHAUSTED" : "REJECTED";
      const timestamp = now();
      const rejected = this.database.sqlite
        .query(
          "UPDATE review_synthesis_attempts_v2 SET state = ?, rejection_code = ?, updated_at = ? WHERE id = ? AND state = ?",
        )
        .run(state, code, timestamp, row.id, rejectableState);
      if (rejected.changes !== 1) throw new Error("review synthesis rejection CAS failed");
      const nextTreeState = terminal ? (code === "stale_authority" ? "CANCELLED" : "FAILED") : "SYNTHESIS_READY";
      const treeChanged = this.database.sqlite
        .query(
          "UPDATE review_agent_trees_v2 SET state = ?, failure_code = ?, lease_token = CASE WHEN ? = 'SYNTHESIS_READY' THEN lease_token ELSE NULL END, lease_expires_at = CASE WHEN ? = 'SYNTHESIS_READY' THEN lease_expires_at ELSE NULL END, updated_at = ? WHERE id = ? AND state = 'SYNTHESIZING'",
        )
        .run(nextTreeState, terminal ? code : null, nextTreeState, nextTreeState, timestamp, treeId);
      if (treeChanged.changes !== 1) throw new Error("review synthesis tree transition CAS failed");
      const adjudicationState = terminal ? (code === "stale_authority" ? "CANCELLED" : "FAILED") : "SYNTHESIS_READY";
      const adjudicationChanged = this.database.sqlite
        .query(
          "UPDATE review_tree_adjudication_states_v1 SET state = ?, lease_token = CASE WHEN ? = 'SYNTHESIS_READY' THEN lease_token ELSE NULL END, lease_expires_at = CASE WHEN ? = 'SYNTHESIS_READY' THEN lease_expires_at ELSE NULL END, updated_at = ? WHERE tree_id = ? AND state = 'SYNTHESIZING'",
        )
        .run(adjudicationState, adjudicationState, adjudicationState, timestamp, treeId);
      if (adjudicationChanged.changes !== 1) throw new Error("review synthesis rejection lost adjudication state");
      if (terminal) this.closeAllLiveTreeAttemptsV2(treeId, code);
      this.appendAudit(tree.repository_id, "review.tree.synthesis.rejected", row.id, {
        treeId,
        code,
        attempt: row.attempt,
      });
      return {
        schemaVersion: 2,
        id: row.id,
        treeId,
        attempt: row.attempt,
        maxAttempts: row.max_attempts,
        state,
        ...(row.candidate_digest === null ? {} : { candidateDigest: row.candidate_digest }),
        rejectionCode: code,
        createdAt: row.created_at,
        updatedAt: timestamp,
      };
    });
  }

  /** Bounded forward-migration drain evidence; this does not launch or reconcile runtime work. */
  recordReviewTreeMigrationDrainV2(
    legacySessionId: string,
    detail: JsonValue = { reason: "orchestration_migration" },
  ): "recorded" | "already_recorded" {
    boundedTreeText(legacySessionId, "legacySessionId", 256);
    const id = randomUUID();
    const detailJson = canonicalizeJson(detail);
    if (Buffer.byteLength(detailJson, "utf8") > MAX_REVIEW_TREE_DIAGNOSTIC_BYTES_V2)
      throw new TypeError("migration drain detail is too large");
    return this.database.transaction(() => {
      const existing = this.database.sqlite
        .query<{ id: string }, [string]>("SELECT id FROM review_tree_migration_drain_v2 WHERE legacy_session_id = ?")
        .get(legacySessionId);
      if (existing !== null && existing !== undefined) return "already_recorded";
      this.database.sqlite
        .query(
          "INSERT INTO review_tree_migration_drain_v2 (id, legacy_session_id, observed_at, state, detail_json) VALUES (?, ?, ?, 'DRAINED', ?)",
        )
        .run(id, legacySessionId, now(), detailJson);
      return "recorded";
    });
  }

  listReviewTreeMigrationDrainV2(limit = 100): readonly {
    readonly legacySessionId: string;
    readonly state: "PENDING" | "DRAINED";
    readonly observedAt: string;
    readonly detail: JsonValue;
  }[] {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new TypeError("migration drain limit must be positive");
    const rows = this.database.sqlite
      .query<
        { legacy_session_id: string; state: "PENDING" | "DRAINED"; observed_at: string; detail_json: string },
        [number]
      >(
        "SELECT legacy_session_id, state, observed_at, detail_json FROM review_tree_migration_drain_v2 ORDER BY observed_at, id LIMIT ?",
      )
      .all(Math.min(limit, 500));
    return rows.map((row) => ({
      legacySessionId: row.legacy_session_id,
      state: row.state,
      observedAt: row.observed_at,
      detail: parsedDetail(row.detail_json) ?? { category: "invalid_detail" },
    }));
  }

  renewReviewAgentTreeLeaseV2(
    treeId: string,
    leaseToken: string,
    leaseEpoch: number,
    leaseMs = DEFAULT_LEASE_MS,
  ): ReviewAgentTreeV2 {
    return this.database.transaction(() => {
      this.reviewTreeLeaseV2(treeId, leaseToken, leaseEpoch);
      if (!Number.isSafeInteger(leaseMs) || leaseMs < 1) throw new TypeError("review tree lease must be positive");
      const timestamp = now();
      const staleAdjudication = this.database.sqlite
        .query<
          { id: string; attempt: number },
          [string, string]
        >(`SELECT attempt.id, attempt.attempt FROM review_adjudication_attempts_v1 attempt
        JOIN review_tree_adjudication_states_v1 state ON state.tree_id = attempt.tree_id
        WHERE attempt.tree_id = ? AND attempt.state = 'ALLOCATED' AND state.state = 'ADJUDICATING' AND attempt.created_at <= ?
        ORDER BY attempt.attempt DESC LIMIT 1`)
        .get(treeId, new Date(Date.parse(timestamp) - 300_000).toISOString());
      if (staleAdjudication != null) {
        const exhausted = staleAdjudication.attempt >= REVIEW_TREE_ADJUDICATION_MAX_ATTEMPTS_V1;
        this.database.sqlite
          .query(
            "UPDATE review_adjudication_attempts_v1 SET state = 'REJECTED', rejection_code = 'timeout', finished_at = ?, updated_at = ? WHERE id = ? AND state = 'ALLOCATED'",
          )
          .run(timestamp, timestamp, staleAdjudication.id);
        if (exhausted) {
          this.database.sqlite
            .query(
              "INSERT INTO review_owner_confirmations_v1 (tree_id, reason_code, descriptor_json, finding_count, created_at) VALUES (?, 'adjudication_timeout', ?, 0, ?) ON CONFLICT(tree_id) DO NOTHING",
            )
            .run(
              treeId,
              canonicalizeJson({
                schemaVersion: 1,
                adjudicationAttemptId: staleAdjudication.id,
                rejectionCode: "timeout",
              }),
              timestamp,
            );
          this.database.sqlite
            .query(
              "UPDATE review_tree_adjudication_states_v1 SET state = 'OWNER_CONFIRMATION', lease_token = NULL, lease_expires_at = NULL, updated_at = ? WHERE tree_id = ? AND state = 'ADJUDICATING'",
            )
            .run(timestamp, treeId);
          this.database.sqlite
            .query(
              "UPDATE review_agent_trees_v2 SET state = 'FAILED', failure_code = 'review_owner_confirmation_required', lease_token = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ? AND state IN ('RUNNING','ADJUDICATING')",
            )
            .run(timestamp, treeId);
          this.terminalizeOwnerJobForTreeV1(treeId, timestamp);
          const terminal = this.database.sqlite
            .query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE id = ?")
            .get(treeId);
          if (terminal == null) throw new Error("timed-out adjudication tree disappeared");
          return mapReviewTreeV2(terminal);
        }
        this.database.sqlite
          .query(
            "UPDATE review_tree_adjudication_states_v1 SET state = 'ADJUDICATION_READY', updated_at = ? WHERE tree_id = ? AND state = 'ADJUDICATING'",
          )
          .run(timestamp, treeId);
        this.database.sqlite
          .query(
            "UPDATE review_agent_trees_v2 SET state = 'ADJUDICATION_READY', updated_at = ? WHERE id = ? AND state = 'RUNNING'",
          )
          .run(timestamp, treeId);
        this.appendAudit(null, "review.tree.adjudication.timeout", staleAdjudication.id, {
          exhausted: false,
          leaseEpoch,
        });
      }
      const expiresAt = leaseExpiry(leaseMs);
      const changed = this.database.sqlite
        .query(
          "UPDATE review_agent_trees_v2 SET lease_expires_at = CASE WHEN lease_expires_at > ? THEN lease_expires_at ELSE ? END, updated_at = ? WHERE id = ? AND lease_token = ? AND lease_epoch = ? AND state IN ('RUNNING','ADJUDICATION_READY','ADJUDICATING','ADJUDICATED','SYNTHESIS_READY','SYNTHESIZING')",
        )
        .run(expiresAt, expiresAt, timestamp, treeId, leaseToken, leaseEpoch);
      if (changed.changes !== 1) throw new Error("review tree lease renewal CAS failed");
      this.database.sqlite
        .query(
          "UPDATE review_lane_attempts_v2 SET lease_expires_at = CASE WHEN lease_expires_at > ? THEN lease_expires_at ELSE ? END, updated_at = ? WHERE tree_id = ? AND lease_epoch = ? AND state IN ('ALLOCATED','BOUND','RUNNING')",
        )
        .run(expiresAt, expiresAt, timestamp, treeId, leaseEpoch);
      this.database.sqlite
        .query(
          "UPDATE review_tree_adjudication_states_v1 SET lease_expires_at = CASE WHEN lease_expires_at > ? THEN lease_expires_at ELSE ? END, updated_at = ? WHERE tree_id = ? AND lease_token = ? AND lease_epoch = ? AND state NOT IN ('COMPLETED','OWNER_CONFIRMATION','FAILED','CANCELLED')",
        )
        .run(expiresAt, expiresAt, timestamp, treeId, leaseToken, leaseEpoch);
      this.database.sqlite
        .query(
          "UPDATE review_tree_repair_work_v2 SET lease_expires_at = CASE WHEN lease_expires_at > ? THEN lease_expires_at ELSE ? END, updated_at = ? WHERE tree_id = ? AND state = 'BOUND' AND lease_token = ? AND lease_epoch = ?",
        )
        .run(expiresAt, expiresAt, timestamp, treeId, leaseToken, leaseEpoch);
      const updated = this.database.sqlite
        .query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE id = ?")
        .get(treeId);
      if (updated === null || updated === undefined) throw new Error("review tree lease renewal did not persist");
      return mapReviewTreeV2(updated);
    });
  }

  reconnectReviewAgentTreeV2(
    treeId: string,
    leaseToken: string,
    leaseEpoch: number,
    leaseMs = DEFAULT_LEASE_MS,
  ): ReviewAgentTreeV2 {
    return this.database.transaction(() => {
      const tree = this.database.sqlite
        .query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE id = ?")
        .get(treeId);
      if (tree === null || tree === undefined) throw new Error("review tree does not exist");
      if (!leaseToken || tree.lease_token !== leaseToken || tree.lease_epoch !== leaseEpoch)
        throw new Error("review tree lease is stale or foreign");
      if (
        !new Set([
          "RUNNING",
          "ADJUDICATION_READY",
          "ADJUDICATING",
          "ADJUDICATED",
          "SYNTHESIS_READY",
          "SYNTHESIZING",
        ]).has(tree.state)
      )
        throw new Error("review tree is not live");
      if (!Number.isSafeInteger(leaseMs) || leaseMs < 1) throw new TypeError("review tree lease must be positive");
      const nextToken = randomUUID();
      const nextEpoch = tree.lease_epoch + 1;
      const timestamp = now();
      const activeAttempts =
        this.database.sqlite
          .query<{ count: number }, [string]>(
            "SELECT COUNT(*) AS count FROM review_lane_attempts_v2 WHERE tree_id = ? AND state IN ('ALLOCATED','BOUND','RUNNING','TERMINAL')",
          )
          .get(treeId)?.count ?? 0;
      const changed =
        activeAttempts > 0
          ? this.database.sqlite
              .query(
                "UPDATE review_agent_trees_v2 SET state = 'FAILED', failure_code = 'master_reconnect', lease_token = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ? AND lease_token = ? AND lease_epoch = ? AND state IN ('RUNNING','ADJUDICATION_READY','ADJUDICATING','ADJUDICATED','SYNTHESIS_READY','SYNTHESIZING')",
              )
              .run(timestamp, treeId, leaseToken, leaseEpoch)
          : this.database.sqlite
              .query(
                "UPDATE review_agent_trees_v2 SET lease_token = ?, lease_epoch = ?, lease_expires_at = ?, updated_at = ? WHERE id = ? AND lease_token = ? AND lease_epoch = ?",
              )
              .run(nextToken, nextEpoch, leaseExpiry(leaseMs), timestamp, treeId, leaseToken, leaseEpoch);
      if (changed.changes !== 1) throw new Error("review tree reconnect CAS failed");
      if (activeAttempts > 0)
        this.database.sqlite
          .query(
            "UPDATE review_tree_adjudication_states_v1 SET state = 'FAILED', lease_token = NULL, lease_expires_at = NULL, updated_at = ? WHERE tree_id = ? AND state NOT IN ('COMPLETED','OWNER_CONFIRMATION','FAILED','CANCELLED')",
          )
          .run(timestamp, treeId);
      else
        this.database.sqlite
          .query(
            "UPDATE review_tree_adjudication_states_v1 SET lease_token = ?, lease_epoch = ?, lease_expires_at = ?, updated_at = ? WHERE tree_id = ? AND lease_token = ? AND lease_epoch = ? AND state NOT IN ('COMPLETED','OWNER_CONFIRMATION','FAILED','CANCELLED')",
          )
          .run(nextToken, nextEpoch, leaseExpiry(leaseMs), timestamp, treeId, leaseToken, leaseEpoch);
      this.closeAllLiveTreeAttemptsV2(treeId, "master_reconnect");
      this.database.sqlite
        .query(
          "DELETE FROM review_tree_retry_permits_v2 WHERE tree_id = ? AND prior_attempt_id IN (SELECT id FROM review_lane_attempts_v2 WHERE tree_id = ? AND lease_epoch = ?)",
        )
        .run(treeId, treeId, leaseEpoch);
      this.clearReviewTreeAttemptBatchReceiptsV2(treeId);
      this.appendAudit(tree.repository_id, "review.tree.reconnected", treeId, {
        priorLeaseEpoch: leaseEpoch,
        ...(activeAttempts > 0 ? { failureCode: "master_reconnect", treeTerminal: true } : { leaseEpoch: nextEpoch }),
      });
      const updated = this.database.sqlite
        .query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE id = ?")
        .get(treeId);
      if (updated === null || updated === undefined) throw new Error("review tree reconnect did not persist");
      return mapReviewTreeV2(updated);
    });
  }

  /** Atomically releases a v2 publication intent and terminalizes its FINALIZING tree. */
  releaseReviewTreePublicationIntentV2(
    treeId: string,
    publicationIntentId: string,
    failureCode = "publication_released",
  ): boolean {
    boundedTreeText(publicationIntentId, "publicationIntentId", 256);
    boundedTreeText(failureCode, "failureCode", 128);
    return this.database.transaction(() => {
      const tree = this.database.sqlite
        .query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE id = ?")
        .get(treeId);
      if (
        tree === null ||
        tree === undefined ||
        tree.publication_intent_id !== publicationIntentId ||
        tree.accepted_synthesis_digest === null
      )
        return false;
      const intent = this.database.sqlite
        .query<
          {
            id: string;
            tree_id: string;
            authority_digest: string;
            snapshot_digest: string;
            accepted_synthesis_digest: string;
            action_key: string;
            state: "PENDING" | "COMPLETED" | "RELEASED";
          },
          [string, string]
        >(
          "SELECT id, tree_id, authority_digest, snapshot_digest, accepted_synthesis_digest, action_key, state FROM review_tree_publication_intents_v2 WHERE id = ? AND tree_id = ?",
        )
        .get(publicationIntentId, treeId);
      if (
        intent === null ||
        intent === undefined ||
        intent.authority_digest !== tree.authority_digest ||
        intent.snapshot_digest !== tree.snapshot_digest ||
        intent.accepted_synthesis_digest !== tree.accepted_synthesis_digest ||
        (intent.state !== "PENDING" && intent.state !== "RELEASED")
      )
        return false;
      if (tree.state === "COMPLETED") return false;
      if (tree.state === "FAILED" || tree.state === "CANCELLED") return intent.state === "RELEASED";
      if (tree.state !== "FINALIZING") return false;
      const postFence = this.database.sqlite
        .query<{ id: string }, [string, string, string]>(`SELECT actions.id FROM action_reservations AS actions
        JOIN review_publication_intents AS publications ON publications.id = actions.publication_intent_id
        WHERE publications.source_tree_id = ? AND publications.source_snapshot_digest = ? AND publications.accepted_synthesis_digest = ?
          AND (actions.publication_target IS NOT NULL OR actions.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED','ABSENT')) LIMIT 1`)
        .get(treeId, tree.snapshot_digest, tree.accepted_synthesis_digest);
      if (postFence !== null && postFence !== undefined) return false;
      const timestamp = now();
      if (intent.state === "PENDING") {
        const released = this.database.sqlite
          .query(
            "UPDATE review_tree_publication_intents_v2 SET state = 'RELEASED', updated_at = ? WHERE id = ? AND tree_id = ? AND state = 'PENDING' AND authority_digest = ? AND snapshot_digest = ? AND accepted_synthesis_digest = ?",
          )
          .run(
            timestamp,
            publicationIntentId,
            treeId,
            tree.authority_digest,
            tree.snapshot_digest,
            tree.accepted_synthesis_digest,
          );
        if (released.changes !== 1) throw new Error("review publication intent release CAS failed");
      }
      this.database.sqlite
        .query(`UPDATE action_reservations SET state = 'RELEASED', released_at = ?, updated_at = ?, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL
        WHERE publication_target IS NULL AND state IN ('PENDING','DEFERRED','RESERVED')
          AND publication_intent_id IN (SELECT id FROM review_publication_intents WHERE source_tree_id = ? AND source_snapshot_digest = ? AND accepted_synthesis_digest = ?)`)
        .run(timestamp, timestamp, treeId, tree.snapshot_digest, tree.accepted_synthesis_digest);
      this.database.sqlite
        .query(`UPDATE review_publication_intents SET state = 'RELEASED', released_at = ?, updated_at = ?
        WHERE source_tree_id = ? AND source_snapshot_digest = ? AND accepted_synthesis_digest = ? AND state IN ('PENDING','DEFERRED','ACTIVE')
          AND EXISTS (SELECT 1 FROM action_reservations WHERE publication_intent_id = review_publication_intents.id AND state = 'RELEASED')`)
        .run(timestamp, timestamp, treeId, tree.snapshot_digest, tree.accepted_synthesis_digest);
      const terminalized = this.database.sqlite
        .query(
          "UPDATE review_agent_trees_v2 SET state = 'FAILED', failure_code = ?, publication_intent_id = NULL, accepted_synthesis_digest = NULL, lease_token = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ? AND state = 'FINALIZING' AND publication_intent_id = ? AND accepted_synthesis_digest = ?",
        )
        .run(failureCode, timestamp, treeId, publicationIntentId, tree.accepted_synthesis_digest);
      if (terminalized.changes !== 1) throw new Error("review tree publication release CAS failed");
      this.closeAllLiveTreeAttemptsV2(treeId, failureCode);
      this.appendAudit(null, "review.tree.publication.released", treeId, { publicationIntentId, failureCode });
      return true;
    });
  }

  cancelReviewAgentTreeV2(input: ReviewTreeTerminalV2): boolean {
    return this.database.transaction(() => {
      const tree = this.reviewTreeLeaseV2(input.treeId, input.leaseToken, input.leaseEpoch);
      const failureCode = input.failureCode ?? "cancelled";
      boundedTreeText(failureCode, "failureCode", 128);
      const changed = this.database.sqlite
        .query(
          "UPDATE review_agent_trees_v2 SET state = 'CANCELLED', failure_code = ?, lease_token = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ? AND state NOT IN ('COMPLETED','FAILED','CANCELLED') AND lease_token = ? AND lease_epoch = ?",
        )
        .run(failureCode, now(), input.treeId, input.leaseToken, input.leaseEpoch);
      if (changed.changes !== 1) return false;
      this.closeAllLiveTreeAttemptsV2(input.treeId, failureCode);
      this.appendAudit(tree.repository_id, "review.tree.cancelled", input.treeId, { failureCode });
      return true;
    });
  }

  completeReviewAgentTreeV2(treeId: string, publicationIntentId: string): boolean {
    boundedTreeText(publicationIntentId, "publicationIntentId", 256);
    return this.database.transaction(() => {
      const tree = this.database.sqlite
        .query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE id = ?")
        .get(treeId);
      if (tree === null || tree === undefined) return false;
      const intent = this.database.sqlite
        .query<
          {
            id: string;
            tree_id: string;
            authority_digest: string;
            snapshot_digest: string;
            accepted_synthesis_digest: string;
            evidence_epoch: string;
            request_epoch: string | null;
            ci_fingerprint: string | null;
            description_identity_json: string | null;
            action_key: string;
            state: "PENDING" | "COMPLETED" | "RELEASED";
          },
          [string, string]
        >(
          "SELECT id, tree_id, authority_digest, snapshot_digest, accepted_synthesis_digest, evidence_epoch, request_epoch, ci_fingerprint, description_identity_json, action_key, state FROM review_tree_publication_intents_v2 WHERE id = ? AND tree_id = ?",
        )
        .get(publicationIntentId, treeId);
      const independent = this.database.sqlite
        .query<{ state: string }, [string]>("SELECT state FROM review_independent_trees_v1 WHERE tree_id = ?")
        .get(treeId);
      if (
        intent === null ||
        intent === undefined ||
        ((independent === null || independent === undefined) && tree.publication_intent_id !== publicationIntentId) ||
        ((independent === null || independent === undefined) && tree.accepted_synthesis_digest === null) ||
        intent.authority_digest !== tree.authority_digest ||
        intent.snapshot_digest !== tree.snapshot_digest ||
        ((independent === null || independent === undefined) &&
          intent.accepted_synthesis_digest !== tree.accepted_synthesis_digest) ||
        (intent.state !== "PENDING" && intent.state !== "COMPLETED")
      )
        return false;
      const publicationVerdict =
        independent === null || independent === undefined
          ? this.readAcceptedReviewTreePublicationAuthorityV1(treeId).verdict
          : this.database.sqlite
              .query<{ verdict: Verdict }, [string, string]>(
                "SELECT verdict FROM review_publication_intents WHERE source_tree_id = ? AND accepted_synthesis_digest = ? ORDER BY created_at DESC LIMIT 1",
              )
              .get(treeId, intent.accepted_synthesis_digest)?.verdict;
      if (publicationVerdict === undefined) throw new Error("independent publication verdict is unavailable");
      if (
        tree.state !== "FINALIZING" &&
        tree.state !== "COMPLETED" &&
        !(
          (independent?.state === "PUBLICATION_READY" || independent?.state === "PUBLISHED") &&
          tree.state === "ADMITTED"
        )
      )
        return false;
      const timestamp = now();
      const action = this.database.sqlite
        .query<
          {
            id: string;
            repository_id: string;
            pull_request_number: number;
            head_sha: string;
            base_sha: string;
            review_config_id: string;
            policy_digest: string;
            evidence_epoch: string;
            request_epoch: string | null;
            ci_fingerprint: string | null;
            observed_description_digest: string;
            projection_digest: string;
            description_snapshot_key: string;
          },
          [string, string, string, Verdict, string, string, string | null, string | null]
        >(`SELECT actions.id, publication.repository_id, publication.pull_request_number,
        publication.head_sha, publication.base_sha, publication.review_config_id, publication.policy_digest,
        publication.evidence_epoch, publication.request_epoch, publication.ci_fingerprint,
        publication.observed_description_digest, publication.projection_digest, publication.description_snapshot_key
        FROM action_reservations AS actions
        JOIN review_publication_intents AS publication ON publication.id = actions.publication_intent_id
        WHERE publication.source_tree_id = ? AND publication.source_snapshot_digest = ? AND publication.accepted_synthesis_digest = ?
          AND publication.channel = 'review' AND publication.verdict = ?
          AND publication.action_key = ? AND publication.evidence_epoch = ? AND publication.request_epoch IS ? AND publication.ci_fingerprint IS ?
          AND actions.state = 'CONFIRMED' AND publication.state = 'CONFIRMED'
          AND actions.identity_digest = publication.identity_digest AND actions.action_key = publication.action_key`)
        .get(
          treeId,
          tree.snapshot_digest,
          intent.accepted_synthesis_digest,
          publicationVerdict,
          intent.action_key,
          intent.evidence_epoch,
          intent.request_epoch,
          intent.ci_fingerprint,
        );
      const actionDescriptionIdentity =
        action === null || action === undefined
          ? null
          : canonicalizeJson({
              observedDescriptionDigest: action.observed_description_digest,
              projectionDigest: action.projection_digest,
              descriptionSnapshotKey: action.description_snapshot_key,
            });
      if (
        action === null ||
        action === undefined ||
        action.repository_id !== tree.repository_id ||
        action.pull_request_number !== tree.pull_request_number ||
        action.head_sha !== tree.head_sha ||
        action.base_sha !== tree.base_sha ||
        action.review_config_id !== tree.review_config_id ||
        action.policy_digest !== tree.policy_digest ||
        action.evidence_epoch !== intent.evidence_epoch ||
        action.request_epoch !== intent.request_epoch ||
        action.ci_fingerprint !== intent.ci_fingerprint ||
        actionDescriptionIdentity !== intent.description_identity_json
      ) {
        throw new Error("review tree completion has no confirmed publication action");
      }
      if (intent.state === "PENDING") {
        const intentChanged = this.database.sqlite
          .query(
            "UPDATE review_tree_publication_intents_v2 SET state = 'COMPLETED', updated_at = ? WHERE id = ? AND tree_id = ? AND state = 'PENDING' AND authority_digest = ? AND snapshot_digest = ? AND accepted_synthesis_digest = ?",
          )
          .run(
            timestamp,
            publicationIntentId,
            treeId,
            tree.authority_digest,
            tree.snapshot_digest,
            intent.accepted_synthesis_digest,
          );
        if (intentChanged.changes !== 1) throw new Error("review publication intent completion CAS failed");
      }
      this.database.sqlite
        .query(
          "UPDATE review_tree_publication_intents_v2 SET state = 'RELEASED', updated_at = ? WHERE tree_id = ? AND id <> ? AND state = 'PENDING'",
        )
        .run(timestamp, treeId, publicationIntentId);
      if (tree.state === "COMPLETED") {
        this.appendAudit(null, "review.tree.publication.completed", treeId, { publicationIntentId });
        return true;
      }
      if (independent === null || independent === undefined) {
        const changed = this.database.sqlite
          .query(
            "UPDATE review_agent_trees_v2 SET state = 'COMPLETED', lease_token = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ? AND state = 'FINALIZING' AND publication_intent_id = ? AND accepted_synthesis_digest = ?",
          )
          .run(timestamp, treeId, publicationIntentId, tree.accepted_synthesis_digest);
        if (changed.changes !== 1) throw new Error("review tree completion CAS failed");
      }
      const adjudicationCompleted = this.database.sqlite
        .query(
          "UPDATE review_tree_adjudication_states_v1 SET state = 'COMPLETED', updated_at = ? WHERE tree_id = ? AND state = 'FINALIZING' AND accepted_adjudication_digest IS NOT NULL AND final_evidence_digest IS NOT NULL",
        )
        .run(timestamp, treeId);
      if (independent === null || independent === undefined) {
        if (adjudicationCompleted.changes !== 1) throw new Error("review tree completion lost adjudication provenance");
      } else {
        const independentCompleted = this.database.sqlite
          .query(
            "UPDATE review_independent_trees_v1 SET state = 'PUBLISHED', updated_at = ? WHERE tree_id = ? AND state = 'PUBLICATION_READY'",
          )
          .run(timestamp, treeId);
        if (independentCompleted.changes !== 1) throw new Error("independent review publication completion CAS failed");
      }
      this.appendAudit(null, "review.tree.completed", treeId, { publicationIntentId });
      return true;
    });
  }

  registerReviewTreeLaunchMaterialV1(input: ReviewTreeLaunchMaterialRegistrationV1): ReviewTreeLaunchMaterialV1 {
    const materialDigest = assertSha256(input.materialDigest, "launch material digest");
    const snapshotDigest = assertSha256(input.snapshotDigest, "launch snapshot digest");
    if (!Number.isSafeInteger(input.leaseEpoch) || input.leaseEpoch < 0)
      throw new TypeError("launch lease epoch is invalid");
    const snapshotContentDigest =
      input.snapshotBytes === undefined ? undefined : createHash("sha256").update(input.snapshotBytes).digest("hex");
    if (
      input.snapshotBytes !== undefined &&
      (input.snapshotBytes.byteLength === 0 || input.snapshotBytes.byteLength > 67_108_864)
    )
      throw new TypeError("canonical snapshot bytes exceed the authority bound");
    return this.database.transaction(() => {
      const timestamp = now();
      const tree = this.database.sqlite
        .query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE id = ?")
        .get(input.treeId);
      if (
        tree == null ||
        tree.snapshot_digest !== snapshotDigest ||
        tree.master_session_id !== input.masterSessionId ||
        tree.lease_token !== input.leaseToken ||
        tree.lease_epoch !== input.leaseEpoch ||
        tree.lease_expires_at === null ||
        tree.lease_expires_at <= timestamp
      )
        throw new Error("launch material lacks exact live tree authority");
      validateReviewTreeExecutableLaunchMaterialV2(
        input.material,
        tree,
        input.launchId,
        snapshotDigest,
        input.masterSessionId,
      );
      if (
        input.material.owner.jobId !== input.ownerJobId ||
        input.material.owner.claimToken !== input.ownerClaimToken ||
        input.material.owner.claimEpoch !== input.ownerClaimEpoch ||
        input.material.owner.evidenceEpoch !== input.evidenceEpoch
      )
        throw new Error("launch material owner tuple is not the exact registration owner");
      const materialJson = canonicalizeJson(input.material as unknown as JsonValue);
      if (sha256Hex(materialJson) !== materialDigest || Buffer.byteLength(materialJson, "utf8") > 1_048_576)
        throw new TypeError("launch material bytes do not match its digest or bound");
      const job = this.database.sqlite
        .query<
          {
            id: string;
            state: JobState;
            claim_token: string | null;
            evidence_epoch: string | null;
            lease_expires_at: string | null;
          },
          [string]
        >("SELECT id, state, claim_token, evidence_epoch, lease_expires_at FROM review_jobs WHERE id = ?")
        .get(input.ownerJobId);
      if (
        job == null ||
        job.state !== "RUNNING" ||
        job.claim_token !== input.ownerClaimToken ||
        job.evidence_epoch !== input.evidenceEpoch ||
        job.lease_expires_at === null ||
        job.lease_expires_at <= timestamp
      )
        throw new Error("launch material lacks exact owner job claim");
      this.database.sqlite
        .query(
          "INSERT INTO review_tree_job_owners_v1 (tree_id, job_id, claim_token, claim_epoch, evidence_epoch, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(tree_id) DO NOTHING",
        )
        .run(input.treeId, input.ownerJobId, input.ownerClaimToken, input.ownerClaimEpoch, input.evidenceEpoch, now());
      const owner = this.database.sqlite
        .query<{ job_id: string; claim_token: string; claim_epoch: string; evidence_epoch: string }, [string]>(
          "SELECT job_id, claim_token, claim_epoch, evidence_epoch FROM review_tree_job_owners_v1 WHERE tree_id = ?",
        )
        .get(input.treeId);
      if (
        owner == null ||
        owner.job_id !== input.ownerJobId ||
        owner.claim_token !== input.ownerClaimToken ||
        owner.claim_epoch !== input.ownerClaimEpoch ||
        owner.evidence_epoch !== input.evidenceEpoch
      )
        throw new Error("tree owner conflicts with immutable exact owner binding");
      if (input.snapshotBytes !== undefined)
        this.database.sqlite
          .query(
            "INSERT INTO review_tree_snapshot_blobs_v1 (digest, bytes, created_at) VALUES (?, ?, ?) ON CONFLICT(digest) DO NOTHING",
          )
          .run(snapshotContentDigest!, Buffer.from(input.snapshotBytes), now());
      this.database.sqlite
        .query(
          "INSERT INTO review_tree_launch_materials_v1 (tree_id, launch_id, snapshot_digest, material_digest, material_json, snapshot_content_digest, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(tree_id, launch_id) DO NOTHING",
        )
        .run(
          input.treeId,
          input.launchId,
          snapshotDigest,
          materialDigest,
          materialJson,
          snapshotContentDigest ?? null,
          now(),
        );
      const material = this.database.sqlite
        .query<
          {
            snapshot_digest: string;
            material_digest: string;
            material_json: string;
            snapshot_content_digest: string | null;
            created_at: string;
          },
          [string, string]
        >(
          "SELECT snapshot_digest, material_digest, material_json, snapshot_content_digest, created_at FROM review_tree_launch_materials_v1 WHERE tree_id = ? AND launch_id = ?",
        )
        .get(input.treeId, input.launchId);
      if (
        material == null ||
        material.snapshot_digest !== snapshotDigest ||
        material.material_digest !== materialDigest ||
        material.material_json !== materialJson ||
        material.snapshot_content_digest !== (snapshotContentDigest ?? null)
      )
        throw new Error("launch material conflicts with immutable content reference");
      this.database.sqlite
        .query(
          "INSERT INTO review_tree_worker_launch_receipts_v1 (tree_id, launch_id, master_session_id, lease_token, lease_epoch, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(tree_id, launch_id) DO NOTHING",
        )
        .run(input.treeId, input.launchId, input.masterSessionId, input.leaseToken, input.leaseEpoch, now());
      return {
        schemaVersion: 1,
        treeId: input.treeId,
        launchId: input.launchId,
        snapshotDigest,
        materialDigest,
        material: input.material,
        ...(material.snapshot_content_digest === null
          ? {}
          : { snapshotContentDigest: material.snapshot_content_digest }),
        createdAt: material.created_at,
      };
    });
  }

  readReviewTreeLaunchMaterialV1(treeId: string): ReviewTreeLaunchMaterialV1 | undefined {
    const row = this.database.sqlite
      .query<
        {
          launch_id: string;
          snapshot_digest: string;
          material_digest: string;
          material_json: string;
          snapshot_content_digest: string | null;
          created_at: string;
        },
        [string]
      >(
        "SELECT launch_id, snapshot_digest, material_digest, material_json, snapshot_content_digest, created_at FROM review_tree_launch_materials_v1 WHERE tree_id = ? ORDER BY created_at DESC LIMIT 1",
      )
      .get(treeId);
    if (row == null) return undefined;
    const material = JSON.parse(row.material_json) as ReviewTreeExecutableLaunchMaterialV2;
    if (sha256Hex(row.material_json) !== row.material_digest)
      throw new Error("durable launch material digest is invalid");
    const tree = this.database.sqlite
      .query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE id = ?")
      .get(treeId);
    if (tree == null) return undefined;
    validateReviewTreeExecutableLaunchMaterialV2(
      material,
      tree,
      row.launch_id,
      row.snapshot_digest,
      material.stateCustody.masterSessionId,
    );
    return {
      schemaVersion: 1,
      treeId,
      launchId: row.launch_id,
      snapshotDigest: row.snapshot_digest,
      materialDigest: row.material_digest,
      material,
      ...(row.snapshot_content_digest === null ? {} : { snapshotContentDigest: row.snapshot_content_digest }),
      createdAt: row.created_at,
    };
  }

  readExactReviewTreeLaunchMaterialV1(treeId: string, launchId: string): ReviewTreeLaunchMaterialV1 | undefined {
    const row = this.database.sqlite
      .query<
        {
          snapshot_digest: string;
          material_digest: string;
          material_json: string;
          snapshot_content_digest: string | null;
          created_at: string;
        },
        [string, string]
      >(
        "SELECT snapshot_digest, material_digest, material_json, snapshot_content_digest, created_at FROM review_tree_launch_materials_v1 WHERE tree_id = ? AND launch_id = ?",
      )
      .get(treeId, launchId);
    if (row == null || sha256Hex(row.material_json) !== row.material_digest) return undefined;
    const material = JSON.parse(row.material_json) as ReviewTreeExecutableLaunchMaterialV2;
    const tree = this.database.sqlite
      .query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE id = ?")
      .get(treeId);
    if (tree == null) return undefined;
    validateReviewTreeExecutableLaunchMaterialV2(
      material,
      tree,
      launchId,
      row.snapshot_digest,
      material.stateCustody.masterSessionId,
    );
    return {
      schemaVersion: 1,
      treeId,
      launchId,
      snapshotDigest: row.snapshot_digest,
      materialDigest: row.material_digest,
      material,
      ...(row.snapshot_content_digest === null ? {} : { snapshotContentDigest: row.snapshot_content_digest }),
      createdAt: row.created_at,
    };
  }

  /** Reads the immutable exact job claim retained while native repair remains live. */
  readReviewTreeOwnerContinuationAuthorityV1(treeId: string): ReviewTreeOwnerContinuationAuthorityV1 | undefined {
    const row = this.database.sqlite
      .query<
        {
          job_id: string;
          claim_token: string;
          claim_epoch: string;
          evidence_epoch: string;
          state: JobState;
          current_claim_token: string | null;
          current_evidence_epoch: string | null;
        },
        [string]
      >(`SELECT owner.job_id, owner.claim_token, owner.claim_epoch, owner.evidence_epoch, job.state, job.claim_token AS current_claim_token, job.evidence_epoch AS current_evidence_epoch
      FROM review_tree_job_owners_v1 owner JOIN review_jobs job ON job.id = owner.job_id WHERE owner.tree_id = ?`)
      .get(treeId);
    if (
      row == null ||
      row.state !== "RUNNING" ||
      row.current_claim_token !== row.claim_token ||
      row.current_evidence_epoch !== row.evidence_epoch
    )
      return undefined;
    return {
      treeId,
      jobId: row.job_id,
      claimToken: row.claim_token,
      claimEpoch: row.claim_epoch,
      evidenceEpoch: row.evidence_epoch,
    };
  }

  readReviewTreeOwnerJobV1(treeId: string): ReviewJob | undefined {
    const owner = this.readReviewTreeOwnerContinuationAuthorityV1(treeId);
    if (owner === undefined) return undefined;
    const row = this.database.sqlite
      .query<JobRow & { claim_token: string | null }, [string]>(
        "SELECT id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, priority, requested_at, finished_at, evidence_epoch, request_epoch, ci_fingerprint, policy_digest, observed_description_digest, projection_digest, completion_code, retry_not_before, request_authority, claim_token FROM review_jobs WHERE id = ?",
      )
      .get(owner.jobId);
    if (row == null || row.state !== "RUNNING" || row.claim_token !== owner.claimToken) return undefined;
    return { ...mapJob(row), claimToken: owner.claimToken };
  }

  isReviewTreeWorktreeReclaimableV1(checkoutName: string): boolean {
    boundedTreeText(checkoutName, "checkout name", 512);
    const rows = this.database.sqlite
      .query<
        { tree_id: string; state: ReviewAgentTreeV2["state"]; material_json: string; repair_live: number },
        []
      >(`SELECT tree.id AS tree_id, tree.state, material.material_json,
      EXISTS(SELECT 1 FROM review_tree_repair_work_v2 repair WHERE repair.tree_id = tree.id AND repair.state <> 'TERMINAL') AS repair_live
      FROM review_agent_trees_v2 tree JOIN review_tree_launch_materials_v1 material ON material.tree_id = tree.id`)
      .all();
    const referenced = rows.filter((row) => {
      try {
        return (
          (JSON.parse(row.material_json) as ReviewTreeExecutableLaunchMaterialV2).checkout.checkoutName === checkoutName
        );
      } catch {
        return false;
      }
    });
    return (
      referenced.length > 0 &&
      referenced.every(
        (row) =>
          (row.state === "COMPLETED" || row.state === "FAILED" || row.state === "CANCELLED") && row.repair_live === 0,
      )
    );
  }

  listReclaimableReviewTreeStateV1(limit = 100): readonly string[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500)
      throw new TypeError("terminal tree cleanup limit is invalid");
    return this.database.sqlite
      .query<{ id: string }, [number]>(`SELECT tree.id FROM review_agent_trees_v2 tree
      WHERE tree.state IN ('COMPLETED','FAILED','CANCELLED')
        AND NOT EXISTS (SELECT 1 FROM review_tree_repair_work_v2 repair WHERE repair.tree_id = tree.id AND repair.state <> 'TERMINAL')
        AND NOT EXISTS (SELECT 1 FROM review_tree_state_reclaims_v1 reclaim WHERE reclaim.tree_id = tree.id)
      ORDER BY tree.updated_at, tree.id LIMIT ?`)
      .all(limit)
      .map((row) => row.id);
  }

  listLiveReviewTreeWorkerBundleDigestsV1(): readonly string[] {
    const rows = this.database.sqlite
      .query<{ material_json: string }, []>(`SELECT material.material_json
      FROM review_tree_launch_materials_v1 material
      JOIN review_agent_trees_v2 tree ON tree.id = material.tree_id
      WHERE tree.state IN ('RUNNING','ADJUDICATION_READY','ADJUDICATING','ADJUDICATED','SYNTHESIS_READY','SYNTHESIZING')
        OR EXISTS (SELECT 1 FROM review_tree_repair_work_v2 repair WHERE repair.tree_id = material.tree_id
          AND repair.launch_id = material.launch_id AND repair.state <> 'TERMINAL')`)
      .all();
    const digests = new Set<string>();
    for (const row of rows) {
      const material = JSON.parse(row.material_json) as ReviewTreeExecutableLaunchMaterialV2;
      const digest = material.workerBundle?.digest;
      if (typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest))
        throw new Error("live native launch material has no authenticated worker bundle digest");
      digests.add(digest);
    }
    return [...digests].sort();
  }

  listKnownReviewTreeWorkerBundleDigestsV1(): readonly string[] {
    const rows = this.database.sqlite
      .query<{ material_json: string }, []>(
        "SELECT material_json FROM review_tree_launch_materials_v1 ORDER BY created_at DESC, launch_id DESC LIMIT 100",
      )
      .all();
    const digests = new Set<string>();
    for (const row of rows) {
      const material = JSON.parse(row.material_json) as ReviewTreeExecutableLaunchMaterialV2;
      const digest = material.workerBundle?.digest;
      if (typeof digest === "string" && /^[0-9a-f]{64}$/.test(digest)) digests.add(digest);
    }
    return [...digests];
  }

  recordReclaimedReviewTreeStateV1(treeId: string): boolean {
    boundedTreeText(treeId, "terminal cleanup tree identity", 256);
    return this.database.transaction(() => {
      const reclaimable = this.database.sqlite
        .query<{ id: string }, [string]>(`SELECT tree.id FROM review_agent_trees_v2 tree
        WHERE tree.id = ? AND tree.state IN ('COMPLETED','FAILED','CANCELLED')
          AND NOT EXISTS (SELECT 1 FROM review_tree_repair_work_v2 repair WHERE repair.tree_id = tree.id AND repair.state <> 'TERMINAL')`)
        .get(treeId);
      if (reclaimable == null) return false;
      this.database.sqlite
        .query(
          "INSERT INTO review_tree_state_reclaims_v1 (tree_id, reclaimed_at) VALUES (?, ?) ON CONFLICT(tree_id) DO NOTHING",
        )
        .run(treeId, now());
      return true;
    });
  }

  readReviewTreePendingPublicationBodyV2(treeId: string): string | undefined {
    boundedTreeText(treeId, "pending publication tree identity", 256);
    const row = this.database.sqlite
      .query<{ body: string; body_digest: string }, [string]>(`SELECT publication.body, publication.body_digest
      FROM review_agent_trees_v2 tree
      JOIN review_tree_publication_intents_v2 binding ON binding.id = tree.publication_intent_id AND binding.tree_id = tree.id
      JOIN review_publication_intents publication ON publication.source_tree_id = tree.id
        AND publication.action_key = binding.action_key AND publication.evidence_epoch = binding.evidence_epoch
        AND publication.request_epoch IS binding.request_epoch AND publication.ci_fingerprint IS binding.ci_fingerprint
      JOIN action_reservations action ON action.publication_intent_id = publication.id
      WHERE tree.id = ? AND tree.state = 'FINALIZING' AND binding.state = 'PENDING'
        AND publication.state IN ('PENDING','DEFERRED','ACTIVE','RELEASED')
        AND action.state IN ('PENDING','DEFERRED','RESERVED','RELEASED') AND action.publication_target IS NULL
        AND action.post_fenced_at IS NULL AND action.confirmed_at IS NULL AND action.absent_at IS NULL`)
      .get(treeId);
    if (row == null) return undefined;
    if (sha256Hex(row.body) !== row.body_digest) throw new Error("pending publication body digest is invalid");
    return row.body;
  }

  requeueExactUnfencedPublicationRecoveriesV1(limit = 100): number {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500)
      throw new TypeError("unfenced publication recovery limit is invalid");
    return this.database.transaction(() => {
      const rows = this.database.sqlite
        .query<{ action_id: string; job_id: string }, [number]>(`SELECT action.id AS action_id, job.id AS job_id
        FROM review_jobs job
        JOIN review_requests request ON request.repository_id = job.repository_id AND request.pull_request_number = job.pull_request_number
          AND request.head_sha = job.head_sha AND request.cleared_at IS NULL
        JOIN review_agent_trees_v2 tree ON tree.repository_id = job.repository_id AND tree.pull_request_number = job.pull_request_number
          AND tree.head_sha = job.head_sha AND tree.base_sha = job.base_sha AND tree.review_config_id = job.review_config_id
          AND tree.policy_digest = job.policy_digest AND tree.state = 'FINALIZING'
        JOIN review_tree_publication_intents_v2 binding ON binding.id = tree.publication_intent_id AND binding.tree_id = tree.id
          AND binding.state = 'PENDING' AND binding.evidence_epoch = job.evidence_epoch
          AND binding.request_epoch IS job.request_epoch AND binding.ci_fingerprint IS job.ci_fingerprint
        JOIN review_publication_intents publication ON publication.source_tree_id = tree.id AND publication.action_key = binding.action_key
          AND publication.evidence_epoch = binding.evidence_epoch AND publication.policy_digest = job.policy_digest
        JOIN action_reservations action ON action.publication_intent_id = publication.id
        WHERE job.state IN ('FAILED','CANCELLED') AND job.completion_code IN ('publication_authority_mismatch','native_tree_runtime_failure')
          AND action.state IN ('PENDING','RELEASED') AND action.publication_target IS NULL AND action.post_fenced_at IS NULL
          AND action.confirmed_at IS NULL AND action.absent_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM review_unfenced_publication_recoveries_v1 recovery WHERE recovery.action_id = action.id)
          AND NOT EXISTS (SELECT 1 FROM review_jobs live WHERE live.repository_id = job.repository_id
            AND live.pull_request_number = job.pull_request_number AND live.id <> job.id AND live.state IN ('QUEUED','RUNNING'))
        ORDER BY job.finished_at, job.id LIMIT ?`)
        .all(limit);
      const timestamp = now();
      let requeued = 0;
      for (const row of rows) {
        this.database.sqlite
          .query(
            "INSERT INTO review_unfenced_publication_recoveries_v1 (action_id, job_id, attempted_at) VALUES (?, ?, ?)",
          )
          .run(row.action_id, row.job_id, timestamp);
        requeued += this.database.sqlite
          .query(
            "UPDATE review_jobs SET state = 'QUEUED', requested_at = ?, started_at = NULL, finished_at = NULL, error = NULL, completion_code = NULL, retry_not_before = NULL, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE id = ? AND state IN ('FAILED','CANCELLED')",
          )
          .run(this.nextQueueRequestedAt(row.job_id), row.job_id).changes;
      }
      return requeued;
    });
  }

  reclaimTerminalReviewTreeSnapshotBlobsV1(limit = 500): {
    readonly referencesCleared: number;
    readonly blobsReclaimed: number;
    readonly bytesReclaimed: number;
  } {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1_000)
      throw new TypeError("snapshot reclamation limit is invalid");
    return this.database.transaction(() => {
      const references = this.database.sqlite
        .query<
          { tree_id: string; launch_id: string; digest: string },
          [number]
        >(`SELECT material.tree_id, material.launch_id, material.snapshot_content_digest AS digest
        FROM review_tree_launch_materials_v1 material
        JOIN review_agent_trees_v2 tree ON tree.id = material.tree_id
        LEFT JOIN review_tree_state_reclaims_v1 reclaim ON reclaim.tree_id = tree.id
        LEFT JOIN review_tree_adjudication_states_v1 adjudication ON adjudication.tree_id = tree.id
        WHERE material.snapshot_content_digest IS NOT NULL AND ((tree.state IN ('COMPLETED','FAILED','CANCELLED') AND reclaim.tree_id IS NOT NULL)
          OR (tree.state = 'FINALIZING' AND adjudication.state = 'FINALIZING' AND adjudication.accepted_adjudication_digest IS NOT NULL AND adjudication.final_evidence_digest IS NOT NULL))
        ORDER BY material.created_at, material.tree_id, material.launch_id LIMIT ?`)
        .all(limit);
      let referencesCleared = 0;
      const candidates = new Set<string>();
      for (const reference of references) {
        referencesCleared += this.database.sqlite
          .query(
            "UPDATE review_tree_launch_materials_v1 SET snapshot_content_digest = NULL WHERE tree_id = ? AND launch_id = ? AND snapshot_content_digest = ?",
          )
          .run(reference.tree_id, reference.launch_id, reference.digest).changes;
        candidates.add(reference.digest);
      }
      let blobsReclaimed = 0;
      let bytesReclaimed = 0;
      const timestamp = now();
      for (const digest of candidates) {
        if (
          this.database.sqlite
            .query<{ id: string }, [string]>(
              "SELECT tree_id AS id FROM review_tree_launch_materials_v1 WHERE snapshot_content_digest = ? LIMIT 1",
            )
            .get(digest) != null
        )
          continue;
        const blob = this.database.sqlite
          .query<{ bytes: Uint8Array }, [string]>("SELECT bytes FROM review_tree_snapshot_blobs_v1 WHERE digest = ?")
          .get(digest);
        if (blob == null) continue;
        const byteLength = blob.bytes.byteLength;
        this.database.sqlite
          .query(
            "INSERT INTO review_tree_snapshot_reclaims_v1 (digest, reclaimed_bytes, reclaimed_at) VALUES (?, ?, ?) ON CONFLICT(digest) DO NOTHING",
          )
          .run(digest, byteLength, timestamp);
        const deleted = this.database.sqlite
          .query(
            "DELETE FROM review_tree_snapshot_blobs_v1 WHERE digest = ? AND NOT EXISTS (SELECT 1 FROM review_tree_launch_materials_v1 material WHERE material.snapshot_content_digest = ?)",
          )
          .run(digest, digest).changes;
        blobsReclaimed += deleted;
        if (deleted === 1) bytesReclaimed += byteLength;
      }
      return { referencesCleared, blobsReclaimed, bytesReclaimed };
    });
  }

  recordReviewTreeStateCustodyReceiptV1(
    input: ReviewTreeStateCustodyReceiptRegistrationV1,
  ): ReviewTreeStateCustodyReceiptV1 {
    boundedTreeText(input.statePath, "state custody path", 4_096);
    boundedTreeText(input.masterSessionId, "state custody master session", 256);
    if (!Number.isSafeInteger(input.custodyVersion) || input.custodyVersion < 1)
      throw new TypeError("state custody version is invalid");
    const stateDigest = assertSha256(input.stateDigest, "state custody digest");
    const receiptDigest = assertSha256(input.receiptDigest, "state custody receipt digest");
    return this.database.transaction(() => {
      const material = this.database.sqlite
        .query<{ material_json: string }, [string, string]>(
          "SELECT material_json FROM review_tree_launch_materials_v1 WHERE tree_id = ? AND launch_id = ?",
        )
        .get(input.treeId, input.launchId);
      if (material == null) throw new Error("state custody receipt has no exact launch material");
      const authority = JSON.parse(material.material_json) as ReviewTreeExecutableLaunchMaterialV2;
      const expected = canonicalizeJson({
        schemaVersion: 1,
        treeId: input.treeId,
        launchId: input.launchId,
        statePath: input.statePath,
        masterSessionId: input.masterSessionId,
        custodyVersion: input.custodyVersion,
        stateDigest,
      } as unknown as JsonValue);
      if (
        sha256Hex(expected) !== receiptDigest ||
        authority.stateCustody.statePath !== input.statePath ||
        authority.stateCustody.masterSessionId !== input.masterSessionId ||
        authority.stateCustody.version !== input.custodyVersion
      )
        throw new Error("state custody receipt does not match exact launch authority");
      this.database.sqlite
        .query(
          "INSERT INTO review_tree_state_custody_receipts_v1 (tree_id, launch_id, state_path, master_session_id, custody_version, state_digest, receipt_digest, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(tree_id, launch_id) DO NOTHING",
        )
        .run(
          input.treeId,
          input.launchId,
          input.statePath,
          input.masterSessionId,
          input.custodyVersion,
          stateDigest,
          receiptDigest,
          now(),
        );
      const row = this.database.sqlite
        .query<
          {
            state_path: string;
            master_session_id: string;
            custody_version: number;
            state_digest: string;
            receipt_digest: string;
            created_at: string;
          },
          [string, string]
        >(
          "SELECT state_path, master_session_id, custody_version, state_digest, receipt_digest, created_at FROM review_tree_state_custody_receipts_v1 WHERE tree_id = ? AND launch_id = ?",
        )
        .get(input.treeId, input.launchId);
      if (
        row == null ||
        row.state_path !== input.statePath ||
        row.master_session_id !== input.masterSessionId ||
        row.custody_version !== input.custodyVersion ||
        row.state_digest !== stateDigest ||
        row.receipt_digest !== receiptDigest
      )
        throw new Error("state custody receipt conflicts with immutable authority");
      return {
        schemaVersion: 1,
        treeId: input.treeId,
        launchId: input.launchId,
        statePath: row.state_path,
        masterSessionId: row.master_session_id,
        custodyVersion: row.custody_version,
        stateDigest: row.state_digest,
        receiptDigest: row.receipt_digest,
        createdAt: row.created_at,
      };
    });
  }

  readReviewTreeStateCustodyReceiptV1(treeId: string, launchId: string): ReviewTreeStateCustodyReceiptV1 | undefined {
    const row = this.database.sqlite
      .query<
        {
          state_path: string;
          master_session_id: string;
          custody_version: number;
          state_digest: string;
          receipt_digest: string;
          created_at: string;
        },
        [string, string]
      >(
        "SELECT state_path, master_session_id, custody_version, state_digest, receipt_digest, created_at FROM review_tree_state_custody_receipts_v1 WHERE tree_id = ? AND launch_id = ?",
      )
      .get(treeId, launchId);
    if (row == null) return undefined;
    const expected = canonicalizeJson({
      schemaVersion: 1,
      treeId,
      launchId,
      statePath: row.state_path,
      masterSessionId: row.master_session_id,
      custodyVersion: row.custody_version,
      stateDigest: row.state_digest,
    } as unknown as JsonValue);
    if (sha256Hex(expected) !== row.receipt_digest) throw new Error("state custody receipt digest is invalid");
    return {
      schemaVersion: 1,
      treeId,
      launchId,
      statePath: row.state_path,
      masterSessionId: row.master_session_id,
      custodyVersion: row.custody_version,
      stateDigest: row.state_digest,
      receiptDigest: row.receipt_digest,
      createdAt: row.created_at,
    };
  }

  readReviewTreeSnapshotBytesV1(digest: string): ReviewTreeSnapshotBytesV1 | undefined {
    const expected = assertSha256(digest, "snapshot content digest");
    const row = this.database.sqlite
      .query<{ bytes: Uint8Array; created_at: string }, [string]>(
        "SELECT bytes, created_at FROM review_tree_snapshot_blobs_v1 WHERE digest = ?",
      )
      .get(expected);
    if (row == null || createHash("sha256").update(row.bytes).digest("hex") !== expected) return undefined;
    return { digest: expected, bytes: new Uint8Array(row.bytes), createdAt: row.created_at };
  }

  appendReviewTreeObservedEventV2(
    input: Omit<ReviewTreeObservedEventV2, "schemaVersion" | "createdAt">,
  ): ReviewTreeObservedEventV2 {
    const digest = assertSha256(input.payloadDigest, "observed event payload digest");
    if (!Number.isSafeInteger(input.sequence) || input.sequence < 0)
      throw new TypeError("observed event sequence is invalid");
    return this.database.transaction(() => {
      this.database.sqlite
        .query(
          "INSERT INTO review_tree_observed_events_v2 (tree_id, launch_id, stream_id, sequence, kind, payload_digest, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(tree_id, launch_id, stream_id, sequence) DO NOTHING",
        )
        .run(input.treeId, input.launchId, input.streamId, input.sequence, input.kind, digest, now());
      const row = this.database.sqlite
        .query<
          { kind: ReviewTreeObservedEventV2["kind"]; payload_digest: string; created_at: string },
          [string, string, string, number]
        >(
          "SELECT kind, payload_digest, created_at FROM review_tree_observed_events_v2 WHERE tree_id = ? AND launch_id = ? AND stream_id = ? AND sequence = ?",
        )
        .get(input.treeId, input.launchId, input.streamId, input.sequence);
      if (row == null || row.kind !== input.kind || row.payload_digest !== digest)
        throw new Error("observed event conflicts with append-only ledger");
      return { schemaVersion: 2, ...input, payloadDigest: digest, createdAt: row.created_at };
    });
  }

  readReviewTreeObservedEventsV2(
    treeId: string,
    launchId: string,
    after?: ReviewTreeDurableWatermarkV2,
  ): readonly ReviewTreeObservedEventV2[] {
    const rows =
      after === undefined
        ? this.database.sqlite
            .query<
              {
                stream_id: string;
                sequence: number;
                kind: ReviewTreeObservedEventV2["kind"];
                payload_digest: string;
                created_at: string;
              },
              [string, string]
            >(
              "SELECT stream_id, sequence, kind, payload_digest, created_at FROM review_tree_observed_events_v2 WHERE tree_id = ? AND launch_id = ? ORDER BY stream_id, sequence",
            )
            .all(treeId, launchId)
        : this.database.sqlite
            .query<
              {
                stream_id: string;
                sequence: number;
                kind: ReviewTreeObservedEventV2["kind"];
                payload_digest: string;
                created_at: string;
              },
              [string, string, string, string, number]
            >(
              "SELECT stream_id, sequence, kind, payload_digest, created_at FROM review_tree_observed_events_v2 WHERE tree_id = ? AND launch_id = ? AND (stream_id > ? OR (stream_id = ? AND sequence > ?)) ORDER BY stream_id, sequence",
            )
            .all(treeId, launchId, after.streamId, after.streamId, after.sequence);
    return rows.map((row) => ({
      schemaVersion: 2,
      treeId,
      launchId,
      streamId: row.stream_id,
      sequence: row.sequence,
      kind: row.kind,
      payloadDigest: row.payload_digest,
      createdAt: row.created_at,
    }));
  }

  readReviewTreeDurableWatermarksV2(treeId: string, launchId: string): readonly ReviewTreeDurableWatermarkV2[] {
    return this.database.sqlite
      .query<
        { stream_id: string; sequence: number; payload_digest: string },
        [string, string]
      >(`SELECT event.stream_id, event.sequence, event.payload_digest FROM review_tree_observed_events_v2 event
      WHERE event.tree_id = ? AND event.launch_id = ? AND event.sequence = (SELECT MAX(later.sequence) FROM review_tree_observed_events_v2 later WHERE later.tree_id = event.tree_id AND later.launch_id = event.launch_id AND later.stream_id = event.stream_id)
      ORDER BY event.stream_id`)
      .all(treeId, launchId)
      .map((row) => ({ streamId: row.stream_id, sequence: row.sequence, eventDigest: row.payload_digest }));
  }

  recordReviewTreeChildTerminalOutcomeV2(
    input: Omit<ReviewTreeChildTerminalOutcomeV2, "schemaVersion" | "createdAt">,
  ): ReviewTreeChildTerminalOutcomeV2 {
    const detailDigest = assertSha256(input.detailDigest, "child terminal detail digest");
    const artifactDigest =
      input.artifactDigest === undefined
        ? undefined
        : assertSha256(input.artifactDigest, "child terminal artifact digest");
    return this.database.transaction(() => {
      const attempt = this.database.sqlite
        .query<ReviewTreeAttemptRowV2, [string, string]>(
          "SELECT attempts.*, trees.snapshot_digest FROM review_lane_attempts_v2 attempts JOIN review_agent_trees_v2 trees ON trees.id = attempts.tree_id WHERE attempts.tree_id = ? AND attempts.id = ?",
        )
        .get(input.treeId, input.attemptId);
      if (
        attempt == null ||
        attempt.descriptor_digest !== input.descriptorDigest ||
        attempt.child_session_id !== input.childSessionId ||
        attempt.task_id !== input.taskId
      )
        throw new Error("child terminal outcome is not bound to its descriptor");
      const priorOutcome = this.database.sqlite
        .query<
          {
            disposition: ReviewTreeChildTerminalOutcomeV2["disposition"];
            detail_digest: string;
            artifact_digest: string | null;
            created_at: string;
          },
          [string, string, string]
        >(
          "SELECT disposition, detail_digest, artifact_digest, created_at FROM review_tree_child_terminal_outcomes_v2 WHERE tree_id = ? AND launch_id = ? AND attempt_id = ?",
        )
        .get(input.treeId, input.launchId, input.attemptId);
      if (priorOutcome != null) {
        if (
          priorOutcome.disposition !== input.disposition ||
          priorOutcome.detail_digest !== detailDigest ||
          priorOutcome.artifact_digest !== (artifactDigest ?? null)
        )
          throw new Error("child terminal outcome conflicts with immutable receipt");
        return {
          schemaVersion: 2,
          ...input,
          detailDigest,
          ...(artifactDigest === undefined ? {} : { artifactDigest }),
          createdAt: priorOutcome.created_at,
        };
      }
      if (input.disposition === "accepted") {
        if (attempt.state !== "TERMINAL" || attempt.terminal_status !== "COMPLETE")
          throw new Error("accepted child outcome requires exact COMPLETE terminal attempt");
      } else if (attempt.state !== "TERMINAL") throw new Error("failed child outcome requires exact TERMINAL attempt");
      this.database.sqlite
        .query(
          "INSERT INTO review_tree_child_terminal_outcomes_v2 (tree_id, launch_id, attempt_id, descriptor_digest, child_session_id, task_id, disposition, detail_digest, artifact_digest, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(tree_id, launch_id, attempt_id) DO NOTHING",
        )
        .run(
          input.treeId,
          input.launchId,
          input.attemptId,
          input.descriptorDigest,
          input.childSessionId,
          input.taskId,
          input.disposition,
          detailDigest,
          artifactDigest ?? null,
          now(),
        );
      const row = this.database.sqlite
        .query<
          {
            disposition: ReviewTreeChildTerminalOutcomeV2["disposition"];
            detail_digest: string;
            artifact_digest: string | null;
            created_at: string;
          },
          [string, string, string]
        >(
          "SELECT disposition, detail_digest, artifact_digest, created_at FROM review_tree_child_terminal_outcomes_v2 WHERE tree_id = ? AND launch_id = ? AND attempt_id = ?",
        )
        .get(input.treeId, input.launchId, input.attemptId);
      if (
        row == null ||
        row.disposition !== input.disposition ||
        row.detail_digest !== detailDigest ||
        row.artifact_digest !== (artifactDigest ?? null)
      )
        throw new Error("child terminal outcome conflicts with immutable receipt");
      if (input.disposition !== "accepted") {
        const tree = this.database.sqlite
          .query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE id = ?")
          .get(input.treeId);
        if (tree == null) throw new Error("child terminal tree disappeared");
        const exhausted = attempt.attempt >= attempt.max_attempts;
        const failureClass = `host_outcome:${input.disposition}`;
        const changed = this.database.sqlite
          .query(
            "UPDATE review_lane_attempts_v2 SET state = ?, terminal_status = ?, failure_class = ?, lease_expires_at = NULL, updated_at = ? WHERE id = ? AND state = 'TERMINAL' AND descriptor_digest = ?",
          )
          .run(
            exhausted ? "EXHAUSTED" : "RETRYABLE",
            exhausted ? "FAILED" : null,
            failureClass,
            now(),
            attempt.id,
            input.descriptorDigest,
          );
        if (changed.changes !== 1) throw new Error("child terminal outcome transition CAS failed");
        this.database.sqlite.query("DELETE FROM review_tree_attempt_batches_v2 WHERE tree_id = ?").run(input.treeId);
        this.appendAudit(tree.repository_id, "review.tree.child.outcome", attempt.id, {
          launchId: input.launchId,
          disposition: input.disposition,
          detailDigest,
          exhausted,
        });
        if (!exhausted) {
          this.assertReviewTreePreFenceAllocationV2(tree);
          const live = this.database.sqlite
            .query<{ id: string }, [string, ReviewTreeLaneV2]>(
              "SELECT id FROM review_lane_attempts_v2 WHERE tree_id = ? AND lane = ? AND state IN ('ALLOCATED','BOUND','RUNNING','TERMINAL')",
            )
            .get(tree.id, attempt.lane);
          if (live == null) {
            const successor = this.allocateReviewTreeAttemptV2(
              tree,
              attempt.lane,
              attempt.attempt + 1,
              attempt.max_attempts,
              DEFAULT_LEASE_MS,
            );
            const permitId = `host-outcome:${sha256Hex(`${tree.id}:${attempt.id}:${input.launchId}`)}`;
            this.database.sqlite
              .query(
                "INSERT INTO review_tree_retry_permits_v2 (id, tree_id, lane, prior_attempt_id, prior_artifact_digest, failure_class, descriptor_json, descriptor_digest, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING",
              )
              .run(
                permitId,
                tree.id,
                attempt.lane,
                attempt.id,
                artifactDigest ?? sha256Hex(`${input.detailDigest}:${attempt.id}`),
                failureClass,
                canonicalizeJson(successor.descriptor as unknown as JsonValue),
                successor.descriptor.descriptorDigest,
                now(),
              );
          }
        }
      }
      return {
        schemaVersion: 2,
        ...input,
        detailDigest,
        ...(artifactDigest === undefined ? {} : { artifactDigest }),
        createdAt: row.created_at,
      };
    });
  }

  reconcileReviewTreeWorkerExitV2(
    input: ReviewTreeWorkerExitReconciliationInputV2,
  ): ReviewTreeWorkerExitReconciliationV2 {
    const detailDigest = assertSha256(input.detailDigest, "worker exit detail digest");
    if (!Number.isSafeInteger(input.leaseEpoch) || input.leaseEpoch < 0 || !Number.isSafeInteger(input.exitCode))
      throw new TypeError("worker exit facts are invalid");
    return this.database.transaction(() => {
      if (
        this.database.sqlite
          .query<{ launch_id: string }, [string, string]>(
            "SELECT launch_id FROM review_tree_superseded_launches_v1 WHERE tree_id = ? AND launch_id = ?",
          )
          .get(input.treeId, input.launchId) != null
      )
        return { kind: "stale_exit", treeId: input.treeId, launchId: input.launchId };
      const owner = this.database.sqlite
        .query<{ job_id: string; claim_token: string; claim_epoch: string; evidence_epoch: string }, [string]>(
          "SELECT job_id, claim_token, claim_epoch, evidence_epoch FROM review_tree_job_owners_v1 WHERE tree_id = ?",
        )
        .get(input.treeId);
      const launch = this.database.sqlite
        .query<{ master_session_id: string; lease_token: string; lease_epoch: number }, [string, string]>(
          "SELECT master_session_id, lease_token, lease_epoch FROM review_tree_worker_launch_receipts_v1 WHERE tree_id = ? AND launch_id = ?",
        )
        .get(input.treeId, input.launchId);
      const exact =
        owner != null &&
        launch != null &&
        owner.job_id === input.ownerJobId &&
        owner.claim_token === input.ownerClaimToken &&
        owner.claim_epoch === input.ownerClaimEpoch &&
        owner.evidence_epoch === input.evidenceEpoch &&
        launch.master_session_id === input.masterSessionId &&
        launch.lease_token === input.leaseToken &&
        launch.lease_epoch === input.leaseEpoch;
      const prior = this.database.sqlite
        .query<{ outcome: ReviewTreeWorkerExitReconciliationInputV2["outcome"] }, [string, string]>(
          "SELECT outcome FROM review_tree_worker_exit_receipts_v1 WHERE tree_id = ? AND launch_id = ?",
        )
        .get(input.treeId, input.launchId);
      if (!exact) return { kind: "stale_exit", treeId: input.treeId, launchId: input.launchId };
      if (prior != null && prior.outcome !== input.outcome)
        throw new Error("worker exit conflicts with immutable receipt");
      this.database.sqlite
        .query(
          "INSERT INTO review_tree_worker_exit_receipts_v1 (tree_id, launch_id, idempotency_key, outcome, exit_code, detail_digest, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(tree_id, launch_id) DO NOTHING",
        )
        .run(input.treeId, input.launchId, input.idempotencyKey, input.outcome, input.exitCode, detailDigest, now());
      // The immutable worker-launch receipt and owner tuple above are the
      // repair-exit authority. Close the matching resume generation even if a
      // crash/replay left its dispatcher row behind in PENDING or CLAIMED.
      // Otherwise an already-reconciled repair remains a permanent custody
      // barrier despite its exact terminal worker receipt.
      this.database.sqlite
        .query(
          "UPDATE review_tree_repair_work_v2 SET state = 'TERMINAL', updated_at = ? WHERE tree_id = ? AND resume_launch_id = ? AND state IN ('PENDING','CLAIMED','BOUND')",
        )
        .run(now(), input.treeId, input.launchId);
      const tree = this.database.sqlite
        .query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE id = ?")
        .get(input.treeId);
      if (tree == null) return { kind: "stale_exit", treeId: input.treeId, launchId: input.launchId };
      if (tree.state === "COMPLETED")
        return { kind: "terminal_completed", treeId: input.treeId, launchId: input.launchId };
      if (input.outcome === "publication_fenced")
        return { kind: "publication_fenced", treeId: input.treeId, launchId: input.launchId };
      try {
        this.assertReviewTreeMasterContinuationV2(tree);
      } catch {
        return { kind: "publication_fenced", treeId: input.treeId, launchId: input.launchId };
      }
      let laneAllocationAllowed = true;
      try {
        this.assertReviewTreePreFenceAllocationV2(tree);
      } catch {
        laneAllocationAllowed = false;
      }
      const interruptedAdjudication = this.database.sqlite
        .query<{ id: string; attempt: number }, [string]>(
          "SELECT id, attempt FROM review_adjudication_attempts_v1 WHERE tree_id = ? AND state = 'ALLOCATED' ORDER BY attempt DESC LIMIT 1",
        )
        .get(input.treeId);
      let exhausted = false;
      if (interruptedAdjudication != null) {
        exhausted = interruptedAdjudication.attempt >= REVIEW_TREE_ADJUDICATION_MAX_ATTEMPTS_V1;
        this.database.sqlite
          .query(
            "UPDATE review_adjudication_attempts_v1 SET state = 'REJECTED', rejection_code = 'timeout', finished_at = ?, updated_at = ? WHERE id = ? AND state = 'ALLOCATED'",
          )
          .run(now(), now(), interruptedAdjudication.id);
        if (exhausted) {
          this.database.sqlite
            .query(
              "INSERT INTO review_owner_confirmations_v1 (tree_id, reason_code, descriptor_json, finding_count, created_at) VALUES (?, 'adjudication_timeout', ?, 0, ?) ON CONFLICT(tree_id) DO NOTHING",
            )
            .run(
              input.treeId,
              canonicalizeJson({
                schemaVersion: 1,
                adjudicationAttemptId: interruptedAdjudication.id,
                rejectionCode: "timeout",
              }),
              now(),
            );
          this.database.sqlite
            .query(
              "UPDATE review_tree_adjudication_states_v1 SET state = 'OWNER_CONFIRMATION', lease_token = NULL, lease_expires_at = NULL, updated_at = ? WHERE tree_id = ? AND state = 'ADJUDICATING'",
            )
            .run(now(), input.treeId);
        } else {
          this.database.sqlite
            .query(
              "UPDATE review_tree_adjudication_states_v1 SET state = 'ADJUDICATION_READY', updated_at = ? WHERE tree_id = ? AND state = 'ADJUDICATING'",
            )
            .run(now(), input.treeId);
        }
        this.appendAudit(tree.repository_id, "review.tree.adjudication.timeout", interruptedAdjudication.id, {
          launchId: input.launchId,
          exhausted,
        });
      }
      const pending = laneAllocationAllowed
        ? this.database.sqlite
            .query<
              { id: string; attempt: number; max_attempts: number; terminal_status: LaneArtifactStatusV2 | null },
              [string, number]
            >(
              "SELECT id, attempt, max_attempts, terminal_status FROM review_lane_attempts_v2 WHERE tree_id = ? AND lease_epoch = ? AND state IN ('ALLOCATED','BOUND','RUNNING','TERMINAL')",
            )
            .all(input.treeId, input.leaseEpoch)
        : [];
      for (const row of pending) {
        const nextState = row.attempt >= row.max_attempts ? "EXHAUSTED" : "RETRYABLE";
        const failureClass = row.terminal_status === "COMPLETE" ? "artifact_missing" : "process_lost";
        exhausted ||= nextState === "EXHAUSTED";
        this.database.sqlite
          .query(
            "UPDATE review_lane_attempts_v2 SET state = ?, terminal_status = ?, failure_class = ?, lease_expires_at = NULL, updated_at = ? WHERE id = ? AND state IN ('ALLOCATED','BOUND','RUNNING','TERMINAL') AND lease_epoch = ?",
          )
          .run(nextState, nextState === "EXHAUSTED" ? "FAILED" : null, failureClass, now(), row.id, input.leaseEpoch);
        this.appendAudit(tree.repository_id, `review.tree.child.${failureClass}`, row.id, {
          launchId: input.launchId,
          exhausted: nextState === "EXHAUSTED",
        });
      }
      if (!exhausted && laneAllocationAllowed) {
        exhausted =
          this.database.sqlite
            .query<{ id: string }, [string]>(
              `SELECT attempt.id FROM review_lane_attempts_v2 attempt
             WHERE attempt.tree_id = ? AND attempt.state = 'EXHAUSTED'
               AND NOT EXISTS (SELECT 1 FROM review_lane_artifacts_v2 artifact
                 WHERE artifact.tree_id = attempt.tree_id AND artifact.lane = attempt.lane AND artifact.status = 'COMPLETE')
             LIMIT 1`,
            )
            .get(input.treeId) !== null;
      }
      this.database.sqlite
        .query(
          "UPDATE review_agent_trees_v2 SET lease_token = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ? AND lease_token = ? AND lease_epoch = ? AND state NOT IN ('COMPLETED','FAILED','CANCELLED')",
        )
        .run(now(), input.treeId, input.leaseToken, input.leaseEpoch);
      this.database.sqlite
        .query(
          "INSERT INTO review_tree_execution_fences_v1 (tree_id, fence, terminal_kind, updated_at) VALUES (?, 1, ?, ?) ON CONFLICT(tree_id) DO UPDATE SET fence = fence + 1, terminal_kind = COALESCE(review_tree_execution_fences_v1.terminal_kind, excluded.terminal_kind), updated_at = excluded.updated_at",
        )
        .run(input.treeId, exhausted ? "failed" : null, now());
      if (exhausted || input.outcome === "owner_confirmation") {
        const code =
          input.outcome === "owner_confirmation" ? "review_owner_confirmation_required" : "process_lost_exhausted";
        this.database.sqlite
          .query(
            "UPDATE review_agent_trees_v2 SET state = 'FAILED', failure_code = ?, lease_token = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ? AND state NOT IN ('COMPLETED','FAILED','CANCELLED')",
          )
          .run(code, now(), input.treeId);
        this.database.sqlite
          .query(
            "UPDATE review_jobs SET state = 'FAILED', finished_at = ?, error = ?, completion_code = ?, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE id = ? AND state = 'RUNNING' AND claim_token = ? AND evidence_epoch = ?",
          )
          .run(now(), code, code, input.ownerJobId, input.ownerClaimToken, input.evidenceEpoch);
        return {
          kind: input.outcome === "owner_confirmation" ? "owner_confirmation" : "failed",
          treeId: input.treeId,
          launchId: input.launchId,
        };
      }
      const repairId = `repair:${sha256Hex(`${input.treeId}:${input.launchId}`)}`;
      this.database.sqlite
        .query(
          "INSERT INTO review_tree_repair_work_v2 (id, tree_id, launch_id, reason, state, resume_launch_id, created_at, updated_at) VALUES (?, ?, ?, 'worker_exit_missing', 'PENDING', ?, ?, ?) ON CONFLICT(tree_id, launch_id) DO NOTHING",
        )
        .run(repairId, input.treeId, input.launchId, randomUUID(), now(), now());
      return { kind: "continuation_assigned", treeId: input.treeId, launchId: input.launchId, repairWorkId: repairId };
    });
  }

  scanStrandedReviewTreesV2(limit: number): readonly ReviewTreeRepairCandidateV2[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1_000) throw new TypeError("repair scan limit is invalid");
    return this.database.transaction(() =>
      this.database.sqlite
        .query<
          { tree_id: string; launch_id: string; reason: ReviewTreeRepairCandidateV2["reason"] },
          [string, string, number]
        >(`SELECT material.tree_id, material.launch_id,
      CASE WHEN receipt.tree_id IS NULL THEN 'worker_exit_missing' ELSE 'lease_expired' END AS reason
      FROM review_tree_launch_materials_v1 material
      LEFT JOIN review_tree_worker_exit_receipts_v1 receipt ON receipt.tree_id = material.tree_id AND receipt.launch_id = material.launch_id
      LEFT JOIN review_agent_trees_v2 tree ON tree.id = material.tree_id
      LEFT JOIN review_tree_job_owners_v1 owner ON owner.tree_id = material.tree_id
      LEFT JOIN review_jobs job ON job.id = owner.job_id
      LEFT JOIN review_tree_repair_work_v2 repair ON repair.tree_id = material.tree_id AND repair.launch_id = material.launch_id
      LEFT JOIN review_tree_superseded_launches_v1 superseded ON superseded.tree_id = material.tree_id AND superseded.launch_id = material.launch_id
      WHERE tree.state NOT IN ('COMPLETED','FAILED','CANCELLED') AND superseded.launch_id IS NULL AND (
        (receipt.tree_id IS NULL AND (repair.state IS NULL OR repair.state <> 'TERMINAL') AND (tree.lease_expires_at IS NULL OR tree.lease_expires_at <= ?))
        OR repair.state IN ('PENDING','CLAIMED','BOUND'))
      ORDER BY CASE WHEN job.state = 'RUNNING' AND job.lease_expires_at > ? THEN 0 ELSE 1 END, material.created_at LIMIT ?`)
        .all(now(), now(), limit)
        .map((row) => ({ treeId: row.tree_id, launchId: row.launch_id, reason: row.reason })),
    );
  }

  quarantineExpiredMateriallessReviewTreesV1(limit = 100): number {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500)
      throw new TypeError("materialless tree quarantine limit is invalid");
    return this.database.transaction(() => {
      const timestamp = now();
      const rows = this.database.sqlite
        .query<{ id: string }, [string, string, number]>(`SELECT tree.id FROM review_agent_trees_v2 tree
        WHERE tree.state NOT IN ('COMPLETED','FAILED','CANCELLED')
          AND NOT EXISTS (SELECT 1 FROM review_tree_launch_materials_v1 material WHERE material.tree_id = tree.id)
          AND (tree.lease_expires_at IS NULL OR tree.lease_expires_at <= ?)
          AND NOT EXISTS (SELECT 1 FROM review_tree_job_owners_v1 owner JOIN review_jobs job ON job.id = owner.job_id
            WHERE owner.tree_id = tree.id AND job.state = 'RUNNING' AND job.lease_expires_at > ?)
        ORDER BY tree.updated_at, tree.id LIMIT ?`)
        .all(timestamp, timestamp, limit);
      for (const row of rows) {
        this.database.sqlite
          .query(`UPDATE review_runs SET state = 'FAILED', finished_at = ?, error = 'legacy_custody_unknown',
          outcome_kind = 'retryable_lane_runtime_failure', outcome_code = 'legacy_custody_unknown', phase = 'admission'
          WHERE state = 'RUNNING' AND EXISTS (SELECT 1 FROM review_tree_job_owners_v1 owner
            WHERE owner.tree_id = ? AND owner.job_id = review_runs.job_id AND owner.claim_token = review_runs.id AND owner.evidence_epoch = review_runs.evidence_epoch)`)
          .run(timestamp, row.id);
        this.database.sqlite
          .query(`UPDATE review_jobs SET state = 'FAILED', finished_at = ?, error = 'legacy_custody_unknown', completion_code = 'legacy_custody_unknown',
          heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE (state = 'QUEUED' OR (state = 'RUNNING' AND lease_expires_at <= ?))
          AND EXISTS (SELECT 1 FROM review_tree_job_owners_v1 owner WHERE owner.tree_id = ? AND owner.job_id = review_jobs.id)`)
          .run(timestamp, timestamp, row.id);
        this.database.sqlite
          .query(
            "UPDATE review_tree_publication_intents_v2 SET state = 'RELEASED', updated_at = ? WHERE tree_id = ? AND state = 'PENDING'",
          )
          .run(timestamp, row.id);
        this.database.sqlite
          .query(
            "UPDATE review_tree_adjudication_states_v1 SET state = 'FAILED', lease_token = NULL, lease_expires_at = NULL, updated_at = ? WHERE tree_id = ? AND state NOT IN ('COMPLETED','FAILED','CANCELLED','OWNER_CONFIRMATION')",
          )
          .run(timestamp, row.id);
        const changed = this.database.sqlite
          .query(`UPDATE review_agent_trees_v2 SET state = 'FAILED', failure_code = 'legacy_custody_unknown',
          publication_intent_id = NULL, accepted_synthesis_digest = NULL,
          master_session_id = COALESCE(master_session_id, 'legacy-custody-unknown'),
          state_path = COALESCE(state_path, '/legacy-custody-unknown/' || id),
          lease_token = NULL, lease_expires_at = NULL, updated_at = ?
          WHERE id = ? AND state NOT IN ('COMPLETED','FAILED','CANCELLED')
            AND NOT EXISTS (SELECT 1 FROM review_tree_launch_materials_v1 material WHERE material.tree_id = review_agent_trees_v2.id)`)
          .run(timestamp, row.id);
        if (changed.changes === 1)
          this.appendAudit(null, "review.tree.materialless.quarantined", row.id, { code: "legacy_custody_unknown" });
      }
      return rows.length;
    });
  }

  claimReviewTreeRepairWorkV2(input: ReviewTreeRepairClaimInputV2): ReviewTreeRepairWorkV2 | undefined {
    const leaseMs = input.leaseMs ?? DEFAULT_LEASE_MS;
    if (!Number.isSafeInteger(leaseMs) || leaseMs < 1) throw new TypeError("repair lease is invalid");
    return this.database.transaction(() => {
      const timestamp = now();
      const claimToken = randomUUID();
      const authority = this.database.sqlite
        .query<{ state: ReviewAgentTreeV2["state"]; superseded: number }, [string, string]>(`SELECT tree.state,
        EXISTS(SELECT 1 FROM review_tree_superseded_launches_v1 superseded WHERE superseded.tree_id = tree.id AND superseded.launch_id = ?) AS superseded
        FROM review_agent_trees_v2 tree WHERE tree.id = ?`)
        .get(input.launchId, input.treeId);
      if (
        authority == null ||
        authority.superseded === 1 ||
        authority.state === "COMPLETED" ||
        authority.state === "FAILED" ||
        authority.state === "CANCELLED"
      )
        return undefined;
      const existing = this.database.sqlite
        .query<
          {
            id: string;
            state: "PENDING" | "CLAIMED" | "BOUND" | "TERMINAL";
            claim_token: string | null;
            claim_epoch: number;
            worker_id: string | null;
            resume_launch_id: string | null;
            lease_expires_at: string | null;
          },
          [string, string]
        >(
          "SELECT id, state, claim_token, claim_epoch, worker_id, resume_launch_id, lease_expires_at FROM review_tree_repair_work_v2 WHERE tree_id = ? AND launch_id = ?",
        )
        .get(input.treeId, input.launchId);
      if (existing == null) {
        const material = this.database.sqlite
          .query<{ tree_id: string }, [string, string]>(
            "SELECT tree_id FROM review_tree_launch_materials_v1 WHERE tree_id = ? AND launch_id = ?",
          )
          .get(input.treeId, input.launchId);
        if (material == null) return undefined;
        const id = randomUUID();
        const resumeLaunchId = randomUUID();
        this.database.sqlite
          .query(
            "INSERT INTO review_tree_repair_work_v2 (id, tree_id, launch_id, reason, state, resume_launch_id, claim_token, claim_epoch, worker_id, lease_expires_at, created_at, updated_at) VALUES (?, ?, ?, 'worker_exit_missing', 'CLAIMED', ?, ?, 1, ?, ?, ?, ?)",
          )
          .run(
            id,
            input.treeId,
            input.launchId,
            resumeLaunchId,
            claimToken,
            input.workerId,
            leaseExpiry(leaseMs),
            timestamp,
            timestamp,
          );
        return {
          id,
          treeId: input.treeId,
          launchId: input.launchId,
          resumeLaunchId,
          claimToken,
          claimEpoch: 1,
          state: "CLAIMED",
        };
      }
      if (existing.state === "TERMINAL") return undefined;
      if (
        existing.state === "CLAIMED" &&
        existing.worker_id === input.workerId &&
        existing.lease_expires_at !== null &&
        existing.lease_expires_at > timestamp
      )
        return {
          id: existing.id,
          treeId: input.treeId,
          launchId: input.launchId,
          resumeLaunchId: existing.resume_launch_id ?? "",
          claimToken: existing.claim_token ?? "",
          claimEpoch: existing.claim_epoch,
          state: "CLAIMED",
        };
      if (
        (existing.state === "CLAIMED" || existing.state === "BOUND") &&
        existing.claim_epoch >= 4 &&
        (existing.lease_expires_at === null || existing.lease_expires_at <= timestamp)
      ) {
        this.database.sqlite
          .query(
            "UPDATE review_tree_repair_work_v2 SET state = 'TERMINAL', lease_expires_at = NULL, updated_at = ? WHERE id = ? AND state IN ('CLAIMED','BOUND')",
          )
          .run(timestamp, existing.id);
        this.database.sqlite
          .query(
            "UPDATE review_agent_trees_v2 SET state = 'FAILED', failure_code = 'review_owner_confirmation_required', lease_token = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ? AND state NOT IN ('COMPLETED','FAILED','CANCELLED')",
          )
          .run(timestamp, input.treeId);
        this.terminalizeOwnerJobForTreeV1(input.treeId, timestamp);
        this.appendAudit(null, "review.tree.repair.exhausted", input.treeId, {
          launchId: input.launchId,
          claimEpoch: existing.claim_epoch,
        });
        return undefined;
      }
      let resumeLaunchId = existing.resume_launch_id ?? "";
      if (existing.state === "BOUND") {
        const bound = this.database.sqlite
          .query<{ lease_token: string | null; lease_epoch: number | null }, [string, string]>(
            "SELECT lease_token, lease_epoch FROM review_tree_repair_work_v2 WHERE id = ? AND state = 'BOUND' AND (lease_expires_at IS NULL OR lease_expires_at <= ?)",
          )
          .get(existing.id, timestamp);
        if (bound == null) return undefined;
        if (bound.lease_token === null || bound.lease_epoch === null)
          throw new Error("expired bound repair lacks exact lease authority");
        const liveAttempts = this.database.sqlite
          .query<{ id: string; attempt: number; max_attempts: number }, [string, number]>(
            "SELECT id, attempt, max_attempts FROM review_lane_attempts_v2 WHERE tree_id = ? AND lease_epoch = ? AND state IN ('ALLOCATED','BOUND','RUNNING','TERMINAL')",
          )
          .all(input.treeId, bound.lease_epoch);
        for (const attempt of liveAttempts) {
          const nextState = attempt.attempt >= attempt.max_attempts ? "EXHAUSTED" : "RETRYABLE";
          this.database.sqlite
            .query(
              "UPDATE review_lane_attempts_v2 SET state = ?, terminal_status = ?, failure_class = 'process_lost', child_session_id = NULL, task_id = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ? AND lease_epoch = ? AND state IN ('ALLOCATED','BOUND','RUNNING','TERMINAL')",
            )
            .run(nextState, nextState === "EXHAUSTED" ? "FAILED" : null, timestamp, attempt.id, bound.lease_epoch);
        }
        this.database.sqlite
          .query(
            "UPDATE review_agent_trees_v2 SET lease_token = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ? AND lease_token = ? AND lease_epoch = ?",
          )
          .run(timestamp, input.treeId, bound.lease_token, bound.lease_epoch);
        if (resumeLaunchId.length > 0)
          this.database.sqlite
            .query(
              "INSERT INTO review_tree_superseded_launches_v1 (tree_id, launch_id, repair_work_id, superseded_at) SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM review_tree_launch_materials_v1 WHERE tree_id = ? AND launch_id = ?) ON CONFLICT(tree_id, launch_id) DO NOTHING",
            )
            .run(input.treeId, resumeLaunchId, existing.id, timestamp, input.treeId, resumeLaunchId);
        resumeLaunchId = randomUUID();
      }
      const changed = this.database.sqlite
        .query(
          "UPDATE review_tree_repair_work_v2 SET state = 'CLAIMED', resume_launch_id = ?, claim_token = ?, claim_epoch = claim_epoch + 1, worker_id = ?, lease_expires_at = ?, master_session_id = NULL, lease_token = NULL, lease_epoch = NULL, updated_at = ? WHERE id = ? AND state IN ('PENDING','CLAIMED','BOUND') AND (lease_expires_at IS NULL OR lease_expires_at <= ?)",
        )
        .run(resumeLaunchId, claimToken, input.workerId, leaseExpiry(leaseMs), timestamp, existing.id, timestamp);
      if (changed.changes !== 1) return undefined;
      return {
        id: existing.id,
        treeId: input.treeId,
        launchId: input.launchId,
        resumeLaunchId,
        claimToken,
        claimEpoch: existing.claim_epoch + 1,
        state: "CLAIMED",
      };
    });
  }

  renewReviewTreeRepairWorkClaimV2(repairWorkId: string, claimToken: string, leaseMs = DEFAULT_LEASE_MS): boolean {
    if (!Number.isSafeInteger(leaseMs) || leaseMs < 1) throw new TypeError("repair lease is invalid");
    return this.database.transaction(() => {
      const timestamp = now();
      return (
        this.database.sqlite
          .query(
            "UPDATE review_tree_repair_work_v2 SET lease_expires_at = ?, updated_at = ? WHERE id = ? AND state = 'CLAIMED' AND claim_token = ? AND lease_expires_at > ?",
          )
          .run(leaseExpiry(leaseMs), timestamp, repairWorkId, claimToken, timestamp).changes === 1
      );
    });
  }

  bindReviewTreeRepairLaunchV2(input: ReviewTreeRepairBindInputV2): ReviewTreeRepairLaunchV2 {
    return this.database.transaction(() => {
      const timestamp = now();
      const work = this.database.sqlite
        .query<{ tree_id: string; launch_id: string }, [string]>(
          "SELECT tree_id, launch_id FROM review_tree_repair_work_v2 WHERE id = ?",
        )
        .get(input.repairWorkId);
      if (work == null) throw new Error("repair work does not exist");
      const tree = this.database.sqlite
        .query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE id = ?")
        .get(work.tree_id);
      if (tree == null) throw new Error("repair tree does not exist");
      const custodyReceipt = this.readReviewTreeStateCustodyReceiptV1(tree.id, work.launch_id);
      if (custodyReceipt === undefined) throw new Error("repair launch lacks immutable state custody receipt");
      if (
        tree.master_session_id !== custodyReceipt.masterSessionId ||
        input.masterSessionId !== custodyReceipt.masterSessionId
      )
        throw new Error("repair launch cannot replace authenticated SDK session");
      this.assertReviewTreeMasterContinuationV2(tree);
      if (this.readReviewTreeOwnerContinuationAuthorityV1(tree.id) === undefined)
        throw new Error("repair launch lacks exact live owner continuation authority");
      if (!input.masterSessionId || !input.leaseToken || input.leaseEpoch !== tree.lease_epoch + 1)
        throw new Error("repair launch successor authority is invalid");
      const claimed = this.database.sqlite
        .query(
          "UPDATE review_tree_repair_work_v2 SET state = 'BOUND', master_session_id = ?, lease_token = ?, lease_epoch = ?, lease_expires_at = ?, updated_at = ? WHERE id = ? AND state = 'CLAIMED' AND claim_token = ? AND lease_expires_at > ?",
        )
        .run(
          input.masterSessionId,
          input.leaseToken,
          input.leaseEpoch,
          leaseExpiry(DEFAULT_LEASE_MS),
          timestamp,
          input.repairWorkId,
          input.claimToken,
          timestamp,
        );
      if (claimed.changes !== 1) throw new Error("repair launch bind CAS failed");
      const rotated = this.database.sqlite
        .query(
          "UPDATE review_agent_trees_v2 SET master_session_id = ?, lease_token = ?, lease_epoch = ?, lease_expires_at = ?, updated_at = ? WHERE id = ? AND state IN ('RUNNING','ADJUDICATION_READY','ADJUDICATING','ADJUDICATED','SYNTHESIS_READY','SYNTHESIZING','FINALIZING') AND lease_epoch = ? AND (lease_token IS NULL OR lease_expires_at <= ?)",
        )
        .run(
          input.masterSessionId,
          input.leaseToken,
          input.leaseEpoch,
          leaseExpiry(DEFAULT_LEASE_MS),
          timestamp,
          tree.id,
          tree.lease_epoch,
          timestamp,
        );
      if (rotated.changes !== 1) throw new Error("repair launch tree authority rotation CAS failed");
      this.database.sqlite
        .query(
          "UPDATE review_tree_adjudication_states_v1 SET lease_token = ?, lease_epoch = ?, lease_expires_at = ?, updated_at = ? WHERE tree_id = ? AND state NOT IN ('COMPLETED','OWNER_CONFIRMATION','FAILED','CANCELLED')",
        )
        .run(input.leaseToken, input.leaseEpoch, leaseExpiry(DEFAULT_LEASE_MS), now(), tree.id);
      const ownerRenewed = this.database.sqlite
        .query(`UPDATE review_jobs SET heartbeat_at = ?, lease_expires_at = ? WHERE state = 'RUNNING' AND EXISTS (
        SELECT 1 FROM review_tree_job_owners_v1 owners WHERE owners.tree_id = ? AND owners.job_id = review_jobs.id AND owners.claim_token = review_jobs.claim_token AND owners.evidence_epoch = review_jobs.evidence_epoch
      )`)
        .run(now(), leaseExpiry(DEFAULT_LEASE_MS), tree.id);
      if (ownerRenewed.changes !== 1) throw new Error("repair launch owner claim renewal failed");
      const rotatedTree = this.database.sqlite
        .query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE id = ?")
        .get(tree.id);
      if (rotatedTree == null) throw new Error("repair tree disappeared after authority rotation");
      let laneAllocationAllowed = true;
      try {
        this.assertReviewTreePreFenceAllocationV2(tree);
      } catch {
        laneAllocationAllowed = false;
      }
      const retryable = laneAllocationAllowed
        ? this.database.sqlite
            .query<ReviewTreeAttemptRowV2, [string]>(
              "SELECT attempts.*, trees.snapshot_digest FROM review_lane_attempts_v2 attempts JOIN review_agent_trees_v2 trees ON trees.id = attempts.tree_id WHERE attempts.tree_id = ? AND attempts.state = 'RETRYABLE' AND attempts.attempt = (SELECT MAX(latest.attempt) FROM review_lane_attempts_v2 latest WHERE latest.tree_id = attempts.tree_id AND latest.lane = attempts.lane) ORDER BY attempts.lane",
            )
            .all(tree.id)
        : [];
      for (const prior of retryable) {
        const failureClass = prior.failure_class ?? "process_lost";
        const successor = this.allocateReviewTreeAttemptV2(
          rotatedTree,
          prior.lane,
          prior.attempt + 1,
          prior.max_attempts,
          DEFAULT_LEASE_MS,
        );
        const permitId = `repair:${sha256Hex(`${tree.id}:${prior.id}:${input.repairWorkId}`)}`;
        this.database.sqlite
          .query(
            "INSERT INTO review_tree_retry_permits_v2 (id, tree_id, lane, prior_attempt_id, prior_artifact_digest, failure_class, descriptor_json, descriptor_digest, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING",
          )
          .run(
            permitId,
            tree.id,
            prior.lane,
            prior.id,
            prior.artifact_digest ?? sha256Hex(`${prior.id}:${failureClass}`),
            failureClass,
            canonicalizeJson(successor.descriptor as unknown as JsonValue),
            successor.descriptor.descriptorDigest,
            now(),
          );
      }
      const row = this.database.sqlite
        .query<{ tree_id: string; launch_id: string; resume_launch_id: string | null; claim_epoch: number }, [string]>(
          "SELECT tree_id, launch_id, resume_launch_id, claim_epoch FROM review_tree_repair_work_v2 WHERE id = ?",
        )
        .get(input.repairWorkId);
      if (row == null) throw new Error("repair work disappeared");
      return {
        id: input.repairWorkId,
        treeId: row.tree_id,
        launchId: row.launch_id,
        resumeLaunchId: row.resume_launch_id ?? "",
        claimToken: input.claimToken,
        claimEpoch: row.claim_epoch,
        state: "BOUND",
        masterSessionId: input.masterSessionId,
        leaseToken: input.leaseToken,
        leaseEpoch: input.leaseEpoch,
      };
    });
  }

  terminalizeReviewTreeRepairMaterialFailureV2(input: {
    readonly repairWorkId: string;
    readonly claimToken: string;
    readonly detailDigest: string;
  }): ReviewTreeWorkerExitReconciliationV2 {
    const detailDigest = assertSha256(input.detailDigest, "repair material failure digest");
    return this.database.transaction(() => {
      const timestamp = now();
      const row = this.database.sqlite
        .query<{ tree_id: string; launch_id: string }, [string, string, string]>(
          "SELECT tree_id, launch_id FROM review_tree_repair_work_v2 WHERE id = ? AND state IN ('CLAIMED','BOUND') AND claim_token = ? AND lease_expires_at > ?",
        )
        .get(input.repairWorkId, input.claimToken, timestamp);
      if (row == null) throw new Error("repair material terminalization is stale");
      const terminalized = this.database.sqlite
        .query(
          "UPDATE review_tree_repair_work_v2 SET state = 'TERMINAL', updated_at = ? WHERE id = ? AND claim_token = ? AND state IN ('CLAIMED','BOUND') AND lease_expires_at > ?",
        )
        .run(timestamp, input.repairWorkId, input.claimToken, timestamp);
      if (terminalized.changes !== 1) throw new Error("repair material terminalization lost its live claim");
      this.database.sqlite
        .query(
          "INSERT INTO review_tree_execution_fences_v1 (tree_id, fence, terminal_kind, updated_at) VALUES (?, 1, 'owner_confirmation', ?) ON CONFLICT(tree_id) DO UPDATE SET fence = fence + 1, terminal_kind = COALESCE(review_tree_execution_fences_v1.terminal_kind, 'owner_confirmation'), updated_at = excluded.updated_at",
        )
        .run(row.tree_id, timestamp);
      this.database.sqlite
        .query(
          "UPDATE review_agent_trees_v2 SET state = 'FAILED', failure_code = 'review_owner_confirmation_required', lease_token = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ? AND state NOT IN ('COMPLETED','FAILED','CANCELLED')",
        )
        .run(timestamp, row.tree_id);
      this.terminalizeOwnerJobForTreeV1(row.tree_id, timestamp);
      this.appendAudit(null, "review.tree.repair.material_failed", row.tree_id, {
        launchId: row.launch_id,
        detailDigest,
        custody: "legacy_custody_unknown",
      });
      return {
        kind: "owner_confirmation",
        treeId: row.tree_id,
        launchId: row.launch_id,
        repairWorkId: input.repairWorkId,
      };
    });
  }

  /**
   * Allocates one independent lane or wrap-up binding under the exact tree
   * lease.  The binding id is deterministic for replay; SDK session and lease
   * tokens are fresh only on first allocation.
   */
  admitReviewTree(input: ReviewAgentTreeAdmissionV2): ReviewAgentTreeV2 {
    const tree = this.admitReviewAgentTreeV2(input);
    this.database.sqlite
      .query(
        "INSERT INTO review_independent_trees_v1 (tree_id, state, created_at, updated_at) VALUES (?, 'ADMITTED', ?, ?) ON CONFLICT(tree_id) DO NOTHING",
      )
      .run(tree.id, now(), now());
    return tree;
  }

  getIndependentReviewTreeState(treeId: string): ReviewTreeState | undefined {
    const row = this.database.sqlite
      .query<{ state: ReviewTreeState }, [string]>("SELECT state FROM review_independent_trees_v1 WHERE tree_id = ?")
      .get(treeId);
    return row?.state;
  }

  getReviewTree(treeId: string): ReviewTree | undefined {
    const row = this.database.sqlite
      .query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE id = ?")
      .get(treeId);
    if (row === null || row === undefined) return undefined;
    const independentState = this.getIndependentReviewTreeState(treeId);
    return { ...mapReviewTreeV2(row), ...(independentState === undefined ? {} : { independentState }) };
  }

  transitionIndependentReviewTree(input: {
    readonly treeId: string;
    readonly treeLeaseToken: string;
    readonly treeLeaseEpoch: number;
    readonly from: ReviewTreeState;
    readonly to: ReviewTreeState;
  }): ReviewTreeState {
    if (!REVIEW_TREE_STATES.includes(input.from) || !REVIEW_TREE_STATES.includes(input.to))
      throw new TypeError("independent review tree state is invalid");
    const allowed: Readonly<Record<ReviewTreeState, readonly ReviewTreeState[]>> = {
      ADMITTED: ["SNAPSHOT_READY", "FAILED", "CANCELLED", "OWNER_CONFIRMATION"],
      SNAPSHOT_READY: ["REVIEWING", "FAILED", "CANCELLED", "OWNER_CONFIRMATION"],
      REVIEWING: ["WRAPUP_READY", "PUBLICATION_READY", "FAILED", "CANCELLED", "OWNER_CONFIRMATION"],
      WRAPUP_READY: ["PUBLICATION_READY", "FAILED", "CANCELLED", "OWNER_CONFIRMATION"],
      PUBLICATION_READY: ["PUBLISHED", "FAILED", "CANCELLED", "OWNER_CONFIRMATION"],
      PUBLISHED: [],
      FAILED: [],
      CANCELLED: [],
      OWNER_CONFIRMATION: [],
    };
    if (input.from !== input.to && !allowed[input.from].includes(input.to))
      throw new Error("independent review tree transition is not allowed");
    return this.database.transaction(() => {
      const tree = this.database.sqlite
        .query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE id = ?")
        .get(input.treeId);
      if (tree === null || tree === undefined) throw new Error("review tree does not exist");
      this.assertIndependentTreeLease(tree, input.treeLeaseToken, input.treeLeaseEpoch);
      const changed = this.database.sqlite
        .query("UPDATE review_independent_trees_v1 SET state = ?, updated_at = ? WHERE tree_id = ? AND state = ?")
        .run(input.to, now(), input.treeId, input.from);
      if (changed.changes !== 1) throw new Error("independent review tree transition CAS failed");
      return input.to;
    });
  }

  allocateReviewSessionBinding(input: ReviewSessionBindingRequest): ReviewSessionBinding {
    const role = input.role;
    if (!REVIEW_SESSION_BINDING_ROLES.includes(role)) throw new TypeError("review session binding role is invalid");
    const lane = input.lane;
    const phase = input.phase;
    if (
      (role === "LANE" && (lane === undefined || phase !== undefined)) ||
      (role === "WRAPUP" && (lane !== undefined || phase === undefined))
    )
      throw new TypeError("review session lane/phase discriminator is invalid");
    if (lane !== undefined) assertReviewTreeLaneV2(lane);
    if (phase !== undefined && !REVIEW_WRAP_UP_PHASES.includes(phase))
      throw new TypeError("review wrap-up phase is invalid");
    const attempt = input.attempt ?? 1;
    if (
      !Number.isSafeInteger(attempt) ||
      attempt < 1 ||
      attempt > (role === "WRAPUP" ? REVIEW_WRAP_UP_MAX_ATTEMPTS : REVIEW_TREE_LANE_MAX_ATTEMPTS_V2)
    )
      throw new TypeError("review session attempt is out of range");
    const repositoryId = boundedTreeText(input.repositoryId, "review session repository id", 256);
    const treeId = boundedTreeText(input.treeId, "review session tree id", 256);
    const headSha = boundedTreeText(input.headSha.toLowerCase(), "review session head sha", 64);
    const baseSha = boundedTreeText(input.baseSha.toLowerCase(), "review session base sha", 64);
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(headSha) || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(baseSha))
      throw new TypeError("review session head/base SHA is invalid");
    if (!Number.isSafeInteger(input.pullRequestNumber) || input.pullRequestNumber < 1)
      throw new TypeError("review session pull request number is invalid");
    const snapshotDigest = assertSha256(input.snapshotDigest, "review session snapshot digest");
    const statePathDigest = assertSha256(input.statePathDigest, "review session state path digest");
    const promptDigest = assertSha256(input.promptDigest, "review session prompt digest");
    const engineBindingDigest = assertSha256(input.engineBindingDigest, "review session engine binding digest");
    const inputSetDigest = assertSha256(input.inputSetDigest, "review session input set digest");
    if (!Number.isSafeInteger(input.treeLeaseEpoch) || input.treeLeaseEpoch < 0 || input.treeLeaseToken.length === 0)
      throw new TypeError("review tree lease authority is invalid");
    const leaseMs = independentLeaseMs(input.leaseMs);
    return this.database.transaction(() => {
      const tree = this.database.sqlite
        .query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE id = ?")
        .get(treeId);
      if (tree === null || tree === undefined) throw new Error("review tree does not exist");
      this.assertIndependentTreeLease(tree, input.treeLeaseToken, input.treeLeaseEpoch);
      this.database.sqlite
        .query(
          "INSERT INTO review_independent_trees_v1 (tree_id, state, created_at, updated_at) VALUES (?, 'ADMITTED', ?, ?) ON CONFLICT(tree_id) DO NOTHING",
        )
        .run(treeId, now(), now());
      if (
        tree.repository_id !== repositoryId ||
        tree.pull_request_number !== input.pullRequestNumber ||
        tree.head_sha !== headSha ||
        tree.base_sha !== baseSha ||
        tree.snapshot_digest !== snapshotDigest
      )
        throw new Error("review session binding identity does not match tree custody");
      if (role === "WRAPUP" && phase === "NORMALIZE") {
        const summary =
          this.database.sqlite
            .query<{ count: number }, [string]>(
              "SELECT COUNT(*) AS count FROM review_wrapup_artifacts_v1 WHERE tree_id = ? AND phase = 'SUMMARY'",
            )
            .get(treeId)?.count ?? 0;
        const lanes =
          this.database.sqlite
            .query<{ count: number }, [string]>(
              "SELECT COUNT(*) AS count FROM review_lane_documents_v1 WHERE tree_id = ?",
            )
            .get(treeId)?.count ?? 0;
        if (summary !== 1 || lanes !== REVIEW_TREE_LANES_V2.length)
          throw new Error("NORMALIZE requires an accepted SUMMARY and five COMPLETE lane documents");
      }
      if (attempt > 1) {
        const prior =
          role === "WRAPUP"
            ? this.database.sqlite
                .query<{ input_set_digest: string }, [string, string, number]>(
                  "SELECT input_set_digest FROM review_wrapup_attempts_v1 WHERE tree_id = ? AND phase = ? AND attempt = ?",
                )
                .get(treeId, phase!, attempt - 1)
            : this.database.sqlite
                .query<{ input_set_digest: string }, [string, string, number]>(
                  "SELECT input_set_digest FROM review_session_bindings_v1 WHERE tree_id = ? AND lane = ? AND attempt = ?",
                )
                .get(treeId, lane!, attempt - 1);
        if (prior !== null && prior !== undefined && prior.input_set_digest !== inputSetDigest)
          throw new Error("retry must reuse the accepted input set digest");
      }
      const discriminator = role === "LANE" ? lane! : phase!;
      const sessionBindingId = `review-session:${sha256Hex(`${treeId}:${role}:${discriminator}:${attempt}`)}`;
      const existing = this.database.sqlite
        .query<IndependentBindingRow, [string]>("SELECT * FROM review_session_bindings_v1 WHERE session_binding_id = ?")
        .get(sessionBindingId);
      if (existing !== null && existing !== undefined) {
        if (
          existing.tree_id !== treeId ||
          existing.role !== role ||
          existing.lane !== (lane ?? null) ||
          existing.phase !== (phase ?? null) ||
          existing.attempt !== attempt ||
          existing.repository_id !== repositoryId ||
          existing.pull_request_number !== input.pullRequestNumber ||
          existing.head_sha !== headSha ||
          existing.base_sha !== baseSha ||
          existing.snapshot_digest !== snapshotDigest ||
          existing.state_path_digest !== statePathDigest ||
          existing.prompt_digest !== promptDigest ||
          existing.engine_binding_digest !== engineBindingDigest ||
          existing.input_set_digest !== inputSetDigest
        )
          throw new ReviewArtifactConflictError(sessionBindingId);
        // The database stores only a hash of the binding token.  A replaying
        // caller must retain the original token; never substitute the tree
        // lease token as a different authority.
        return mapIndependentBinding(existing);
      }
      const timestamp = now();
      const leaseToken = randomUUID();
      const attemptId = input.attemptId ?? `attempt:${sessionBindingId}`;
      const sdkSessionId = input.sdkSessionId ?? `sdk:${randomUUID()}`;
      if (
        !boundedTreeText(attemptId, "review session attempt id", 256) ||
        !boundedTreeText(sdkSessionId, "review SDK session id", 256)
      )
        throw new TypeError("review session identity is invalid");
      this.database.sqlite
        .query(`INSERT INTO review_session_bindings_v1
        (session_binding_id, tree_id, repository_id, pull_request_number, head_sha, base_sha, snapshot_digest, role, lane, phase, attempt, attempt_id, sdk_session_id, state_path_digest, prompt_digest, engine_binding_digest, input_set_digest, lease_token_hash, lease_epoch, lease_expires_at, state, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ALLOCATED', ?, ?)`)
        .run(
          sessionBindingId,
          treeId,
          repositoryId,
          input.pullRequestNumber,
          headSha,
          baseSha,
          snapshotDigest,
          role,
          lane ?? null,
          phase ?? null,
          attempt,
          attemptId,
          sdkSessionId,
          statePathDigest,
          promptDigest,
          engineBindingDigest,
          inputSetDigest,
          sha256Hex(leaseToken),
          input.treeLeaseEpoch,
          leaseExpiry(leaseMs),
          timestamp,
          timestamp,
        );
      if (role === "WRAPUP") {
        this.database.sqlite
          .query(`INSERT INTO review_wrapup_attempts_v1
          (id, tree_id, phase, attempt, session_binding_id, checkpoint_key, input_set_digest, prompt_digest, engine_binding_digest, lease_token_hash, lease_epoch, lease_expires_at, state, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ALLOCATED', ?, ?)`)
          .run(
            attemptId,
            treeId,
            phase!,
            attempt,
            sessionBindingId,
            `checkpoint:${sessionBindingId}`,
            inputSetDigest,
            promptDigest,
            engineBindingDigest,
            sha256Hex(leaseToken),
            input.treeLeaseEpoch,
            leaseExpiry(leaseMs),
            timestamp,
            timestamp,
          );
      }
      const row = this.database.sqlite
        .query<IndependentBindingRow, [string]>("SELECT * FROM review_session_bindings_v1 WHERE session_binding_id = ?")
        .get(sessionBindingId);
      if (row === null || row === undefined) throw new Error("review session binding did not persist");
      this.appendAudit(repositoryId, "review.independent.binding_allocated", sessionBindingId, {
        treeId,
        role,
        ...(lane === undefined ? { phase: phase! } : { lane }),
        attempt,
      });
      return mapIndependentBinding(row, leaseToken);
    });
  }

  allocateLaneSession(
    input: Omit<ReviewSessionBindingRequest, "role" | "phase"> & { readonly lane: ReviewTreeLaneV2 },
  ): ReviewSessionBinding {
    return this.allocateReviewSessionBinding({ ...input, role: "LANE" });
  }

  allocateWrapUpAttempt(input: ReviewWrapUpAttemptRequest): ReviewSessionBinding {
    return this.allocateReviewSessionBinding({ ...input, role: "WRAPUP" });
  }

  getReviewSessionBinding(sessionBindingId: string): ReviewSessionBinding | undefined {
    const row = this.database.sqlite
      .query<IndependentBindingRow, [string]>("SELECT * FROM review_session_bindings_v1 WHERE session_binding_id = ?")
      .get(sessionBindingId);
    return row === null || row === undefined ? undefined : mapIndependentBinding(row);
  }

  /** Binds and starts a session with two independent CAS transitions. */
  bindReviewSessionBinding(input: ReviewSessionBindingAuthority): ReviewSessionBinding {
    return this.database.transaction(() => {
      const row = this.independentBindingAuthority(input);
      if (row.state === "RUNNING" || row.state === "BOUND") return mapIndependentBinding(row, input.leaseToken);
      if (row.state !== "ALLOCATED") throw new Error("review session binding is not allocatable");
      const changed = this.database.sqlite
        .query(
          "UPDATE review_session_bindings_v1 SET state = 'BOUND', updated_at = ? WHERE session_binding_id = ? AND state = 'ALLOCATED' AND lease_token_hash = ? AND lease_epoch = ?",
        )
        .run(now(), input.sessionBindingId, sha256Hex(input.leaseToken), input.leaseEpoch);
      if (changed.changes !== 1) throw new Error("review session binding bind CAS failed");
      const bound = this.database.sqlite
        .query<IndependentBindingRow, [string]>("SELECT * FROM review_session_bindings_v1 WHERE session_binding_id = ?")
        .get(input.sessionBindingId);
      if (bound === null || bound === undefined) throw new Error("review session binding disappeared after bind");
      return mapIndependentBinding(bound, input.leaseToken);
    });
  }

  runReviewSessionBinding(input: ReviewSessionBindingAuthority): ReviewSessionBinding {
    return this.database.transaction(() => {
      const row = this.independentBindingAuthority(input);
      if (row.state === "RUNNING") return mapIndependentBinding(row, input.leaseToken);
      if (row.state !== "BOUND") throw new Error("review session binding is not runnable");
      const changed = this.database.sqlite
        .query(
          "UPDATE review_session_bindings_v1 SET state = 'RUNNING', updated_at = ? WHERE session_binding_id = ? AND state = 'BOUND' AND lease_token_hash = ? AND lease_epoch = ? AND lease_expires_at > ?",
        )
        .run(now(), input.sessionBindingId, sha256Hex(input.leaseToken), input.leaseEpoch, now());
      if (changed.changes !== 1) throw new Error("review session binding run CAS failed");
      const running = this.database.sqlite
        .query<IndependentBindingRow, [string]>("SELECT * FROM review_session_bindings_v1 WHERE session_binding_id = ?")
        .get(input.sessionBindingId);
      if (running === null || running === undefined) throw new Error("review session binding disappeared after run");
      return mapIndependentBinding(running, input.leaseToken);
    });
  }

  startReviewSessionBinding(input: ReviewSessionBindingAuthority): ReviewSessionBinding {
    const bound = this.bindReviewSessionBinding(input);
    return this.runReviewSessionBinding({ ...input, leaseEpoch: bound.leaseEpoch });
  }

  checkpointLaneReviewDocument(input: ReviewLaneCheckpointInput): ReviewSessionBinding {
    const document = decodeLaneReviewDocument(encodeLaneReviewDocument(input.document));
    const digest = laneReviewDocumentDigest(document);
    if (input.artifactDigest !== undefined && input.artifactDigest.toLowerCase() !== digest)
      throw new ReviewArtifactConflictError(input.artifactDigest);
    if (document.status !== "COMPLETE") throw new TypeError("only COMPLETE lane documents may be checkpointed");
    return this.database.transaction(() => {
      const row = this.independentBindingAuthority(input);
      if (
        row.role !== "LANE" ||
        row.lane !== document.lane ||
        row.attempt_id !== document.attemptId ||
        row.tree_id !== document.treeId ||
        row.repository_id !== document.repositoryId ||
        row.pull_request_number !== document.pullRequestNumber ||
        row.head_sha !== document.headSha.toLowerCase() ||
        row.base_sha !== document.baseSha.toLowerCase() ||
        row.snapshot_digest !== document.snapshotDigest ||
        row.prompt_digest !== document.promptDigest ||
        row.engine_binding_digest !== document.engineBindingDigest ||
        row.input_set_digest !== document.inputSetDigest
      )
        throw new Error("lane document identity does not match session binding");
      const fileReceipt = this.database.sqlite
        .query<{ artifact_kind: string }, [string, string, string]>(
          "SELECT artifact_kind FROM review_artifact_file_receipts_v1 WHERE artifact_digest = ? AND tree_id = ? AND repository_id = ?",
        )
        .get(digest, document.treeId, document.repositoryId);
      if (fileReceipt?.artifact_kind !== "LANE")
        throw new Error("lane document immutable file receipt is unavailable or mismatched");
      const receiptLedger = this.database.sqlite
        .query<{ ledger_digest: string; ledger_json: string }, [string, string, number]>(
          "SELECT ledger_digest, ledger_json FROM review_tree_receipt_ledgers_v1 WHERE tree_id = ? AND lane = ? AND attempt = ?",
        )
        .get(document.treeId, document.lane, row.attempt);
      if (
        receiptLedger === null ||
        receiptLedger === undefined ||
        receiptLedger.ledger_digest !== document.receiptLedgerDigest
      )
        throw new Error("lane document receipt ledger is unavailable or mismatched");
      const ledger = JSON.parse(receiptLedger.ledger_json) as JsonValue;
      document.findings.forEach((finding, index) => {
        hostRawFindingIdV1(document.treeId, document.snapshotDigest, document.lane, index, finding);
        validateSourceReceiptBindingV1(finding.evidence, ledger);
      });
      validateSourceEvidenceV1(document.conclusion.evidence, document.snapshotDigest);
      validateSourceReceiptBindingV1(document.conclusion.evidence, ledger);
      const canonical = encodeLaneReviewDocument(document);
      const existingLane = this.database.sqlite
        .query<{ artifact_digest: string; canonical_json: string }, [string, string]>(
          "SELECT artifact_digest, canonical_json FROM review_lane_documents_v1 WHERE tree_id = ? AND lane = ?",
        )
        .get(document.treeId, document.lane);
      if (
        existingLane !== null &&
        existingLane !== undefined &&
        (existingLane.artifact_digest !== digest || existingLane.canonical_json !== canonical)
      )
        throw new ReviewArtifactConflictError(existingLane.artifact_digest);
      const existing = this.database.sqlite
        .query<{ canonical_json: string }, [string]>(
          "SELECT canonical_json FROM review_lane_documents_v1 WHERE artifact_digest = ?",
        )
        .get(digest);
      if (existing !== null && existing !== undefined) {
        if (existing.canonical_json !== canonical) throw new ReviewArtifactConflictError(digest);
      } else {
        this.database.sqlite
          .query(`INSERT INTO review_lane_documents_v1
          (artifact_digest, tree_id, lane, attempt, attempt_id, descriptor_digest, repository_id, pull_request_number, head_sha, base_sha, snapshot_digest, prompt_digest, engine_binding_digest, input_set_digest, receipt_ledger_digest, canonical_json, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(
            digest,
            document.treeId,
            document.lane,
            row.attempt,
            document.attemptId,
            document.descriptorDigest,
            document.repositoryId,
            document.pullRequestNumber,
            document.headSha.toLowerCase(),
            document.baseSha.toLowerCase(),
            document.snapshotDigest,
            document.promptDigest,
            document.engineBindingDigest,
            document.inputSetDigest,
            document.receiptLedgerDigest,
            canonical,
            now(),
          );
      }
      const changed = this.database.sqlite
        .query(
          "UPDATE review_session_bindings_v1 SET state = 'SUCCEEDED', artifact_digest = ?, updated_at = ? WHERE session_binding_id = ? AND state IN ('BOUND','RUNNING','SUCCEEDED') AND lease_token_hash = ? AND lease_epoch = ?",
        )
        .run(digest, now(), input.sessionBindingId, sha256Hex(input.leaseToken), input.leaseEpoch);
      if (changed.changes !== 1) throw new Error("lane checkpoint CAS failed");
      const updated = this.database.sqlite
        .query<IndependentBindingRow, [string]>("SELECT * FROM review_session_bindings_v1 WHERE session_binding_id = ?")
        .get(input.sessionBindingId);
      if (updated === null || updated === undefined) throw new Error("lane binding disappeared after checkpoint");
      const completeLanes =
        this.database.sqlite
          .query<{ count: number }, [string]>(
            "SELECT COUNT(*) AS count FROM review_lane_documents_v1 WHERE tree_id = ?",
          )
          .get(input.treeId)?.count ?? 0;
      const hasSummary =
        this.database.sqlite
          .query<{ count: number }, [string]>(
            "SELECT COUNT(*) AS count FROM review_wrapup_artifacts_v1 WHERE tree_id = ? AND phase = 'SUMMARY'",
          )
          .get(input.treeId)?.count ?? 0;
      if (completeLanes === REVIEW_TREE_LANES_V2.length && hasSummary === 1)
        this.database.sqlite
          .query(
            "UPDATE review_independent_trees_v1 SET state = 'WRAPUP_READY', updated_at = ? WHERE tree_id = ? AND state IN ('ADMITTED','SNAPSHOT_READY','REVIEWING')",
          )
          .run(now(), input.treeId);
      return mapIndependentBinding(updated, input.leaseToken);
    });
  }

  checkpointWrapUpArtifact(input: ReviewWrapUpCheckpointInput): ReviewSessionBinding {
    const document =
      input.phase === "SUMMARY"
        ? decodePullRequestSummaryDocument(encodeWrapUpDocument(input.document, "SUMMARY"))
        : decodeNormalizedReviewDocument(encodeWrapUpDocument(input.document, "NORMALIZE"));
    const digest =
      input.phase === "SUMMARY"
        ? pullRequestSummaryDocumentDigest(document as PullRequestSummaryDocument)
        : normalizedReviewDocumentDigest(document as NormalizedReviewDocument);
    if (input.artifactDigest !== undefined && input.artifactDigest.toLowerCase() !== digest)
      throw new ReviewArtifactConflictError(input.artifactDigest);
    return this.database.transaction(() => {
      const row = this.independentBindingAuthority(input);
      if (
        row.role !== "WRAPUP" ||
        row.phase !== input.phase ||
        row.attempt_id !== document.attemptId ||
        row.tree_id !== document.treeId ||
        row.repository_id !== document.repositoryId ||
        row.pull_request_number !== document.pullRequestNumber ||
        row.head_sha !== document.headSha.toLowerCase() ||
        row.base_sha !== document.baseSha.toLowerCase() ||
        row.snapshot_digest !== document.snapshotDigest ||
        row.prompt_digest !== document.promptDigest ||
        row.engine_binding_digest !== document.engineBindingDigest ||
        row.input_set_digest !== document.inputSetDigest
      )
        throw new Error("wrap-up document identity does not match session binding");
      const fileReceipt = this.database.sqlite
        .query<{ artifact_kind: string }, [string, string, string]>(
          "SELECT artifact_kind FROM review_artifact_file_receipts_v1 WHERE artifact_digest = ? AND tree_id = ? AND repository_id = ?",
        )
        .get(digest, document.treeId, document.repositoryId);
      if (fileReceipt?.artifact_kind !== input.phase)
        throw new Error("wrap-up immutable file receipt is unavailable or mismatched");
      if (input.phase === "NORMALIZE")
        this.assertNormalizationInputs(input.treeId, document as NormalizedReviewDocument);
      const canonical =
        input.phase === "SUMMARY"
          ? encodePullRequestSummaryDocumentSafe(document as PullRequestSummaryDocument)
          : encodeNormalizedReviewDocumentSafe(document as NormalizedReviewDocument);
      const existingPhase = this.database.sqlite
        .query<{ artifact_digest: string; canonical_json: string }, [string, string]>(
          "SELECT artifact_digest, canonical_json FROM review_wrapup_artifacts_v1 WHERE tree_id = ? AND phase = ?",
        )
        .get(input.treeId, input.phase);
      if (
        existingPhase !== null &&
        existingPhase !== undefined &&
        (existingPhase.artifact_digest !== digest || existingPhase.canonical_json !== canonical)
      )
        throw new ReviewArtifactConflictError(existingPhase.artifact_digest);
      const existing = this.database.sqlite
        .query<{ canonical_json: string }, [string]>(
          "SELECT canonical_json FROM review_wrapup_artifacts_v1 WHERE artifact_digest = ?",
        )
        .get(digest);
      if (existing !== null && existing !== undefined) {
        if (existing.canonical_json !== canonical) throw new ReviewArtifactConflictError(digest);
      } else {
        this.database.sqlite
          .query(
            "INSERT INTO review_wrapup_artifacts_v1 (artifact_digest, tree_id, phase, attempt, attempt_id, input_set_digest, canonical_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          )
          .run(
            digest,
            input.treeId,
            input.phase,
            row.attempt,
            document.attemptId,
            document.inputSetDigest,
            canonical,
            now(),
          );
      }
      const changed = this.database.sqlite
        .query(
          "UPDATE review_wrapup_attempts_v1 SET state = 'SUCCEEDED', artifact_digest = ?, updated_at = ? WHERE id = ? AND state IN ('ALLOCATED','BOUND','RUNNING','SUCCEEDED')",
        )
        .run(digest, now(), document.attemptId);
      if (changed.changes !== 1) throw new Error("wrap-up attempt checkpoint CAS failed");
      const boundChanged = this.database.sqlite
        .query(
          "UPDATE review_session_bindings_v1 SET state = 'SUCCEEDED', artifact_digest = ?, updated_at = ? WHERE session_binding_id = ? AND state IN ('BOUND','RUNNING','SUCCEEDED') AND lease_token_hash = ? AND lease_epoch = ?",
        )
        .run(digest, now(), input.sessionBindingId, sha256Hex(input.leaseToken), input.leaseEpoch);
      if (boundChanged.changes !== 1) throw new Error("wrap-up binding checkpoint CAS failed");
      const updated = this.database.sqlite
        .query<IndependentBindingRow, [string]>("SELECT * FROM review_session_bindings_v1 WHERE session_binding_id = ?")
        .get(input.sessionBindingId);
      if (updated === null || updated === undefined) throw new Error("wrap-up binding disappeared after checkpoint");
      if (input.phase === "NORMALIZE")
        this.database.sqlite
          .query(
            "UPDATE review_independent_trees_v1 SET state = 'PUBLICATION_READY', updated_at = ? WHERE tree_id = ? AND state IN ('REVIEWING','WRAPUP_READY')",
          )
          .run(now(), input.treeId);
      return mapIndependentBinding(updated, input.leaseToken);
    });
  }

  getAcceptedLaneReviewDocument(treeId: string, lane: ReviewTreeLaneV2): LaneReviewDocument | undefined {
    assertReviewTreeLaneV2(lane);
    const row = this.database.sqlite
      .query<{ artifact_digest: string; canonical_json: string }, [string, string]>(
        "SELECT artifact_digest, canonical_json FROM review_lane_documents_v1 WHERE tree_id = ? AND lane = ?",
      )
      .get(treeId, lane);
    if (row === null || row === undefined) return undefined;
    const document = decodeLaneReviewDocument(row.canonical_json);
    if (laneReviewDocumentDigest(document) !== row.artifact_digest)
      throw new Error("stored lane artifact digest mismatch");
    return document;
  }

  getAcceptedWrapUpDocument(treeId: string, phase: ReviewWrapUpPhase): ReviewWrapUpDocument | undefined {
    if (!REVIEW_WRAP_UP_PHASES.includes(phase)) throw new TypeError("review wrap-up phase is invalid");
    const row = this.database.sqlite
      .query<{ artifact_digest: string; canonical_json: string }, [string, string]>(
        "SELECT artifact_digest, canonical_json FROM review_wrapup_artifacts_v1 WHERE tree_id = ? AND phase = ?",
      )
      .get(treeId, phase);
    if (row === null || row === undefined) return undefined;
    const document =
      phase === "SUMMARY"
        ? decodePullRequestSummaryDocument(row.canonical_json)
        : decodeNormalizedReviewDocument(row.canonical_json);
    const digest =
      phase === "SUMMARY"
        ? pullRequestSummaryDocumentDigest(document as PullRequestSummaryDocument)
        : normalizedReviewDocumentDigest(document as NormalizedReviewDocument);
    if (digest !== row.artifact_digest) throw new Error("stored wrap-up artifact digest mismatch");
    return document;
  }

  getReviewFailureReceipt(receiptDigest: string): ReviewFailureReceipt | undefined {
    const digest = assertSha256(receiptDigest, "review failure receipt digest");
    const row = this.database.sqlite
      .query<{ canonical_json: string }, [string]>(
        "SELECT canonical_json FROM review_failure_receipts_v1 WHERE receipt_digest = ?",
      )
      .get(digest);
    if (row === null || row === undefined) return undefined;
    const receipt = decodeReviewFailureReceipt(row.canonical_json);
    if (reviewFailureReceiptDigest(receipt) !== digest)
      throw new Error("stored review failure receipt digest mismatch");
    return receipt;
  }

  registerReviewArtifactFileReceipt(input: ReviewArtifactFileReceipt): ReviewArtifactFileReceipt {
    const artifactDigest = assertSha256(input.artifactDigest, "artifact file digest");
    const treeId = boundedTreeText(input.treeId, "artifact file tree id", 256);
    const repositoryId = boundedTreeText(input.repositoryId, "artifact file repository id", 256);
    if (!["LANE", "SUMMARY", "NORMALIZE", "FAILURE"].includes(input.artifactKind))
      throw new TypeError("artifact file kind is invalid");
    const relativePath = boundedTreeText(input.relativePath, "artifact file relative path", 4_096);
    if (relativePath.startsWith("/") || relativePath.split(/[\\/]/u).some((part) => part === ".." || part.length === 0))
      throw new TypeError("artifact file path must be relative and normalized");
    if (
      !Number.isSafeInteger(input.byteLength) ||
      input.byteLength < 1 ||
      input.byteLength > REVIEW_NORMALIZED_DOCUMENT_MAX_BYTES
    )
      throw new TypeError("artifact file byte length is invalid");
    return this.database.transaction(() => {
      const existing = this.database.sqlite
        .query<ReviewArtifactFileReceipt, [string]>(
          "SELECT artifact_digest AS artifactDigest, tree_id AS treeId, repository_id AS repositoryId, artifact_kind AS artifactKind, relative_path AS relativePath, byte_length AS byteLength, created_at AS createdAt, verified_at AS verifiedAt FROM review_artifact_file_receipts_v1 WHERE artifact_digest = ?",
        )
        .get(artifactDigest);
      if (existing !== null && existing !== undefined) {
        if (
          existing.treeId !== treeId ||
          existing.repositoryId !== repositoryId ||
          existing.artifactKind !== input.artifactKind ||
          existing.relativePath !== relativePath ||
          existing.byteLength !== input.byteLength
        )
          throw new ReviewArtifactConflictError(artifactDigest);
        return existing;
      }
      const createdAt = input.createdAt || now();
      const verifiedAt = input.verifiedAt || createdAt;
      this.database.sqlite
        .query(
          "INSERT INTO review_artifact_file_receipts_v1 (artifact_digest, tree_id, repository_id, artifact_kind, relative_path, byte_length, created_at, verified_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          artifactDigest,
          treeId,
          repositoryId,
          input.artifactKind,
          relativePath,
          input.byteLength,
          createdAt,
          verifiedAt,
        );
      return {
        artifactDigest,
        treeId,
        repositoryId,
        artifactKind: input.artifactKind,
        relativePath,
        byteLength: input.byteLength,
        createdAt,
        verifiedAt,
      };
    });
  }

  failReviewSessionBinding(input: ReviewSessionBindingFailureInput): ReviewSessionBinding {
    const failureClass = boundedTreeText(input.failureClass, "review failure class", 256);
    const diagnostic =
      input.diagnostic === undefined
        ? undefined
        : boundedTreeText(input.diagnostic, "review failure diagnostic", 4_096);
    const outputDigest =
      input.outputDigest === undefined ? undefined : assertSha256(input.outputDigest, "review failure output digest");
    return this.database.transaction(() => {
      const row = this.independentBindingAuthority(input, true);
      if (row.state !== "ALLOCATED" && row.state !== "BOUND" && row.state !== "RUNNING") {
        const expectedState: ReviewSessionBindingState =
          input.status === "CANCELLED"
            ? "CANCELLED"
            : row.attempt >= (row.role === "WRAPUP" ? REVIEW_WRAP_UP_MAX_ATTEMPTS : REVIEW_TREE_LANE_MAX_ATTEMPTS_V2)
              ? "EXHAUSTED"
              : input.status === "EXHAUSTED"
                ? "EXHAUSTED"
                : "FAILED";
        if (row.state === expectedState && row.failure_class === failureClass)
          return mapIndependentBinding(row, input.leaseToken);
        throw new Error("review session binding is already terminal");
      }
      const maxAttempts = row.role === "WRAPUP" ? REVIEW_WRAP_UP_MAX_ATTEMPTS : REVIEW_TREE_LANE_MAX_ATTEMPTS_V2;
      const receiptStatus: ReviewFailureReceipt["status"] =
        row.attempt >= maxAttempts && input.status !== "CANCELLED" ? "EXHAUSTED" : input.status;
      const receipt: ReviewFailureReceipt = {
        schemaVersion: 1,
        kind: "failure_receipt",
        treeId: row.tree_id,
        repositoryId: row.repository_id,
        role: row.role,
        ...(row.lane === null ? {} : { lane: row.lane }),
        ...(row.phase === null ? {} : { phase: row.phase }),
        attemptId: row.attempt_id,
        attempt: row.attempt,
        status: receiptStatus,
        failureClass,
        ...(outputDigest === undefined ? {} : { outputDigest }),
        ...(diagnostic === undefined ? {} : { diagnostic }),
        createdAt: now(),
      };
      const receiptDigest = reviewFailureReceiptDigest(receipt);
      const canonical = encodeReviewFailureReceipt(receipt);
      const existing = this.database.sqlite
        .query<{ canonical_json: string }, [string]>(
          "SELECT canonical_json FROM review_failure_receipts_v1 WHERE receipt_digest = ?",
        )
        .get(receiptDigest);
      if (existing !== null && existing !== undefined && existing.canonical_json !== canonical)
        throw new ReviewArtifactConflictError(receiptDigest);
      if (existing === null || existing === undefined)
        this.database.sqlite
          .query(
            "INSERT INTO review_failure_receipts_v1 (receipt_digest, tree_id, session_binding_id, status, failure_class, output_digest, diagnostic, canonical_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
          )
          .run(
            receiptDigest,
            row.tree_id,
            row.session_binding_id,
            receiptStatus,
            failureClass,
            outputDigest ?? null,
            diagnostic ?? null,
            canonical,
            receipt.createdAt,
          );
      const nextState: ReviewSessionBindingState =
        receiptStatus === "EXHAUSTED" ? "EXHAUSTED" : receiptStatus === "CANCELLED" ? "CANCELLED" : "FAILED";
      const changed = this.database.sqlite
        .query(
          "UPDATE review_session_bindings_v1 SET state = ?, failure_receipt_digest = ?, failure_class = ?, updated_at = ? WHERE session_binding_id = ? AND state IN ('ALLOCATED','BOUND','RUNNING') AND lease_token_hash = ? AND lease_epoch = ?",
        )
        .run(
          nextState,
          receiptDigest,
          failureClass,
          now(),
          input.sessionBindingId,
          sha256Hex(input.leaseToken),
          input.leaseEpoch,
        );
      if (changed.changes !== 1) throw new Error("review session failure CAS failed");
      if (row.role === "WRAPUP")
        this.database.sqlite
          .query(
            "UPDATE review_wrapup_attempts_v1 SET state = ?, failure_receipt_digest = ?, updated_at = ? WHERE id = ? AND state IN ('ALLOCATED','BOUND','RUNNING')",
          )
          .run(nextState, receiptDigest, now(), row.attempt_id);
      const failed = this.database.sqlite
        .query<IndependentBindingRow, [string]>("SELECT * FROM review_session_bindings_v1 WHERE session_binding_id = ?")
        .get(input.sessionBindingId);
      if (failed === null || failed === undefined) throw new Error("review session binding disappeared after failure");
      return mapIndependentBinding(failed, input.leaseToken);
    });
  }

  retryReviewSessionBinding(input: ReviewSessionBindingRetryInput): ReviewSessionBinding | undefined {
    return this.database.transaction(() => {
      const row = this.database.sqlite
        .query<IndependentBindingRow, [string]>("SELECT * FROM review_session_bindings_v1 WHERE session_binding_id = ?")
        .get(input.sessionBindingId);
      if (row === null || row === undefined || row.tree_id !== input.treeId)
        throw new Error("review session binding does not exist");
      if (row.state !== "FAILED") throw new Error("only failed review session bindings may retry");
      if (input.leaseToken.length > 0 && row.lease_token_hash !== sha256Hex(input.leaseToken))
        throw new Error("review session binding lease is stale or foreign");
      const max = row.role === "WRAPUP" ? REVIEW_WRAP_UP_MAX_ATTEMPTS : REVIEW_TREE_LANE_MAX_ATTEMPTS_V2;
      if (row.attempt >= max) {
        if (row.role === "WRAPUP")
          this.database.sqlite
            .query(
              "UPDATE review_wrapup_attempts_v1 SET state = 'EXHAUSTED', updated_at = ? WHERE id = ? AND state = 'FAILED'",
            )
            .run(now(), row.attempt_id);
        return undefined;
      }
      const tree = this.database.sqlite
        .query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE id = ?")
        .get(row.tree_id);
      if (tree === null || tree === undefined) throw new Error("review tree does not exist");
      this.assertIndependentTreeLease(tree, input.treeLeaseToken, input.treeLeaseEpoch);
      const request: ReviewSessionBindingRequest = {
        treeId: row.tree_id,
        treeLeaseToken: input.treeLeaseToken,
        treeLeaseEpoch: input.treeLeaseEpoch,
        repositoryId: row.repository_id,
        pullRequestNumber: row.pull_request_number,
        headSha: row.head_sha,
        baseSha: row.base_sha,
        snapshotDigest: row.snapshot_digest,
        role: row.role,
        ...(row.lane === null ? { phase: row.phase! } : { lane: row.lane }),
        attempt: row.attempt + 1,
        statePathDigest: row.state_path_digest,
        promptDigest: row.prompt_digest,
        engineBindingDigest: row.engine_binding_digest,
        inputSetDigest: row.input_set_digest,
        ...(input.leaseMs === undefined ? {} : { leaseMs: input.leaseMs }),
      };
      return this.allocateReviewSessionBinding(request);
    });
  }

  recoverExpiredReviewSessionBinding(input: ReviewSessionBindingRetryInput): {
    readonly failed: ReviewSessionBinding;
    readonly replacement?: ReviewSessionBinding;
  } {
    return this.database.transaction(() => {
      const row = this.independentBindingAuthority(input, true);
      if (row.state !== "ALLOCATED" && row.state !== "BOUND" && row.state !== "RUNNING")
        throw new Error("review session binding is not recoverable");
      if (row.lease_expires_at > now()) throw new Error("review session binding lease has not expired");
      const failed = this.failReviewSessionBinding({ ...input, status: "FAILED", failureClass: "lease_expired" });
      const replacement = this.retryReviewSessionBinding(input);
      return replacement === undefined ? { failed } : { failed, replacement };
    });
  }

  recoverIndependentReviewSessions(
    treeId: string,
    treeLeaseToken: string,
    treeLeaseEpoch: number,
    bindingAuthorities: readonly ReviewSessionBindingRetryInput[] = [],
  ): readonly ReviewSessionBinding[] {
    return this.database.transaction(() => {
      const rows = this.database.sqlite
        .query<IndependentBindingRow, [string, string]>(
          "SELECT * FROM review_session_bindings_v1 WHERE tree_id = ? AND state IN ('ALLOCATED','BOUND','RUNNING') AND lease_expires_at <= ? ORDER BY attempt, session_binding_id",
        )
        .all(treeId, now());
      const recovered: ReviewSessionBinding[] = [];
      for (const row of rows) {
        const authority = bindingAuthorities.find((candidate) => candidate.sessionBindingId === row.session_binding_id);
        // Recovery requires the exact per-binding lease token.  A missing
        // token is intentionally skipped rather than weakening the fence.
        if (authority === undefined) continue;
        const result = this.recoverExpiredReviewSessionBinding({
          ...authority,
          treeId,
          treeLeaseToken,
          treeLeaseEpoch,
        });
        recovered.push(result.failed);
        if (result.replacement !== undefined) recovered.push(result.replacement);
      }
      return recovered;
    });
  }

  /** Renews tree custody and every independent active binding atomically. */
  renewIndependentReviewLease(
    input:
      | {
          readonly treeId: string;
          readonly treeLeaseToken: string;
          readonly treeLeaseEpoch: number;
          readonly leaseMs?: number;
        }
      | string,
    treeLeaseTokenArg?: string,
    treeLeaseEpochArg?: number,
    leaseMsArg = DEFAULT_LEASE_MS,
  ): ReviewLeaseRenewal {
    const treeId = typeof input === "string" ? input : input.treeId;
    const treeLeaseToken = typeof input === "string" ? (treeLeaseTokenArg ?? "") : input.treeLeaseToken;
    const treeLeaseEpoch = typeof input === "string" ? (treeLeaseEpochArg ?? -1) : input.treeLeaseEpoch;
    const leaseMs = typeof input === "string" ? leaseMsArg : (input.leaseMs ?? DEFAULT_LEASE_MS);
    const duration = independentLeaseMs(leaseMs);
    return this.database.transaction(() => {
      const timestamp = now();
      const tree = this.database.sqlite
        .query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE id = ?")
        .get(treeId);
      if (
        tree === null ||
        tree === undefined ||
        tree.lease_token !== treeLeaseToken ||
        tree.lease_epoch !== treeLeaseEpoch
      )
        return {
          outcome: "revoked",
          treeId,
          leaseEpoch: treeLeaseEpoch,
          renewedBindings: 0,
          renewedLaneAttempts: 0,
          renewedWrapUpAttempts: 0,
        };
      if (tree.lease_expires_at !== null && tree.lease_expires_at <= timestamp)
        return {
          outcome: "expired",
          treeId,
          leaseEpoch: treeLeaseEpoch,
          renewedBindings: 0,
          renewedLaneAttempts: 0,
          renewedWrapUpAttempts: 0,
        };
      const expires = leaseExpiry(duration);
      const treeChanged = this.database.sqlite
        .query(
          "UPDATE review_agent_trees_v2 SET lease_expires_at = ?, updated_at = ? WHERE id = ? AND lease_token = ? AND lease_epoch = ? AND state NOT IN ('COMPLETED','FAILED','CANCELLED') AND (lease_expires_at IS NULL OR lease_expires_at > ?)",
        )
        .run(expires, timestamp, treeId, treeLeaseToken, treeLeaseEpoch, timestamp);
      if (treeChanged.changes !== 1)
        return {
          outcome: "revoked",
          treeId,
          leaseEpoch: treeLeaseEpoch,
          renewedBindings: 0,
          renewedLaneAttempts: 0,
          renewedWrapUpAttempts: 0,
        };
      const bindings = this.database.sqlite
        .query(
          "UPDATE review_session_bindings_v1 SET lease_expires_at = ?, updated_at = ? WHERE tree_id = ? AND state IN ('ALLOCATED','BOUND','RUNNING') AND lease_epoch = ?",
        )
        .run(expires, timestamp, treeId, treeLeaseEpoch);
      const laneAttempts = this.database.sqlite
        .query(
          "UPDATE review_lane_attempts_v2 SET lease_expires_at = ?, updated_at = ? WHERE tree_id = ? AND state IN ('ALLOCATED','BOUND','RUNNING') AND lease_epoch = ?",
        )
        .run(expires, timestamp, treeId, treeLeaseEpoch);
      const wrapAttempts = this.database.sqlite
        .query(
          "UPDATE review_wrapup_attempts_v1 SET lease_expires_at = ?, updated_at = ? WHERE tree_id = ? AND state IN ('ALLOCATED','BOUND','RUNNING') AND lease_epoch = ? AND EXISTS (SELECT 1 FROM review_session_bindings_v1 binding WHERE binding.session_binding_id = review_wrapup_attempts_v1.session_binding_id AND binding.lease_epoch = ? AND binding.lease_token_hash = review_wrapup_attempts_v1.lease_token_hash AND binding.state IN ('ALLOCATED','BOUND','RUNNING'))",
        )
        .run(expires, timestamp, treeId, treeLeaseEpoch, treeLeaseEpoch);
      return {
        outcome: "renewed",
        treeId,
        leaseEpoch: treeLeaseEpoch,
        renewedBindings: bindings.changes,
        renewedLaneAttempts: laneAttempts.changes,
        renewedWrapUpAttempts: wrapAttempts.changes,
        leaseExpiresAt: expires,
      };
    });
  }

  private assertIndependentTreeLease(tree: ReviewTreeRowV2, leaseToken: string, leaseEpoch: number): void {
    if (tree.lease_token !== leaseToken || tree.lease_epoch !== leaseEpoch)
      throw new Error("review tree lease is stale or foreign");
    if (tree.state === "COMPLETED" || tree.state === "FAILED" || tree.state === "CANCELLED")
      throw new Error("review tree is terminal");
    if (tree.lease_expires_at !== null && tree.lease_expires_at <= now())
      throw new Error("review tree lease has expired");
  }

  private independentBindingAuthority(
    input: ReviewSessionBindingAuthority,
    allowExpired = false,
  ): IndependentBindingRow {
    const row = this.database.sqlite
      .query<IndependentBindingRow, [string]>("SELECT * FROM review_session_bindings_v1 WHERE session_binding_id = ?")
      .get(input.sessionBindingId);
    if (row === null || row === undefined || row.tree_id !== input.treeId)
      throw new Error("review session binding does not exist");
    if (row.lease_token_hash !== sha256Hex(input.leaseToken) || row.lease_epoch !== input.leaseEpoch)
      throw new Error("review session binding lease is stale or foreign");
    const tree = this.database.sqlite
      .query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE id = ?")
      .get(input.treeId);
    if (tree === null || tree === undefined) throw new Error("review tree does not exist");
    this.assertIndependentTreeLease(tree, input.treeLeaseToken, input.treeLeaseEpoch);
    if (!allowExpired && row.lease_expires_at <= now() && row.state !== "SUCCEEDED")
      throw new Error("review session binding lease has expired");
    return row;
  }

  private assertNormalizationInputs(treeId: string, document: NormalizedReviewDocument): void {
    const summary = this.database.sqlite
      .query<{ artifact_digest: string }, [string, string]>(
        "SELECT artifact_digest FROM review_wrapup_artifacts_v1 WHERE tree_id = ? AND phase = 'SUMMARY' AND artifact_digest = ?",
      )
      .get(treeId, document.summaryArtifactDigest);
    if (summary === null || summary === undefined || summary.artifact_digest !== document.summaryDigest)
      throw new Error("normalization requires accepted summary artifact");
    const lanes = this.database.sqlite
      .query<{ lane: ReviewTreeLaneV2; artifact_digest: string }, [string]>(
        "SELECT lane, artifact_digest FROM review_lane_documents_v1 WHERE tree_id = ? ORDER BY lane",
      )
      .all(treeId);
    if (lanes.length !== REVIEW_TREE_LANES_V2.length)
      throw new Error("normalization requires five accepted lane artifacts");
    for (const lane of REVIEW_TREE_LANES_V2) {
      const row = lanes.find((candidate) => candidate.lane === lane);
      if (row === undefined || row.artifact_digest !== document.laneArtifactDigests[lane])
        throw new Error("normalization lane artifact digest set is incomplete");
    }
    const rawFindings = new Map<string, { finding: RawFindingWireV1; lane: ReviewTreeLaneV2 }>();
    for (const lane of REVIEW_TREE_LANES_V2) {
      const laneDocument = this.getAcceptedLaneReviewDocument(treeId, lane);
      if (laneDocument === undefined) throw new Error("normalization lane artifact disappeared");
      laneDocument.findings.forEach((finding, index) => {
        rawFindings.set(hostRawFindingIdV1(treeId, laneDocument.snapshotDigest, lane, index, finding), {
          finding,
          lane,
        });
      });
    }
    const rawFindingIds = new Set(rawFindings.keys());
    const dispositionIds = new Set(document.dispositions.map((item) => item.rawFindingId));
    if (dispositionIds.size !== rawFindingIds.size || [...rawFindingIds].some((id) => !dispositionIds.has(id)))
      throw new Error("normalization must disposition every host-derived raw finding exactly once");
    const dispositions = new Map(document.dispositions.map((item) => [item.rawFindingId, item.disposition]));
    const emittedOrigins = new Set<string>();
    for (const finding of document.normalizedFindings) {
      if (finding.originRawFindingIds.length === 0)
        throw new Error("normalized finding must retain at least one raw source identity");
      const origins = finding.originRawFindingIds.map((id) => {
        const raw = rawFindings.get(id);
        if (raw === undefined) throw new Error("normalized finding contains an invented source identity");
        if (emittedOrigins.has(id)) throw new Error("normalized finding source identity is emitted more than once");
        const disposition = dispositions.get(id);
        if (disposition !== "preserve" && disposition !== "demote")
          throw new Error("rejected or owner-confirmation finding cannot cross publication authority");
        emittedOrigins.add(id);
        return { ...raw, disposition };
      });
      const first = origins[0]!;
      if (
        origins.some(
          ({ finding: raw }) =>
            raw.targetId !== first.finding.targetId ||
            raw.action !== first.finding.action ||
            raw.title !== first.finding.title ||
            raw.explanation !== first.finding.explanation ||
            canonicalizeJson(raw.evidence as unknown as JsonValue) !==
              canonicalizeJson(first.finding.evidence as unknown as JsonValue),
        ) ||
        finding.targetId !== first.finding.targetId ||
        finding.action !== first.finding.action ||
        finding.title !== first.finding.title ||
        finding.explanation !== first.finding.explanation ||
        canonicalizeJson(finding.evidence as unknown as JsonValue) !==
          canonicalizeJson(first.finding.evidence as unknown as JsonValue) ||
        finding.severity !==
          (origins.some(({ disposition }) => disposition === "demote") ? "P3" : first.finding.severity) ||
        canonicalizeJson([...finding.sourceRoles].sort() as unknown as JsonValue) !==
          canonicalizeJson([...new Set(origins.map(({ lane }) => lane))].sort() as unknown as JsonValue)
      )
        throw new Error("normalized finding mutates immutable raw finding authority");
    }
    for (const [id, disposition] of dispositions)
      if ((disposition === "preserve" || disposition === "demote") && !emittedOrigins.has(id))
        throw new Error("preserved normalized finding is missing from publication authority");
  }

  appendAudit(repositoryId: string | null, eventType: string, subject: string, detail: JsonValue): void {
    this.database.sqlite
      .query(
        "INSERT INTO audit_log (id, repository_id, event_type, subject, detail_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(randomUUID(), repositoryId, eventType, subject, canonicalizeJson(detail), now());
  }

  protected nextAttempt(jobId: string): number {
    const row = this.database.sqlite
      .query<{ next_attempt: number }, [string]>(
        "SELECT COALESCE(MAX(attempt), 0) + 1 AS next_attempt FROM review_runs WHERE job_id = ?",
      )
      .get(jobId);
    return row?.next_attempt ?? 1;
  }
}
