import { randomUUID } from "node:crypto";
import { policyReviewConfigId } from "../cli/policy-identity.js";
import { ROLLBACK_CANCEL_CODE } from "../cli/update/live-db.js";
import { requiresPassedCi } from "../config/types.js";
import { canonicalizeJson, type JsonValue, sha256Hex } from "../contracts/canonical.js";
import { isGitHubPublicationLogin, isGitHubUserLogin } from "../github-user/types.js";
import { controllerWorktreeMarker, controllerWorktreeName } from "../runtime/gjc-controller-worktree.js";
import { gjcReviewPolicyDigest } from "../runtime/gjc-review-session.js";
import { isVerifiedRemoteCheckoutPolicyBlock } from "../runtime/remote-review-compute.js";
import {
  agentWorktreeMarker,
  expiredWithoutAnalysisResult,
  isReviewResultRejection,
  type ReviewResultRejection,
  reviewAgentResultDigest,
  reviewResultRejectionReason,
} from "../runtime/review-agent-protocol.js";
import { publicCheckoutPolicyBlockedJobSql, publicCheckoutPolicyBlockedRunSql } from "./checkout-policy-projection.js";
import { ComputeEnvironmentStore, undispatchedRemoteReservationSql } from "./compute-environments.js";
import {
  discardDashboardHeadFence,
  readDashboardHeadFence,
  revokeDashboardConfirmation,
  writeDashboardHeadFence,
} from "./dashboard-head-fence.js";
import {
  DashboardExecutionHistory,
  type DashboardExecutionKey,
  type DashboardHistoryPage,
  type DashboardHistoryPoll,
  type DashboardHistoryRequest,
  dashboardRepositoryLabel,
} from "./dashboard-history.js";
import type { ParangDatabase } from "./database.js";
import {
  DEFAULT_LEASE_MS,
  leaseExpiry,
  now,
  REMOTE_PREPARATION_LEASE_MS,
  REMOTE_PREPARATION_RETRY_DELAYS_MS,
} from "./lease.js";
import { RepositoryLifecycle } from "./repository-lifecycle.js";
import type {
  CheckoutPolicyBlock,
  CheckoutPolicyNoticeIdentity,
  CheckoutPolicyNoticePublisher,
  CheckoutPolicyNoticeState,
  CiActivity,
  CiPolicyResult,
  CiProofFields,
  CiRollupState,
  CiStatus,
  CompletedReviewObservation,
  CompletedReviewSnapshot,
  CompletedReviewState,
  DashboardActivePhase,
  DashboardCancellationTarget,
  DashboardCard,
  DashboardConflictingCard,
  DashboardInactiveCard,
  DashboardQueuedCard,
  DashboardReviewActivity,
  DashboardReviewExecution,
  DashboardReviewExecutionFilter,
  DashboardStatus,
  DismissCompletedCardOutcome,
  DismissMergedReviewOutcome,
  DismissStoppedCardOutcome,
  EnvironmentRequeueConfirmationTarget,
  EnvironmentRequeueOperation,
  EnvironmentRequeueTarget,
  JobState,
  LocalReviewDrainConvergence,
  LocalReviewNotStarted,
  OperatorRetryDisposition,
  PendingCiObservation,
  PublicationIntentState,
  PullRequestNotice,
  PullRequestNoticeDecision,
  PullRequestNoticeEntry,
  PullRequestNoticeKind,
  PullRequestNoticeState,
  PullRequestNoticeSubject,
  RemoteReviewDrainConvergence,
  RetryReviewOutcome,
  ReviewCompletion,
  ReviewDescriptionProjection,
  ReviewDescriptionSnapshot,
  ReviewDescriptionSnapshotIdentity,
  ReviewDescriptionSnapshotInput,
  ReviewEvidenceEpoch,
  ReviewIdentity,
  ReviewJob,
  ReviewRequestProjection,
  Verdict,
  WaitingMergeabilityAuthority,
  WaitingMergeabilityObservation,
} from "./repository-types.js";
import {
  assertCheckoutPolicyBlock,
  assertCheckoutPolicyNoticePayload,
  assertReviewCompletion,
  boundedFailedCheckNames,
  CHECKOUT_POLICY_BLOCK_SUMMARY,
  CHECKOUT_POLICY_DIGEST,
  CHECKOUT_POLICY_NOTICE_TEMPLATE_VERSION,
  checkoutPolicyNoticeActionKey,
  checkoutPolicyNoticeConditionDigest,
  checkoutPolicyNoticeMarker,
  descriptionIdentityIsCurrent,
  LEGACY_PUBLICATION_STALE_ERROR,
  MAX_REVIEW_DESCRIPTION_PROJECTION_BYTES,
  makeAutoSelfReviewEpoch,
  makeDescriptionSnapshotKey,
  optionalCiFingerprint,
  parseFailedCheckNames,
  QUEUED_WAIT_REASONS,
  type QueuedWaitReason,
  queuedCiHold,
  REVIEW_ANALYSIS_RETRY_CODES,
  REVIEW_DEADLINE_MAX_ATTEMPTS,
  RepositoryPausedError,
  ReviewDescriptionSnapshotConflictError,
  renderCheckoutPolicyNotice,
  UnresolvedPostSettleError,
  WAITING_MERGEABILITY_MAX_AGE_MS,
} from "./repository-types.js";
import {
  checkoutPolicyBlockCustodySql,
  REMOTE_FAILURE_REASONS,
  REMOTE_FAILURE_STAGES,
  REVIEW_EXECUTION_DECISION_WINDOW_MS,
  REVIEW_EXECUTION_EXTENSION_MS,
  REVIEW_EXTENSION_REJECTION_REASONS,
  type ReviewExtensionRejectionReason,
} from "./schema.js";

export type { ReviewExtensionRejectionReason };
export { REVIEW_EXECUTION_DECISION_WINDOW_MS, REVIEW_EXECUTION_EXTENSION_MS, REVIEW_EXTENSION_REJECTION_REASONS };

export type NegativeComputeOutcome =
  | { readonly kind: "checkout_policy_blocked"; readonly checkoutPolicyBlock: CheckoutPolicyBlock }
  | {
      readonly kind: "analysis_process_failed";
      readonly reason: string;
      /** Closed worker-side result rejection; `reason` must be its controller-authored text. */
      readonly resultRejection?: ReviewResultRejection;
    }
  | {
      readonly kind:
        | "pr_checkout_rejected"
        | "environment_fault"
        | "controller_rejected_analysis"
        | "authorization_expired";
      readonly reason: string;
    };

export interface NegativeComputeResultReceipt {
  readonly claimToken: string;
  readonly jobId: string;
  readonly environmentId: string;
  readonly agentId: string;
  readonly agentIncarnation: string;
  readonly descriptorDigest: string;
  readonly resultDigest: string;
  readonly outcome: NegativeComputeOutcome;
  readonly receivedAt: string;
}

export type OrphanComputeResultReceipt = Omit<NegativeComputeResultReceipt, "outcome">;

export interface ReviewExecutionClockInput {
  readonly jobId: string;
  readonly claimToken: string;
  readonly descriptorDigest: string;
  readonly agentIncarnation: string;
  readonly startedAtMs: number;
  readonly durationMs: number;
}

export interface ReviewExecutionClockRecord {
  readonly claimToken: string;
  readonly jobId: string;
  readonly attempt: number;
  readonly environmentId: string;
  readonly descriptorDigest: string;
  readonly agentIncarnation: string;
  readonly startedAtMs: number | null;
  readonly durationMs: number | null;
  readonly deadlineMs: number;
}

export interface ReviewExtensionGrantInput {
  readonly jobId: string;
  readonly claimToken: string;
  readonly attemptId: string;
  readonly descriptorDigest: string;
  readonly agentIncarnation: string;
  readonly nonce: string;
  readonly producerSeq: number;
  readonly milestoneSeq: number;
  readonly grantId: string;
  readonly softDeadlineMs: number;
  readonly extensionMs: number;
  readonly now?: number;
}

export interface ReviewExtensionGrantRecord {
  readonly jobId: string;
  readonly claimToken: string;
  readonly attemptId: string;
  readonly descriptorDigest: string;
  readonly agentIncarnation: string;
  readonly nonce: string;
  readonly producerSeq: number;
  readonly milestoneSeq: number;
  readonly grantId: string;
  readonly extensionMs: number;
  readonly softDeadlineMs: number;
  readonly extensionDeadlineMs: number;
  readonly grantedAtMs: number;
}

export type ReviewExtensionDecisionRecord =
  | { readonly status: "granted"; readonly grant: ReviewExtensionGrantRecord }
  | { readonly status: "rejected"; readonly reason: ReviewExtensionRejectionReason };
export type ReviewExtensionDecisionRow = ReviewExtensionDecisionRecord;

export interface ReviewExtensionRejectionInput {
  readonly jobId: string;
  readonly claimToken: string;
  readonly attemptId?: string;
  readonly descriptorDigest?: string;
  readonly agentIncarnation?: string;
  readonly nonce?: string;
  readonly reason: ReviewExtensionRejectionReason;
  readonly now?: number;
}

interface ReviewExtensionDecisionDbRow {
  claim_token: string;
  job_id: string;
  descriptor_digest: string | null;
  agent_incarnation: string | null;
  outcome: "granted" | "rejected";
  reason: string;
  nonce: string | null;
  grant_id: string | null;
  producer_seq: number | null;
  milestone_seq: number | null;
  extension_ms: number | null;
  decided_at_ms: number;
  base_deadline_ms: number | null;
  extended_deadline_ms: number | null;
}

interface ReviewExecutionClockDbRow {
  claim_token: string;
  job_id: string;
  attempt: number;
  environment_id: string;
  descriptor_digest: string;
  agent_incarnation: string;
  started_at_ms: number | null;
  duration_ms: number | null;
  deadline_ms: number;
}

function reviewExtensionTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 8_640_000_000_000_000;
}
function reviewExtensionDigest(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}
function reviewExtensionIdentity(value: unknown, maximum = 128): value is string {
  return (
    typeof value === "string" &&
    Buffer.byteLength(value) >= 1 &&
    Buffer.byteLength(value) <= maximum &&
    !/[\u0000-\u001F\u007F]/.test(value)
  );
}
function reviewExtensionSequence(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= Number.MAX_SAFE_INTEGER;
}
function reviewExtensionReason(value: unknown): value is ReviewExtensionRejectionReason {
  return typeof value === "string" && (REVIEW_EXTENSION_REJECTION_REASONS as readonly string[]).includes(value);
}
function reviewExtensionClockRecord(row: ReviewExecutionClockDbRow): ReviewExecutionClockRecord {
  return {
    claimToken: row.claim_token,
    jobId: row.job_id,
    attempt: row.attempt,
    environmentId: row.environment_id,
    descriptorDigest: row.descriptor_digest,
    agentIncarnation: row.agent_incarnation,
    startedAtMs: row.started_at_ms,
    durationMs: row.duration_ms,
    deadlineMs: row.deadline_ms,
  };
}
function reviewExtensionGrantRecord(row: ReviewExtensionDecisionDbRow): ReviewExtensionGrantRecord {
  return {
    jobId: row.job_id,
    claimToken: row.claim_token,
    attemptId: row.claim_token,
    descriptorDigest: row.descriptor_digest!,
    agentIncarnation: row.agent_incarnation!,
    nonce: row.nonce!,
    producerSeq: row.producer_seq!,
    milestoneSeq: row.milestone_seq!,
    grantId: row.grant_id!,
    extensionMs: row.extension_ms!,
    softDeadlineMs: row.base_deadline_ms!,
    extensionDeadlineMs: row.extended_deadline_ms!,
    grantedAtMs: row.decided_at_ms,
  };
}

/** Only controller-authored summaries, never untrusted process diagnostics, enter durable receipts. */
function canonicalNegativeComputeOutcome(outcome: NegativeComputeOutcome): string | null {
  if (outcome === null || typeof outcome !== "object" || Array.isArray(outcome)) return null;
  if (outcome.kind === "checkout_policy_blocked") {
    if (Object.keys(outcome).some((key) => key !== "kind" && key !== "checkoutPolicyBlock")) return null;
    try {
      assertCheckoutPolicyBlock(outcome.checkoutPolicyBlock);
    } catch {
      return null;
    }
  } else if (outcome.kind === "analysis_process_failed" && Object.hasOwn(outcome, "resultRejection")) {
    if (Object.keys(outcome).some((key) => key !== "kind" && key !== "reason" && key !== "resultRejection"))
      return null;
    if (
      !isReviewResultRejection(outcome.resultRejection) ||
      outcome.reason !== reviewResultRejectionReason(outcome.resultRejection)
    )
      return null;
  } else {
    if (Object.keys(outcome).some((key) => key !== "kind" && key !== "reason")) return null;
    const reasons = {
      pr_checkout_rejected: "Remote pull request checkout was rejected",
      analysis_process_failed: "Remote analysis process failed",
      controller_rejected_analysis: "Controller rejected remote analysis against immutable evidence",
      authorization_expired: "Remote execution authorization expired",
      environment_fault: "Remote executor reported an environment fault",
    };
    if (!Object.hasOwn(reasons, outcome.kind) || outcome.reason !== reasons[outcome.kind]) return null;
  }
  const canonical = canonicalizeJson(outcome as unknown as JsonValue);
  return Buffer.byteLength(canonical, "utf8") <= 4096 ? canonical : null;
}

export type QueuedCiRefreshAuthority = {
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  readonly headSha: string;
  readonly reviewConfigId: string;
  readonly policyDigest: string;
  readonly snapshotId: string;
};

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
  request_authority?: "assignment" | "auto_self" | "manual" | null;
  ci_snapshot_id?: string | null;
};
type WaitingMergeabilityCard = Extract<
  DashboardCard,
  {
    kind: "REQUESTED_AWAITING_CI" | "REQUESTED_AWAITING_ADMISSION" | "CI_BLOCKED" | "QUEUED";
  }
>;

type MergeabilityDisplayRow = {
  repository_id: string;
  pull_request_number: number;
  display_cursor: string;
  authority_digest: string | null;
  head_sha: string | null;
  base_sha: string | null;
  mergeability: "CONFLICTING" | null;
  observed_at: string | null;
  committed_at: string | null;
  commit_order: number | null;
  changed_at: string | null;
  expires_at: string | null;
  /** 1 when the committed observation was an explicit MERGEABLE read; an invalidation leaves it behind. */
  mergeable: number;
  /**
   * 1 when the committed observation is a conflict whose read also read the head's checks and
   * found none at all; an invalidation leaves it behind.
   */
  no_checks: number;
};

/** A closed display slot allowlist: never replace execution, owner decisions,
 * stopped/blocked/completed cards, or even queued publication-owned work. */
function isWaitingMergeabilityCard(card: DashboardCard): card is WaitingMergeabilityCard {
  if (
    card.kind === "REQUESTED_AWAITING_CI" ||
    card.kind === "REQUESTED_AWAITING_ADMISSION" ||
    card.kind === "CI_BLOCKED"
  )
    return true;
  return (
    card.kind === "QUEUED" &&
    card.publicationState === undefined &&
    card.gate.kind !== "PUBLICATION_RETRY" &&
    card.gate.kind !== "PUBLICATION_RECONCILIATION"
  );
}

function displayEvidenceFresh(observedAt: string, at: number, lifetimeMs = WAITING_MERGEABILITY_MAX_AGE_MS): boolean {
  const age = at - Date.parse(observedAt);
  return Number.isFinite(age) && age >= 0 && age < lifetimeMs;
}

/**
 * Whether a committed observation still counts: until the expiry its commit stamped,
 * or, for a row committed without one, while it is as fresh as a commit requires.
 */
function mergeabilityDisplayCurrent(
  display: Pick<MergeabilityDisplayRow, "observed_at" | "expires_at">,
  at: number,
): boolean {
  if (display.observed_at === null) return false;
  if (display.expires_at === null) return displayEvidenceFresh(display.observed_at, at);
  return at >= Date.parse(display.observed_at) && at < Date.parse(display.expires_at);
}

/** The repository, request and job columns a waiting mergeability authority digests. */
type MergeabilityRepositoryIdentity = {
  provider: string;
  github_host: string | null;
  review_config_id: string | null;
  policy_digest: string | null;
  require_passed_ci: number;
  required_ci_checks: string;
  ci_source: string;
};
type MergeabilityRequestIdentity = {
  head_sha: string;
  request_epoch: string | null;
  requested_at: string | null;
  request_authority: "assignment" | "auto_self";
  auto_self_review_user_id: string | null;
  auto_self_review_host: string | null;
  cleared_at: string | null;
};
type MergeabilityJobIdentity = {
  id: string;
  head_sha: string;
  base_sha: string;
  review_config_id: string;
  policy_digest: string | null;
  request_authority: "assignment" | "auto_self" | "manual";
  request_epoch: string | null;
  evidence_epoch: string | null;
  observed_description_digest: string | null;
  projection_digest: string | null;
  state: string;
  completion_code: string | null;
};

/** The display authority of one waiting head: its repository policy, request and job identity. */
function waitingMergeabilityAuthorityDigest(
  repositoryId: string,
  pullRequestNumber: number,
  headSha: string,
  repository: MergeabilityRepositoryIdentity,
  request: MergeabilityRequestIdentity | null,
  job: MergeabilityJobIdentity | null,
): string {
  return sha256Hex(
    canonicalizeJson({
      version: 1,
      purpose: "waiting_mergeability_display",
      repositoryId,
      pullRequestNumber,
      headSha: headSha.toLowerCase(),
      repository: {
        provider: repository.provider,
        githubHost: repository.github_host,
        reviewConfigId: repository.review_config_id,
        policyDigest: repository.policy_digest,
        requirePassedCi: repository.require_passed_ci,
        requiredCiChecks: repository.required_ci_checks,
        ciSource: repository.ci_source,
      },
      request:
        request === null
          ? null
          : {
              headSha: request.head_sha.toLowerCase(),
              requestEpoch: request.request_epoch,
              requestedAt: request.requested_at,
              requestAuthority: request.request_authority,
              autoSelfReviewUserId: request.auto_self_review_user_id,
              autoSelfReviewHost: request.auto_self_review_host,
              cleared: request.cleared_at !== null,
            },
      job:
        job === null
          ? null
          : {
              id: job.id,
              headSha: job.head_sha.toLowerCase(),
              baseSha: job.base_sha.toLowerCase(),
              reviewConfigId: job.review_config_id,
              policyDigest: job.policy_digest,
              requestAuthority: job.request_authority,
              requestEpoch: job.request_epoch,
              evidenceEpoch: job.evidence_epoch,
              observedDescriptionDigest: job.observed_description_digest,
              projectionDigest: job.projection_digest,
              state: job.state,
              completionCode: job.completion_code,
            },
    }),
  );
}

/** Whether a display row was committed for exactly this authority, head and (when known) base. */
function mergeabilityDisplayMatches(
  display: Pick<MergeabilityDisplayRow, "authority_digest" | "head_sha" | "base_sha">,
  authority: Pick<WaitingMergeabilityAuthority, "authorityDigest" | "headSha" | "baseSha">,
): boolean {
  return (
    display.authority_digest === authority.authorityDigest &&
    display.head_sha === authority.headSha &&
    (authority.baseSha === null || display.base_sha === null || display.base_sha === authority.baseSha)
  );
}

/** Whether a matching display row shows a conflict at `at`: the Overview's CONFLICTING card. */
function mergeabilityDisplayConflictCurrent(
  display: Pick<MergeabilityDisplayRow, "mergeability" | "observed_at" | "expires_at" | "base_sha">,
  at: number,
): boolean {
  return (
    display.mergeability === "CONFLICTING" &&
    display.observed_at !== null &&
    display.base_sha !== null &&
    mergeabilityDisplayCurrent(display, at)
  );
}

function failedChecksJson(names: readonly string[] | undefined): string | null {
  const bounded = boundedFailedCheckNames(names);
  return bounded === undefined ? null : JSON.stringify(bounded);
}

/** The dashboard's "CI failed" card for a waiting request: settled FAILED CI the policy requires. */
function ciFailedNoticeCard(card: DashboardCard): boolean {
  if (card.kind === "CI_BLOCKED") return card.ciStatus === "FAILED";
  if (card.kind !== "QUEUED") return false;
  const ci = card.ciObservation;
  return ci?.policyCurrent === true && ci.requirePassedCi && ci.status === "FAILED" && !ci.running;
}

type PullRequestNoticeRow = {
  id: string;
  repository_id: string;
  owner: string;
  name: string;
  pull_request_number: number;
  kind: PullRequestNoticeKind;
  state: PullRequestNoticeState;
  entries_json: string;
  comment_id: number | null;
  publisher_user_id: string | null;
  applied_body_digest: string | null;
};

function mapPullRequestNotice(row: PullRequestNoticeRow): PullRequestNotice {
  return {
    id: row.id,
    repositoryId: row.repository_id,
    owner: row.owner,
    name: row.name,
    pullRequestNumber: row.pull_request_number,
    kind: row.kind,
    state: row.state,
    entries: JSON.parse(row.entries_json) as PullRequestNoticeEntry[],
    ...(row.comment_id === null ? {} : { commentId: row.comment_id }),
    ...(row.publisher_user_id === null ? {} : { publisherUserId: row.publisher_user_id }),
    ...(row.applied_body_digest === null ? {} : { appliedBodyDigest: row.applied_body_digest }),
  };
}

const PULL_REQUEST_NOTICE_SELECT = `SELECT notices.id, notices.repository_id, repositories.owner, repositories.name,
  notices.pull_request_number, notices.kind, notices.state, notices.entries_json, notices.comment_id, notices.publisher_user_id,
  notices.applied_body_digest
  FROM pull_request_notices_v1 AS notices JOIN repositories ON repositories.id = notices.repository_id`;

type DashboardJobRow = {
  checkout_policy_blocked: number;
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
};
type DashboardReviewExecutionRow = {
  author_login: string | null;
  first_failure_stage: string | null;
  first_failure_reason: string | null;
  job_id: string;
  environment_id: string | null;
  environment_label: string | null;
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
  live_claim: number;
  publication_fenced: number;
};
/**
 * Deferrals that wait out a GitHub rate limit: the limit itself, and the identity
 * read a rate-limited startup left unavailable. Every other deferral is a re-run.
 */
const RATE_LIMIT_DEFERRAL_CODES: readonly string[] = ["github_rate_limited", "github_identity_unavailable"];
type CompletionInspection = {
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  local?: { headSha: string; submittedAt: string };
};
type DashboardCardJobRow = {
  first_failure_stage: string | null;
  first_failure_reason: string | null;
  checkout_policy_blocked: number;
  blocked_checkout_policy_digest: string | null;
  blocked_notice_state: CheckoutPolicyNoticeState | null;
  blocked_notice_review_id: number | null;
  newest_attempt: number;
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
  request_authority: "assignment" | "auto_self" | "manual";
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
  environment_label: string | null;
  /** Display-only phase of the current claim's exact attempt; NULL when evidence is unknown. */
  card_phase: DashboardActivePhase | null;
  cancellation_attempt: number | null;
  max_attempt: number;
  has_running_run: number;
  publication_fenced: number;
  /** 1 for a manual review whose card is in the Inactive lane (see `manualReviewWithInactiveCard`). */
  manual_inactive_card: number;
};
type DashboardPublicationRow = {
  channel: string;
  owner_claim_token: string | null;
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

function ciProofAllowsPass(
  proof: Partial<Pick<CiProofFields, "ciEvaluatorVersion" | "rollupState" | "ciPolicyResult">>,
): boolean {
  return proof.ciEvaluatorVersion === 1 && proof.rollupState === "SUCCESS" && proof.ciPolicyResult === "SATISFIED";
}

function ciAllowsReview(
  requirePassedCi: boolean,
  status: CiStatus,
  running: boolean,
  authority: "assignment" | "auto_self" | "manual",
  proofValid = false,
): boolean {
  if (authority === "manual") return true;
  // CI Off only rejects a closed/draft observation; running, pending and
  // failed CI are genuinely optional and never gate the review.
  if (!requirePassedCi) return status !== "CANCELLED";
  if (running) return false;
  return status === "PASSED" && proofValid;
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
type CiProofColumns = {
  ci_evaluator_version: number | null;
  rollup_state: CiRollupState;
  ci_policy_result: CiPolicyResult | null;
  ci_activity: CiActivity | null;
};

function ciProofFromColumns(row: CiProofColumns): Partial<CiProofFields> {
  if (row.ci_evaluator_version !== 1) return {};
  const activity =
    row.rollup_state === "PENDING"
      ? (row.ci_activity ?? "pending")
      : row.rollup_state === "EXPECTED"
        ? "pending"
        : null;
  return {
    ciEvaluatorVersion: 1,
    rollupState: row.rollup_state,
    ...(row.ci_policy_result === null ? {} : { ciPolicyResult: row.ci_policy_result }),
    ...(activity === null ? {} : { ciActivity: activity }),
  };
}

function extractCiProofInput(source: Partial<CiProofFields> | undefined): Partial<CiProofFields> {
  const proof: {
    ciEvaluatorVersion?: 1;
    rollupState?: CiRollupState;
    ciPolicyResult?: CiPolicyResult;
    ciActivity?: CiActivity;
  } = {};
  if (source === undefined) return proof;
  if (source.ciEvaluatorVersion !== undefined) proof.ciEvaluatorVersion = source.ciEvaluatorVersion;
  if (source.rollupState !== undefined) proof.rollupState = source.rollupState;
  if (source.ciPolicyResult !== undefined) proof.ciPolicyResult = source.ciPolicyResult;
  if (source.ciActivity !== undefined) proof.ciActivity = source.ciActivity;
  return proof;
}

function mergeCiProofInputs(...sources: (Partial<CiProofFields> | undefined)[]): Partial<CiProofFields> {
  const merged: {
    ciEvaluatorVersion?: 1;
    rollupState?: CiRollupState;
    ciPolicyResult?: CiPolicyResult;
    ciActivity?: CiActivity;
  } = {};
  for (const source of sources) Object.assign(merged, extractCiProofInput(source));
  return merged;
}

function normalizeCiProof(proof: Partial<CiProofFields>): {
  readonly ciEvaluatorVersion: 1 | null;
  readonly rollupState: CiRollupState;
  readonly ciPolicyResult: CiPolicyResult | null;
  readonly ciActivity: CiActivity | null;
} {
  const supplied =
    proof.ciEvaluatorVersion !== undefined ||
    proof.rollupState !== undefined ||
    proof.ciPolicyResult !== undefined ||
    proof.ciActivity !== undefined;
  if (!supplied) return { ciEvaluatorVersion: null, rollupState: null, ciPolicyResult: null, ciActivity: null };
  if (proof.ciEvaluatorVersion !== 1) throw new TypeError("CI proof requires ciEvaluatorVersion 1");
  if (proof.rollupState === undefined)
    throw new TypeError("CI proof requires an explicit rollupState, including null for observed absence");
  if (proof.rollupState !== null && !["SUCCESS", "FAILURE", "ERROR", "PENDING", "EXPECTED"].includes(proof.rollupState))
    throw new TypeError("invalid CI rollupState");
  if (
    proof.ciPolicyResult === undefined ||
    !["SATISFIED", "NO_EVIDENCE", "MISSING", "DUPLICATE", "UNSATISFIED"].includes(proof.ciPolicyResult)
  )
    throw new TypeError("CI proof requires a valid ciPolicyResult");
  if (proof.ciActivity !== undefined) {
    if (!["queued", "pending", "in_progress"].includes(proof.ciActivity)) throw new TypeError("invalid CI activity");
    if (proof.rollupState !== "PENDING" && proof.rollupState !== "EXPECTED")
      throw new TypeError("CI activity requires a PENDING or EXPECTED rollup");
  }
  return {
    ciEvaluatorVersion: 1,
    rollupState: proof.rollupState,
    ciPolicyResult: proof.ciPolicyResult,
    ciActivity: proof.ciActivity ?? null,
  };
}

type DashboardCurrentCiRow = CiProofColumns & {
  repository_id: string;
  pull_request_number: number;
  head_sha: string;
  status: CiStatus;
  running: number;
  ci_approval_waiting: number;
  observed_at: string;
  display_ci_observed_at: string | null;
  display_ci_lifetime_ms: number | null;
  changed_at: string | null;
  authorization_fingerprint: string | null;
  review_config_id: string | null;
  policy_digest: string | null;
  id: string;
  rowid: number;
};
type RemotePreparationFailureCode = "controller_preparation_timeout" | "controller_preparation_failed";
const unresolvedPreparationDrainCode = "controller_preparation_drain_unresolved";
type ClaimJobRow = JobRow & {
  managed: number;
  require_passed_ci: number;
  ci_snapshot_id: string | null;
  authorization_id: string | null;
  authorization_fingerprint: string | null;
  authorization_rowid: number | null;
};
type ClaimCandidateRow = ClaimJobRow & { candidate_rowid: number };
type FairClaimJobRow = ClaimCandidateRow & { preparation_count: number; last_rowid: number };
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
/** A completed-review row's observation: every column except its id and observation time. */
const COMPLETED_REVIEW_OBSERVATION_SQL =
  "json_array(head_sha, status, review_state, stale_reason, submitted_at, verified_comment_review, request_epoch, publisher_user_id, github_host)";
const LOCAL_COMPLETION_CONTINUITY_MS = 5 * 60 * 1_000;
const DASHBOARD_STOPPED_JOB_LIMIT = 50;
export const MERGED_WITHOUT_FIX_TAG = "MERGED WITHOUT FIX" as const;
export const DASHBOARD_STOP_REASONS = ["cancelled_by_dashboard", "cancelled_by_chat"] as const;
const OPERATOR_STOP_EVENT = "review.operator_stopped" as const;
const OPERATOR_STOP_RELEASE_EVENT = "review.operator_stop_released" as const;
const STOPPED_CARD_DISMISSED_EVENT = "dashboard.stopped_card_dismissed" as const;
/**
 * A cancelled manual review is shown in the Inactive lane like a failed one,
 * except after the operator's Stop (it has its STOPPED card) and when an
 * identity change moved it to the queue (its replacement has the card).
 */
const CANCELLATIONS_WITHOUT_INACTIVE_CARD = [
  ...DASHBOARD_STOP_REASONS,
  "operator_stopped",
  "superseded_evidence_epoch",
].map((code) => `'${code}'`);
/**
 * The newest attempt of a pull request comes first: the latest request, then
 * the latest row. An identity change can queue an older row of the pull
 * request again, so row order alone does not name it. Retry and the
 * dashboard both decide by this attempt.
 */
const newestAttemptFirst = (jobs: string): string => `${jobs}.requested_at DESC, ${jobs}.rowid DESC`;
/** The rowid of the newest attempt of the pull request the two SQL expressions name. */
const newestAttemptRowid = (repositoryId: string, pullRequestNumber: string): string =>
  `(SELECT newest.rowid FROM review_jobs AS newest
    WHERE newest.repository_id = ${repositoryId} AND newest.pull_request_number = ${pullRequestNumber}
    ORDER BY ${newestAttemptFirst("newest")} LIMIT 1)`;
/**
 * Whether a closed or merged observation of a pull request (the completed
 * review snapshot `snapshot`) still holds for the dashboard: not once the
 * pull request's newest attempt was requested after it, as when the operator
 * runs the review again after a reopen.
 */
const terminalObservationHolds = (snapshot: string): string =>
  `NOT EXISTS (SELECT 1 FROM review_jobs AS attempt
    WHERE attempt.rowid = ${newestAttemptRowid(`${snapshot}.repository_id`, `${snapshot}.pull_request_number`)}
      AND julianday(attempt.requested_at) > julianday(${snapshot}.observed_at))`;
/**
 * The manual review whose card is in the Inactive lane with Retry, as SQL over
 * `jobs`: the newest attempt of its pull request, failed or cancelled other
 * than above. The dashboard leaves it out while its pull request is closed or
 * merged, so completed-review discovery observes its pull request until then.
 */
const manualReviewWithInactiveCard = (jobs: string): string =>
  `(${jobs}.request_authority = 'manual'
    AND (${jobs}.state = 'FAILED' OR (${jobs}.state = 'CANCELLED'
      AND COALESCE(${jobs}.completion_code, '') NOT IN (${CANCELLATIONS_WITHOUT_INACTIVE_CARD.join(", ")})))
    AND ${jobs}.rowid = ${newestAttemptRowid(`${jobs}.repository_id`, `${jobs}.pull_request_number`)})`;
/**
 * A non-manual review cancelled because GitHub reported its pull request closed
 * or merged. Its immediate snapshot write is best effort, so it remains a
 * terminal discovery seed until a verified observation made after it finished
 * is recorded; any such observation ends the seed so a still-open pull request
 * cannot be re-read forever. Snapshot rows alone carry no verified GET-start
 * provenance and never retire this seed.
 */
const nonManualPullRequestClosedJob = (jobs: string): string =>
  `(${jobs}.state = 'CANCELLED'
    AND COALESCE(${jobs}.request_authority, 'assignment') <> 'manual'
    AND (${jobs}.completion_code IS 'pull_request_closed' OR ${jobs}.error IS 'pull_request_closed'))`;
/** Maximum number of queued/running jobs inspected during one request reconciliation turn. */
export const REVIEW_REQUEST_RECONCILIATION_LIMIT = 200;
/**
 * Queued heads read per CI pass because no observation of their pull request is
 * under the current review identity. A head that cannot be read (it moved) stays
 * in the list, so the bound is generous rather than the pending-CI window's four.
 */
export const QUEUED_HEADS_AWAITING_CURRENT_IDENTITY_CI_LIMIT = 25;
export type DiscoveryHealthComponent = "completed_reviews" | "open_prs" | "ci";
/** `not_found` is GitHub's answer for a deleted repository and for one the account can no longer see. */
export type DiscoveryFailureKind = "not_found" | "rate_limited" | "transient" | "error";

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
  readonly ciEvaluatorVersion?: 1;
  readonly rollupState?: CiRollupState;
  readonly ciPolicyResult?: CiPolicyResult;
  readonly ciActivity?: CiActivity;
  readonly displayCiObservedAt?: string;
  readonly displayCiLifetimeMs?: number;
  /** Latest PR-wide CI row captured before refresh; null explicitly means no row. */
  readonly ciSnapshotCursor?: string | null;
  /** Durable request/description/CI cursor captured before refresh; detects newer admission under PR-only reads. */
  readonly reviewObservationCursor?: string;
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  readonly headSha: string;
  readonly baseSha: string;
  /** Review policy identity captured from the CI source, not a current-policy fallback. */
  readonly reviewConfigId?: string;
  readonly requestAuthority: "assignment" | "auto_self";
  readonly autoSelfReviewUserId?: string;
  readonly autoSelfReviewHost?: string;
  /** Fresh authenticated automatic epoch observed after the PR refresh. */
  readonly requestEpoch: string;
  readonly policyDigest?: string;
  readonly ciFingerprint?: string;
  readonly status: CiStatus;
  readonly running?: boolean;
  readonly sourceUrl?: string;
  /** Display-only: the head's workflows await maintainer approval. */
  readonly ciApprovalWaiting?: boolean;
  /** Display-only failing check names, stored with the snapshot for PR notices. */
  readonly failedCheckNames?: readonly string[];
  readonly observedDescriptionDigest: string;
  readonly projectionDigest: string;
  readonly projection?: ReviewDescriptionProjection;
}

export type AutomaticDescriptionEditAdmissionOutcome =
  | { readonly outcome: "paused" }
  | { readonly outcome: "unchanged" }
  | { readonly outcome: "requeued"; readonly job: ReviewJob }
  | { readonly outcome: "not_admitted" }
  | { readonly outcome: "stale" };

export interface CiObservationAdmissionInput {
  readonly ciEvaluatorVersion?: 1;
  readonly rollupState?: CiRollupState;
  readonly ciPolicyResult?: CiPolicyResult;
  readonly ciActivity?: CiActivity;
  /** Undefined is direct-event input; null explicitly captures an empty CI history. */
  readonly ciSnapshotCursor?: string | null;
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  readonly headSha: string;
  readonly status: CiStatus;
  readonly requestAuthority?: "assignment" | "auto_self" | "manual";
  readonly sourceUrl?: string;
  readonly identity?: ReviewIdentity;
  readonly running?: boolean;
  /** Display-only: the head's workflows await maintainer approval; never admission authority. */
  readonly ciApprovalWaiting?: boolean;
  /** Display-only failing check names, stored with the snapshot for PR notices. */
  readonly failedCheckNames?: readonly string[];
  readonly force?: boolean;
  readonly priority?: number;
  readonly authorizationFingerprint?: string;
  /** Original captured source metadata; absent values remain absent in CI evidence. */
  readonly observationPolicy?: {
    readonly reviewConfigId?: string;
    readonly policyDigest?: string;
    readonly displayCiObservedAt?: string;
    readonly displayCiLifetimeMs?: number;
  } & Partial<CiProofFields>;
  readonly descriptionSnapshot?: ReviewDescriptionSnapshotInput;
  /** With status CANCELLED: what completed-review discovery records for the closed or merged pull request. */
  readonly endedPullRequest?: CompletedReviewObservation;
}

export interface CiObservationAdmissionOutcome {
  readonly job: ReviewJob | null;
  /** The observation's CI cursor was no longer current, so nothing of it was stored. */
  readonly stale?: true;
  /** Repository management was paused; nothing of the observation was stored. */
  readonly paused?: true;
}

/** The least wait before a review deferred by a failure before its publication intent runs again. */
const PRE_INTENT_DEFERRAL_DELAY_MS = 60_000;

/** Fractional deterministic epochs carry identity beyond Date's millisecond precision. */
function implicitRequestEpoch(value: string): boolean {
  return /^1970-01-01T00:00:00\.\d{4,}Z$/.test(value);
}

function terminalError(error: string): string {
  const sanitized = error
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .trim()
    .slice(0, TERMINAL_ERROR_LIMIT);
  return sanitized || "Unknown review execution failure";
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

function ciFingerprint(
  headSha: string,
  status: CiStatus,
  running: boolean,
  supplied?: string,
  proof?: {
    readonly ciEvaluatorVersion?: 1 | null;
    readonly rollupState?: CiRollupState;
    readonly ciPolicyResult?: CiPolicyResult | null;
  },
): string {
  if (supplied !== undefined && /^[0-9a-f]{64}$/i.test(supplied)) return supplied.toLowerCase();
  return sha256Hex(
    canonicalizeJson({
      headSha: headSha.toLowerCase(),
      status,
      running,
      ...(proof?.ciEvaluatorVersion === 1
        ? {
            ciEvaluatorVersion: 1,
            rollupState: proof.rollupState ?? null,
            ciPolicyResult: proof.ciPolicyResult ?? null,
          }
        : {}),
    }),
  );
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

/** The codes of a cancelled review that the stopped-jobs list keeps, with Retry; every failed review is kept too. */
const INACTIVE_JOB_CODES_SQL = `(${[
  "request_not_active",
  "review_request_removed",
  "pull_request_draft",
  "pull_request_closed",
  "claim_cancelled",
  "publication_authority_mismatch",
  "publication_prepost_transient",
  "publication_ambiguous",
  "publication_duplicate_active",
  "publication_reconciliation",
  "publication_retry_exhausted",
  "publication_reconciled",
  "legacy_publication_unprovable",
  "head_changed",
  "base_changed",
  "description_changed",
  "review_config_changed",
  "controller_policy_changed",
  "ci_running",
  "ci_not_authorized",
]
  .map((code) => `'${code}'`)
  .join(", ")})`;

const DASHBOARD_EXECUTION_DIAGNOSES = new Map<string, string>([
  ["runtime_failure", "Review execution failed."],
  ["retryable_lane_runtime_failure", "Review execution failed."],
  ["gjc_no_review_submitted", "GJC ended without submitting a review."],
  ["review_session_stale", "Review execution exceeded its deadline."],
  ["review_analysis_failed", "Review analysis failed."],
  ["timeout", "Review execution timed out."],
  ["rate_limited", "Rate limiting interrupted review execution."],
  ["github_unavailable", "GitHub could not be read."],
  ["cancelled_by_dashboard", "Stopped from the dashboard."],
  ["cancelled_by_chat", "Stopped from chat."],
  ["operator_stopped", "Stopped by the operator."],
  ["claim_cancelled", "Review execution was cancelled."],
  ["controller_context_lost", "The controller no longer owned validation for this review attempt."],
  ["controller_preparation_timeout", "The controller exceeded its deadline preparing this review."],
  ["controller_preparation_failed", "The controller could not prepare this review."],
  [
    unresolvedPreparationDrainCode,
    "The controller could not confirm native writers stopped. Verify they have stopped before restarting the review worker.",
  ],
  [
    "controller_repository_cache_held",
    "Another attempt left the repository cache held by an unresolved native writer. This review waits for the review worker to restart.",
  ],
  ["remote_prestart_retry_exhausted", "Remote infrastructure failed repeatedly before review execution was admitted."],
  [
    "remote_source_unreadable",
    "The remote worker's GitHub login could not read this repository. Check `gh auth status` and repository access for the worker's account, then retry.",
  ],
  ["remote_not_started", "The remote attempt ended without starting a supervised process or producing a result."],
  ["remote_drained_without_result", "The remote supervisor drained without a review result."],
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
  ["pull_request_draft", "Pull request was converted to a draft."],
  ["ci_not_authorized", "CI no longer authorizes this review."],
  ["owner_confirmation_required", "Review requires owner confirmation."],
  ["publication_retry_exhausted", "Review publication retries were exhausted."],
  ["publication_reconciliation", "Review publication requires reconciliation."],
  ["publication_ambiguous", "Review publication could not be confirmed."],
  ["publication_prepost_transient", "Review publication was interrupted before submission."],
  ["publication_duplicate_active", "Another execution already owns this review publication."],
  ["lane_exhausted", "Review execution exhausted its lane attempts."],
]);

function dashboardExecutionDiagnosis(row: DashboardReviewExecutionRow): { outcomeCode?: string; summary: string } {
  if (row.state === "BLOCKED")
    return { outcomeCode: "checkout_policy_blocked", summary: CHECKOUT_POLICY_BLOCK_SUMMARY };
  if (row.state === "RUNNING")
    return {
      summary:
        row.live_claim !== 1
          ? "Running attempt no longer owns a live claim."
          : row.publication_fenced === 1
            ? "Review is publishing its result and can no longer be stopped."
            : "Review is running.",
    };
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
  // A failed analysis keeps its bounded message in its detail, not its error.
  const analysisError =
    row.outcome_code === "review_analysis_failed" ? detailRecord(parsedDetail(row.detail_json))?.error : undefined;
  const failure = typeof analysisError === "string" ? analysisError : undefined;
  if (
    row.outcome_code === null ||
    row.outcome_code === "runtime_failure" ||
    row.outcome_code === "retryable_lane_runtime_failure" ||
    failure !== undefined ||
    !DASHBOARD_EXECUTION_DIAGNOSES.has(row.outcome_code)
  ) {
    for (const value of [failure ?? row.error, row.outcome_code]) {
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
      if (/^(?:Command timed out|Review session exceeded its [1-9][0-9]{0,4} minute deadline\.)(?::|$)/.test(message))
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

/**
 * Shared per-attempt execution projection over the run alias `runs`. Its one
 * parameter is the current time: Stop is offered only for the exact live claim.
 */
const DASHBOARD_EXECUTION_SELECT = `SELECT runs.job_id, jobs.repository_id, runs.environment_id,
  environments.label AS environment_label,
  jobs.pull_request_number, repositories.owner, repositories.name, pr_metadata.author_login,
  CASE WHEN ${publicCheckoutPolicyBlockedRunSql("runs")} THEN blocked_history.github_host ELSE repositories.github_host END AS github_host,
  CASE WHEN ${publicCheckoutPolicyBlockedRunSql("runs")} THEN blocked_history.head_sha ELSE jobs.head_sha END AS head_sha,
  runs.attempt, CASE WHEN ${publicCheckoutPolicyBlockedRunSql("runs")} THEN 'BLOCKED' ELSE runs.state END AS state,
  runs.started_at, runs.finished_at,
  runs.outcome_kind, runs.outcome_code, runs.error, runs.detail_json,
  first_failure.stage AS first_failure_stage, first_failure.reason AS first_failure_reason,
  CASE WHEN runs.state = 'RUNNING' AND jobs.state = 'RUNNING'
    AND runs.id = jobs.claim_token AND runs.evidence_epoch = jobs.evidence_epoch
    AND runs.request_epoch IS jobs.request_epoch AND runs.ci_fingerprint IS jobs.ci_fingerprint
    AND jobs.lease_expires_at > ? THEN 1 ELSE 0 END AS live_claim,
  -- The same publication fence that makes Stop refuse the job: a live claim past it is not Stop-able.
  EXISTS (SELECT 1 FROM action_reservations AS actions
    WHERE actions.owner_job_id = jobs.id AND actions.owner_job_epoch IS jobs.evidence_epoch
      AND actions.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED','ABSENT')) AS publication_fenced`;
const DASHBOARD_EXECUTION_JOINS = `JOIN review_jobs AS jobs ON jobs.id = runs.job_id
  JOIN repositories ON repositories.id = jobs.repository_id
  LEFT JOIN pull_request_metadata AS pr_metadata ON pr_metadata.repository_id = jobs.repository_id
    AND pr_metadata.pull_request_number = jobs.pull_request_number
  LEFT JOIN review_checkout_policy_blocks_v1 AS blocked_history ON blocked_history.run_id = runs.id
  LEFT JOIN compute_environments AS environments ON environments.id = runs.environment_id
  LEFT JOIN remote_attempt_first_failures AS first_failure ON first_failure.run_id = runs.id`;

function dashboardExecution(row: DashboardReviewExecutionRow): DashboardReviewExecution {
  const pullRequestUrl = `https://${row.github_host ?? "github.com"}/${row.owner}/${row.name}/pull/${row.pull_request_number}`;
  const detail = detailRecord(parsedDetail(row.detail_json));
  const result = dashboardExecutionResult(row, pullRequestUrl, detail);
  const admittedHeadSha = detail?.admittedHeadSha;
  const repositoryLabel = dashboardRepositoryLabel(row.owner, row.name);
  return {
    jobId: row.job_id,
    repositoryId: row.repository_id,
    ...(row.author_login === null ? {} : { authorLogin: row.author_login }),
    ...(row.environment_id === null ? {} : { environmentId: row.environment_id }),
    ...(row.environment_label === null ? {} : { environmentLabel: row.environment_label }),
    ...(repositoryLabel === undefined ? {} : { repositoryLabel }),
    pullRequestNumber: row.pull_request_number,
    pullRequestUrl,
    headSha:
      row.state !== "BLOCKED" &&
      typeof admittedHeadSha === "string" &&
      reviewDescriptionCommitPattern.test(admittedHeadSha)
        ? admittedHeadSha
        : row.head_sha,
    attempt: row.attempt,
    state: row.state,
    startedAt: row.started_at,
    ...(row.finished_at === null ? {} : { finishedAt: row.finished_at }),
    cancellable: row.live_claim === 1 && row.publication_fenced === 0,
    ...(row.first_failure_stage === null || row.first_failure_reason === null
      ? {}
      : { firstFailure: { stage: row.first_failure_stage, reason: row.first_failure_reason } }),
    ...dashboardExecutionDiagnosis(row),
    ...(result === undefined ? {} : { result, summary: "Review submitted to GitHub." }),
  };
}

/**
 * Every durable attempt through the shared per-attempt projection, without the
 * dashboard feed's cap. Repository and job predicates apply before the page;
 * order is the paged Reviews order: normalized start newest first, then job ID
 * and attempt ascending. An unparseable start sorts last. Never writes.
 */
export function readDashboardReviewExecutionPage(
  database: ParangDatabase,
  filter: DashboardReviewExecutionFilter,
): readonly DashboardReviewExecution[] {
  if (!Number.isSafeInteger(filter.limit) || filter.limit < 1)
    throw new TypeError("Review attempt limit must be a positive integer");
  if (!Number.isSafeInteger(filter.offset) || filter.offset < 0)
    throw new TypeError("Review attempt offset must be a nonnegative integer");
  const predicates: string[] = [];
  const parameters: (string | number)[] = [now()];
  if (filter.repositoryId !== undefined) {
    predicates.push("jobs.repository_id = ?");
    parameters.push(filter.repositoryId);
  }
  if (filter.jobId !== undefined) {
    predicates.push("runs.job_id = ?");
    parameters.push(filter.jobId);
  }
  parameters.push(filter.limit, filter.offset);
  return database.sqlite
    .query<DashboardReviewExecutionRow, (string | number)[]>(`${DASHBOARD_EXECUTION_SELECT}
      FROM review_runs AS runs
      ${DASHBOARD_EXECUTION_JOINS}
      ${predicates.length === 0 ? "" : `WHERE ${predicates.join(" AND ")}`}
      ORDER BY strftime('%Y-%m-%dT%H:%M:%fZ', runs.started_at) DESC, runs.job_id, runs.attempt
      LIMIT ? OFFSET ?`)
    .all(...parameters)
    .map(dashboardExecution);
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
}

// A checkout's forbidden direct entries belong to its immutable head, not to
// request/description/CI refreshes. Correlates with real or synthesized review_jobs.
// A missing broad policy identity is not proof of an executable-policy change.
const checkoutPolicyBlockedHeadSql = `EXISTS (
  SELECT 1 FROM review_checkout_policy_blocks_v1 blocked
  WHERE blocked.repository_id = review_jobs.repository_id
    AND blocked.pull_request_number = review_jobs.pull_request_number
    AND lower(blocked.head_sha) = lower(review_jobs.head_sha)
    AND blocked.review_config_id = review_jobs.review_config_id
    AND (review_jobs.policy_digest IS NULL OR blocked.policy_digest = review_jobs.policy_digest)
    AND blocked.checkout_policy_digest = '${CHECKOUT_POLICY_DIGEST}'
)`;

const RECLAIMABLE_UNDISPATCHED_SQL = `WHERE state='RESERVED' AND descriptor_digest IS NULL
      AND NOT EXISTS (SELECT 1 FROM environment_requeue_items pending WHERE pending.claim_token=compute_environment_reservations.claim_token AND pending.state='checking')
      AND NOT EXISTS (SELECT 1 FROM review_jobs j
        WHERE j.id=compute_environment_reservations.job_id
          AND j.claim_token=compute_environment_reservations.claim_token AND j.state='RUNNING'
          AND (compute_environment_reservations.environment_id<>'local' OR j.lease_expires_at>?))`;

// Claim-candidate eligibility shared by the scheduler and read-only wait reasons.
// They correlate with `review_jobs`, `repositories` and the selected `latest_ci`.
// Resolve latest CI once per queued job; see claimNextReviewJob.
const CLAIM_LATEST_CI_JOIN_SQL = `JOIN repositories ON repositories.id = review_jobs.repository_id
      LEFT JOIN ci_snapshots AS latest_ci ON latest_ci.rowid = (
        SELECT MAX(current.rowid) FROM ci_snapshots AS current
        WHERE current.repository_id = review_jobs.repository_id
          AND current.pull_request_number = review_jobs.pull_request_number
          AND (repositories.review_config_id IS NULL OR current.review_config_id IS NULL OR current.review_config_id = repositories.review_config_id)
          AND (repositories.policy_digest IS NULL OR current.policy_digest IS NULL OR current.policy_digest = repositories.policy_digest)
      )`;
const CLAIM_JOB_COLUMNS_SQL = `review_jobs.id, review_jobs.repository_id, review_jobs.pull_request_number,
        review_jobs.head_sha, review_jobs.base_sha, review_jobs.review_config_id,
        review_jobs.state, review_jobs.priority, review_jobs.requested_at,
        review_jobs.evidence_epoch, review_jobs.request_epoch,
        review_jobs.ci_fingerprint, review_jobs.policy_digest,
        review_jobs.observed_description_digest, review_jobs.projection_digest,
        review_jobs.completion_code, review_jobs.retry_not_before, review_jobs.request_authority,
        review_jobs.ci_snapshot_id,
        repositories.managed AS managed,
        repositories.require_passed_ci AS require_passed_ci,
        CASE WHEN repositories.require_passed_ci = 1 THEN latest_ci.id ELSE review_jobs.ci_snapshot_id END AS authorization_id,
        CASE WHEN repositories.require_passed_ci = 1 THEN latest_ci.authorization_fingerprint ELSE review_jobs.ci_fingerprint END AS authorization_fingerprint,
        latest_ci.rowid AS authorization_rowid`;
// Paused repositories only remain candidates for exact sealed recovery paths.
const CLAIM_SSH_CANDIDATE_SCOPE_SQL = `(repositories.managed = 1 OR EXISTS (
          SELECT 1 FROM action_reservations candidate
          JOIN review_publication_intents AS candidate_intents ON candidate_intents.id = candidate.publication_intent_id
          WHERE candidate.owner_job_id=review_jobs.id AND candidate.owner_job_epoch IS review_jobs.evidence_epoch
            AND candidate.state IN ('PENDING','DEFERRED','RELEASED','RESERVED')
            AND candidate.publication_protocol IS NULL AND candidate.publication_target IS NULL
            AND candidate.post_fenced_at IS NULL AND candidate.confirmed_at IS NULL AND candidate.absent_at IS NULL
            AND candidate_intents.identity_version = 2 AND candidate_intents.channel = 'review'
            AND candidate_intents.source_tree_id IS NULL
            AND candidate_intents.state IN ('PENDING','DEFERRED','RELEASED','ACTIVE')
        ) OR EXISTS (
          SELECT 1 FROM review_runs lineage_run
          JOIN environment_requeue_items lineage ON lineage.job_id=lineage_run.job_id
            AND lineage.claim_token=lineage_run.id AND lineage.attempt=lineage_run.attempt
          WHERE lineage_run.job_id=review_jobs.id AND lineage_run.evidence_epoch=review_jobs.evidence_epoch
            AND lineage_run.outcome_code='sealed_result_recovery'
            AND lineage.state='excluded' AND lineage.reason='completed_or_publication_owned'
        ))`;
// Holds that keep a queued head out of every claim while they last.
const CLAIM_QUEUE_HOLDS_SQL = `NOT EXISTS (SELECT 1 FROM active_local_unknown_result_holds_v1 hold
          WHERE hold.repository_id=review_jobs.repository_id AND hold.pull_request_number=review_jobs.pull_request_number
            AND lower(hold.head_sha)=lower(review_jobs.head_sha))
        AND NOT EXISTS (SELECT 1 FROM environment_requeue_items pending
          JOIN review_jobs original ON original.id=pending.job_id
          WHERE pending.state='checking' AND original.repository_id=review_jobs.repository_id
            AND original.pull_request_number=review_jobs.pull_request_number)`;
// Legacy rows with no usable description are cancelled before candidate selection.
const INVALID_CLAIM_DESCRIPTION_SQL = `(observed_description_digest IS NULL
  OR length(observed_description_digest) <> 64
  OR observed_description_digest GLOB '*[^0-9a-f]*'
  OR projection_digest IS NULL
  OR length(projection_digest) <> 64
  OR projection_digest GLOB '*[^0-9a-f]*')`;
/**
 * Operator stop/release events and durable cancellation records, newest per
 * pull request. A stop holds only the head it stopped (`headSha`); a later
 * stop or Retry on the same pull request supersedes it. A release remains
 * an acknowledgment even after the job is rewritten.
 */
function readActiveOperatorStops(database: ParangDatabase): readonly ActiveOperatorStop[] {
  const rows = database.sqlite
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

const NO_PRIOR_PUBLICATION_SQL = `NOT EXISTS (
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
        )`;
// A late writer can queue a replacement before claim recovery cancels it.
function waitReasonCandidates(
  database: ParangDatabase,
  ids: readonly string[],
  activeStops?: readonly ActiveOperatorStop[],
): ReadonlySet<string> {
  if (ids.length === 0 || new ComputeEnvironmentStore(database).admissionHold().held) return new Set();
  const key = (repo: string, pr: number, head: string) => JSON.stringify([repo, pr, head.toLowerCase()]);
  const stopped = new Set(
    (activeStops ?? readActiveOperatorStops(database)).map((stop) =>
      key(stop.repositoryId, stop.pullRequestNumber, stop.headSha),
    ),
  );
  const rows = database.sqlite
    .query<{ id: string; repository_id: string; pull_request_number: number; head_sha: string }, [string]>(
      `SELECT id, repository_id, pull_request_number, head_sha FROM review_jobs
     WHERE id IN (SELECT value FROM json_each(?)) AND state='QUEUED'
       AND NOT ${INVALID_CLAIM_DESCRIPTION_SQL}
       AND ${CLAIM_QUEUE_HOLDS_SQL} AND ${NO_PRIOR_PUBLICATION_SQL}`,
    )
    .all(JSON.stringify(ids));
  return new Set(
    rows
      .filter((row) => !stopped.has(key(row.repository_id, row.pull_request_number, row.head_sha)))
      .map((row) => row.id),
  );
}

// Current authority for a fresh claim. Its one parameter is the claim time.
const CLAIM_AUTHORITY_SQL = `(review_jobs.request_authority = 'manual' OR NOT ${checkoutPolicyBlockedHeadSql})
        AND (review_jobs.retry_not_before IS NULL OR review_jobs.retry_not_before <= ?)
        AND (repositories.review_config_id IS NULL OR review_jobs.review_config_id = repositories.review_config_id)
        AND (repositories.policy_digest IS NULL OR review_jobs.policy_digest IS NULL OR review_jobs.policy_digest = repositories.policy_digest)
        -- Stale heads are fenced by the authenticated current PR request when
        -- one is open, independently of optional CI snapshots. Without an open
        -- projection, retain the compatible snapshot head fence. Required CI
        -- still requires an exact-head passing observation below.
        AND (
          (repositories.require_passed_ci = 1
            AND (latest_ci.id IS NULL OR lower(latest_ci.head_sha) = lower(review_jobs.head_sha)))
          OR (repositories.require_passed_ci = 0
            AND (
              EXISTS (
                SELECT 1 FROM review_requests AS current_request
                WHERE current_request.repository_id = review_jobs.repository_id
                  AND current_request.pull_request_number = review_jobs.pull_request_number
                  AND current_request.cleared_at IS NULL
                  AND lower(current_request.head_sha) = lower(review_jobs.head_sha)
              )
              OR (
                NOT EXISTS (
                  SELECT 1 FROM review_requests AS current_request
                  WHERE current_request.repository_id = review_jobs.repository_id
                    AND current_request.pull_request_number = review_jobs.pull_request_number
                    AND current_request.cleared_at IS NULL
                )
                AND (latest_ci.id IS NULL OR lower(latest_ci.head_sha) = lower(review_jobs.head_sha))
              )
            ))
        )
        AND (repositories.require_passed_ci = 0 OR (
          latest_ci.id IS NOT NULL
          -- Select the latest compatible observation before checking its authority:
          -- an unbound observation must not resurrect an older passing snapshot.
          AND (
            review_jobs.request_authority = 'manual'
            OR (
              latest_ci.review_config_id = repositories.review_config_id
              AND latest_ci.policy_digest = repositories.policy_digest
              AND latest_ci.running = 0
              AND latest_ci.status = 'PASSED'
              AND latest_ci.ci_evaluator_version = 1
              AND latest_ci.rollup_state = 'SUCCESS'
              AND latest_ci.ci_policy_result = 'SATISFIED'
            )
          )
        ))
        -- CI Off keeps its own sealed fingerprint and never adopts an optional
        -- CI row. A DB-only identity rotation revives the destination row
        -- without a current PR observation fingerprint, so the replacement
        -- stays unclaimable until a fresh observation revalidates it.
        AND (
          repositories.require_passed_ci = 1
          OR review_jobs.request_authority = 'manual'
          OR review_jobs.ci_fingerprint IS NOT NULL
        )
        AND (review_jobs.request_authority = 'auto_self' OR NOT EXISTS (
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
                AND COALESCE(review_jobs.request_epoch, '') NOT GLOB '1970-01-01T00:00:00.[0-9][0-9][0-9][0-9]*Z'
                AND lower(completed.head_sha) = lower(review_jobs.head_sha)
                AND julianday(CASE WHEN review_jobs.request_epoch IS NULL THEN review_jobs.requested_at
                  ELSE review_jobs.request_epoch END) <= julianday(completed.submitted_at)
                AND NOT EXISTS (
                  SELECT 1 FROM review_requests AS newer_request
                  WHERE newer_request.repository_id = review_jobs.repository_id
                    AND newer_request.pull_request_number = review_jobs.pull_request_number
                    AND lower(newer_request.head_sha) = lower(review_jobs.head_sha)
                    AND (newer_request.request_epoch GLOB '1970-01-01T00:00:00.[0-9][0-9][0-9][0-9]*Z'
                      OR COALESCE(julianday(newer_request.request_epoch), julianday(newer_request.requested_at), julianday(newer_request.observed_at))
                        > julianday(completed.submitted_at))
                ))
            )
            AND completed.rowid = (SELECT MAX(current.rowid) FROM completed_review_snapshots AS current
              WHERE current.repository_id = completed.repository_id AND current.pull_request_number = completed.pull_request_number)
        ))
        AND ${NO_PRIOR_PUBLICATION_SQL}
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
        ))`;

/** A queued job named by a wait reason. */
export interface QueuedWaitSubject {
  readonly id: string;
  readonly repositoryId: string;
}

/** Whether a CI observation's display evidence is still current; a CI read always stamps it. */
function ciDisplayEvidenceCurrent(
  ci: { readonly display_ci_observed_at: string | null; readonly display_ci_lifetime_ms: number | null },
  at: number,
): boolean {
  return (
    ci.display_ci_observed_at !== null &&
    displayEvidenceFresh(ci.display_ci_observed_at, at, ci.display_ci_lifetime_ms ?? undefined)
  );
}

/**
 * Queued jobs that would be claim candidates but for the remote source-preparation bound on
 * every eligible environment. Read-only: it shares the claim's candidate predicates and compute
 * projections, and never claims, reserves or releases anything. Non-candidates are discarded
 * before any environment projection; a fixed number of reads, whatever the number of subjects;
 * any other or unknown obstacle names no reason.
 */
export function queuedSourcePreparationWaits(
  database: ParangDatabase,
  subjects: readonly QueuedWaitSubject[],
  at: string = now(),
): ReadonlySet<string> {
  if (subjects.length === 0) return new Set();
  const claimCandidates = new Set(
    database.sqlite
      .query<{ id: string }, [string, string]>(
        `SELECT review_jobs.id FROM review_jobs
        ${CLAIM_LATEST_CI_JOIN_SQL}
        WHERE review_jobs.id IN (SELECT value FROM json_each(?))
          AND review_jobs.state = 'QUEUED'
          AND repositories.managed = 1
          AND NOT ${INVALID_CLAIM_DESCRIPTION_SQL}
          -- Publication-owned, sealed-recovery and no-start retry lineages have
          -- claim checks of their own; never attribute their wait to preparation.
          AND COALESCE(review_jobs.completion_code, '') NOT IN ('remote_not_started','remote_drained_without_result')
          AND NOT EXISTS (SELECT 1 FROM action_reservations AS owned
            WHERE owned.owner_job_id = review_jobs.id AND owned.owner_job_epoch IS review_jobs.evidence_epoch)
          AND NOT EXISTS (SELECT 1 FROM review_runs AS recovered
            WHERE recovered.job_id = review_jobs.id AND recovered.evidence_epoch IS review_jobs.evidence_epoch
              AND recovered.outcome_code = 'sealed_result_recovery')
          AND ${CLAIM_QUEUE_HOLDS_SQL}
          AND ${CLAIM_AUTHORITY_SQL}`,
      )
      .all(JSON.stringify(subjects.map((subject) => subject.id)), at)
      .map((row) => row.id),
  );
  if (claimCandidates.size === 0) return new Set();
  const environments = new ComputeEnvironmentStore(database);
  if (environments.admissionHold().held) return new Set();
  // Claim first frees undispatched reservations. Until then the capacity
  // snapshot may understate available lanes; don't assert an exclusive cause.
  if (
    database.sqlite
      .query(`SELECT 1 FROM compute_environment_reservations ${RECLAIMABLE_UNDISPATCHED_SQL} LIMIT 1`)
      .get(at)
  )
    return new Set();
  const eligible = environments.listEligible(at);
  // Nothing has a free lane: the wait is for capacity, not for preparation.
  if (eligible.length === 0) return new Set();
  const preparations = environments.remotePreparations();
  const blocked = subjects.filter(
    (subject) =>
      claimCandidates.has(subject.id) && eligible.every((environment) => !preparations.hasRoom(environment.id)),
  );
  return new Set(blocked.map((subject) => subject.id));
}

/**
 * The source-preparation wait reason for each queued job, for CLI rows. A current conflict on
 * the confirmed head is the card's own state and names no wait reason; failed required CI is
 * carried by its badge and gate, not as extra text. Two queries plus one compute projection
 * for any number of jobs; never writes.
 */
export function readQueuedJobWaitReasons(
  database: ParangDatabase,
  candidates: readonly QueuedWaitSubject[],
  at: number = Date.now(),
): ReadonlyMap<string, QueuedWaitReason> {
  const reasons = new Map<string, QueuedWaitReason>();
  const eligible = waitReasonCandidates(
    database,
    candidates.map((row) => row.id),
  );
  const subjects = candidates.filter((row) => eligible.has(row.id));
  if (subjects.length === 0) return reasons;
  const sameHead = (left: string, right: string) => left.toLowerCase() === right.toLowerCase();
  const commitId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
  // The Overview's CONFLICTING card, per job: a confirmed, fenced, unrevoked current head,
  // and a display committed for exactly this job's authority and still current at `at`.
  const conflicting = new Set(
    database.sqlite
      .query<
        MergeabilityJobIdentity & {
          repository_id: string;
          pull_request_number: number;
          repository_provider: string;
          repository_github_host: string | null;
          repository_review_config_id: string | null;
          repository_policy_digest: string | null;
          repository_require_passed_ci: number;
          repository_required_ci_checks: string;
          repository_ci_source: string;
          request_head_sha: string | null;
          request_request_epoch: string | null;
          request_requested_at: string | null;
          request_request_authority: "assignment" | "auto_self" | null;
          request_auto_self_review_user_id: string | null;
          request_auto_self_review_host: string | null;
          request_cleared_at: string | null;
          display_authority_digest: string | null;
          display_head_sha: string | null;
          display_base_sha: string | null;
          display_mergeability: "CONFLICTING" | null;
          display_observed_at: string | null;
          display_expires_at: string | null;
          confirmed_head_sha: string;
          confirmation_id: string;
          fence_nonce: string;
        },
        [string]
      >(
        `SELECT jobs.id, jobs.repository_id, jobs.pull_request_number, jobs.head_sha, jobs.base_sha,
          jobs.review_config_id, jobs.policy_digest, jobs.request_authority, jobs.request_epoch,
          jobs.evidence_epoch, jobs.observed_description_digest, jobs.projection_digest, jobs.state,
          jobs.completion_code,
          repositories.provider AS repository_provider, repositories.github_host AS repository_github_host,
          repositories.review_config_id AS repository_review_config_id,
          repositories.policy_digest AS repository_policy_digest,
          repositories.require_passed_ci AS repository_require_passed_ci,
          repositories.required_ci_checks AS repository_required_ci_checks,
          repositories.ci_source AS repository_ci_source,
          requests.head_sha AS request_head_sha, requests.request_epoch AS request_request_epoch,
          requests.requested_at AS request_requested_at,
          requests.request_authority AS request_request_authority,
          requests.auto_self_review_user_id AS request_auto_self_review_user_id,
          requests.auto_self_review_host AS request_auto_self_review_host,
          requests.cleared_at AS request_cleared_at,
          display.authority_digest AS display_authority_digest, display.head_sha AS display_head_sha,
          display.base_sha AS display_base_sha, display.mergeability AS display_mergeability,
          display.observed_at AS display_observed_at, display.expires_at AS display_expires_at,
          heads.head_sha AS confirmed_head_sha, heads.confirmation_id, heads.fence_nonce
        FROM review_jobs AS jobs
        JOIN repositories ON repositories.id = jobs.repository_id
        LEFT JOIN review_requests AS requests ON requests.repository_id = jobs.repository_id
          AND requests.pull_request_number = jobs.pull_request_number
        JOIN pull_request_mergeability_display_v1 AS display ON display.repository_id = jobs.repository_id
          AND display.pull_request_number = jobs.pull_request_number AND display.mergeability = 'CONFLICTING'
        JOIN dashboard_current_heads AS heads ON heads.repository_id = jobs.repository_id
          AND heads.pull_request_number = jobs.pull_request_number AND heads.head_sha IS NOT NULL
          AND heads.confirmed_at IS NOT NULL AND heads.fence_nonce IS NOT NULL
          AND heads.committed_generation = heads.generation AND heads.conflict_revocation IS NULL
        WHERE jobs.id IN (SELECT value FROM json_each(?)) AND jobs.state = 'QUEUED'`,
      )
      .all(JSON.stringify(subjects.map((subject) => subject.id)))
      .filter((row) => {
        if (
          !commitId.test(row.head_sha) ||
          !commitId.test(row.base_sha) ||
          !sameHead(row.confirmed_head_sha, row.head_sha) ||
          readDashboardHeadFence(database, row.repository_id, row.pull_request_number, row.confirmation_id) !==
            row.fence_nonce
        )
          return false;
        const display = {
          authority_digest: row.display_authority_digest,
          head_sha: row.display_head_sha,
          base_sha: row.display_base_sha,
          mergeability: row.display_mergeability,
          observed_at: row.display_observed_at,
          expires_at: row.display_expires_at,
        };
        const authority = {
          authorityDigest: waitingMergeabilityAuthorityDigest(
            row.repository_id,
            row.pull_request_number,
            row.head_sha,
            {
              provider: row.repository_provider,
              github_host: row.repository_github_host,
              review_config_id: row.repository_review_config_id,
              policy_digest: row.repository_policy_digest,
              require_passed_ci: row.repository_require_passed_ci,
              required_ci_checks: row.repository_required_ci_checks,
              ci_source: row.repository_ci_source,
            },
            row.request_head_sha === null || row.request_request_authority === null
              ? null
              : {
                  head_sha: row.request_head_sha,
                  request_epoch: row.request_request_epoch,
                  requested_at: row.request_requested_at,
                  request_authority: row.request_request_authority,
                  auto_self_review_user_id: row.request_auto_self_review_user_id,
                  auto_self_review_host: row.request_auto_self_review_host,
                  cleared_at: row.request_cleared_at,
                },
            row,
          ),
          headSha: row.head_sha.toLowerCase(),
          baseSha: row.base_sha.toLowerCase(),
        };
        return mergeabilityDisplayMatches(display, authority) && mergeabilityDisplayConflictCurrent(display, at);
      })
      .map((row) => row.id),
  );
  const unconflicted = subjects.filter((subject) => !conflicting.has(subject.id));
  if (unconflicted.length === 0) return reasons;
  for (const id of queuedSourcePreparationWaits(database, unconflicted, new Date(at).toISOString()))
    reasons.set(id, QUEUED_WAIT_REASONS.SOURCE_PREPARATION);
  return reasons;
}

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

/** Exact-principal, retained positive COMMENT evidence; never infer legacy provenance. */
export function autoSelfReviewCoverageSql(identity: {
  repositoryId: string;
  pullRequestNumber: string;
  headSha: string;
  userId: string;
  host: string;
}): string {
  return `(EXISTS (
    SELECT 1 FROM completed_review_snapshots AS history
    WHERE history.repository_id = ${identity.repositoryId}
      AND history.pull_request_number = ${identity.pullRequestNumber}
      AND lower(history.head_sha) = lower(${identity.headSha})
      AND history.publisher_user_id = ${identity.userId} AND history.github_host = ${identity.host}
      AND history.status IN ('RESOLVED','MERGED')
      AND history.review_state = 'COMMENTED' AND history.verified_comment_review = 1
      AND julianday(history.submitted_at) IS NOT NULL
  ) OR EXISTS (
    SELECT 1 FROM review_publication_intents AS published
    JOIN action_reservations AS confirmed ON confirmed.publication_intent_id = published.id
      AND confirmed.identity_digest = published.identity_digest AND confirmed.action_key = published.action_key
    WHERE published.repository_id = ${identity.repositoryId}
      AND published.pull_request_number = ${identity.pullRequestNumber}
      AND lower(published.head_sha) = lower(${identity.headSha})
      AND published.publisher_user_id = ${identity.userId} AND published.publisher_host = ${identity.host}
      AND published.identity_version = 2 AND published.channel = 'review' AND published.state = 'CONFIRMED'
      AND confirmed.repository_id = published.repository_id
      AND confirmed.pull_request_number = published.pull_request_number
      AND lower(confirmed.head_sha) = lower(published.head_sha)
      AND confirmed.owner_job_epoch = published.evidence_epoch
      AND confirmed.state = 'CONFIRMED' AND confirmed.publication_target = 'pr_comment'
      AND confirmed.publication_protocol = 'github_review_v1'
      AND CASE WHEN json_valid(confirmed.detail_json) THEN
        json_extract(confirmed.detail_json, '$.reviewState') = 'COMMENTED'
        AND lower(json_extract(confirmed.detail_json, '$.reviewHeadSha')) = lower(published.head_sha)
        AND json_type(confirmed.detail_json, '$.reviewId') = 'integer'
        AND json_extract(confirmed.detail_json, '$.reviewId') > 0
        AND julianday(json_extract(confirmed.detail_json, '$.submittedAt')) IS NOT NULL
      END
  ))`;
}

// Deferred reads cannot reserve a SQLite generation until the delivery is accepted.
// Order concurrent observations locally, using a shared time origin for separate
// controller processes. A committed watermark is a lower bound after a restart.
let lastDeferredReadOrder = 0;

interface DeferredDashboardHeadRead {
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  readonly capturedGeneration: number;
  readonly readOrder: number;
  readonly nonce: string;
  readonly revision: number;
}

export class RepositoryWork extends RepositoryLifecycle {
  readonly computeEnvironments = new ComputeEnvironmentStore(this.database);
  /** Page handles live only in this process: a restart expires every displayed page. */
  private readonly executionHistory = new DashboardExecutionHistory(this.database.sqlite, (keys) =>
    this.dashboardReviewExecutionsByKey(keys),
  );

  /** Replay keys are bound to the exact confirmation snapshot, including its revision. */
  beginEnvironmentRequeue(
    id: string,
    environmentId: string,
    revision: number,
    targets: readonly EnvironmentRequeueConfirmationTarget[],
  ): EnvironmentRequeueOperation {
    if (
      !id ||
      id.length > 255 ||
      !Number.isSafeInteger(revision) ||
      revision < 1 ||
      targets.length > 1000 ||
      targets.some(
        (t) =>
          !t.jobId ||
          t.jobId.length > 255 ||
          !Number.isSafeInteger(t.attempt) ||
          t.attempt < 1 ||
          !Number.isSafeInteger(t.pullRequestNumber) ||
          t.pullRequestNumber < 1,
      )
    )
      throw new TypeError("Invalid environment requeue request");
    const ordered = [...targets].sort((a, b) => a.jobId.localeCompare(b.jobId) || a.attempt - b.attempt);
    if (ordered.some((t, i) => i > 0 && t.jobId === ordered[i - 1]!.jobId && t.attempt === ordered[i - 1]!.attempt))
      throw new TypeError("Duplicate environment requeue target");
    const snapshot = canonicalizeJson(
      ordered.map((t) => ({ jobId: t.jobId, attempt: t.attempt, pullRequestNumber: t.pullRequestNumber })),
    );
    return this.database.transaction(() => {
      const existing = this.database.sqlite
        .query<{ environment_id: string; environment_revision: number; targets_json: string }, [string]>(
          "SELECT environment_id,environment_revision,targets_json FROM environment_requeue_operations WHERE id=?",
        )
        .get(id);
      if (existing) {
        if (
          existing.environment_id !== environmentId ||
          existing.environment_revision !== revision ||
          existing.targets_json !== snapshot
        )
          throw new TypeError("Requeue operation identity already belongs to a different confirmation");
        return this.getEnvironmentRequeue(id)!;
      }
      const environment = this.database.sqlite
        .query<{ enabled: number; revision: number; removed_at: string | null }, [string]>(
          "SELECT enabled,revision,removed_at FROM compute_environments WHERE id=?",
        )
        .get(environmentId);
      if (
        !environment ||
        environment.enabled !== 0 ||
        environment.revision !== revision ||
        environment.removed_at !== null
      )
        throw new TypeError("Environment changed since confirmation");
      this.database.sqlite
        .query("INSERT INTO environment_requeue_operations VALUES (?,?,?,?,?)")
        .run(id, environmentId, revision, snapshot, now());
      for (const target of ordered) {
        const row = this.database.sqlite
          .query<{ claim_token: string }, [string, number, string, number]>(`SELECT j.claim_token
          FROM review_jobs j JOIN review_runs run ON run.id=j.claim_token AND run.job_id=j.id
          JOIN compute_environment_reservations r ON r.claim_token=run.id AND r.job_id=j.id
          WHERE j.id=? AND run.attempt=? AND r.environment_id=? AND j.pull_request_number=? AND r.state<>'RELEASED' AND j.state='RUNNING' AND run.state='RUNNING'
            AND r.accepted_at IS NULL AND r.result_digest IS NULL AND r.seal_identity_digest IS NULL
            AND NOT EXISTS (SELECT 1 FROM action_reservations a WHERE
              (a.owner_job_id=j.id AND a.owner_job_epoch IS j.evidence_epoch) OR
              (a.repository_id=j.repository_id AND a.pull_request_number=j.pull_request_number
                AND lower(a.head_sha)=lower(j.head_sha) AND a.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED')))
            AND NOT EXISTS (SELECT 1 FROM compute_negative_result_receipts n WHERE n.claim_token=run.id)
            AND NOT EXISTS (SELECT 1 FROM compute_orphan_result_receipts n WHERE n.claim_token=run.id)
            AND NOT EXISTS (SELECT 1 FROM remote_worktree_custody c WHERE c.claim_token=run.id AND c.result_digest IS NOT NULL)
            AND NOT EXISTS (SELECT 1 FROM environment_requeue_items i WHERE i.claim_token=run.id AND i.state='checking')`)
          .get(target.jobId, target.attempt, environmentId, target.pullRequestNumber);
        this.database.sqlite
          .query(
            "INSERT INTO environment_requeue_items (operation_id,job_id,attempt,pull_request_number,claim_token,state,reason) VALUES (?,?,?,?,?,?,?)",
          )
          .run(
            id,
            target.jobId,
            target.attempt,
            target.pullRequestNumber,
            row?.claim_token ?? null,
            row ? "checking" : "excluded",
            row ? null : "stale_or_publication_owned",
          );
      }
      return this.getEnvironmentRequeue(id)!;
    });
  }

  getEnvironmentRequeue(id: string): EnvironmentRequeueOperation | null {
    const operation = this.database.sqlite
      .query<{ id: string; environment_id: string; environment_revision: number }, [string]>(
        "SELECT id,environment_id,environment_revision FROM environment_requeue_operations WHERE id=?",
      )
      .get(id);
    if (!operation) return null;
    const items = this.database.sqlite
      .query<
        {
          job_id: string;
          attempt: number;
          pull_request_number: number;
          state: "checking" | "requeued" | "excluded";
          reason: string | null;
        },
        [string]
      >(
        "SELECT job_id,attempt,pull_request_number,state,reason FROM environment_requeue_items WHERE operation_id=? ORDER BY job_id,attempt",
      )
      .all(id);
    return {
      id: operation.id,
      environmentId: operation.environment_id,
      environmentRevision: operation.environment_revision,
      items: items.map((item) => ({
        jobId: item.job_id,
        attempt: item.attempt,
        pullRequestNumber: item.pull_request_number,
        state: item.state,
        reason: item.reason,
      })),
    };
  }

  listEnvironmentRequeueTargets(
    environmentId: string,
  ): { jobId: string; attempt: number; pullRequestNumber: number }[] {
    const rows = this.database.sqlite
      .query<{ job_id: string; attempt: number; pull_request_number: number }, [string]>(
        `SELECT j.id AS job_id,run.attempt,j.pull_request_number FROM review_jobs j
       JOIN review_runs run ON run.id=j.claim_token AND run.job_id=j.id AND run.state='RUNNING'
       JOIN compute_environment_reservations r ON r.claim_token=run.id AND r.job_id=j.id
       WHERE j.state='RUNNING' AND r.environment_id=? AND r.state<>'RELEASED'
         AND NOT EXISTS (SELECT 1 FROM environment_requeue_items i
           WHERE i.job_id=j.id AND i.attempt=run.attempt AND i.claim_token=run.id AND i.state='checking')
       ORDER BY j.id,run.attempt LIMIT 1001`,
      )
      .all(environmentId);
    if (rows.length > 1000) throw new RangeError("Too many running attempts for one confirmation");
    return rows.map((row) => ({ jobId: row.job_id, attempt: row.attempt, pullRequestNumber: row.pull_request_number }));
  }

  listEnvironmentRequeues(environmentId: string): EnvironmentRequeueOperation[] {
    const rows = this.database.sqlite
      .query<{ id: string }, [string, string]>(
        `SELECT o.id FROM environment_requeue_operations o
         WHERE o.environment_id=? AND (
           EXISTS (SELECT 1 FROM environment_requeue_items i WHERE i.operation_id=o.id AND i.state='checking')
           OR o.id IN (
             SELECT terminal.id FROM environment_requeue_operations terminal
             WHERE terminal.environment_id=? AND NOT EXISTS (
               SELECT 1 FROM environment_requeue_items i WHERE i.operation_id=terminal.id AND i.state='checking'
             )
             ORDER BY terminal.rowid DESC LIMIT 100
           )
         )
         ORDER BY o.rowid DESC`,
      )
      .all(environmentId, environmentId);
    return rows.map((row) => this.getEnvironmentRequeue(row.id)!);
  }

  listCheckingEnvironmentRequeues(
    limit: number,
    after = 0,
  ): {
    cursor: number;
    operationId: string;
    environmentId: string;
    jobId: string;
    attempt: number;
    claimToken: string;
  }[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000 || !Number.isSafeInteger(after) || after < 0)
      throw new TypeError("Invalid checking item page");
    const rows = this.database.sqlite
      .query<
        {
          cursor: number;
          operation_id: string;
          environment_id: string;
          job_id: string;
          attempt: number;
          claim_token: string;
        },
        [number, number]
      >(
        `SELECT i.rowid AS cursor,i.operation_id,o.environment_id,i.job_id,i.attempt,i.claim_token FROM environment_requeue_items i
       JOIN environment_requeue_operations o ON o.id=i.operation_id
       WHERE i.state='checking' AND i.claim_token IS NOT NULL AND i.rowid>? ORDER BY i.rowid LIMIT ?`,
      )
      .all(after, limit);
    return rows.map((row) => ({
      cursor: row.cursor,
      operationId: row.operation_id,
      environmentId: row.environment_id,
      jobId: row.job_id,
      attempt: row.attempt,
      claimToken: row.claim_token,
    }));
  }

  isCheckingEnvironmentRequeue(claimToken: string): boolean {
    return (
      this.database.sqlite
        .query("SELECT 1 FROM environment_requeue_items WHERE claim_token=? AND state='checking'")
        .get(claimToken) !== null
    );
  }

  getCheckingEnvironmentRequeue(claimToken: string): { operationId: string; jobId: string; attempt: number } | null {
    const item = this.database.sqlite
      .query<{ operation_id: string; job_id: string; attempt: number }, [string]>(
        "SELECT operation_id,job_id,attempt FROM environment_requeue_items WHERE claim_token=? AND state='checking'",
      )
      .get(claimToken);
    return item ? { operationId: item.operation_id, jobId: item.job_id, attempt: item.attempt } : null;
  }

  /** Fence an authenticated read even if the subsequent SQLite capture is busy. */
  writeDashboardHeadFence(repositoryId: string, pullRequestNumber: number): ReturnType<typeof writeDashboardHeadFence> {
    return writeDashboardHeadFence(this.database, repositoryId, pullRequestNumber);
  }

  /** A failed nonce replacement can leave the previous token readable. */
  invalidateDashboardHeadRead(repositoryId: string, pullRequestNumber: number, managementRevision: number): true {
    if (discardDashboardHeadFence(this.database, repositoryId, pullRequestNumber)) return true;
    return this.database.withoutBusyWait(() => {
      this.database.sqlite
        .query(`UPDATE dashboard_current_heads SET generation=generation+1, fence_nonce=NULL,
        confirmed_at=NULL, head_sha=NULL WHERE repository_id=? AND pull_request_number=? AND EXISTS (
          SELECT 1 FROM repositories WHERE id=?1 AND managed=1 AND management_revision=?)`)
        .run(repositoryId, pullRequestNumber, managementRevision);
      return true as const;
    });
  }

  /** Webhook reads must not mutate the cache before claim acceptance. */
  captureDeferredDashboardHeadRead(
    repositoryId: string,
    pullRequestNumber: number,
  ): DeferredDashboardHeadRead | undefined {
    const snapshot = this.database.tryWithoutBusyWait(() =>
      this.database.sqlite
        .query<DeferredDashboardHeadRead, [string, number]>(`SELECT h.repository_id AS repositoryId,
        h.pull_request_number AS pullRequestNumber, h.captured_generation AS capturedGeneration,
        h.deferred_read_order AS readOrder, h.fence_nonce AS nonce, r.management_revision AS revision
        FROM dashboard_current_heads h JOIN repositories r ON r.id=h.repository_id
        WHERE h.repository_id=? AND h.pull_request_number=? AND r.managed=1 AND h.fence_nonce IS NOT NULL`)
        .get(repositoryId, pullRequestNumber),
    );
    if (!snapshot || readDashboardHeadFence(this.database, repositoryId, pullRequestNumber) !== snapshot.nonce)
      return undefined;
    lastDeferredReadOrder = Math.max(
      lastDeferredReadOrder + 1,
      snapshot.readOrder + 1,
      Math.floor((performance.timeOrigin + performance.now()) * 1000),
    );
    return { ...snapshot, readOrder: lastDeferredReadOrder };
  }

  /** Never confirm. A newer capture remains live unless a newer positive read has already settled. */
  settleDeferredDashboardHeadRead(
    snapshot: DeferredDashboardHeadRead,
    observedHeadSha: string,
    evidence: "settle" | "revoke-only" = "settle",
  ): boolean {
    const { repositoryId, pullRequestNumber, capturedGeneration, readOrder, nonce, revision } = snapshot;
    if (
      !/^[0-9a-f]{40}$/i.test(observedHeadSha) ||
      readDashboardHeadFence(this.database, repositoryId, pullRequestNumber) !== nonce
    )
      return false;
    return (
      this.database.tryWithoutBusyWait(() =>
        this.database.sqlite
          .transaction(() => {
            const settled =
              this.database.sqlite
                .query(`UPDATE dashboard_current_heads SET
      generation=generation+1, settled_generation=captured_generation, deferred_read_order=?5,
      committed_generation=CASE WHEN committed_generation=generation AND lower(head_sha)=lower(?1)
        THEN generation+1 ELSE -1 END,
      confirmed_at=CASE WHEN lower(head_sha)=lower(?1) THEN confirmed_at ELSE NULL END
      WHERE repository_id=?2 AND pull_request_number=?3 AND captured_generation=?4 AND deferred_read_order < ?5
      AND (?8=0 OR (confirmed_at IS NOT NULL AND lower(head_sha)<>lower(?1)))
      AND fence_nonce=?6 AND EXISTS (
        SELECT 1 FROM repositories WHERE id=?2 AND managed=1 AND management_revision=?7)
      RETURNING generation`)
                .get(
                  observedHeadSha,
                  repositoryId,
                  pullRequestNumber,
                  capturedGeneration,
                  readOrder,
                  nonce,
                  revision,
                  evidence === "revoke-only" ? 1 : 0,
                ) !== null;
            // A newer capture is not itself evidence. Only a newer positive settlement
            // supersedes this read; leave the pending capture able to commit.
            const carried =
              settled ||
              this.database.sqlite
                .query(`UPDATE dashboard_current_heads SET
      confirmed_at=CASE WHEN lower(head_sha)<>lower(?1) THEN NULL ELSE confirmed_at END,
      committed_generation=CASE WHEN lower(head_sha)<>lower(?1) THEN -1 ELSE committed_generation END,
      settled_generation=?4, deferred_read_order=?5
      WHERE repository_id=?2 AND pull_request_number=?3 AND captured_generation>?4 AND deferred_read_order<?5
      AND settled_generation<=?4
      AND (?8=0 OR (confirmed_at IS NOT NULL AND lower(head_sha)<>lower(?1))) AND fence_nonce=?6 AND EXISTS (
        SELECT 1 FROM repositories WHERE id=?2 AND managed=1 AND management_revision=?7)
      RETURNING generation`)
                .get(
                  observedHeadSha,
                  repositoryId,
                  pullRequestNumber,
                  capturedGeneration,
                  readOrder,
                  nonce,
                  revision,
                  evidence === "revoke-only" ? 1 : 0,
                ) !== null;
            if (carried) this.clearDriftedMergeabilityDisplay(repositoryId, pullRequestNumber, observedHeadSha);
            return carried;
          })
          .deferred(),
      ) ?? false
    );
  }

  /** A positive head drift retires only the display evidence, never notice or scheduling state. */
  private clearDriftedMergeabilityDisplay(repositoryId: string, pullRequestNumber: number, headSha: string): void {
    this.database.sqlite
      .query(`UPDATE dashboard_current_heads SET conflict_revocation=lower(hex(randomblob(16)))
        WHERE repository_id=?1 AND pull_request_number=?2 AND (
          lower(head_sha)<>lower(?3) OR EXISTS (
            SELECT 1 FROM pull_request_mergeability_display_v1
            WHERE repository_id=?1 AND pull_request_number=?2 AND lower(head_sha)<>lower(?3)
          ) OR EXISTS (
            SELECT 1 FROM review_requests WHERE repository_id=?1 AND pull_request_number=?2
              AND cleared_at IS NULL AND lower(head_sha)<>lower(?3)
          ) OR (NOT EXISTS (
            SELECT 1 FROM review_requests WHERE repository_id=?1 AND pull_request_number=?2 AND cleared_at IS NULL
          ) AND EXISTS (
            SELECT 1 FROM review_jobs WHERE repository_id=?1 AND pull_request_number=?2
              AND state='QUEUED' AND lower(head_sha)<>lower(?3)
          ) AND NOT EXISTS (
            SELECT 1 FROM review_jobs WHERE repository_id=?1 AND pull_request_number=?2
              AND state='QUEUED' AND lower(head_sha)=lower(?3)
          )))`)
      .run(repositoryId, pullRequestNumber, headSha);
  }

  /** Fence a display-only authenticated current-PR read before it starts. */
  captureDashboardHeadRead(repositoryId: string, pullRequestNumber: number): number;
  captureDashboardHeadRead(
    repositoryId: string,
    pullRequestNumber: number,
    managementRevision: number | undefined,
    nonce?: ReturnType<typeof writeDashboardHeadFence>,
  ): number | undefined;
  captureDashboardHeadRead(
    repositoryId: string,
    pullRequestNumber: number,
    managementRevision?: number,
    nonce?: ReturnType<typeof writeDashboardHeadFence>,
  ): number | undefined {
    if (
      managementRevision !== undefined &&
      !this.database.sqlite
        .query("SELECT 1 FROM repositories WHERE id = ? AND managed = 1 AND management_revision = ?")
        .get(repositoryId, managementRevision)
    )
      return undefined;
    const fenceNonce = nonce ?? writeDashboardHeadFence(this.database, repositoryId, pullRequestNumber);
    if (fenceNonce === undefined) throw new Error("Unable to fence dashboard head read");
    return this.database.withoutBusyWait(
      () =>
        this.database.sqlite
          .query<
            { generation: number },
            [string, number, string, number | null, number | null]
          >(`INSERT INTO dashboard_current_heads
        (repository_id, pull_request_number, generation, captured_generation, fence_nonce)
        SELECT ?, ?, 1, 1, ? WHERE ? IS NULL OR EXISTS (
          SELECT 1 FROM repositories WHERE id = ?1 AND managed = 1 AND management_revision = ?
        )
        ON CONFLICT (repository_id, pull_request_number) DO UPDATE SET
          committed_generation = CASE WHEN committed_generation = generation AND head_sha IS NOT NULL AND fence_nonce = excluded.fence_nonce
            THEN generation + 1 ELSE committed_generation END,
          captured_generation = generation + 1,
          generation = generation + 1, fence_nonce = excluded.fence_nonce
        RETURNING generation`)
          .get(repositoryId, pullRequestNumber, fenceNonce, managementRevision ?? null, managementRevision ?? null)
          ?.generation,
    );
  }

  /** Only a differing positive read not superseded by another settlement can revoke a carried badge. */
  revokeCarriedDashboardHead(
    repositoryId: string,
    pullRequestNumber: number,
    generation: number,
    headSha: string,
  ): boolean {
    const carried = this.database.withoutBusyWait(() =>
      this.database.sqlite
        .query<{ confirmation_id: string }, [string, number, number, string]>(
          `SELECT confirmation_id FROM dashboard_current_heads WHERE repository_id=? AND pull_request_number=?
       AND captured_generation >= ?3 AND settled_generation < ?3 AND committed_generation = generation
       AND confirmed_at IS NOT NULL AND lower(head_sha) <> lower(?4)`,
        )
        .get(repositoryId, pullRequestNumber, generation, headSha),
    );
    return (
      !carried || revokeDashboardConfirmation(this.database, repositoryId, pullRequestNumber, carried.confirmation_id)
    );
  }

  /** Commit only an uninterrupted read; a stale differing head can only revoke carried evidence. */
  commitDashboardHeadRead(
    repositoryId: string,
    pullRequestNumber: number,
    generation: number,
    headSha: string,
    managementRevision?: number,
    evidence: "confirm" | "settle" | "revoke-only" = "confirm",
  ): boolean {
    if (!/^[0-9a-f]{40}$/i.test(headSha)) return false;
    const captured = this.database.sqlite
      .query<{ fence_nonce: string | null }, [string, number, number]>(
        "SELECT fence_nonce FROM dashboard_current_heads WHERE repository_id = ? AND pull_request_number = ? AND captured_generation >= ?3 AND settled_generation < ?3",
      )
      .get(repositoryId, pullRequestNumber, generation);
    if (
      !captured?.fence_nonce ||
      readDashboardHeadFence(this.database, repositoryId, pullRequestNumber) !== captured.fence_nonce
    )
      return false;
    return this.database.withoutBusyWait(() =>
      this.database.sqlite
        .transaction(() => {
          const result = this.database.sqlite
            .query<
              { generation: number },
              [string, string, string, number, number, number | null, number | null, number]
            >(
              `UPDATE dashboard_current_heads SET
            confirmation_id = CASE WHEN generation = ?5 AND ?8 = 1 THEN lower(hex(randomblob(16))) ELSE confirmation_id END,
            confirmed_at = CASE WHEN generation = ?5 AND ?8 = 1 THEN ?2
              WHEN lower(head_sha) != lower(?1) THEN NULL ELSE confirmed_at END,
            head_sha = CASE WHEN generation = ?5 AND ?8 = 1 THEN ?1 ELSE head_sha END,
            committed_generation = CASE WHEN generation = ?5 AND ?8 = 1 THEN generation
              WHEN lower(head_sha) != lower(?1) THEN -1 ELSE committed_generation END,
            settled_generation = ?5
          WHERE repository_id = ?3 AND pull_request_number = ?4 AND captured_generation >= ?5
            AND settled_generation < ?5
            AND (?8 <> -1 OR (confirmed_at IS NOT NULL AND lower(head_sha) != lower(?1)))
            AND (?6 IS NULL OR EXISTS (
              SELECT 1 FROM repositories WHERE id = dashboard_current_heads.repository_id
                AND managed = 1 AND management_revision = ?7
            )) RETURNING generation`,
            )
            .get(
              headSha.toLowerCase(),
              now(),
              repositoryId,
              pullRequestNumber,
              generation,
              managementRevision ?? null,
              managementRevision ?? null,
              evidence === "confirm" ? 1 : evidence === "settle" ? 0 : -1,
            );
          if (result) this.clearDriftedMergeabilityDisplay(repositoryId, pullRequestNumber, headSha);
          return evidence === "confirm" && result?.generation === generation;
        })
        .deferred(),
    );
  }

  /** Local preflight only; retryOperatorReview rechecks under its write transaction. */
  reviewJobRepositoryPaused(jobId: string): boolean {
    return (
      this.database.sqlite
        .query<{ managed: number }, [string]>(
          "SELECT repositories.managed FROM review_jobs JOIN repositories ON repositories.id = review_jobs.repository_id WHERE review_jobs.id = ?",
        )
        .get(jobId)?.managed === 0
    );
  }

  /** Serialize observation writes with management pause. Nested writes share this transaction. */
  withManagedRepository<T>(repositoryId: string, write: () => T): T {
    return this.database.transaction(() => {
      if (this.getRepository(repositoryId)?.managed === false) throw new RepositoryPausedError(repositoryId);
      return write();
    });
  }

  /** Commit asynchronous discovery only under the management generation that authorized its reads. */
  withManagedRepositoryRevision<T>(repositoryId: string, revision: number, write: () => T): T | undefined {
    return this.database.transaction(() => {
      const repository = this.getRepository(repositoryId);
      if (!repository || repository.managed === false || repository.managementRevision !== revision) return undefined;
      return write();
    });
  }

  protected override cancelLiveReviewJob(jobId: string, reason: string, completionCode = reason): boolean {
    const cancelled = super.cancelLiveReviewJob(jobId, reason, completionCode);
    if (cancelled) this.releaseUndispatchedComputeReservations();
    return cancelled;
  }

  /** Retain authenticated original-owner journal result identity, without acknowledging its payload. */
  recordEnvironmentRequeueResult(input: {
    claimToken: string;
    jobId: string;
    environmentId: string;
    agentId: string;
    agentIncarnation: string;
    descriptorDigest: string;
    resultDigest: string;
  }): boolean {
    if (!/^[a-f0-9]{64}$/.test(input.resultDigest)) return false;
    return this.database.transaction(() => {
      const exact = this.database.sqlite
        .query(`SELECT 1 FROM compute_environment_reservations r
        JOIN environment_requeue_items i ON i.claim_token=r.claim_token AND i.state='checking'
        WHERE r.claim_token=? AND r.job_id=? AND r.environment_id=? AND r.environment_id<>'local'
          AND r.agent_id=? AND r.agent_incarnation=? AND r.descriptor_digest=?`)
        .get(
          input.claimToken,
          input.jobId,
          input.environmentId,
          input.agentId,
          input.agentIncarnation,
          input.descriptorDigest,
        );
      if (!exact) return false;
      const existing = this.database.sqlite
        .query<{ result_digest: string }, [string]>(
          "SELECT result_digest FROM environment_requeue_remote_results WHERE claim_token=?",
        )
        .get(input.claimToken);
      if (existing) return existing.result_digest === input.resultDigest;
      this.database.sqlite
        .query("INSERT INTO environment_requeue_remote_results VALUES (?,?,?)")
        .run(input.claimToken, input.resultDigest, now());
      return true;
    });
  }

  /** Atomically fence local dispatch and establish custody before runtime may launch. */
  reserveLocalExecution(jobId: string, claimToken: string, descriptorDigest: string): boolean {
    if (!/^[a-f0-9]{64}$/.test(descriptorDigest)) throw new TypeError("Invalid local dispatch descriptor");
    return this.database.transaction(() => {
      const timestamp = now();
      const reservation = this.database.sqlite
        .query(`UPDATE compute_environment_reservations
        SET state='RUNNING',descriptor_digest=?,started_at=?,updated_at=?
        WHERE claim_token=? AND job_id=? AND environment_id='local' AND state='RESERVED'
          AND descriptor_digest IS NULL AND started_at IS NULL AND accepted_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM local_command_attempts_v1 a WHERE a.claim_token=compute_environment_reservations.claim_token)
          AND NOT EXISTS (SELECT 1 FROM environment_requeue_items i WHERE i.claim_token=compute_environment_reservations.claim_token AND i.state='checking')
          AND EXISTS (SELECT 1 FROM review_jobs j JOIN review_runs run ON run.id=j.claim_token AND run.job_id=j.id
            WHERE j.id=compute_environment_reservations.job_id AND j.claim_token=compute_environment_reservations.claim_token
              AND j.state='RUNNING' AND run.state='RUNNING' AND j.lease_expires_at>?) RETURNING claim_token`)
        .get(descriptorDigest, timestamp, timestamp, claimToken, jobId, timestamp);
      if (!reservation) return false;
      const inserted = this.database.sqlite
        .query(`INSERT INTO local_command_attempts_v1 (claim_token,job_id,state)
        VALUES (?,?,'OPEN')`)
        .run(claimToken, jobId);
      if (inserted.changes !== 1) throw new Error("Local dispatch lost its custody registration");
      return true;
    });
  }

  registerLocalCommandCustody(jobId: string, claimToken: string): boolean {
    return (
      this.database.sqlite
        .query(`INSERT INTO local_command_attempts_v1 (claim_token,job_id,state)
      SELECT run.id,run.job_id,'OPEN' FROM review_runs run
      JOIN review_jobs j ON j.id=run.job_id AND j.claim_token=run.id AND j.state='RUNNING'
      WHERE run.id=? AND run.job_id=? AND run.state='RUNNING' AND (
        EXISTS (SELECT 1 FROM compute_environment_reservations r
          WHERE r.claim_token=run.id AND r.job_id=run.job_id AND r.environment_id='local' AND r.state<>'RELEASED')
        OR (run.phase='publication_recovery' AND NOT EXISTS (
          SELECT 1 FROM compute_environment_reservations r WHERE r.claim_token=run.id
        ))
      )
      ON CONFLICT(claim_token) DO NOTHING`)
        .run(claimToken, jobId).changes === 1
    );
  }

  /** Only the live dispatcher, before producer registration or any command, may attest no launch. */
  closeNeverStartedLocalReview(jobId: string, claimToken: string): boolean {
    return this.database.transaction(() => {
      const closed = this.database.sqlite
        .query(`UPDATE local_command_attempts_v1 SET state='CLOSED'
        WHERE job_id=?1 AND claim_token=?2 AND state='OPEN'
          AND EXISTS (SELECT 1 FROM compute_environment_reservations r
            JOIN review_runs run ON run.id=r.claim_token AND run.job_id=r.job_id
            WHERE r.job_id=?1 AND r.claim_token=?2 AND r.environment_id='local' AND r.state='RUNNING'
              AND r.accepted_at IS NULL AND r.result_digest IS NULL AND r.seal_identity_digest IS NULL)
          AND NOT EXISTS (SELECT 1 FROM local_command_executions_v1 WHERE claim_token=?2)
          AND NOT EXISTS (SELECT 1 FROM local_result_handoffs_v1 WHERE claim_token=?2)
          AND NOT EXISTS (SELECT 1 FROM controller_worktree_custody_v1 WHERE claim_token=?2)
          AND NOT EXISTS (SELECT 1 FROM controller_worktree_executions_v1 WHERE claim_token=?2)
          RETURNING claim_token`)
        .get(jobId, claimToken);
      if (!closed) return false;
      const handoff = this.database.sqlite
        .query(`INSERT INTO local_result_handoffs_v1 (job_id,claim_token,attempt,state)
          SELECT job_id,id,attempt,'CLOSED_NO_RESULT' FROM review_runs WHERE job_id=? AND id=? RETURNING claim_token`)
        .get(jobId, claimToken);
      if (!handoff) throw new Error("Local pre-entry closure lost its exact attempt");
      // A Stop cannot enter between this no-launch receipt and release. There
      // is no worktree identity to pass: both custody tables were checked above.
      const item = this.getCheckingEnvironmentRequeue(claimToken);
      if (!item) return this.computeEnvironments.releaseLocalReservationUnlessChecking(claimToken);
      const operation = this.settleEnvironmentRequeue(item.operationId, item, {
        kind: "local_not_started",
        jobId,
        claimToken,
        resultObserved: false,
        workspaceRoot: "",
        checkoutName: "",
      });
      return (
        operation?.items.some(
          (target) => target.jobId === jobId && target.attempt === item.attempt && target.state !== "checking",
        ) ?? false
      );
    });
  }

  /** Register the exact result producer before it can publish or return a result. */
  openLocalResultHandoff(jobId: string, claimToken: string): boolean {
    return (
      this.database.sqlite
        .query(`INSERT INTO local_result_handoffs_v1 (claim_token,job_id,attempt,state)
      SELECT run.id,run.job_id,run.attempt,'OPEN' FROM review_runs run
      JOIN review_jobs j ON j.id=run.job_id AND j.state='RUNNING' AND j.claim_token=run.id
      JOIN local_command_attempts_v1 custody ON custody.claim_token=run.id AND custody.job_id=run.job_id AND custody.state='OPEN'
      WHERE run.id=? AND run.job_id=? AND run.state='RUNNING'
      ON CONFLICT(claim_token) DO NOTHING`)
        .run(claimToken, jobId).changes === 1
    );
  }

  /**
   * Display-only checkpoint: this exact live Local attempt handed its sandboxed
   * checkout to the GJC runner. It grants no execution, custody or result authority.
   */
  recordLocalExecutionAdmission(jobId: string, claimToken: string, admittedAt = now()): boolean {
    // One guarded INSERT is atomic. A busy writer must not delay runner launch.
    return (
      this.database.tryWithoutBusyWait(() => {
        const inserted = this.database.sqlite
          .query(`INSERT INTO local_execution_admissions_v1 (claim_token,job_id,attempt,admitted_at)
        SELECT run.id,run.job_id,run.attempt,? FROM review_runs run
        JOIN review_jobs j ON j.id=run.job_id AND j.claim_token=run.id AND j.state='RUNNING'
        WHERE run.id=? AND run.job_id=? AND run.state='RUNNING' AND run.environment_id='local'
          AND EXISTS (SELECT 1 FROM compute_environment_reservations r
            WHERE r.claim_token=run.id AND r.job_id=run.job_id AND r.environment_id='local' AND r.state<>'RELEASED')
        ON CONFLICT(claim_token) DO NOTHING`)
          .run(admittedAt, claimToken, jobId);
        if (inserted.changes === 1) return true;
        return (
          this.database.sqlite
            .query("SELECT 1 FROM local_execution_admissions_v1 WHERE claim_token=? AND job_id=?")
            .get(claimToken, jobId) !== null
        );
      }) ?? false
    );
  }

  private reviewExecutionClockByClaim(claimToken: string): ReviewExecutionClockDbRow | null {
    return (
      this.database.sqlite
        .query<ReviewExecutionClockDbRow, [string]>("SELECT * FROM review_execution_clocks_v1 WHERE claim_token = ?")
        .get(claimToken) ?? null
    );
  }

  private reviewExtensionDecisionRowRaw(claimToken: string): ReviewExtensionDecisionDbRow | null {
    return (
      this.database.sqlite
        .query<ReviewExtensionDecisionDbRow, [string]>(
          `SELECT claim_token,job_id,descriptor_digest,agent_incarnation,outcome,reason,nonce,grant_id,
          producer_seq,milestone_seq,extension_ms,decided_at_ms,base_deadline_ms,extended_deadline_ms
          FROM review_execution_extension_decisions_v1 WHERE claim_token = ?`,
        )
        .get(claimToken) ?? null
    );
  }

  private recordReviewExtensionDecisionRejection(
    claimToken: string,
    jobId: string,
    reason: ReviewExtensionRejectionReason,
    atMs: number,
    details: {
      readonly descriptorDigest?: string | undefined;
      readonly agentIncarnation?: string | undefined;
      readonly nonce?: string | undefined;
    },
  ): boolean {
    if (!reviewExtensionReason(reason) || !reviewExtensionTimestamp(atMs)) return false;
    const base = this.database.sqlite
      .query<{ job_id: string; attempt: number; environment_id: string | null }, [string, string]>(
        "SELECT job_id, attempt, environment_id FROM review_runs WHERE id = ? AND job_id = ?",
      )
      .get(claimToken, jobId);
    if (!base) return false;
    const reservation = this.database.sqlite
      .query<{ environment_id: string; descriptor_digest: string | null; agent_incarnation: string | null }, [string]>(
        "SELECT environment_id, descriptor_digest, agent_incarnation FROM compute_environment_reservations WHERE claim_token = ?",
      )
      .get(claimToken);
    const clock = this.reviewExecutionClockByClaim(claimToken);
    const environmentId = base.environment_id ?? reservation?.environment_id ?? "local";
    if (!this.database.sqlite.query("SELECT 1 FROM compute_environments WHERE id = ?").get(environmentId)) return false;
    const descriptorDigest = reviewExtensionDigest(details.descriptorDigest)
      ? details.descriptorDigest
      : reviewExtensionDigest(reservation?.descriptor_digest)
        ? reservation!.descriptor_digest!
        : reviewExtensionDigest(clock?.descriptor_digest)
          ? clock!.descriptor_digest
          : null;
    const agentIncarnation = reviewExtensionIdentity(details.agentIncarnation, 256)
      ? details.agentIncarnation
      : reviewExtensionIdentity(reservation?.agent_incarnation, 256)
        ? reservation!.agent_incarnation!
        : reviewExtensionIdentity(clock?.agent_incarnation, 256)
          ? clock!.agent_incarnation
          : null;
    const nonce = reviewExtensionIdentity(details.nonce) ? details.nonce : null;
    return (
      this.database.sqlite
        .query(
          `INSERT INTO review_execution_extension_decisions_v1
          (claim_token,job_id,attempt,environment_id,descriptor_digest,agent_incarnation,outcome,reason,nonce,
           grant_id,producer_seq,milestone_seq,extension_ms,decided_at_ms,base_deadline_ms,extended_deadline_ms)
          VALUES (?,?,?,?,?,?,'rejected',?,?,NULL,NULL,NULL,NULL,?,?,NULL)
          ON CONFLICT(claim_token) DO NOTHING`,
        )
        .run(
          claimToken,
          base.job_id,
          base.attempt,
          environmentId,
          descriptorDigest,
          agentIncarnation,
          reason,
          nonce,
          atMs,
          clock?.deadline_ms ?? null,
        ).changes === 1
    );
  }

  /**
   * Persist the controller's soft/hard decision clock once for one exact claim.
   * A repeated call never resets the deadline.
   */
  startReviewExecutionClock(input: ReviewExecutionClockInput): ReviewExecutionClockRecord | null {
    if (
      !input ||
      !reviewExtensionIdentity(input.jobId) ||
      !reviewExtensionIdentity(input.claimToken) ||
      !reviewExtensionDigest(input.descriptorDigest) ||
      !reviewExtensionIdentity(input.agentIncarnation, 256) ||
      !reviewExtensionTimestamp(input.startedAtMs) ||
      typeof input.durationMs !== "number" ||
      !Number.isSafeInteger(input.durationMs) ||
      input.durationMs < 1 ||
      input.durationMs > 86_400_000 ||
      !reviewExtensionTimestamp(input.startedAtMs + input.durationMs)
    )
      throw new TypeError("Invalid review execution clock");
    const deadlineMs = input.startedAtMs + input.durationMs;
    return this.database.transaction(() => {
      const existing = this.reviewExecutionClockByClaim(input.claimToken);
      if (existing) {
        if (
          existing.job_id !== input.jobId ||
          existing.descriptor_digest !== input.descriptorDigest ||
          existing.agent_incarnation !== input.agentIncarnation
        )
          throw new Error("Review execution clock identity conflicts with the durable attempt");
        return reviewExtensionClockRecord(existing);
      }
      const exact = this.database.sqlite
        .query<
          {
            attempt: number;
            environment_id: string;
            res_environment_id: string;
            res_state: string;
            res_started_at: string | null;
            res_accepted_at: string | null;
            res_result_digest: string | null;
            res_seal_identity_digest: string | null;
            res_descriptor_digest: string | null;
            res_agent_incarnation: string | null;
            job_state: string;
            job_claim: string | null;
            job_lease: string | null;
            run_state: string;
            run_phase: string | null;
          },
          [string, string]
        >(`SELECT run.attempt, run.environment_id, res.environment_id AS res_environment_id,
            res.state AS res_state, res.started_at AS res_started_at, res.accepted_at AS res_accepted_at,
            res.result_digest AS res_result_digest, res.seal_identity_digest AS res_seal_identity_digest,
            res.descriptor_digest AS res_descriptor_digest, res.agent_incarnation AS res_agent_incarnation,
            j.state AS job_state, j.claim_token AS job_claim, j.lease_expires_at AS job_lease,
            run.state AS run_state, run.phase AS run_phase
          FROM review_runs run JOIN review_jobs j ON j.id = run.job_id
          JOIN compute_environment_reservations res ON res.claim_token = run.id AND res.job_id = run.job_id
          WHERE run.id = ? AND run.job_id = ?`)
        .get(input.claimToken, input.jobId);
      if (!exact) return null;
      const local = exact.res_environment_id === "local";
      if (
        exact.job_state !== "RUNNING" ||
        exact.job_claim !== input.claimToken ||
        exact.run_state !== "RUNNING" ||
        exact.run_phase === "publication_recovery" ||
        exact.res_accepted_at !== null ||
        exact.res_result_digest !== null ||
        exact.res_seal_identity_digest !== null ||
        (exact.res_descriptor_digest !== null && exact.res_descriptor_digest !== input.descriptorDigest) ||
        (exact.res_agent_incarnation !== null && exact.res_agent_incarnation !== input.agentIncarnation) ||
        (exact.environment_id !== null && exact.environment_id !== exact.res_environment_id) ||
        exact.job_lease === null ||
        exact.job_lease <= now() ||
        (local
          ? exact.res_state !== "RESERVED" && exact.res_state !== "RUNNING"
          : exact.res_state !== "RUNNING" ||
            exact.res_started_at === null ||
            exact.res_descriptor_digest !== input.descriptorDigest ||
            exact.res_agent_incarnation !== input.agentIncarnation)
      )
        return null;
      this.database.sqlite
        .query(
          `INSERT INTO review_execution_clocks_v1
          (claim_token,job_id,attempt,environment_id,descriptor_digest,agent_incarnation,started_at_ms,duration_ms,deadline_ms)
          VALUES (?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          input.claimToken,
          input.jobId,
          exact.attempt,
          exact.res_environment_id,
          input.descriptorDigest,
          input.agentIncarnation,
          input.startedAtMs,
          input.durationMs,
          deadlineMs,
        );
      const stored = this.reviewExecutionClockByClaim(input.claimToken);
      return stored ? reviewExtensionClockRecord(stored) : null;
    });
  }

  readReviewExecutionClock(jobId: string, claimToken: string): ReviewExecutionClockRecord | null {
    const row = this.reviewExecutionClockByClaim(claimToken);
    return row && row.job_id === jobId ? reviewExtensionClockRecord(row) : null;
  }

  private classifyReviewExtensionLiveIdentity(
    input: {
      readonly jobId: string;
      readonly claimToken: string;
      readonly descriptorDigest: string;
      readonly agentIncarnation: string;
    },
    atMs: number,
  ):
    | { readonly ok: true; readonly environmentId: string }
    | { readonly ok: false; readonly reason: ReviewExtensionRejectionReason } {
    const row = this.database.sqlite
      .query<
        {
          run_job_id: string;
          run_state: string;
          run_attempt: number;
          run_environment_id: string | null;
          run_phase: string | null;
          run_evidence_epoch: string | null;
          run_request_epoch: string | null;
          run_ci_fingerprint: string | null;
          run_started_at: string;
          job_state: string;
          job_claim: string | null;
          job_repository_id: string;
          job_pull_request_number: number;
          job_head_sha: string;
          job_base_sha: string;
          job_review_config_id: string;
          job_policy_digest: string | null;
          job_request_epoch: string | null;
          job_evidence_epoch: string | null;
          job_ci_fingerprint: string | null;
          job_request_authority: string;
          job_observed_description_digest: string | null;
          job_projection_digest: string | null;
          job_lease_expires_at: string | null;
          repo_review_config_id: string | null;
          repo_policy_digest: string | null;
          res_claim_token: string | null;
          res_environment_id: string | null;
          res_state: string | null;
          res_descriptor_digest: string | null;
          res_agent_incarnation: string | null;
          res_started_at: string | null;
          res_accepted_at: string | null;
          res_result_digest: string | null;
          res_seal_identity_digest: string | null;
        },
        [string]
      >(`SELECT run.job_id AS run_job_id, run.state AS run_state, run.attempt AS run_attempt,
          run.environment_id AS run_environment_id, run.phase AS run_phase,
          run.evidence_epoch AS run_evidence_epoch, run.request_epoch AS run_request_epoch,
          run.ci_fingerprint AS run_ci_fingerprint, run.started_at AS run_started_at,
          j.state AS job_state, j.claim_token AS job_claim, j.repository_id AS job_repository_id,
          j.pull_request_number AS job_pull_request_number, j.head_sha AS job_head_sha, j.base_sha AS job_base_sha,
          j.review_config_id AS job_review_config_id, j.policy_digest AS job_policy_digest,
          j.request_epoch AS job_request_epoch, j.evidence_epoch AS job_evidence_epoch,
          j.ci_fingerprint AS job_ci_fingerprint, j.request_authority AS job_request_authority,
          j.observed_description_digest AS job_observed_description_digest, j.projection_digest AS job_projection_digest,
          j.lease_expires_at AS job_lease_expires_at,
          repo.review_config_id AS repo_review_config_id, repo.policy_digest AS repo_policy_digest,
          res.claim_token AS res_claim_token, res.environment_id AS res_environment_id, res.state AS res_state,
          res.descriptor_digest AS res_descriptor_digest, res.agent_incarnation AS res_agent_incarnation,
          res.started_at AS res_started_at, res.accepted_at AS res_accepted_at,
          res.result_digest AS res_result_digest, res.seal_identity_digest AS res_seal_identity_digest
        FROM review_runs run JOIN review_jobs j ON j.id = run.job_id
        LEFT JOIN repositories repo ON repo.id = j.repository_id
        LEFT JOIN compute_environment_reservations res ON res.claim_token = run.id AND res.job_id = run.job_id
        WHERE run.id = ?`)
      .get(input.claimToken);
    if (!row || row.run_job_id !== input.jobId) return { ok: false, reason: "identity_conflict" };
    if (
      readActiveOperatorStops(this.database).some(
        (stop) =>
          stop.repositoryId === row.job_repository_id &&
          stop.pullRequestNumber === row.job_pull_request_number &&
          stop.headSha.toLowerCase() === row.job_head_sha.toLowerCase(),
      )
    )
      return { ok: false, reason: "stopped" };
    if (row.job_claim !== input.claimToken) return { ok: false, reason: "superseded" };
    if (row.job_state !== "RUNNING" || row.run_state !== "RUNNING" || row.run_phase === "publication_recovery")
      return { ok: false, reason: "terminal" };
    if (
      row.job_evidence_epoch !== row.run_evidence_epoch ||
      row.job_request_epoch !== row.run_request_epoch ||
      row.job_ci_fingerprint !== row.run_ci_fingerprint
    )
      return { ok: false, reason: "superseded" };
    if (row.job_lease_expires_at === null || row.job_lease_expires_at <= now())
      return { ok: false, reason: "lease_expired" };
    if (row.res_claim_token === null) return { ok: false, reason: "terminal" };
    const environmentId = row.res_environment_id;
    if (!environmentId || (row.run_environment_id !== null && row.run_environment_id !== environmentId))
      return { ok: false, reason: "terminal" };
    const local = environmentId === "local";
    if (
      (local
        ? row.res_state !== "RESERVED" && row.res_state !== "RUNNING"
        : row.res_state !== "RUNNING" || row.res_started_at === null) ||
      row.res_accepted_at !== null ||
      row.res_result_digest !== null ||
      row.res_seal_identity_digest !== null
    )
      return { ok: false, reason: "terminal" };
    if (
      (row.res_descriptor_digest !== null && row.res_descriptor_digest !== input.descriptorDigest) ||
      (row.res_agent_incarnation !== null && row.res_agent_incarnation !== input.agentIncarnation)
    )
      return { ok: false, reason: "identity_conflict" };
    const newer = this.database.sqlite
      .query<{ found: number }, [string, number, string, string, string, number]>(
        `SELECT 1 AS found WHERE
          EXISTS (SELECT 1 FROM review_jobs other WHERE repository_id = ? AND pull_request_number = ?
            AND id <> ? AND state IN ('QUEUED','RUNNING'))
          OR EXISTS (SELECT 1 FROM review_runs newer WHERE job_id = ?
            AND ((id <> ? AND state = 'RUNNING') OR attempt > ?))
          LIMIT 1`,
      )
      .get(
        row.job_repository_id,
        row.job_pull_request_number,
        input.jobId,
        row.run_job_id,
        input.claimToken,
        row.run_attempt,
      );
    if (newer) return { ok: false, reason: "superseded" };
    const request = this.database.sqlite
      .query<
        {
          head_sha: string;
          request_epoch: string | null;
          request_authority: string;
          cleared_at: string | null;
          observed_at: string;
        },
        [string, number]
      >(
        "SELECT head_sha, request_epoch, request_authority, cleared_at, observed_at FROM review_requests WHERE repository_id = ? AND pull_request_number = ?",
      )
      .get(row.job_repository_id, row.job_pull_request_number);
    if (
      request &&
      (request.cleared_at !== null ||
        request.head_sha.toLowerCase() !== row.job_head_sha.toLowerCase() ||
        request.request_epoch !== row.job_request_epoch ||
        (row.job_request_authority !== "manual" && request.request_authority !== row.job_request_authority))
    )
      return { ok: false, reason: "superseded" };
    if (request && row.job_request_authority === "manual") {
      const observed = Date.parse(request.observed_at);
      const started = Date.parse(row.run_started_at);
      if (Number.isFinite(observed) && Number.isFinite(started) && observed > started)
        return { ok: false, reason: "superseded" };
    }
    const description = this.database.sqlite
      .query<
        {
          head_sha: string;
          base_sha: string;
          observed_description_digest: string;
          projection_digest: string;
        },
        [string, number]
      >(
        `SELECT head_sha, base_sha, observed_description_digest, projection_digest
        FROM review_description_snapshots WHERE repository_id = ? AND pull_request_number = ?
        ORDER BY observed_at DESC, rowid DESC LIMIT 1`,
      )
      .get(row.job_repository_id, row.job_pull_request_number);
    if (
      description &&
      (description.head_sha.toLowerCase() !== row.job_head_sha.toLowerCase() ||
        description.base_sha.toLowerCase() !== row.job_base_sha.toLowerCase() ||
        description.observed_description_digest !== row.job_observed_description_digest ||
        description.projection_digest !== row.job_projection_digest)
    )
      return { ok: false, reason: "superseded" };
    if (
      row.repo_review_config_id === null ||
      row.repo_policy_digest === null ||
      row.repo_review_config_id !== row.job_review_config_id ||
      row.repo_policy_digest !== row.job_policy_digest
    )
      return { ok: false, reason: "superseded" };
    if (environmentId === "local") {
      const admission = this.database.sqlite
        .query("SELECT 1 FROM local_execution_admissions_v1 WHERE claim_token = ? AND job_id = ? AND attempt = ?")
        .get(input.claimToken, input.jobId, row.run_attempt);
      if (!admission) return { ok: false, reason: "terminal" };
      const handoff = this.database.sqlite
        .query<{ state: string }, [string, string, number]>(
          "SELECT state FROM local_result_handoffs_v1 WHERE claim_token = ? AND job_id = ? AND attempt = ?",
        )
        .get(input.claimToken, input.jobId, row.run_attempt);
      if (handoff && handoff.state !== "OPEN") return { ok: false, reason: "terminal" };
      if (
        this.database.sqlite
          .query("SELECT 1 FROM local_unknown_result_holds_v1 WHERE claim_token = ?")
          .get(input.claimToken)
      )
        return { ok: false, reason: "terminal" };
      const custody = this.database.sqlite
        .query<{ state: string }, [string, string]>(
          "SELECT state FROM local_command_attempts_v1 WHERE claim_token = ? AND job_id = ?",
        )
        .get(input.claimToken, input.jobId);
      if (custody && custody.state !== "OPEN") return { ok: false, reason: "terminal" };
    } else {
      const terminal = this.database.sqlite
        .query<{ found: number }, [string, string, string, string, string]>(
          `SELECT 1 AS found WHERE EXISTS (
            SELECT 1 FROM compute_negative_result_receipts WHERE claim_token = ?
            UNION ALL SELECT 1 FROM compute_orphan_result_receipts WHERE claim_token = ?
            UNION ALL SELECT 1 FROM compute_reservation_drains WHERE claim_token = ?
            UNION ALL SELECT 1 FROM remote_unknown_result_receipts_v1 WHERE claim_token = ?
            UNION ALL SELECT 1 FROM remote_worktree_custody WHERE claim_token = ? AND result_digest IS NOT NULL
          ) LIMIT 1`,
        )
        .get(input.claimToken, input.claimToken, input.claimToken, input.claimToken, input.claimToken);
      if (terminal) return { ok: false, reason: "terminal" };
    }
    return { ok: true, environmentId };
  }

  /**
   * Durable one-time controller extension decision. The binding is checked
   * against the live claim, reservation, PR request/description and policy
   * inside one immediate transaction; the deadline is always soft+30m.
   */
  recordReviewExtensionGrant(input: ReviewExtensionGrantInput): ReviewExtensionGrantRecord | null {
    const enteredAtMonotonicMs = performance.now();
    return this.database.transaction(() => {
      if (!input || typeof input !== "object" || Array.isArray(input)) return null;
      const suppliedNowMs = input.now;
      const elapsedSinceEntryMs = (): number =>
        typeof suppliedNowMs === "number" ? Math.max(0, Math.floor(performance.now() - enteredAtMonotonicMs)) : 0;
      const freshDecisionNowMs = (): number =>
        typeof suppliedNowMs === "number" ? suppliedNowMs + elapsedSinceEntryMs() : (suppliedNowMs ?? Date.now());
      const nowMs = freshDecisionNowMs();
      const valid =
        reviewExtensionIdentity(input.jobId) &&
        reviewExtensionIdentity(input.claimToken) &&
        reviewExtensionIdentity(input.attemptId) &&
        reviewExtensionDigest(input.descriptorDigest) &&
        reviewExtensionIdentity(input.agentIncarnation, 256) &&
        reviewExtensionIdentity(input.nonce) &&
        reviewExtensionIdentity(input.grantId) &&
        reviewExtensionSequence(input.producerSeq) &&
        reviewExtensionSequence(input.milestoneSeq) &&
        reviewExtensionTimestamp(input.softDeadlineMs) &&
        reviewExtensionTimestamp(nowMs) &&
        input.extensionMs === REVIEW_EXECUTION_EXTENSION_MS;
      if (!valid) {
        if (
          reviewExtensionIdentity(input.jobId) &&
          reviewExtensionIdentity(input.claimToken) &&
          reviewExtensionTimestamp(nowMs)
        )
          this.recordReviewExtensionDecisionRejection(input.claimToken, input.jobId, "invalid_request", nowMs, {});
        return null;
      }
      if (input.attemptId !== input.claimToken) {
        this.recordReviewExtensionDecisionRejection(input.claimToken, input.jobId, "identity_conflict", nowMs, {
          descriptorDigest: input.descriptorDigest,
          agentIncarnation: input.agentIncarnation,
          nonce: input.nonce,
        });
        return null;
      }
      const existing = this.reviewExtensionDecisionRowRaw(input.claimToken);
      if (existing) {
        if (
          existing.outcome === "granted" &&
          existing.job_id === input.jobId &&
          existing.descriptor_digest === input.descriptorDigest &&
          existing.agent_incarnation === input.agentIncarnation &&
          existing.nonce === input.nonce &&
          existing.grant_id === input.grantId &&
          existing.producer_seq === input.producerSeq &&
          existing.milestone_seq === input.milestoneSeq &&
          existing.extension_ms === input.extensionMs &&
          existing.base_deadline_ms === input.softDeadlineMs
        )
          return reviewExtensionGrantRecord(existing);
        return null;
      }
      const base = this.database.sqlite
        .query<
          {
            job_id: string;
            attempt: number;
            environment_id: string | null;
            res_environment_id: string | null;
            res_descriptor_digest: string | null;
            res_agent_incarnation: string | null;
          },
          [string]
        >(`SELECT run.job_id, run.attempt, run.environment_id, res.environment_id AS res_environment_id,
            res.descriptor_digest AS res_descriptor_digest, res.agent_incarnation AS res_agent_incarnation
          FROM review_runs run
          LEFT JOIN compute_environment_reservations res ON res.claim_token = run.id AND res.job_id = run.job_id
          WHERE run.id = ?`)
        .get(input.claimToken);
      if (!base || base.job_id !== input.jobId) return null;
      let clock = this.reviewExecutionClockByClaim(input.claimToken);
      if (clock) {
        if (
          clock.job_id !== input.jobId ||
          clock.descriptor_digest !== input.descriptorDigest ||
          clock.agent_incarnation !== input.agentIncarnation ||
          clock.deadline_ms !== input.softDeadlineMs
        ) {
          this.recordReviewExtensionDecisionRejection(input.claimToken, input.jobId, "identity_conflict", nowMs, {
            descriptorDigest: input.descriptorDigest,
            agentIncarnation: input.agentIncarnation,
            nonce: input.nonce,
          });
          return null;
        }
      } else {
        if (nowMs < input.softDeadlineMs) return null;
        const environmentId = base.environment_id ?? base.res_environment_id ?? "local";
        if (!this.database.sqlite.query("SELECT 1 FROM compute_environments WHERE id = ?").get(environmentId))
          return null;
        const descriptorDigest = reviewExtensionDigest(base.res_descriptor_digest)
          ? base.res_descriptor_digest!
          : input.descriptorDigest;
        const agentIncarnation = reviewExtensionIdentity(base.res_agent_incarnation, 256)
          ? base.res_agent_incarnation!
          : input.agentIncarnation;
        this.database.sqlite
          .query(
            `INSERT INTO review_execution_clocks_v1
            (claim_token,job_id,attempt,environment_id,descriptor_digest,agent_incarnation,started_at_ms,duration_ms,deadline_ms)
            VALUES (?,?,?,?,?,?,NULL,NULL,?)`,
          )
          .run(
            input.claimToken,
            base.job_id,
            base.attempt,
            environmentId,
            descriptorDigest,
            agentIncarnation,
            input.softDeadlineMs,
          );
        clock = this.reviewExecutionClockByClaim(input.claimToken);
        if (!clock) return null;
        if (
          clock.deadline_ms !== input.softDeadlineMs ||
          clock.descriptor_digest !== input.descriptorDigest ||
          clock.agent_incarnation !== input.agentIncarnation
        ) {
          this.recordReviewExtensionDecisionRejection(input.claimToken, input.jobId, "identity_conflict", nowMs, {
            descriptorDigest: input.descriptorDigest,
            agentIncarnation: input.agentIncarnation,
            nonce: input.nonce,
          });
          return null;
        }
      }
      const decisionNowMs = freshDecisionNowMs();
      if (decisionNowMs < clock.deadline_ms) return null;
      if (decisionNowMs >= clock.deadline_ms + REVIEW_EXECUTION_DECISION_WINDOW_MS) {
        this.recordReviewExtensionDecisionRejection(
          input.claimToken,
          input.jobId,
          "expired_decision_window",
          decisionNowMs,
          {
            descriptorDigest: input.descriptorDigest,
            agentIncarnation: input.agentIncarnation,
            nonce: input.nonce,
          },
        );
        return null;
      }
      const classifyStartedAtMonotonicMs = performance.now();
      const live = this.classifyReviewExtensionLiveIdentity(input, decisionNowMs);
      // The recorded decision time includes monotonic time spent in live identity
      // revalidation, while the pre-transaction lock wait stays cutoff-only.
      const liveDecisionNowMs =
        typeof suppliedNowMs === "number"
          ? suppliedNowMs + Math.max(0, Math.floor(performance.now() - classifyStartedAtMonotonicMs))
          : (suppliedNowMs ?? Date.now());
      const cutoffDecisionNowMs = freshDecisionNowMs();
      if (cutoffDecisionNowMs >= clock.deadline_ms + REVIEW_EXECUTION_DECISION_WINDOW_MS) {
        this.recordReviewExtensionDecisionRejection(
          input.claimToken,
          input.jobId,
          "expired_decision_window",
          cutoffDecisionNowMs,
          {
            descriptorDigest: input.descriptorDigest,
            agentIncarnation: input.agentIncarnation,
            nonce: input.nonce,
          },
        );
        return null;
      }
      if (!live.ok) {
        this.recordReviewExtensionDecisionRejection(input.claimToken, input.jobId, live.reason, liveDecisionNowMs, {
          descriptorDigest: input.descriptorDigest,
          agentIncarnation: input.agentIncarnation,
          nonce: input.nonce,
        });
        return null;
      }
      if (live.environmentId !== clock.environment_id) {
        this.recordReviewExtensionDecisionRejection(
          input.claimToken,
          input.jobId,
          "identity_conflict",
          liveDecisionNowMs,
          {
            descriptorDigest: input.descriptorDigest,
            agentIncarnation: input.agentIncarnation,
            nonce: input.nonce,
          },
        );
        return null;
      }
      if (
        this.database.sqlite
          .query("SELECT 1 FROM review_execution_extension_decisions_v1 WHERE grant_id = ? AND outcome = 'granted'")
          .get(input.grantId)
      ) {
        this.recordReviewExtensionDecisionRejection(
          input.claimToken,
          input.jobId,
          "identity_conflict",
          liveDecisionNowMs,
          {
            descriptorDigest: input.descriptorDigest,
            agentIncarnation: input.agentIncarnation,
            nonce: input.nonce,
          },
        );
        return null;
      }
      const finalDecisionNowMs = freshDecisionNowMs();
      if (finalDecisionNowMs >= clock.deadline_ms + REVIEW_EXECUTION_DECISION_WINDOW_MS) {
        this.recordReviewExtensionDecisionRejection(
          input.claimToken,
          input.jobId,
          "expired_decision_window",
          finalDecisionNowMs,
          {
            descriptorDigest: input.descriptorDigest,
            agentIncarnation: input.agentIncarnation,
            nonce: input.nonce,
          },
        );
        return null;
      }
      const extensionDeadlineMs = clock.deadline_ms + input.extensionMs;
      if (!reviewExtensionTimestamp(extensionDeadlineMs)) return null;
      const inserted = this.database.sqlite
        .query(
          `INSERT INTO review_execution_extension_decisions_v1
          (claim_token,job_id,attempt,environment_id,descriptor_digest,agent_incarnation,outcome,reason,nonce,
           grant_id,producer_seq,milestone_seq,extension_ms,decided_at_ms,base_deadline_ms,extended_deadline_ms)
          VALUES (?,?,?,?,?,?,'granted','qualifying_progress',?,?,?,?,?,?,?,?)`,
        )
        .run(
          input.claimToken,
          input.jobId,
          base.attempt,
          live.environmentId,
          input.descriptorDigest,
          input.agentIncarnation,
          input.nonce,
          input.grantId,
          input.producerSeq,
          input.milestoneSeq,
          input.extensionMs,
          liveDecisionNowMs,
          clock.deadline_ms,
          extensionDeadlineMs,
        ).changes;
      if (inserted !== 1) return null;
      const stored = this.reviewExtensionDecisionRowRaw(input.claimToken);
      return stored ? reviewExtensionGrantRecord(stored) : null;
    });
  }

  getReviewExtensionGrant(jobId: string, claimToken: string): ReviewExtensionGrantRecord | null {
    const row = this.reviewExtensionDecisionRowRaw(claimToken);
    return row && row.job_id === jobId && row.outcome === "granted" ? reviewExtensionGrantRecord(row) : null;
  }

  getReviewExtensionDecision(jobId: string, claimToken: string): ReviewExtensionDecisionRecord | null {
    const row = this.reviewExtensionDecisionRowRaw(claimToken);
    if (!row || row.job_id !== jobId) return null;
    return row.outcome === "granted"
      ? { status: "granted", grant: reviewExtensionGrantRecord(row) }
      : { status: "rejected", reason: row.reason as ReviewExtensionRejectionReason };
  }

  /** Record one bounded rejection decision; it never overwrites a grant or earlier decision. */
  recordReviewExtensionRejection(input: ReviewExtensionRejectionInput): boolean {
    if (!input || typeof input !== "object" || Array.isArray(input)) return false;
    if (
      !reviewExtensionIdentity(input.jobId) ||
      !reviewExtensionIdentity(input.claimToken) ||
      !reviewExtensionReason(input.reason)
    )
      return false;
    const nowMs = input.now ?? Date.now();
    if (!reviewExtensionTimestamp(nowMs)) return false;
    if (
      input.attemptId !== undefined &&
      (!reviewExtensionIdentity(input.attemptId) || input.attemptId !== input.claimToken)
    )
      return false;
    if (input.descriptorDigest !== undefined && !reviewExtensionDigest(input.descriptorDigest)) return false;
    if (input.agentIncarnation !== undefined && !reviewExtensionIdentity(input.agentIncarnation, 256)) return false;
    if (input.nonce !== undefined && !reviewExtensionIdentity(input.nonce)) return false;
    return this.database.transaction(() => {
      if (this.reviewExtensionDecisionRowRaw(input.claimToken)) return false;
      const clock = this.reviewExecutionClockByClaim(input.claimToken);
      if (clock) {
        if (clock.job_id !== input.jobId) return false;
        if (input.descriptorDigest !== undefined && clock.descriptor_digest !== input.descriptorDigest) return false;
        if (input.agentIncarnation !== undefined && clock.agent_incarnation !== input.agentIncarnation) return false;
      } else {
        const reservation = this.database.sqlite
          .query<{ descriptor_digest: string | null; agent_incarnation: string | null }, [string, string]>(
            "SELECT descriptor_digest, agent_incarnation FROM compute_environment_reservations WHERE claim_token = ? AND job_id = ?",
          )
          .get(input.claimToken, input.jobId);
        if (
          reservation &&
          ((input.descriptorDigest !== undefined && reservation.descriptor_digest !== input.descriptorDigest) ||
            (input.agentIncarnation !== undefined && reservation.agent_incarnation !== input.agentIncarnation))
        )
          return false;
      }
      return this.recordReviewExtensionDecisionRejection(input.claimToken, input.jobId, input.reason, nowMs, {
        descriptorDigest: input.descriptorDigest,
        agentIncarnation: input.agentIncarnation,
        nonce: input.nonce,
      });
    });
  }

  /** Called before acknowledging or returning any terminal result. */
  recordLocalResult(jobId: string, claimToken: string): boolean {
    return this.database.transaction(() => {
      if (
        this.database.sqlite
          .query(`UPDATE local_result_handoffs_v1 SET state='RESULT'
        WHERE job_id=? AND claim_token=? AND state='OPEN'`)
          .run(jobId, claimToken).changes === 1
      )
        return true;
      return (
        this.database.sqlite
          .query("SELECT 1 FROM local_result_handoffs_v1 WHERE job_id=? AND claim_token=? AND state='RESULT'")
          .get(jobId, claimToken) !== null
      );
    });
  }

  /** Caller must have positively drained the producer, listener and all admitted handlers. */
  closeLocalResultNoResult(jobId: string, claimToken: string): boolean {
    return (
      this.database.sqlite
        .query(`UPDATE local_result_handoffs_v1 SET state='CLOSED_NO_RESULT'
      WHERE job_id=? AND claim_token=? AND state='OPEN'
        AND EXISTS (SELECT 1 FROM local_command_attempts_v1 a WHERE a.job_id=local_result_handoffs_v1.job_id
          AND a.claim_token=local_result_handoffs_v1.claim_token AND a.state='CLOSED')
        AND NOT EXISTS (SELECT 1 FROM local_command_executions_v1 x
          WHERE x.claim_token=local_result_handoffs_v1.claim_token AND x.state NOT IN ('DRAINED','NOT_STARTED'))`)
        .run(jobId, claimToken).changes === 1
    );
  }

  /** The caller positively verified producer, output and all admitted handlers ended; outcome remains ambiguous. */
  closeLocalResultUnknown(jobId: string, claimToken: string): boolean {
    return (
      this.database.sqlite
        .query(`UPDATE local_result_handoffs_v1 SET state='CLOSED_UNKNOWN'
      WHERE job_id=? AND claim_token=? AND state='OPEN'
        AND EXISTS (SELECT 1 FROM environment_requeue_items i WHERE i.job_id=local_result_handoffs_v1.job_id
          AND i.claim_token=local_result_handoffs_v1.claim_token AND i.state='checking')
        AND EXISTS (SELECT 1 FROM local_command_attempts_v1 a WHERE a.job_id=local_result_handoffs_v1.job_id
          AND a.claim_token=local_result_handoffs_v1.claim_token AND a.state='CLOSED')
        AND EXISTS (SELECT 1 FROM local_command_executions_v1 x WHERE x.claim_token=local_result_handoffs_v1.claim_token AND x.state='DRAINED')
        AND NOT EXISTS (SELECT 1 FROM local_command_executions_v1 x WHERE x.claim_token=local_result_handoffs_v1.claim_token
          AND x.state NOT IN ('DRAINED','NOT_STARTED'))`)
        .run(jobId, claimToken).changes === 1
    );
  }

  beginLocalCommandCustody(jobId: string, claimToken: string): string {
    const id = randomUUID();
    const inserted = this.database.sqlite
      .query(`INSERT INTO local_command_executions_v1 (id,job_id,claim_token,state)
      SELECT ?,job_id,claim_token,'OPEN' FROM local_command_attempts_v1 WHERE job_id=? AND claim_token=? AND state='OPEN'`)
      .run(id, jobId, claimToken).changes;
    if (inserted !== 1) throw new Error("Local command admission is not open for this exact attempt");
    return id;
  }

  drainLocalCommandCustody(id: string): boolean {
    return (
      this.database.sqlite
        .query("UPDATE local_command_executions_v1 SET state='NOT_STARTED' WHERE id=? AND state='OPEN'")
        .run(id).changes === 1
    );
  }

  closeLocalCommandCustody(jobId: string, claimToken: string): boolean {
    return (
      this.database.sqlite
        .query(`UPDATE local_command_attempts_v1 SET state='CLOSED'
      WHERE job_id=? AND claim_token=? AND state='OPEN'`)
        .run(jobId, claimToken).changes === 1
    );
  }

  isLocalCommandCustodyDrained(jobId: string, claimToken: string): boolean {
    return (
      this.database.sqlite
        .query(`SELECT 1 FROM local_command_attempts_v1 a
      WHERE a.job_id=? AND a.claim_token=? AND a.state='CLOSED' AND NOT EXISTS (
        SELECT 1 FROM local_command_executions_v1 x WHERE x.claim_token=a.claim_token AND x.state NOT IN ('DRAINED','NOT_STARTED'))`)
        .get(jobId, claimToken) !== null
    );
  }

  /** Capture before admitting any work while holding the exclusive native worker lock. */
  capturePreviousLocalClaims(): ReadonlySet<string> {
    const rows = this.database.sqlite
      .query<{ claim_token: string }, []>(`SELECT claim_token FROM compute_environment_reservations
        WHERE environment_id='local' AND state<>'RELEASED'`)
      .all();
    return new Set(rows.map((row) => row.claim_token));
  }

  /** Called only while holding the exclusive native worker lock. Recovery
   * requires either an atomic never-dispatched CAS or durable command drain. */
  recoverLocalPublicationRequeues(previousClaims?: ReadonlySet<string>): number {
    if (previousClaims?.size === 0) return 0;
    return this.database.transaction(() => {
      const worktrees = this.recoverLocalDrainedWorktreeRequeues(previousClaims);
      const publications = this.settleRecoveredLocalPublicationRequeues(previousClaims);
      return (
        worktrees +
        publications +
        this.recoverLocalPrePublicationRequeues(previousClaims) +
        this.reconcileLocalTerminalReservationsInTransaction(previousClaims)
      );
    });
  }

  /** Reconcile exact terminal local attempts from physical drain evidence only.
   * Incomplete evidence exposes UNRESOLVED occupancy instead of releasing. */
  reconcileLocalTerminalReservations(previousClaims?: ReadonlySet<string>): number {
    if (previousClaims?.size === 0) return 0;
    return this.database.transaction(() => this.reconcileLocalTerminalReservationsInTransaction(previousClaims));
  }

  reconcileLocalTerminalReservation(jobId: string, claimToken: string): boolean {
    return this.database.transaction(() => this.reconcileLocalTerminalReservationExact(jobId, claimToken));
  }

  private reconcileLocalTerminalReservationsInTransaction(previousClaims?: ReadonlySet<string>): number {
    const candidates = this.database.sqlite
      .query<{ claim_token: string; job_id: string }, []>(`SELECT r.claim_token,r.job_id
        FROM compute_environment_reservations r
        JOIN review_runs run ON run.id=r.claim_token AND run.job_id=r.job_id
        JOIN review_jobs j ON j.id=r.job_id
        WHERE r.environment_id='local' AND r.state<>'RELEASED'
          AND run.state IN ('COMPLETED','FAILED','CANCELLED')
          AND NOT (j.state='RUNNING' AND j.claim_token=r.claim_token)
          AND NOT EXISTS (SELECT 1 FROM environment_requeue_items i WHERE i.claim_token=r.claim_token)`)
      .all();
    let reconciled = 0;
    for (const candidate of candidates) {
      if (previousClaims && !previousClaims.has(candidate.claim_token)) continue;
      if (this.reconcileLocalTerminalReservationExact(candidate.job_id, candidate.claim_token)) reconciled += 1;
    }
    return reconciled;
  }

  private reconcileLocalTerminalReservationExact(jobId: string, claimToken: string): boolean {
    const target = this.database.sqlite
      .query<{ state: string }, [string, string]>(`SELECT r.state
        FROM compute_environment_reservations r
        JOIN review_runs run ON run.id=r.claim_token AND run.job_id=r.job_id
        JOIN review_jobs j ON j.id=r.job_id
        WHERE r.claim_token=? AND r.job_id=? AND r.environment_id='local' AND r.state<>'RELEASED'
          AND run.state IN ('COMPLETED','FAILED','CANCELLED')
          AND NOT (j.state='RUNNING' AND j.claim_token=r.claim_token)
          AND NOT EXISTS (SELECT 1 FROM environment_requeue_items i WHERE i.claim_token=r.claim_token)`)
      .get(claimToken, jobId);
    if (!target) return false;
    if (this.isLocalCommandCustodyDrained(jobId, claimToken) && this.isLocalWorktreeDrainProven(jobId, claimToken))
      return this.computeEnvironments.releaseReservation(claimToken, "drained");
    if (target.state === "UNRESOLVED") return false;
    return (
      this.database.sqlite
        .query(`UPDATE compute_environment_reservations SET state='UNRESOLVED',updated_at=?
          WHERE claim_token=? AND job_id=? AND environment_id='local' AND state<>'RELEASED' AND state<>'UNRESOLVED'`)
        .run(now(), claimToken, jobId).changes === 1
    );
  }

  private isLocalWorktreeDrainProven(jobId: string, claimToken: string): boolean {
    return (
      this.database.sqlite
        .query(`SELECT 1 FROM controller_worktree_custody_v1 c
          WHERE (c.claim_token=?1 OR (c.job_id=?2 AND c.claim_token IS NULL))
            AND (c.execution_protocol<>1
              OR NOT EXISTS (SELECT 1 FROM controller_worktree_executions_v1 e
                WHERE e.workspace_root=c.workspace_root AND e.checkout_name=c.checkout_name
                  AND e.claim_token=c.claim_token AND e.state='DRAINED')
              OR EXISTS (SELECT 1 FROM controller_worktree_executions_v1 e
                WHERE e.workspace_root=c.workspace_root AND e.checkout_name=c.checkout_name
                  AND (e.claim_token<>c.claim_token OR e.state NOT IN ('DRAINED','NOT_STARTED'))))
          LIMIT 1`)
        .get(claimToken, jobId) === null
    );
  }

  /** Reacquired worker authority closes admission only after both physical ledgers drain. */
  private recoverLocalDrainedWorktreeRequeues(previousClaims?: ReadonlySet<string>): number {
    const items = this.database.sqlite
      .query<
        {
          operation_id: string;
          job_id: string;
          attempt: number;
          claim_token: string;
          workspace_root: string;
          checkout_name: string;
          handoff_state: string;
          command_state: string;
          drained: number;
        },
        []
      >(`SELECT i.operation_id,i.job_id,i.attempt,i.claim_token,
      c.workspace_root,c.checkout_name,h.state AS handoff_state,a.state AS command_state,
      EXISTS (SELECT 1 FROM controller_worktree_executions_v1 e WHERE e.workspace_root=c.workspace_root
        AND e.checkout_name=c.checkout_name AND e.state='DRAINED') AS drained
      FROM environment_requeue_items i
      JOIN environment_requeue_operations o ON o.id=i.operation_id AND o.environment_id='local'
      JOIN review_runs run ON run.id=i.claim_token AND run.job_id=i.job_id AND run.attempt=i.attempt
      JOIN compute_environment_reservations r ON r.claim_token=run.id AND r.job_id=run.job_id
        AND r.environment_id='local' AND r.state IN ('DISPATCHING','RUNNING','CANCELLING','UNRESOLVED')
      JOIN local_command_attempts_v1 a ON a.claim_token=run.id AND a.job_id=run.job_id AND a.state IN ('OPEN','CLOSED')
      JOIN local_result_handoffs_v1 h ON h.claim_token=run.id AND h.job_id=run.job_id AND h.attempt=run.attempt
      JOIN controller_worktree_custody_v1 c ON c.claim_token=run.id AND c.job_id=run.job_id AND c.execution_protocol=1
      WHERE i.state='checking'
        AND EXISTS (SELECT 1 FROM local_command_executions_v1 x WHERE x.claim_token=run.id AND x.job_id=run.job_id)
        AND NOT EXISTS (SELECT 1 FROM local_command_executions_v1 x WHERE x.claim_token=run.id
          AND (x.job_id<>run.job_id OR x.state NOT IN ('DRAINED','NOT_STARTED')))
        AND NOT EXISTS (SELECT 1 FROM controller_worktree_custody_v1 other WHERE
          (other.claim_token=run.id AND (other.workspace_root<>c.workspace_root OR other.checkout_name<>c.checkout_name))
          OR (other.job_id=run.job_id AND (other.claim_token IS NULL OR other.execution_protocol=0)))
        AND EXISTS (SELECT 1 FROM controller_worktree_executions_v1 e WHERE e.workspace_root=c.workspace_root
          AND e.checkout_name=c.checkout_name AND e.claim_token=run.id)
        AND NOT EXISTS (SELECT 1 FROM controller_worktree_executions_v1 e WHERE
          ((e.workspace_root=c.workspace_root AND e.checkout_name=c.checkout_name)
            AND (e.claim_token<>run.id OR e.state NOT IN ('DRAINED','NOT_STARTED')))
          OR (e.claim_token=run.id AND (e.workspace_root<>c.workspace_root OR e.checkout_name<>c.checkout_name)))`)
      .all();
    let recovered = 0;
    for (const item of items) {
      if (previousClaims && !previousClaims.has(item.claim_token)) continue;
      const publisher = this.database.sqlite
        .query(`SELECT 1 FROM review_runs run
        JOIN review_jobs j ON j.id=run.job_id AND run.evidence_epoch IS j.evidence_epoch
        JOIN action_reservations a ON a.owner_job_id=j.id AND a.owner_claim_token=run.id
          AND a.owner_job_epoch IS run.evidence_epoch
        JOIN review_publication_intents p ON p.id=a.publication_intent_id
          AND p.identity_digest=a.identity_digest AND p.action_key=a.action_key
        WHERE run.id=? AND run.job_id=? AND run.attempt=? AND
          ((a.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING') AND p.state='ACTIVE')
          OR (a.state='CONFIRMED' AND p.state='CONFIRMED' AND j.state='COMPLETED' AND run.state='COMPLETED')
          OR (a.state='ABSENT' AND p.state='ABSENT' AND j.state='FAILED' AND j.completion_code='publication_absent'
            AND run.state='FAILED' AND run.outcome_code='publication_absent'))`)
        .get(item.claim_token, item.job_id, item.attempt);
      const sealed = !publisher && this.hasRecoverableSealedReview(item.job_id, false);
      if (item.handoff_state === "OPEN" && (publisher || sealed)) continue;
      if (!publisher && !sealed) {
        if (
          item.handoff_state !== "RESULT" &&
          item.handoff_state !== "OPEN" &&
          !(item.handoff_state === "CLOSED_NO_RESULT" && item.command_state === "CLOSED")
        )
          continue;
        const conflict = this.database.sqlite
          .query(`SELECT 1 FROM review_jobs j JOIN action_reservations a ON
          (a.owner_job_id=j.id AND a.owner_job_epoch IS j.evidence_epoch
            AND (a.state<>'ABSENT' OR a.owner_claim_token IS ?)) OR
          (a.repository_id=j.repository_id AND a.pull_request_number=j.pull_request_number
            AND lower(a.head_sha)=lower(j.head_sha) AND a.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED'))
          WHERE j.id=?`)
          .get(item.claim_token, item.job_id);
        if (conflict) continue;
        if (item.handoff_state === "OPEN" && !this.hasExactDrainedLocalUnknownOwner(item)) continue;
      }
      const rollback = Symbol("drained_worktree_recovery_rollback");
      try {
        this.database.transaction(() => {
          const closed = this.database.sqlite
            .query(`UPDATE local_command_attempts_v1 SET state='CLOSED'
            WHERE job_id=? AND claim_token=? AND state='OPEN'`)
            .run(item.job_id, item.claim_token);
          if (!closed.changes && !this.isLocalCommandCustodyDrained(item.job_id, item.claim_token)) throw rollback;
          if (publisher) {
            const marked = this.database.sqlite
              .query(`UPDATE environment_requeue_items SET evidence_json=?
              WHERE operation_id=? AND job_id=? AND attempt=? AND claim_token=? AND state='checking'`)
              .run(
                '{"kind":"local_previous_owner_drained"}',
                item.operation_id,
                item.job_id,
                item.attempt,
                item.claim_token,
              );
            if (marked.changes !== 1) throw rollback;
            this.settleRecoveredLocalPublicationRequeues(new Set([item.claim_token]));
            if (
              !this.database.sqlite
                .query(`SELECT 1 FROM environment_requeue_items WHERE operation_id=?
              AND job_id=? AND attempt=? AND claim_token=? AND state='excluded'`)
                .get(item.operation_id, item.job_id, item.attempt, item.claim_token)
            )
              throw rollback;
          } else if (sealed) {
            if (!this.recoverLocalDrainedSealedPublication(item)) throw rollback;
          } else {
            if (item.handoff_state === "OPEN" && !this.closeLocalResultUnknown(item.job_id, item.claim_token))
              throw rollback;
            const operation = this.settleEnvironmentRequeue(
              item.operation_id,
              { jobId: item.job_id, attempt: item.attempt },
              {
                kind: item.drained ? "local_supervisor_drained" : "local_not_started",
                jobId: item.job_id,
                claimToken: item.claim_token,
                resultObserved: item.handoff_state === "RESULT",
                workspaceRoot: item.workspace_root,
                checkoutName: item.checkout_name,
              },
              { recoverWithoutValidator: false, retireDrainedResult: true },
            );
            const settled = operation?.items.find(
              (entry) => entry.jobId === item.job_id && entry.attempt === item.attempt,
            );
            if (!settled || (settled.state !== "excluded" && settled.state !== "requeued")) throw rollback;
            if (item.handoff_state === "OPEN" && (settled.state !== "excluded" || settled.reason !== "result_unknown"))
              throw rollback;
          }
        });
        recovered++;
      } catch (error) {
        if (error !== rollback) throw error;
      }
    }
    return recovered;
  }

  /** An open handoff is ambiguous, not a negative result; require positive receipts and the exact owner. */
  private hasExactDrainedLocalUnknownOwner(item: {
    job_id: string;
    attempt: number;
    claim_token: string;
    workspace_root: string;
    checkout_name: string;
  }): boolean {
    return (
      this.database.sqlite
        .query(`SELECT 1 FROM review_jobs j
      JOIN review_runs run ON run.id=? AND run.job_id=j.id AND run.attempt=?
        AND run.evidence_epoch IS j.evidence_epoch AND run.request_epoch IS j.request_epoch
        AND run.ci_fingerprint IS j.ci_fingerprint
      JOIN compute_environment_reservations r ON r.claim_token=run.id AND r.job_id=j.id AND r.environment_id='local'
        AND r.state IN ('DISPATCHING','RUNNING','CANCELLING','UNRESOLVED')
        AND r.accepted_at IS NULL AND r.result_digest IS NULL AND r.seal_identity_digest IS NULL
      JOIN controller_worktree_custody_v1 c ON c.claim_token=run.id AND c.job_id=j.id
        AND c.workspace_root=? AND c.checkout_name=? AND c.execution_protocol=1
        AND c.repository_id=j.repository_id AND c.pull_request_number=j.pull_request_number
        AND c.head_sha=j.head_sha AND c.base_sha=j.base_sha AND c.evidence_epoch IS j.evidence_epoch
      WHERE j.id=? AND ((j.state='RUNNING' AND j.claim_token=run.id AND run.state='RUNNING')
        OR (j.state IN ('CANCELLED','FAILED') AND j.claim_token IS NULL
          AND run.state=j.state AND run.outcome_code=j.completion_code))
        AND NOT EXISTS (SELECT 1 FROM review_runs newer_run WHERE newer_run.job_id=j.id AND newer_run.attempt>run.attempt)
        AND NOT EXISTS (SELECT 1 FROM action_reservations a WHERE a.owner_job_id=j.id
          AND (a.state<>'ABSENT' OR a.owner_claim_token IS run.id))
        AND NOT EXISTS (SELECT 1 FROM controller_worktree_custody_v1 other WHERE other.job_id=j.id
          AND other.claim_token<>run.id AND other.state NOT IN ('RECLAIMED','NEVER_MATERIALIZED'))
        AND EXISTS (SELECT 1 FROM local_command_executions_v1 x WHERE x.claim_token=run.id
          AND x.job_id=j.id AND x.state='DRAINED')
        AND EXISTS (SELECT 1 FROM controller_worktree_executions_v1 e WHERE e.claim_token=run.id
          AND e.workspace_root=? AND e.checkout_name=? AND e.state='DRAINED')
        AND NOT EXISTS (SELECT 1 FROM compute_negative_result_receipts n WHERE n.claim_token=run.id)
        AND NOT EXISTS (SELECT 1 FROM compute_orphan_result_receipts n WHERE n.claim_token=run.id)
        AND NOT EXISTS (SELECT 1 FROM remote_worktree_custody c WHERE c.claim_token=run.id AND c.result_digest IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM environment_requeue_remote_results x WHERE x.claim_token=run.id)
        AND NOT EXISTS (SELECT 1 FROM active_local_unknown_result_holds_v1 h WHERE h.repository_id=j.repository_id
          AND h.pull_request_number=j.pull_request_number AND lower(h.head_sha)=lower(j.head_sha))
        AND NOT EXISTS (SELECT 1 FROM review_jobs newer WHERE newer.repository_id=j.repository_id
          AND newer.pull_request_number=j.pull_request_number AND newer.id<>j.id
          AND (newer.state='RUNNING' OR (newer.state='QUEUED' AND j.state='RUNNING')))`)
        .get(
          item.claim_token,
          item.attempt,
          item.workspace_root,
          item.checkout_name,
          item.job_id,
          item.workspace_root,
          item.checkout_name,
        ) !== null
    );
  }

  /** Transfer only the exact current unfenced seal to the existing publication-only queue. */
  private recoverLocalDrainedSealedPublication(item: {
    operation_id: string;
    job_id: string;
    attempt: number;
    claim_token: string;
  }): boolean {
    // Revocation after sealing can outlive the replacement job. Retire only
    // the exact drained owner; never transfer its seal or replay its review.
    const superseded = this.database.sqlite
      .query(`SELECT 1 FROM review_jobs j
      JOIN review_runs run ON run.id=? AND run.job_id=j.id AND run.attempt=?
        AND run.state=j.state AND run.outcome_code=j.completion_code
        AND run.evidence_epoch IS j.evidence_epoch AND run.request_epoch IS j.request_epoch
        AND run.ci_fingerprint IS j.ci_fingerprint
      JOIN action_reservations a ON a.owner_job_id=j.id AND a.owner_claim_token=run.id
        AND a.owner_job_epoch IS run.evidence_epoch
      JOIN review_publication_intents p ON p.id=a.publication_intent_id AND p.identity_digest=a.identity_digest
        AND p.action_key=a.action_key AND p.evidence_epoch IS j.evidence_epoch
        AND p.request_epoch IS j.request_epoch AND p.ci_fingerprint IS j.ci_fingerprint
        AND p.repository_id=j.repository_id AND p.pull_request_number=j.pull_request_number
        AND p.head_sha=j.head_sha AND p.base_sha=j.base_sha AND p.review_config_id=j.review_config_id
        AND p.policy_digest=j.policy_digest AND p.observed_description_digest=j.observed_description_digest
        AND p.projection_digest=j.projection_digest AND p.identity_version=2 AND p.channel='review'
        AND p.source_tree_id IS NULL AND p.state IN ('PENDING','DEFERRED','RELEASED','ACTIVE')
      WHERE j.id=? AND j.state IN ('CANCELLED','FAILED') AND j.claim_token IS NULL
        AND NOT EXISTS (SELECT 1 FROM review_runs newer WHERE newer.job_id=j.id AND newer.attempt>run.attempt)
        AND a.state IN ('PENDING','DEFERRED','RELEASED','RESERVED')
        AND a.publication_protocol IS NULL AND a.publication_target IS NULL
        AND a.post_fenced_at IS NULL AND a.confirmed_at IS NULL AND a.absent_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM action_reservations other WHERE
          (other.owner_job_id=j.id OR (other.repository_id=j.repository_id
            AND other.pull_request_number=j.pull_request_number AND lower(other.head_sha)=lower(j.head_sha)))
          AND (other.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED')
            OR (other.state='ABSENT' AND other.owner_claim_token IS run.id)))`)
      .get(item.claim_token, item.attempt, item.job_id);
    if (superseded) {
      if (!this.computeEnvironments.releaseReservation(item.claim_token, "drained")) return false;
      return (
        this.database.sqlite
          .query(`UPDATE environment_requeue_items SET state='excluded',reason='superseded'
        WHERE operation_id=? AND job_id=? AND attempt=? AND claim_token=? AND state='checking'`)
          .run(item.operation_id, item.job_id, item.attempt, item.claim_token).changes === 1
      );
    }
    const exact = this.database.sqlite
      .query(`SELECT 1 FROM review_jobs j
      JOIN review_runs run ON run.id=j.claim_token AND run.job_id=j.id AND run.attempt=? AND run.state='RUNNING'
        AND run.evidence_epoch IS j.evidence_epoch AND run.request_epoch IS j.request_epoch
        AND run.ci_fingerprint IS j.ci_fingerprint
      JOIN action_reservations a ON a.owner_job_id=j.id AND a.owner_claim_token=run.id
        AND a.owner_job_epoch IS run.evidence_epoch
      JOIN review_publication_intents p ON p.id=a.publication_intent_id AND p.identity_digest=a.identity_digest
        AND p.action_key=a.action_key AND p.evidence_epoch IS j.evidence_epoch AND p.request_epoch IS j.request_epoch
        AND p.ci_fingerprint IS j.ci_fingerprint
      WHERE j.id=? AND j.state='RUNNING' AND run.id=?
        AND a.state IN ('PENDING','DEFERRED','RELEASED','RESERVED')
        AND a.publication_protocol IS NULL AND a.publication_target IS NULL AND a.post_fenced_at IS NULL
        AND p.state IN ('PENDING','DEFERRED','RELEASED','ACTIVE')
        AND NOT EXISTS (SELECT 1 FROM action_reservations other WHERE other.id<>a.id AND
          ((other.owner_job_id=j.id AND other.owner_job_epoch IS j.evidence_epoch
            AND other.state IN ('PENDING','DEFERRED','RELEASED','RESERVED')) OR
           (other.repository_id=j.repository_id AND other.pull_request_number=j.pull_request_number
            AND lower(other.head_sha)=lower(j.head_sha) AND other.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED'))))
        AND NOT EXISTS (SELECT 1 FROM active_local_unknown_result_holds_v1 h WHERE h.repository_id=j.repository_id
          AND h.pull_request_number=j.pull_request_number AND lower(h.head_sha)=lower(j.head_sha))
        AND NOT EXISTS (SELECT 1 FROM review_jobs other WHERE other.id<>j.id AND other.repository_id=j.repository_id
          AND other.pull_request_number=j.pull_request_number AND other.state IN ('QUEUED','RUNNING'))`)
      .get(item.attempt, item.job_id, item.claim_token);
    if (!exact) return false;
    const timestamp = now();
    this.database.sqlite
      .query(`UPDATE action_reservations SET state='DEFERRED',claim_token=NULL,
      heartbeat_at=NULL,lease_expires_at=NULL,updated_at=? WHERE owner_job_id=? AND owner_claim_token=?
      AND owner_job_epoch=(SELECT evidence_epoch FROM review_jobs WHERE id=?) AND state='RESERVED'
      AND publication_protocol IS NULL AND post_fenced_at IS NULL`)
      .run(timestamp, item.job_id, item.claim_token, item.job_id);
    this.database.sqlite
      .query(`UPDATE review_publication_intents SET state='DEFERRED',updated_at=?
      WHERE state='ACTIVE' AND id IN (SELECT publication_intent_id FROM action_reservations
        WHERE owner_job_id=? AND owner_claim_token=? AND state='DEFERRED' AND post_fenced_at IS NULL)`)
      .run(timestamp, item.job_id, item.claim_token);
    this.computeEnvironments.releaseReservation(item.claim_token, "drained");
    const disposition = this.database.sqlite
      .query(`UPDATE environment_requeue_items SET state='excluded',
      reason='completed_or_publication_owned' WHERE operation_id=? AND job_id=? AND attempt=? AND claim_token=?
      AND state='checking' RETURNING job_id`)
      .get(item.operation_id, item.job_id, item.attempt, item.claim_token);
    const run = this.database.sqlite
      .query(`UPDATE review_runs SET state='CANCELLED',finished_at=?,error='sealed_result_recovery',
      outcome_kind='retryable_lane_runtime_failure',outcome_code='sealed_result_recovery',phase='reconciliation'
      WHERE id=? AND job_id=? AND attempt=? AND state='RUNNING' RETURNING id`)
      .get(timestamp, item.claim_token, item.job_id, item.attempt);
    const job = this.database.sqlite
      .query(`UPDATE review_jobs SET state='QUEUED',started_at=NULL,finished_at=NULL,
      error='sealed_result_recovery',completion_code='sealed_result_recovery',retry_not_before=NULL,heartbeat_at=NULL,
      lease_expires_at=NULL,claim_token=NULL WHERE id=? AND state='RUNNING' AND claim_token=? RETURNING id`)
      .get(item.job_id, item.claim_token);
    if (!disposition || !run || !job) throw new Error("Sealed publication recovery lost its exact attempt");
    return true;
  }

  /** The caller holds the exclusive worker lock and the surrounding writer transaction. */
  private recoverLocalPrePublicationRequeues(previousClaims?: ReadonlySet<string>): number {
    const items = this.database.sqlite
      .query<
        {
          operation_id: string;
          job_id: string;
          attempt: number;
          pull_request_number: number;
          claim_token: string;
          reservation_state: string;
        },
        []
      >(`SELECT i.operation_id,i.job_id,i.attempt,i.pull_request_number,i.claim_token,r.state AS reservation_state
      FROM environment_requeue_items i
      JOIN environment_requeue_operations o ON o.id=i.operation_id AND o.environment_id='local'
      JOIN review_runs run ON run.id=i.claim_token AND run.job_id=i.job_id AND run.attempt=i.attempt
      JOIN compute_environment_reservations r ON r.claim_token=run.id AND r.job_id=run.job_id AND r.environment_id='local'
      WHERE i.state='checking' AND r.state IN ('RESERVED','DISPATCHING','RUNNING','CANCELLING','UNRESOLVED')`)
      .all();
    let recovered = 0;
    for (const item of items) {
      if (previousClaims && !previousClaims.has(item.claim_token)) continue;
      const target = { jobId: item.job_id, attempt: item.attempt, pullRequestNumber: item.pull_request_number };
      let operation: EnvironmentRequeueOperation | null;
      if (item.reservation_state === "RESERVED") {
        if (
          this.database.sqlite
            .query("SELECT 1 FROM local_command_attempts_v1 WHERE claim_token=?")
            .get(item.claim_token)
        )
          continue;
        operation = this.settleEnvironmentRequeue(item.operation_id, target);
      } else {
        if (previousClaims && this.recoverLocalNeverEntered(item)) {
          recovered++;
          continue;
        }
        const preWorktree = this.recoverLocalDrainedPreWorktree(item, target);
        if (preWorktree !== null) {
          if (preWorktree) recovered++;
          continue;
        }
        // Other dispositions require their own positive producer closure proof.
        if (
          !this.database.sqlite
            .query(`SELECT 1 FROM local_result_handoffs_v1
          WHERE job_id=? AND claim_token=? AND attempt=? AND state='CLOSED_UNKNOWN'`)
            .get(item.job_id, item.claim_token, item.attempt)
        )
          continue;
        const drained = this.database.sqlite
          .query(`SELECT 1 FROM local_command_attempts_v1 a
          WHERE a.job_id=? AND a.claim_token=?
            AND EXISTS (SELECT 1 FROM local_command_executions_v1 x WHERE x.claim_token=a.claim_token AND x.state='DRAINED')
            AND NOT EXISTS (SELECT 1 FROM local_command_executions_v1 x WHERE x.claim_token=a.claim_token AND x.state NOT IN ('DRAINED','NOT_STARTED'))`)
          .get(item.job_id, item.claim_token);
        if (!drained) continue;
        // A worker lock and physical drain do not establish producer handoff closure.
        if (!this.isLocalCommandCustodyDrained(item.job_id, item.claim_token)) continue;
        const custody = this.database.sqlite
          .query<{ workspace_root: string; checkout_name: string }, [string, string]>(
            "SELECT workspace_root,checkout_name FROM controller_worktree_custody_v1 WHERE job_id=? AND claim_token=?",
          )
          .all(item.job_id, item.claim_token);
        if (custody.length > 1) continue;
        const checkout = custody[0];
        // Only a positively closed unknown outcome may use the existing
        // no-worktree disposition without the stronger startup proof above.
        if (
          !checkout &&
          !this.database.sqlite
            .query(`SELECT 1 FROM local_result_handoffs_v1
          WHERE job_id=? AND claim_token=? AND attempt=? AND state='CLOSED_UNKNOWN'`)
            .get(item.job_id, item.claim_token, item.attempt)
        )
          continue;
        let worktreeProof: "local_not_started" | "local_supervisor_drained" = "local_not_started";
        if (checkout) {
          const states = this.database.sqlite
            .query<{ total: number; invalid: number; drained: number }, [string, string, string]>(
              `SELECT count(*) AS total,
              count(*) FILTER (WHERE claim_token<>? OR state NOT IN ('DRAINED','NOT_STARTED')) AS invalid,
              count(*) FILTER (WHERE state='DRAINED') AS drained
             FROM controller_worktree_executions_v1 WHERE workspace_root=? AND checkout_name=?`,
            )
            .get(item.claim_token, checkout.workspace_root, checkout.checkout_name)!;
          if (states.total === 0 || states.invalid !== 0) continue;
          if (states.drained > 0) worktreeProof = "local_supervisor_drained";
        }
        operation = this.settleEnvironmentRequeue(
          item.operation_id,
          target,
          checkout
            ? {
                kind: worktreeProof,
                jobId: item.job_id,
                claimToken: item.claim_token,
                resultObserved: false,
                workspaceRoot: checkout.workspace_root,
                checkoutName: checkout.checkout_name,
              }
            : {
                kind: "local_not_started",
                jobId: item.job_id,
                claimToken: item.claim_token,
                resultObserved: false,
                workspaceRoot: "",
                checkoutName: "",
              },
        );
      }
      if (
        operation?.items.some(
          (entry) => entry.jobId === item.job_id && entry.attempt === item.attempt && entry.state !== "checking",
        )
      )
        recovered++;
    }
    return recovered;
  }

  /** Only a captured prior owner can turn the exact untouched dispatch into a no-launch receipt. */
  private recoverLocalNeverEntered(item: {
    operation_id: string;
    job_id: string;
    attempt: number;
    claim_token: string;
  }): boolean {
    const proven = this.database.sqlite
      .query(`SELECT 1 FROM environment_requeue_items i
      JOIN environment_requeue_operations o ON o.id=i.operation_id AND o.environment_id='local'
      JOIN review_runs run ON run.id=i.claim_token AND run.job_id=i.job_id AND run.attempt=i.attempt
      JOIN review_jobs j ON j.id=run.job_id AND j.evidence_epoch IS run.evidence_epoch
        AND j.request_epoch IS run.request_epoch AND j.ci_fingerprint IS run.ci_fingerprint
      JOIN compute_environment_reservations r ON r.claim_token=run.id AND r.job_id=run.job_id
        AND r.environment_id='local' AND r.state='RUNNING' AND r.descriptor_digest IS NOT NULL
        AND r.started_at IS NOT NULL AND r.accepted_at IS NULL AND r.result_digest IS NULL AND r.seal_identity_digest IS NULL
      JOIN local_command_attempts_v1 a ON a.claim_token=run.id AND a.job_id=run.job_id AND a.state='OPEN'
      WHERE i.operation_id=? AND i.job_id=? AND i.attempt=? AND i.claim_token=? AND i.state='checking'
        AND ((j.state='RUNNING' AND j.claim_token=run.id AND run.state='RUNNING') OR
          (j.state IN ('CANCELLED','FAILED') AND j.claim_token IS NULL AND j.completion_code IS NOT NULL
            AND run.state=j.state AND run.outcome_code=j.completion_code))
        AND NOT EXISTS (SELECT 1 FROM review_runs later WHERE later.job_id=run.job_id AND later.attempt>run.attempt)
        AND NOT EXISTS (SELECT 1 FROM local_command_executions_v1 x WHERE x.claim_token=run.id)
        AND NOT EXISTS (SELECT 1 FROM local_result_handoffs_v1 h WHERE h.claim_token=run.id)
        AND NOT EXISTS (SELECT 1 FROM controller_worktree_custody_v1 c
          WHERE c.claim_token=run.id OR (c.job_id=run.job_id AND (c.claim_token IS NULL OR c.execution_protocol=0)))
        AND NOT EXISTS (SELECT 1 FROM controller_worktree_executions_v1 e WHERE e.claim_token=run.id)
        AND NOT EXISTS (SELECT 1 FROM action_reservations p WHERE
          (p.owner_job_id=j.id AND p.owner_job_epoch IS j.evidence_epoch) OR
          (p.repository_id=j.repository_id AND p.pull_request_number=j.pull_request_number
            AND lower(p.head_sha)=lower(j.head_sha) AND p.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED')))
        AND NOT EXISTS (SELECT 1 FROM compute_negative_result_receipts n WHERE n.claim_token=run.id)
        AND NOT EXISTS (SELECT 1 FROM compute_orphan_result_receipts n WHERE n.claim_token=run.id)
        AND NOT EXISTS (SELECT 1 FROM remote_worktree_custody c WHERE c.claim_token=run.id AND c.result_digest IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM environment_requeue_remote_results x WHERE x.claim_token=run.id)
        AND NOT EXISTS (SELECT 1 FROM active_local_unknown_result_holds_v1 h WHERE h.repository_id=j.repository_id
          AND h.pull_request_number=j.pull_request_number AND lower(h.head_sha)=lower(j.head_sha))`)
      .get(item.operation_id, item.job_id, item.attempt, item.claim_token);
    if (!proven || this.hasRecoverableSealedReview(item.job_id, false)) return false;
    const rollback = Symbol("never_entered_recovery_rollback");
    try {
      return this.database.transaction(() => {
        if (!this.closeNeverStartedLocalReview(item.job_id, item.claim_token)) throw rollback;
        return true;
      });
    } catch (error) {
      if (error === rollback) return false;
      throw error;
    }
  }

  /** Lock-held recovery of an admitted attempt that never reached worktree custody. */
  private recoverLocalDrainedPreWorktree(
    item: { operation_id: string; job_id: string; attempt: number; claim_token: string },
    target: EnvironmentRequeueTarget,
  ): boolean | null {
    const proven = this.database.sqlite
      .query(`SELECT 1 FROM environment_requeue_items i
      JOIN environment_requeue_operations o ON o.id=i.operation_id AND o.environment_id='local'
      JOIN review_runs run ON run.id=i.claim_token AND run.job_id=i.job_id AND run.attempt=i.attempt
      JOIN review_jobs j ON j.id=run.job_id
      JOIN compute_environment_reservations r ON r.claim_token=run.id AND r.job_id=run.job_id
        AND r.environment_id='local' AND r.state IN ('DISPATCHING','RUNNING','CANCELLING','UNRESOLVED')
        AND r.accepted_at IS NULL AND r.result_digest IS NULL AND r.seal_identity_digest IS NULL
      JOIN local_command_attempts_v1 a ON a.claim_token=run.id AND a.job_id=run.job_id
        AND a.state IN ('OPEN','CLOSED')
      JOIN local_result_handoffs_v1 h ON h.claim_token=run.id AND h.job_id=run.job_id
        AND h.attempt=run.attempt AND h.state IN ('OPEN','CLOSED_NO_RESULT')
      WHERE i.operation_id=? AND i.job_id=? AND i.attempt=? AND i.claim_token=? AND i.state='checking'
        AND EXISTS (SELECT 1 FROM local_command_executions_v1 x WHERE x.claim_token=run.id AND x.job_id=run.job_id)
        AND NOT EXISTS (SELECT 1 FROM local_command_executions_v1 x WHERE x.claim_token=run.id
          AND (x.job_id<>run.job_id OR x.state NOT IN ('DRAINED','NOT_STARTED')))
        AND NOT EXISTS (SELECT 1 FROM controller_worktree_custody_v1 c
          WHERE c.claim_token=run.id OR (c.job_id=run.job_id AND (c.claim_token IS NULL OR c.execution_protocol=0)))
        AND NOT EXISTS (SELECT 1 FROM controller_worktree_executions_v1 e WHERE e.claim_token=run.id)
        AND NOT EXISTS (SELECT 1 FROM action_reservations p WHERE
          (p.owner_job_id=j.id AND p.owner_job_epoch IS j.evidence_epoch) OR
          (p.repository_id=j.repository_id AND p.pull_request_number=j.pull_request_number
            AND lower(p.head_sha)=lower(j.head_sha) AND p.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED')))
        AND NOT EXISTS (SELECT 1 FROM compute_negative_result_receipts n WHERE n.claim_token=run.id)
        AND NOT EXISTS (SELECT 1 FROM compute_orphan_result_receipts n WHERE n.claim_token=run.id)
        AND NOT EXISTS (SELECT 1 FROM remote_worktree_custody c WHERE c.claim_token=run.id AND c.result_digest IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM environment_requeue_remote_results x WHERE x.claim_token=run.id)
        AND NOT EXISTS (SELECT 1 FROM active_local_unknown_result_holds_v1 h WHERE h.repository_id=j.repository_id
          AND h.pull_request_number=j.pull_request_number AND lower(h.head_sha)=lower(j.head_sha))`)
      .get(item.operation_id, item.job_id, item.attempt, item.claim_token);
    if (!proven || this.hasRecoverableSealedReview(item.job_id, false)) return null;
    const rollback = Symbol("pre_worktree_recovery_rollback");
    try {
      return this.database.transaction(() => {
        const command = this.database.sqlite
          .query(`UPDATE local_command_attempts_v1 SET state='CLOSED'
          WHERE claim_token=? AND job_id=? AND state='OPEN'`)
          .run(item.claim_token, item.job_id);
        if (command.changes === 0 && !this.isLocalCommandCustodyDrained(item.job_id, item.claim_token)) throw rollback;
        const handoff = this.database.sqlite
          .query(`UPDATE local_result_handoffs_v1 SET state='CLOSED_NO_RESULT'
          WHERE claim_token=? AND job_id=? AND attempt=? AND state='OPEN'`)
          .run(item.claim_token, item.job_id, item.attempt);
        if (
          handoff.changes === 0 &&
          !this.database.sqlite
            .query(`SELECT 1 FROM local_result_handoffs_v1
          WHERE claim_token=? AND job_id=? AND attempt=? AND state='CLOSED_NO_RESULT'`)
            .get(item.claim_token, item.job_id, item.attempt)
        )
          throw rollback;
        const operation = this.settleEnvironmentRequeue(item.operation_id, target, {
          kind: "local_not_started",
          jobId: item.job_id,
          claimToken: item.claim_token,
          resultObserved: false,
          workspaceRoot: "",
          checkoutName: "",
        });
        const settled = operation?.items.find((entry) => entry.jobId === item.job_id && entry.attempt === item.attempt);
        if (
          !settled ||
          (settled.state !== "requeued" && !(settled.state === "excluded" && settled.reason === "superseded"))
        )
          throw rollback;
        return true;
      });
    } catch (error) {
      if (error === rollback) return false;
      throw error;
    }
  }

  /** Retire only a physically drained exact attempt owned by a fenced publication. */
  protected settleRecoveredLocalPublicationRequeues(previousClaims?: ReadonlySet<string>): number {
    const items = this.database.sqlite
      .query<
        { operation_id: string; job_id: string; attempt: number; claim_token: string; publication_state: string },
        [string]
      >(`SELECT i.operation_id,i.job_id,i.attempt,i.claim_token,a.state AS publication_state
      FROM environment_requeue_items i
      JOIN environment_requeue_operations o ON o.id=i.operation_id AND o.environment_id='local'
      JOIN review_jobs j ON j.id=i.job_id
      JOIN review_runs run ON run.id=i.claim_token AND run.job_id=j.id AND run.attempt=i.attempt
        AND run.evidence_epoch IS j.evidence_epoch
      JOIN action_reservations a ON a.owner_job_id=j.id AND a.owner_claim_token=run.id
        AND a.owner_job_epoch IS run.evidence_epoch
      JOIN review_publication_intents p ON p.id=a.publication_intent_id
        AND p.identity_digest=a.identity_digest AND p.action_key=a.action_key
        AND ((a.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING') AND p.state='ACTIVE')
          OR (a.state='CONFIRMED' AND p.state='CONFIRMED' AND j.state='COMPLETED' AND run.state='COMPLETED')
          OR (a.state='ABSENT' AND p.state='ABSENT' AND j.state='FAILED' AND j.completion_code='publication_absent'
            AND run.state='FAILED' AND run.outcome_code='publication_absent'))
      JOIN compute_environment_reservations r ON r.claim_token=run.id AND r.job_id=j.id AND r.environment_id='local'
      WHERE i.state='checking' AND i.evidence_json=?`)
      .all('{"kind":"local_previous_owner_drained"}');
    let recovered = 0;
    for (const item of items) {
      if (previousClaims && !previousClaims.has(item.claim_token)) continue;
      this.computeEnvironments.releaseReservation(item.claim_token, "drained");
      this.database.sqlite
        .query(`UPDATE environment_requeue_items SET state='excluded',reason=?
        WHERE operation_id=? AND job_id=? AND attempt=? AND state='checking'`)
        .run(
          item.publication_state === "CONFIRMED" || item.publication_state === "ABSENT"
            ? "completed_or_publication_owned"
            : "publication_pending",
          item.operation_id,
          item.job_id,
          item.attempt,
        );
      recovered++;
    }
    return recovered;
  }

  /** Settle only coordinator-verified original-owner journal and physical-drain evidence. */
  settleEnvironmentRequeue(
    id: string,
    target: EnvironmentRequeueTarget,
    proof?: RemoteReviewDrainConvergence | LocalReviewDrainConvergence | LocalReviewNotStarted,
    options?: { readonly recoverWithoutValidator: boolean; readonly retireDrainedResult?: boolean },
  ): EnvironmentRequeueOperation | null {
    return this.database.transaction(() => {
      const item = this.database.sqlite
        .query<{ claim_token: string | null; state: string; environment_id: string }, [string, string, number]>(
          `SELECT i.claim_token,i.state,o.environment_id FROM environment_requeue_items i
         JOIN environment_requeue_operations o ON o.id=i.operation_id
         WHERE i.operation_id=? AND i.job_id=? AND i.attempt=?`,
        )
        .get(id, target.jobId, target.attempt);
      if (!item || item.state !== "checking") return this.getEnvironmentRequeue(id);
      // Only the original resident can publish this descriptor-bound receipt.
      // Generic environment faults and arbitrary retained digests remain results.
      const expiryDigest =
        proof &&
        !("kind" in proof) &&
        options?.recoverWithoutValidator === true &&
        proof.noResult === false &&
        proof.evidence === "supervisor_drained" &&
        !proof.terminalUnknown &&
        !proof.admissionReceipt &&
        proof.retainedResultDigest &&
        /^[a-f0-9]{64}$/.test(proof.descriptorDigest) &&
        proof.retainedResultDigest === reviewAgentResultDigest(expiredWithoutAnalysisResult(proof.descriptorDigest)) &&
        !this.hasRecoverableSealedReview(target.jobId, false) &&
        !this.hasFencedReviewPost(target.jobId) &&
        this.database.sqlite
          .query("SELECT 1 FROM environment_requeue_remote_results WHERE claim_token=? AND result_digest=?")
          .get(item.claim_token!, proof.retainedResultDigest)
          ? proof.retainedResultDigest
          : null;
      const eligible = this.database.sqlite
        .query<{ claim_token: string }, [string, number, string, string, string | null]>(`SELECT j.claim_token
        FROM review_jobs j JOIN review_runs run ON run.id=j.claim_token AND run.job_id=j.id
        JOIN compute_environment_reservations r ON r.claim_token=run.id AND r.job_id=j.id
        WHERE j.id=? AND run.attempt=? AND run.id=? AND r.environment_id=? AND j.state='RUNNING' AND run.state='RUNNING'
          AND j.evidence_epoch IS run.evidence_epoch AND j.request_epoch IS run.request_epoch AND j.ci_fingerprint IS run.ci_fingerprint
          AND r.accepted_at IS NULL AND r.result_digest IS NULL AND r.seal_identity_digest IS NULL
          AND NOT EXISTS (SELECT 1 FROM action_reservations a WHERE
              (a.owner_job_id=j.id AND a.owner_job_epoch IS j.evidence_epoch) OR
              (a.repository_id=j.repository_id AND a.pull_request_number=j.pull_request_number
                AND lower(a.head_sha)=lower(j.head_sha) AND a.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED')))
          AND NOT EXISTS (SELECT 1 FROM compute_negative_result_receipts n WHERE n.claim_token=r.claim_token)
          AND NOT EXISTS (SELECT 1 FROM compute_orphan_result_receipts n WHERE n.claim_token=r.claim_token)
          AND NOT EXISTS (SELECT 1 FROM remote_worktree_custody c WHERE c.claim_token=r.claim_token AND c.result_digest IS NOT NULL AND c.result_digest IS NOT ?5)
          AND NOT EXISTS (SELECT 1 FROM active_local_unknown_result_holds_v1 h WHERE h.repository_id=j.repository_id
            AND h.pull_request_number=j.pull_request_number AND lower(h.head_sha)=lower(j.head_sha))
          AND NOT EXISTS (SELECT 1 FROM environment_requeue_remote_results x WHERE x.claim_token=r.claim_token AND x.result_digest IS NOT ?5)
          AND NOT EXISTS (SELECT 1 FROM review_jobs newer WHERE newer.repository_id=j.repository_id
            AND newer.pull_request_number=j.pull_request_number AND newer.id<>j.id AND newer.state IN ('QUEUED','RUNNING'))`)
        .get(target.jobId, target.attempt, item.claim_token!, item.environment_id, expiryDigest);
      const finished =
        !eligible &&
        this.database.sqlite
          .query(`SELECT 1 FROM review_jobs j
          LEFT JOIN compute_environment_reservations r ON r.claim_token=?
          WHERE j.id=? AND (j.state='COMPLETED' OR r.accepted_at IS NOT NULL OR r.result_digest IS NOT NULL
            OR r.seal_identity_digest IS NOT NULL
            OR EXISTS (SELECT 1 FROM compute_negative_result_receipts n WHERE n.claim_token=?)
            OR EXISTS (SELECT 1 FROM compute_orphan_result_receipts n WHERE n.claim_token=?)
            OR EXISTS (SELECT 1 FROM remote_worktree_custody c WHERE c.claim_token=r.claim_token AND c.result_digest IS NOT NULL)
            OR EXISTS (SELECT 1 FROM environment_requeue_remote_results x WHERE x.claim_token=r.claim_token)
            OR EXISTS (SELECT 1 FROM action_reservations a WHERE a.repository_id=j.repository_id
              AND a.pull_request_number=j.pull_request_number AND lower(a.head_sha)=lower(j.head_sha)
              AND a.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED')))`)
          .get(item.claim_token!, target.jobId, item.claim_token!, item.claim_token!);
      let neverDispatched = false;
      let localResultUnknown = false;
      let remoteResultUnknown = false;
      if (!proof) {
        // The RESERVED -> RELEASED CAS competes under this writer transaction
        // with the descriptor/dispatch fence; a null descriptor alone is not proof.
        const retired = this.database.sqlite
          .query(`UPDATE compute_environment_reservations SET state='RELEASED',updated_at=?
          WHERE claim_token=? AND job_id=? AND environment_id=? AND state='RESERVED'
            AND descriptor_digest IS NULL AND started_at IS NULL AND accepted_at IS NULL
            AND result_digest IS NULL AND seal_identity_digest IS NULL
            AND NOT EXISTS (SELECT 1 FROM environment_requeue_remote_results x WHERE x.claim_token=compute_environment_reservations.claim_token)
            AND NOT EXISTS (SELECT 1 FROM remote_worktree_custody c WHERE c.claim_token=compute_environment_reservations.claim_token AND c.result_digest IS NOT NULL)
            AND NOT EXISTS (SELECT 1 FROM controller_worktree_custody_v1 c WHERE c.claim_token=compute_environment_reservations.claim_token)
            AND (environment_id<>'local' OR (NOT EXISTS (SELECT 1 FROM local_command_attempts_v1 a
              WHERE a.claim_token=compute_environment_reservations.claim_token)
              AND NOT EXISTS (SELECT 1 FROM local_result_handoffs_v1 h
                WHERE h.claim_token=compute_environment_reservations.claim_token)))
            RETURNING claim_token`)
          .get(now(), item.claim_token!, target.jobId, item.environment_id);
        if (retired) {
          if (item.environment_id === "local") {
            const fenced = this.database.sqlite
              .query(`INSERT INTO local_command_attempts_v1 (claim_token,job_id,state)
              VALUES (?,?,'CLOSED') ON CONFLICT(claim_token) DO NOTHING`)
              .run(item.claim_token!, target.jobId);
            if (fenced.changes !== 1) throw new Error("Local never-dispatch registration fence lost");
          }
          if (!eligible) {
            this.database.sqlite
              .query(
                "UPDATE environment_requeue_items SET state='excluded',reason='superseded_or_result' WHERE operation_id=? AND job_id=? AND attempt=? AND state='checking'",
              )
              .run(id, target.jobId, target.attempt);
            return this.getEnvironmentRequeue(id);
          }
          neverDispatched = true;
          proof = {
            kind: "local_not_started",
            resultObserved: false,
            jobId: target.jobId,
            claimToken: item.claim_token!,
            workspaceRoot: "",
            checkoutName: "",
          };
        }
      }
      if (!proof) return this.getEnvironmentRequeue(id);
      if ("kind" in proof) {
        if (item.environment_id === "local" && !neverDispatched) {
          if (!this.isLocalCommandCustodyDrained(target.jobId, item.claim_token!))
            return this.getEnvironmentRequeue(id);
          const handoff = this.database.sqlite
            .query<{ state: string }, [string, string]>(
              "SELECT state FROM local_result_handoffs_v1 WHERE job_id=? AND claim_token=?",
            )
            .get(target.jobId, item.claim_token!);
          if (!handoff || handoff.state === "OPEN") return this.getEnvironmentRequeue(id);
          if (handoff.state === "RESULT") proof = { ...proof, resultObserved: true };
          else if (handoff.state === "CLOSED_NO_RESULT") proof = { ...proof, resultObserved: false };
          else if (handoff.state === "CLOSED_UNKNOWN") {
            localResultUnknown = true;
            proof = { ...proof, resultObserved: true };
          } else return this.getEnvironmentRequeue(id);
        }
        if (
          proof.jobId !== target.jobId ||
          proof.claimToken !== item.claim_token ||
          typeof proof.resultObserved !== "boolean"
        )
          return this.getEnvironmentRequeue(id);
        if (proof.kind === "local_not_started") {
          if (item.environment_id !== "local" && !neverDispatched) return this.getEnvironmentRequeue(id);
          if (item.environment_id === "local" && !neverDispatched) {
            const unsafeCustody = this.database.sqlite
              .query(`SELECT 1 FROM controller_worktree_custody_v1 c
              WHERE c.job_id=? AND c.claim_token=? AND (c.workspace_root<>? OR c.checkout_name<>? OR c.execution_protocol<>1 OR EXISTS (
                SELECT 1 FROM controller_worktree_executions_v1 e WHERE e.workspace_root=c.workspace_root
                  AND e.checkout_name=c.checkout_name AND (e.claim_token<>c.claim_token OR e.state<>'NOT_STARTED')))`)
              .get(target.jobId, item.claim_token!, proof.workspaceRoot, proof.checkoutName);
            if (unsafeCustody) return this.getEnvironmentRequeue(id);
            this.computeEnvironments.releaseReservation(item.claim_token!, "drained");
          }
        } else {
          if (item.environment_id !== "local") return this.getEnvironmentRequeue(id);
          // Runtime supplies this only after the exact attempt has unwound. Every
          // worktree execution must independently have a durable supervisor drain.
          const drained = this.database.sqlite
            .query(`SELECT 1 FROM controller_worktree_custody_v1 c
          WHERE c.workspace_root=? AND c.checkout_name=? AND c.job_id=? AND c.claim_token=? AND c.execution_protocol=1
            AND EXISTS (SELECT 1 FROM controller_worktree_executions_v1 e WHERE e.workspace_root=c.workspace_root
              AND e.checkout_name=c.checkout_name AND e.claim_token=c.claim_token AND e.state='DRAINED')
            AND NOT EXISTS (SELECT 1 FROM controller_worktree_executions_v1 e WHERE e.workspace_root=c.workspace_root
              AND e.checkout_name=c.checkout_name AND (e.claim_token<>c.claim_token OR e.state NOT IN ('DRAINED','NOT_STARTED')))`)
            .get(proof.workspaceRoot, proof.checkoutName, target.jobId, item.claim_token!);
          if (!drained) return this.getEnvironmentRequeue(id);
          const pendingPublication = this.database.sqlite
            .query(`SELECT 1 FROM action_reservations a
            WHERE a.owner_job_id=? AND a.owner_claim_token=? AND a.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING')`)
            .get(target.jobId, item.claim_token!);
          if (pendingPublication) {
            this.database.sqlite
              .query(`UPDATE environment_requeue_items SET evidence_json=?
              WHERE operation_id=? AND job_id=? AND attempt=? AND state='checking'`)
              .run('{"kind":"local_previous_owner_drained"}', id, target.jobId, target.attempt);
            this.settleRecoveredLocalPublicationRequeues(new Set([item.claim_token!]));
            return this.getEnvironmentRequeue(id);
          }
          this.computeEnvironments.releaseReservation(item.claim_token!, "drained");
        }
      } else {
        const receipt = proof.admissionReceipt;
        const knownResult =
          this.database.sqlite
            .query("SELECT 1 FROM environment_requeue_remote_results WHERE claim_token=?")
            .get(item.claim_token!) !== null;
        if (
          (proof.terminalUnknown === true &&
            (knownResult || receipt?.closedNoResult === true || receipt?.decision === "never_admit")) ||
          (!knownResult &&
            (proof.noResult !== true ||
              (!(receipt?.closedNoResult === true) &&
                !(proof.terminalUnknown === true && proof.evidence === "supervisor_drained")))) ||
          proof.environmentId === "local" ||
          proof.environmentId !== item.environment_id ||
          proof.jobId !== target.jobId ||
          proof.claimToken !== item.claim_token ||
          proof.attemptId !== item.claim_token ||
          (receipt !== undefined &&
            (receipt.attemptId !== item.claim_token ||
              receipt.environmentId !== proof.environmentId ||
              receipt.agentId !== proof.agentId ||
              receipt.agentIncarnation !== proof.agentIncarnation ||
              receipt.descriptorDigest !== proof.descriptorDigest ||
              (receipt.decision !== "admitted" && receipt.decision !== "never_admit"))) ||
          (proof.evidence !== "supervisor_drained" &&
            !(
              proof.evidence === "not_started" &&
              (knownResult ||
                (receipt?.closedNoResult === true &&
                  (receipt.decision === "admitted" || receipt.decision === "never_admit")))
            ))
        )
          return this.getEnvironmentRequeue(id);
        remoteResultUnknown = !knownResult && proof.terminalUnknown === true && receipt?.closedNoResult !== true;
        if (remoteResultUnknown) {
          // Cancellation does not prove a result; the exact original run and
          // reservation still own the terminal disposition regardless of its reason.
          const exact = this.database.sqlite
            .query(`SELECT 1 FROM review_jobs j
            JOIN review_runs run ON run.job_id=j.id
            JOIN compute_environment_reservations r ON r.claim_token=run.id AND r.job_id=j.id
            WHERE j.id=? AND run.id=? AND run.attempt=?
              AND ((j.state='RUNNING' AND j.claim_token=run.id AND run.state='RUNNING') OR
                (j.state IN ('CANCELLED','FAILED') AND j.claim_token IS NULL
                  AND run.state=j.state AND run.outcome_code=j.completion_code))
              AND NOT EXISTS (SELECT 1 FROM review_runs newer WHERE newer.job_id=j.id AND newer.attempt>run.attempt)
              AND j.evidence_epoch IS run.evidence_epoch AND j.request_epoch IS run.request_epoch
              AND j.ci_fingerprint IS run.ci_fingerprint AND r.environment_id=? AND r.agent_id=?
              AND r.agent_incarnation=? AND r.descriptor_digest=? AND r.accepted_at IS NULL
              AND r.result_digest IS NULL AND r.seal_identity_digest IS NULL
              AND NOT EXISTS (SELECT 1 FROM compute_negative_result_receipts n WHERE n.claim_token=r.claim_token)
              AND NOT EXISTS (SELECT 1 FROM compute_orphan_result_receipts n WHERE n.claim_token=r.claim_token)
              AND NOT EXISTS (SELECT 1 FROM remote_worktree_custody c WHERE c.claim_token=r.claim_token AND c.result_digest IS NOT NULL)
              AND NOT EXISTS (SELECT 1 FROM active_local_unknown_result_holds_v1 h WHERE h.repository_id=j.repository_id
                AND h.pull_request_number=j.pull_request_number AND lower(h.head_sha)=lower(j.head_sha))
              AND NOT EXISTS (SELECT 1 FROM action_reservations a WHERE
                (a.owner_job_id=j.id AND a.owner_job_epoch IS j.evidence_epoch
                  AND (a.state<>'ABSENT' OR a.owner_claim_token=run.id)) OR
                (a.repository_id=j.repository_id AND a.pull_request_number=j.pull_request_number
                  AND lower(a.head_sha)=lower(j.head_sha) AND a.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED')))`)
            .get(
              target.jobId,
              item.claim_token!,
              target.attempt,
              proof.environmentId,
              proof.agentId,
              proof.agentIncarnation,
              proof.descriptorDigest,
            );
          if (!exact || this.hasRecoverableSealedReview(target.jobId, false)) return this.getEnvironmentRequeue(id);
        }
        if (!this.computeEnvironments.recordReservationDrain(item.claim_token!, proof))
          return this.getEnvironmentRequeue(id);
        if (remoteResultUnknown) {
          this.database.sqlite
            .query(`INSERT INTO remote_unknown_result_receipts_v1
            (claim_token,environment_id,agent_id,agent_incarnation,descriptor_digest) VALUES (?,?,?,?,?)`)
            .run(item.claim_token!, proof.environmentId, proof.agentId, proof.agentIncarnation, proof.descriptorDigest);
        }
        if (
          knownResult &&
          !(expiryDigest && eligible) &&
          options?.recoverWithoutValidator === true &&
          !this.hasFencedReviewPost(target.jobId) &&
          !this.hasRecoverableSealedReview(target.jobId, false)
        ) {
          // A retained result may be orphaned only when the manager has no
          // validator and no durable result/publication owner won the race.
          const timestamp = now();
          const retired = this.database.sqlite
            .query(`UPDATE review_jobs SET state='FAILED',finished_at=?,error='retained_result_recovery',
            completion_code='retained_result_recovery',heartbeat_at=NULL,lease_expires_at=NULL,claim_token=NULL
            WHERE id=? AND state='RUNNING' AND claim_token=?
              AND EXISTS (SELECT 1 FROM review_runs run WHERE run.id=? AND run.job_id=review_jobs.id
                AND run.state='RUNNING' AND run.evidence_epoch IS review_jobs.evidence_epoch
                AND run.request_epoch IS review_jobs.request_epoch AND run.ci_fingerprint IS review_jobs.ci_fingerprint)
              AND EXISTS (SELECT 1 FROM compute_environment_reservations r WHERE r.claim_token=? AND r.job_id=review_jobs.id
                AND r.accepted_at IS NULL AND r.result_digest IS NULL AND r.seal_identity_digest IS NULL)
              AND NOT EXISTS (SELECT 1 FROM action_reservations a WHERE a.owner_job_id=review_jobs.id
                AND a.owner_job_epoch IS review_jobs.evidence_epoch)
              AND NOT EXISTS (SELECT 1 FROM compute_negative_result_receipts n WHERE n.claim_token=review_jobs.claim_token)
            RETURNING id`)
            .get(timestamp, target.jobId, item.claim_token!, item.claim_token!, item.claim_token!);
          if (retired) {
            const run = this.database.sqlite
              .query(`UPDATE review_runs SET state='FAILED',finished_at=?,error='retained_result_recovery',
              outcome_kind='runtime_failure',outcome_code='retained_result_recovery',phase='reconciliation'
              WHERE id=? AND job_id=? AND state='RUNNING' RETURNING id`)
              .get(timestamp, item.claim_token!, target.jobId);
            if (!run) throw new Error("Retained result recovery lost its exact run");
          }
        }
      }
      const unknownPublicationOwned =
        (localResultUnknown || remoteResultUnknown) &&
        (this.hasRecoverableSealedReview(target.jobId, false) ||
          this.database.sqlite
            .query(`SELECT 1 FROM review_jobs j JOIN action_reservations a
          ON a.repository_id=j.repository_id AND a.pull_request_number=j.pull_request_number
            AND lower(a.head_sha)=lower(j.head_sha)
          WHERE j.id=? AND ((a.owner_job_id=j.id AND a.owner_job_epoch IS j.evidence_epoch
            AND (a.state<>'ABSENT' OR a.owner_claim_token=?))
            OR a.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED'))`)
            .get(target.jobId, item.claim_token!) !== null);
      if ((localResultUnknown || remoteResultUnknown) && !finished && !unknownPublicationOwned) {
        const timestamp = now();
        const job = this.database.sqlite
          .query(`UPDATE review_jobs SET state='FAILED',finished_at=?,error='result_unknown',
          completion_code='result_unknown',retry_not_before=NULL,heartbeat_at=NULL,lease_expires_at=NULL,claim_token=NULL
          WHERE id=? AND state='RUNNING' AND claim_token=? AND EXISTS (
            SELECT 1 FROM review_runs run WHERE run.id=? AND run.job_id=review_jobs.id AND run.attempt=?
              AND run.state='RUNNING' AND run.evidence_epoch IS review_jobs.evidence_epoch
              AND run.request_epoch IS review_jobs.request_epoch AND run.ci_fingerprint IS review_jobs.ci_fingerprint
          ) RETURNING repository_id,pull_request_number,head_sha`)
          .get(timestamp, target.jobId, item.claim_token!, item.claim_token!, target.attempt) as {
          repository_id: string;
          pull_request_number: number;
          head_sha: string;
        } | null;
        const original =
          job ??
          this.database.sqlite
            .query<{ repository_id: string; pull_request_number: number; head_sha: string }, [string, string, number]>(
              `SELECT j.repository_id,j.pull_request_number,j.head_sha FROM review_jobs j
           JOIN review_runs run ON run.job_id=j.id WHERE j.id=? AND run.id=? AND run.attempt=?
             AND NOT (j.state='RUNNING' AND j.claim_token=run.id)`,
            )
            .get(target.jobId, item.claim_token!, target.attempt);
        if (!original) throw new Error("Unknown result lost its exact job");
        const run = this.database.sqlite
          .query(`UPDATE review_runs SET state='FAILED',finished_at=?,error='result_unknown',
          outcome_kind='runtime_failure',outcome_code='result_unknown',phase='reconciliation'
          WHERE id=? AND job_id=? AND attempt=? AND state='RUNNING' RETURNING id`)
          .get(timestamp, item.claim_token!, target.jobId, target.attempt);
        if (job && !run) throw new Error("Unknown result lost its exact attempt");
        this.createUnknownResultHold(
          item.claim_token!,
          original.repository_id,
          original.pull_request_number,
          original.head_sha,
        );
        this.database.sqlite
          .query(
            "UPDATE environment_requeue_items SET state='excluded',reason='result_unknown' WHERE operation_id=? AND job_id=? AND attempt=? AND state='checking'",
          )
          .run(id, target.jobId, target.attempt);
        return this.getEnvironmentRequeue(id);
      }
      if (
        !eligible ||
        ("kind" in proof && (proof.resultObserved || this.hasRecoverableSealedReview(target.jobId, false)))
      ) {
        this.database.sqlite
          .query(
            "UPDATE environment_requeue_items SET state='excluded',reason=? WHERE operation_id=? AND job_id=? AND attempt=? AND state='checking'",
          )
          .run(
            finished ||
              ("kind" in proof && proof.resultObserved) ||
              this.hasRecoverableSealedReview(target.jobId, false)
              ? "completed_or_publication_owned"
              : "superseded",
            id,
            target.jobId,
            target.attempt,
          );
        if (
          options?.retireDrainedResult &&
          eligible &&
          item.environment_id === "local" &&
          "kind" in proof &&
          proof.resultObserved
        ) {
          this.retireExcludedResult(target.jobId, eligible.claim_token);
        }
        return this.getEnvironmentRequeue(id);
      }
      const timestamp = now();
      this.database.sqlite
        .query(
          "UPDATE environment_requeue_items SET state='requeued',reason=NULL,evidence_json=? WHERE operation_id=? AND job_id=? AND attempt=? AND state='checking'",
        )
        .run(
          canonicalizeJson(
            "kind" in proof || expiryDigest
              ? { ...proof }
              : { ...proof, admissionReceipt: { ...proof.admissionReceipt! } },
          ),
          id,
          target.jobId,
          target.attempt,
        );
      const job = this.database.sqlite
        .query(`UPDATE review_jobs SET state='QUEUED',started_at=NULL,finished_at=NULL,
        error=NULL,completion_code=NULL,retry_not_before=NULL,heartbeat_at=NULL,lease_expires_at=NULL,claim_token=NULL
        WHERE id=? AND state='RUNNING' AND claim_token=? RETURNING id`)
        .get(target.jobId, item.claim_token!);
      const run = this.database.sqlite
        .query(`UPDATE review_runs SET state='CANCELLED',finished_at=?,error='claim_cancelled',
        outcome_kind='claim_cancelled',outcome_code='claim_cancelled',phase='operator'
        WHERE id=? AND job_id=? AND attempt=? AND state='RUNNING' RETURNING id`)
        .get(timestamp, item.claim_token!, target.jobId, target.attempt);
      if (!job || !run) throw new Error("Environment requeue lost its exact attempt");
      return this.getEnvironmentRequeue(id);
    });
  }

  private startupPolicyContinuation:
    | Readonly<{
        repositoryId: string;
        sourceReviewConfigId: string;
        targetReviewConfigId: string;
        policyDigest: string;
        githubHost: string;
        source?: JobRow;
      }>
    | undefined;

  hasAutoSelfReviewCoverage(
    repositoryId: string,
    pullRequestNumber: number,
    headSha: string,
    principal: { host: string; userId: string },
  ): boolean {
    const row = this.database.sqlite
      .query<{ covered: number }, [string, number, string, string, string]>(
        `SELECT ${autoSelfReviewCoverageSql({ repositoryId: "candidate.repository_id", pullRequestNumber: "candidate.pull_request_number", headSha: "candidate.head_sha", userId: "candidate.user_id", host: "candidate.host" })} AS covered
       FROM (SELECT ? AS repository_id, ? AS pull_request_number, ? AS head_sha, ? AS user_id, ? AS host) AS candidate`,
      )
      .get(repositoryId, pullRequestNumber, headSha, principal.userId, principal.host);
    return row?.covered === 1;
  }

  private hasLiveAutoSelfReview(repositoryId: string, pullRequestNumber: number, headSha: string): boolean {
    return (
      this.database.sqlite
        .query<{ id: string }, [string, number, string]>(
          `SELECT id FROM review_jobs WHERE repository_id = ? AND pull_request_number = ?
        AND lower(head_sha) = lower(?) AND request_authority = 'auto_self' AND state IN ('QUEUED','RUNNING') LIMIT 1`,
        )
        .get(repositoryId, pullRequestNumber, headSha) != null
    );
  }

  private autoSelfReviewAdmissionAllowed(
    repositoryId: string,
    pullRequestNumber: number,
    headSha: string,
    identity: Pick<ReviewIdentity, "requestEpoch" | "autoSelfReviewUserId" | "autoSelfReviewHost" | "policyDigest"> & {
      readonly reviewConfigId?: string;
      readonly baseSha?: string;
    },
    continuingJob?: JobRow,
  ): boolean {
    const continuesAdmission =
      continuingJob !== undefined &&
      (continuingJob.state === "QUEUED" || continuingJob.state === "RUNNING") &&
      continuingJob.request_authority === "auto_self" &&
      typeof continuingJob.evidence_epoch === "string" &&
      /^[0-9a-f]{64}$/.test(continuingJob.evidence_epoch) &&
      continuingJob.repository_id === repositoryId &&
      continuingJob.pull_request_number === pullRequestNumber &&
      continuingJob.head_sha.toLowerCase() === headSha.toLowerCase() &&
      continuingJob.base_sha === identity.baseSha &&
      continuingJob.request_epoch === identity.requestEpoch;
    const userId = identity.autoSelfReviewUserId;
    const host = identity.autoSelfReviewHost;
    if (typeof userId !== "string" || !/^[1-9][0-9]*$/.test(userId) || typeof host !== "string") return false;
    const repository = this.database.sqlite
      .query<
        {
          github_host: string | null;
          listed: number;
          enabled: number;
          auto_self_review: number;
          review_config_id: string | null;
          policy_digest: string | null;
        },
        [string]
      >(`SELECT github_host, listed, enabled, auto_self_review,
      review_config_id, policy_digest FROM repositories WHERE id = ?`)
      .get(repositoryId);
    const startup = this.startupPolicyContinuation;
    const continuesAtStartup =
      continuesAdmission &&
      startup !== undefined &&
      startup.source === continuingJob &&
      startup.repositoryId === repositoryId &&
      startup.sourceReviewConfigId === continuingJob.review_config_id &&
      startup.targetReviewConfigId === identity.reviewConfigId &&
      startup.policyDigest === continuingJob.policy_digest &&
      startup.policyDigest === identity.policyDigest &&
      startup.githubHost === host;
    if (
      !repository ||
      (!continuesAtStartup && (repository.listed !== 1 || repository.enabled !== 1)) ||
      (!continuesAdmission && repository.auto_self_review !== 1) ||
      repository.github_host !== host ||
      (repository.review_config_id !== null && repository.review_config_id !== identity.reviewConfigId) ||
      (repository.policy_digest !== null &&
        repository.policy_digest !== (identity.policyDigest ?? identity.reviewConfigId))
    )
      return false;
    if (identity.requestEpoch !== makeAutoSelfReviewEpoch({ host, userId, repositoryId, pullRequestNumber, headSha }))
      return false;
    const projection = this.database.sqlite
      .query<
        {
          request_epoch: string | null;
          auto_self_review_user_id: string | null;
          auto_self_review_host: string | null;
          cleared_at: string | null;
        },
        [string, number, string]
      >(`SELECT request_epoch, auto_self_review_user_id, auto_self_review_host, cleared_at FROM review_requests
      WHERE repository_id = ? AND pull_request_number = ? AND lower(head_sha) = lower(?)
        AND request_authority = 'auto_self'`)
      .get(repositoryId, pullRequestNumber, headSha);
    return (
      projection?.request_epoch === identity.requestEpoch &&
      projection.auto_self_review_user_id === userId &&
      projection.auto_self_review_host === host &&
      (projection.cleared_at === null || continuesAdmission) &&
      !this.hasAutoSelfReviewCoverage(repositoryId, pullRequestNumber, headSha, { host, userId })
    );
  }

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

  /** The operator stop holding this exact head, if any. Other heads of the pull request are not stopped. */
  protected activeOperatorStopForHead(
    repositoryId: string,
    pullRequestNumber: number,
    headSha: string,
  ): ActiveOperatorStop | undefined {
    return readActiveOperatorStops(this.database).find(
      (stop) =>
        stop.repositoryId === repositoryId &&
        stop.pullRequestNumber === pullRequestNumber &&
        stop.headSha.toLowerCase() === headSha.toLowerCase(),
    );
  }

  private activeOperatorStopForJob(jobId: string): ActiveOperatorStop | undefined {
    return readActiveOperatorStops(this.database).find((stop) => stop.jobId === jobId);
  }

  /** Hiding a stopped card never releases its execution stop. */
  dismissStoppedCard(jobId: string, stopToken: string): DismissStoppedCardOutcome {
    return this.database.transaction((): DismissStoppedCardOutcome => {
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
        return "already_dismissed";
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

  /**
   * Whether a manual admission for this exact head would meet a review POST
   * of the same head that is fenced or being reconciled, or a settled one
   * whose owner is still live. Only then could a second review be posted; an
   * unresolved POST on another head of the pull request does not refuse it.
   */
  private manualAdmissionPublicationFenced(repositoryId: string, pullRequestNumber: number, headSha: string): boolean {
    return (
      this.database.sqlite
        .query<{ id: string }, [string, number, string]>(`SELECT actions.id FROM action_reservations actions
          LEFT JOIN review_jobs owner ON owner.id = actions.owner_job_id
          WHERE actions.repository_id = ? AND actions.pull_request_number = ?
            AND lower(actions.head_sha) = lower(?) AND (
            actions.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING')
            OR (actions.state IN ('CONFIRMED','ABSENT') AND actions.owner_job_epoch IS owner.evidence_epoch
              AND owner.state IN ('QUEUED','RUNNING'))
          ) LIMIT 1`)
        .get(repositoryId, pullRequestNumber, headSha) != null
    );
  }

  /**
   * The queued or running review of the pull request, if any: the review an
   * operator's Retry is answered by. With `exact`, only a review of that head
   * and base counts: the one that answers a manual request (a review of
   * another head or base would end as changed, so a new one supersedes it).
   * A stop closes queued rows of its head before any claim, so a queued row
   * of the stopped head is not live. Any other queued review is live once it
   * is claimable; one waiting out a deferral is not.
   */
  private liveReviewOfPullRequest(
    repositoryId: string,
    pullRequestNumber: number,
    stop: ActiveOperatorStop | undefined,
    exact?: { readonly headSha: string; readonly baseSha: string },
  ):
    | {
        readonly id: string;
        readonly state: "QUEUED" | "RUNNING";
        readonly request_authority: "assignment" | "auto_self" | "manual";
      }
    | undefined {
    const live = this.database.sqlite
      .query<
        { id: string; state: "QUEUED" | "RUNNING"; request_authority: "assignment" | "auto_self" | "manual" },
        [string, number, string | null, string | null, string | null, string, string]
      >(
        `SELECT id, state, request_authority FROM review_jobs WHERE repository_id = ? AND pull_request_number = ?
          AND (? IS NULL OR (lower(head_sha) = lower(?) AND lower(base_sha) = lower(?)))
          AND (state = 'RUNNING'
            OR (state = 'QUEUED' AND lower(head_sha) IS NOT lower(?)
              AND (retry_not_before IS NULL OR retry_not_before <= ?)))
         ORDER BY state = 'RUNNING' DESC, rowid DESC
         LIMIT 1`,
      )
      .get(
        repositoryId,
        pullRequestNumber,
        exact?.headSha ?? null,
        exact?.headSha ?? null,
        exact?.baseSha ?? null,
        stop?.headSha ?? "",
        now(),
      );
    return live === null || live === undefined ? undefined : live;
  }

  private createUnknownResultHold(
    claimToken: string,
    repositoryId: string,
    pullRequestNumber: number,
    headSha: string,
  ): void {
    this.database.sqlite
      .query("INSERT INTO local_unknown_result_holds_v1 VALUES (?,?,?,?)")
      .run(claimToken, repositoryId, pullRequestNumber, headSha);
  }

  /**
   * The one definition of "the operator may retry this review now". A job id
   * names its pull request; the newest attempt of that pull request decides.
   * Retryable is every review that is neither live nor published: failed,
   * cancelled, stopped, or deferred and not yet claimable. The only refusals
   * are a live review, a published one, and an unresolved review POST of the
   * head the retry would review.
   *
   * `headSha` is that head. The retry call passes the head GitHub reports now
   * and is the authority; the card's Retry button cannot see GitHub and
   * leaves it out, so the newest attempt's head stands in for it. `null`
   * skips the POST check, for a caller that has not read GitHub yet, and so
   * does `unresolvedPost`: the operator has checked the pull request on
   * GitHub and confirms the unresolved POST was not posted.
   */
  operatorRetryDisposition(
    jobId: string,
    activeStops: readonly ActiveOperatorStop[] = readActiveOperatorStops(this.database),
    headSha?: string | null,
    unresolvedPost = false,
    unknownResult?: { readonly headSha: string; readonly attempt: number },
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
        },
        [string]
      >(
        `SELECT jobs.repository_id, jobs.pull_request_number, repositories.owner, repositories.name,
          repositories.github_host
         FROM review_jobs AS jobs
         JOIN repositories ON repositories.id = jobs.repository_id
         WHERE jobs.id = ?`,
      )
      .get(jobId);
    if (job === null || job === undefined) return { outcome: "not_found" };
    // A retry from any card of the pull request releases its stop (at most
    // one is active per pull request), since it admits the current head.
    const stop = activeStops.find(
      (candidate) =>
        candidate.repositoryId === job.repository_id && candidate.pullRequestNumber === job.pull_request_number,
    );
    if (unknownResult === undefined) {
      if (this.liveReviewOfPullRequest(job.repository_id, job.pull_request_number, stop) !== undefined)
        return { outcome: "terminal" };
    } else {
      // Run insertion order is durable even when an older job row is reused.
      // Only a same-head queued successor with no newer execution can be
      // waiting solely on this hold; all other live work is a stale retry.
      const eligible = this.database.sqlite
        .query(`SELECT 1 FROM review_jobs owner
        JOIN active_local_unknown_result_holds_v1 h ON h.repository_id=owner.repository_id
          AND h.pull_request_number=owner.pull_request_number AND lower(h.head_sha)=lower(owner.head_sha)
        JOIN review_runs r ON r.id=h.claim_token AND r.job_id=owner.id AND r.attempt=?
        WHERE owner.id=? AND lower(h.head_sha)=lower(?)
          AND NOT EXISTS (SELECT 1 FROM active_local_unknown_result_holds_v1 other
            WHERE other.repository_id=h.repository_id AND other.pull_request_number=h.pull_request_number
              AND lower(other.head_sha)=lower(h.head_sha) AND other.claim_token<>h.claim_token)
          AND NOT EXISTS (SELECT 1 FROM review_runs newer JOIN review_jobs executed ON executed.id=newer.job_id
            WHERE executed.repository_id=owner.repository_id AND executed.pull_request_number=owner.pull_request_number
              AND lower(executed.head_sha)=lower(h.head_sha) AND newer.rowid>r.rowid)
          AND NOT EXISTS (SELECT 1 FROM review_jobs other
            WHERE other.repository_id=owner.repository_id AND other.pull_request_number=owner.pull_request_number
              AND other.id<>owner.id AND (other.state='RUNNING'
                OR (other.state='QUEUED' AND lower(other.head_sha)<>lower(h.head_sha))))
          AND (SELECT count(*) FROM review_jobs successor
            WHERE successor.repository_id=owner.repository_id AND successor.pull_request_number=owner.pull_request_number
              AND successor.id<>owner.id AND successor.state='QUEUED') <= 1`)
        .get(unknownResult.attempt, jobId, unknownResult.headSha);
      if (!eligible) {
        if (
          !this.database.sqlite
            .query(`SELECT 1 FROM active_local_unknown_result_holds_v1
          WHERE repository_id=? AND pull_request_number=?`)
            .get(job.repository_id, job.pull_request_number) &&
          this.liveReviewOfPullRequest(job.repository_id, job.pull_request_number, stop) !== undefined
        )
          return { outcome: "terminal" };
        return { outcome: "blocked_stale" };
      }
    }
    // For an unknown-result acknowledgement, publication must be checked against
    // the held head, not a newer attempt on another head. Ordinary retries use
    // the newest attempt as before.
    const attempt = this.database.sqlite
      .query<
        { state: JobState; head_sha: string; completion_code: string | null; answered: number },
        [string | null, string, number]
      >(
        `SELECT attempt.state, attempt.head_sha, attempt.completion_code, EXISTS (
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
                  AND COALESCE(attempt.request_epoch, '') NOT GLOB '1970-01-01T00:00:00.[0-9][0-9][0-9][0-9]*Z'
                  AND julianday(COALESCE(attempt.request_epoch, attempt.requested_at)) <= julianday(completed.submitted_at)
                  AND NOT EXISTS (
                    SELECT 1 FROM review_requests AS newer_request
                    WHERE newer_request.repository_id = attempt.repository_id
                      AND newer_request.pull_request_number = attempt.pull_request_number
                      AND lower(newer_request.head_sha) = lower(attempt.head_sha)
                      AND (newer_request.request_epoch GLOB '1970-01-01T00:00:00.[0-9][0-9][0-9][0-9]*Z'
                        OR COALESCE(julianday(newer_request.request_epoch), julianday(newer_request.requested_at), julianday(newer_request.observed_at))
                          > julianday(completed.submitted_at))
                  )))
          ) AS answered
         FROM review_jobs AS attempt
         WHERE attempt.rowid = COALESCE((SELECT rowid FROM review_jobs WHERE id = ?), ${newestAttemptRowid("?", "?")})`,
      )
      .get(unknownResult === undefined ? null : jobId, job.repository_id, job.pull_request_number);
    if (attempt === null || attempt === undefined) return { outcome: "not_found" };
    if (attempt.state === "COMPLETED" || attempt.answered === 1) return { outcome: "blocked_publication_committed" };
    // The restored database does not know of the review published before the
    // rollback until discovery records it; a retry would post a second one.
    if (attempt.state === "CANCELLED" && attempt.completion_code === ROLLBACK_CANCEL_CODE)
      return { outcome: "blocked_published_before_rollback" };
    if (
      headSha !== null &&
      !unresolvedPost &&
      this.manualAdmissionPublicationFenced(job.repository_id, job.pull_request_number, headSha ?? attempt.head_sha)
    )
      return { outcome: "blocked_publication_unresolved" };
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
   * disposition for `headSha`, the head GitHub reports now, releases the
   * captured operator stop when there is one, and admits the caller's freshly
   * GitHub-validated manual request of that head. The callback
   * runs inside this transaction, so its nested storage writes roll back when
   * it does not return the same repository/PR in QUEUED state.
   *
   * With `unresolvedPost` the operator confirms, having checked the pull
   * request on GitHub, that an unresolved review POST of that head was not
   * posted: it is settled as absent, with an audit record, before the retry
   * is admitted.
   */
  retryOperatorReview(
    jobId: string,
    stopToken: string | undefined,
    headSha: string,
    enqueue: () => ReviewJob | null,
    unresolvedPostHead?: string,
    unknownResult?: { readonly headSha: string; readonly attempt: number },
    currentIdentity?: ReviewIdentity,
  ): RetryReviewOutcome {
    const rollback = Symbol("operator_retry_rollback");
    const unresolvedPost = unresolvedPostHead !== undefined;
    try {
      return this.database.transaction(() => {
        const owner = this.database.sqlite
          .query<{ managed: number; review_config_id: string | null; policy_digest: string | null }, [string]>(
            "SELECT repositories.managed, repositories.review_config_id, repositories.policy_digest FROM review_jobs JOIN repositories ON repositories.id = review_jobs.repository_id WHERE review_jobs.id = ?",
          )
          .get(jobId);
        if (owner?.managed === 0) return "paused";
        if (
          currentIdentity !== undefined &&
          (!owner ||
            owner.review_config_id !== currentIdentity.reviewConfigId ||
            (owner.policy_digest !== null &&
              owner.policy_digest !== (currentIdentity.policyDigest ?? currentIdentity.reviewConfigId)))
        )
          return "blocked_stale";
        // The operator confirmed the POST of the head they looked at; GitHub has moved on since.
        if (unresolvedPost && headSha.toLowerCase() !== unresolvedPostHead.toLowerCase()) return "blocked_head_changed";
        if (unknownResult !== undefined && unknownResult.headSha.toLowerCase() !== headSha.toLowerCase())
          return "blocked_head_changed";
        const stops = readActiveOperatorStops(this.database);
        const disposition = this.operatorRetryDisposition(jobId, stops, headSha, unresolvedPost, unknownResult);
        if (disposition.outcome !== "retryable") return disposition.outcome;
        // A stop recorded or released since the caller looked is a newer
        // operator decision; this retry no longer speaks for it.
        if (disposition.stopToken !== stopToken) return "blocked_stale";
        if (unknownResult !== undefined) {
          if (unresolvedPost || !Number.isSafeInteger(unknownResult.attempt) || unknownResult.attempt < 1)
            return "blocked_stale";
          // Never infer consent from an ordinary Retry. The historical hold remains
          // immutable; only this completed, physically drained attempt is acknowledged.
          const held = this.database.sqlite
            .query<{ claim_token: string }, [string, number, string]>(`SELECT h.claim_token
            FROM active_local_unknown_result_holds_v1 h
            JOIN review_runs r ON r.id=h.claim_token
            JOIN review_jobs j ON j.id=r.job_id AND j.repository_id=h.repository_id
              AND j.pull_request_number=h.pull_request_number AND lower(j.head_sha)=lower(h.head_sha)
            JOIN environment_requeue_items i ON i.claim_token=r.id AND i.job_id=j.id AND i.attempt=r.attempt
            WHERE j.id=? AND r.attempt=? AND lower(h.head_sha)=lower(?)
              AND j.state IN ('FAILED','CANCELLED') AND j.claim_token IS NULL
              AND r.state IN ('FAILED','CANCELLED')
              AND (EXISTS (SELECT 1 FROM local_result_handoffs_v1 l
                    WHERE l.claim_token=r.id AND l.job_id=j.id AND l.attempt=r.attempt AND l.state='CLOSED_UNKNOWN')
                OR EXISTS (SELECT 1 FROM compute_environment_reservations reservation
                  JOIN compute_reservation_drains drain ON drain.claim_token=reservation.claim_token
                  JOIN remote_unknown_result_receipts_v1 receipt ON receipt.claim_token=reservation.claim_token
                  WHERE reservation.claim_token=r.id AND reservation.job_id=j.id AND reservation.environment_id<>'local'
                    AND reservation.state='RELEASED' AND reservation.accepted_at IS NULL
                    AND reservation.result_digest IS NULL AND reservation.seal_identity_digest IS NULL
                    AND drain.evidence='supervisor_drained'
                    AND drain.environment_id=reservation.environment_id AND drain.agent_id=reservation.agent_id
                    AND drain.agent_incarnation=reservation.agent_incarnation AND drain.descriptor_digest=reservation.descriptor_digest
                    AND receipt.environment_id=reservation.environment_id AND receipt.agent_id=reservation.agent_id
                    AND receipt.agent_incarnation=reservation.agent_incarnation AND receipt.descriptor_digest=reservation.descriptor_digest
                    AND NOT EXISTS (SELECT 1 FROM compute_negative_result_receipts n WHERE n.claim_token=r.id)
                    AND NOT EXISTS (SELECT 1 FROM compute_orphan_result_receipts o WHERE o.claim_token=r.id)
                    AND NOT EXISTS (SELECT 1 FROM environment_requeue_remote_results x WHERE x.claim_token=r.id)
                    AND NOT EXISTS (SELECT 1 FROM remote_worktree_custody c WHERE c.claim_token=r.id AND c.result_digest IS NOT NULL)))
              AND i.state='excluded' AND i.reason='result_unknown'
              AND NOT EXISTS (SELECT 1 FROM review_runs newer WHERE newer.job_id=j.id AND newer.attempt>r.attempt)
              AND NOT EXISTS (SELECT 1 FROM action_reservations a WHERE a.repository_id=h.repository_id
                AND a.pull_request_number=h.pull_request_number AND lower(a.head_sha)=lower(h.head_sha)
                AND a.state NOT IN ('ABSENT','RELEASED'))`)
            .get(jobId, unknownResult.attempt, headSha);
          if (
            !held ||
            (this.database.sqlite
              .query("SELECT 1 FROM local_result_handoffs_v1 WHERE claim_token=?")
              .get(held.claim_token) != null &&
              !this.isLocalCommandCustodyDrained(jobId, held.claim_token)) ||
            this.database.sqlite
              .query<{ id: string }, [string, number, string]>(`SELECT id FROM review_jobs
              WHERE repository_id=? AND pull_request_number=? AND lower(head_sha)=lower(?)`)
              .all(disposition.repositoryId, disposition.pullRequestNumber, headSha)
              .some((candidate) => this.hasRecoverableSealedReview(candidate.id, false))
          )
            return "blocked_stale";
          this.database.sqlite
            .query("INSERT INTO local_unknown_result_acknowledgements_v1(claim_token, acknowledged_at) VALUES (?,?)")
            .run(held.claim_token, now());
        }
        if (
          this.database.sqlite
            .query(`SELECT 1 FROM active_local_unknown_result_holds_v1
          WHERE repository_id=? AND pull_request_number=? AND lower(head_sha)=lower(?)`)
            .get(disposition.repositoryId, disposition.pullRequestNumber, headSha)
        )
          throw rollback;
        const stop = stops.find((candidate) => candidate.stopToken === stopToken);

        // The release event is intentionally written before the callback. The
        // enclosing transaction makes it visible to the callback's nested
        // enqueue transaction, and rolls it back with all callback writes on
        // any admission mismatch.
        if (stop !== undefined) this.appendOperatorStopRelease(stop, now());
        if (unresolvedPost)
          this.settleUnresolvedPostsAbsentByOperator(
            disposition.repositoryId,
            disposition.pullRequestNumber,
            headSha,
            jobId,
          );
        const cancelledHeldOwner =
          unknownResult !== undefined &&
          this.database.sqlite.query("SELECT 1 FROM review_jobs WHERE id=? AND state='CANCELLED'").get(jobId) != null;
        // A policy-readmission placeholder can end before it is sealed.
        // Only this explicit transaction may reopen it for fresh admission;
        // it must gain evidence below or the entire transition rolls back.
        this.database.sqlite
          .query(
            `UPDATE review_jobs SET state = 'QUEUED' WHERE id = ? AND state = 'CANCELLED' AND evidence_epoch IS NULL
              AND lower(head_sha)=lower(?) AND NOT EXISTS (SELECT 1 FROM environment_requeue_items i
                WHERE i.job_id=review_jobs.id AND i.state='checking')
              AND NOT EXISTS (SELECT 1 FROM active_local_unknown_result_holds_v1 h
                WHERE h.repository_id=review_jobs.repository_id AND h.pull_request_number=review_jobs.pull_request_number
                  AND lower(h.head_sha)=lower(review_jobs.head_sha))`,
          )
          .run(jobId, headSha);
        const queued = enqueue();
        if (
          queued === null ||
          queued.state !== "QUEUED" ||
          queued.repositoryId !== disposition.repositoryId ||
          queued.pullRequestNumber !== disposition.pullRequestNumber ||
          queued.headSha.toLowerCase() !== headSha.toLowerCase()
        )
          throw rollback;
        const persisted = this.database.sqlite
          .query<
            {
              state: JobState;
              repository_id: string;
              pull_request_number: number;
              head_sha: string;
              base_sha: string;
              review_config_id: string;
              policy_digest: string | null;
              evidence_epoch: string | null;
            },
            [string]
          >(
            "SELECT state, repository_id, pull_request_number, head_sha, base_sha, review_config_id, policy_digest, evidence_epoch FROM review_jobs WHERE id = ?",
          )
          .get(queued.id);
        if (
          persisted === null ||
          persisted === undefined ||
          persisted.state !== "QUEUED" ||
          !persisted.evidence_epoch ||
          persisted.repository_id !== disposition.repositoryId ||
          persisted.pull_request_number !== disposition.pullRequestNumber ||
          persisted.head_sha.toLowerCase() !== headSha.toLowerCase() ||
          (cancelledHeldOwner && queued.id === jobId && currentIdentity === undefined) ||
          (currentIdentity !== undefined &&
            (persisted.base_sha.toLowerCase() !== currentIdentity.baseSha.toLowerCase() ||
              persisted.review_config_id !== currentIdentity.reviewConfigId ||
              persisted.policy_digest !== (currentIdentity.policyDigest ?? currentIdentity.reviewConfigId)))
        )
          throw rollback;
        return "requeued";
      });
    } catch (error) {
      if (error === rollback) return "blocked_stale";
      throw error;
    }
  }

  /** Settles every unresolved review POST of the head as absent, on the operator's confirmation. */
  private settleUnresolvedPostsAbsentByOperator(
    repositoryId: string,
    pullRequestNumber: number,
    headSha: string,
    jobId: string,
  ): void {
    const actions = this.database.sqlite
      .query<
        {
          id: string;
          publication_intent_id: string;
          identity_digest: string;
          publication_target: string;
          state: string;
        },
        [string, number, string]
      >(
        `SELECT actions.id, actions.publication_intent_id, actions.identity_digest, actions.publication_target, actions.state
         FROM action_reservations AS actions
         JOIN review_publication_intents AS intents ON intents.id = actions.publication_intent_id
         WHERE actions.repository_id = ? AND actions.pull_request_number = ? AND lower(actions.head_sha) = lower(?)
           AND actions.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING') AND intents.channel = 'review'`,
      )
      .all(repositoryId, pullRequestNumber, headSha);
    try {
      this.settleOperatorConfirmedAbsent(actions, repositoryId, pullRequestNumber, headSha, jobId);
    } catch (error) {
      throw new UnresolvedPostSettleError(error);
    }
  }

  private settleOperatorConfirmedAbsent(
    actions: readonly {
      id: string;
      publication_intent_id: string;
      identity_digest: string;
      publication_target: string;
      state: string;
    }[],
    repositoryId: string,
    pullRequestNumber: number,
    headSha: string,
    jobId: string,
  ): void {
    for (const action of actions) {
      const timestamp = now();
      this.database.sqlite
        .query(
          "UPDATE action_reservations SET state = 'ABSENT', absent_at = ?, reconciliation_token = NULL, reconciliation_lease_expires_at = NULL, updated_at = ? WHERE id = ?",
        )
        .run(timestamp, timestamp, action.id);
      // The operator's retry is queued in this transaction: the settled run is not a failure to notify.
      this.settlePublicationAbsentV2(
        action.id,
        action.publication_intent_id,
        action.identity_digest,
        action.publication_target,
        timestamp,
        false,
      );
      this.appendAudit(repositoryId, "publication.absent_confirmed_by_operator", action.id, {
        jobId,
        pullRequestNumber,
        headSha,
        previousState: action.state,
        intentId: action.publication_intent_id,
        reason: "The operator checked the pull request on GitHub and confirmed the review POST was not posted.",
      });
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

  /**
   * What an operator's manual request for the pull request at `headSha` and
   * `baseSha` does, decided inside the admission transaction. A queued or
   * running review of that head and base answers it, except that a queued
   * automatic review is taken over (as the same row, now under manual
   * authority, so it no longer waits for required CI). Otherwise it starts a
   * new review, whatever became of earlier ones (published, failed,
   * cancelled), superseding live reviews of another head or base, unless a
   * review POST of that head is unresolved: only then could a second review
   * be posted twice. Like Retry, an admitted request releases the pull
   * request's operator stop, so this writes; a caller whose admission then
   * fails must roll back.
   */
  manualReviewRequestDisposition(
    repositoryId: string,
    pullRequestNumber: number,
    headSha: string,
    baseSha: string,
  ):
    | { readonly outcome: "live"; readonly jobId: string; readonly state: "QUEUED" | "RUNNING" }
    | { readonly outcome: "publication_unresolved" }
    | { readonly outcome: "admit" } {
    const stop = readActiveOperatorStops(this.database).find(
      (candidate) => candidate.repositoryId === repositoryId && candidate.pullRequestNumber === pullRequestNumber,
    );
    const live = this.liveReviewOfPullRequest(repositoryId, pullRequestNumber, stop, { headSha, baseSha });
    if (live !== undefined && !(live.state === "QUEUED" && live.request_authority !== "manual"))
      return { outcome: "live", jobId: live.id, state: live.state };
    if (this.manualAdmissionPublicationFenced(repositoryId, pullRequestNumber, headSha))
      return { outcome: "publication_unresolved" };
    if (stop !== undefined) this.appendOperatorStopRelease(stop, now());
    return { outcome: "admit" };
  }

  /**
   * Startup alone may continue an exact live auto-self admission across canonical
   * identity rotation while the repository is disabled or unlisted. Derive the
   * target from the persisted settings in the same transaction, never a caller's
   * stale repository snapshot. A stable GJC digest is necessary, not proof that
   * only the schema changed: older rows retain no prior semantic settings. CI
   * snapshots remain policy-bound; claims still need current canonical evidence.
   */
  reconcileRepositoryPolicyAtStartup(id: string, githubHost: string): boolean {
    return this.database.transaction(() => {
      const current = this.getRepository(id);
      if (current === undefined) return false;
      const reviewConfigId = policyReviewConfigId(current, githubHost);
      const policyDigest = gjcReviewPolicyDigest();
      const previous = this.startupPolicyContinuation;
      this.startupPolicyContinuation =
        current.reviewConfigId !== undefined &&
        current.reviewConfigId !== reviewConfigId &&
        current.policyDigest === policyDigest &&
        current.githubHost === githubHost
          ? {
              repositoryId: id,
              sourceReviewConfigId: current.reviewConfigId,
              targetReviewConfigId: reviewConfigId,
              policyDigest,
              githubHost,
            }
          : undefined;
      try {
        return this.reconcileRepositoryPolicy(id, reviewConfigId, policyDigest, githubHost);
      } finally {
        this.startupPolicyContinuation = previous;
      }
    });
  }

  /**
   * A review identity change (a repository setting, the review policy, or the
   * binding of a repository to its GitHub host) moves the repository's queued
   * and running reviews back to the queue under the new identity (see
   * `supersedeLiveReviewJob`). Prevent the change from leaving a stopped head
   * claimable.
   */
  reconcileRepositoryPolicy(
    id: string,
    reviewConfigId: string | null,
    policyDigest?: string,
    githubHost?: string,
  ): boolean {
    return this.database.transaction(() => {
      const previous = this.database.sqlite
        .query<{ review_config_id: string | null; github_host: string | null }, [string]>(
          "SELECT review_config_id, github_host FROM repositories WHERE id = ?",
        )
        .get(id);
      const reviewIdentityChanged =
        previous !== null &&
        (previous.review_config_id !== reviewConfigId || (previous.github_host === null && githubHost !== undefined));
      const changed = super.reconcileRepositoryPolicy(id, reviewConfigId, policyDigest, githubHost);
      if (!changed) return false;
      if (!reviewIdentityChanged) return true;
      const timestamp = now();
      for (const stop of readActiveOperatorStops(this.database).filter((candidate) => candidate.repositoryId === id)) {
        this.database.sqlite
          .query(
            `UPDATE review_jobs
             SET state = 'CANCELLED', finished_at = COALESCE(finished_at, ?),
               error = ?, completion_code = ?, heartbeat_at = NULL,
               lease_expires_at = NULL, claim_token = NULL
             WHERE repository_id = ? AND pull_request_number = ? AND lower(head_sha) = lower(?)
               AND state = 'QUEUED'
               AND NOT EXISTS (
                 SELECT 1 FROM action_reservations AS actions
                 WHERE actions.owner_job_id = review_jobs.id
                   AND actions.owner_job_epoch IS review_jobs.evidence_epoch
                   AND actions.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED','ABSENT')
               )`,
          )
          .run(timestamp, stop.reason, "operator_stopped", stop.repositoryId, stop.pullRequestNumber, stop.headSha);
      }
      return true;
    });
  }

  /** A live review left behind by a review identity change is queued again under the new identity, or else cancelled. */
  protected supersedeLiveReviewJob(jobId: string, reviewConfigId: string | null, policyDigest?: string): void {
    if (reviewConfigId === null || !this.requeueUnderReviewIdentity(jobId, reviewConfigId, policyDigest))
      super.supersedeLiveReviewJob(jobId, reviewConfigId, policyDigest);
  }

  /**
   * Moves one live review to the queue under a new review identity: the job is
   * cancelled as superseded (its run, if any, is recorded as cancelled and its
   * worker sees the claim revoked), the publication state its run reserved
   * before any POST fence is released, and the same request - authority,
   * request epoch, head, base, description and priority - is admitted again
   * under the new identity. The identity is part of the job's key, so the
   * replacement is a new row, or the row of this head that an earlier identity
   * change superseded (the job's own row when only the host binding changed).
   * False, with nothing changed, when admission refuses or the job has a
   * fenced review POST.
   */
  private requeueUnderReviewIdentity(jobId: string, reviewConfigId: string, policyDigest: string | undefined): boolean {
    const job = this.database.sqlite
      .query<JobRow, [string]>(
        "SELECT id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, priority, requested_at, evidence_epoch, request_epoch, ci_fingerprint, ci_snapshot_id, policy_digest, observed_description_digest, projection_digest, request_authority FROM review_jobs WHERE id = ? AND state IN ('QUEUED', 'RUNNING')",
      )
      .get(jobId);
    if (job === null || job === undefined) return false;
    const previous = this.startupPolicyContinuation;
    // Only this freshly read live source can carry the private startup scope.
    // A revived destination placeholder never supplies continuation authority.
    if (
      previous !== undefined &&
      previous.repositoryId === job.repository_id &&
      previous.sourceReviewConfigId === job.review_config_id &&
      previous.targetReviewConfigId === reviewConfigId &&
      previous.policyDigest === policyDigest &&
      previous.policyDigest === job.policy_digest &&
      job.request_authority === "auto_self" &&
      typeof job.request_epoch === "string" &&
      typeof job.ci_fingerprint === "string" &&
      typeof job.observed_description_digest === "string" &&
      typeof job.projection_digest === "string" &&
      descriptionIdentityIsCurrent({
        observedDescriptionDigest: job.observed_description_digest,
        projectionDigest: job.projection_digest,
      }) &&
      job.evidence_epoch ===
        evidenceEpoch({
          repositoryId: job.repository_id,
          pullRequestNumber: job.pull_request_number,
          headSha: job.head_sha,
          baseSha: job.base_sha,
          reviewConfigId: job.review_config_id,
          policyDigest: previous.policyDigest,
          requestEpoch: job.request_epoch,
          ciFingerprint: job.ci_fingerprint,
          observedDescriptionDigest: job.observed_description_digest,
          projectionDigest: job.projection_digest,
        }).digest
    )
      this.startupPolicyContinuation = { ...previous, source: job };
    const rollback = Symbol("review_identity_requeue_rollback");
    try {
      this.database.transaction(() => {
        if (job.request_authority === "auto_self") {
          const sealedDestination = this.database.sqlite
            .query<{ id: string }, [string, number, string, string, string, string]>(`SELECT jobs.id
            FROM review_jobs AS jobs
            WHERE jobs.repository_id = ? AND jobs.pull_request_number = ? AND jobs.head_sha = ?
              AND jobs.base_sha = ? AND jobs.review_config_id = ?
              AND ((jobs.id <> ? AND (jobs.state <> 'CANCELLED'
                OR jobs.completion_code IS NOT 'superseded_evidence_epoch'))
                OR EXISTS (SELECT 1 FROM action_reservations AS actions
                  WHERE actions.owner_job_id = jobs.id
                    AND actions.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED','ABSENT')))`)
            .get(job.repository_id, job.pull_request_number, job.head_sha, job.base_sha, reviewConfigId, job.id);
          if (sealedDestination !== null) throw rollback;
        }
        const description =
          typeof job.observed_description_digest === "string" && typeof job.projection_digest === "string"
            ? { observedDescriptionDigest: job.observed_description_digest, projectionDigest: job.projection_digest }
            : {};
        const digest = policyDigest ?? job.policy_digest ?? undefined;
        let identity: ReviewIdentity = {
          baseSha: job.base_sha,
          reviewConfigId,
          ...(digest === undefined ? {} : { policyDigest: digest }),
          ...(typeof job.request_epoch === "string" ? { requestEpoch: job.request_epoch } : {}),
          ...description,
        };
        if (job.request_authority === "auto_self") {
          const principal = this.database.sqlite
            .query<
              { auto_self_review_user_id: string | null; auto_self_review_host: string | null },
              [string, number, string, string | null]
            >(`SELECT auto_self_review_user_id, auto_self_review_host FROM review_requests
              WHERE repository_id = ? AND pull_request_number = ? AND lower(head_sha) = lower(?)
                AND request_epoch = ? AND request_authority = 'auto_self'`)
            .get(job.repository_id, job.pull_request_number, job.head_sha, job.request_epoch ?? null);
          if (principal?.auto_self_review_user_id == null || principal.auto_self_review_host == null) throw rollback;
          identity = {
            ...identity,
            autoSelfReviewUserId: principal.auto_self_review_user_id,
            autoSelfReviewHost: principal.auto_self_review_host,
          };
          // Only this exact admitted request continues through identity rotation.
          // Scheduling OFF and projection-only visibility clears cannot revoke
          // it; every other admission fence still applies.
          if (
            !this.autoSelfReviewAdmissionAllowed(
              job.repository_id,
              job.pull_request_number,
              job.head_sha,
              identity,
              job,
            )
          )
            throw rollback;
        }
        if (
          this.database.sqlite
            .query(`SELECT 1 FROM active_local_unknown_result_holds_v1
          WHERE repository_id=? AND pull_request_number=? AND lower(head_sha)=lower(?)`)
            .get(job.repository_id, job.pull_request_number, job.head_sha)
        )
          throw rollback;
        if (this.hasCheckingRequeueForIdentity(job.repository_id, job.pull_request_number, job.head_sha, identity))
          throw rollback;
        if (!this.cancelLiveReviewJob(job.id, "superseded_evidence_epoch")) throw rollback;
        // A run that still reaches its POST is refused at the fence; a row
        // that returns to this head and epoch reserves afresh.
        this.releaseUnfencedPublicationState(
          job.repository_id,
          job.pull_request_number,
          job.head_sha,
          "superseded_evidence_epoch",
          "owner_job_id = ? AND owner_job_epoch IS ?",
          [job.id, job.evidence_epoch ?? null],
        );
        this.database.sqlite
          .query(
            // Requested no earlier than the superseded job, so it is the newest attempt once admission requeues it.
            `UPDATE review_jobs SET state = 'QUEUED', evidence_epoch = NULL, requested_at = MAX(requested_at, ?)
             WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND base_sha = ?
               AND review_config_id = ? AND state = 'CANCELLED' AND completion_code = 'superseded_evidence_epoch'`,
          )
          .run(
            job.requested_at,
            job.repository_id,
            job.pull_request_number,
            job.head_sha,
            job.base_sha,
            reviewConfigId,
          );
        const queued = this.enqueueReviewForPassedHeadInternal(
          job.repository_id,
          job.pull_request_number,
          job.head_sha,
          identity,
          undefined,
          true,
          job.priority,
          job.request_authority ?? "assignment",
          job,
        );
        if (
          queued?.state !== "QUEUED" ||
          queued.reviewConfigId !== reviewConfigId ||
          queued.evidenceEpoch === undefined
        )
          throw rollback;
      });
      return true;
    } catch (error) {
      if (error !== rollback) throw error;
      return false;
    } finally {
      this.startupPolicyContinuation = previous;
    }
  }

  recordPullRequestAuthor(repositoryId: string, pullRequestNumber: number, authorLogin: string): void {
    if (!Number.isSafeInteger(pullRequestNumber) || pullRequestNumber < 1 || !isGitHubUserLogin(authorLogin))
      throw new TypeError("pull request author metadata requires a valid PR number and GitHub login");
    this.database.sqlite
      .query(`INSERT INTO pull_request_metadata (repository_id, pull_request_number, author_login, observed_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(repository_id, pull_request_number) DO UPDATE SET author_login = excluded.author_login, observed_at = excluded.observed_at`)
      .run(repositoryId, pullRequestNumber, authorLogin, now());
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
      .query<{ repository_id: string; pull_request_number: number; head_sha: string }, []>(
        "SELECT repository_id, pull_request_number, head_sha FROM review_jobs WHERE state = 'QUEUED'",
      )
      .all();
    const stopped = new Set(
      readActiveOperatorStops(this.database).map(
        (stop) => `${stop.repositoryId}:${stop.pullRequestNumber}:${stop.headSha.toLowerCase()}`,
      ),
    );
    return row.filter(
      (job) => !stopped.has(`${job.repository_id}:${job.pull_request_number}:${job.head_sha.toLowerCase()}`),
    ).length;
  }

  /** Records discovery health without touching any GitHub-derived snapshot. */
  recordDiscoveryHealth(
    repositoryId: string,
    component: DiscoveryHealthComponent,
    result: "success" | DiscoveryFailureKind,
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
    if (request.requestAuthority !== "assignment" && request.requestAuthority !== "auto_self")
      throw new TypeError("review request requires explicit automatic authority");
    if (request.requestEpoch !== undefined && !Number.isFinite(Date.parse(request.requestEpoch)))
      throw new TypeError("review request epoch must be a valid timestamp identity");
    if (
      request.requestAuthority === "auto_self" &&
      (request.autoSelfReviewUserId === undefined ||
        request.autoSelfReviewHost === undefined ||
        request.requestEpoch !==
          makeAutoSelfReviewEpoch({
            host: request.autoSelfReviewHost,
            userId: request.autoSelfReviewUserId,
            repositoryId: request.repositoryId,
            pullRequestNumber: request.pullRequestNumber,
            headSha: request.headSha,
          }))
    )
      throw new TypeError("auto-self review request requires its exact principal epoch");
    this.database.transaction(() => {
      const previous = this.database.sqlite
        .query<{ head_sha: string; cleared_at: string | null; requested_at: string | null }, [string, number]>(
          "SELECT head_sha, cleared_at, requested_at FROM review_requests WHERE repository_id = ? AND pull_request_number = ?",
        )
        .get(request.repositoryId, request.pullRequestNumber);
      // A delayed review_requested delivery must not resurrect a consumed
      // request after local publication already owns this exact-head card.
      // The webhook is still accepted for a genuinely newer request epoch.
      if (
        previous !== null &&
        previous !== undefined &&
        request.requestAuthority === "assignment" &&
        previous.cleared_at !== null &&
        previous.head_sha.toLowerCase() === request.headSha.toLowerCase()
      ) {
        const local = this.database.sqlite
          .query<{ request_epoch: string | null }, [string, number, string]>(
            "SELECT j.request_epoch FROM review_jobs AS j WHERE j.repository_id = ? AND j.pull_request_number = ? AND lower(j.head_sha) = lower(?) AND j.state = 'COMPLETED' AND j.completion_code IN ('completed_publication', 'publication_confirmed', 'publication_reconciled') AND j.request_epoch NOT GLOB '1970-01-01T00:00:00.[0-9][0-9][0-9][0-9]*Z' ORDER BY julianday(j.request_epoch) DESC LIMIT 1",
          )
          .get(request.repositoryId, request.pullRequestNumber, request.headSha);
        const intent = this.database.sqlite
          .query<{ request_epoch: string | null }, [string, number, string]>(
            `SELECT intents.request_epoch
           FROM action_reservations AS actions JOIN review_publication_intents AS intents ON intents.id = actions.publication_intent_id
           WHERE intents.repository_id = ? AND intents.pull_request_number = ? AND lower(intents.head_sha) = lower(?)
             AND actions.state = 'CONFIRMED' AND intents.state = 'CONFIRMED'
             AND intents.request_epoch NOT GLOB '1970-01-01T00:00:00.[0-9][0-9][0-9][0-9]*Z'
           ORDER BY julianday(intents.request_epoch) DESC LIMIT 1`,
          )
          .get(request.repositoryId, request.pullRequestNumber, request.headSha);
        const remote = this.database.sqlite
          .query<{ request_epoch: string | null }, [string, number, string]>(
            "SELECT request_epoch FROM completed_review_snapshots WHERE repository_id = ? AND pull_request_number = ? AND lower(head_sha) = lower(?) AND status IN ('RESOLVED', 'MERGED') AND request_epoch NOT GLOB '1970-01-01T00:00:00.[0-9][0-9][0-9][0-9]*Z' ORDER BY julianday(request_epoch) DESC LIMIT 1",
          )
          .get(request.repositoryId, request.pullRequestNumber, request.headSha);
        // A captured projection is coverage for an exact review identity,
        // not a head-wide reason to reject a new positive observation.
        const durableRequestEpoch = [local?.request_epoch, intent?.request_epoch, remote?.request_epoch]
          .filter((value): value is string => typeof value === "string")
          .sort((left, right) => Date.parse(left) - Date.parse(right))
          .at(-1);
        const suppliedEpoch = request.requestEpoch ?? request.requestedAt;
        if (suppliedEpoch !== undefined && implicitRequestEpoch(suppliedEpoch)) {
          const answered = this.database.sqlite
            .query<{ answered: number }, [string, number, string, string]>(`SELECT (
            EXISTS (SELECT 1 FROM review_jobs WHERE repository_id = candidate.repository_id
              AND pull_request_number = candidate.pull_request_number AND lower(head_sha) = lower(candidate.head_sha)
              AND request_epoch = candidate.request_epoch AND state = 'COMPLETED'
              AND completion_code IN ('completed_publication','gjc_formal_review_submitted','remote_review_verified'))
            OR EXISTS (SELECT 1 FROM completed_review_snapshots WHERE repository_id = candidate.repository_id
              AND pull_request_number = candidate.pull_request_number AND lower(head_sha) = lower(candidate.head_sha)
              AND request_epoch = candidate.request_epoch AND status IN ('RESOLVED','MERGED'))
            OR EXISTS (SELECT 1 FROM review_publication_intents WHERE repository_id = candidate.repository_id
              AND pull_request_number = candidate.pull_request_number AND lower(head_sha) = lower(candidate.head_sha)
              AND request_epoch = candidate.request_epoch AND state = 'CONFIRMED')
          ) AS answered FROM (SELECT ? AS repository_id, ? AS pull_request_number, ? AS head_sha, ? AS request_epoch) AS candidate`)
            .get(request.repositoryId, request.pullRequestNumber, request.headSha, suppliedEpoch);
          if (answered?.answered === 1) return;
        }
        const requestAt = suppliedEpoch === undefined ? undefined : Date.parse(suppliedEpoch);
        const durableAt = durableRequestEpoch === undefined ? Number.NaN : Date.parse(durableRequestEpoch);
        if (
          durableRequestEpoch !== undefined &&
          !implicitRequestEpoch(durableRequestEpoch) &&
          (suppliedEpoch === undefined || !implicitRequestEpoch(suppliedEpoch)) &&
          (requestAt === undefined ||
            !Number.isFinite(requestAt) ||
            !Number.isFinite(durableAt) ||
            requestAt <= durableAt)
        )
          return;
      }
      const timestamp = now();
      const previousEpoch = this.database.sqlite
        .query<{ request_epoch: string | null; request_authority: string }, [string, number]>(
          "SELECT request_epoch, request_authority FROM review_requests WHERE repository_id = ? AND pull_request_number = ?",
        )
        .get(request.repositoryId, request.pullRequestNumber);
      const requestEpoch =
        request.requestEpoch ??
        (previous?.cleared_at === null &&
        previous.head_sha.toLowerCase() === request.headSha.toLowerCase() &&
        previousEpoch?.request_authority === request.requestAuthority &&
        (request.requestedAt === undefined || previous.requested_at === request.requestedAt)
          ? previousEpoch.request_epoch
          : undefined) ??
        request.requestedAt ??
        timestamp;
      if (
        request.requestAuthority === "auto_self" &&
        this.hasAutoSelfReviewCoverage(request.repositoryId, request.pullRequestNumber, request.headSha, {
          host: request.autoSelfReviewHost!,
          userId: request.autoSelfReviewUserId!,
        })
      )
        return;
      this.database.sqlite
        .query(`INSERT INTO review_requests (repository_id, pull_request_number, head_sha, requested_at, request_epoch, source, observed_at, request_authority, auto_self_review_user_id, auto_self_review_host, cleared_at, cleared_reason)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)
        ON CONFLICT(repository_id, pull_request_number) DO UPDATE SET
          head_sha = excluded.head_sha,
          requested_at = CASE
            WHEN excluded.request_epoch IS review_requests.request_epoch AND excluded.request_authority = review_requests.request_authority THEN review_requests.requested_at
            WHEN excluded.request_authority = review_requests.request_authority AND lower(excluded.head_sha) = lower(review_requests.head_sha) THEN COALESCE(excluded.requested_at, review_requests.requested_at)
            ELSE excluded.requested_at END,
          request_epoch = excluded.request_epoch,
          request_authority = excluded.request_authority,
          auto_self_review_user_id = excluded.auto_self_review_user_id,
          auto_self_review_host = excluded.auto_self_review_host,
          source = excluded.source,
          -- Webhook/poll rediscovery of the same request must not manufacture a
          -- new epoch or move dashboard precedence by mutating observed_at.
          observed_at = CASE
            WHEN review_requests.cleared_at IS NOT NULL OR excluded.head_sha <> review_requests.head_sha OR excluded.request_epoch IS NOT review_requests.request_epoch OR excluded.request_authority <> review_requests.request_authority THEN excluded.observed_at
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
          request.requestAuthority,
          request.requestAuthority === "auto_self" ? request.autoSelfReviewUserId! : null,
          request.requestAuthority === "auto_self" ? request.autoSelfReviewHost! : null,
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
  clearReviewRequest(
    repositoryId: string,
    pullRequestNumber: number,
    reason: string,
    headSha?: string,
    requestAuthority?: "assignment" | "auto_self",
  ): void {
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
          "UPDATE review_requests SET cleared_at = ?, cleared_reason = ? WHERE repository_id = ? AND pull_request_number = ? AND cleared_at IS NULL AND (? IS NULL OR lower(head_sha) = lower(?)) AND (? IS NULL OR request_authority = ?)",
        )
        .run(
          timestamp,
          boundedReason,
          repositoryId,
          pullRequestNumber,
          headSha ?? null,
          headSha ?? null,
          requestAuthority ?? (reason === "review_request_removed" ? "assignment" : null),
          requestAuthority ?? (reason === "review_request_removed" ? "assignment" : null),
        );
    });
  }

  /** Monotonic per-PR assignment mutation generation, independent of request visibility. */
  captureAssignmentMutationGeneration(repositoryId: string, pullRequestNumber: number): number {
    return (
      this.database.sqlite
        .query<{ generation: number }, [string, number]>(
          "SELECT generation FROM assignment_mutation_generations WHERE repository_id = ? AND pull_request_number = ?",
        )
        .get(repositoryId, pullRequestNumber)?.generation ?? 0
    );
  }

  captureAssignmentMutationGenerations(repositoryId: string): ReadonlyMap<number, number> {
    return new Map(
      this.database.sqlite
        .query<{ pull_request_number: number; generation: number }, [string]>(
          "SELECT pull_request_number, generation FROM assignment_mutation_generations WHERE repository_id = ?",
        )
        .all(repositoryId)
        .map((row) => [row.pull_request_number, row.generation]),
    );
  }

  advanceAssignmentMutationGeneration(repositoryId: string, pullRequestNumber: number): void {
    this.database.sqlite
      .query(`INSERT INTO assignment_mutation_generations (repository_id, pull_request_number, generation)
      VALUES (?, ?, 1) ON CONFLICT(repository_id, pull_request_number) DO UPDATE SET generation = generation + 1`)
      .run(repositoryId, pullRequestNumber);
  }

  /** Snapshot all durable request authority, including cleared projections, for admission CAS. */
  captureReviewRequestAuthority(repositoryId: string, pullRequestNumber: number): string | null {
    const row = this.database.sqlite
      .query<Record<string, unknown>, [string, number]>(
        "SELECT * FROM review_requests WHERE repository_id = ? AND pull_request_number = ?",
      )
      .get(repositoryId, pullRequestNumber);
    return row === null ? null : JSON.stringify(row);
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
                request_authority: "assignment" | "auto_self";
                auto_self_review_user_id: string | null;
                auto_self_review_host: string | null;
              },
              []
            >(
              "SELECT repository_id, pull_request_number, head_sha, requested_at, request_epoch, source, observed_at, request_authority, auto_self_review_user_id, auto_self_review_host FROM review_requests WHERE cleared_at IS NULL ORDER BY observed_at DESC, repository_id, pull_request_number",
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
                request_authority: "assignment" | "auto_self";
                auto_self_review_user_id: string | null;
                auto_self_review_host: string | null;
              },
              [string]
            >(
              "SELECT repository_id, pull_request_number, head_sha, requested_at, request_epoch, source, observed_at, request_authority, auto_self_review_user_id, auto_self_review_host FROM review_requests WHERE repository_id = ? AND cleared_at IS NULL ORDER BY observed_at DESC, pull_request_number",
            )
            .all(repositoryId);
    return rows.map(
      (row) =>
        ({
          repositoryId: row.repository_id,
          pullRequestNumber: row.pull_request_number,
          headSha: row.head_sha,
          ...(row.requested_at === null ? {} : { requestedAt: row.requested_at }),
          requestAuthority: row.request_authority,
          ...(row.auto_self_review_user_id === null ? {} : { autoSelfReviewUserId: row.auto_self_review_user_id }),
          ...(row.auto_self_review_host === null ? {} : { autoSelfReviewHost: row.auto_self_review_host }),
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
          request_authority: "assignment" | "auto_self";
          auto_self_review_user_id: string | null;
          auto_self_review_host: string | null;
        },
        [string, number]
      >(`SELECT requests.repository_id, requests.pull_request_number, requests.head_sha, requests.requested_at, requests.request_epoch, requests.source, requests.observed_at, requests.request_authority, requests.auto_self_review_user_id, requests.auto_self_review_host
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
                (failed.request_epoch IS NOT NULL AND (
                  (requests.request_authority = 'auto_self' AND requests.request_epoch <> failed.request_epoch)
                  OR (requests.request_authority = 'assignment' AND CASE
                    WHEN requests.request_epoch GLOB '1970-01-01T00:00:00.[0-9][0-9][0-9][0-9]*Z'
                      OR failed.request_epoch GLOB '1970-01-01T00:00:00.[0-9][0-9][0-9][0-9]*Z'
                    THEN COALESCE(requests.request_epoch, requests.requested_at, requests.observed_at) <> failed.request_epoch
                    ELSE julianday(COALESCE(requests.request_epoch, requests.requested_at, requests.observed_at)) > julianday(failed.request_epoch)
                  END)))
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
            AND COALESCE(terminal_epoch.completion_code, '') NOT IN ('pull_request_draft', 'pull_request_closed')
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
          OR EXISTS (
            SELECT 1 FROM ci_snapshots AS ended
            WHERE ended.repository_id = requests.repository_id
              AND ended.pull_request_number = requests.pull_request_number
              AND ended.head_sha = requests.head_sha AND ended.status = 'CANCELLED'
              AND ended.rowid = (SELECT MAX(latest.rowid) FROM ci_snapshots AS latest
                WHERE latest.repository_id = ended.repository_id
                  AND latest.pull_request_number = ended.pull_request_number AND latest.head_sha = ended.head_sha)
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
      .filter(
        (row) => this.activeOperatorStopForHead(row.repository_id, row.pull_request_number, row.head_sha) === undefined,
      )
      .map((row) => ({
        repositoryId: row.repository_id,
        pullRequestNumber: row.pull_request_number,
        headSha: row.head_sha,
        ...(row.requested_at === null ? {} : { requestedAt: row.requested_at }),
        ...(row.request_epoch === null ? {} : { requestEpoch: row.request_epoch }),
        requestAuthority: row.request_authority,
        ...(row.auto_self_review_user_id === null ? {} : { autoSelfReviewUserId: row.auto_self_review_user_id }),
        ...(row.auto_self_review_host === null ? {} : { autoSelfReviewHost: row.auto_self_review_host }),
        source: row.source,
        observedAt: row.observed_at,
      }));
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
    includeMergeability: boolean,
    inspectCompletion?: CompletionInspection,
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
          terminal_holds: number;
        },
        []
      >(
        `SELECT repository_id, pull_request_number, head_sha, status, stale_reason, observed_at,
          ${terminalObservationHolds("snapshots")} AS terminal_holds
         FROM completed_review_snapshots AS snapshots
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
            row.terminal_holds === 1 &&
            (row.status === "MERGED" ||
              (row.status === "STALE" && ["closed", "merged", "merged_with_fix"].includes(row.stale_reason ?? ""))),
        )
        .map((row) => `${row.repository_id}:${row.pull_request_number}`),
    );
    // A completion (a confirmed publication, a remote formal review, a
    // completed run of an earlier request of the same row) no longer decides
    // the card once the pull request's newest attempt was requested after it,
    // as when the operator runs a published head again: that attempt's card
    // shows instead (queued, running, failed with Retry, or completed again by
    // its own publication).
    const newestAttemptRequestedAt = new Map<string, number>(
      this.database.sqlite
        .query<{ repository_id: string; pull_request_number: number; requested_at: string }, []>(
          `SELECT jobs.repository_id, jobs.pull_request_number, jobs.requested_at FROM review_jobs AS jobs
           WHERE jobs.rowid = ${newestAttemptRowid("jobs.repository_id", "jobs.pull_request_number")}`,
        )
        .all()
        .map((row) => [`${row.repository_id}:${row.pull_request_number}`, Date.parse(row.requested_at)] as const),
    );
    const completionSuperseded = (key: string, completedAt: string | null | undefined): boolean => {
      const requestedAt = newestAttemptRequestedAt.get(key);
      return (
        requestedAt !== undefined &&
        typeof completedAt === "string" &&
        Number.isFinite(Date.parse(completedAt)) &&
        requestedAt > Date.parse(completedAt)
      );
    };
    const activeStops = readActiveOperatorStops(this.database);
    const jobs = this.database.sqlite
      .query<DashboardCardJobRow, [string, string]>(`WITH operator_stops AS (
        SELECT value AS job_id FROM json_each(?)
      ), relevant_job_rows AS (
        SELECT rowid FROM review_jobs WHERE state IN ('RUNNING','QUEUED')
        UNION
        SELECT ${newestAttemptRowid("pull_requests.repository_id", "pull_requests.pull_request_number")}
        FROM (SELECT DISTINCT repository_id, pull_request_number FROM review_jobs) AS pull_requests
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
      ${publicCheckoutPolicyBlockedJobSql("jobs")} AS checkout_policy_blocked,
      blocked_receipt.checkout_policy_digest AS blocked_checkout_policy_digest,
      blocked_notice.state AS blocked_notice_state,
      CASE WHEN blocked_notice.state = 'CONFIRMED' AND blocked_notice.review_state = 'COMMENTED'
        AND blocked_notice.review_head_sha = blocked_notice.head_sha
        THEN blocked_notice.review_id ELSE NULL END AS blocked_notice_review_id,
      jobs.rowid = ${newestAttemptRowid("jobs.repository_id", "jobs.pull_request_number")} AS newest_attempt,
      jobs.head_sha, jobs.base_sha, jobs.review_config_id, jobs.state, jobs.priority,
      jobs.requested_at, jobs.started_at, jobs.finished_at, jobs.error,
      card_run.started_at AS run_started_at, card_run.finished_at AS run_finished_at,
      first_failure.stage AS first_failure_stage, first_failure.reason AS first_failure_reason,
      jobs.completion_code, jobs.retry_not_before, jobs.evidence_epoch,
      jobs.request_epoch, jobs.ci_fingerprint, jobs.policy_digest, jobs.observed_description_digest, jobs.projection_digest, jobs.ci_snapshot_id, jobs.request_authority,
      jobs.claim_token, jobs.lease_expires_at,
      ${manualReviewWithInactiveCard("jobs")} AS manual_inactive_card,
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
      (SELECT runs.verdict FROM review_runs AS runs WHERE runs.job_id = jobs.id AND runs.state = 'COMPLETED'
        AND julianday(runs.started_at) >= julianday(jobs.requested_at)
        ORDER BY runs.attempt DESC LIMIT 1) AS completed_verdict,
      (SELECT actions.action_key FROM action_reservations AS actions WHERE actions.owner_job_id = jobs.id AND actions.owner_job_epoch IS jobs.evidence_epoch AND actions.state = 'CONFIRMED' ORDER BY actions.confirmed_at DESC, actions.id DESC LIMIT 1) AS completed_action_key,
      (SELECT json_extract(actions.detail_json, '$.code') FROM action_reservations AS actions WHERE actions.owner_job_id = jobs.id AND actions.owner_job_epoch IS jobs.evidence_epoch AND actions.state = 'CONFIRMED' ORDER BY actions.confirmed_at DESC, actions.id DESC LIMIT 1) AS completed_publication_code,
      (SELECT actions.confirmed_at FROM action_reservations AS actions WHERE actions.owner_job_id = jobs.id AND actions.owner_job_epoch IS jobs.evidence_epoch AND actions.state = 'CONFIRMED' ORDER BY actions.confirmed_at DESC, actions.id DESC LIMIT 1) AS completed_submitted_at,
      repositories.owner, repositories.name, repositories.github_host,
      repositories.review_config_id AS current_review_config_id,
      repositories.policy_digest AS current_policy_digest,
      repositories.require_passed_ci,
      placement_environment.label AS environment_label,
      EXISTS (SELECT 1 FROM review_runs AS live_run WHERE live_run.id = jobs.claim_token AND live_run.job_id = jobs.id AND live_run.state = 'RUNNING') AS live_run,
      -- Display-only phase of the current claim's exact attempt, strongest evidence first:
      -- publication handoff/recovery or this attempt's result, then its verified execution
      -- admission, then its own placement. Unknown legacy evidence stays NULL.
      -- A publication handoff is only this claim's own review publication of
      -- this head and epoch; another channel or an unbound owner proves nothing.
      CASE WHEN jobs.state = 'RUNNING' AND card_run.state = 'RUNNING' AND card_run.id = jobs.claim_token
        AND card_run.evidence_epoch IS NOT NULL AND card_run.ci_fingerprint IS jobs.ci_fingerprint THEN CASE
        WHEN card_run.phase IS 'publication_recovery' THEN 'Finalizing'
        WHEN EXISTS (SELECT 1 FROM action_reservations AS actions
          JOIN review_publication_intents AS intents ON intents.id = actions.publication_intent_id
            AND intents.identity_digest = actions.identity_digest
          WHERE actions.owner_job_id = jobs.id AND actions.owner_job_epoch = jobs.evidence_epoch
            AND actions.owner_claim_token = card_run.id
            AND intents.channel = 'review' AND intents.evidence_epoch = jobs.evidence_epoch
            AND intents.repository_id = jobs.repository_id
            AND intents.pull_request_number = jobs.pull_request_number
            AND lower(intents.head_sha) = lower(jobs.head_sha) AND lower(actions.head_sha) = lower(jobs.head_sha)
            AND actions.state <> 'ABSENT') THEN 'Finalizing'
        WHEN card_run.environment_id IS NULL THEN NULL
        WHEN card_run.environment_id = 'local' AND EXISTS (SELECT 1 FROM local_result_handoffs_v1 AS handoff
          WHERE handoff.claim_token = card_run.id AND handoff.job_id = jobs.id
            AND handoff.attempt = card_run.attempt AND handoff.state = 'RESULT') THEN 'Finalizing'
        WHEN card_run.environment_id <> 'local' AND EXISTS (SELECT 1 FROM compute_environment_reservations AS attempt_placement
          WHERE attempt_placement.claim_token = card_run.id AND attempt_placement.job_id = jobs.id
            AND attempt_placement.environment_id = card_run.environment_id
            AND attempt_placement.accepted_at IS NOT NULL) THEN 'Finalizing'
        WHEN NOT EXISTS (SELECT 1 FROM compute_environment_reservations AS attempt_placement
          WHERE attempt_placement.claim_token = card_run.id AND attempt_placement.job_id = jobs.id
            AND attempt_placement.environment_id = card_run.environment_id) THEN NULL
        -- The Local dispatch fence writes started_at before checkout; only the runner handoff admits.
        WHEN card_run.environment_id = 'local' THEN CASE WHEN EXISTS (
          SELECT 1 FROM local_execution_admissions_v1 AS admission
          WHERE admission.claim_token = card_run.id AND admission.job_id = jobs.id
            AND admission.attempt = card_run.attempt) THEN 'In progress'
          -- Already running when the admission checkpoint was introduced: unknown, not preparing.
          WHEN EXISTS (SELECT 1 FROM local_execution_admission_unknown_v1 AS unknown
          WHERE unknown.claim_token = card_run.id AND unknown.job_id = jobs.id
            AND unknown.attempt = card_run.attempt) THEN NULL
          ELSE 'Preparing' END
        -- SSH started_at is written only by the authenticated start of this exact attempt.
        WHEN EXISTS (SELECT 1 FROM compute_environment_reservations AS attempt_placement
          WHERE attempt_placement.claim_token = card_run.id AND attempt_placement.job_id = jobs.id
            AND attempt_placement.environment_id = card_run.environment_id
            AND attempt_placement.started_at IS NOT NULL) THEN 'In progress'
        ELSE 'Preparing' END
      ELSE NULL END AS card_phase
      FROM relevant_job_rows
      JOIN review_jobs AS jobs ON jobs.rowid = relevant_job_rows.rowid
      JOIN repositories ON repositories.id = jobs.repository_id
      LEFT JOIN review_checkout_policy_blocks_v1 AS blocked_receipt ON blocked_receipt.id = (
        SELECT receipt.id FROM review_checkout_policy_blocks_v1 AS receipt
        WHERE receipt.job_id = jobs.id AND receipt.evidence_epoch = jobs.evidence_epoch
        ORDER BY receipt.created_at DESC LIMIT 1
      )
      LEFT JOIN review_checkout_policy_notices_v1 AS blocked_notice
        ON blocked_notice.github_host = blocked_receipt.github_host
        AND blocked_notice.repository_id = blocked_receipt.repository_id
        AND blocked_notice.pull_request_number = blocked_receipt.pull_request_number
        AND blocked_notice.head_sha = blocked_receipt.head_sha
        AND blocked_notice.base_sha = blocked_receipt.base_sha
        AND blocked_notice.checkout_policy_digest = blocked_receipt.checkout_policy_digest
        AND blocked_notice.reason_code = blocked_receipt.reason_code
        AND blocked_notice.blocked_inputs_digest = blocked_receipt.blocked_inputs_digest
      LEFT JOIN review_runs AS card_run ON card_run.id = (
        SELECT runs.id FROM review_runs AS runs
        WHERE runs.job_id = jobs.id
          AND runs.evidence_epoch IS jobs.evidence_epoch
          AND runs.request_epoch IS jobs.request_epoch
          AND ((jobs.state = 'RUNNING' AND runs.id = jobs.claim_token)
            OR (jobs.state <> 'RUNNING' AND julianday(runs.started_at) >= julianday(jobs.requested_at)))
        ORDER BY runs.attempt DESC LIMIT 1
      )
      LEFT JOIN remote_attempt_first_failures AS first_failure ON first_failure.run_id = card_run.id
      -- For a running job, card_run already matches the claim and both epochs.
      -- The reservation identifies placement before native execution starts.
      LEFT JOIN compute_environment_reservations AS placement
        ON jobs.state = 'RUNNING' AND card_run.state = 'RUNNING'
        AND card_run.evidence_epoch IS NOT NULL AND card_run.ci_fingerprint IS jobs.ci_fingerprint
        AND card_run.phase IS NOT 'publication_recovery'
        AND placement.claim_token = card_run.id AND placement.job_id = jobs.id
        AND placement.environment_id = card_run.environment_id AND placement.state <> 'RELEASED'
      LEFT JOIN compute_environments AS placement_environment ON placement_environment.id = placement.environment_id
      ORDER BY CASE
        WHEN jobs.state = 'RUNNING'
          AND jobs.claim_token IS NOT NULL
          AND jobs.lease_expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
          AND EXISTS (SELECT 1 FROM review_runs AS live_run
            WHERE live_run.id = jobs.claim_token AND live_run.job_id = jobs.id AND live_run.state = 'RUNNING') THEN 0
        WHEN jobs.state = 'RUNNING' THEN 1
        WHEN jobs.id IN (SELECT job_id FROM operator_stops) THEN 2
        WHEN jobs.state = 'QUEUED' THEN 3
        ELSE 4
      END, ${newestAttemptFirst("jobs")} LIMIT ${DASHBOARD_JOB_LIMIT * 5}`)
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
                OR previous.ci_approval_waiting <> current.ci_approval_waiting
                OR previous.ci_evaluator_version IS NOT current.ci_evaluator_version
                OR previous.rollup_state IS NOT current.rollup_state
                OR previous.ci_policy_result IS NOT current.ci_policy_result
                OR previous.ci_activity IS NOT current.ci_activity
                OR previous.review_config_id IS NOT current.review_config_id
                OR previous.policy_digest IS NOT current.policy_digest)
          ), 0) AS boundary_rowid
        FROM current_ci_snapshots
        JOIN ci_snapshots AS current ON current.rowid = current_ci_snapshots.rowid
      )
      SELECT current.id, current.snapshot_rowid AS rowid, current.repository_id,
      current.pull_request_number, current.head_sha, current.status, current.running, current.ci_approval_waiting,
      current.ci_evaluator_version, current.rollup_state, current.ci_policy_result, current.ci_activity,
      current.observed_at, current.display_ci_observed_at,
      current.display_ci_lifetime_ms, current.authorization_fingerprint, current.review_config_id, current.policy_digest,
      (SELECT first.observed_at FROM ci_snapshots AS first
        WHERE first.repository_id = current.repository_id AND first.pull_request_number = current.pull_request_number
          AND first.rowid > current.boundary_rowid
        ORDER BY first.rowid LIMIT 1) AS changed_at
      FROM current_boundaries AS current`)
      .all();
    const ciByKey = new Map(currentCi.map((row) => [`${row.repository_id}:${row.pull_request_number}`, row]));
    // Only the browser projection uses this evidence; notice and mergeability
    // candidates must continue to use their own authority contracts.
    const displayNow = Date.now();
    const confirmedHeads = new Map<
      string,
      { sha: string; freshForCi: boolean; conflictRevoked: boolean } | undefined
    >();
    const confirmedHeadFor = (repositoryId: string, number: number) => {
      if (!includeMergeability) return undefined;
      const key = `${repositoryId}:${number}`;
      if (confirmedHeads.has(key)) return confirmedHeads.get(key);
      const row = this.database.sqlite
        .query<
          {
            head_sha: string;
            confirmed_at: string;
            confirmation_id: string;
            fence_nonce: string;
            conflict_revocation: string | null;
          },
          [string, number]
        >(
          `SELECT head_sha, confirmed_at, confirmation_id, fence_nonce, conflict_revocation FROM dashboard_current_heads
         WHERE repository_id=? AND pull_request_number=? AND head_sha IS NOT NULL AND confirmed_at IS NOT NULL
           AND fence_nonce IS NOT NULL AND committed_generation=generation`,
        )
        .get(repositoryId, number);
      const evidence =
        row && readDashboardHeadFence(this.database, repositoryId, number, row.confirmation_id) === row.fence_nonce
          ? {
              sha: row.head_sha,
              conflictRevoked: row.conflict_revocation !== null,
              freshForCi: displayEvidenceFresh(
                row.confirmed_at,
                displayNow,
                ciByKey.get(key)?.display_ci_lifetime_ms ?? undefined,
              ),
            }
          : undefined;
      confirmedHeads.set(key, evidence);
      return evidence;
    };
    const displayCi = (
      repositoryId: string,
      pullRequestNumber: number,
      ci: DashboardCurrentCiRow | undefined,
      requirePassedCi = false,
    ) => {
      if (ci === undefined) return undefined;
      const head = confirmedHeadFor(repositoryId, pullRequestNumber);
      if (head !== undefined && !sameHead(head.sha, ci.head_sha)) return undefined;
      const freshnessMissing =
        !head?.freshForCi ||
        ci.display_ci_observed_at === null ||
        !displayEvidenceFresh(ci.display_ci_observed_at, displayNow, ci.display_ci_lifetime_ms ?? undefined);
      if (
        includeMergeability &&
        requirePassedCi &&
        ((ci.ci_evaluator_version === 1 && freshnessMissing) ||
          (ci.ci_evaluator_version !== 1 &&
            freshnessMissing &&
            (ci.running === 1 || (ci.running === 0 && (ci.status === "FAILED" || ci.status === "CANCELLED")))))
      )
        return undefined;
      return ci;
    };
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
      .query<
        DashboardPublicationRow,
        []
      >(`SELECT intents.channel, actions.owner_claim_token, intents.repository_id, intents.pull_request_number, intents.head_sha,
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
    // Completed cards also need the epoch of requests already cleared by their review.
    const dismissalEpochs = new Map<string, string>(
      this.database.sqlite
        .query<{ repository_id: string; pull_request_number: number; epoch: string }, []>(
          "SELECT repository_id, pull_request_number, COALESCE(request_epoch, observed_at) AS epoch FROM review_requests",
        )
        .all()
        .map((row) => [`${row.repository_id}:${row.pull_request_number}`, row.epoch]),
    );
    const repositoryById = new Map(
      this.database.sqlite
        .query<{ id: string; owner: string; name: string; github_host: string | null; managed: number }, []>(
          "SELECT id, owner, name, github_host, managed FROM repositories",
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
        request.require_passed_ci === 1 && ci !== undefined && sameHead(ci.head_sha, request.head_sha)
          ? ci.changed_at
          : undefined,
      );
    const optionalCiHeadConfirmed = (repositoryId: string, number: number, headSha: string): boolean => {
      const confirmed = confirmedHeadFor(repositoryId, number);
      return confirmed !== undefined && sameHead(confirmed.sha, headSha);
    };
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
      job.live_run === 1;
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
      const policyCurrent =
        job?.request_authority === "manual" ? manualBypass : ciPolicyMatchesCurrent(ci, reviewConfigId, policyDigest);
      const requirePassedCi = manualBypass
        ? false
        : job === undefined
          ? fallback?.requirePassedCi === true
          : job.require_passed_ci === 1;
      return {
        status: ci.status,
        running: ci.running === 1,
        requirePassedCi,
        policyCurrent,
        ...(requirePassedCi && ci.ci_approval_waiting === 1 ? { ciApprovalWaiting: true as const } : {}),
        ...(requirePassedCi && policyCurrent ? ciProofFromColumns(ci) : {}),
      };
    };
    // The card's Retry button and the retry itself share one definition.
    const retryOutcome = (jobId: string, state: JobState): OperatorRetryDisposition["outcome"] | undefined =>
      state === "RUNNING" || state === "COMPLETED"
        ? undefined
        : this.operatorRetryDisposition(jobId, activeStops).outcome;
    const actionFields = (
      job: DashboardCardJobRow,
      allowCancellation = true,
    ): Pick<
      DashboardCard,
      "jobId" | "priority" | "cancellable" | "cancellation" | "retryable" | "retryAttempt" | "unresolvedPost"
    > => {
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
      const retry = retryOutcome(job.id, job.state);
      return {
        jobId: job.id,
        priority: job.priority,
        cancellable: cancellation !== undefined,
        ...(cancellation === undefined ? {} : { cancellation }),
        ...(retry === "retryable" ? { retryable: true, retryAttempt: job.max_attempt } : {}),
        ...(retry === "blocked_publication_unresolved" ? { unresolvedPost: true, retryAttempt: job.max_attempt } : {}),
      };
    };
    const runningCard = (job: DashboardCardJobRow, requestedAt?: string): DashboardCard => ({
      kind: "RUNNING",
      lane: "In progress",
      tag: "IN PROGRESS",
      copy: "Review is running.",
      claimEpoch: job.evidence_epoch ?? "",
      ...(job.environment_label === null ? {} : { environmentLabel: job.environment_label }),
      ...(job.card_phase === null ? {} : { phase: job.card_phase }),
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
      ci = displayCi(job.repository_id, job.pull_request_number, ci, job.require_passed_ci === 1);
      const requiredAutomatic = job.request_authority !== "manual" && job.require_passed_ci === 1;
      const currentPolicyCi =
        ci !== undefined && ciPolicyMatchesCurrent(ci, job.current_review_config_id, job.current_policy_digest);
      const ciProof =
        job.require_passed_ci === 1 &&
        ci !== undefined &&
        sameHead(ci.head_sha, job.head_sha) &&
        ci.ci_evaluator_version === 1 &&
        (!requiredAutomatic || currentPolicyCi)
          ? ciProofFromColumns(ci)
          : {};
      const hasCiProof = Object.keys(ciProof).length > 0;
      const gate: DashboardQueuedCard["gate"] =
        requiredAutomatic &&
        currentPolicyCi &&
        ci !== undefined &&
        ci.ci_evaluator_version === 1 &&
        sameHead(ci.head_sha, job.head_sha) &&
        ci.running === 1
          ? {
              kind: "CI_RUNNING",
              tag: "CI RUNNING",
              copy: "Waiting for CI checks to finish.",
              ...(ciProof.ciActivity === undefined ? {} : { ciActivity: ciProof.ciActivity }),
              ...(job.retry_not_before === null ? {} : { retryNotBefore: job.retry_not_before }),
            }
          : job.retry_not_before === null
            ? { kind: "NONE", tag: "QUEUED", copy: "Queued for review." }
            : job.completion_code !== null && RATE_LIMIT_DEFERRAL_CODES.includes(job.completion_code)
              ? {
                  kind: "RATE_LIMITED",
                  tag: "RATE LIMITED",
                  copy: "Retry deferred by the controller.",
                  retryNotBefore: job.retry_not_before,
                }
              : {
                  kind: "RETRYING",
                  tag: "RETRYING",
                  copy: "Runs again after its retry time.",
                  retryNotBefore: job.retry_not_before,
                };
      const ciObservation =
        job.request_authority === "manual"
          ? undefined
          : !requiredAutomatic
            ? currentCiObservationForJob(job, ci)
            : ci === undefined || !sameHead(ci.head_sha, job.head_sha)
              ? undefined
              : currentPolicyCi
                ? ci.ci_evaluator_version === 1 ||
                  (ci.running === 0 && (ci.status === "FAILED" || ci.status === "CANCELLED"))
                  ? currentCiObservationForJob(job, ci)
                  : undefined
                : currentCiObservationForJob(job, ci);
      return {
        kind: "QUEUED",
        lane: "Queued",
        gate,
        ...(manualPolicyIsCurrent(job) ? { ciBypass: true } : {}),
        ...(ciObservation === undefined ? {} : { ciObservation }),
        ...(hasCiProof && ciObservation !== undefined
          ? { ...ciProof, ciStatus: ciObservation.status, ciRunning: ciObservation.running }
          : {}),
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
          job.request_authority !== "manual" &&
            job.require_passed_ci === 1 &&
            ci !== undefined &&
            sameHead(ci.head_sha, job.head_sha)
            ? ci.changed_at
            : undefined,
        ),
        ...(job.request_epoch === null ? {} : { requestEpoch: job.request_epoch }),
        ...(job.evidence_epoch === null ? {} : { evidenceEpoch: job.evidence_epoch }),
        ...actionFields(job),
        ...(job.publication_state === null ? {} : { publicationState: job.publication_state }),
        ...(job.first_failure_stage === null || job.first_failure_reason === null
          ? {}
          : { firstFailure: { stage: job.first_failure_stage, reason: job.first_failure_reason } }),
        ...(job.error === null ? {} : { error: job.error }),
      };
    };
    const inactiveCard = (
      job: DashboardCardJobRow,
      requestedAt?: string,
      operatorStopped = false,
    ): DashboardInactiveCard => {
      const tag: DashboardInactiveCard["tag"] =
        operatorStopped || job.completion_code === "operator_stopped"
          ? "STOPPED"
          : job.checkout_policy_blocked === 1
            ? "BLOCKED"
            : job.state === "FAILED"
              ? "FAILED"
              : job.completion_code === "cancelled_by_dashboard" || job.completion_code === "cancelled_by_chat"
                ? "STOPPED"
                : "CANCELLED";
      return {
        kind: "INACTIVE",
        lane: "Inactive",
        tag,
        ...(tag === "BLOCKED" && job.blocked_notice_state !== null
          ? {
              checkoutPolicyNotice: {
                state: job.blocked_notice_state,
                ...(job.blocked_notice_state === "CONFIRMED" &&
                job.blocked_notice_review_id !== null &&
                Number.isSafeInteger(job.blocked_notice_review_id) &&
                job.blocked_notice_review_id > 0
                  ? {
                      reviewUrl: `${urlOf(job.repository_id, job.pull_request_number, job.owner, job.name, job.github_host)}#pullrequestreview-${job.blocked_notice_review_id}`,
                    }
                  : {}),
              },
            }
          : {}),
        reason:
          operatorStopped ||
          job.completion_code === "operator_stopped" ||
          job.completion_code === "cancelled_by_dashboard" ||
          job.completion_code === "cancelled_by_chat"
            ? "Stopped by operator."
            : job.checkout_policy_blocked === 1
              ? CHECKOUT_POLICY_BLOCK_SUMMARY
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
        ...(job.first_failure_stage === null || job.first_failure_reason === null
          ? {}
          : { firstFailure: { stage: job.first_failure_stage, reason: job.first_failure_reason } }),
        ...(job.checkout_policy_blocked === 1 || job.error === null ? {} : { error: job.error }),
        ...(job.publication_state === null ? {} : { publicationState: job.publication_state }),
      };
    };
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
      dismissalEpoch: dismissalEpochs.get(keyOf(review.repositoryId, review.pullRequestNumber)) ?? review.submittedAt,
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
      // A CI notice can share this lane but is not the current review's result.
      const reviewPhase =
        publication.channel === "review" &&
        job !== undefined &&
        (!live || job.claim_token === publication.owner_claim_token)
          ? { phase: "Finalizing" as const }
          : {};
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
        changedAt(identity.updatedAt, ciObservation?.requirePassedCi === true ? ci?.changed_at : undefined);
      if (terminal && publication.state === "PENDING") return inactiveCard(job!, requestedAt);
      if (publication.state === "PENDING" && live)
        return {
          kind: "RUNNING",
          lane: "In progress",
          tag: "IN PROGRESS",
          copy: "Review is running.",
          ...identity,
          claimEpoch: publication.evidence_epoch,
          ...(job.environment_label === null ? {} : { environmentLabel: job.environment_label }),
          // A live publication handoff for the current epoch is finalizing, never a verdict.
          ...reviewPhase,
        };
      if (publication.state === "DEFERRED") {
        const retryNotBefore = publication.retry_not_before ?? job?.retry_not_before;
        return {
          kind: "PUBLICATION_RETRYING",
          lane: "In progress",
          tag: "PUBLICATION RETRY",
          copy: "Publication retry is deferred.",
          ...(retryNotBefore === null || retryNotBefore === undefined ? {} : { retryNotBefore }),
          ...reviewPhase,
          ...identity,
        };
      }
      if (publication.state === "AMBIGUOUS" || publication.state === "RECONCILING") {
        return {
          kind: "PUBLICATION_RECONCILING",
          lane: "In progress",
          tag: "PUBLICATION RECONCILIATION",
          copy: "Publication requires reconciliation.",
          ...reviewPhase,
          ...identity,
        };
      }
      const ciObservation =
        job?.request_authority === "manual"
          ? undefined
          : currentCiObservationForJob(
              job,
              displayCi(
                publication.repository_id,
                publication.pull_request_number,
                ci,
                (job?.require_passed_ci ?? publication.current_require_passed_ci) === 1,
              ),
              {
                headSha: publication.head_sha,
                requirePassedCi: publication.current_require_passed_ci === 1,
                reviewConfigId: publication.current_review_config_id,
                policyDigest: publication.current_policy_digest,
              },
            );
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
    // Keep the selected Local generation for exact replay even when a live
    // rereview takes the PR's only card. Never change the visible projection.
    if (inspectCompletion) {
      const key = keyOf(inspectCompletion.repositoryId, inspectCompletion.pullRequestNumber);
      const publication = publicationByKey.get(key);
      if (publication?.state === "COMPLETED" && publication.completed_at) {
        inspectCompletion.local = { headSha: publication.head_sha, submittedAt: publication.completed_at };
      } else {
        for (const job of jobs) {
          if (
            job.repository_id !== inspectCompletion.repositoryId ||
            job.pull_request_number !== inspectCompletion.pullRequestNumber
          )
            continue;
          const local = localCompletedCard(job);
          if (local?.kind !== "COMPLETED") continue;
          inspectCompletion.local = local;
          break;
        }
      }
    }
    const requestedCard = (request: DashboardRequestRow, ci: DashboardCurrentCiRow | undefined): DashboardCard => {
      ci = displayCi(request.repository_id, request.pull_request_number, ci, request.require_passed_ci === 1);
      const currentPolicyCi =
        ci !== undefined &&
        sameHead(ci.head_sha, request.head_sha) &&
        ciPolicyMatchesCurrent(ci, request.review_config_id, request.policy_digest);
      const currentEvidenceCi =
        currentPolicyCi && ci !== undefined && (request.require_passed_ci === 0 || ci.ci_evaluator_version === 1);
      const optionalConfirmed =
        request.require_passed_ci === 0 &&
        optionalCiHeadConfirmed(request.repository_id, request.pull_request_number, request.head_sha);
      const ciProof =
        request.require_passed_ci === 1 && currentPolicyCi && ci !== undefined && ci.ci_evaluator_version === 1
          ? ciProofFromColumns(ci)
          : {};
      const hasCiProof = Object.keys(ciProof).length > 0;
      const proofPolicyHold =
        request.require_passed_ci === 1 &&
        currentPolicyCi &&
        ci !== undefined &&
        ci.ci_evaluator_version === 1 &&
        ci.rollup_state === "SUCCESS" &&
        ci.ci_policy_result !== "SATISFIED";
      const proofObservation =
        hasCiProof && ci !== undefined
          ? currentCiObservationForJob(undefined, ci, {
              headSha: request.head_sha,
              requirePassedCi: request.require_passed_ci === 1,
              reviewConfigId: request.review_config_id,
              policyDigest: request.policy_digest,
            })
          : undefined;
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
        (ci.running === 0 ||
          (ci.ci_evaluator_version === 1 && (ci.rollup_state === "FAILURE" || ci.rollup_state === "ERROR")))
      )
        return {
          ...base,
          kind: "CI_BLOCKED",
          lane: "Queued",
          tag: "CI BLOCKED",
          copy: "CI checks are not authorized for review.",
          ciStatus: ci.status,
          ...(hasCiProof ? { ...ciProof, ciRunning: ci.running === 1 } : {}),
          ...(proofObservation === undefined ? {} : { ciObservation: proofObservation }),
        };
      const legacyPendingObservation =
        currentPolicyCi &&
        ci !== undefined &&
        ci.ci_evaluator_version !== 1 &&
        ci.status === "PENDING" &&
        ci.running === 0;
      if (
        request.require_passed_ci === 1 &&
        !optionalConfirmed &&
        ci !== undefined &&
        ((currentEvidenceCi && (ci.status === "PENDING" || proofPolicyHold)) || legacyPendingObservation)
      )
        return {
          ...base,
          kind: "REQUESTED_AWAITING_CI",
          lane: "Queued",
          tag: currentEvidenceCi && ci.ci_approval_waiting === 1 ? "CI APPROVAL WAITING" : "REVIEW REQUESTED",
          copy: "Review requested · awaiting CI observation.",
          ciRunning: ci.running === 1,
          ciStatus: ci.status,
          ...(hasCiProof ? ciProof : {}),
          ...(proofObservation === undefined ? {} : { ciObservation: proofObservation }),
        };
      if (
        ci !== undefined &&
        !optionalConfirmed &&
        ((request.require_passed_ci === 1 && currentEvidenceCi) ||
          (request.require_passed_ci === 0 &&
            currentPolicyCi &&
            ci.ci_evaluator_version !== 1 &&
            ci.status !== "PENDING"))
      )
        return {
          ...base,
          kind: "REQUESTED_AWAITING_ADMISSION",
          lane: "Queued",
          tag: "CI OBSERVED",
          copy: "CI observed · awaiting admission.",
          ciRunning: request.require_passed_ci === 1 ? ci.running === 1 : false,
          ciStatus: ci.status,
          ...(hasCiProof ? ciProof : {}),
          ...(proofObservation === undefined ? {} : { ciObservation: proofObservation }),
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

    // An operator stop holds the head it stopped and outranks CI, policy,
    // publication, or remote-completion observations of that head until
    // explicit retry. Once the pull request has moved on (a request, or a
    // newer queued, running or completed review, for another head) the card
    // follows the new head. A closed or merged PR is terminal and has no
    // actionable retry.
    const shownStopKeys = new Set<string>();
    for (const stop of activeStops) {
      const key = keyOf(stop.repositoryId, stop.pullRequestNumber);
      if (terminalPullRequestKeys.has(key)) continue;
      const job = jobs.find((candidate) => candidate.id === stop.jobId);
      if (job === undefined) continue;
      const request = requestByKey.get(key);
      if (request !== undefined && !sameHead(request.head_sha, job.head_sha)) continue;
      if (
        jobs.some(
          (candidate) =>
            candidate.repository_id === job.repository_id &&
            candidate.pull_request_number === job.pull_request_number &&
            !sameHead(candidate.head_sha, job.head_sha) &&
            (candidate.state === "QUEUED" || candidate.state === "RUNNING" || candidate.state === "COMPLETED") &&
            candidate.requested_at > job.requested_at,
        )
      )
        continue;
      shownStopKeys.add(key);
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

    // A proven checkout block belongs to the immutable head, not to a later
    // request, description or CI observation. Keep its one PR-keyed card even
    // without a request; current policy and all observed heads must still agree.
    // Stops and live claims have already selected their stronger authorities.
    for (const job of jobs) {
      const key = keyOf(job.repository_id, job.pull_request_number);
      if (cards.has(key) || terminalPullRequestKeys.has(key) || terminalManualFailureKeys.has(key)) continue;
      if (
        job.checkout_policy_blocked !== 1 ||
        job.newest_attempt !== 1 ||
        job.blocked_checkout_policy_digest !== CHECKOUT_POLICY_DIGEST ||
        job.review_config_id !== job.current_review_config_id ||
        job.policy_digest === null ||
        job.policy_digest !== job.current_policy_digest
      )
        continue;
      const request = requestByKey.get(key);
      const ci = ciByKey.get(key);
      const observedHead = observedHeads.get(key);
      if (
        (request !== undefined && !sameHead(request.head_sha, job.head_sha)) ||
        (ci !== undefined && !sameHead(ci.head_sha, job.head_sha)) ||
        (observedHead !== undefined && !sameHead(observedHead, job.head_sha)) ||
        jobs.some(
          (candidate) =>
            keyOf(candidate.repository_id, candidate.pull_request_number) === key &&
            (candidate.state === "QUEUED" || candidate.state === "RUNNING"),
        )
      )
        continue;
      const requestedAt = request?.requested_at ?? undefined;
      const publication = publicationByKey.get(key);
      if (
        publication !== undefined &&
        sameHead(publication.head_sha, job.head_sha) &&
        (publication.state !== "COMPLETED" || !completionSuperseded(key, publication.completed_at))
      ) {
        cards.set(
          key,
          publication.state === "COMPLETED"
            ? completedCard(
                {
                  repositoryId: publication.repository_id,
                  pullRequestNumber: publication.pull_request_number,
                  pullRequestUrl: urlOf(publication.repository_id, publication.pull_request_number),
                  headSha: publication.head_sha,
                  reviewState: reviewStateFromVerdict(publication.verdict),
                  submittedAt: publication.completed_at!,
                  completionSource: publicationCompletionSource(publication),
                },
                requestedAt,
              )
            : publicationCard(publication, requestedAt),
        );
        continue;
      }
      const review = completedReviews.find(
        (candidate) =>
          keyOf(candidate.repositoryId, candidate.pullRequestNumber) === key &&
          sameHead(candidate.headSha, job.head_sha) &&
          !completionSuperseded(key, candidate.submittedAt),
      );
      cards.set(
        key,
        review === undefined
          ? inactiveCard(job, requestedAt)
          : completedCard({ ...review, completionSource: "REMOTE_VERIFIED" }, requestedAt),
      );
    }

    for (const request of requests) {
      const key = keyOf(request.repository_id, request.pull_request_number);
      if (cards.has(key)) continue;
      if (terminalExactHeadKeys.has(`${key}:${request.head_sha.toLowerCase()}`)) continue;
      const ci = ciByKey.get(key);
      const visibleCi = displayCi(
        request.repository_id,
        request.pull_request_number,
        ci,
        request.require_passed_ci === 1,
      );
      const optionalConfirmed =
        request.require_passed_ci === 0 &&
        optionalCiHeadConfirmed(request.repository_id, request.pull_request_number, request.head_sha);
      const exactJobs = jobs.filter(
        (job) =>
          job.repository_id === request.repository_id &&
          job.pull_request_number === request.pull_request_number &&
          sameHead(job.head_sha, request.head_sha),
      );
      const currentJobs = exactJobs.filter(
        (job) =>
          job.checkout_policy_blocked !== 1 &&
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
          (request.require_passed_ci === 0 || (ci !== undefined && sameHead(ci.head_sha, request.head_sha))),
      );
      const currentJob = currentJobs.length === 1 ? currentJobs[0] : undefined;
      const currentDescription = currentJob === undefined ? undefined : currentDescriptionFor(currentJob);
      const requestedAt = request.requested_at ?? undefined;
      // An operator retry is a manual attempt at the request's exact head under
      // its own, later request epoch. While it is queued, or once it ended
      // without publishing, that attempt - not "awaiting admission" - is the
      // state of the pull request.
      const retryAttempt =
        currentJob !== undefined || request.request_epoch === null
          ? undefined
          : exactJobs
              .filter(
                (job) =>
                  job.request_authority === "manual" &&
                  (job.state === "QUEUED" || job.state === "FAILED" || job.state === "CANCELLED") &&
                  job.request_epoch !== null &&
                  Date.parse(job.request_epoch) >= Date.parse(request.request_epoch!),
              )
              .sort((left, right) => right.requested_at.localeCompare(left.requested_at))[0];
      if (retryAttempt !== undefined) {
        cards.set(
          key,
          retryAttempt.state === "QUEUED"
            ? queuedCard(retryAttempt, ci, requestedAt)
            : inactiveCard(retryAttempt, requestedAt),
        );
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
                (currentJob.require_passed_ci === 0
                  ? candidate.ci_fingerprint === currentJob.ci_fingerprint
                  : candidate.ci_fingerprint === ci?.authorization_fingerprint) &&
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
        const strictRunningCi =
          request.require_passed_ci === 1 &&
          !optionalConfirmed &&
          visibleCi?.running === 1 &&
          sameHead(visibleCi.head_sha, request.head_sha) &&
          visibleCi.ci_evaluator_version === 1 &&
          ciPolicyMatchesCurrent(visibleCi, request.review_config_id, request.policy_digest);
        if (strictRunningCi) cards.set(key, queuedCard(currentJob, ci, requestedAt));
        else cards.set(key, inactiveCard(currentJob, requestedAt));
        continue;
      }
      cards.set(key, requestedCard(request, visibleCi));
    }

    // Publication intents/actions and locally completed jobs remain card
    // authorities after request cleanup.  Their identity is still the PR key,
    // so this loop fills the no-request gap without creating a second card.
    // A superseded completion is kept aside: it is the card again when the
    // newer attempt has no card of its own (an automatic attempt whose review
    // request was removed, a failed manual one on a merged pull request).
    const supersededCards = new Map<string, DashboardCard>();
    for (const publication of publicationByKey.values()) {
      const key = keyOf(publication.repository_id, publication.pull_request_number);
      if (terminalPullRequestKeys.has(key)) continue;
      if (cards.has(key)) continue;
      const superseded = publication.state === "COMPLETED" && completionSuperseded(key, publication.completed_at);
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
        (superseded ? supersededCards : cards).set(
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
      // Applicable blocks were selected above; never revive an obsolete block
      // through the ordinary manual-inactive or local-continuity fallbacks.
      if (job.checkout_policy_blocked === 1) continue;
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
      else if (job.manual_inactive_card === 1 && !terminalManualFailureKeys.has(key)) {
        // A discovery observation of a newer head does not hide it: Retry
        // reviews the head GitHub reports then. The CI observation must
        // agree with the job.
        const invalidation = currentSnapshots.find(
          (row) =>
            keyOf(row.repository_id, row.pull_request_number) === key &&
            row.status === "STALE" &&
            row.stale_reason === "new_request",
        );
        const remoteReview = completedReviews.some(
          (review) =>
            keyOf(review.repositoryId, review.pullRequestNumber) === key &&
            !completionSuperseded(key, review.submittedAt),
        );
        if (
          (invalidation === undefined || Date.parse(job.requested_at) > Date.parse(invalidation.observed_at)) &&
          !remoteReview &&
          (ci === undefined || sameHead(ci.head_sha, job.head_sha))
        )
          cards.set(key, inactiveCard(job, job.requested_at));
      }
    }
    for (const review of completedReviews) {
      const key = keyOf(review.repositoryId, review.pullRequestNumber);
      if (terminalPullRequestKeys.has(key)) continue;
      const target = completionSuperseded(key, review.submittedAt) ? supersededCards : cards;
      if (!target.has(key)) target.set(key, completedCard({ ...review, completionSource: "REMOTE_VERIFIED" }));
    }
    const supersededCardKeys = new Set<string>();
    for (const [key, card] of supersededCards)
      if (!cards.has(key)) {
        cards.set(key, card);
        supersededCardKeys.add(key);
      }
    // Local completion is the continuity authority until remote evidence is
    // available. A current remote completion replaces historical local verdicts
    // even on another head; a PR-keyed local card must not mask the new head.
    // Preserve newer requests and unrelated live work.
    for (const review of completedReviews) {
      const key = keyOf(review.repositoryId, review.pullRequestNumber);
      if (shownStopKeys.has(key)) continue;
      if (!supersededCardKeys.has(key) && completionSuperseded(key, review.submittedAt)) continue;
      const current = cards.get(key);
      if (current === undefined) continue;
      // A formal local publication can outlive its completed snapshot. Never let
      // its ordinary hide action mask the separate merged exception on this head.
      if (
        review.tag === MERGED_WITHOUT_FIX_TAG &&
        (current.kind !== "COMPLETED" || !sameHead(current.headSha, review.headSha))
      )
        continue;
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
    // Display only, and only for the browser projection: notice and action candidates
    // keep their own contracts. The read shares the claim's predicates and never claims.
    const reasonCandidates = waitReasonCandidates(
      this.database,
      includeMergeability
        ? [...cards.values()].flatMap((card) =>
            card.kind === "QUEUED" && card.jobId !== undefined ? [card.jobId] : [],
          )
        : [],
      activeStops,
    );
    const preparationWaits = includeMergeability
      ? queuedSourcePreparationWaits(
          this.database,
          [...cards.values()].flatMap((card) =>
            card.kind === "QUEUED" && card.lane === "Queued" && card.jobId !== undefined
              ? [{ id: card.jobId, repositoryId: card.repositoryId }]
              : [],
          ),
          new Date(displayNow).toISOString(),
        )
      : new Set<string>();
    // Confirmed, fresh current-head CI evidence moves a held review to Inactive. Approval
    // keeps only its badge; a settled required failure is the CI FAILED gate and badge.
    const ciHeldCard = (card: DashboardCard): DashboardCard => {
      const key = keyOf(card.repositoryId, card.pullRequestNumber);
      const confirmedHead = confirmedHeadFor(card.repositoryId, card.pullRequestNumber);
      if (!confirmedHead || !sameHead(confirmedHead.sha, card.headSha)) return card;
      // Conflicts carry their own polling-dependent expiry; only CI uses
      // the lifetime recorded with the current CI observation.
      const shown = confirmedHead.conflictRevoked ? card : this.mergeabilityDisplayCard(card);
      if (!confirmedHead.freshForCi) return shown;
      if (shown.kind === "CI_BLOCKED") return { ...shown, lane: "Inactive" as const };
      const ci = ciByKey.get(key);
      if (ci === undefined || !sameHead(ci.head_sha, shown.headSha) || !ciDisplayEvidenceCurrent(ci, displayNow))
        return shown;
      if (shown.kind === "REQUESTED_AWAITING_CI") {
        const held =
          shown.tag === "CI APPROVAL WAITING" &&
          shown.ciStatus !== undefined &&
          queuedCiHold({
            status: shown.ciStatus,
            running: shown.ciRunning,
            requirePassedCi: requestByKey.get(key)?.require_passed_ci === 1,
            policyCurrent: true,
            ciApprovalWaiting: true,
            ...(shown.ciEvaluatorVersion === undefined ? {} : { ciEvaluatorVersion: shown.ciEvaluatorVersion }),
            ...(shown.rollupState === undefined ? {} : { rollupState: shown.rollupState }),
            ...(shown.ciPolicyResult === undefined ? {} : { ciPolicyResult: shown.ciPolicyResult }),
            ...(shown.ciActivity === undefined ? {} : { ciActivity: shown.ciActivity }),
          }) === "APPROVAL_WAITING";
        return held ? { ...shown, lane: "Inactive" as const } : shown;
      }
      if (shown.kind !== "QUEUED" || shown.ciObservation === undefined) return shown;
      const hold = queuedCiHold({
        ...shown.ciObservation,
        ciApprovalWaiting: shown.ciObservation.ciApprovalWaiting === true,
      });
      if (hold === undefined) return shown;
      const replaceRunningGate = hold === "FAILED" && shown.gate.kind === "CI_RUNNING";
      // Only a job whose sole obstacle is CI gets the CI FAILED gate. A retry or rate-limit
      // deferral keeps its own gate and history, and publication-owned or ownerless
      // publication cards keep their publication authority; they only move to Inactive.
      if (
        hold !== "FAILED" ||
        repositoryById.get(shown.repositoryId)?.managed !== 1 ||
        (shown.gate.kind !== "NONE" &&
          !replaceRunningGate &&
          !(
            (shown.gate.kind === "RETRYING" || shown.gate.kind === "RATE_LIMITED") &&
            shown.gate.retryNotBefore <= new Date(displayNow).toISOString()
          )) ||
        shown.jobId === undefined ||
        !reasonCandidates.has(shown.jobId) ||
        shown.publicationState !== undefined
      )
        return { ...shown, lane: "Inactive" as const };
      const { retryNotBefore: _elapsed, ...current } = shown;
      return {
        ...current,
        lane: "Inactive" as const,
        gate: { kind: "CI_FAILED", tag: "CI FAILED", copy: "CI failed." },
        tag: "CI FAILED",
        copy: "CI failed.",
      };
    };
    return [...cards.values()]
      .filter((card) => {
        if (card.kind === "INACTIVE" && card.tag === "STOPPED") {
          const stop = activeStops.find((candidate) => candidate.jobId === card.jobId);
          if (stop !== undefined && dismissedStops.has(stop.stopToken)) return false;
        }
        if (card.kind !== "COMPLETED" || card.lane !== "Completed") return true;
        // The bounded feed omits dismissed and older merged reviews. Apply the
        // same head-specific snapshot rule as dismissal, not the local timestamp.
        if (
          (card.completionSource === "LOCAL_VERIFIED" || card.completionSource === "LOCAL_PROVISIONAL") &&
          this.latestCompletedSnapshotForHead(card.repositoryId, card.pullRequestNumber, card.headSha)?.status ===
            "MERGED"
        )
          return false;
        // The dismissal command must see the selected card even on an exact
        // retry. A prior remote snapshot need not describe this local result.
        if (
          inspectCompletion?.repositoryId === card.repositoryId &&
          inspectCompletion.pullRequestNumber === card.pullRequestNumber
        )
          return true;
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
          repository === undefined ? undefined : dashboardRepositoryLabel(repository.owner, repository.name);
        const decorated = {
          ...card,
          ...(authorLogin === undefined ? {} : { authorLogin }),
          ...(repositoryLabel === undefined ? {} : { repositoryLabel }),
        };
        if (!includeMergeability) return decorated;
        const shown = ciHeldCard(decorated);
        // Source preparation is named only when nothing else holds the review.
        if (
          shown.kind !== "QUEUED" ||
          shown.lane !== "Queued" ||
          !shown.jobId ||
          !reasonCandidates.has(shown.jobId) ||
          !preparationWaits.has(shown.jobId)
        )
          return shown;
        // The claim query checked the latest compatible CI and the retry deadline.
        // A later observation for a superseded policy is not a current running gate.
        if (shown.gate.kind === "CI_RUNNING" && shown.ciObservation?.policyCurrent !== false) return shown;
        const { retryNotBefore: _elapsed, ...current } = shown;
        return {
          ...current,
          tag: "QUEUED" as const,
          gate: { kind: "NONE" as const, tag: "QUEUED" as const, copy: "Queued for review." as const },
          copy: "Queued for review." as const,
          waitReason: QUEUED_WAIT_REASONS.SOURCE_PREPARATION,
        };
      });
  }

  private readMergeabilityDisplay(repositoryId: string, pullRequestNumber: number): MergeabilityDisplayRow | null {
    return this.database.sqlite
      .query<MergeabilityDisplayRow, [string, number]>(
        "SELECT * FROM pull_request_mergeability_display_v1 WHERE repository_id = ? AND pull_request_number = ?",
      )
      .get(repositoryId, pullRequestNumber);
  }

  /** Uses the already selected canonical waiting card, never a second job ranking. */
  private waitingMergeabilityAuthorityForCard(card: DashboardCard): WaitingMergeabilityAuthority | undefined {
    if (!isWaitingMergeabilityCard(card) || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(card.headSha)) return undefined;
    const repository = this.database.sqlite
      .query<
        MergeabilityRepositoryIdentity,
        [string]
      >(`SELECT provider, github_host, review_config_id, policy_digest, require_passed_ci,
      required_ci_checks, ci_source FROM repositories WHERE id = ?`)
      .get(card.repositoryId);
    if (!repository) return undefined;
    const request = this.database.sqlite
      .query<
        MergeabilityRequestIdentity,
        [string, number]
      >(`SELECT head_sha, request_epoch, requested_at, request_authority,
      auto_self_review_user_id, auto_self_review_host, cleared_at FROM review_requests
      WHERE repository_id = ? AND pull_request_number = ?`)
      .get(card.repositoryId, card.pullRequestNumber);
    const job =
      card.jobId === undefined
        ? null
        : this.database.sqlite
            .query<
              MergeabilityJobIdentity,
              [string, string, number]
            >(`SELECT id, head_sha, base_sha, review_config_id, policy_digest, request_authority,
      request_epoch, evidence_epoch, observed_description_digest, projection_digest, state, completion_code
      FROM review_jobs WHERE id = ? AND repository_id = ? AND pull_request_number = ?`)
            .get(card.jobId, card.repositoryId, card.pullRequestNumber);
    if (card.jobId !== undefined && !job) return undefined;
    if (
      job !== null &&
      (job.head_sha.toLowerCase() !== card.headSha.toLowerCase() ||
        !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(job.base_sha))
    )
      return undefined;
    if (
      job === null &&
      (!request || request.cleared_at !== null || request.head_sha.toLowerCase() !== card.headSha.toLowerCase())
    )
      return undefined;
    const display = this.readMergeabilityDisplay(card.repositoryId, card.pullRequestNumber);
    // Every relevant insertion/migration seeds a tombstone. Missing durable
    // ordering evidence is not permission to construct a null-cursor action.
    if (!display) return undefined;
    const authorityDigest = waitingMergeabilityAuthorityDigest(
      card.repositoryId,
      card.pullRequestNumber,
      card.headSha,
      repository,
      request,
      job,
    );
    const revocation = this.database.sqlite
      .query<{ conflict_revocation: string | null }, [string, number]>(
        "SELECT conflict_revocation FROM dashboard_current_heads WHERE repository_id=? AND pull_request_number=?",
      )
      .get(card.repositoryId, card.pullRequestNumber)?.conflict_revocation;
    return {
      ...(revocation ? { conflictRevocation: revocation } : {}),
      repositoryId: card.repositoryId,
      pullRequestNumber: card.pullRequestNumber,
      headSha: card.headSha.toLowerCase(),
      baseSha: job === null ? null : job.base_sha.toLowerCase(),
      githubHost: repository.github_host,
      requestAuthority: job?.request_authority ?? request!.request_authority,
      authorityDigest,
      expectedDisplayCursor: display.display_cursor,
    };
  }

  captureWaitingMergeabilityAuthority(
    repositoryId: string,
    pullRequestNumber: number,
    headSha: string,
  ): WaitingMergeabilityAuthority | undefined {
    // Every open request, as the notice pass reads them: a conflict notice needs the display
    // of a waiting head whether or not the dashboard's page shows its request.
    const card = this.readDashboardStatus(false, true).cards.find(
      (candidate) =>
        candidate.repositoryId === repositoryId &&
        candidate.pullRequestNumber === pullRequestNumber &&
        candidate.headSha.toLowerCase() === headSha.toLowerCase(),
    );
    return card === undefined ? undefined : this.waitingMergeabilityAuthorityForCard(card);
  }

  listWaitingMergeabilityCandidates(limit = 25): readonly WaitingMergeabilityAuthority[] {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new TypeError("mergeability candidate limit must be positive");
    const at = Date.now();
    const managed = new Set(
      this.listRepositories()
        .filter((repository) => repository.managed !== false)
        .map((repository) => repository.id),
    );
    const candidates = this.readDashboardStatus(false, true).cards.flatMap((card) => {
      if (!managed.has(card.repositoryId)) return [];
      const authority = this.waitingMergeabilityAuthorityForCard(card);
      if (!authority) return [];
      const display = this.readMergeabilityDisplay(authority.repositoryId, authority.pullRequestNumber)!;
      const missing = display.committed_at === null;
      const expired = display.observed_at !== null && !mergeabilityDisplayCurrent(display, at);
      return [{ authority, rank: missing ? 0 : expired ? 1 : 2, commitOrder: display.commit_order ?? 0 }];
    });
    candidates.sort(
      (left, right) =>
        left.rank - right.rank ||
        left.commitOrder - right.commitOrder ||
        left.authority.repositoryId.localeCompare(right.authority.repositoryId) ||
        left.authority.pullRequestNumber - right.authority.pullRequestNumber,
    );
    return candidates.slice(0, limit).map(({ authority }) => authority);
  }

  private waitingMergeabilityAuthorityMatches(expected: WaitingMergeabilityAuthority): boolean {
    const current = this.captureWaitingMergeabilityAuthority(
      expected.repositoryId,
      expected.pullRequestNumber,
      expected.headSha,
    );
    if (!current) return false;
    return (
      [
        "repositoryId",
        "pullRequestNumber",
        "headSha",
        "baseSha",
        "githubHost",
        "requestAuthority",
        "authorityDigest",
        "expectedDisplayCursor",
      ] as const
    ).every((field) => current[field] === expected[field]);
  }

  /**
   * `lifetimeMs` is how long the committed observation stays current, counted from its
   * read (`waitingMergeabilityLifetimeMs` of the caller's reconciliation cadence). The
   * read itself must still be fresh now, whatever the lifetime: an expired conflict is
   * settled as an inconclusive read of its base, and expired `MERGEABLE` is a plain clear.
   */
  commitWaitingMergeabilityIfCurrent(
    authority: WaitingMergeabilityAuthority,
    observation: WaitingMergeabilityObservation,
    lifetimeMs?: number,
  ): "applied" | "stale" | "kept" {
    return this.database.transaction(() => {
      if (!this.waitingMergeabilityAuthorityMatches(authority)) return "stale";
      if (
        typeof observation.headSha !== "string" ||
        observation.headSha.toLowerCase() !== authority.headSha ||
        !validRfc3339Timestamp(observation.observedAt)
      )
        return "stale";
      const at = Date.now();
      const observedAt = Date.parse(observation.observedAt);
      if (observedAt > at) return "stale";
      const baseSha =
        observation.baseSha === null
          ? null
          : typeof observation.baseSha === "string" && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(observation.baseSha)
            ? observation.baseSha.toLowerCase()
            : undefined;
      if (baseSha === undefined || (baseSha !== null && authority.baseSha !== null && baseSha !== authority.baseSha))
        return "stale";
      const conflicting = observation.mergeability === "CONFLICTING" && baseSha !== null;
      const fresh = at - observedAt < WAITING_MERGEABILITY_MAX_AGE_MS;
      if (conflicting && !fresh) return this.settleInconclusiveWaitingMergeability(authority, lifetimeMs, baseSha, at);
      const outcome = this.writeWaitingMergeabilityDisplay(
        authority,
        conflicting ? baseSha : null,
        conflicting,
        new Date(observedAt).toISOString(),
        lifetimeMs,
        observation.mergeability === "MERGEABLE" && fresh,
        conflicting && observation.noChecks === true,
      );
      // An inconclusive carry or an older read cannot undo a subsequent head move.
      if (outcome === "applied" && conflicting && authority.conflictRevocation) {
        this.database.sqlite
          .query(`UPDATE dashboard_current_heads SET conflict_revocation=NULL
          WHERE repository_id=? AND pull_request_number=? AND conflict_revocation=?`)
          .run(authority.repositoryId, authority.pullRequestNumber, authority.conflictRevocation);
      }
      return outcome;
    });
  }

  /**
   * `mergeableObservedAt` is the time of the read when GitHub explicitly reported the head
   * `MERGEABLE`: the clear then records that read. Left out, or no longer fresh, the clear
   * says nothing about why the conflict is not shown.
   */
  clearWaitingMergeabilityIfCurrent(
    authority: WaitingMergeabilityAuthority,
    lifetimeMs?: number,
    mergeableObservedAt?: string,
  ): "applied" | "stale" {
    return this.database.transaction(() => {
      if (!this.waitingMergeabilityAuthorityMatches(authority)) return "stale";
      const mergeable = mergeableObservedAt !== undefined && displayEvidenceFresh(mergeableObservedAt, Date.now());
      return this.writeWaitingMergeabilityDisplay(
        authority,
        null,
        false,
        mergeable ? new Date(mergeableObservedAt).toISOString() : now(),
        lifetimeMs,
        mergeable,
        false,
      );
    });
  }

  /**
   * For a read that did not report the pull request free of conflicts: it failed, GitHub
   * had not computed the mergeability yet (`UNKNOWN`), it is no longer fresh, or the pull
   * request's description changed while it was made. Such a read says nothing about a
   * conflict an earlier read found against the base it saw, so a conflict still current on
   * the card stays, with its read time, base and stamp (`"kept"`). The read still counts as
   * one: the cursor rotates and the row moves to the end of the polling order, as a commit
   * moves it. The conflict no longer says the head has no checks, as a cleared row did not:
   * a merge-conflict comment waits for a read that finds the conflict again. Anything else, a
   * conflict against another base included, is cleared as `clearWaitingMergeabilityIfCurrent`
   * clears it.
   *
   * `read.baseSha` is the base the read saw, when it saw one; a value that is not a commit id
   * says nothing.
   */
  clearWaitingMergeabilityUnlessConflictCurrent(
    authority: WaitingMergeabilityAuthority,
    lifetimeMs?: number,
    read: { readonly baseSha?: string } = {},
  ): "applied" | "stale" | "kept" {
    return this.database.transaction(() => {
      if (!this.waitingMergeabilityAuthorityMatches(authority)) return "stale";
      const seenBase =
        read.baseSha !== undefined && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(read.baseSha)
          ? read.baseSha.toLowerCase()
          : undefined;
      return this.settleInconclusiveWaitingMergeability(authority, lifetimeMs, seenBase, Date.now());
    });
  }

  /** Called within the transaction that checked the captured authority. */
  private settleInconclusiveWaitingMergeability(
    authority: WaitingMergeabilityAuthority,
    lifetimeMs: number | undefined,
    seenBase: string | undefined,
    at: number,
  ): "applied" | "stale" | "kept" {
    const display = this.readMergeabilityDisplay(authority.repositoryId, authority.pullRequestNumber);
    if (
      display?.mergeability === "CONFLICTING" &&
      display.authority_digest === authority.authorityDigest &&
      display.head_sha === authority.headSha &&
      display.base_sha !== null &&
      (authority.baseSha === null || display.base_sha === authority.baseSha) &&
      mergeabilityDisplayCurrent(display, at) &&
      (seenBase === undefined || display.base_sha === seenBase)
    ) {
      const updated = this.database.sqlite
        .query(`UPDATE pull_request_mergeability_display_v1 SET
          display_cursor = lower(hex(randomblob(16))),
          no_checks = 0,
          commit_order = (SELECT COALESCE(MAX(committed.commit_order), 0) + 1 FROM pull_request_mergeability_display_v1 committed)
          WHERE repository_id = ? AND pull_request_number = ? AND display_cursor IS ?`)
        .run(authority.repositoryId, authority.pullRequestNumber, authority.expectedDisplayCursor);
      return updated.changes === 1 ? "kept" : "stale";
    }
    return this.writeWaitingMergeabilityDisplay(
      authority,
      null,
      false,
      new Date(at).toISOString(),
      lifetimeMs,
      false,
      false,
    );
  }

  private writeWaitingMergeabilityDisplay(
    authority: WaitingMergeabilityAuthority,
    baseSha: string | null,
    conflicting: boolean,
    observedAt: string,
    lifetimeMs: number | undefined,
    mergeable: boolean,
    noChecks: boolean,
  ): "applied" | "stale" {
    const previous = this.readMergeabilityDisplay(authority.repositoryId, authority.pullRequestNumber);
    if (!previous) return "stale";
    const timestamp = now();
    const meaningfulChange =
      (previous.mergeability === "CONFLICTING") !== conflicting ||
      (conflicting &&
        (previous.base_sha !== baseSha ||
          previous.head_sha !== authority.headSha ||
          previous.authority_digest !== authority.authorityDigest));
    const changedAt = meaningfulChange ? observedAt : previous.changed_at;
    return this.database.sqlite
      .query(`UPDATE pull_request_mergeability_display_v1 SET
      display_cursor = lower(hex(randomblob(16))), authority_digest = ?, head_sha = ?, base_sha = ?,
      mergeability = ?, observed_at = ?, committed_at = ?, changed_at = ?, expires_at = ?, mergeable = ?, no_checks = ?,
      commit_order = (SELECT COALESCE(MAX(committed.commit_order), 0) + 1 FROM pull_request_mergeability_display_v1 committed)
      WHERE repository_id = ? AND pull_request_number = ? AND display_cursor IS ?`)
      .run(
        authority.authorityDigest,
        authority.headSha,
        baseSha,
        conflicting ? "CONFLICTING" : null,
        observedAt,
        timestamp,
        changedAt,
        // All written on every commit, so a value an invalidation left behind never outlives it.
        lifetimeMs === undefined ? null : new Date(Date.parse(observedAt) + lifetimeMs).toISOString(),
        mergeable ? 1 : 0,
        noChecks ? 1 : 0,
        authority.repositoryId,
        authority.pullRequestNumber,
        authority.expectedDisplayCursor,
      ).changes === 1
      ? "applied"
      : "stale";
  }

  private mergeabilityDisplayCard(card: DashboardCard): DashboardCard {
    if (!isWaitingMergeabilityCard(card)) return card;
    const authority = this.waitingMergeabilityAuthorityForCard(card);
    if (!authority) return card;
    const display = this.readMergeabilityDisplay(card.repositoryId, card.pullRequestNumber);
    if (!display || !mergeabilityDisplayMatches(display, authority)) return card;
    const changedAt =
      display.changed_at !== null &&
      (card.updatedAt === undefined || Date.parse(display.changed_at) > Date.parse(card.updatedAt))
        ? display.changed_at
        : card.updatedAt;
    if (
      !mergeabilityDisplayConflictCurrent(display, Date.now()) ||
      display.observed_at === null ||
      display.base_sha === null
    )
      return changedAt === undefined ? card : { ...card, updatedAt: changedAt };
    const conflict: DashboardConflictingCard = {
      ...card,
      kind: "CONFLICTING",
      lane: "Inactive",
      tag: "CONFLICTING",
      copy: "Pull request has merge conflicts.",
      baseSha: display.base_sha,
      mergeabilityObservedAt: display.observed_at,
      ...(changedAt === undefined ? {} : { updatedAt: changedAt }),
    };
    return conflict;
  }

  /**
   * Every pull request and notice kind whose notice is open or due, judged from committed
   * state only. Notices report state; nothing here grants or revokes review authority.
   * `conflictReadSince` is when the daemon's pass began: a conflict read before it is not due.
   */
  pullRequestNoticeSubjects(conflictReadSince?: string): readonly PullRequestNoticeSubject[] {
    return this.derivePullRequestNoticeSubjects(undefined, conflictReadSince);
  }

  /** `only` narrows the result to one pull request and kind; the committed state read is the same. */
  private derivePullRequestNoticeSubjects(
    only?: {
      readonly repositoryId: string;
      readonly pullRequestNumber: number;
      readonly kind: PullRequestNoticeKind;
    },
    conflictReadSince?: string,
  ): readonly PullRequestNoticeSubject[] {
    const notices = this.database.sqlite
      .query<PullRequestNoticeRow, []>(
        `${PULL_REQUEST_NOTICE_SELECT} WHERE notices.state IN ('PENDING','POSTING','ACTIVE') ORDER BY notices.rowid`,
      )
      .all()
      .map(mapPullRequestNotice);
    const keyOf = (repositoryId: string, pullRequestNumber: number, kind: PullRequestNoticeKind) =>
      `${repositoryId}:${pullRequestNumber}:${kind}`;
    const subjects = new Map<
      string,
      {
        repositoryId: string;
        pullRequestNumber: number;
        kind: PullRequestNoticeKind;
        notice?: PullRequestNotice;
        failingCardHead?: string;
        conflictingCard?: DashboardConflictingCard;
      }
    >();
    for (const notice of notices)
      subjects.set(keyOf(notice.repositoryId, notice.pullRequestNumber, notice.kind), {
        repositoryId: notice.repositoryId,
        pullRequestNumber: notice.pullRequestNumber,
        kind: notice.kind,
        notice,
      });
    const cardSubject = (card: DashboardCard, kind: PullRequestNoticeKind) => {
      const key = keyOf(card.repositoryId, card.pullRequestNumber, kind);
      const subject = subjects.get(key) ?? {
        repositoryId: card.repositoryId,
        pullRequestNumber: card.pullRequestNumber,
        kind,
      };
      subjects.set(key, subject);
      return subject;
    };
    for (const card of this.readDashboardStatus(false, true).cards) {
      if (ciFailedNoticeCard(card)) cardSubject(card, "ci_failed").failingCardHead = card.headSha;
      // The dashboard's own predicate, applied to the card it would replace, and only where
      // that card is a request waiting for CI: a review already queued (one asked for by hand
      // runs whatever CI says) is not kept waiting by the conflict.
      const shown = this.mergeabilityDisplayCard(card);
      if (shown.kind === "CONFLICTING" && card.kind === "REQUESTED_AWAITING_CI")
        cardSubject(card, "merge_conflict").conflictingCard = shown;
    }
    const results: PullRequestNoticeSubject[] = [];
    for (const subject of subjects.values()) {
      if (
        only !== undefined &&
        (subject.repositoryId !== only.repositoryId ||
          subject.pullRequestNumber !== only.pullRequestNumber ||
          subject.kind !== only.kind)
      )
        continue;
      const repository = this.database.sqlite
        .query<
          {
            owner: string;
            name: string;
            enabled: number;
            listed: number;
            pr_notices: number;
            require_passed_ci: number;
            review_config_id: string | null;
            policy_digest: string | null;
          },
          [string]
        >(
          "SELECT owner, name, enabled, listed, pr_notices, require_passed_ci, review_config_id, policy_digest FROM repositories WHERE id = ?",
        )
        .get(subject.repositoryId);
      if (!repository) continue;
      // A possibly-posted notice remains visible for marker reconciliation;
      // all other paused subjects are held without treating pause as an ending.
      if (this.getRepository(subject.repositoryId)?.managed === false && subject.notice?.state !== "POSTING") continue;
      const cursor = this.captureCiObservationCursor(subject.repositoryId, subject.pullRequestNumber);
      const latest =
        cursor === null
          ? null
          : this.database.sqlite
              .query<
                {
                  id: string;
                  head_sha: string;
                  status: CiStatus;
                  running: number;
                  ci_approval_waiting: number;
                  observed_at: string;
                  failed_checks_json: string | null;
                  review_config_id: string | null;
                  policy_digest: string | null;
                },
                [string]
              >(
                "SELECT id, head_sha, status, running, ci_approval_waiting, observed_at, failed_checks_json, review_config_id, policy_digest FROM ci_snapshots WHERE id = ?",
              )
              .get(cursor);
      // The row keeps its head when the request is cleared, so it still names the head last asked for.
      const requested = this.database.sqlite
        .query<{ head_sha: string; cleared_at: string | null }, [string, number]>(
          "SELECT head_sha, cleared_at FROM review_requests WHERE repository_id = ? AND pull_request_number = ?",
        )
        .get(subject.repositoryId, subject.pullRequestNumber);
      const request = requested && requested.cleared_at === null ? requested : null;
      const switchedOn =
        repository.enabled === 1 &&
        repository.listed === 1 &&
        repository.pr_notices === 1 &&
        repository.require_passed_ci === 1;
      const checks = latest ? parseFailedCheckNames(latest.failed_checks_json) : undefined;
      // A review asked for by hand runs whatever CI says. While one is queued or running for
      // the request's head, "the requested review waits" is not said, whichever card shows.
      const handReview =
        request !== null &&
        this.database.sqlite
          .query<{ id: string }, [string, number, string]>(
            "SELECT id FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND lower(head_sha) = lower(?) AND request_authority = 'manual' AND state IN ('QUEUED', 'RUNNING') LIMIT 1",
          )
          .get(subject.repositoryId, subject.pullRequestNumber, request.head_sha) !== null;
      const failing =
        switchedOn &&
        latest &&
        request &&
        !handReview &&
        checks !== undefined &&
        subject.failingCardHead !== undefined &&
        subject.failingCardHead.toLowerCase() === request.head_sha.toLowerCase() &&
        latest.head_sha.toLowerCase() === request.head_sha.toLowerCase() &&
        latest.status === "FAILED" &&
        latest.running === 0
          ? {
              kind: "ci_failed" as const,
              headSha: latest.head_sha.toLowerCase(),
              snapshotId: latest.id,
              observedAt: latest.observed_at,
              checks,
            }
          : undefined;
      const conflict = subject.conflictingCard;
      const display =
        subject.kind === "merge_conflict"
          ? this.readMergeabilityDisplay(subject.repositoryId, subject.pullRequestNumber)
          : null;
      // GitHub runs no pull request workflows while the conflict lasts, so the comment is due
      // only when one read saw both: the conflict, and no check at all on the head. The display
      // row says so. A row a read of the pull request alone committed does not, and neither
      // does one whose read found any check, whatever its state. The latest snapshot must
      // still agree: a later read that found checks, or workflows waiting for a maintainer's
      // approval, says otherwise. And the read belongs to the pass that writes: a row can
      // outlive the pass that committed it, and no pass has to read a waiting head again.
      const conflicting =
        switchedOn &&
        request &&
        !handReview &&
        conflict !== undefined &&
        conflict.headSha.toLowerCase() === request.head_sha.toLowerCase() &&
        display?.no_checks === 1 &&
        (conflictReadSince === undefined || conflict.mergeabilityObservedAt >= conflictReadSince) &&
        latest &&
        latest.head_sha.toLowerCase() === request.head_sha.toLowerCase() &&
        latest.status === "PENDING" &&
        latest.running === 0 &&
        latest.ci_approval_waiting === 0
          ? {
              kind: "merge_conflict" as const,
              headSha: request.head_sha.toLowerCase(),
              baseSha: conflict.baseSha,
              observedAt: conflict.mergeabilityObservedAt,
            }
          : undefined;
      // The card that starts a subject is of its kind, so at most one of the two is set.
      const due = failing ?? conflicting;
      if (!subject.notice && !due) continue;
      if (
        !subject.notice &&
        due &&
        this.pullRequestNoticeReported(subject.repositoryId, subject.pullRequestNumber, due)
      )
        continue;
      // The gates `failing` gets from its card: the head last asked for, under the current review policy.
      const passed =
        latest &&
        latest.status === "PASSED" &&
        latest.running === 0 &&
        requested &&
        latest.head_sha.toLowerCase() === requested.head_sha.toLowerCase() &&
        repository.review_config_id !== null &&
        latest.review_config_id === repository.review_config_id &&
        latest.policy_digest === repository.policy_digest;
      const job = passed
        ? this.database.sqlite
            .query<{ state: JobState }, [string, number, string, string, string | null]>(
              `SELECT state FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND lower(head_sha) = lower(?)
                  AND review_config_id = ? AND policy_digest IS ? ORDER BY rowid DESC LIMIT 1`,
            )
            .get(
              subject.repositoryId,
              subject.pullRequestNumber,
              latest.head_sha,
              latest.review_config_id!,
              latest.policy_digest,
            )
        : null;
      const review =
        job?.state === "QUEUED"
          ? ("queued" as const)
          : job?.state === "RUNNING"
            ? ("running" as const)
            : job?.state === "COMPLETED"
              ? ("done" as const)
              : undefined;
      // A review that failed or was cancelled still means CI passed: the notice says so and names no state.
      const fixed =
        latest && job
          ? {
              kind: "fixed" as const,
              headSha: latest.head_sha.toLowerCase(),
              snapshotId: latest.id,
              observedAt: latest.observed_at,
              ...(review === undefined ? {} : { review }),
            }
          : undefined;
      // Only an explicit MERGEABLE read of the head last asked for counts, and only for as long
      // as the dashboard would count a conflict read at the same time. An invalidation clears
      // the row's head and time and leaves the flag, so the head is what proves a commit.
      const mergeable =
        display &&
        requested &&
        display.mergeable === 1 &&
        display.observed_at !== null &&
        mergeabilityDisplayCurrent(display, Date.now()) &&
        display.head_sha === requested.head_sha.toLowerCase()
          ? { kind: "mergeable" as const, headSha: display.head_sha, observedAt: display.observed_at }
          : undefined;
      const ending = !switchedOn
        ? ("repository" as const)
        : !request ||
            latest?.status === "CANCELLED" ||
            this.activeOperatorStopForHead(subject.repositoryId, subject.pullRequestNumber, request.head_sha) !==
              undefined
          ? ("pull_request" as const)
          : undefined;
      results.push({
        repositoryId: subject.repositoryId,
        owner: repository.owner,
        name: repository.name,
        pullRequestNumber: subject.pullRequestNumber,
        kind: subject.kind,
        ...(subject.notice === undefined ? {} : { notice: subject.notice }),
        ...(failing === undefined ? {} : { failing }),
        ...(conflicting === undefined ? {} : { conflicting }),
        ...(fixed === undefined ? {} : { fixed }),
        ...(mergeable === undefined ? {} : { mergeable }),
        ...(ending === undefined ? {} : { ending }),
      });
    }
    return results;
  }

  /**
   * A closed notice whose last entry already reports this failure of the head, or this
   * conflict of the head with the base, keeps it from being posted again (a deleted or refused
   * comment stays deleted). A notice that never got to GitHub does not count: one that stopped
   * being due, or one closed before its first POST was reserved (no publisher recorded).
   */
  private pullRequestNoticeReported(
    repositoryId: string,
    pullRequestNumber: number,
    entry: Extract<PullRequestNoticeEntry, { kind: PullRequestNoticeKind }>,
  ): boolean {
    const newest = this.database.sqlite
      .query<
        { entries_json: string; closed_reason: string | null; publisher_user_id: string | null },
        [string, number, string]
      >(
        "SELECT entries_json, closed_reason, publisher_user_id FROM pull_request_notices_v1 WHERE repository_id = ? AND pull_request_number = ? AND kind = ? ORDER BY rowid DESC LIMIT 1",
      )
      .get(repositoryId, pullRequestNumber, entry.kind);
    if (!newest || newest.closed_reason === "not_due" || newest.publisher_user_id === null) return false;
    const last = (JSON.parse(newest.entries_json) as PullRequestNoticeEntry[]).at(-1);
    const baseOf = (reported: PullRequestNoticeEntry) =>
      reported.kind === "merge_conflict" ? reported.baseSha : undefined;
    return last?.kind === entry.kind && last.headSha === entry.headSha && baseOf(last) === baseOf(entry);
  }

  /**
   * What `decide` makes of the notice's pull request as committed state is now, judged as a
   * notice of its own kind. A reservation calls it inside its own transaction, so no write is
   * reserved for a reason that a change since the pass read its subjects has already taken away.
   */
  private decidePullRequestNoticeEntries(
    notice: PullRequestNotice,
    decide: PullRequestNoticeDecision,
    conflictReadSince: string | undefined,
  ): readonly PullRequestNoticeEntry[] | undefined {
    const [subject] = this.derivePullRequestNoticeSubjects(notice, conflictReadSince);
    return subject === undefined ? undefined : decide(subject);
  }

  private pullRequestNotice(id: string): PullRequestNotice | undefined {
    const row = this.database.sqlite
      .query<PullRequestNoticeRow, [string]>(`${PULL_REQUEST_NOTICE_SELECT} WHERE notices.id = ?`)
      .get(id);
    return row === null ? undefined : mapPullRequestNotice(row);
  }

  /**
   * Records a notice that is due but not yet sent, of the kind of its first entry; undefined
   * when the pull request already has an open one of that kind. Nothing reaches GitHub from
   * here: the POST is reserved separately.
   */
  createPullRequestNotice(
    repositoryId: string,
    pullRequestNumber: number,
    entry: Extract<PullRequestNoticeEntry, { kind: PullRequestNoticeKind }>,
  ): PullRequestNotice | undefined {
    return this.database.transaction(() => {
      if (this.getRepository(repositoryId)?.managed === false) return undefined;
      const id = randomUUID();
      const timestamp = now();
      const inserted = this.database.sqlite
        .query(
          `INSERT INTO pull_request_notices_v1 (id, repository_id, pull_request_number, kind, state, entries_json, created_at, updated_at)
          VALUES (?, ?, ?, ?, 'PENDING', ?, ?, ?) ON CONFLICT DO NOTHING`,
        )
        .run(id, repositoryId, pullRequestNumber, entry.kind, JSON.stringify([entry]), timestamp, timestamp);
      return inserted.changes === 1 ? this.pullRequestNotice(id) : undefined;
    });
  }

  /**
   * Marks a notice POSTING just before its POST, with the entries `decide` returns for the
   * pull request's state in this transaction; undefined, and nothing stored, when it returns
   * none. A crash after this leaves the row for marker adoption.
   */
  beginPullRequestNoticePost(
    id: string,
    publisherUserId: string,
    decide: PullRequestNoticeDecision,
    conflictReadSince?: string,
  ): PullRequestNotice | undefined {
    return this.database.transaction(() => {
      const notice = this.pullRequestNotice(id);
      if (!notice || (notice.state !== "PENDING" && notice.state !== "POSTING")) return undefined;
      if (this.getRepository(notice.repositoryId)?.managed === false) return undefined;
      const entries = this.decidePullRequestNoticeEntries(notice, decide, conflictReadSince);
      if (entries === undefined) return undefined;
      this.database.sqlite
        .query(
          "UPDATE pull_request_notices_v1 SET state = 'POSTING', publisher_user_id = ?, entries_json = ?, updated_at = ? WHERE id = ?",
        )
        .run(publisherUserId, JSON.stringify(entries), now(), id);
      return this.pullRequestNotice(id);
    });
  }

  /** The POSTed or adopted comment now carries the notice. */
  activatePullRequestNotice(id: string, commentId: number, bodyDigest: string): boolean {
    return (
      this.database.sqlite
        .query(
          "UPDATE pull_request_notices_v1 SET state = 'ACTIVE', comment_id = ?, applied_body_digest = ?, updated_at = ? WHERE id = ? AND state = 'POSTING'",
        )
        .run(commentId, bodyDigest, now(), id).changes === 1
    );
  }

  /** Stores the entries a PATCH is about to apply, chosen as `beginPullRequestNoticePost` chooses them. */
  beginPullRequestNoticePatch(
    id: string,
    decide: PullRequestNoticeDecision,
    conflictReadSince?: string,
  ): PullRequestNotice | undefined {
    return this.database.transaction(() => {
      const notice = this.pullRequestNotice(id);
      if (!notice || notice.state !== "ACTIVE") return undefined;
      if (this.getRepository(notice.repositoryId)?.managed === false) return undefined;
      const entries = this.decidePullRequestNoticeEntries(notice, decide, conflictReadSince);
      if (entries === undefined) return undefined;
      this.database.sqlite
        .query("UPDATE pull_request_notices_v1 SET entries_json = ?, updated_at = ? WHERE id = ?")
        .run(JSON.stringify(entries), now(), id);
      return this.pullRequestNotice(id);
    });
  }

  /** Records the applied body; a notice whose last entry says Fixed is resolved. */
  completePullRequestNoticePatch(id: string, bodyDigest: string): boolean {
    return this.database.transaction(() => {
      const notice = this.pullRequestNotice(id);
      if (!notice || notice.state !== "ACTIVE") return false;
      const last = notice.entries.at(-1)?.kind;
      const resolved = last === "fixed" || last === "mergeable";
      const timestamp = now();
      this.database.sqlite
        .query(
          "UPDATE pull_request_notices_v1 SET state = ?, applied_body_digest = ?, closed_reason = ?, closed_at = ?, updated_at = ? WHERE id = ?",
        )
        .run(
          resolved ? "RESOLVED" : "ACTIVE",
          bodyDigest,
          resolved ? "fixed" : null,
          resolved ? timestamp : null,
          timestamp,
          id,
        );
      return true;
    });
  }

  /** Stops tracking a notice; its comment, if any, stays as it is. */
  abandonPullRequestNotice(id: string, reason: string): void {
    const timestamp = now();
    this.database.sqlite
      .query(
        "UPDATE pull_request_notices_v1 SET state = 'ABANDONED', closed_reason = ?, closed_at = ?, updated_at = ? WHERE id = ? AND state IN ('PENDING','POSTING','ACTIVE') AND EXISTS (SELECT 1 FROM repositories WHERE repositories.id = pull_request_notices_v1.repository_id AND repositories.managed = 1)",
      )
      .run(reason, timestamp, timestamp, id);
  }

  /** Record only fixed controller-authored codes against the exact run, once. */
  recordRemoteAttemptFirstFailure(jobId: string, runId: string, phase: unknown, reason: unknown): boolean {
    const stage =
      typeof phase === "string" && (REMOTE_FAILURE_STAGES as readonly string[]).includes(phase) ? phase : "unknown";
    const safeReason =
      typeof reason === "string" && (REMOTE_FAILURE_REASONS as readonly string[]).includes(reason)
        ? reason
        : "other_failure";
    return (
      this.database.sqlite
        .query(`INSERT INTO remote_attempt_first_failures (run_id, stage, reason, recorded_at)
      SELECT runs.id, ?, ?, ? FROM review_runs runs
      JOIN compute_environment_reservations reservation ON reservation.claim_token = runs.id AND reservation.job_id = runs.job_id
      JOIN review_jobs job ON job.id = runs.job_id AND job.claim_token = runs.id
        AND job.state = 'RUNNING' AND runs.state = 'RUNNING'
        AND job.evidence_epoch IS runs.evidence_epoch AND job.request_epoch IS runs.request_epoch
        AND job.ci_fingerprint IS runs.ci_fingerprint
      WHERE runs.id = ? AND runs.job_id = ? AND reservation.environment_id <> 'local'
        AND NOT EXISTS (SELECT 1 FROM remote_attempt_first_failures WHERE run_id = runs.id)`)
        .run(stage, safeReason, now(), runId, jobId).changes === 1
    );
  }

  /** Actual durable attempts, independent of controller sessions and mutable review snapshots. */
  dashboardReviewExecutions(): readonly DashboardReviewExecution[] {
    return this.database.sqlite
      .query<DashboardReviewExecutionRow, [string]>(`${DASHBOARD_EXECUTION_SELECT}
      FROM review_runs AS runs
      ${DASHBOARD_EXECUTION_JOINS}
      ORDER BY CASE runs.state WHEN 'RUNNING' THEN 0 ELSE 1 END,
        runs.started_at DESC, runs.job_id, runs.attempt DESC
      LIMIT ${DASHBOARD_JOB_LIMIT}`)
      .all(now())
      .map(dashboardExecution);
  }

  /**
   * Dashboard Reviews history over the whole selected period: a fresh query or
   * adjacent page in a fixed window, or the current state of a displayed page.
   * Throws `DashboardHistoryError` for invalid, expired or changed requests.
   */
  dashboardReviewExecutionHistory(request: DashboardHistoryRequest): DashboardHistoryPage | DashboardHistoryPoll {
    return this.executionHistory.read(request);
  }

  /** The public projection of exact attempts, in key order; keys without a run are omitted. */
  private dashboardReviewExecutionsByKey(keys: readonly DashboardExecutionKey[]): readonly DashboardReviewExecution[] {
    if (keys.length === 0) return [];
    // The requested keys drive the join, each through UNIQUE(job_id, attempt).
    return this.database.sqlite
      .query<DashboardReviewExecutionRow, [string, string]>(`WITH requested AS (
        SELECT CAST(key AS INTEGER) AS position, json_extract(value, '$[0]') AS job_id,
          json_extract(value, '$[1]') AS attempt
        FROM json_each(?)
      )
      ${DASHBOARD_EXECUTION_SELECT}
      FROM requested
      CROSS JOIN review_runs AS runs ON runs.job_id = requested.job_id AND runs.attempt = requested.attempt
      ${DASHBOARD_EXECUTION_JOINS}
      ORDER BY requested.position`)
      .all(JSON.stringify(keys.map((key) => [key.jobId, key.attempt])), now())
      .map(dashboardExecution);
  }

  /**
   * A deliberately bounded, read-only dashboard projection. It excludes claim
   * tokens and controller internals so status cannot expose execution authority.
   */
  dashboardStatus(): DashboardStatus {
    const sqlite = this.database.sqlite;
    const read = (): DashboardStatus => ({
      ...this.readDashboardStatus(true),
      reviewActivity: this.dashboardReviewActivity(),
    });
    // Keep both projections on the same snapshot without taking the WAL writer lock.
    return sqlite.inTransaction ? read() : sqlite.transaction(read).deferred();
  }

  private dashboardReviewActivity(): DashboardReviewActivity {
    // A job becomes RUNNING on claim, before compute starts. Count only an exact
    // live attempt with a confirmed start on its original placement, classified
    // by today's enabled flag (not the configuration revision at admission).
    const rows = this.database.sqlite
      .query<
        {
          activity: "running" | "starting" | "unresolved" | "finishing" | "publicationRecovery" | "unplaced";
          environment_id: string | null;
          label: string | null;
          enabled: number | null;
          count: number;
        },
        [string]
      >(`WITH live_claims AS (
        SELECT jobs.id AS job_id, runs.id AS claim_token, runs.phase
        FROM review_jobs AS jobs
        JOIN review_runs AS runs ON runs.id = jobs.claim_token AND runs.job_id = jobs.id
          AND runs.state = 'RUNNING' AND runs.evidence_epoch IS jobs.evidence_epoch
          AND runs.request_epoch IS jobs.request_epoch AND runs.ci_fingerprint IS jobs.ci_fingerprint
        WHERE jobs.state = 'RUNNING' AND jobs.lease_expires_at > ?
      ), work AS (
        SELECT reservations.environment_id, CASE
          WHEN reservations.state = 'RESULT_ACCEPTED' THEN 'finishing'
          WHEN reservations.state IN ('CANCELLING','UNRESOLVED') OR live.claim_token IS NULL THEN 'unresolved'
          WHEN reservations.state IN ('RESERVED','DISPATCHING') THEN 'starting'
          WHEN reservations.state = 'RUNNING' AND reservations.started_at IS NOT NULL THEN CASE
            WHEN reservations.accepted_at IS NOT NULL OR EXISTS (
              SELECT 1 FROM compute_negative_result_receipts AS receipt
              WHERE receipt.claim_token = reservations.claim_token AND receipt.job_id = reservations.job_id
            ) THEN 'finishing' ELSE 'running' END
          ELSE 'unresolved' END AS activity
        FROM compute_environment_reservations AS reservations
        LEFT JOIN live_claims AS live ON live.claim_token = reservations.claim_token AND live.job_id = reservations.job_id
        WHERE reservations.state <> 'RELEASED' AND (reservations.state <> 'RESERVED' OR live.claim_token IS NOT NULL)
        UNION ALL
        SELECT NULL, CASE
          WHEN live.phase = 'publication_recovery' THEN 'publicationRecovery'
          WHEN reservations.started_at IS NOT NULL THEN 'finishing'
          ELSE 'unplaced' END
        FROM live_claims AS live
        LEFT JOIN compute_environment_reservations AS reservations
          ON reservations.claim_token = live.claim_token AND reservations.job_id = live.job_id
        WHERE reservations.claim_token IS NULL OR reservations.state = 'RELEASED'
      )
      SELECT work.activity, environments.id AS environment_id, environments.label, environments.enabled, count(*) AS count
      FROM work
      LEFT JOIN compute_environments AS environments ON environments.id = work.environment_id AND work.activity = 'running'
      GROUP BY work.activity, environments.id
      ORDER BY environments.label, environments.id`)
      .all(now());
    let runningOnEnabled = 0;
    const runningOnDisabled: DashboardReviewActivity["runningOnDisabled"][number][] = [];
    const other = { starting: 0, unresolved: 0, finishing: 0, publicationRecovery: 0, unplaced: 0 };
    for (const row of rows) {
      if (row.activity !== "running") other[row.activity] = row.count;
      else if (row.enabled === 1) runningOnEnabled += row.count;
      else if (row.environment_id !== null && row.label !== null)
        runningOnDisabled.push({ environmentId: row.environment_id, label: row.label, count: row.count });
    }
    return { runningOnEnabled, runningOnDisabled, ...other };
  }

  /**
   * `everyRequest` reads every open request, not only the page of them the dashboard shows:
   * a notice is decided from a request's card, and must not depend on which requests fit on
   * that page. The review history each card is built from stays bounded as it is.
   */
  private readDashboardStatus(
    includeMergeability: boolean,
    everyRequest = false,
    inspectCompletion?: CompletionInspection,
  ): Omit<DashboardStatus, "reviewActivity"> {
    // SQLite reads a negative LIMIT as no limit.
    const requestLimit = everyRequest ? -1 : DASHBOARD_JOB_LIMIT;
    const rows = this.database.sqlite
      .query<
        DashboardJobRow,
        []
      >(`SELECT review_jobs.id, review_jobs.repository_id, review_jobs.pull_request_number, repositories.owner, repositories.name, repositories.github_host, review_jobs.head_sha, review_jobs.base_sha, review_jobs.state, review_jobs.priority, review_jobs.requested_at, review_jobs.started_at, review_jobs.finished_at, review_jobs.error, review_jobs.completion_code, review_jobs.retry_not_before,
      ${publicCheckoutPolicyBlockedJobSql("review_jobs")} AS checkout_policy_blocked,
      (SELECT CASE WHEN actions.state = 'CONFIRMED' THEN 'COMPLETED' WHEN actions.state IN ('POST_FENCED','AMBIGUOUS') THEN 'AMBIGUOUS' WHEN actions.state = 'RECONCILING' THEN 'RECONCILING' WHEN intents.state = 'DEFERRED' THEN 'DEFERRED' ELSE 'PENDING' END FROM action_reservations actions JOIN review_publication_intents intents ON intents.id = actions.publication_intent_id WHERE actions.owner_job_id = review_jobs.id AND actions.owner_job_epoch IS review_jobs.evidence_epoch ORDER BY actions.updated_at DESC LIMIT 1) AS publication_state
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
      ${publicCheckoutPolicyBlockedJobSql("review_jobs")} AS checkout_policy_blocked,
      (SELECT CASE WHEN actions.state = 'CONFIRMED' THEN 'COMPLETED' WHEN actions.state IN ('POST_FENCED','AMBIGUOUS') THEN 'AMBIGUOUS' WHEN actions.state = 'RECONCILING' THEN 'RECONCILING' WHEN intents.state = 'DEFERRED' THEN 'DEFERRED' ELSE 'PENDING' END FROM action_reservations actions JOIN review_publication_intents intents ON intents.id = actions.publication_intent_id WHERE actions.owner_job_id = review_jobs.id AND actions.owner_job_epoch IS review_jobs.evidence_epoch ORDER BY actions.updated_at DESC LIMIT 1) AS publication_state
      FROM review_jobs JOIN repositories ON repositories.id = review_jobs.repository_id
      WHERE review_jobs.state IN ('FAILED', 'CANCELLED')
      AND (review_jobs.state = 'FAILED' OR ${publicCheckoutPolicyBlockedJobSql("review_jobs")} OR review_jobs.completion_code IN ${INACTIVE_JOB_CODES_SQL} OR (review_jobs.state = 'CANCELLED' AND (review_jobs.error IN ('cancelled_by_dashboard', 'cancelled_by_chat') OR (review_jobs.error = ? AND review_jobs.completion_code IS NULL))))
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
          AND (snapshot.status IN ('MERGED', 'RESOLVED') OR (snapshot.status = 'STALE'
            AND (NOT ${publicCheckoutPolicyBlockedJobSql("review_jobs")}
              OR snapshot.stale_reason IN ('closed', 'merged', 'merged_with_fix')
              OR lower(snapshot.head_sha) <> lower(review_jobs.head_sha))))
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
    const jobListStops = readActiveOperatorStops(this.database);
    const mapDashboardJob = (row: DashboardJobRow, cancellable: boolean) => ({
      id: row.id,
      repositoryId: row.repository_id,
      pullRequestNumber: row.pull_request_number,
      pullRequestUrl: `https://${row.github_host ?? "github.com"}/${row.owner}/${row.name}/pull/${row.pull_request_number}`,
      headSha: row.head_sha,
      baseSha: row.base_sha,
      state: row.checkout_policy_blocked === 1 ? ("BLOCKED" as const) : row.state,
      priority: row.priority,
      requestedAt: row.requested_at,
      ...(row.started_at === null ? {} : { startedAt: row.started_at }),
      ...(row.finished_at === null ? {} : { finishedAt: row.finished_at }),
      ...(row.checkout_policy_blocked === 1 || row.error === null
        ? {}
        : { error: row.error.slice(0, TERMINAL_ERROR_LIMIT) }),
      ...(row.checkout_policy_blocked === 1
        ? { completionCode: "checkout_policy_blocked" }
        : row.completion_code === null
          ? {}
          : { completionCode: row.completion_code }),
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
      ${publicCheckoutPolicyBlockedJobSql("review_jobs")} AS checkout_policy_blocked,
      (SELECT CASE WHEN actions.state = 'CONFIRMED' THEN 'COMPLETED' WHEN actions.state IN ('POST_FENCED','AMBIGUOUS') THEN 'AMBIGUOUS' WHEN actions.state = 'RECONCILING' THEN 'RECONCILING' WHEN intents.state = 'DEFERRED' THEN 'DEFERRED' ELSE 'PENDING' END FROM action_reservations actions JOIN review_publication_intents intents ON intents.id = actions.publication_intent_id WHERE actions.owner_job_id = review_jobs.id AND actions.owner_job_epoch IS review_jobs.evidence_epoch ORDER BY actions.updated_at DESC LIMIT 1) AS publication_state
      FROM review_jobs JOIN repositories ON repositories.id = review_jobs.repository_id
      JOIN review_requests ON review_requests.repository_id = review_jobs.repository_id AND review_requests.pull_request_number = review_jobs.pull_request_number AND review_requests.head_sha = review_jobs.head_sha
      WHERE review_requests.cleared_at IS NULL AND review_jobs.state IN ('FAILED', 'CANCELLED')
      AND (review_jobs.state = 'FAILED' OR ${publicCheckoutPolicyBlockedJobSql("review_jobs")} OR review_jobs.completion_code IN ${INACTIVE_JOB_CODES_SQL} OR (review_jobs.state = 'CANCELLED' AND (review_jobs.error IN ('cancelled_by_dashboard', 'cancelled_by_chat') OR (review_jobs.error = ? AND review_jobs.completion_code IS NULL))))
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
      AND repositories.require_passed_ci = 1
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
      current.status = 'RESOLVED' AND EXISTS (
        SELECT 1 FROM completed_review_card_dismissals AS dismissed
        WHERE dismissed.repository_id = current.repository_id
          AND dismissed.pull_request_number = current.pull_request_number
          AND dismissed.head_sha = current.head_sha
          AND dismissed.submitted_at = current.submitted_at
          AND NOT EXISTS (
            SELECT 1 FROM review_requests AS newer_request
            WHERE newer_request.repository_id = dismissed.repository_id
              AND newer_request.pull_request_number = dismissed.pull_request_number
              AND CASE
                WHEN newer_request.request_epoch GLOB '1970-01-01T00:00:00.[0-9][0-9][0-9][0-9]*Z'
                  OR dismissed.request_epoch GLOB '1970-01-01T00:00:00.[0-9][0-9][0-9][0-9]*Z'
                THEN COALESCE(newer_request.request_epoch, newer_request.requested_at, newer_request.observed_at) <> dismissed.request_epoch
                ELSE julianday(COALESCE(newer_request.request_epoch, newer_request.requested_at, newer_request.observed_at)) > julianday(dismissed.request_epoch)
              END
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
      WHERE requests.cleared_at IS NULL
      -- Discovery skips a repository switched off or removed, so its request rows are no longer
      -- kept current: they show again when it is switched on. A head with live work keeps its row.
      AND ((repositories.enabled = 1 AND repositories.listed = 1) OR EXISTS (
        SELECT 1 FROM review_jobs AS live WHERE live.repository_id = requests.repository_id
          AND live.pull_request_number = requests.pull_request_number AND lower(live.head_sha) = lower(requests.head_sha)
          AND live.state IN ('QUEUED','RUNNING')
      ))
      ORDER BY requests.observed_at DESC, requests.repository_id, requests.pull_request_number
      LIMIT ${requestLimit}`)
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
      AND ${terminalObservationHolds("current")}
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
      includeMergeability,
      inspectCompletion,
    );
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
    };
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

  /**
   * Dashboard cancellation is job-led: the durable job becomes terminal and its
   * claim is revoked, which the review worker's heartbeat turns into an abort.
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
    // Callers pass a fixed completion code: a dashboard or chat stop, a closed pull request or a removed request.
    const code = terminalError(reason);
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
          AND NOT EXISTS (SELECT 1 FROM action_reservations actions WHERE actions.owner_job_id = review_jobs.id AND actions.owner_job_epoch IS review_jobs.evidence_epoch AND actions.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED','ABSENT')) RETURNING id`)
        .all(timestamp, code, code, jobId);
      if (updated.length !== 1) return { outcome: "terminal" };
      const detail = canonicalizeJson({ phase: "admission", code, reason: code });
      this.database.sqlite
        .query(
          "UPDATE review_runs SET state = 'CANCELLED', finished_at = ?, error = ?, detail_json = ?, outcome_kind = ?, outcome_code = ?, phase = ? WHERE job_id = ? AND state = 'RUNNING'",
        )
        .run(
          timestamp,
          code,
          detail,
          code === "request_not_active" ? "review_request_removed" : "claim_cancelled",
          code,
          "admission",
          jobId,
        );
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
      this.releaseUndispatchedComputeReservations(timestamp);
      return { outcome: "cancelled", jobId };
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

  captureCiObservationCursor(repositoryId: string, pullRequestNumber: number): string | null {
    return (
      this.database.sqlite
        .query<{ id: string }, [string, number]>(
          "SELECT id FROM ci_snapshots WHERE repository_id = ? AND pull_request_number = ? ORDER BY rowid DESC LIMIT 1",
        )
        .get(repositoryId, pullRequestNumber)?.id ?? null
    );
  }

  /**
   * Durable CAS cursor for an edited description observation. PR-only reads do
   * not write CI snapshots, so the cursor also binds the live request row, the
   * latest review job and the latest description snapshot.
   */
  captureReviewObservationCursor(repositoryId: string, pullRequestNumber: number): string {
    const request = this.database.sqlite
      .query<Record<string, unknown>, [string, number]>(
        "SELECT request_epoch, requested_at, observed_at, head_sha, source, request_authority, auto_self_review_user_id, auto_self_review_host, cleared_at, cleared_reason FROM review_requests WHERE repository_id = ? AND pull_request_number = ?",
      )
      .get(repositoryId, pullRequestNumber);
    const job = this.database.sqlite
      .query<Record<string, unknown>, [string, number]>(
        "SELECT id, review_config_id, state, head_sha, base_sha, request_epoch, ci_fingerprint, policy_digest, observed_description_digest, projection_digest, request_authority, completion_code FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? ORDER BY requested_at DESC, rowid DESC LIMIT 1",
      )
      .get(repositoryId, pullRequestNumber);
    const description = this.database.sqlite
      .query<Record<string, unknown>, [string, number]>(
        "SELECT head_sha, base_sha, observed_description_digest, projection_digest, observed_at FROM review_description_snapshots WHERE repository_id = ? AND pull_request_number = ? ORDER BY observed_at DESC, rowid DESC LIMIT 1",
      )
      .get(repositoryId, pullRequestNumber);
    return sha256Hex(
      canonicalizeJson({
        ciSnapshotCursor: this.captureCiObservationCursor(repositoryId, pullRequestNumber),
        request: request ?? null,
        job: job ?? null,
        description: description ?? null,
      } as unknown as JsonValue),
    );
  }

  recordCiSnapshotIfCurrent(
    input: Pick<
      CiObservationAdmissionInput,
      | "repositoryId"
      | "pullRequestNumber"
      | "headSha"
      | "status"
      | "sourceUrl"
      | "running"
      | "ciApprovalWaiting"
      | "failedCheckNames"
      | "authorizationFingerprint"
      | "observationPolicy"
      | "ciSnapshotCursor"
      | "ciEvaluatorVersion"
      | "rollupState"
      | "ciPolicyResult"
      | "ciActivity"
    >,
  ): string | undefined {
    return this.database.transaction(() => {
      if (
        input.ciSnapshotCursor !== undefined &&
        this.captureCiObservationCursor(input.repositoryId, input.pullRequestNumber) !== input.ciSnapshotCursor
      )
        return undefined;
      return this.recordCiSnapshot(
        input.repositoryId,
        input.pullRequestNumber,
        input.headSha,
        input.status,
        input.sourceUrl,
        input.running === true,
        input.authorizationFingerprint,
        input.observationPolicy,
        input.ciApprovalWaiting === true,
        input.failedCheckNames,
        extractCiProofInput(input),
      );
    });
  }

  captureQueuedCiRefreshAuthority(
    input: Omit<QueuedCiRefreshAuthority, "snapshotId">,
  ): QueuedCiRefreshAuthority | undefined {
    // Match the claim's PR-wide compatible snapshot selection before checking
    // exact-head, fully bound passing authority. Unbound/new-head observations
    // must not expose an older PASS, even when that PASS matches the input.
    const snapshot = this.database.sqlite
      .query<{ id: string }, [number, string, string, string, string, number, string]>(`SELECT latest_ci.id
        FROM repositories
        JOIN ci_snapshots AS latest_ci ON latest_ci.rowid = (
          SELECT MAX(current.rowid) FROM ci_snapshots AS current
          WHERE current.repository_id = repositories.id
            AND current.pull_request_number = ?
            AND (repositories.review_config_id IS NULL OR current.review_config_id IS NULL OR current.review_config_id = repositories.review_config_id)
            AND (repositories.policy_digest IS NULL OR current.policy_digest IS NULL OR current.policy_digest = repositories.policy_digest)
        )
        WHERE repositories.id = ?
          AND repositories.review_config_id = ? AND repositories.policy_digest = ?
          AND repositories.require_passed_ci = 1
          AND lower(latest_ci.head_sha) = lower(?)
          AND latest_ci.review_config_id = repositories.review_config_id
          AND latest_ci.policy_digest = repositories.policy_digest
          AND latest_ci.status = 'PASSED' AND latest_ci.running = 0
          AND latest_ci.ci_evaluator_version = 1
          AND latest_ci.rollup_state = 'SUCCESS'
          AND latest_ci.ci_policy_result = 'SATISFIED'
          AND EXISTS (
            SELECT 1 FROM review_jobs
            WHERE review_jobs.repository_id = repositories.id
              AND review_jobs.pull_request_number = ?
              AND lower(review_jobs.head_sha) = lower(?)
              AND review_jobs.review_config_id = repositories.review_config_id
              AND review_jobs.policy_digest = repositories.policy_digest
              AND review_jobs.state = 'QUEUED'
              AND review_jobs.request_authority IN ('assignment', 'auto_self')
          )`)
      .get(
        input.pullRequestNumber,
        input.repositoryId,
        input.reviewConfigId,
        input.policyDigest,
        input.headSha,
        input.pullRequestNumber,
        input.headSha,
      );
    return snapshot == null ? undefined : { ...input, snapshotId: snapshot.id };
  }

  fenceUnresolvedQueuedCiRefresh(expected: QueuedCiRefreshAuthority): boolean {
    return this.database.transaction(() => {
      const current = this.captureQueuedCiRefreshAuthority(expected);
      if (current === undefined || current.snapshotId !== expected.snapshotId) return false;
      // Only withdraw this queued claim's stale CI authority. Running reviews,
      // their publication/custody, and all scheduling state remain untouched.
      this.recordCiSnapshot(
        expected.repositoryId,
        expected.pullRequestNumber,
        expected.headSha,
        "PENDING",
        undefined,
        false,
        undefined,
        expected,
      );
      return true;
    });
  }

  recordCiSnapshot(
    repositoryId: string,
    pullRequestNumber: number,
    headSha: string,
    status: CiStatus,
    sourceUrl?: string,
    running = false,
    authorizationFingerprint?: string,
    observationPolicy?: {
      readonly reviewConfigId?: string;
      readonly policyDigest?: string;
      readonly displayCiObservedAt?: string;
      readonly displayCiLifetimeMs?: number;
    } & Partial<CiProofFields>,
    ciApprovalWaiting = false,
    failedCheckNames?: readonly string[],
    ciProof?: Partial<CiProofFields>,
  ): string {
    const proof = normalizeCiProof(mergeCiProofInputs(observationPolicy, ciProof));
    const id = randomUUID();
    this.database.sqlite
      .query(
        "INSERT INTO ci_snapshots (id, repository_id, pull_request_number, head_sha, status, observed_at, source_url, running, authorization_fingerprint, review_config_id, policy_digest, ci_approval_waiting, failed_checks_json, display_ci_observed_at, display_ci_lifetime_ms, ci_evaluator_version, rollup_state, ci_policy_result, ci_activity) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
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
        ciFingerprint(headSha, status, running, authorizationFingerprint, proof),
        observationPolicy?.reviewConfigId ?? null,
        observationPolicy?.policyDigest ?? null,
        ciApprovalWaiting ? 1 : 0,
        failedChecksJson(failedCheckNames),
        observationPolicy?.displayCiObservedAt ?? null,
        observationPolicy?.displayCiLifetimeMs ?? null,
        proof.ciEvaluatorVersion,
        proof.rollupState,
        proof.ciPolicyResult,
        proof.ciActivity,
      );
    return id;
  }
  completedReviewHighWater() {
    return this.database.sqlite
      .query<{ verdict: number; dismissal: number }, []>(`SELECT
        COALESCE((SELECT MAX(rowid) FROM completed_review_snapshots), 0) AS verdict,
        COALESCE((SELECT MAX(rowid) FROM completed_review_card_dismissals), 0) AS dismissal`)
      .get()!;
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
    if (snapshot.publisherUserId !== undefined || snapshot.githubHost !== undefined) {
      if (
        snapshot.publisherUserId === undefined ||
        !/^[1-9][0-9]*$/.test(snapshot.publisherUserId) ||
        snapshot.githubHost === undefined ||
        new URL(`https://${snapshot.githubHost}`).host !== snapshot.githubHost ||
        snapshot.githubHost === "api.github.com"
      )
        throw new TypeError("completed review requires a canonical publisher principal and host");
    }
    return this.database.transaction(() => this.writeCompletedReviewSnapshot(snapshot));
  }

  // Discovery buffers observations across PRs. A PR can reopen, change head
  // and acquire a new verdict before the batch flushes. Order reads by PR,
  // not by the old head. A merge or demonstrably newer submission still wins.
  recordDiscoveredCompletedReview(
    snapshot: CompletedReviewObservation,
    readHighWater: { verdict: number; dismissal: number } | undefined,
    lastSeenSubmission?: string,
  ): boolean {
    return this.database.transaction(() => {
      if (
        readHighWater !== undefined &&
        snapshot.status !== "MERGED" &&
        snapshot.staleReason !== "merged" &&
        snapshot.staleReason !== "merged_with_fix"
      ) {
        // A late webhook can repeat an already known verdict or deliver a
        // previously unseen but older submission. Neither supersedes this read.
        const observedSubmission = lastSeenSubmission ?? snapshot.submittedAt;
        const newer = this.database.sqlite
          .query<{ id: string }, [string, number, number, number, number, string | null]>(`
          SELECT s.id FROM completed_review_snapshots s
          JOIN completed_review_card_dismissals d ON d.repository_id = s.repository_id
            AND d.pull_request_number = s.pull_request_number AND lower(d.head_sha) = lower(s.head_sha)
            AND d.submitted_at = s.submitted_at
          WHERE s.repository_id = ? AND s.pull_request_number = ? AND s.rowid > ? AND d.rowid > ?
            AND s.status = 'RESOLVED'
            AND NOT EXISTS (
              SELECT 1 FROM completed_review_snapshots prior
              WHERE prior.repository_id = s.repository_id AND prior.pull_request_number = s.pull_request_number
                AND prior.rowid <= ? AND prior.status = 'RESOLVED'
                AND lower(prior.head_sha) = lower(s.head_sha) AND prior.submitted_at = s.submitted_at
            )
            AND COALESCE(julianday(s.submitted_at) > julianday(?), 1)
          LIMIT 1`)
          .get(
            snapshot.repositoryId,
            snapshot.pullRequestNumber,
            readHighWater.verdict,
            readHighWater.dismissal,
            readHighWater.verdict,
            observedSubmission ?? null,
          );
        if (newer) return false;
      }
      this.recordCompletedReviewSnapshot(snapshot);
      return true;
    });
  }

  private writeCompletedReviewSnapshot(snapshot: CompletedReviewObservation | CompletedReviewSnapshot): string {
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
      ) {
        if (snapshot.staleReason?.toLowerCase() === "not_resolved" && snapshot.observedAt !== undefined) {
          // Preserve the prior verdict row, but keep the observation that the
          // pull request was still open so terminal recovery can stop re-reading it.
          // Only the exact head's non-manual closure candidates are ended, and the
          // key names the job's ended attempt because Retry reuses the job id.
          // The verified GET time, not the snapshot write time, bounds the attempt.
          this.insertCompletedReviewObservationAudit(snapshot, snapshot.observedAt, "review.completed_not_resolved");
        }
        return current.id;
      }
    }
    const verifiedObservedAt = snapshot.observedAt;
    const id = randomUUID();
    this.database.sqlite
      .query(
        "INSERT INTO completed_review_snapshots (id, repository_id, pull_request_number, head_sha, status, review_state, stale_reason, submitted_at, observed_at, verified_comment_review, request_epoch, publisher_user_id, github_host) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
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
        verifiedObservedAt ?? now(),
        snapshot.verifiedCommentReview === true ? 1 : 0,
        snapshot.requestEpoch ?? null,
        snapshot.publisherUserId ?? null,
        snapshot.githubHost ?? null,
      );
    // Readers use the latest row, any row, or the first row's time of a run of
    // identical observations, so only its first and last rows are kept.
    const [inserted, latest, beforeLatest] = this.database.sqlite
      .query<{ row_id: number; observation: string }, [string, number]>(
        `SELECT rowid AS row_id, ${COMPLETED_REVIEW_OBSERVATION_SQL} AS observation FROM completed_review_snapshots
        WHERE repository_id = ? AND pull_request_number = ? ORDER BY rowid DESC LIMIT 3`,
      )
      .all(snapshot.repositoryId, snapshot.pullRequestNumber);
    if (
      inserted !== undefined &&
      latest !== undefined &&
      latest.observation === inserted.observation &&
      beforeLatest?.observation === inserted.observation
    )
      this.database.sqlite.query("DELETE FROM completed_review_snapshots WHERE rowid = ?").run(latest.row_id);
    if (verifiedObservedAt !== undefined) {
      // A verified GET observation carries the time its pull request state
      // read began. A webhook or local write has no such evidence and keeps
      // the non-manual pull_request_closed seed until discovery observes it.
      this.insertCompletedReviewObservationAudit(snapshot, verifiedObservedAt, "review.completed_state_observed");
    }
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
            AND request_epoch = ?
            AND (request_authority <> 'auto_self' OR (auto_self_review_user_id = ? AND auto_self_review_host = ?
              AND ? = 1 AND ? = 'COMMENTED'))`)
            .run(
              snapshot.observedAt ?? now(),
              snapshot.repositoryId,
              snapshot.pullRequestNumber,
              answeredHeadSha,
              requestEpoch,
              snapshot.publisherUserId ?? null,
              snapshot.githubHost ?? null,
              snapshot.verifiedCommentReview === true ? 1 : 0,
              snapshot.reviewState ?? null,
            );
        }
        // Settle work which has not started, or whose successful outcome was
        // overwritten by erroneous CI readmission. Without an exact epoch,
        // only an older manual request with no newer assignment is answered.
        // Keep this correlation identical to the claim-time guard below.
        // Preserve attempt history; a running job belongs to its monitor.
        if (
          this.activeOperatorStopForHead(snapshot.repositoryId, snapshot.pullRequestNumber, answeredHeadSha) ===
          undefined
        )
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
                (completed.request_epoch = review_jobs.request_epoch AND (review_jobs.request_authority <> 'auto_self' OR (
                  completed.review_state = 'COMMENTED' AND completed.verified_comment_review = 1 AND EXISTS (
                    SELECT 1 FROM review_requests AS principal WHERE principal.repository_id = review_jobs.repository_id
                      AND principal.pull_request_number = review_jobs.pull_request_number AND principal.request_epoch = review_jobs.request_epoch
                      AND principal.auto_self_review_user_id = completed.publisher_user_id AND principal.auto_self_review_host = completed.github_host
                  )
                )))
                OR (completed.request_epoch IS NULL
                  AND review_jobs.request_authority = 'manual'
                  AND COALESCE(review_jobs.request_epoch, '') NOT GLOB '1970-01-01T00:00:00.[0-9][0-9][0-9][0-9]*Z'
                  AND lower(completed.head_sha) = lower(review_jobs.head_sha)
                  AND julianday(CASE WHEN review_jobs.request_epoch IS NULL THEN review_jobs.requested_at
                    ELSE review_jobs.request_epoch END) <= julianday(completed.submitted_at)
                  AND NOT EXISTS (
                    SELECT 1 FROM review_requests AS newer_request
                    WHERE newer_request.repository_id = review_jobs.repository_id
                      AND newer_request.pull_request_number = review_jobs.pull_request_number
                      AND lower(newer_request.head_sha) = lower(review_jobs.head_sha)
                      AND (newer_request.request_epoch GLOB '1970-01-01T00:00:00.[0-9][0-9][0-9][0-9]*Z'
                        OR COALESCE(julianday(newer_request.request_epoch), julianday(newer_request.requested_at), julianday(newer_request.observed_at))
                          > julianday(completed.submitted_at))
                  ))
              )
            )`)
            .run(submittedAt, snapshot.repositoryId, snapshot.pullRequestNumber, answeredHeadSha, id);
      });
    }
    return id;
  }

  private insertCompletedReviewObservationAudit(
    snapshot: CompletedReviewObservation | CompletedReviewSnapshot,
    observedAt: string,
    eventType: "review.completed_not_resolved" | "review.completed_state_observed",
  ): void {
    const headSha = snapshot.headSha.toLowerCase();
    const staleReason = snapshot.staleReason?.toLowerCase();
    const terminalObservation =
      snapshot.status === "MERGED" ||
      (snapshot.status === "STALE" &&
        (staleReason === "closed" || staleReason === "merged" || staleReason === "merged_with_fix"));
    const detail = canonicalizeJson({ headSha, pullRequestNumber: snapshot.pullRequestNumber, observedAt });
    const subject = `${snapshot.pullRequestNumber}:${headSha}`;
    const candidates = this.database.sqlite
      .query<{ id: string; ended_at: string }, [string, number, number, string, string]>(
        `SELECT jobs.id, COALESCE(jobs.finished_at, jobs.requested_at) AS ended_at
         FROM review_jobs AS jobs
         WHERE jobs.repository_id = ? AND jobs.pull_request_number = ?
           AND (? = 1 OR lower(jobs.head_sha) = ?)
           AND ${nonManualPullRequestClosedJob("jobs")}
           AND julianday(?) >= julianday(COALESCE(jobs.finished_at, jobs.requested_at))`,
      )
      .all(snapshot.repositoryId, snapshot.pullRequestNumber, terminalObservation ? 1 : 0, headSha, observedAt);
    for (const candidate of candidates) {
      this.database.sqlite
        .query(`INSERT INTO audit_log (id, repository_id, event_type, subject, detail_json, created_at, reconciliation_key)
        VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`)
        .run(
          randomUUID(),
          snapshot.repositoryId,
          eventType,
          subject,
          detail,
          observedAt,
          `${eventType}:${candidate.id}:${candidate.ended_at}`,
        );
    }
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
              publisher_user_id: string | null;
              github_host: string | null;
              verified_comment_review: number;
            },
            [string]
          >(`SELECT current.repository_id, current.pull_request_number, current.head_sha, current.status, current.review_state, current.stale_reason, current.submitted_at, current.observed_at, current.request_epoch, current.publisher_user_id, current.github_host, current.verified_comment_review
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
              publisher_user_id: string | null;
              github_host: string | null;
              verified_comment_review: number;
            },
            []
          >(`SELECT current.repository_id, current.pull_request_number, current.head_sha, current.status, current.review_state, current.stale_reason, current.submitted_at, current.observed_at, current.request_epoch, current.publisher_user_id, current.github_host, current.verified_comment_review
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
      ...(row.publisher_user_id === null ? {} : { publisherUserId: row.publisher_user_id }),
      ...(row.github_host === null ? {} : { githubHost: row.github_host }),
      ...(row.verified_comment_review === 1 ? { verifiedCommentReview: true } : {}),
      observedAt: row.observed_at,
    }));
  }
  private latestReviewObservation(repositoryId: string, pullRequestNumber: number, completionHead?: string) {
    // For completed-card replay, skip inconclusive polls of that same head.
    // Keep prior superseding evidence even when a later poll sees no review.
    return this.database.sqlite
      .query<
        {
          head_sha: string;
          status: "RESOLVED" | "STALE" | "MERGED";
          submitted_at: string | null;
          observed_at: string;
          stale_reason: string | null;
        },
        [string, number, string | null]
      >(
        `SELECT head_sha, status, submitted_at, observed_at, stale_reason FROM completed_review_snapshots
         WHERE repository_id = ?1 AND pull_request_number = ?2
           AND (?3 IS NULL OR lower(head_sha) <> lower(?3) OR status <> 'STALE'
             OR stale_reason IN ('closed', 'merged', 'merged_with_fix', 'dismissed', 'new_request', 'stale_head'))
         ORDER BY rowid DESC LIMIT 1`,
      )
      .get(repositoryId, pullRequestNumber, completionHead ?? null);
  }
  // Discovery may flush an open poll after the Local result. It must have
  // established reopening by the time the operator hid this exact card.
  private observedReopening(
    repositoryId: string,
    pullRequestNumber: number,
    local: { headSha: string; submittedAt: string },
    closedAt: string,
    dismissedAt: string,
  ): boolean {
    return (
      this.database.sqlite
        .query(`SELECT 1 FROM completed_review_snapshots
      WHERE repository_id = ? AND pull_request_number = ? AND lower(head_sha) = lower(?)
        AND status = 'STALE' AND stale_reason = 'not_resolved'
        AND julianday(observed_at) > julianday(?) AND julianday(observed_at) <= julianday(?)
      LIMIT 1`)
        .get(repositoryId, pullRequestNumber, local.headSha, closedAt, dismissedAt) != null
    );
  }
  dismissMergedCompletedReview(
    repositoryId: string,
    pullRequestNumber: number,
    headSha: string,
    submittedAt: string,
  ): DismissMergedReviewOutcome {
    if (!Number.isSafeInteger(pullRequestNumber) || pullRequestNumber < 1)
      throw new TypeError("merged review pull request number must be a positive safe integer");
    if (!/^[0-9a-f]{40}$/i.test(headSha))
      throw new TypeError("merged review head SHA must be a 40-character Git commit ID");
    if (typeof submittedAt !== "string" || submittedAt.length === 0)
      throw new TypeError("merged review submitted time must be the card's exact submittedAt");
    return this.database.transaction((): DismissMergedReviewOutcome => {
      const repository = this.database.sqlite
        .query<{ id: string }, [string]>("SELECT id FROM repositories WHERE id = ?")
        .get(repositoryId);
      if (!repository) return "not_found";
      const current = this.latestReviewObservation(repositoryId, pullRequestNumber);
      if (!current) return "not_found";
      // The card's generation is its exact submission time: a saved target of an
      // older merged review of the same head never hides a newer one.
      if (current.status !== "MERGED" || current.head_sha !== headSha || current.submitted_at !== submittedAt)
        return "conflict";
      const dismissal = this.database.sqlite
        .query<{ head_sha: string; submitted_at: string }, [string, number]>(
          "SELECT head_sha, submitted_at FROM merged_review_dismissals WHERE repository_id = ? AND pull_request_number = ?",
        )
        .get(repositoryId, pullRequestNumber);
      if (dismissal?.head_sha === current.head_sha && dismissal.submitted_at === submittedAt)
        return "already_dismissed";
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
  private latestCompletedSnapshotForHead(repositoryId: string, pullRequestNumber: number, headSha: string) {
    return this.database.sqlite
      .query<{ head_sha: string; submitted_at: string; status: "RESOLVED" | "MERGED" }, [string, number, string]>(
        `SELECT head_sha, submitted_at, status FROM completed_review_snapshots
         WHERE repository_id=? AND pull_request_number=? AND lower(head_sha)=lower(?)
           AND status IN ('RESOLVED','MERGED') AND submitted_at IS NOT NULL ORDER BY rowid DESC LIMIT 1`,
      )
      .get(repositoryId, pullRequestNumber, headSha);
  }
  dismissCompletedCard(
    repositoryId: string,
    pullRequestNumber: number,
    headSha: string,
    submittedAt: string,
    dismissalEpoch: string,
  ): DismissCompletedCardOutcome {
    if (!Number.isSafeInteger(pullRequestNumber) || pullRequestNumber < 1)
      throw new TypeError("completed card pull request number must be a positive safe integer");
    if (!/^[0-9a-f]{40}$/i.test(headSha))
      throw new TypeError("completed card head SHA must be a 40-character Git commit ID");
    if (typeof submittedAt !== "string" || submittedAt.length === 0)
      throw new TypeError("completed card submitted time must be a non-empty string");
    if (typeof dismissalEpoch !== "string" || dismissalEpoch.length === 0)
      throw new TypeError("completed card dismissal epoch must be a non-empty string");
    return this.database.transaction((): DismissCompletedCardOutcome => {
      const repository = this.database.sqlite
        .query<{ id: string }, [string]>("SELECT id FROM repositories WHERE id = ?")
        .get(repositoryId);
      if (!repository) return "not_found";
      const inspection: CompletionInspection = { repositoryId, pullRequestNumber };
      const card = this.readDashboardStatus(true, false, inspection).cards.find(
        (item) => item.repositoryId === repositoryId && item.pullRequestNumber === pullRequestNumber,
      );
      // A request alone can coexist with the legacy completed feed; the
      // dismissal epoch below fences that case until a job owns the PR.
      if (
        (card?.kind === "COMPLETED" || card?.jobId !== undefined) &&
        card.headSha.toLowerCase() !== headSha.toLowerCase()
      )
        return "conflict";
      const dismissed = this.database.sqlite
        .query<{ dismissed_at: string }, [string, number, string, string, string]>(
          "SELECT dismissed_at FROM completed_review_card_dismissals WHERE repository_id = ? AND pull_request_number = ? AND lower(head_sha) = lower(?) AND submitted_at = ? AND request_epoch = ? LIMIT 1",
        )
        .get(repositoryId, pullRequestNumber, headSha, submittedAt, dismissalEpoch);
      let current: { headSha: string; submittedAt: string } | undefined;
      if (card?.kind === "COMPLETED" && card.lane === "Completed") current = card;
      else {
        // A retained assignment can mask a newer manual queue. Before using
        // history instead of a Completed card, check durable work ownership.
        // A RUNNING row without a live claim does not own the PR.
        const otherHead = this.database.sqlite
          .query(`SELECT 1 FROM review_jobs AS jobs
            WHERE jobs.repository_id = ? AND jobs.pull_request_number = ? AND lower(jobs.head_sha) <> lower(?)
              AND (jobs.state = 'QUEUED' OR (jobs.state = 'RUNNING' AND jobs.lease_expires_at > ?
                AND EXISTS (SELECT 1 FROM review_runs AS run
                  WHERE run.id = jobs.claim_token AND run.job_id = jobs.id AND run.state = 'RUNNING')))
            LIMIT 1`)
          .get(repositoryId, pullRequestNumber, headSha, now());
        if (otherHead) return "conflict";
        // A same-head rereview can suppress a still-current completion.
        const latest = this.latestReviewObservation(repositoryId, pullRequestNumber, headSha);
        if (latest) {
          const sameHead = latest.head_sha.toLowerCase() === headSha.toLowerCase();
          const local = inspection.local;
          if (sameHead && latest.status === "RESOLVED" && latest.submitted_at) {
            current = { headSha: latest.head_sha, submittedAt: latest.submitted_at };
          } else {
            // Skipping an inconclusive poll may reveal an even older head.
            // Only a receipt for the selected Local generation can outlive it.
            if (
              !dismissed ||
              !local ||
              latest.status === "MERGED" ||
              ["merged", "merged_with_fix"].includes(latest.stale_reason ?? "") ||
              !(Date.parse(latest.observed_at) <= Date.parse(local.submittedAt))
            )
              return "conflict";
            if (
              latest.stale_reason === "closed" &&
              !this.observedReopening(
                repositoryId,
                pullRequestNumber,
                local,
                latest.observed_at,
                dismissed.dismissed_at,
              )
            )
              return "conflict";
          }
        }
      }
      const request = this.database.sqlite
        .query<{ request_epoch: string | null; observed_at: string }, [string, number]>(
          "SELECT request_epoch, observed_at FROM review_requests WHERE repository_id = ? AND pull_request_number = ?",
        )
        .get(repositoryId, pullRequestNumber);
      const requestEpoch = request?.request_epoch ?? request?.observed_at ?? current?.submittedAt ?? submittedAt;
      if (requestEpoch !== dismissalEpoch) return "conflict";
      if (current !== undefined && current.submittedAt !== submittedAt) return "conflict";
      if (dismissed) {
        if (
          !current &&
          inspection.local &&
          (inspection.local.headSha.toLowerCase() !== headSha.toLowerCase() ||
            inspection.local.submittedAt !== submittedAt)
        )
          return "conflict";
        return "already_dismissed";
      }
      if (current === undefined) {
        const priorDismissal = this.database.sqlite
          .query<{ found: number }, [string, number, string]>(
            "SELECT 1 AS found FROM completed_review_card_dismissals WHERE repository_id = ? AND pull_request_number = ? AND lower(head_sha) = lower(?) LIMIT 1",
          )
          .get(repositoryId, pullRequestNumber, headSha);
        return priorDismissal ? "conflict" : "not_found";
      }

      const dismissedAt = now();
      this.database.sqlite
        .query(`INSERT INTO completed_review_card_dismissals (repository_id, pull_request_number, head_sha, submitted_at, request_epoch, dismissed_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(repository_id, pull_request_number, head_sha, submitted_at) DO UPDATE SET
          rowid = excluded.rowid, request_epoch = excluded.request_epoch, dismissed_at = excluded.dismissed_at`)
        .run(repositoryId, pullRequestNumber, current.headSha, current.submittedAt, requestEpoch, dismissedAt);
      return "dismissed";
    });
  }
  /**
   * Historical terminal jobs are candidate seeds only; they never render
   * directly. A manual review with an Inactive card is one, so the closure of
   * its pull request is observed and hides the card. A job is no candidate
   * while its pull request's newest observation is terminal and was made
   * after the job was requested.
   *
   * One entry per pull request, named by its newest ended job: those with an
   * Inactive card first, then the least recently observed (never observed
   * first). A pass observes some of them and records each, so the next pass
   * reaches the ones after it, however long the history.
   */
  listTerminalReviewCandidates(repositoryId: string): readonly {
    readonly repositoryId: string;
    readonly pullRequestNumber: number;
    readonly headSha: string;
    readonly inactiveCard: boolean;
    /** When the pull request's newest ended job finished. */
    readonly finishedAt: string;
  }[] {
    return this.database.sqlite
      .query<
        {
          repository_id: string;
          pull_request_number: number;
          head_sha: string;
          inactive_card: number;
          finished_at: string | null;
        },
        [string]
      >(
        `WITH candidates AS (
       SELECT jobs.repository_id, jobs.pull_request_number, jobs.head_sha,
         ROW_NUMBER() OVER (PARTITION BY jobs.pull_request_number ORDER BY jobs.finished_at DESC, jobs.rowid DESC) AS newest,
         MAX((${manualReviewWithInactiveCard("jobs")} OR ${publicCheckoutPolicyBlockedJobSql("jobs")})) OVER (PARTITION BY jobs.pull_request_number) AS inactive_card,
         MAX(jobs.finished_at) OVER (PARTITION BY jobs.pull_request_number) AS finished_at,
         MAX(jobs.rowid) OVER (PARTITION BY jobs.pull_request_number) AS job_rowid
       FROM review_jobs AS jobs
       WHERE jobs.repository_id = ?
         AND (jobs.state = 'COMPLETED' OR jobs.state = 'FAILED' OR (jobs.state = 'CANCELLED' AND jobs.error IN ('cancelled_by_dashboard', 'cancelled_by_chat'))
           OR ${nonManualPullRequestClosedJob("jobs")}
           OR ${manualReviewWithInactiveCard("jobs")} OR ${publicCheckoutPolicyBlockedJobSql("jobs")})
         AND NOT EXISTS (
           SELECT 1 FROM completed_review_snapshots AS terminal
           WHERE terminal.repository_id = jobs.repository_id
             AND terminal.pull_request_number = jobs.pull_request_number
             AND NOT ${nonManualPullRequestClosedJob("jobs")}
             AND (terminal.status = 'MERGED' OR (terminal.status = 'STALE' AND terminal.stale_reason IN ('closed', 'merged', 'merged_with_fix'))
               OR (terminal.status = 'STALE' AND terminal.stale_reason = 'dismissed'
                 AND (NOT ${nonManualPullRequestClosedJob("jobs")}
                   OR julianday(terminal.observed_at) >= julianday(COALESCE(jobs.finished_at, jobs.requested_at)))))
             AND julianday(terminal.observed_at) >= julianday(jobs.requested_at)
             -- A dismissed review does not end the PR: manual inactive work and checkout blocks keep their cards.
             AND NOT (terminal.stale_reason IS 'dismissed' AND (${manualReviewWithInactiveCard("jobs")} OR ${publicCheckoutPolicyBlockedJobSql("jobs")}))
             AND NOT EXISTS (
               SELECT 1 FROM completed_review_snapshots AS newer
               WHERE newer.repository_id = terminal.repository_id
                 AND newer.pull_request_number = terminal.pull_request_number
                 AND newer.rowid > terminal.rowid
             )
         )
         AND NOT EXISTS (
           SELECT 1 FROM audit_log AS observed
           WHERE observed.repository_id = jobs.repository_id
             AND ${nonManualPullRequestClosedJob("jobs")}
             AND julianday(observed.created_at) >= julianday(COALESCE(jobs.finished_at, jobs.requested_at))
             AND (
               observed.reconciliation_key = 'review.completed_not_resolved:' || jobs.id || ':' || COALESCE(jobs.finished_at, jobs.requested_at)
               OR observed.reconciliation_key = 'review.completed_state_observed:' || jobs.id || ':' || COALESCE(jobs.finished_at, jobs.requested_at)
             )
         )
       )
       SELECT candidates.repository_id, candidates.pull_request_number, candidates.head_sha, candidates.inactive_card,
         candidates.finished_at
       FROM candidates
       WHERE candidates.newest = 1
       ORDER BY candidates.inactive_card DESC,
         (SELECT MAX(observed.observed_at) FROM completed_review_snapshots AS observed
           WHERE observed.repository_id = candidates.repository_id
             AND observed.pull_request_number = candidates.pull_request_number),
         candidates.finished_at DESC, candidates.job_rowid DESC`,
      )
      .all(repositoryId)
      .map((row) => ({
        repositoryId: row.repository_id,
        pullRequestNumber: row.pull_request_number,
        headSha: row.head_sha,
        inactiveCard: row.inactive_card === 1,
        finishedAt: row.finished_at ?? "",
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
    if (input.requestAuthority !== "assignment" && input.requestAuthority !== "auto_self")
      return { outcome: "not_admitted" };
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
      if (this.getRepository(input.repositoryId)?.managed === false) return { outcome: "paused" };
      if (
        input.reviewObservationCursor !== undefined &&
        this.captureReviewObservationCursor(input.repositoryId, input.pullRequestNumber) !==
          input.reviewObservationCursor
      )
        return { outcome: "stale" };
      if (
        input.ciSnapshotCursor !== undefined &&
        this.captureCiObservationCursor(input.repositoryId, input.pullRequestNumber) !== input.ciSnapshotCursor
      )
        return { outcome: "stale" };
      const repository = this.getEnabledRepository(input.repositoryId);
      if (!repository) return { outcome: "stale" };
      const current = this.database.sqlite
        .query<JobRow, [string, number, string]>(
          "SELECT id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, priority, requested_at, finished_at, evidence_epoch, request_epoch, ci_fingerprint, policy_digest, observed_description_digest, projection_digest, completion_code, retry_not_before, request_authority FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND lower(head_sha) = lower(?) ORDER BY requested_at DESC, rowid DESC LIMIT 1",
        )
        .get(input.repositoryId, input.pullRequestNumber, input.headSha);
      if (
        input.requestAuthority === "auto_self" &&
        !this.autoSelfReviewAdmissionAllowed(
          input.repositoryId,
          input.pullRequestNumber,
          input.headSha,
          input,
          current ?? undefined,
        )
      )
        return { outcome: "not_admitted" };
      if (
        input.requestAuthority === "auto_self" &&
        this.database.sqlite
          .query<{ id: string }, [string, number, string]>(`SELECT actions.id
          FROM action_reservations AS actions JOIN review_publication_intents AS intents ON intents.id = actions.publication_intent_id
          WHERE actions.repository_id = ? AND actions.pull_request_number = ? AND lower(actions.head_sha) = lower(?)
            AND intents.channel = 'review' AND actions.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING') LIMIT 1`)
          .get(input.repositoryId, input.pullRequestNumber, input.headSha) != null
      )
        return { outcome: "not_admitted" };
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
          input.ciApprovalWaiting === true,
          input.failedCheckNames,
        );
        return { outcome: "stale" };
      }
      const request = this.database.sqlite
        .query<
          { request_epoch: string | null; requested_at: string | null; observed_at: string; cleared_at: string | null },
          [string, number, string]
        >(
          "SELECT request_epoch, requested_at, observed_at, cleared_at FROM review_requests WHERE repository_id = ? AND pull_request_number = ? AND lower(head_sha) = lower(?)",
        )
        .get(input.repositoryId, input.pullRequestNumber, input.headSha);
      // The auto-self check above permits hidden projection only for the exact
      // admitted job. Assignment edits still require an active request.
      if (!request || (request.cleared_at !== null && input.requestAuthority !== "auto_self"))
        return { outcome: "not_admitted" };
      const durableRequestEpoch = request.request_epoch ?? request.requested_at ?? request.observed_at;
      const authority = this.database.sqlite
        .query<{ request_authority: string }, [string, number]>(
          "SELECT request_authority FROM review_requests WHERE repository_id = ? AND pull_request_number = ?",
        )
        .get(input.repositoryId, input.pullRequestNumber)?.request_authority;
      if (authority !== input.requestAuthority || durableRequestEpoch !== input.requestEpoch)
        return { outcome: "not_admitted" };
      if (this.activeOperatorStopForHead(input.repositoryId, input.pullRequestNumber, input.headSha) !== undefined)
        return { outcome: "not_admitted" };

      const offPrOnly = !requiresPassedCi(repository) && input.status === "PENDING" && input.running !== true;
      const snapshotId: string | null = offPrOnly
        ? null
        : this.recordCiSnapshot(
            input.repositoryId,
            input.pullRequestNumber,
            input.headSha,
            input.status,
            input.sourceUrl,
            input.running === true,
            input.ciFingerprint,
            input,
            input.ciApprovalWaiting === true,
            input.failedCheckNames,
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

      if (
        this.database.sqlite
          .query(`SELECT 1 FROM active_local_unknown_result_holds_v1
        WHERE repository_id=? AND pull_request_number=? AND lower(head_sha)=lower(?)`)
          .get(input.repositoryId, input.pullRequestNumber, input.headSha)
      )
        return { outcome: "not_admitted" };

      if (
        this.hasCheckingRequeueForIdentity(input.repositoryId, input.pullRequestNumber, input.headSha, {
          baseSha: input.baseSha,
          reviewConfigId: input.reviewConfigId,
        })
      )
        return { outcome: "not_admitted" };
      if (
        current?.state === "QUEUED" &&
        (current.request_authority === "manual" || current.request_authority !== input.requestAuthority)
      )
        return { outcome: "not_admitted" };
      // A claimed review is the analysis of this exact head and is published as
      // it is: the edit neither cancels nor re-analyses it.
      const claimed = this.database.sqlite
        .query<{ id: string }, [string, number, string]>(
          "SELECT id FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND lower(head_sha) = lower(?) AND state = 'RUNNING' LIMIT 1",
        )
        .get(input.repositoryId, input.pullRequestNumber, input.headSha);
      if (claimed !== null && claimed !== undefined) return { outcome: "not_admitted" };
      if (
        this.hasCheckoutPolicyBlockedHead(
          input.repositoryId,
          input.pullRequestNumber,
          input.headSha,
          input.reviewConfigId,
          input.policyDigest,
        )
      )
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
          "SELECT id FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND request_authority IN ('assignment','auto_self') AND state IN ('QUEUED', 'RUNNING')",
        )
        .all(input.repositoryId, input.pullRequestNumber);
      for (const row of liveAutomatic) this.cancelLiveReviewJob(row.id, "description_changed");
      this.releaseDescriptionChangedPublicationState(input.repositoryId, input.pullRequestNumber, input.headSha);
      const manualLive = this.database.sqlite
        .query<{ id: string }, [string, number]>(
          "SELECT id FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND request_authority = 'manual' AND state IN ('QUEUED', 'RUNNING') LIMIT 1",
        )
        .get(input.repositoryId, input.pullRequestNumber);
      if (
        manualLive ||
        (requiresPassedCi(repository) &&
          (input.running === true || input.status !== "PASSED" || !ciProofAllowsPass(input)))
      )
        return { outcome: "not_admitted" };
      // Retiring superseded queued work is not a fresh scheduling admission.
      if (
        input.requestAuthority === "auto_self" &&
        !this.autoSelfReviewAdmissionAllowed(input.repositoryId, input.pullRequestNumber, input.headSha, input)
      )
        return { outcome: "not_admitted" };

      const requestEpoch = input.requestEpoch;
      const policyDigest = input.policyDigest ?? input.reviewConfigId;
      const ciFingerprintValue = offPrOnly ? optionalCiFingerprint(input.headSha, input.baseSha) : input.ciFingerprint;
      const identity: ReviewIdentity = {
        baseSha: input.baseSha,
        reviewConfigId: input.reviewConfigId,
        policyDigest,
        ...(requestEpoch === undefined ? {} : { requestEpoch }),
        ...(ciFingerprintValue === undefined ? {} : { ciFingerprint: ciFingerprintValue }),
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
        requestAuthority: input.requestAuthority,
      };
      if (current !== null && current !== undefined && current.id === job.id) {
        this.database.sqlite
          .query(
            "UPDATE review_jobs SET ci_snapshot_id = ?, state = 'QUEUED', priority = ?, requested_at = ?, started_at = NULL, finished_at = NULL, error = NULL, evidence_epoch = ?, request_epoch = ?, ci_fingerprint = ?, policy_digest = ?, observed_description_digest = ?, projection_digest = ?, request_authority = ?, completion_code = NULL, retry_not_before = NULL WHERE id = ?",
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
            input.requestAuthority,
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
            input.requestAuthority,
          );
      }
      return { outcome: "requeued", job };
    });
  }

  /**
   * Fresh description evidence retires an exact queued auto-self attempt, even
   * when scheduling or CI cannot admit its replacement. A refused proof must
   * stop admission before any caller substitutes the admitted request epoch.
   */
  private reconcileQueuedAutoSelfDescription(
    repositoryId: string,
    pullRequestNumber: number,
    headSha: string,
    identity?: ReviewIdentity,
  ): "unchanged" | "retired" | "refused" {
    if (identity === undefined || !descriptionIdentityIsCurrent(identity)) return "unchanged";
    const current = this.database.sqlite
      .query<JobRow, [string, number, string, string, string, string]>(
        "SELECT id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, priority, requested_at, finished_at, evidence_epoch, request_epoch, ci_fingerprint, policy_digest, observed_description_digest, projection_digest, completion_code, retry_not_before, request_authority FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND lower(head_sha) = lower(?) AND lower(base_sha) = lower(?) AND review_config_id = ? AND COALESCE(policy_digest, review_config_id) = ? AND state = 'QUEUED' AND request_authority = 'auto_self' ORDER BY requested_at DESC, rowid DESC LIMIT 1",
      )
      .get(
        repositoryId,
        pullRequestNumber,
        headSha,
        identity.baseSha,
        identity.reviewConfigId,
        identity.policyDigest ?? identity.reviewConfigId,
      );
    if (
      current == null ||
      (current.observed_description_digest?.toLowerCase() === identity.observedDescriptionDigest?.toLowerCase() &&
        current.projection_digest?.toLowerCase() === identity.projectionDigest?.toLowerCase())
    )
      return "unchanged";
    if (
      typeof current.evidence_epoch !== "string" ||
      !/^[0-9a-f]{64}$/.test(current.evidence_epoch) ||
      current.request_epoch !== identity.requestEpoch ||
      !this.autoSelfReviewAdmissionAllowed(repositoryId, pullRequestNumber, headSha, identity, current)
    )
      return "refused";
    const unresolvedPost = this.database.sqlite
      .query<{ id: string }, [string, number, string]>(`SELECT actions.id
        FROM action_reservations AS actions
        JOIN review_publication_intents AS intents ON intents.id = actions.publication_intent_id
        WHERE actions.repository_id = ? AND actions.pull_request_number = ?
          AND lower(actions.head_sha) = lower(?) AND intents.channel = 'review'
          AND actions.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING')
        LIMIT 1`)
      .get(repositoryId, pullRequestNumber, headSha);
    if (unresolvedPost != null) return "refused";
    if (!this.cancelLiveReviewJob(current.id, "description_changed")) return "refused";
    this.releaseUnfencedPublicationState(
      repositoryId,
      pullRequestNumber,
      headSha,
      "description_changed",
      "owner_job_id = ? AND owner_job_epoch IS ?",
      [current.id, current.evidence_epoch],
    );
    return "retired";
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
      if (this.getRepository(input.repositoryId)?.managed === false) return { job: null, paused: true };
      if (
        input.ciSnapshotCursor !== undefined &&
        this.captureCiObservationCursor(input.repositoryId, input.pullRequestNumber) !== input.ciSnapshotCursor
      )
        return { job: null, stale: true };
      const repository =
        this.getEnabledRepository(input.repositoryId) ??
        (this.hasLiveAutoSelfReview(input.repositoryId, input.pullRequestNumber, input.headSha)
          ? this.getRepository(input.repositoryId)
          : undefined);
      // A closed pull request (CANCELLED) still ends the queued and running
      // reviews of a repository that is switched off or removed;
      // anything else is only recorded for it.
      if (!repository && input.status !== "CANCELLED") {
        this.recordCiSnapshot(
          input.repositoryId,
          input.pullRequestNumber,
          input.headSha,
          input.status,
          input.sourceUrl,
          input.running === true,
          input.authorizationFingerprint ?? identity?.ciFingerprint,
          input.observationPolicy ?? identity,
          input.ciApprovalWaiting === true,
          input.failedCheckNames,
          extractCiProofInput(input),
        );
        return { job: null };
      }

      const sourcePolicy = input.observationPolicy ?? identity;
      const policyContradiction =
        repository !== undefined &&
        ((repository.reviewConfigId !== undefined &&
          ((identity?.reviewConfigId !== undefined && identity.reviewConfigId !== repository.reviewConfigId) ||
            (sourcePolicy?.reviewConfigId !== undefined &&
              sourcePolicy.reviewConfigId !== repository.reviewConfigId))) ||
          (repository.policyDigest !== undefined &&
            ((identity?.policyDigest !== undefined && identity.policyDigest !== repository.policyDigest) ||
              (sourcePolicy?.policyDigest !== undefined && sourcePolicy.policyDigest !== repository.policyDigest))));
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
          input.ciApprovalWaiting === true,
          input.failedCheckNames,
          extractCiProofInput(input),
        );
        return { job: null };
      }

      if (input.descriptionSnapshot) this.insertOrGetReviewDescriptionSnapshot(input.descriptionSnapshot);
      const liveBeforeClosure =
        input.status === "CANCELLED" && input.endedPullRequest !== undefined
          ? this.database.sqlite
              .query<{ id: string }, [string, number, string]>(
                "SELECT id FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND lower(head_sha) = lower(?) AND state IN ('QUEUED', 'RUNNING')",
              )
              .all(input.repositoryId, input.pullRequestNumber, input.headSha)
              .map((live) => live.id)
          : [];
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
        input.requestAuthority,
        input.ciApprovalWaiting === true,
        input.failedCheckNames,
        extractCiProofInput(input),
      );
      // A review the closure or merge ended records it at once, as discovery
      // would: its card leaves the dashboard while Retry would be refused as
      // closed.
      if (
        input.endedPullRequest !== undefined &&
        liveBeforeClosure.length > 0 &&
        this.database.sqlite
          .query<{ id: string }, [string]>(
            "SELECT id FROM review_jobs WHERE id IN (SELECT value FROM json_each(?)) AND state = 'CANCELLED' LIMIT 1",
          )
          .get(JSON.stringify(liveBeforeClosure)) !== null
      )
        this.recordCompletedReviewSnapshot(input.endedPullRequest);
      return { job };
    });
  }

  recordCiAndEnqueue(
    repositoryId: string,
    pullRequestNumber: number,
    headSha: string,
    status: CiStatus,
    sourceUrl?: string,
    identity?: ReviewIdentity & Partial<CiProofFields>,
    running = false,
    force = false,
    priority = 0,
    authorizationFingerprint?: string,
    observationPolicy?: {
      readonly reviewConfigId?: string;
      readonly policyDigest?: string;
      readonly displayCiObservedAt?: string;
      readonly displayCiLifetimeMs?: number;
    } & Partial<CiProofFields>,
    requestAuthority?: "assignment" | "auto_self" | "manual",
    ciApprovalWaiting = false,
    failedCheckNames?: readonly string[],
    ciProof?: Partial<CiProofFields>,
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
      if (this.getRepository(repositoryId)?.managed === false) throw new RepositoryPausedError(repositoryId);
      const proof = mergeCiProofInputs(identity, observationPolicy, ciProof);
      const snapshotId = this.recordCiSnapshot(
        repositoryId,
        pullRequestNumber,
        headSha,
        status,
        sourceUrl,
        running,
        authorizationFingerprint ?? identity?.ciFingerprint,
        observationPolicy ?? identity,
        ciApprovalWaiting,
        failedCheckNames,
        proof,
      );
      const repository =
        this.getEnabledRepository(repositoryId) ??
        (this.hasLiveAutoSelfReview(repositoryId, pullRequestNumber, headSha)
          ? this.getRepository(repositoryId)
          : undefined);
      if (!repository) {
        // Nothing is admitted for a repository that is switched off or removed,
        // but a closed pull request still ends its live reviews.
        if (status === "CANCELLED")
          this.cancelLiveReviewJobsForHead(repositoryId, pullRequestNumber, headSha, "request_not_active");
        return null;
      }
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
      // CI of a stopped head is evidence only: it must not recreate automatic
      // or ordinary manual work for that head. Other heads are admitted as usual.
      if (this.activeOperatorStopForHead(repositoryId, pullRequestNumber, headSha) !== undefined) return null;
      if (
        status !== "CANCELLED" &&
        this.database.sqlite
          .query(`SELECT 1 FROM active_local_unknown_result_holds_v1
        WHERE repository_id=? AND pull_request_number=? AND lower(head_sha)=lower(?)`)
          .get(repositoryId, pullRequestNumber, headSha)
      )
        return null;
      if (
        status !== "CANCELLED" &&
        identity !== undefined &&
        this.hasCheckingRequeueForIdentity(repositoryId, pullRequestNumber, headSha, identity)
      )
        return null;
      if (
        status !== "CANCELLED" &&
        requestAuthority !== "manual" &&
        this.reconcileQueuedAutoSelfDescription(repositoryId, pullRequestNumber, headSha, identity) === "refused"
      )
        return null;
      const existingRequest = this.database.sqlite
        .query<
          { request_authority: "assignment" | "auto_self" | "manual"; request_epoch: string | null },
          [string, number, string]
        >(
          "SELECT request_authority, request_epoch FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND state IN ('QUEUED','RUNNING') ORDER BY requested_at DESC LIMIT 1",
        )
        .get(repositoryId, pullRequestNumber, headSha);
      const projectedAuthority = this.database.sqlite
        .query<{ request_authority: "assignment" | "auto_self" }, [string, number, string]>(
          "SELECT request_authority FROM review_requests WHERE repository_id = ? AND pull_request_number = ? AND lower(head_sha) = lower(?)",
        )
        .get(repositoryId, pullRequestNumber, headSha)?.request_authority;
      const existingAuthority =
        existingRequest?.request_authority ?? requestAuthority ?? projectedAuthority ?? "assignment";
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
      const activeRequest = this.database.sqlite
        .query<{ head_sha: string }, [string, number, string]>(
          "SELECT head_sha FROM review_requests WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND cleared_at IS NULL",
        )
        .get(repositoryId, pullRequestNumber, headSha);
      // CANCELLED is the closed or draft pull request, which stops its reviews.
      if (
        status === "CANCELLED" &&
        (!activeRequest ||
          !ciAllowsReview(requiresPassedCi(repository), status, running, existingAuthority, ciProofAllowsPass(proof)))
      ) {
        this.cancelLiveReviewJobsForHead(repositoryId, pullRequestNumber, headSha, "request_not_active");
        return null;
      }
      // Running, pending or failed CI cancels nothing. A queued review waits for
      // the claim, which takes it only once CI allows it; a claimed review keeps
      // the analysis of the head it claimed.
      if (!ciAllowsReview(requiresPassedCi(repository), status, running, existingAuthority, ciProofAllowsPass(proof)))
        return null;
      if (!identity) {
        throw new TypeError("current base SHA and review policy identity are required");
      }
      const fingerprint = ciFingerprint(
        headSha,
        status,
        running,
        authorizationFingerprint ?? identity.ciFingerprint,
        proof,
      );
      return this.enqueueReviewForPassedHead(
        repositoryId,
        pullRequestNumber,
        headSha,
        {
          ...identity,
          ...(existingAuthority === "auto_self" && existingRequest !== null && existingRequest.request_epoch !== null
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

  /**
   * Returns each PR's latest exact-head observation that can still affect a review.
   * With `unchangedFailedObservedAfter`, a head whose latest observation is a failure
   * with nothing running, unchanged from the observation before it and made after
   * that time, is left out, so it yields its place in the window until then.
   * With `only`, the observations of those pull requests and no others.
   */
  listPendingCiObservations(
    limit = REVIEW_REQUEST_RECONCILIATION_LIMIT,
    pollableOnly = false,
    unchangedFailedObservedAfter?: string,
    only?: readonly Pick<PendingCiObservation, "repositoryId" | "pullRequestNumber">[],
  ): readonly PendingCiObservation[] {
    if (!Number.isSafeInteger(limit) || limit < 1)
      throw new TypeError("pending CI observation limit must be a positive safe integer");
    const wanted =
      only === undefined
        ? null
        : JSON.stringify(only.map(({ repositoryId, pullRequestNumber }) => `${repositoryId}:${pullRequestNumber}`));
    const rows = this.database.sqlite
      .query<
        {
          repository_id: string;
          pull_request_number: number;
          head_sha: string;
          review_request_at: string | null;
          request_epoch: string | null;
          ci_fingerprint: string | null;
          request_authority: "assignment" | "auto_self" | "manual";
          auto_self_review_user_id: string | null;
          auto_self_review_host: string | null;
        },
        [number, string | null, string | null, string | null, string | null, number]
      >(`WITH latest_ci_by_pr AS (
      SELECT repository_id, pull_request_number, MAX(rowid) AS rowid
      FROM ci_snapshots GROUP BY repository_id, pull_request_number
    ), latest_ci_by_head AS (
      SELECT repository_id, pull_request_number, head_sha, MAX(rowid) AS rowid
      FROM ci_snapshots GROUP BY repository_id, pull_request_number, head_sha
    ), authorities AS (
      SELECT requests.repository_id, requests.pull_request_number, requests.head_sha,
        COALESCE(requests.requested_at, requests.observed_at) AS review_request_at, requests.request_epoch,
        requests.request_authority, requests.auto_self_review_user_id, requests.auto_self_review_host
      FROM review_requests AS requests WHERE requests.cleared_at IS NULL
      UNION
      SELECT jobs.repository_id, jobs.pull_request_number, jobs.head_sha, NULL, jobs.request_epoch,
        jobs.request_authority, NULL, NULL
      FROM review_jobs AS jobs WHERE (jobs.request_authority = 'manual' OR jobs.state IN ('QUEUED','RUNNING'))
        AND jobs.rowid = (SELECT MAX(newest.rowid) FROM review_jobs AS newest WHERE newest.repository_id = jobs.repository_id
          AND newest.pull_request_number = jobs.pull_request_number AND lower(newest.head_sha) = lower(jobs.head_sha))
        AND NOT EXISTS (SELECT 1 FROM review_requests requests WHERE requests.repository_id = jobs.repository_id
          AND requests.pull_request_number = jobs.pull_request_number AND requests.cleared_at IS NULL)
      UNION
      SELECT current.repository_id, current.pull_request_number, current.head_sha, NULL, NULL, 'assignment', NULL, NULL
      FROM latest_ci_by_pr AS latest JOIN ci_snapshots AS current ON current.rowid = latest.rowid
      WHERE NOT EXISTS (SELECT 1 FROM review_requests requests WHERE requests.repository_id = current.repository_id
          AND requests.pull_request_number = current.pull_request_number AND requests.cleared_at IS NULL)
        AND NOT EXISTS (SELECT 1 FROM review_jobs jobs WHERE jobs.repository_id = current.repository_id
          AND jobs.pull_request_number = current.pull_request_number AND lower(jobs.head_sha) = lower(current.head_sha)
          AND (jobs.request_authority = 'manual' OR jobs.state IN ('QUEUED','RUNNING')))
    )
    SELECT current.repository_id, current.pull_request_number, current.head_sha,
      authorities.review_request_at,
      COALESCE((SELECT jobs.request_epoch FROM review_jobs AS jobs WHERE jobs.repository_id = current.repository_id
        AND jobs.pull_request_number = current.pull_request_number AND lower(jobs.head_sha) = lower(current.head_sha)
        AND jobs.state IN ('QUEUED','RUNNING') LIMIT 1), authorities.request_epoch) AS request_epoch,
      current.authorization_fingerprint AS ci_fingerprint,
      COALESCE((SELECT jobs.request_authority FROM review_jobs AS jobs WHERE jobs.repository_id = current.repository_id
        AND jobs.pull_request_number = current.pull_request_number AND lower(jobs.head_sha) = lower(current.head_sha)
        AND jobs.state IN ('QUEUED','RUNNING') LIMIT 1), authorities.request_authority) AS request_authority,
      authorities.auto_self_review_user_id, authorities.auto_self_review_host
    FROM authorities JOIN ci_snapshots AS current ON current.repository_id = authorities.repository_id
      AND current.pull_request_number = authorities.pull_request_number AND current.head_sha = authorities.head_sha
      JOIN latest_ci_by_head AS latest ON latest.rowid = current.rowid
      JOIN repositories ON repositories.id = current.repository_id
    WHERE current.status IN ('PENDING','FAILED','PASSED')
      AND repositories.managed = 1
      -- A switched-off or removed repository keeps refreshing CI only for a head
      -- with a queued or running review; its other rows would hold the window.
      AND ((repositories.enabled = 1 AND repositories.listed = 1) OR EXISTS (
        SELECT 1 FROM review_jobs AS live WHERE live.repository_id = current.repository_id
          AND live.pull_request_number = current.pull_request_number AND lower(live.head_sha) = lower(current.head_sha)
          AND live.state IN ('QUEUED','RUNNING')
      ))
      AND (? = 0 OR authorities.review_request_at IS NOT NULL OR EXISTS (
        SELECT 1 FROM review_jobs AS admitted WHERE admitted.repository_id = current.repository_id
          AND admitted.pull_request_number = current.pull_request_number AND lower(admitted.head_sha) = lower(current.head_sha)
          AND admitted.state IN ('QUEUED','RUNNING')
      ))
      -- Backed off before the limit, so the head does not hold a place it is not read in.
      AND NOT (? IS NOT NULL AND current.status = 'FAILED' AND current.running = 0 AND current.observed_at > ?
        AND current.authorization_fingerprint IS (SELECT previous.authorization_fingerprint FROM ci_snapshots AS previous
          WHERE previous.repository_id = current.repository_id AND previous.pull_request_number = current.pull_request_number
            AND previous.head_sha = current.head_sha AND previous.rowid < current.rowid
          ORDER BY previous.rowid DESC LIMIT 1))
      AND (? IS NULL OR EXISTS (SELECT 1 FROM json_each(?) AS wanted
        WHERE wanted.value = current.repository_id || ':' || current.pull_request_number))
    ORDER BY authorities.review_request_at IS NULL, current.rowid LIMIT ?`)
      .all(
        pollableOnly ? 1 : 0,
        unchangedFailedObservedAfter ?? null,
        unchangedFailedObservedAfter ?? null,
        wanted,
        wanted,
        Math.min(limit, REVIEW_REQUEST_RECONCILIATION_LIMIT),
      );
    return rows
      .filter(
        (row) => this.activeOperatorStopForHead(row.repository_id, row.pull_request_number, row.head_sha) === undefined,
      )
      .map((row) => ({
        repositoryId: row.repository_id,
        pullRequestNumber: row.pull_request_number,
        headSha: row.head_sha,
        ...(row.review_request_at === null ? {} : { reviewRequestAt: row.review_request_at }),
        requestAuthority: row.request_authority,
        ...(row.request_epoch === null ? {} : { requestEpoch: row.request_epoch }),
        ...(row.ci_fingerprint === null ? {} : { ciFingerprint: row.ci_fingerprint }),
        ...(row.auto_self_review_user_id === null ? {} : { autoSelfReviewUserId: row.auto_self_review_user_id }),
        ...(row.auto_self_review_host === null ? {} : { autoSelfReviewHost: row.auto_self_review_host }),
      }));
  }

  /**
   * Exact heads of queued reviews that the claim cannot take until CI is read
   * under the repository's current review identity: a review identity change
   * (a deploy with another review policy, a repository setting) queues them
   * again under the new identity, while every CI observation of their
   * head carries the previous one. The identity conditions are the claim's
   * (`claimNextReviewJob`): a head whose pull request was last observed under
   * the current identity at another, newer head is left out, as that newer
   * head is what the claim reads. Unlike `listPendingCiObservations`, requested heads
   * do not come first, so a manual review of a repository that is not listed or
   * is switched off is read as soon as one that is requested.
   */
  listQueuedHeadsAwaitingCurrentIdentityCi(
    limit = QUEUED_HEADS_AWAITING_CURRENT_IDENTITY_CI_LIMIT,
  ): readonly PendingCiObservation[] {
    if (!Number.isSafeInteger(limit) || limit < 1)
      throw new TypeError("queued head CI observation limit must be a positive safe integer");
    const rows = this.database.sqlite
      .query<
        {
          repository_id: string;
          pull_request_number: number;
          head_sha: string;
          request_authority: "assignment" | "auto_self" | "manual";
          request_epoch: string | null;
          auto_self_review_user_id: string | null;
          auto_self_review_host: string | null;
        },
        [number]
      >(`SELECT jobs.repository_id, jobs.pull_request_number, MIN(jobs.head_sha) AS head_sha,
        jobs.request_authority, jobs.request_epoch,
        (SELECT requests.auto_self_review_user_id FROM review_requests AS requests WHERE requests.repository_id = jobs.repository_id
          AND requests.pull_request_number = jobs.pull_request_number AND requests.request_epoch = jobs.request_epoch) AS auto_self_review_user_id,
        (SELECT requests.auto_self_review_host FROM review_requests AS requests WHERE requests.repository_id = jobs.repository_id
          AND requests.pull_request_number = jobs.pull_request_number AND requests.request_epoch = jobs.request_epoch) AS auto_self_review_host
      FROM review_jobs AS jobs JOIN repositories ON repositories.id = jobs.repository_id
      WHERE jobs.state = 'QUEUED'
        AND repositories.managed = 1
        AND repositories.require_passed_ci = 1
        AND (repositories.review_config_id IS NULL OR jobs.review_config_id = repositories.review_config_id)
        AND (repositories.policy_digest IS NULL OR jobs.policy_digest IS NULL OR jobs.policy_digest = repositories.policy_digest)
        -- The latest compatible observation does not bind this head to the current identity...
        AND NOT EXISTS (
          SELECT 1 FROM ci_snapshots AS current
          WHERE current.repository_id = jobs.repository_id
            AND current.pull_request_number = jobs.pull_request_number
            AND lower(current.head_sha) = lower(jobs.head_sha)
            AND current.rowid = (
              SELECT MAX(observed.rowid) FROM ci_snapshots AS observed
              WHERE observed.repository_id = jobs.repository_id
                AND observed.pull_request_number = jobs.pull_request_number
                AND (repositories.review_config_id IS NULL OR observed.review_config_id IS NULL OR observed.review_config_id = repositories.review_config_id)
                AND (repositories.policy_digest IS NULL OR observed.policy_digest IS NULL OR observed.policy_digest = repositories.policy_digest)
            )
            AND (repositories.review_config_id IS NULL OR current.review_config_id IS NULL OR current.review_config_id = repositories.review_config_id)
            AND (repositories.policy_digest IS NULL OR current.policy_digest IS NULL OR current.policy_digest = repositories.policy_digest)
            AND (jobs.request_authority = 'manual' OR repositories.require_passed_ci = 0 OR (
              current.review_config_id = repositories.review_config_id
              AND current.policy_digest = repositories.policy_digest
            ))
        )
        -- ...and not left behind by a newer head observed under it, whose review this is not.
        AND NOT EXISTS (
          SELECT 1 FROM ci_snapshots AS newer
          WHERE newer.repository_id = jobs.repository_id
            AND newer.pull_request_number = jobs.pull_request_number
            AND (repositories.review_config_id IS NULL OR newer.review_config_id IS NULL OR newer.review_config_id = repositories.review_config_id)
            AND (repositories.policy_digest IS NULL OR newer.policy_digest IS NULL OR newer.policy_digest = repositories.policy_digest)
            AND (jobs.request_authority = 'manual' OR repositories.require_passed_ci = 0 OR (
              newer.review_config_id = repositories.review_config_id
              AND newer.policy_digest = repositories.policy_digest
            ))
            AND newer.rowid > COALESCE((SELECT MAX(at_head.rowid) FROM ci_snapshots AS at_head
              WHERE at_head.repository_id = jobs.repository_id AND at_head.pull_request_number = jobs.pull_request_number
                AND lower(at_head.head_sha) = lower(jobs.head_sha)), 0)
        )
      GROUP BY jobs.repository_id, jobs.pull_request_number, lower(jobs.head_sha)
      ORDER BY MAX(jobs.priority) DESC, MIN(jobs.requested_at), jobs.repository_id, jobs.pull_request_number
      LIMIT ?`)
      .all(Math.min(limit, REVIEW_REQUEST_RECONCILIATION_LIMIT));
    return rows
      .filter(
        (row) => this.activeOperatorStopForHead(row.repository_id, row.pull_request_number, row.head_sha) === undefined,
      )
      .map((row) => ({
        repositoryId: row.repository_id,
        pullRequestNumber: row.pull_request_number,
        headSha: row.head_sha,
        requestAuthority: row.request_authority,
        ...(row.request_epoch === null ? {} : { requestEpoch: row.request_epoch }),
        ...(row.auto_self_review_user_id === null ? {} : { autoSelfReviewUserId: row.auto_self_review_user_id }),
        ...(row.auto_self_review_host === null ? {} : { autoSelfReviewHost: row.auto_self_review_host }),
      }));
  }

  /** Builds the stable exact-head/request/CI evidence epoch for admission. */
  getReviewEvidenceEpoch(
    repositoryId: string,
    pullRequestNumber: number,
    headSha: string,
    identity: ReviewIdentity,
    snapshotId?: string | null,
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
      snapshotId === null
        ? undefined
        : snapshotId === undefined
          ? this.database.sqlite
              .query<
                {
                  authorization_fingerprint: string | null;
                  status: CiStatus;
                  running: number;
                } & CiProofColumns,
                [string, number, string]
              >(
                "SELECT authorization_fingerprint, status, running, ci_evaluator_version, rollup_state, ci_policy_result, ci_activity FROM ci_snapshots WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? ORDER BY rowid DESC LIMIT 1",
              )
              .get(repositoryId, pullRequestNumber, headSha)
          : this.database.sqlite
              .query<
                {
                  authorization_fingerprint: string | null;
                  status: CiStatus;
                  running: number;
                } & CiProofColumns,
                [string]
              >(
                "SELECT authorization_fingerprint, status, running, ci_evaluator_version, rollup_state, ci_policy_result, ci_activity FROM ci_snapshots WHERE id = ?",
              )
              .get(snapshotId);
    const requestEpoch =
      identity.requestEpoch ?? request?.request_epoch ?? request?.requested_at ?? request?.observed_at;
    const fingerprint =
      identity.ciFingerprint ??
      snapshot?.authorization_fingerprint ??
      (snapshot == null
        ? undefined
        : ciFingerprint(headSha, snapshot.status, snapshot.running === 1, undefined, ciProofFromColumns(snapshot)));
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
  ):
    | ({ authorization_fingerprint: string | null; status: CiStatus; running: number; rowid: number } & CiProofColumns)
    | null {
    if (!requiresPassedCi(repository)) return null;
    return this.database.sqlite
      .query<
        { authorization_fingerprint: string | null; status: CiStatus; running: number; rowid: number } & CiProofColumns,
        [string, number, string]
      >(`SELECT snapshot.authorization_fingerprint, snapshot.status, snapshot.running, snapshot.rowid,
          snapshot.ci_evaluator_version, snapshot.rollup_state, snapshot.ci_policy_result, snapshot.ci_activity
      FROM ci_snapshots snapshot JOIN repositories ON repositories.id = snapshot.repository_id
      WHERE snapshot.repository_id = ? AND snapshot.pull_request_number = ?
        AND snapshot.head_sha = ?
        AND (
          snapshot.status <> 'PASSED'
          OR (
            snapshot.ci_evaluator_version IS NOT NULL
            AND NOT (
              snapshot.ci_evaluator_version = 1
              AND snapshot.rollup_state = 'SUCCESS'
              AND snapshot.ci_policy_result = 'SATISFIED'
            )
          )
        )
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
          AND prior.authorization_fingerprint IS snapshot.authorization_fingerprint
          AND prior.ci_evaluator_version IS snapshot.ci_evaluator_version
          AND prior.rollup_state IS snapshot.rollup_state
          AND prior.ci_policy_result IS snapshot.ci_policy_result)
      ORDER BY snapshot.rowid DESC LIMIT 1`)
      .get(repositoryId, pullRequestNumber, headSha);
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
              ciFingerprint(
                headSha,
                lastRevocationTransition.status,
                lastRevocationTransition.running === 1,
                undefined,
                ciProofFromColumns(lastRevocationTransition),
              ),
            transition: lastRevocationTransition.rowid,
          }),
        );
  }

  private hasCheckingRequeueForIdentity(
    repositoryId: string,
    pullRequestNumber: number,
    headSha: string,
    identity: Pick<ReviewIdentity, "baseSha" | "reviewConfigId">,
  ): boolean {
    return (
      this.database.sqlite
        .query(`SELECT 1 FROM review_jobs j
      JOIN environment_requeue_items i ON i.job_id=j.id AND i.state='checking'
      WHERE j.repository_id=? AND j.pull_request_number=? AND j.head_sha=? AND j.base_sha=? AND j.review_config_id=?
      LIMIT 1`)
        .get(repositoryId, pullRequestNumber, headSha, identity.baseSha, identity.reviewConfigId) !== null
    );
  }

  enqueueReviewForPassedHead(
    repositoryId: string,
    pullRequestNumber: number,
    headSha: string,
    identity?: ReviewIdentity,
    snapshotId?: string | null,
    force = false,
    priority = 0,
    requestAuthority?: "assignment" | "auto_self" | "manual",
  ): ReviewJob | null {
    return this.enqueueReviewForPassedHeadInternal(
      repositoryId,
      pullRequestNumber,
      headSha,
      identity,
      snapshotId,
      force,
      priority,
      requestAuthority,
    );
  }

  private enqueueReviewForPassedHeadInternal(
    repositoryId: string,
    pullRequestNumber: number,
    headSha: string,
    identity?: ReviewIdentity,
    snapshotId?: string | null,
    force = false,
    priority = 0,
    requestAuthority?: "assignment" | "auto_self" | "manual",
    continuingJob?: JobRow,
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
      // Callers gate automatic admission on the repository toggle; admission
      // itself rechecks new auto-self authority; manual requests need only the durable row.
      const repository = this.getRepository(repositoryId);
      if (!repository) return null;
      if (repository.managed === false && continuingJob === undefined) throw new RepositoryPausedError(repositoryId);
      if (this.activeOperatorStopForHead(repositoryId, pullRequestNumber, headSha) !== undefined) return null;
      if (
        this.database.sqlite
          .query(`SELECT 1 FROM active_local_unknown_result_holds_v1
        WHERE repository_id=? AND pull_request_number=? AND lower(head_sha)=lower(?)`)
          .get(repositoryId, pullRequestNumber, headSha)
      )
        return null;
      // The queue trigger protects a checking attempt even after its job was
      // cancelled. Refuse this exact identity before any admission mutations.
      if (this.hasCheckingRequeueForIdentity(repositoryId, pullRequestNumber, headSha, identity)) return null;
      // Private identity migration carries sealed job metadata, not a fresh
      // description observation. Read admission state only after retirement.
      if (
        continuingJob === undefined &&
        requestAuthority !== "manual" &&
        this.reconcileQueuedAutoSelfDescription(repositoryId, pullRequestNumber, headSha, identity) === "refused"
      )
        return null;
      const existing = this.database.sqlite
        .query<JobRow, [string, number, string, string, string]>(
          "SELECT id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, priority, requested_at, finished_at, evidence_epoch, request_epoch, ci_fingerprint, ci_snapshot_id, policy_digest, observed_description_digest, projection_digest, completion_code, retry_not_before, request_authority FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND base_sha = ? AND review_config_id = ?",
        )
        .get(repositoryId, pullRequestNumber, headSha, identity.baseSha, identity.reviewConfigId);
      // Identity recovery may temporarily revive an older destination row.
      // Its old authority/epoch are not the admitted source being continued.
      const admittedLive =
        continuingJob === undefined &&
        existing !== null &&
        existing !== undefined &&
        (existing.state === "QUEUED" || existing.state === "RUNNING");
      const projectedAuthority = this.database.sqlite
        .query<{ request_authority: "assignment" | "auto_self" }, [string, number, string]>(
          "SELECT request_authority FROM review_requests WHERE repository_id = ? AND pull_request_number = ? AND lower(head_sha) = lower(?)",
        )
        .get(repositoryId, pullRequestNumber, headSha)?.request_authority;
      const effectiveAuthority =
        requestAuthority === "manual"
          ? "manual"
          : admittedLive
            ? (existing.request_authority ?? "assignment")
            : (requestAuthority ?? projectedAuthority ?? "assignment");
      if (
        effectiveAuthority !== "manual" &&
        effectiveAuthority !== "auto_self" &&
        (identity.autoSelfReviewUserId !== undefined || identity.autoSelfReviewHost !== undefined)
      )
        return null;
      const continuesAuto =
        admittedLive &&
        existing.evidence_epoch !== null &&
        existing.evidence_epoch !== undefined &&
        effectiveAuthority === "auto_self" &&
        (existing.state === "RUNNING" ||
          ((existing.policy_digest ?? existing.review_config_id) ===
            (identity.policyDigest ?? identity.reviewConfigId) &&
            (requestedDescriptionIdentity.observedDescriptionDigest === undefined ||
              existing.observed_description_digest === requestedDescriptionIdentity.observedDescriptionDigest) &&
            (requestedDescriptionIdentity.projectionDigest === undefined ||
              existing.projection_digest === requestedDescriptionIdentity.projectionDigest)));
      if (
        effectiveAuthority === "auto_self" &&
        !continuesAuto &&
        !this.autoSelfReviewAdmissionAllowed(repositoryId, pullRequestNumber, headSha, identity, continuingJob)
      )
        return null;
      const continuesAutoIdentity = effectiveAuthority === "auto_self" && continuingJob !== undefined;
      const removedRequest = this.database.sqlite
        .query<{ cleared_at: string | null }, [string, number, string]>(
          "SELECT cleared_at FROM review_requests WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ?",
        )
        .get(repositoryId, pullRequestNumber, headSha);
      // Projection-only clear evidence blocks a fresh automatic admission but
      // never revokes exact-head analysis that was already admitted. Lifecycle
      // closure/draft handling owns cancellation of live work.
      // A private auto-self identity continuation has already validated its
      // live source and durable exact-head projection above; a destination
      // placeholder alone never grants this exception.
      if (
        effectiveAuthority !== "manual" &&
        removedRequest &&
        removedRequest.cleared_at !== null &&
        !admittedLive &&
        !continuesAutoIdentity
      )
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
      const requireCi = requiresPassedCi(repository);
      const current = this.database.sqlite
        .query<
          {
            id: string;
            head_sha: string;
            status: CiStatus;
            running: number;
            authorization_fingerprint: string | null;
          } & CiProofColumns,
          [string, number]
        >(
          "SELECT id, head_sha, status, running, authorization_fingerprint, ci_evaluator_version, rollup_state, ci_policy_result, ci_activity FROM ci_snapshots WHERE repository_id = ? AND pull_request_number = ? ORDER BY rowid DESC LIMIT 1",
        )
        .get(repositoryId, pullRequestNumber);
      if (
        requireCi &&
        (!current ||
          current.head_sha.toLowerCase() !== headSha.toLowerCase() ||
          !ciAllowsReview(
            true,
            current.status,
            current.running === 1,
            effectiveAuthority,
            ciProofAllowsPass(ciProofFromColumns(current)),
          ))
      )
        return null;
      const explicitSnapshot =
        !requireCi && typeof snapshotId === "string"
          ? this.database.sqlite
              .query<
                {
                  id: string;
                  head_sha: string;
                  status: CiStatus;
                  running: number;
                  authorization_fingerprint: string | null;
                } & CiProofColumns,
                [string]
              >(
                "SELECT id, head_sha, status, running, authorization_fingerprint, ci_evaluator_version, rollup_state, ci_policy_result, ci_activity FROM ci_snapshots WHERE id = ?",
              )
              .get(snapshotId)
          : undefined;
      const explicitSnapshotFingerprint =
        explicitSnapshot !== null &&
        explicitSnapshot !== undefined &&
        explicitSnapshot.head_sha.toLowerCase() === headSha.toLowerCase()
          ? (explicitSnapshot.authorization_fingerprint ??
            ciFingerprint(
              headSha,
              explicitSnapshot.status,
              explicitSnapshot.running === 1,
              undefined,
              ciProofFromColumns(explicitSnapshot),
            ))
          : undefined;
      // CI Off identity rotation revives the destination row without a
      // current PR observation: it drops the superseded identity's snapshot
      // and fingerprint until a fresh observation revalidates the head.
      const unrevalidatedIdentityRotation = !requireCi && continuingJob !== undefined;
      const resolvedSnapshotId: string | null = requireCi
        ? (snapshotId ?? current!.id)
        : unrevalidatedIdentityRotation
          ? null
          : (snapshotId ?? continuingJob?.ci_snapshot_id ?? null);
      const baseFingerprint: string | undefined = requireCi
        ? (identity.ciFingerprint ??
          current!.authorization_fingerprint ??
          ciFingerprint(headSha, current!.status, current!.running === 1, undefined, ciProofFromColumns(current!)))
        : unrevalidatedIdentityRotation
          ? identity.ciFingerprint
          : (identity.ciFingerprint ?? explicitSnapshotFingerprint ?? optionalCiFingerprint(headSha, identity.baseSha));
      const fingerprint =
        baseFingerprint === undefined
          ? undefined
          : this.revocationBoundCiFingerprint(repository, repositoryId, pullRequestNumber, headSha, baseFingerprint);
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
      // An admitted auto-self incarnation drains independently of all scheduling
      // switches and projection visibility. CI is captured separately and claim
      // reads its latest evidence without rewriting this attempt on rediscovery.
      // A CI-off identity rotation revives its destination row without a
      // fingerprint, so a fresh authenticated PR-only observation must reseal
      // that exact continuation before the claim can take it.
      if (continuesAuto) {
        const resealsAutoPlaceholder =
          !requireCi &&
          existing.state === "QUEUED" &&
          (existing.ci_fingerprint === null || existing.ci_fingerprint === undefined) &&
          snapshotId === undefined &&
          identity.ciFingerprint === optionalCiFingerprint(headSha, identity.baseSha) &&
          fingerprint !== undefined &&
          this.autoSelfReviewAdmissionAllowed(repositoryId, pullRequestNumber, headSha, identity, existing);
        if (!resealsAutoPlaceholder || fingerprint === undefined) return mapJob(existing);
        const resealEpoch = evidenceEpoch({
          repositoryId,
          pullRequestNumber,
          headSha,
          baseSha: existing.base_sha,
          reviewConfigId: existing.review_config_id,
          policyDigest,
          ...(existing.request_epoch === null || existing.request_epoch === undefined
            ? {}
            : { requestEpoch: existing.request_epoch }),
          ciFingerprint: fingerprint,
          ...descriptionIdentity,
        });
        const resealed = this.database.sqlite
          .query(
            `UPDATE review_jobs SET ci_fingerprint = ?, evidence_epoch = ?, ci_snapshot_id = ?
             WHERE id = ? AND state = 'QUEUED' AND evidence_epoch IS ? AND ci_fingerprint IS NULL RETURNING id`,
          )
          .get(fingerprint, resealEpoch.digest, resolvedSnapshotId, existing.id, existing.evidence_epoch ?? null);
        if (!resealed) return null;
        return {
          ...mapJob(existing),
          evidenceEpoch: resealEpoch.digest,
          ciFingerprint: fingerprint,
        };
      }
      // The validated private identity continuation uses the same durable
      // request proof even when visibility was cleared before startup. Fresh
      // admission must still obtain its epoch from an uncleared projection.
      const request = this.database.sqlite
        .query<
          { request_epoch: string | null; requested_at: string | null; observed_at: string },
          [string, number, string, number]
        >(
          "SELECT request_epoch, requested_at, observed_at FROM review_requests WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND (cleared_at IS NULL OR ? = 1)",
        )
        .get(repositoryId, pullRequestNumber, headSha, continuesAutoIdentity ? 1 : 0);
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
      if (
        effectiveAuthority !== "auto_self" &&
        this.hasEffectiveFormalReview(repositoryId, pullRequestNumber, headSha, requestEpoch)
      )
        return null;
      const epoch = evidenceEpoch({
        repositoryId,
        pullRequestNumber,
        headSha,
        baseSha: identity.baseSha,
        reviewConfigId: identity.reviewConfigId,
        policyDigest,
        ...(requestEpoch === undefined ? {} : { requestEpoch }),
        ...(fingerprint === undefined ? {} : { ciFingerprint: fingerprint }),
        ...descriptionIdentity,
      });
      if (
        effectiveAuthority === "manual" &&
        this.manualAdmissionPublicationFenced(repositoryId, pullRequestNumber, headSha)
      )
        return null;
      // A claimed review of this exact head, base and policy is the analysis of
      // that head. A description edit, a CI change or a manual request for the
      // same head meanwhile neither cancels nor re-admits it: the request is
      // answered by the review already running. Its row stays as claimed, so
      // the publication fence still matches the identity it publishes under.
      if (existing !== null && existing !== undefined && existing.state === "RUNNING") {
        this.cancelLiveReviewJobs(repositoryId, pullRequestNumber, "head_changed", existing.id);
        return mapJob(existing);
      }
      // A recovered seal owns its original authorization. CI rediscovery must
      // not rewrite that queued owner into a new controller attempt.
      if (existing?.state === "QUEUED" && this.hasSealedRecoveryLineage(existing)) return mapJob(existing);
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
            (requestEpoch === existing.request_epoch ||
              (effectiveAuthority !== "auto_self" &&
                !implicitRequestEpoch(requestEpoch) &&
                !implicitRequestEpoch(existing.request_epoch) &&
                Date.parse(requestEpoch) <= Date.parse(existing.request_epoch)))))
      )
        return mapJob(existing);
      // Only an explicitly admitted manual action may reevaluate an unchanged
      // blocked head. Historical manual ownership and the force flag are not
      // fresh operator authority; genuine running/completed coverage above wins.
      if (
        requestAuthority !== "manual" &&
        this.hasCheckoutPolicyBlockedHead(
          repositoryId,
          pullRequestNumber,
          headSha,
          identity.reviewConfigId,
          identity.policyDigest,
        )
      )
        return null;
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
      // authorizes one fresh evaluation.
      //
      // A failed or cancelled operator retry owns it too. Its row carries the
      // retry's own request epoch, so it differs from this observation by that
      // epoch alone; when the retry is not older than the request observed
      // here, the request has had its answer and only the operator, or a newer
      // request, runs the review again.
      const endedRetryRequestEpoch =
        existing !== null &&
        existing !== undefined &&
        effectiveAuthority !== "manual" &&
        (existing.state === "FAILED" || existing.state === "CANCELLED") &&
        existing.request_authority === "manual" &&
        existing.request_epoch !== null &&
        existing.request_epoch !== undefined &&
        requestEpoch !== undefined &&
        (effectiveAuthority === "auto_self" ||
          requestEpoch === existing.request_epoch ||
          (!implicitRequestEpoch(requestEpoch) &&
            !implicitRequestEpoch(existing.request_epoch) &&
            Date.parse(requestEpoch) <= Date.parse(existing.request_epoch)))
          ? existing.request_epoch
          : undefined;
      // CI Off leaves CI evidence outside review admission. A late CI change
      // or policy relaxation must not rewrite an existing same-request job's
      // fingerprint, epoch, claim or retry cooldown, or revive a terminal retry.
      // An epoch-less queued row is a revived identity placeholder, not an
      // admitted job, so it still needs fresh evidence admitted below.
      const offSameAdmittedIdentity =
        !requireCi &&
        existing !== null &&
        existing !== undefined &&
        existing.evidence_epoch !== null &&
        existing.evidence_epoch !== undefined &&
        existing.ci_fingerprint !== null &&
        existing.ci_fingerprint !== undefined &&
        (existing.policy_digest ?? null) === policyDigest &&
        descriptionIdentityMatches &&
        !(
          existing.state === "CANCELLED" &&
          (existing.completion_code === "pull_request_draft" ||
            existing.completion_code === "pull_request_closed" ||
            existing.completion_code === "superseded_evidence_epoch")
        ) &&
        ((existing.request_authority ?? "assignment") === effectiveAuthority ||
          (existing.request_authority === "manual" && endedRetryRequestEpoch !== undefined)) &&
        ((existing.request_epoch ?? null) === (requestEpoch ?? null) ||
          (endedRetryRequestEpoch !== undefined && existing.request_epoch === endedRetryRequestEpoch));
      if (offSameAdmittedIdentity && existing !== null && existing !== undefined) return mapJob(existing);
      // A review cancelled because its pull request became a draft or was
      // closed owns nothing: the same request observed on the ready, open
      // head runs it again.
      const ownsEvidenceEpoch =
        existing !== null &&
        existing !== undefined &&
        !(
          existing.state === "CANCELLED" &&
          (existing.completion_code === "pull_request_draft" || existing.completion_code === "pull_request_closed")
        ) &&
        [
          epoch,
          ...(endedRetryRequestEpoch === undefined ? [] : [{ ...epoch, requestEpoch: endedRetryRequestEpoch }]),
        ].some(
          (candidate) =>
            existing.evidence_epoch === evidenceEpoch(candidate).digest ||
            (baseFingerprint !== undefined &&
              fingerprint !== baseFingerprint &&
              existing.evidence_epoch === evidenceEpoch({ ...candidate, ciFingerprint: baseFingerprint }).digest &&
              this.reviewJobRanAfterLatestCiRevocation(repository, existing)),
        );
      if (existing !== null && existing !== undefined && ownsEvidenceEpoch) {
        // Equivalent CI rediscovery advances the queued job's authorization
        // pointer without advancing its evidence epoch. Otherwise the claim
        // query rejects the job because its older snapshot has a newer sibling.
        if (existing.state === "QUEUED") {
          this.database.sqlite
            .query(
              `UPDATE review_jobs SET ci_snapshot_id = ?, ci_fingerprint = ?, retry_not_before = CASE
                WHEN completion_code IN ('remote_not_started','remote_drained_without_result') AND EXISTS (
                  SELECT 1 FROM remote_prestart_admission_receipts receipt JOIN review_runs run ON run.id=receipt.claim_token
                  WHERE run.job_id=review_jobs.id AND run.evidence_epoch IS review_jobs.evidence_epoch
                    AND run.request_epoch IS review_jobs.request_epoch
                ) THEN retry_not_before ELSE NULL END WHERE id = ? AND state = 'QUEUED'`,
            )
            .run(resolvedSnapshotId, fingerprint ?? null, existing.id);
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
            resolvedSnapshotId,
            epoch.digest,
            requestEpoch ?? null,
            fingerprint ?? null,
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
          ...(fingerprint === undefined ? {} : { ciFingerprint: fingerprint }),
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
        ...(fingerprint === undefined ? {} : { ciFingerprint: fingerprint }),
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
          resolvedSnapshotId,
          job.state,
          job.priority,
          job.requestedAt,
          epoch.digest,
          requestEpoch ?? null,
          fingerprint ?? null,
          policyDigest,
          descriptionIdentity.observedDescriptionDigest ?? null,
          descriptionIdentity.projectionDigest ?? null,
          effectiveAuthority,
        );
      return job;
    });
  }

  /** Remote claims start with the preparation deadline, not the local/publication lease. */
  claimNextReviewJob(leaseMs = DEFAULT_LEASE_MS, preparationMs = REMOTE_PREPARATION_LEASE_MS): ReviewJob | null {
    if (!Number.isSafeInteger(preparationMs) || preparationMs <= 0 || preparationMs > REMOTE_PREPARATION_LEASE_MS)
      throw new TypeError("Invalid remote preparation duration");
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
      // Delayed CI writers may have inserted a fresh queued row for a stopped
      // head. Close those rows before the claim query can allocate a lease;
      // other heads of the PR are not stopped.
      const timestamp = now();
      for (const stop of readActiveOperatorStops(this.database)) {
        this.database.sqlite
          .query(
            `UPDATE review_jobs
             SET state = 'CANCELLED', finished_at = COALESCE(finished_at, ?),
               error = ?, completion_code = ?, heartbeat_at = NULL,
               lease_expires_at = NULL, claim_token = NULL
             WHERE repository_id = ? AND pull_request_number = ? AND lower(head_sha) = lower(?)
               AND state = 'QUEUED'
               AND NOT EXISTS (
                 SELECT 1 FROM action_reservations AS actions
                 WHERE actions.owner_job_id = review_jobs.id
                   AND actions.owner_job_epoch IS review_jobs.evidence_epoch
                   AND actions.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED','ABSENT')
               )`,
          )
          .run(timestamp, stop.reason, "operator_stopped", stop.repositoryId, stop.pullRequestNumber, stop.headSha);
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
          AND ${INVALID_CLAIM_DESCRIPTION_SQL}`)
        .run(timestamp);
      this.releaseUndispatchedComputeReservations(timestamp);
      if (this.computeEnvironments.admissionHold().held) return null;
      const preparations = this.computeEnvironments.remotePreparations();
      const eligible = this.computeEnvironments
        .listEligible(timestamp)
        .filter((environment) => preparations.hasRoom(environment.id));
      // Pick the execution environment from its existing priority, occupancy
      // and durable round-robin order. Repository room no longer varies by
      // environment, so this choice is independent of the selected job.
      const chooseEnvironment = (): (typeof eligible)[number] | null => {
        const preferred = eligible[0];
        if (preferred === undefined) return null;
        const occupied = (row: typeof preferred) => row.running + row.reserved + row.unresolved;
        const ties = eligible.filter(
          (row) =>
            row.priority === preferred.priority &&
            occupied(row) * preferred.laneLimit === occupied(preferred) * row.laneLimit,
        );
        // Durable round-robin among exact priority/occupancy ties. The last
        // reservation's rowid survives restarts and is read under this writer.
        const last = this.database.sqlite
          .query<{ environment_id: string }, [string]>(`SELECT environment_id
          FROM compute_environment_reservations WHERE environment_id IN (SELECT value FROM json_each(?))
          ORDER BY rowid DESC LIMIT 1`)
          .get(JSON.stringify(ties.map((row) => row.id)));
        if (!last) return preferred;
        return ties[(ties.findIndex((row) => row.id === last.environment_id) + 1) % ties.length]!;
      };
      const selectedEnvironment = chooseEnvironment();
      const fairEnvironment =
        selectedEnvironment !== null && selectedEnvironment.id !== "local" ? selectedEnvironment : null;
      // Resolve latest CI once per queued job. Correlating MAX(rowid) to each
      // historical snapshot instead makes candidate claims quadratic in that
      // PR's history while the immediate transaction excludes other writers.
      // Without compute, consider only sealed publication owners. CROSS JOIN
      // keeps that plan rooted in the indexed seals, not a priority-ordered
      // scan of every ordinary queued job on each empty poll.
      const linearQuery = this.database.sqlite.query<
        ClaimJobRow,
        [string, number, number]
      >(`SELECT ${CLAIM_JOB_COLUMNS_SQL}
      FROM ${
        eligible.length > 0
          ? "review_jobs"
          : `action_reservations AS sealed
        JOIN review_publication_intents AS intents ON intents.id = sealed.publication_intent_id
        CROSS JOIN review_jobs ON review_jobs.id = sealed.owner_job_id`
      }
      ${CLAIM_LATEST_CI_JOIN_SQL}
      WHERE review_jobs.state = 'QUEUED'
        AND ${CLAIM_QUEUE_HOLDS_SQL}
        AND ${
          eligible.length > 0
            ? "1"
            : `sealed.state IN ('PENDING','DEFERRED','RELEASED','RESERVED')
          AND sealed.publication_protocol IS NULL AND sealed.publication_target IS NULL
          AND sealed.post_fenced_at IS NULL AND sealed.confirmed_at IS NULL AND sealed.absent_at IS NULL
          AND intents.identity_version = 2 AND intents.channel = 'review' AND intents.source_tree_id IS NULL
          AND intents.state IN ('PENDING','DEFERRED','RELEASED','ACTIVE')`
        }
        AND ${CLAIM_AUTHORITY_SQL}
      ORDER BY review_jobs.priority DESC, review_jobs.requested_at,
        review_jobs.rowid, review_jobs.id LIMIT ? OFFSET ?`);
      // On an SSH host, read each repository's leading SQL-eligible candidate
      // with its preparation occupancy and least-recent assignment. Fairness
      // metadata is aggregated once for the claim; when JS rejects a leader,
      // only that repository advances in SQL. Fewer unstarted preparations go
      // first, then the least recently assigned repository (durable reservation
      // rowid, including started/released history), then existing priority/FIFO.
      const fairQuery = this.database.sqlite.query<FairClaimJobRow, [string, string, string]>(`WITH ranked AS (
        SELECT ${CLAIM_JOB_COLUMNS_SQL}, review_jobs.rowid AS candidate_rowid,
          ROW_NUMBER() OVER repo_order AS repo_rank
        FROM review_jobs
        ${CLAIM_LATEST_CI_JOIN_SQL}
        WHERE review_jobs.state = 'QUEUED'
          AND ${CLAIM_QUEUE_HOLDS_SQL}
          AND ${CLAIM_AUTHORITY_SQL}
          AND ${CLAIM_SSH_CANDIDATE_SCOPE_SQL}
        WINDOW repo_order AS (PARTITION BY review_jobs.repository_id
          ORDER BY review_jobs.priority DESC, review_jobs.requested_at, review_jobs.rowid, review_jobs.id)
      ), preparations AS (
        SELECT job.repository_id, count(*) AS preparation_count
        FROM compute_environment_reservations r JOIN review_jobs job ON job.id=r.job_id
        WHERE r.environment_id=? AND r.state<>'RELEASED' AND r.started_at IS NULL
          AND (r.state<>'RESERVED' OR (job.state='RUNNING' AND job.claim_token=r.claim_token))
        GROUP BY job.repository_id
      ), assignments AS (
        SELECT job.repository_id, MAX(r.rowid) AS last_rowid
        FROM compute_environment_reservations r JOIN review_jobs job ON job.id=r.job_id
        WHERE r.environment_id=? GROUP BY job.repository_id
      )
      SELECT ranked.*, COALESCE(preparations.preparation_count,0) AS preparation_count,
        COALESCE(assignments.last_rowid,0) AS last_rowid
      FROM ranked
      LEFT JOIN preparations ON preparations.repository_id = ranked.repository_id
      LEFT JOIN assignments ON assignments.repository_id = ranked.repository_id
      WHERE ranked.repo_rank = 1
      ORDER BY COALESCE(preparations.preparation_count,0) ASC, COALESCE(assignments.last_rowid,0) ASC,
        ranked.priority DESC, ranked.requested_at, ranked.candidate_rowid, ranked.id`);
      const nextRepoLeaderQuery = this.database.sqlite.query<ClaimCandidateRow, [string, string, string]>(
        `SELECT ${CLAIM_JOB_COLUMNS_SQL}, review_jobs.rowid AS candidate_rowid
      FROM review_jobs
      ${CLAIM_LATEST_CI_JOIN_SQL}
      WHERE review_jobs.state = 'QUEUED'
        AND review_jobs.repository_id = ?
        AND ${CLAIM_QUEUE_HOLDS_SQL}
        AND ${CLAIM_AUTHORITY_SQL}
        AND review_jobs.id NOT IN (SELECT value FROM json_each(?))
        AND ${CLAIM_SSH_CANDIDATE_SCOPE_SQL}
      ORDER BY review_jobs.priority DESC, review_jobs.requested_at, review_jobs.rowid, review_jobs.id
      LIMIT 1`,
      );
      // Materialize a bounded page before checking seals. An open SQLite
      // cursor here can retain a stale snapshot across later claim writers.
      const pageSize = eligible.length > 0 ? 1 : 16;
      function* candidates() {
        for (let offset = 0; ; offset += pageSize) {
          const page = linearQuery.all(timestamp, pageSize, offset);
          yield* page;
          if (page.length < pageSize) return;
        }
      }
      type CandidateOutcome =
        | {
            readonly kind: "selected";
            readonly job: ClaimJobRow;
            readonly epoch: ReviewEvidenceEpoch;
            readonly publicationOnly: boolean;
          }
        | { readonly kind: "skip" }
        | { readonly kind: "restart" }
        | { readonly kind: "stop" };
      const evaluateCandidate = (job: ClaimJobRow): CandidateOutcome => {
        const requirePassedCi = job.require_passed_ci === 1;
        const sealedFingerprint = requirePassedCi
          ? job.authorization_fingerprint
          : (job.authorization_fingerprint ?? job.ci_fingerprint ?? optionalCiFingerprint(job.head_sha, job.base_sha));
        const evidenceSnapshotId = requirePassedCi
          ? job.authorization_id
          : (job.authorization_id ?? job.ci_snapshot_id);
        const epoch = this.getReviewEvidenceEpoch(
          job.repository_id,
          job.pull_request_number,
          job.head_sha,
          {
            baseSha: job.base_sha,
            reviewConfigId: job.review_config_id,
            ...(job.request_epoch !== null && job.request_epoch !== undefined
              ? { requestEpoch: job.request_epoch }
              : {}),
            ...(job.policy_digest === null || job.policy_digest === undefined
              ? {}
              : { policyDigest: job.policy_digest }),
            ...(sealedFingerprint === null ? {} : { ciFingerprint: sealedFingerprint }),
            ...(job.observed_description_digest === null || job.observed_description_digest === undefined
              ? {}
              : { observedDescriptionDigest: job.observed_description_digest }),
            ...(job.projection_digest === null || job.projection_digest === undefined
              ? {}
              : { projectionDigest: job.projection_digest }),
          },
          evidenceSnapshotId,
        );
        // Only exact sealed publication recovery may cross a management pause.
        // The candidate scan continues so a paused repository cannot starve others.
        const publicationOnly =
          job.evidence_epoch === epoch.digest &&
          job.ci_fingerprint === sealedFingerprint &&
          this.hasRecoverableSealedReview(job.id);
        const sealedRecovery = this.hasSealedRecoveryLineage(job);
        // A recovered seal is never authority for a fresh controller run.
        // Retire stale evidence without touching its publication fence. Linear
        // pagination restarts; SSH advances only this repository in the call.
        if (sealedRecovery && (job.evidence_epoch !== epoch.digest || job.ci_fingerprint !== sealedFingerprint)) {
          this.database.sqlite
            .query(`UPDATE review_jobs SET state='CANCELLED',finished_at=?,
              error='superseded_evidence_epoch',completion_code='superseded_evidence_epoch',retry_not_before=NULL
              WHERE id=? AND state='QUEUED'`)
            .run(timestamp, job.id);
          return { kind: "restart" };
        }
        if (sealedRecovery && !publicationOnly) return { kind: "skip" };
        if (job.managed === 0 && !publicationOnly) return { kind: "skip" };
        // A no-start retry belongs to the exact authority that earned its
        // infra budget. A newer CI snapshot is not permission to rewrite that
        // authority at claim time; ordinary rediscovery may admit it separately.
        const pendingPrestart =
          job.completion_code === "remote_not_started" || job.completion_code === "remote_drained_without_result"
            ? this.database.sqlite
                .query<{ ci_fingerprint: string | null }, [string, string | null, string | null]>(
                  `SELECT run.ci_fingerprint FROM remote_prestart_admission_receipts receipt
                 JOIN review_runs run ON run.id=receipt.claim_token
                 WHERE run.job_id=? AND run.evidence_epoch IS ? AND run.request_epoch IS ?
                 ORDER BY run.attempt DESC LIMIT 1`,
                )
                .get(job.id, job.evidence_epoch ?? null, job.request_epoch ?? null)
            : null;
        if (
          pendingPrestart &&
          (job.evidence_epoch !== epoch.digest || pendingPrestart.ci_fingerprint !== sealedFingerprint)
        ) {
          this.database.sqlite
            .query(`UPDATE review_jobs SET state='CANCELLED',finished_at=?,
            error='superseded_evidence_epoch',completion_code='superseded_evidence_epoch',retry_not_before=NULL
            WHERE id=? AND state='QUEUED'`)
            .run(timestamp, job.id);
          // Linear pagination restarts on the next poll after removing a row;
          // SSH advances only this repository in the same call.
          return { kind: "stop" };
        }
        if (selectedEnvironment === null && !publicationOnly) return { kind: "skip" };
        return { kind: "selected", job, epoch, publicationOnly };
      };
      let selected: { job: ClaimJobRow; epoch: ReviewEvidenceEpoch; publicationOnly: boolean } | undefined;
      if (fairEnvironment === null) {
        let candidateIterator = candidates();
        for (let next = candidateIterator.next(); !next.done; next = candidateIterator.next()) {
          const outcome = evaluateCandidate(next.value);
          if (outcome.kind === "stop") return null;
          if (outcome.kind === "restart") {
            candidateIterator = candidates();
            continue;
          }
          if (outcome.kind === "skip") continue;
          selected = outcome;
          break;
        }
      } else {
        const fairStates = fairQuery.all(timestamp, fairEnvironment.id, fairEnvironment.id).map((row) => ({
          repositoryId: row.repository_id,
          preparationCount: row.preparation_count,
          lastRowId: row.last_rowid,
          skippedJobIds: [] as string[],
          leader: row as ClaimCandidateRow | null,
        }));
        const compareRepositories = (left: (typeof fairStates)[number], right: (typeof fairStates)[number]): number => {
          const leftLeader = left.leader!;
          const rightLeader = right.leader!;
          return (
            left.preparationCount - right.preparationCount ||
            left.lastRowId - right.lastRowId ||
            rightLeader.priority - leftLeader.priority ||
            (leftLeader.requested_at < rightLeader.requested_at
              ? -1
              : leftLeader.requested_at > rightLeader.requested_at
                ? 1
                : 0) ||
            leftLeader.candidate_rowid - rightLeader.candidate_rowid ||
            (leftLeader.id < rightLeader.id ? -1 : leftLeader.id > rightLeader.id ? 1 : 0)
          );
        };
        for (;;) {
          let bestIndex = -1;
          for (let index = 0; index < fairStates.length; index += 1) {
            const state = fairStates[index]!;
            if (state.leader === null) continue;
            if (bestIndex === -1 || compareRepositories(state, fairStates[bestIndex]!) < 0) bestIndex = index;
          }
          if (bestIndex === -1) break;
          const state = fairStates[bestIndex]!;
          const job = state.leader!;
          const outcome = evaluateCandidate(job);
          if (outcome.kind === "selected") {
            selected = outcome;
            break;
          }
          // A stale cancellation or skip advances only this repository; cached
          // fairness occupancy and assignment history stay fixed for the call.
          state.skippedJobIds.push(job.id);
          state.leader =
            nextRepoLeaderQuery.get(state.repositoryId, timestamp, JSON.stringify(state.skippedJobIds)) ?? null;
        }
      }
      if (!selected) return null;
      const { job, epoch, publicationOnly } = selected;
      const sealedFingerprint =
        job.require_passed_ci === 1
          ? job.authorization_fingerprint
          : (job.authorization_fingerprint ?? job.ci_fingerprint ?? optionalCiFingerprint(job.head_sha, job.base_sha));
      const evidenceSnapshotId =
        job.require_passed_ci === 1 ? job.authorization_id : (job.authorization_id ?? job.ci_snapshot_id);
      const claimJob: JobRow = {
        ...job,
        evidence_epoch: epoch.digest,
        request_epoch: epoch.requestEpoch ?? null,
        ci_fingerprint: sealedFingerprint,
        completion_code: null,
        retry_not_before: null,
      };
      // Sealed recovery never reserves a lane, even when compute capacity is available.
      const environment = publicationOnly ? null : selectedEnvironment;
      if (!publicationOnly && !environment) return null;
      this.database.sqlite
        .query(
          "UPDATE review_jobs SET ci_snapshot_id = ?, evidence_epoch = ?, request_epoch = ?, ci_fingerprint = ?, completion_code = NULL, error = NULL WHERE id = ? AND state = 'QUEUED'",
        )
        .run(evidenceSnapshotId, epoch.digest, epoch.requestEpoch ?? null, sealedFingerprint, job.id);
      const startedAt = now();
      const remotePreparation = environment !== null && environment.id !== "local";
      const expiresAt = leaseExpiry(remotePreparation ? preparationMs : leaseMs, Date.parse(startedAt));
      const claimToken = randomUUID();
      const result = this.database.sqlite
        .query(
          "UPDATE review_jobs SET state = 'RUNNING', started_at = ?, heartbeat_at = ?, lease_expires_at = ?, claim_token = ?, error = NULL, completion_code = NULL, retry_not_before = NULL WHERE id = ? AND state = 'QUEUED' RETURNING id",
        )
        .all(startedAt, remotePreparation ? null : startedAt, expiresAt, claimToken, job.id);
      if (result.length !== 1) return null;
      this.database.sqlite
        .query(
          "INSERT INTO review_runs (id, job_id, attempt, state, started_at, evidence_epoch, request_epoch, ci_fingerprint, phase) VALUES (?, ?, ?, 'RUNNING', ?, ?, ?, ?, ?)",
        )
        .run(
          claimToken,
          job.id,
          this.nextAttempt(job.id),
          startedAt,
          claimJob.evidence_epoch ?? null,
          claimJob.request_epoch ?? null,
          claimJob.ci_fingerprint ?? null,
          publicationOnly ? "publication_recovery" : "controller",
        );
      if (
        environment &&
        !this.computeEnvironments.reserve({
          jobId: job.id,
          claimToken,
          environmentId: environment.id,
          configurationRevision: environment.revision,
        })
      )
        throw new Error("Compute environment reservation lost atomic admission");
      const reservation = environment
        ? this.computeEnvironments.listReservations(environment.id).find((row) => row.claimToken === claimToken)
        : undefined;
      return {
        ...mapJob(claimJob),
        state: "RUNNING",
        claimToken,
        environmentId: environment?.id ?? "local",
        ...(reservation?.agentIncarnation == null ? {} : { environmentIncarnation: reservation.agentIncarnation }),
        ...(publicationOnly ? { publicationOnly: true } : {}),
        ...(remotePreparation ? { preparationDeadline: expiresAt } : {}),
      };
    });
  }
  /** Requeues may change diagnostics, but cannot turn recovered publication into compute. */
  private hasSealedRecoveryLineage(job: JobRow): boolean {
    // Normal lease recovery uses the same diagnostic code and still permits
    // manual promotion. Only an operator exclusion forbids a fresh analysis.
    if (job.evidence_epoch == null) return false;
    return (
      this.database.sqlite
        .query(`SELECT 1 FROM review_runs r JOIN environment_requeue_items i
          ON i.job_id=r.job_id AND i.claim_token=r.id AND i.attempt=r.attempt
        WHERE r.job_id=? AND r.evidence_epoch=? AND r.outcome_code='sealed_result_recovery'
          AND i.state='excluded' AND i.reason='completed_or_publication_owned' LIMIT 1`)
        .get(job.id, job.evidence_epoch) !== null
    );
  }

  /** A sealed payload is reusable only in its original evidence epoch, before POST. */
  protected hasRecoverableSealedReview(jobId: string, requireAcceptedRemoteResult = true): boolean {
    const rows = this.database.sqlite
      .query<
        {
          body: string;
          body_digest: string;
          source_snapshot_digest: string;
          accepted_synthesis_digest: string;
        },
        [string, number]
      >(`SELECT i.body, i.body_digest, i.source_snapshot_digest, i.accepted_synthesis_digest
      FROM review_jobs j JOIN review_publication_intents i ON i.repository_id=j.repository_id
        AND i.pull_request_number=j.pull_request_number AND i.head_sha=j.head_sha AND i.base_sha=j.base_sha
        AND i.evidence_epoch=j.evidence_epoch AND i.request_epoch IS j.request_epoch
        AND i.ci_fingerprint IS j.ci_fingerprint AND i.review_config_id=j.review_config_id
        AND i.policy_digest=j.policy_digest AND i.observed_description_digest=j.observed_description_digest
        AND i.projection_digest=j.projection_digest
      JOIN action_reservations a ON a.publication_intent_id=i.id
      WHERE j.id=? AND i.identity_version=2 AND i.channel='review' AND i.source_tree_id IS NULL
        AND i.state IN ('PENDING','DEFERRED','RELEASED','ACTIVE')
        AND a.state IN ('PENDING','DEFERRED','RELEASED','RESERVED')
        AND a.owner_job_id=j.id AND a.owner_job_epoch=j.evidence_epoch
        AND a.identity_digest=i.identity_digest AND a.action_key=i.action_key
        AND a.publication_protocol IS NULL AND a.publication_target IS NULL
        AND a.post_fenced_at IS NULL AND a.confirmed_at IS NULL AND a.absent_at IS NULL
        -- A remote seal is only a validation candidate until its exact attempt
        -- has a durable acceptance receipt. Local seal-only recovery is unchanged.
        AND (? = 0 OR NOT EXISTS (
          SELECT 1 FROM compute_environment_reservations r
          WHERE r.claim_token=a.owner_claim_token AND r.job_id=j.id AND r.environment_id<>'local'
            AND (r.started_at IS NULL OR r.accepted_at IS NULL OR r.seal_identity_digest IS NOT i.identity_digest)
        ))`)
      .all(jobId, requireAcceptedRemoteResult ? 1 : 0);
    return (
      rows.length === 1 &&
      sha256Hex(rows[0]!.body) === rows[0]!.body_digest &&
      /^[a-f0-9]{64}$/.test(rows[0]!.source_snapshot_digest) &&
      /^[a-f0-9]{64}$/.test(rows[0]!.accepted_synthesis_digest)
    );
  }

  /** Retire a claim without a validator/result consumer. This says nothing about remote execution or result absence. */
  cancelUnrestoredComputeAttempt(jobId: string, claimToken: string): boolean {
    return this.database.transaction(() => {
      if (this.hasFencedReviewPost(jobId)) return false;
      const timestamp = now();
      const changed = this.database.sqlite
        .query(`UPDATE review_jobs SET state='CANCELLED',finished_at=?,
        error='controller_context_lost',completion_code='controller_context_lost',retry_not_before=NULL,
        heartbeat_at=NULL,lease_expires_at=NULL,claim_token=NULL
        WHERE id=? AND claim_token=? AND state='RUNNING'
          AND EXISTS (SELECT 1 FROM compute_environment_reservations r WHERE r.job_id=review_jobs.id
            AND r.claim_token=? AND r.environment_id<>'local' AND r.accepted_at IS NULL)
          AND EXISTS (SELECT 1 FROM review_runs run WHERE run.id=? AND run.job_id=review_jobs.id AND run.state='RUNNING')
        RETURNING id`)
        .get(timestamp, jobId, claimToken, claimToken, claimToken);
      if (changed === null) return false;
      this.database.sqlite
        .query(`UPDATE review_runs SET state='CANCELLED',finished_at=?,error='controller_context_lost',
        outcome_kind='claim_cancelled',outcome_code='controller_context_lost',phase='reconciliation'
        WHERE id=? AND job_id=? AND state='RUNNING'`)
        .run(timestamp, claimToken, jobId);
      return true;
    });
  }

  /** Terminalize the exact current claim only on positive physical termination and no-result evidence. */
  convergeRemoteReviewDrain(input: RemoteReviewDrainConvergence, observedPhase?: string): boolean {
    if (
      input.attemptId !== input.claimToken ||
      input.environmentId === "local" ||
      input.noResult !== true ||
      (input.evidence !== "not_started" && input.evidence !== "supervisor_drained")
    )
      return false;
    const { jobId, claimToken, evidence, admissionReceipt } = input;
    if (
      admissionReceipt &&
      (admissionReceipt.attemptId !== claimToken ||
        admissionReceipt.descriptorDigest !== input.descriptorDigest ||
        admissionReceipt.environmentId !== input.environmentId ||
        admissionReceipt.agentId !== input.agentId ||
        admissionReceipt.agentIncarnation !== input.agentIncarnation ||
        (admissionReceipt.decision !== "admitted" && admissionReceipt.decision !== "never_admit") ||
        typeof admissionReceipt.closedNoResult !== "boolean")
    )
      return false;
    // Retrying cannot repair a login or repository access, so the operator is told at once.
    const unreadable = input.sourceFailure === "unreadable";
    const code = unreadable
      ? "remote_source_unreadable"
      : evidence === "not_started"
        ? "remote_not_started"
        : "remote_drained_without_result";
    return this.database.transaction(() => {
      const exact = this.database.sqlite
        .query<
          { job_state: JobState; run_state: JobState; job_claim: string | null; run_code: string | null },
          [string, string, string, string, string, string]
        >(`SELECT j.state AS job_state,j.claim_token AS job_claim,run.state AS run_state,run.outcome_code AS run_code
        FROM compute_environment_reservations r
        JOIN review_runs run ON run.id=r.claim_token AND run.job_id=r.job_id
        JOIN review_jobs j ON j.id=r.job_id AND j.evidence_epoch IS run.evidence_epoch
          AND j.request_epoch IS run.request_epoch AND j.ci_fingerprint IS run.ci_fingerprint
        WHERE r.claim_token=? AND r.job_id=? AND r.environment_id=? AND r.agent_id=?
          AND r.agent_incarnation=? AND r.descriptor_digest=? AND r.state NOT IN ('RESERVED','RESULT_ACCEPTED')
          AND r.accepted_at IS NULL AND r.result_digest IS NULL AND r.seal_identity_digest IS NULL
          AND NOT EXISTS (SELECT 1 FROM compute_negative_result_receipts n WHERE n.claim_token=r.claim_token)
          AND NOT EXISTS (SELECT 1 FROM compute_orphan_result_receipts o WHERE o.claim_token=r.claim_token)
          AND NOT EXISTS (SELECT 1 FROM remote_worktree_custody c WHERE c.claim_token=r.claim_token
            AND c.result_digest IS NOT NULL)`)
        .get(claimToken, jobId, input.environmentId, input.agentId, input.agentIncarnation, input.descriptorDigest);
      if (!exact || this.hasFencedReviewPost(jobId)) return false;
      if (exact.job_state === "FAILED" && exact.run_state === "FAILED" && exact.run_code === code)
        return this.computeEnvironments.recordReservationDrain(claimToken, input);
      if (exact.job_state !== "RUNNING" || exact.job_claim !== claimToken || exact.run_state !== "RUNNING")
        return false;
      const prestart = admissionReceipt?.decision === "never_admit" && admissionReceipt.closedNoResult;
      if (prestart && this.hasRecoverableSealedReview(jobId)) return false;
      // A positive admission receipt is independent of physical drain. Contradictory
      // controller start evidence must never be promoted into a retry.
      const eligible =
        prestart &&
        this.database.sqlite
          .query(`SELECT 1 FROM review_jobs j
        JOIN repositories repo ON repo.id=j.repository_id
        JOIN compute_environment_reservations r ON r.claim_token=j.claim_token
        JOIN review_runs run ON run.id=r.claim_token
        LEFT JOIN ci_snapshots ci ON ci.rowid=(SELECT max(latest.rowid) FROM ci_snapshots latest
          WHERE latest.repository_id=j.repository_id AND latest.pull_request_number=j.pull_request_number)
        WHERE j.id=? AND r.started_at IS NULL AND j.lease_expires_at>?
          AND (repo.require_passed_ci = 0 OR (
            ci.id IS NOT NULL
            AND lower(ci.head_sha)=lower(j.head_sha) AND ci.authorization_fingerprint IS NOT NULL
            AND ci.authorization_fingerprint IS j.ci_fingerprint
            AND (j.request_authority='manual' OR (ci.running=0 AND ci.status='PASSED'
              AND ci.ci_evaluator_version=1 AND ci.rollup_state='SUCCESS' AND ci.ci_policy_result='SATISFIED'))
            AND (j.request_authority='manual' OR
              (ci.review_config_id IS repo.review_config_id AND ci.policy_digest IS repo.policy_digest))
          ))
          AND NOT EXISTS (SELECT 1 FROM remote_worktree_custody custody WHERE custody.claim_token=r.claim_token
            AND custody.state<>'RECLAIMED')
          AND repo.review_config_id IS NOT NULL AND repo.review_config_id=j.review_config_id
          AND repo.policy_digest IS NOT NULL AND repo.policy_digest=j.policy_digest
          AND NOT EXISTS (SELECT 1 FROM active_local_unknown_result_holds_v1 h WHERE h.repository_id=j.repository_id
            AND h.pull_request_number=j.pull_request_number AND lower(h.head_sha)=lower(j.head_sha))
          AND NOT EXISTS (SELECT 1 FROM review_requests req WHERE req.repository_id=j.repository_id
            AND req.pull_request_number=j.pull_request_number AND j.request_authority<>'manual'
            AND (req.cleared_at IS NOT NULL OR req.request_epoch IS NOT j.request_epoch
              OR req.request_authority IS NOT j.request_authority OR lower(req.head_sha)<>lower(j.head_sha)))
          AND NOT EXISTS (SELECT 1 FROM review_requests req WHERE req.repository_id=j.repository_id
            AND req.pull_request_number=j.pull_request_number AND j.request_authority='manual'
            AND req.observed_at>run.started_at AND (req.request_epoch IS NOT j.request_epoch
              OR req.request_authority IS NOT j.request_authority OR req.cleared_at IS NOT NULL
              OR lower(req.head_sha)<>lower(j.head_sha)))
          AND NOT EXISTS (SELECT 1 FROM review_description_snapshots d
            WHERE d.rowid=(SELECT latest.rowid FROM review_description_snapshots latest
              WHERE latest.repository_id=j.repository_id AND latest.pull_request_number=j.pull_request_number
              ORDER BY latest.observed_at DESC,latest.rowid DESC LIMIT 1)
              AND (lower(d.head_sha)<>lower(j.head_sha) OR lower(d.base_sha)<>lower(j.base_sha)
                OR d.observed_description_digest IS NOT j.observed_description_digest
                OR d.projection_digest IS NOT j.projection_digest))`)
          .get(jobId, now()) !== null;
      if (!this.computeEnvironments.recordReservationDrain(claimToken, input)) return false;
      // The receipt establishes this failure even when the in-memory task is gone.
      // Commit it with the exact transition, preserving any earlier observation.
      this.recordRemoteAttemptFirstFailure(
        jobId,
        claimToken,
        observedPhase,
        input.sourceFailure
          ? `source_${input.sourceFailure}`
          : evidence === "not_started"
            ? "remote_not_started"
            : "remote_no_result",
      );
      const timestamp = now();
      if (eligible && admissionReceipt) {
        const prior = this.database.sqlite
          .query<{ count: number }, [string, string]>(`SELECT count(*) AS count
          FROM remote_prestart_admission_receipts p JOIN review_runs prior ON prior.id=p.claim_token
          JOIN review_runs current ON current.id=? AND current.job_id=prior.job_id
          WHERE prior.job_id=? AND prior.evidence_epoch IS current.evidence_epoch
            AND prior.request_epoch IS current.request_epoch AND prior.ci_fingerprint IS current.ci_fingerprint`)
          .get(claimToken, jobId)!.count;
        this.database.sqlite
          .query("INSERT INTO remote_prestart_admission_receipts VALUES (?,?,?)")
          .run(claimToken, canonicalizeJson(admissionReceipt), timestamp);
        const delay = REMOTE_PREPARATION_RETRY_DELAYS_MS[prior];
        const terminal = unreadable || delay === undefined;
        const disposition = terminal && !unreadable ? "remote_prestart_retry_exhausted" : code;
        const updated = this.database.sqlite
          .query(`UPDATE review_jobs SET state=?,started_at=CASE WHEN ? THEN started_at ELSE NULL END,
          finished_at=?,error=?,completion_code=?,retry_not_before=?,heartbeat_at=NULL,lease_expires_at=NULL,claim_token=NULL
          WHERE id=? AND state='RUNNING' AND claim_token=? RETURNING id`)
          .get(
            terminal ? "FAILED" : "QUEUED",
            terminal ? 1 : 0,
            terminal ? timestamp : null,
            disposition,
            disposition,
            terminal ? null : leaseExpiry(delay, Date.parse(timestamp)),
            jobId,
            claimToken,
          );
        if (!updated) throw new Error("Remote prestart retry lost its exact job transition");
        const run = this.database.sqlite
          .query(`UPDATE review_runs SET state=?,finished_at=?,error=?,outcome_kind='runtime_failure',
          outcome_code=?,phase='reconciliation' WHERE id=? AND job_id=? AND state='RUNNING' RETURNING id`)
          .get(terminal ? "FAILED" : "CANCELLED", timestamp, code, code, claimToken, jobId);
        if (!run) throw new Error("Remote prestart retry lost its exact run transition");
        if (terminal) this.notifyReviewFailed(jobId, disposition, timestamp);
        return true;
      }
      // Expiry permits terminalizing the exact claim, but without admission proof
      // never grants a successor execution.

      const job = this.database.sqlite
        .query(`UPDATE review_jobs SET state='FAILED',finished_at=?,error=?,completion_code=?,retry_not_before=NULL,
        heartbeat_at=NULL,lease_expires_at=NULL,claim_token=NULL
        WHERE id=? AND state='RUNNING' AND claim_token=? RETURNING id`)
        .get(timestamp, code, code, jobId, claimToken);
      if (job === null) throw new Error("Remote drain lost its exact job transition");
      const run = this.database.sqlite
        .query(`UPDATE review_runs SET state='FAILED',finished_at=?,error=?,outcome_kind='runtime_failure',
        outcome_code=?,phase='reconciliation' WHERE id=? AND job_id=? AND state='RUNNING' RETURNING id`)
        .get(timestamp, code, code, claimToken, jobId);
      if (run === null) throw new Error("Remote drain lost its exact run transition");
      this.notifyReviewFailed(jobId, code, timestamp);
      return true;
    });
  }

  /** Transport retirement only; neither acceptance, checkout deletion, nor physical drain authority. */
  recordOrphanComputeResult(input: Omit<OrphanComputeResultReceipt, "receivedAt">): boolean {
    if (
      input.environmentId === "local" ||
      !input.agentId ||
      input.agentId.length > 255 ||
      !input.agentIncarnation ||
      input.agentIncarnation.length > 255 ||
      ![input.descriptorDigest, input.resultDigest].every((value) => /^[a-f0-9]{64}$/.test(value))
    )
      return false;
    return this.database.transaction(() => {
      const existing = this.readOrphanComputeResult(input.claimToken);
      if (existing)
        return (
          existing.jobId === input.jobId &&
          existing.environmentId === input.environmentId &&
          existing.agentId === input.agentId &&
          existing.agentIncarnation === input.agentIncarnation &&
          existing.descriptorDigest === input.descriptorDigest &&
          existing.resultDigest === input.resultDigest
        );
      if (this.hasFencedReviewPost(input.jobId)) return false;
      // Expired leases, RELEASED alone, not_started, and replacement agents supply no authority.
      // A lost start ACK needs original native supervisor drain, never synthetic start proof.
      const proof = this.database.sqlite
        .query(`SELECT 1 FROM compute_environment_reservations r
        JOIN compute_reservation_drains d ON d.claim_token=r.claim_token
        JOIN review_runs run ON run.id=r.claim_token AND run.job_id=r.job_id
        JOIN review_jobs j ON j.id=r.job_id
        WHERE r.claim_token=? AND r.job_id=? AND r.environment_id=? AND r.agent_id=?
          AND r.agent_incarnation=? AND r.descriptor_digest=? AND r.state='RELEASED'
          AND r.accepted_at IS NULL AND (r.started_at IS NOT NULL OR d.evidence='supervisor_drained')
          AND d.environment_id=r.environment_id AND d.agent_id=r.agent_id
          AND d.agent_incarnation=r.agent_incarnation AND d.descriptor_digest=r.descriptor_digest
          AND d.evidence IN ('authenticated_drain','supervisor_drained')
          AND run.state IN ('CANCELLED','FAILED','COMPLETED') AND run.finished_at IS NOT NULL
          AND NOT (j.state='RUNNING' AND j.claim_token IS r.claim_token)
          AND NOT EXISTS (SELECT 1 FROM compute_negative_result_receipts n WHERE n.claim_token=r.claim_token)
          AND NOT EXISTS (SELECT 1 FROM remote_unknown_result_receipts_v1 u WHERE u.claim_token=r.claim_token)`)
        .get(
          input.claimToken,
          input.jobId,
          input.environmentId,
          input.agentId,
          input.agentIncarnation,
          input.descriptorDigest,
        );
      if (!proof) return false;
      return (
        this.database.sqlite
          .query(`INSERT INTO compute_orphan_result_receipts
        (claim_token,job_id,environment_id,agent_id,agent_incarnation,descriptor_digest,result_digest,received_at)
        VALUES (?,?,?,?,?,?,?,?)`)
          .run(
            input.claimToken,
            input.jobId,
            input.environmentId,
            input.agentId,
            input.agentIncarnation,
            input.descriptorDigest,
            input.resultDigest,
            now(),
          ).changes === 1
      );
    });
  }

  readOrphanComputeResult(claimToken: string): OrphanComputeResultReceipt | null {
    const row = this.database.sqlite
      .query<
        {
          job_id: string;
          environment_id: string;
          agent_id: string;
          agent_incarnation: string;
          descriptor_digest: string;
          result_digest: string;
          received_at: string;
        },
        [string]
      >("SELECT * FROM compute_orphan_result_receipts WHERE claim_token=?")
      .get(claimToken);
    return row === null
      ? null
      : {
          claimToken,
          jobId: row.job_id,
          environmentId: row.environment_id,
          agentId: row.agent_id,
          agentIncarnation: row.agent_incarnation,
          descriptorDigest: row.descriptor_digest,
          resultDigest: row.result_digest,
          receivedAt: row.received_at,
        };
  }

  /** Retain an authenticated failure before ACK, without granting acceptance, lease, or drain authority. */
  recordNegativeComputeResult(input: Omit<NegativeComputeResultReceipt, "receivedAt">): boolean {
    const outcome = canonicalNegativeComputeOutcome(input.outcome);
    if (
      outcome === null ||
      input.environmentId === "local" ||
      typeof input.agentId !== "string" ||
      input.agentId.length < 1 ||
      input.agentId.length > 255 ||
      typeof input.agentIncarnation !== "string" ||
      input.agentIncarnation.length < 1 ||
      input.agentIncarnation.length > 255 ||
      ![input.descriptorDigest, input.resultDigest].every((value) => /^[a-f0-9]{64}$/.test(value))
    )
      return false;
    return this.database.transaction(() => {
      if (this.readOrphanComputeResult(input.claimToken)) return false;
      const existing = this.readNegativeComputeResult(input.claimToken);
      // An invalid stored outcome is never re-authorized for ACK nor replaced.
      if (!existing && this.hasNegativeComputeReceiptRow(input.claimToken)) return false;
      if (existing)
        return (
          existing.jobId === input.jobId &&
          existing.environmentId === input.environmentId &&
          existing.agentId === input.agentId &&
          existing.agentIncarnation === input.agentIncarnation &&
          existing.descriptorDigest === input.descriptorDigest &&
          existing.resultDigest === input.resultDigest &&
          canonicalNegativeComputeOutcome(existing.outcome) === outcome
        );
      const reservation = this.database.sqlite
        .query<
          {
            job_id: string;
            environment_id: string;
            agent_id: string | null;
            agent_incarnation: string | null;
            descriptor_digest: string | null;
            started_at: string | null;
            accepted_at: string | null;
            state: string;
          },
          [string]
        >("SELECT * FROM compute_environment_reservations WHERE claim_token=?")
        .get(input.claimToken);
      if (
        !reservation ||
        reservation.job_id !== input.jobId ||
        reservation.environment_id !== input.environmentId ||
        reservation.agent_id !== input.agentId ||
        reservation.agent_incarnation !== input.agentIncarnation ||
        reservation.descriptor_digest !== input.descriptorDigest ||
        reservation.started_at === null ||
        reservation.accepted_at !== null ||
        !["RUNNING", "UNRESOLVED", "RELEASED"].includes(reservation.state) ||
        !this.hasLiveReviewClaim(input.jobId, input.claimToken) ||
        this.hasFencedReviewPost(input.jobId)
      )
        return false;
      return (
        this.database.sqlite
          .query(`INSERT INTO compute_negative_result_receipts
          (claim_token,job_id,environment_id,agent_id,agent_incarnation,descriptor_digest,result_digest,outcome_json,received_at)
          VALUES (?,?,?,?,?,?,?,?,?)`)
          .run(
            input.claimToken,
            input.jobId,
            input.environmentId,
            input.agentId,
            input.agentIncarnation,
            input.descriptorDigest,
            input.resultDigest,
            outcome,
            now(),
          ).changes === 1
      );
    });
  }

  private hasNegativeComputeReceiptRow(claimToken: string): boolean {
    const row = this.database.sqlite
      .query<{ found: number }, [string]>("SELECT 1 AS found FROM compute_negative_result_receipts WHERE claim_token=?")
      .get(claimToken);
    return row !== null;
  }

  /**
   * Immutable negative ACK/recovery authority, independent of the current claim and occupancy.
   * A stored outcome outside the closed controller-authored set reads as absent, so it never
   * authorizes an ACK or a replayed outcome.
   */
  readNegativeComputeResult(claimToken: string): NegativeComputeResultReceipt | null {
    const row = this.database.sqlite
      .query<
        {
          job_id: string;
          environment_id: string;
          agent_id: string;
          agent_incarnation: string;
          descriptor_digest: string;
          result_digest: string;
          outcome_json: string;
          received_at: string;
        },
        [string]
      >("SELECT * FROM compute_negative_result_receipts WHERE claim_token=?")
      .get(claimToken);
    if (row === null) return null;
    let outcome: NegativeComputeOutcome;
    try {
      outcome = JSON.parse(row.outcome_json) as NegativeComputeOutcome;
    } catch {
      return null;
    }
    if (canonicalNegativeComputeOutcome(outcome) !== row.outcome_json) return null;
    return {
      claimToken,
      jobId: row.job_id,
      environmentId: row.environment_id,
      agentId: row.agent_id,
      agentIncarnation: row.agent_incarnation,
      descriptorDigest: row.descriptor_digest,
      resultDigest: row.result_digest,
      outcome,
      receivedAt: row.received_at,
    };
  }

  /** Accept a durably sealed result only from the exact, durably started attempt. */
  acceptComputeResult(input: {
    readonly claimToken: string;
    readonly environmentId: string;
    readonly agentIncarnation: string;
    readonly descriptorDigest: string;
    readonly resultDigest: string;
    readonly sealIdentityDigest: string;
  }): boolean {
    if (
      ![input.descriptorDigest, input.resultDigest, input.sealIdentityDigest].every((value) =>
        /^[a-f0-9]{64}$/.test(value),
      )
    )
      return false;
    return this.database.transaction(() => {
      const timestamp = now();
      const reservation = this.database.sqlite
        .query<
          {
            job_id: string;
            environment_id: string;
            agent_incarnation: string | null;
            descriptor_digest: string | null;
            state: string;
            started_at: string | null;
            result_digest: string | null;
            seal_identity_digest: string | null;
            accepted_at: string | null;
          },
          [string]
        >("SELECT * FROM compute_environment_reservations WHERE claim_token=?")
        .get(input.claimToken);
      if (
        !reservation ||
        reservation.environment_id !== input.environmentId ||
        reservation.agent_incarnation !== input.agentIncarnation ||
        reservation.descriptor_digest !== input.descriptorDigest
      )
        return false;
      // Replay after claim completion is safe only for this exact receipt. Never
      // permit a second result to overwrite the accepted payload identity.
      if (
        this.hasNegativeComputeReceiptRow(input.claimToken) ||
        this.readOrphanComputeResult(input.claimToken) !== null
      )
        return false;
      if (reservation.accepted_at !== null)
        return (
          reservation.result_digest === input.resultDigest &&
          reservation.seal_identity_digest === input.sealIdentityDigest
        );
      // Transport loss and a proven physical drain can race controller-side
      // validation. Neither revokes an exact live claim's authentic result, but
      // a result must never supply its own missing proof that execution started.
      if (
        reservation.started_at === null ||
        !["RUNNING", "UNRESOLVED", "RELEASED"].includes(reservation.state) ||
        !this.hasLiveReviewClaim(reservation.job_id, input.claimToken) ||
        !this.hasRecoverableSealedReview(reservation.job_id, false)
      )
        return false;
      const seal = this.database.sqlite
        .query<{ id: string }, [string, string]>(`SELECT i.id
        FROM review_publication_intents i JOIN action_reservations a ON a.publication_intent_id=i.id
        JOIN review_jobs j ON j.id=a.owner_job_id AND j.claim_token=a.owner_claim_token
        WHERE j.claim_token=? AND i.identity_digest=? AND i.evidence_epoch=j.evidence_epoch
          AND a.owner_job_epoch=j.evidence_epoch AND i.identity_version=2 AND i.channel='review'
          AND a.state IN ('PENDING','DEFERRED','RESERVED','RELEASED')
          AND a.publication_protocol IS NULL AND a.post_fenced_at IS NULL`)
        .get(input.claimToken, input.sealIdentityDigest);
      if (!seal) return false;
      return (
        this.database.sqlite
          .query(`UPDATE compute_environment_reservations
        SET state=CASE WHEN state='RELEASED' THEN state ELSE 'RESULT_ACCEPTED' END,
          result_digest=?,seal_identity_digest=?,accepted_at=?,updated_at=?
        WHERE claim_token=? AND state IN ('RUNNING','UNRESOLVED','RELEASED') AND started_at IS NOT NULL AND accepted_at IS NULL`)
          .run(input.resultDigest, input.sealIdentityDigest, timestamp, timestamp, input.claimToken).changes === 1
      );
    });
  }

  /** Restart ACK authority; immutable receipt remains readable after physical release or lease expiry. */
  readAcceptedComputeResult(claimToken: string): {
    readonly claimToken: string;
    readonly jobId: string;
    readonly environmentId: string;
    readonly agentId: string | null;
    readonly agentIncarnation: string;
    readonly descriptorDigest: string;
    readonly resultDigest: string;
    readonly sealIdentityDigest: string;
    readonly acceptedAt: string;
  } | null {
    const row = this.database.sqlite
      .query<
        {
          job_id: string;
          environment_id: string;
          agent_id: string | null;
          agent_incarnation: string;
          descriptor_digest: string;
          result_digest: string;
          seal_identity_digest: string;
          accepted_at: string;
        },
        [string]
      >(`SELECT job_id,environment_id,agent_id,agent_incarnation,descriptor_digest,result_digest,seal_identity_digest,accepted_at
      FROM compute_environment_reservations WHERE claim_token=? AND accepted_at IS NOT NULL
        AND agent_incarnation IS NOT NULL AND descriptor_digest IS NOT NULL
        AND result_digest IS NOT NULL AND seal_identity_digest IS NOT NULL`)
      .get(claimToken);
    return row === null
      ? null
      : {
          claimToken,
          jobId: row.job_id,
          environmentId: row.environment_id,
          agentId: row.agent_id,
          agentIncarnation: row.agent_incarnation,
          descriptorDigest: row.descriptor_digest,
          resultDigest: row.result_digest,
          sealIdentityDigest: row.seal_identity_digest,
          acceptedAt: row.accepted_at,
        };
  }

  /** Remote renewal is driven by a fresh authenticated supervisor event, never a socket or agent ping. */
  heartbeatRemoteReviewJob(
    jobId: string,
    claimToken: string,
    evidence: {
      readonly environmentId: string;
      readonly agentIncarnation: string;
      readonly descriptorDigest: string;
      readonly observedAt: string;
      readonly supervisorSequence: number;
    },
    leaseMs = DEFAULT_LEASE_MS,
  ): ReviewHeartbeatOutcome | "stale" {
    return this.database.transaction(() => {
      const timestamp = now();
      const observedAt = Date.parse(evidence.observedAt);
      if (
        evidence.environmentId === "local" ||
        !Number.isFinite(observedAt) ||
        !Number.isSafeInteger(evidence.supervisorSequence) ||
        evidence.supervisorSequence < 0 ||
        !/^[a-f0-9]{64}$/.test(evidence.descriptorDigest) ||
        observedAt > Date.parse(timestamp) ||
        observedAt < Date.parse(timestamp) - 10_000
      )
        return "revoked";
      const reservation = this.database.sqlite
        .query<{ attempt_supervisor_sequence: number | null }, string[]>(`SELECT r.attempt_supervisor_sequence
        FROM compute_environment_reservations r
        JOIN compute_environment_observations o ON o.environment_id=r.environment_id AND o.agent_incarnation=r.agent_incarnation
        WHERE r.claim_token=? AND r.job_id=? AND r.environment_id=? AND r.agent_incarnation=? AND r.descriptor_digest=?
          -- An authenticated supervisor may report before the reconnect inventory arrives.
          -- Renew the exact live claim without interpreting heartbeat as a start ACK.
          AND r.state IN ('DISPATCHING','RUNNING','RESULT_ACCEPTED','UNRESOLVED')`)
        .get(claimToken, jobId, evidence.environmentId, evidence.agentIncarnation, evidence.descriptorDigest);
      if (!reservation) return "revoked";
      if (!this.hasLiveReviewClaim(jobId, claimToken)) return this.reviewHeartbeatFailure(jobId, claimToken, timestamp);
      // The sequence survives controller restart. A replay is not fresh
      // evidence and must not authorize more executor time or extend the lease.
      if (
        reservation.attempt_supervisor_sequence !== null &&
        evidence.supervisorSequence <= reservation.attempt_supervisor_sequence
      )
        return "stale";
      const advanced = this.database.sqlite
        .query(`UPDATE compute_environment_reservations
        SET attempt_heartbeat_at=?,attempt_supervisor_sequence=?
        WHERE claim_token=? AND job_id=? AND environment_id=? AND agent_incarnation=? AND descriptor_digest=?
          AND (attempt_supervisor_sequence IS NULL OR attempt_supervisor_sequence<?)`)
        .run(
          new Date(observedAt).toISOString(),
          evidence.supervisorSequence,
          claimToken,
          jobId,
          evidence.environmentId,
          evidence.agentIncarnation,
          evidence.descriptorDigest,
          evidence.supervisorSequence,
        );
      if (advanced.changes !== 1) return "stale";
      this.database.sqlite
        .query(
          "UPDATE review_jobs SET heartbeat_at=?,lease_expires_at=? WHERE id=? AND claim_token=? AND state='RUNNING' AND lease_expires_at>?",
        )
        .run(timestamp, leaseExpiry(leaseMs), jobId, claimToken, timestamp);
      return "renewed";
    });
  }

  private reviewHeartbeatFailure(jobId: string, claimToken: string, timestamp: string): ReviewHeartbeatOutcome {
    const job = this.database.sqlite
      .query<{ state: JobState; claim_token: string | null; lease_expires_at: string | null }, [string]>(
        "SELECT state,claim_token,lease_expires_at FROM review_jobs WHERE id=?",
      )
      .get(jobId);
    if (!job || job.state !== "RUNNING" || job.claim_token !== claimToken) return "revoked";
    if (job.lease_expires_at === null || job.lease_expires_at <= timestamp) return "expired";
    return "revoked";
  }

  heartbeatReviewJob(jobId: string, claimToken: string, leaseMs = DEFAULT_LEASE_MS): ReviewHeartbeatOutcome {
    return this.database.transaction(() => {
      const timestamp = now();
      const assignment = this.database.sqlite
        .query<{ environment_id: string; state: string }, [string, string]>(
          "SELECT environment_id,state FROM compute_environment_reservations WHERE job_id=? AND claim_token=?",
        )
        .get(jobId, claimToken);
      if (assignment) {
        if (assignment.environment_id !== "local" || assignment.state === "RELEASED") return "revoked";
      } else if (
        this.database.sqlite
          .query<{ id: string }, [string, string]>(`SELECT id FROM review_runs
        WHERE id=? AND job_id=? AND state='RUNNING' AND phase='publication_recovery'`)
          .get(claimToken, jobId) === null
      ) {
        return "revoked";
      }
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

  /** Ownership survives lease expiry until this exact RUNNING claim is fenced or replaced. */
  hasCurrentReviewClaim(jobId: string, claimToken: string): boolean {
    return (
      this.database.sqlite
        .query<{ id: string }, [string, string]>(
          "SELECT id FROM review_jobs WHERE id = ? AND state = 'RUNNING' AND claim_token = ?",
        )
        .get(jobId, claimToken) !== null
    );
  }

  /**
   * The remote supervisor stops renewing once its result is delivered. Keep the
   * claim only while the controller still verifies its own evidence for it.
   */
  renewRemoteResultClaim(jobId: string, claimToken: string, leaseMs = DEFAULT_LEASE_MS): boolean {
    const timestamp = now();
    return (
      this.database.sqlite
        .query(`UPDATE review_jobs SET heartbeat_at=?,lease_expires_at=?
        WHERE id=? AND claim_token=? AND state='RUNNING' AND lease_expires_at>? AND EXISTS (
          SELECT 1 FROM compute_environment_reservations r WHERE r.claim_token=review_jobs.claim_token
            AND r.job_id=review_jobs.id AND r.environment_id<>'local' AND r.started_at IS NOT NULL AND r.accepted_at IS NULL)`)
        .run(timestamp, leaseExpiry(leaseMs), jobId, claimToken, timestamp).changes === 1
    );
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

  private hasCheckoutPolicyBlockedHead(
    repositoryId: string,
    pullRequestNumber: number,
    headSha: string,
    reviewConfigId: string,
    policyDigest: string | undefined,
  ): boolean {
    return (
      this.database.sqlite
        .query<{ blocked: number }, [string, number, string, string, string | null]>(
          `SELECT ${checkoutPolicyBlockedHeadSql} AS blocked FROM (
          SELECT ? AS repository_id, ? AS pull_request_number, ? AS head_sha, ? AS review_config_id, ? AS policy_digest
        ) AS review_jobs`,
        )
        .get(repositoryId, pullRequestNumber, headSha, reviewConfigId, policyDigest ?? null)?.blocked === 1
    );
  }

  /** Records a genuine pre-session refusal, atomically with its immutable attempt proof. */
  blockReviewJob(
    jobId: string,
    claimToken: string,
    completion: ReviewCompletion,
    publisher?: CheckoutPolicyNoticePublisher,
  ): string {
    assertReviewCompletion(completion);
    if (completion.kind !== "blocked" || completion.checkoutPolicyBlock === undefined)
      throw new TypeError("checkout block requires its explicit domain disposition");
    const block = completion.checkoutPolicyBlock;
    return this.database.transaction(() => {
      const timestamp = now();
      const job = this.database.sqlite
        .query<JobRow & { github_host: string | null; owner: string; name: string }, [string, string, string]>(
          `SELECT jobs.*, repo.github_host, repo.owner, repo.name FROM review_jobs jobs
          JOIN repositories repo ON repo.id = jobs.repository_id AND repo.provider = 'github'
          JOIN review_runs run ON run.id = jobs.claim_token AND run.job_id = jobs.id AND run.state = 'RUNNING'
            AND run.evidence_epoch = jobs.evidence_epoch AND run.request_epoch IS jobs.request_epoch
            AND run.ci_fingerprint IS jobs.ci_fingerprint
          WHERE jobs.id = ? AND jobs.claim_token = ? AND jobs.state = 'RUNNING' AND jobs.lease_expires_at > ?`,
        )
        .get(jobId, claimToken, timestamp);
      if (
        !job?.github_host ||
        !job.evidence_epoch ||
        !job.policy_digest ||
        !job.observed_description_digest ||
        !job.projection_digest ||
        !job.request_authority ||
        completion.evidenceEpoch !== job.evidence_epoch ||
        completion.policyDigest !== job.policy_digest ||
        (completion.requestEpoch ?? null) !== (job.request_epoch ?? null) ||
        (completion.ciFingerprint ?? null) !== (job.ci_fingerprint ?? null)
      )
        throw new Error("checkout block requires exact live admitted authority");
      const assignment = this.database.sqlite
        .query<{ environment_id: string }, [string]>(
          "SELECT environment_id FROM compute_environment_reservations WHERE claim_token = ?",
        )
        .get(claimToken);
      let custody: {
        workspace_root: string | null;
        checkout_name: string | null;
        marker_digest: string;
        remote_custody_id: string | null;
      };
      if (assignment && assignment.environment_id !== "local") {
        if (
          !isVerifiedRemoteCheckoutPolicyBlock(block, {
            attemptId: claimToken,
            headSha: job.head_sha,
            baseSha: job.base_sha!,
          })
        )
          throw new Error("checkout block requires independent controller policy verification");
        // ACK custody alone is not policy authority. The controller-verified
        // block must also match the durable authenticated negative receipt and
        // the original assignment's host marker.
        const remoteRows = this.database.sqlite
          .query<
            { custody_id: string; marker_digest: string; environment_id: string; descriptor_digest: string },
            (string | number)[]
          >(`SELECT c.custody_id, c.marker_digest, c.environment_id, c.descriptor_digest
          FROM remote_worktree_custody c JOIN (
            SELECT ? AS run_id, ? AS job_id, ? AS checkout_policy_digest, ? AS blocked_inputs_digest,
              ? AS paths_json, ? AS omitted_path_count, NULL AS workspace_root, NULL AS checkout_name,
              c.custody_id AS remote_custody_id, c.marker_digest AS marker_digest,
              j.repository_id, j.pull_request_number, j.head_sha, j.base_sha, j.evidence_epoch
            FROM remote_worktree_custody c JOIN review_jobs j ON j.claim_token = c.claim_token WHERE c.claim_token = ?
          ) b ON b.remote_custody_id = c.custody_id
          WHERE ${checkoutPolicyBlockCustodySql("b")}`)
          .all(
            claimToken,
            jobId,
            block.checkoutPolicyDigest,
            block.blockedInputsDigest,
            canonicalizeJson([...block.paths]),
            block.omittedPathCount,
            claimToken,
          );
        const remote = remoteRows[0];
        if (
          remoteRows.length !== 1 ||
          !remote ||
          remote.marker_digest !==
            sha256Hex(agentWorktreeMarker(remote.environment_id, claimToken, remote.descriptor_digest))
        )
          throw new Error("checkout block requires exact live admitted remote custody");
        custody = {
          workspace_root: null,
          checkout_name: null,
          marker_digest: remote.marker_digest,
          remote_custody_id: remote.custody_id,
        };
      } else {
        const checkoutName = controllerWorktreeName({
          repository: { owner: job.owner, name: job.name },
          pullRequestNumber: job.pull_request_number,
          attemptId: claimToken,
        });
        const custodyRows = this.database.sqlite
          .query<
            { workspace_root: string; checkout_name: string; marker_digest: string },
            [string, string, string, number, string, string, string, string]
          >(`SELECT workspace_root, checkout_name, marker_digest FROM controller_worktree_custody_v1
          WHERE job_id = ? AND claim_token = ? AND repository_id = ? AND pull_request_number = ?
            AND head_sha = ? AND base_sha = ? AND evidence_epoch = ? AND checkout_name = ?
            AND execution_protocol = 1 AND state IN ('MATERIALIZED','REAPING','QUARANTINED','RECLAIMED','PRESERVED')`)
          .all(
            jobId,
            claimToken,
            job.repository_id,
            job.pull_request_number,
            job.head_sha,
            job.base_sha,
            job.evidence_epoch,
            checkoutName,
          );
        const local = custodyRows[0];
        if (
          custodyRows.length !== 1 ||
          !local ||
          local.marker_digest !==
            controllerWorktreeMarker({
              workspaceRoot: local.workspace_root,
              checkoutName: local.checkout_name,
              headSha: job.head_sha,
              baseSha: job.base_sha,
            }).digest
        )
          throw new Error("checkout block requires exact live admitted custody");
        custody = { ...local, remote_custody_id: null };
      }
      const receiptId = randomUUID();
      this.database.sqlite
        .query(`INSERT INTO review_checkout_policy_blocks_v1 (
        id, run_id, job_id, repository_id, pull_request_number, github_host, head_sha, base_sha,
        evidence_epoch, request_epoch, ci_fingerprint, review_config_id, policy_digest,
        observed_description_digest, projection_digest, request_authority, reason_code,
        checkout_policy_digest, blocked_inputs_digest, paths_json, omitted_path_count,
        workspace_root, checkout_name, marker_digest, created_at, remote_custody_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'checkout_policy_blocked', ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(
          receiptId,
          claimToken,
          jobId,
          job.repository_id,
          job.pull_request_number,
          job.github_host,
          job.head_sha,
          job.base_sha,
          job.evidence_epoch,
          job.request_epoch ?? null,
          job.ci_fingerprint ?? null,
          job.review_config_id,
          job.policy_digest,
          job.observed_description_digest,
          job.projection_digest,
          job.request_authority,
          block.checkoutPolicyDigest,
          block.blockedInputsDigest,
          canonicalizeJson([...block.paths]),
          block.omittedPathCount,
          custody.workspace_root,
          custody.checkout_name,
          custody.marker_digest,
          timestamp,
          custody.remote_custody_id,
        );
      // Attachment requires the receipt's still-live run. The deferred outcome
      // FK then requires this same transaction to finish that run as blocked.
      if (publisher !== undefined) this.attachCheckoutPolicyNotice(receiptId, block, publisher);
      this.finishReviewJob(jobId, claimToken, "CANCELLED", null, canonicalizeJson(completion.detail), null, completion);
      return receiptId;
    });
  }

  private attachCheckoutPolicyNotice(
    receiptId: string,
    block: CheckoutPolicyBlock,
    publisher: CheckoutPolicyNoticePublisher,
  ): void {
    if (
      publisher === null ||
      typeof publisher !== "object" ||
      Object.keys(publisher).some((key) => !["publisherUserId", "publisherHost", "publisherLogin"].includes(key)) ||
      typeof publisher.publisherUserId !== "string" ||
      !/^[1-9][0-9]*$/.test(publisher.publisherUserId) ||
      typeof publisher.publisherLogin !== "string" ||
      !isGitHubPublicationLogin(publisher.publisherLogin) ||
      typeof publisher.publisherHost !== "string" ||
      publisher.publisherHost.length > 255
    )
      throw new TypeError("invalid checkout policy notice publisher");
    const host = new URL(`https://${publisher.publisherHost}`);
    if (
      host.host !== publisher.publisherHost ||
      host.username ||
      host.password ||
      host.pathname !== "/" ||
      host.search ||
      host.hash ||
      host.hostname.endsWith(".") ||
      host.hostname === "api.github.com" ||
      (!host.hostname.startsWith("[") &&
        host.hostname.split(".").some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)))
    )
      throw new TypeError("invalid checkout policy notice publisher host");
    const receipt = this.database.sqlite
      .query<
        {
          github_host: string;
          repository_id: string;
          pull_request_number: number;
          head_sha: string;
          base_sha: string;
        },
        [string]
      >(`SELECT github_host, repository_id, pull_request_number, head_sha, base_sha
      FROM review_checkout_policy_blocks_v1 WHERE id = ?`)
      .get(receiptId);
    if (!receipt) throw new Error("checkout policy notice requires its new block receipt");
    const identity: CheckoutPolicyNoticeIdentity = {
      version: 1,
      purpose: "checkout_policy_notice",
      githubHost: receipt.github_host,
      repositoryId: receipt.repository_id,
      pullRequestNumber: receipt.pull_request_number,
      headSha: receipt.head_sha.toLowerCase(),
      baseSha: receipt.base_sha.toLowerCase(),
      checkoutPolicyDigest: block.checkoutPolicyDigest,
      reasonCode: "checkout_policy_blocked",
      blockedInputsDigest: block.blockedInputsDigest,
    };
    const conditionDigest = checkoutPolicyNoticeConditionDigest(identity);
    const existing = this.database.sqlite
      .query<
        {
          id: string;
          publisher_user_id: string;
          publisher_host: string;
          state: string;
          post_fenced_at: string | null;
          action_key: string;
          marker: string;
          body: string;
          body_digest: string;
        },
        [string]
      >(`SELECT id, publisher_user_id, publisher_host, state, post_fenced_at, action_key, marker, body, body_digest
      FROM review_checkout_policy_notices_v1 WHERE condition_digest = ?`)
      .get(conditionDigest);
    // The receipt transaction already holds the write lock. A normal publication
    // makes the optional notice ineligible, not the genuine checkout refusal.
    // Keep the trigger's head-wide protection, including unresolved POSTs.
    const competingPublication = this.database.sqlite
      .query<{ id: string }, [string, number, string]>(`SELECT a.id
      FROM action_reservations a JOIN review_publication_intents i ON i.id = a.publication_intent_id
      WHERE i.channel = 'review' AND i.repository_id = ? AND i.pull_request_number = ?
        AND lower(i.head_sha) = lower(?)
        AND a.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED') LIMIT 1`)
      .get(identity.repositoryId, identity.pullRequestNumber, identity.headSha);
    if (existing) {
      assertCheckoutPolicyNoticePayload(
        identity,
        existing.action_key,
        existing.marker,
        existing.body,
        existing.body_digest,
      );
      // A genuine block is still BLOCKED when the authenticated account changed.
      // Never turn that expected outcome into a runtime failure or another notice.
      if (
        existing.publisher_user_id !== publisher.publisherUserId ||
        existing.publisher_host !== publisher.publisherHost
      )
        return;
      if (existing.post_fenced_at !== null || !["PENDING", "DEFERRED", "RESERVED"].includes(existing.state)) return;
      if (competingPublication !== null) return;
      const updated = this.database.sqlite
        .query(`UPDATE review_checkout_policy_notices_v1
        SET authorizing_block_receipt_id = ?, state = 'PENDING', claim_token = NULL, lease_expires_at = NULL,
          retry_not_before = NULL, updated_at = ? WHERE id = ?`)
        .run(receiptId, now(), existing.id);
      if (updated.changes !== 1) throw new Error("checkout policy notice authorizer attachment failed");
      return;
    }
    if (publisher.publisherHost !== identity.githubHost)
      throw new TypeError("checkout policy notice publisher host does not match its receipt");
    if (competingPublication !== null) return;
    const body = renderCheckoutPolicyNotice(identity, block);
    const timestamp = now();
    this.database.sqlite
      .query(`INSERT INTO review_checkout_policy_notices_v1 (
      id, condition_digest, identity_version, purpose, github_host, repository_id, pull_request_number,
      head_sha, base_sha, checkout_policy_digest, reason_code, blocked_inputs_digest,
      action_key, marker, body, body_digest, template_version, publication_target,
      publisher_user_id, publisher_host, publisher_login, origin_block_receipt_id,
      authorizing_block_receipt_id, state, created_at, updated_at
    ) VALUES (?, ?, 1, 'checkout_policy_notice', ?, ?, ?, ?, ?, ?, 'checkout_policy_blocked', ?,
      ?, ?, ?, ?, ?, 'pr_comment', ?, ?, ?, ?, ?, 'PENDING', ?, ?)`)
      .run(
        randomUUID(),
        conditionDigest,
        identity.githubHost,
        identity.repositoryId,
        identity.pullRequestNumber,
        identity.headSha,
        identity.baseSha,
        identity.checkoutPolicyDigest,
        identity.blockedInputsDigest,
        checkoutPolicyNoticeActionKey(identity),
        checkoutPolicyNoticeMarker(identity),
        body,
        sha256Hex(body),
        CHECKOUT_POLICY_NOTICE_TEMPLATE_VERSION,
        publisher.publisherUserId,
        publisher.publisherHost,
        publisher.publisherLogin,
        receiptId,
        receiptId,
        timestamp,
        timestamp,
      );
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
   * A deferral is bounded: once its evidence epoch has had
   * REVIEW_DEADLINE_MAX_ATTEMPTS runs deferred with the same code it fails,
   * visibly, instead (a review that exceeds its deadline, a publication
   * preflight that keeps failing before the intent exists). A deadline overrun
   * and a failed analysis count as one code (REVIEW_ANALYSIS_RETRY_CODES).
   * Other runs of the epoch, such as other deferrals or one a worker shutdown
   * interrupted, are not counted. A rate limit and an unavailable GitHub identity wait out
   * their gate instead, and a deferred publication intent carries its own
   * retry budget.
   */
  /** Serialize scheduler disposition and an exact operator settlement with confirmation. */
  settleReviewExecution(jobId: string, claimToken: string, settle: () => void): void {
    this.database.transaction(() => {
      if (this.hasLiveReviewClaim(jobId, claimToken)) settle();
    });
  }

  protected retireExcludedResult(jobId: string, claimToken: string, includeLocal = true): boolean {
    // An excluded result cannot be replayed through a later disposition of
    // the same attempt. Negative remote outcomes retain their ordinary retry.
    if (
      this.database.sqlite
        .query(`SELECT 1 FROM environment_requeue_items i
        JOIN review_runs run ON run.id=i.claim_token AND run.job_id=i.job_id AND run.attempt=i.attempt
        WHERE i.job_id=? AND i.claim_token=? AND i.state='excluded' AND (
          (? AND EXISTS (SELECT 1 FROM local_result_handoffs_v1 h WHERE h.claim_token=run.id
            AND h.job_id=run.job_id AND h.attempt=run.attempt AND h.state='RESULT')) OR
          (EXISTS (SELECT 1 FROM environment_requeue_remote_results x WHERE x.claim_token=run.id)
            AND NOT EXISTS (SELECT 1 FROM compute_negative_result_receipts n WHERE n.claim_token=run.id)
            AND NOT EXISTS (SELECT 1 FROM compute_orphan_result_receipts n WHERE n.claim_token=run.id))
        )`)
        .get(jobId, claimToken, includeLocal ? 1 : 0)
    ) {
      // A sealed result remains owned by publication recovery; an unsealed
      // result has no executor after exclusion and must not replay or linger.
      if (this.hasFencedReviewPost(jobId)) return true;
      if (this.hasRecoverableSealedReview(jobId)) {
        // Only an accepted remote seal can bypass retirement. Local results
        // keep the existing disposition; accepted remote results must
        // continue through publication-only deferral/recovery.
        return (
          includeLocal &&
          this.database.sqlite
            .query(`SELECT 1 FROM local_result_handoffs_v1 WHERE claim_token=? AND job_id=? AND state='RESULT'`)
            .get(claimToken, jobId) !== null
        );
      }
      const timestamp = now();
      const job = this.database.sqlite
        .query(`UPDATE review_jobs SET state='CANCELLED',finished_at=?,
          error='operator_result_not_replayed',completion_code='operator_result_not_replayed',retry_not_before=NULL,
          heartbeat_at=NULL,lease_expires_at=NULL,claim_token=NULL
          WHERE id=? AND state='RUNNING' AND claim_token=? AND EXISTS (
            SELECT 1 FROM review_runs run WHERE run.id=? AND run.job_id=review_jobs.id AND run.state='RUNNING'
              AND run.evidence_epoch IS review_jobs.evidence_epoch AND run.request_epoch IS review_jobs.request_epoch
              AND run.ci_fingerprint IS review_jobs.ci_fingerprint) RETURNING id`)
        .get(timestamp, jobId, claimToken, claimToken);
      if (!job) throw new Error("Excluded result lost its exact job claim");
      const run = this.database.sqlite
        .query(`UPDATE review_runs SET state='CANCELLED',finished_at=?,
          error='operator_result_not_replayed',outcome_kind='claim_cancelled',outcome_code='operator_result_not_replayed',phase='operator'
          WHERE id=? AND job_id=? AND state='RUNNING' RETURNING id`)
        .get(timestamp, claimToken, jobId);
      if (!run) throw new Error("Excluded result lost its exact run");
      return true;
    }
    return false;
  }

  deferReviewJob(jobId: string, claimToken: string, completion: ReviewCompletion, retryNotBefore?: string): boolean {
    assertReviewCompletion(completion);
    return this.database.transaction(() => {
      if (this.retireExcludedResult(jobId, claimToken)) return true;
      // The publication intent this run deferred, whose own retry budget then
      // applies. An intent an earlier run deferred does not own this deferral:
      // a later failure before the intent is a pre-intent failure, bounded below.
      const intent = this.database.sqlite
        .query<
          { retry_count: number; retry_limit: number; retry_not_before: string | null },
          [string, string]
        >(`SELECT intents.retry_count, intents.retry_limit, intents.retry_not_before
        FROM action_reservations AS actions JOIN review_publication_intents AS intents ON intents.id = actions.publication_intent_id
        JOIN review_jobs AS jobs ON jobs.id = actions.owner_job_id
        WHERE actions.owner_job_id = ? AND actions.owner_job_epoch = jobs.evidence_epoch
          AND actions.state = 'DEFERRED' AND intents.state = 'DEFERRED'
          AND intents.updated_at >= (SELECT runs.started_at FROM review_runs AS runs WHERE runs.id = ?)
        ORDER BY intents.updated_at DESC LIMIT 1`)
        .get(jobId, claimToken);
      // A cache held by another attempt's unresolved native writer is not this
      // attempt's failure: it waits, uncounted, until the worker releases the
      // quarantine. The exemption is narrow and pre-publication only.
      const cacheHeld = intent === null && completion.code === "controller_repository_cache_held";
      const bounded =
        !cacheHeld &&
        (completion.code === "review_session_stale" ||
          (intent === null &&
            completion.code !== "github_rate_limited" &&
            completion.code !== "github_identity_unavailable"));
      if (bounded && this.hasLiveReviewClaim(jobId, claimToken)) {
        const budget = REVIEW_ANALYSIS_RETRY_CODES.includes(completion.code)
          ? REVIEW_ANALYSIS_RETRY_CODES
          : [completion.code];
        const attempts =
          this.database.sqlite
            .query<{ count: number }, [string, string, string]>(
              `SELECT COUNT(*) AS count FROM review_runs AS runs
               JOIN review_runs AS current ON current.id = ? AND current.job_id = runs.job_id
               WHERE runs.job_id = ? AND runs.evidence_epoch IS current.evidence_epoch
                 AND (runs.outcome_code IN (SELECT value FROM json_each(?)) OR runs.id = current.id)`,
            )
            .get(claimToken, jobId, JSON.stringify(budget))?.count ?? 0;
        if (attempts >= REVIEW_DEADLINE_MAX_ATTEMPTS) {
          const { retryNotBefore: _deferral, ...terminal } = completion;
          this.failReviewJob(jobId, claimToken, completion.code, completion.detail, { ...terminal, retry: "none" });
          return false;
        }
      }
      const timestamp = now();
      const detail = canonicalizeJson(boundedOutcomeDetail(completion.detail));
      const exhausted = intent !== null && intent.retry_count >= intent.retry_limit;
      if (exhausted) {
        const updated = this.database.sqlite
          .query(
            "UPDATE review_jobs SET state = 'FAILED', started_at = NULL, finished_at = ?, error = 'publication_retry_exhausted', completion_code = 'publication_retry_exhausted', retry_not_before = NULL, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE id = ? AND state = 'RUNNING' AND claim_token = ? AND lease_expires_at > ? RETURNING id",
          )
          .all(timestamp, jobId, claimToken, timestamp);
        if (updated.length !== 1) return false;
        this.database.sqlite
          .query(
            "UPDATE review_runs SET state = 'FAILED', finished_at = ?, detail_json = ?, error = 'publication_retry_exhausted', outcome_kind = 'retryable_lane_runtime_failure', outcome_code = 'publication_retry_exhausted', phase = 'publication' WHERE id = ? AND job_id = ? AND state = 'RUNNING'",
          )
          .run(timestamp, detail, claimToken, jobId);
        this.notifyReviewFailed(jobId, "publication_retry_exhausted", timestamp);
        return false;
      }
      const effectiveNotBefore =
        retryNotBefore ??
        intent?.retry_not_before ??
        new Date(
          Date.now() +
            (intent === null && completion.code !== "review_session_stale"
              ? // A failure before the intent (GitHub briefly unavailable, say) waits out
                // a short outage instead of spending its three attempts in seconds.
                PRE_INTENT_DEFERRAL_DELAY_MS
              : Math.min(15 * 60_000, 1_000 * 2 ** Math.max(0, (intent?.retry_count ?? 1) - 1))),
        ).toISOString();
      if (
        !this.requeueClaimedReviewJob(
          jobId,
          claimToken,
          timestamp,
          {
            error: terminalError(completion.code),
            completionCode: completion.code,
            retryNotBefore: effectiveNotBefore,
          },
          { detail, kind: completion.kind, code: completion.code, phase: completion.phase },
        )
      )
        return false;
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
  /**
   * Puts a review that a worker shutdown interrupted back in the queue as the
   * same job, for the next worker to claim. The interrupted run is recorded as
   * cancelled; it is not an attempt. A job that already fenced a review POST
   * for its epoch is not requeued: publication reconciliation settles it.
   */
  requeueInterruptedReviewJob(jobId: string, claimToken: string, detail: JsonValue): boolean {
    return this.database.transaction(() => {
      if (this.hasFencedReviewPost(jobId)) return false;
      if (this.retireExcludedResult(jobId, claimToken, false)) return true;
      // An operator excluded this exact acknowledged result after drain. A
      // later worker-shutdown cancellation must not silently replay it.
      const excludedResult = this.database.sqlite
        .query(`SELECT 1 FROM environment_requeue_items i
        JOIN review_runs run ON run.id=i.claim_token AND run.job_id=i.job_id AND run.attempt=i.attempt
        JOIN local_result_handoffs_v1 h ON h.claim_token=run.id AND h.job_id=run.job_id AND h.attempt=run.attempt
        WHERE i.job_id=? AND i.claim_token=? AND i.state='excluded' AND h.state='RESULT'`)
        .get(jobId, claimToken);
      if (excludedResult) return false;
      return this.requeueClaimedReviewJob(
        jobId,
        claimToken,
        now(),
        { error: null, completionCode: null, retryNotBefore: null },
        {
          detail: canonicalizeJson(boundedOutcomeDetail(detail)),
          kind: "claim_cancelled",
          code: "claim_cancelled",
          phase: "operator",
        },
      );
    });
  }

  /** Returns a live claim to the queue and records its run as cancelled. */
  private requeueClaimedReviewJob(
    jobId: string,
    claimToken: string,
    timestamp: string,
    job: {
      readonly error: string | null;
      readonly completionCode: string | null;
      readonly retryNotBefore: string | null;
    },
    run: { readonly detail: string; readonly kind: string; readonly code: string; readonly phase: string },
  ): boolean {
    const updated = this.database.sqlite
      .query(
        "UPDATE review_jobs SET state = 'QUEUED', started_at = NULL, finished_at = NULL, error = ?, completion_code = ?, retry_not_before = ?, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE id = ? AND state = 'RUNNING' AND claim_token = ? AND lease_expires_at > ? AND NOT EXISTS (SELECT 1 FROM environment_requeue_items pending WHERE pending.job_id=review_jobs.id AND pending.state='checking') AND NOT EXISTS (SELECT 1 FROM active_local_unknown_result_holds_v1 h WHERE h.repository_id=review_jobs.repository_id AND h.pull_request_number=review_jobs.pull_request_number AND lower(h.head_sha)=lower(review_jobs.head_sha)) RETURNING id",
      )
      .all(job.error, job.completionCode, job.retryNotBefore, jobId, claimToken, timestamp);
    if (updated.length !== 1) return false;
    this.database.sqlite
      .query(
        "UPDATE review_runs SET state = 'CANCELLED', finished_at = ?, detail_json = ?, error = ?, outcome_kind = ?, outcome_code = ?, phase = ? WHERE id = ? AND job_id = ? AND state = 'RUNNING'",
      )
      .run(timestamp, run.detail, terminalError(run.code), run.kind, run.code, run.phase, claimToken, jobId);
    this.computeEnvironments.releaseReservation(claimToken, "not_dispatched");
    return true;
  }

  /** Physical occupancy outlives logical claims except before dispatch. An
   * expired current remote preparation is retired with its budget update. */
  protected releaseUndispatchedComputeReservations(at = now()): void {
    this.database.sqlite
      .query(`UPDATE compute_environment_reservations SET state='RELEASED',updated_at=?
      ${RECLAIMABLE_UNDISPATCHED_SQL}`)
      .run(at, at);
  }

  retryReviewPreparationFailure(
    jobId: string,
    claimToken: string,
    code: RemotePreparationFailureCode = "controller_preparation_failed",
  ): boolean {
    if (code !== "controller_preparation_failed" && code !== "controller_preparation_timeout")
      throw new TypeError("Invalid controller preparation failure code");
    return this.database.transaction(() => this.finishRemotePreparationFailure(jobId, claimToken, now(), code));
  }

  /** Ends an owned preparation without spending retry or remote execution budget.
   * If expiry already settled the attempt, preserve that outcome and append only the late diagnosis. */
  failReviewPreparationDrainUnresolved(jobId: string, claimToken: string): boolean {
    return this.database.transaction(() => {
      const at = now();
      if (this.finishRemotePreparationFailure(jobId, claimToken, at, unresolvedPreparationDrainCode)) return true;

      // Only the exact historical preparation timeout is eligible, regardless of the current job state or epoch.
      const eventType = `review.${unresolvedPreparationDrainCode}`;
      this.database.sqlite
        .query(`INSERT INTO audit_log (id, repository_id, event_type, subject, detail_json, created_at, reconciliation_key)
          SELECT ?, job.repository_id, ?, run.id, ?, ?, ?
          FROM review_runs run JOIN review_jobs job ON job.id=run.job_id
          JOIN compute_environment_reservations r ON r.claim_token=run.id AND r.job_id=run.job_id
          WHERE run.id=? AND run.job_id=? AND run.state IN ('CANCELLED','FAILED') AND run.finished_at IS NOT NULL
            AND run.phase='controller' AND run.outcome_kind='runtime_failure'
            AND run.outcome_code='controller_preparation_timeout'
            AND r.state='RELEASED' AND ${undispatchedRemoteReservationSql("r")}
            AND r.result_digest IS NULL AND r.seal_identity_digest IS NULL
            AND NOT EXISTS (SELECT 1 FROM compute_reservation_drains drain WHERE drain.claim_token=r.claim_token)
          ON CONFLICT (reconciliation_key) WHERE reconciliation_key IS NOT NULL DO NOTHING`)
        .run(
          randomUUID(),
          eventType,
          canonicalizeJson({ code: unresolvedPreparationDrainCode, jobId }),
          at,
          `${eventType}:${claimToken}`,
          claimToken,
          jobId,
        );
      return false;
    });
  }

  /** Called under the same writer that excludes a concurrent dispatch fence.
   * Without an explicit failure, only an expired preparation can be retired. */
  protected finishRemotePreparationFailure(
    jobId: string,
    claimToken: string,
    at: string,
    explicitCode?: RemotePreparationFailureCode | typeof unresolvedPreparationDrainCode,
  ): boolean {
    if (explicitCode !== undefined && (this.hasFencedReviewPost(jobId) || this.hasRecoverableSealedReview(jobId)))
      return false;
    const current = this.database.sqlite
      .query<
        { lease_expires_at: string | null; prior_failures: number },
        [string, string]
      >(`SELECT job.lease_expires_at,
        (SELECT count(*) FROM review_runs prior WHERE prior.job_id=job.id AND prior.evidence_epoch IS run.evidence_epoch
          AND prior.outcome_code IN ('controller_preparation_timeout','controller_preparation_failed')) AS prior_failures
        FROM review_jobs job JOIN review_runs run ON run.id=job.claim_token AND run.job_id=job.id
        JOIN compute_environment_reservations r ON r.claim_token=job.claim_token AND r.job_id=job.id
        WHERE job.id=? AND job.claim_token=? AND job.state='RUNNING' AND run.state='RUNNING'
          AND NOT EXISTS (SELECT 1 FROM active_local_unknown_result_holds_v1 h WHERE h.repository_id=job.repository_id
            AND h.pull_request_number=job.pull_request_number AND lower(h.head_sha)=lower(job.head_sha))
          AND ${undispatchedRemoteReservationSql("r")}`)
      .get(jobId, claimToken);
    if (current === null) return false;
    const expired = current.lease_expires_at === null || current.lease_expires_at <= at;
    // Lease expiry alone is not a stronger outcome than a known unresolved
    // drain. A reaper that already cleared the claim will not match above.
    const code =
      expired && explicitCode !== unresolvedPreparationDrainCode ? "controller_preparation_timeout" : explicitCode;
    if (code === undefined) return false;
    const delay =
      code === unresolvedPreparationDrainCode ? undefined : REMOTE_PREPARATION_RETRY_DELAYS_MS[current.prior_failures];
    const terminal = delay === undefined;
    // RETURNING counts the exact owner, not mergeability updates made by triggers.
    const updatedJob = this.database.sqlite
      .query<
        { id: string },
        (string | number | null)[]
      >(`UPDATE review_jobs SET state=?,started_at=CASE WHEN ? THEN started_at ELSE NULL END,
        finished_at=?, error=?,completion_code=?,retry_not_before=?,heartbeat_at=NULL,lease_expires_at=NULL,claim_token=NULL
        WHERE id=? AND claim_token=? AND state='RUNNING' RETURNING id`)
      .get(
        terminal ? "FAILED" : "QUEUED",
        terminal ? 1 : 0,
        terminal ? at : null,
        code,
        code,
        terminal ? null : leaseExpiry(delay, Date.parse(at)),
        jobId,
        claimToken,
      );
    if (updatedJob === null) return false;
    const updatedRun = this.database.sqlite
      .query<
        { id: string },
        string[]
      >(`UPDATE review_runs SET state=?,finished_at=?,error=?,outcome_kind='runtime_failure',outcome_code=?,phase='controller'
        WHERE id=? AND job_id=? AND state='RUNNING' RETURNING id`)
      .get(terminal ? "FAILED" : "CANCELLED", at, code, code, claimToken, jobId);
    if (updatedRun === null) throw new Error("Controller preparation lost its exact run");
    this.computeEnvironments.releaseReservation(claimToken, "not_dispatched");
    if (terminal) this.notifyReviewFailed(jobId, code, at);
    return true;
  }

  protected reviewEnvironmentFailureAttempts(jobId: string, claimToken: string, remote: boolean): number {
    // Historical descriptor-less failures were misattributed to compute. A
    // remote failure can spend the execution budget only after dispatch was fenced.
    return this.database.sqlite
      .query<{ count: number }, [string, string, number]>(`SELECT count(*) AS count
        FROM review_runs run JOIN review_jobs job ON job.id=run.job_id
        WHERE job.id=? AND run.evidence_epoch IS job.evidence_epoch AND (
          run.id=? OR (run.outcome_code='compute_environment_fault' AND (?=0 OR EXISTS (
            SELECT 1 FROM compute_environment_reservations r WHERE r.claim_token=run.id AND r.job_id=job.id
              AND r.environment_id<>'local' AND r.descriptor_digest IS NOT NULL
          )))
        )`)
      .get(jobId, claimToken, remote ? 1 : 0)!.count;
  }

  /** Bounded same-epoch failover; ambiguous physical reservations stay occupied. */
  retryReviewEnvironmentFailure(jobId: string, claimToken: string): boolean {
    return this.database.transaction(() => {
      if (!this.hasLiveReviewClaim(jobId, claimToken) || this.hasFencedReviewPost(jobId)) return false;
      const reservation = this.computeEnvironments
        .listReservations()
        .find((row) => row.claimToken === claimToken && row.jobId === jobId);
      if (!reservation || (reservation.environmentId !== "local" && reservation.descriptorDigest === null))
        return false;
      const timestamp = now();
      if (reservation.agentIncarnation) {
        this.computeEnvironments.withdrawObservation(
          reservation.environmentId,
          reservation.configuration,
          {
            configurationRevision: reservation.configurationRevision,
            agentIncarnation: reservation.agentIncarnation,
            status: "blocked",
            ready: false,
            compatible: true,
            reconciled: false,
            heartbeatAt: timestamp,
            expiresAt: new Date(Date.now() + 30_000).toISOString(),
            diagnostic: "Execution environment failed; test and reconcile before retrying",
          },
          "owned-ready",
        );
      }
      const attempts = this.reviewEnvironmentFailureAttempts(jobId, claimToken, reservation.environmentId !== "local");
      const detail = {
        phase: "controller",
        code: "compute_environment_fault",
        reason: "Execution environment failed",
      } as const;
      if (attempts >= 3) {
        this.failReviewJob(jobId, claimToken, "compute_environment_fault", detail);
        return true;
      }
      return this.requeueClaimedReviewJob(
        jobId,
        claimToken,
        timestamp,
        { error: "compute_environment_fault", completionCode: "compute_environment_fault", retryNotBefore: null },
        {
          detail: canonicalizeJson(detail),
          kind: "retryable_lane_runtime_failure",
          code: "compute_environment_fault",
          phase: "controller",
        },
      );
    });
  }

  /**
   * Serializes the final pre-POST authority recheck and POST fence under one
   * SQLite writer lock. Throwing rolls back only writes made by this callback.
   */
  withPublicationFenceLock<T>(operation: () => T): T {
    return this.database.transaction(operation);
  }

  /** Whether the job fenced a review POST for its current evidence epoch. */
  private hasFencedReviewPost(jobId: string): boolean {
    return (
      this.database.sqlite
        .query<{ id: string }, [string]>(`SELECT actions.id
        FROM action_reservations AS actions JOIN review_jobs AS jobs ON jobs.id = actions.owner_job_id
        WHERE actions.owner_job_id = ? AND actions.owner_job_epoch = jobs.evidence_epoch
          AND actions.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED','ABSENT')`)
        .get(jobId) !== null
    );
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
      if (completion?.kind === "blocked") {
        const receipt = this.database.sqlite
          .query<{ id: string }, [string, string]>(
            "SELECT id FROM review_checkout_policy_blocks_v1 WHERE job_id = ? AND run_id = ?",
          )
          .get(jobId, claimToken);
        if (state !== "CANCELLED" || verdict !== null || error !== null || receipt === null)
          throw new TypeError("blocked outcomes require the dedicated receipt transition");
      }
      if (state === "COMPLETED" && completion?.kind === "completed_publication") {
        const proof = this.database.sqlite
          .query<{ id: string }, [string, string, string]>(`SELECT action.id FROM action_reservations action
          JOIN review_publication_intents publication ON publication.id = action.publication_intent_id
          WHERE action.owner_job_id = ? AND action.owner_claim_token = ? AND action.owner_job_epoch = ?
            AND action.state = 'CONFIRMED' AND publication.state = 'CONFIRMED'
            AND publication.source_tree_id IS NULL LIMIT 1`)
          .get(jobId, claimToken, completion.evidenceEpoch ?? "");
        if (proof == null) throw new Error("completed publication has no exact confirmed action proof");
      }
      const code = completion?.code ?? (error === null ? null : terminalError(error));
      const updated = this.database.sqlite
        .query(
          "UPDATE review_jobs SET state = ?, finished_at = ?, error = ?, completion_code = ?, retry_not_before = NULL, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE id = ? AND state = 'RUNNING' AND claim_token = ? AND lease_expires_at > ? RETURNING id",
        )
        .all(state, timestamp, error, code, jobId, claimToken, timestamp);
      if (updated.length !== 1) throw new Error(`Review job ${jobId} cannot transition to ${state}`);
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
      this.computeEnvironments.releaseReservation(claimToken, "not_dispatched");
      // Once per failure: the transition above succeeds only for the live claim.
      if (state === "FAILED") this.notifyReviewFailed(jobId, code ?? "runtime_failure", timestamp);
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

  /**
   * Enqueues the `review.failed` notification of a review that has just ended
   * FAILED, in the caller's transaction; only where a notification target is
   * configured. Every FAILED transition calls it once, except lease recovery
   * of a review whose POST is fenced (`publication_reconciliation`): that
   * review may still turn out published, so it is notified only when
   * reconciliation settles its POST absent (`publication_absent`).
   */
  protected notifyReviewFailed(jobId: string, code: string, timestamp: string): void {
    if (this.options.notifyReviewFailures !== true) return;
    this.database.sqlite
      .query(
        `INSERT INTO outbox (id, topic, payload_json, state, available_at, created_at)
         SELECT ?, 'review.failed', json_object('jobId', jobs.id, 'code', ?,
           'pullRequestUrl', 'https://' || COALESCE(repositories.github_host, 'github.com') || '/' || repositories.owner || '/' || repositories.name || '/pull/' || jobs.pull_request_number),
           'PENDING', ?, ?
         FROM review_jobs AS jobs JOIN repositories ON repositories.id = jobs.repository_id WHERE jobs.id = ?`,
      )
      .run(randomUUID(), code, timestamp, timestamp, jobId);
  }

  appendAudit(repositoryId: string | null, eventType: string, subject: string, detail: JsonValue): void {
    this.database.sqlite
      .query(
        "INSERT INTO audit_log (id, repository_id, event_type, subject, detail_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(randomUUID(), repositoryId, eventType, subject, canonicalizeJson(detail), now());
  }

  /**
   * Settles a fenced review POST whose action has just become ABSENT, by
   * reconciliation or by the operator's confirmation: its intent is absent,
   * and the owner's sealed run, and its job unless re-admitted since, fail as
   * publication_absent, which Retry runs again.
   */
  protected settlePublicationAbsentV2(
    actionId: string,
    intentId: string,
    identityDigest: string,
    publicationTarget: string,
    timestamp: string,
    notify = true,
  ): void {
    const authority = this.database.sqlite
      .query<
        {
          owner_job_id: string | null;
          owner_job_epoch: string | null;
          owner_claim_token: string | null;
          channel: string;
        },
        [string, string, string, string]
      >(
        `SELECT actions.owner_job_id, actions.owner_job_epoch, actions.owner_claim_token, intents.channel
        FROM action_reservations AS actions
        JOIN review_publication_intents AS intents ON intents.id = actions.publication_intent_id
        WHERE actions.id = ? AND actions.publication_intent_id = ? AND actions.identity_digest = ? AND actions.publication_target = ?`,
      )
      .get(actionId, intentId, identityDigest, publicationTarget);
    if (!authority) throw new Error("publication reconciliation action authority disappeared");
    if (
      authority.channel === "review" &&
      (authority.owner_job_id === null || authority.owner_job_epoch === null || authority.owner_claim_token === null)
    )
      throw new Error("native publication reconciliation lacks exact owner authority");
    const intent = this.database.sqlite
      .query(
        "UPDATE review_publication_intents SET state = 'ABSENT', absent_at = ?, updated_at = ? WHERE id = ? AND identity_digest = ? AND state = 'ACTIVE' RETURNING id",
      )
      .all(timestamp, timestamp, intentId, identityDigest);
    if (intent.length !== 1) throw new Error("publication reconciliation intent conflict");
    if (authority.channel !== "review" || authority.owner_job_id === null || authority.owner_job_epoch === null) return;
    // The sealed run remains authoritative after re-admission replaces the
    // mutable job epoch. Settle that run without touching its successor.
    const absent = this.database.sqlite
      .query(
        "UPDATE review_jobs SET state = 'FAILED', finished_at = ?, error = 'publication_not_observed', completion_code = 'publication_absent', retry_not_before = NULL, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE id = ? AND evidence_epoch = ? AND state IN ('RUNNING','FAILED','CANCELLED') AND (state <> 'RUNNING' OR claim_token = ?) RETURNING id",
      )
      .all(timestamp, authority.owner_job_id, authority.owner_job_epoch, authority.owner_claim_token);
    if (notify && absent.length === 1) this.notifyReviewFailed(authority.owner_job_id, "publication_absent", timestamp);
    const run = this.database.sqlite
      .query(
        "UPDATE review_runs SET state = 'FAILED', finished_at = ?, error = 'publication_not_observed', outcome_kind = 'terminal_non_publication', outcome_code = 'publication_absent', phase = 'publication' WHERE id = ? AND job_id = ? AND evidence_epoch = ? AND state IN ('RUNNING','FAILED','CANCELLED')",
      )
      .run(timestamp, authority.owner_claim_token, authority.owner_job_id, authority.owner_job_epoch).changes;
    if (run !== 1) throw new Error("publication absence did not terminalize its exact owner tuple");
    this.settleRecoveredLocalPublicationRequeues();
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
