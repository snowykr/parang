import { randomUUID } from "node:crypto";
import { canonicalizeJson, sha256Hex, type JsonValue } from "../contracts/canonical.js";
import { DEFAULT_LEASE_MS, leaseExpiry, now } from "./lease.js";
import { RepositoryLifecycle } from "./repository-lifecycle.js";
import type { CiStatus, CompletedReviewObservation, CompletedReviewSnapshot, CompletedReviewState, DashboardCard, DashboardQueuedCard, DashboardStatus, DismissCompletedCardOutcome, DismissMergedReviewOutcome, JobState, LegacyPublicationStaleAction, LegacyPublicationStaleCandidate, LegacyPublicationStaleIntent, LegacyPublicationStaleLocalClassification, LegacyPublicationStaleMigrationOutcome, LegacyPublicationStaleRemoteDecision, PendingCiObservation, PublicationDescriptionIdentity, PublicationDescriptionIdentityInput, PublicationIntentState, ReviewCompletion, ReviewDescriptionProjection, ReviewDescriptionSnapshot, ReviewDescriptionSnapshotIdentity, ReviewDescriptionSnapshotInput, ReviewEvidenceEpoch, ReviewPublicationIntent, RetryableFailedJob, RetryReviewOutcome, ReviewIdentity, ReviewJob, ReviewRequestProjection, Verdict } from "./repository-types.js";
import { assertReviewCompletion, descriptionIdentityIsCurrent, isRetryableReviewFailure, LEGACY_PUBLICATION_STALE_ERROR, makeDescriptionSnapshotKey, MAX_REVIEW_DESCRIPTION_PROJECTION_BYTES, publicationDescriptionIdentityIsCurrent, ReviewDescriptionSnapshotConflictError } from "./repository-types.js";
import { requiresPassedCi } from "../config/types.js";
import { synthesizeControllerResults } from "../runtime/review-controller-contract.js";
import type { ControllerLaneResultV1 } from "../../contracts/review-controller-v1/contract.js";
import type { AttemptDescriptorV2, LaneArtifactV2, LaneAttemptV2, LaneArtifactStatusV2, ReviewAgentTreeAdmissionV2, ReviewAgentTreeV2, ReviewTreeLaneV2, ReviewTreeRetryPermitV2, ReviewTreeMasterBindV2, ReviewTreeAttemptBatchRequestV2, ReviewTreeAttemptBindV2, ReviewTreeAttemptLifecycleV2, ReviewTreeArtifactCheckpointV2, ReviewTreeRetryRequestV2, ReviewTreeSynthesisCandidateV2, ReviewTreeSynthesisSubmitV2, ReviewTreeSynthesisAcceptV2, ReviewTreeTerminalV2, SynthesisAttemptV2, SynthesisRejectionCodeV2, TreeRecoverySnapshotV2 } from "./repository-types.js";
import { REVIEW_TREE_LANES_V2, MAX_REVIEW_TREE_CANDIDATE_BYTES_V2, MAX_REVIEW_TREE_DIAGNOSTIC_BYTES_V2, MAX_REVIEW_TREE_FINDINGS_V2, MAX_REVIEW_TREE_LIMITATIONS_V2, MAX_REVIEW_TREE_SNAPSHOT_BYTES_V2, MAX_REVIEW_TREE_TEXT_BYTES_V2, REVIEW_TREE_LANE_MAX_ATTEMPTS_V2, REVIEW_TREE_SYNTHESIS_MAX_ATTEMPTS_V2, attemptDescriptorV2Digest, withAttemptDescriptorV2Digest } from "./repository-types.js";
type JobRow = {
  id: string; repository_id: string; pull_request_number: number; head_sha: string; base_sha: string; review_config_id: string; state: JobState; priority: number; requested_at: string;
  finished_at?: string | null; evidence_epoch?: string | null; request_epoch?: string | null; ci_fingerprint?: string | null; policy_digest?: string | null; observed_description_digest?: string | null; projection_digest?: string | null; completion_code?: string | null; retry_not_before?: string | null; request_authority?: "assignment" | "manual" | null;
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
  publication_committed_at: string | null;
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
  error: string | null;
  completion_code: string | null;
  retry_not_before: string | null;
  evidence_epoch: string | null;
  request_epoch: string | null;
  policy_digest: string | null;
  observed_description_digest: string | null;
  projection_digest: string | null;
  ci_snapshot_id: string | null;
  publication_committed_at: string | null;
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
};
type DashboardPublicationRow = {
  repository_id: string;
  pull_request_number: number;
  head_sha: string;
  action_key: string;
  state: PublicationIntentState;
  verdict: Exclude<Verdict, "OWNER_CONFIRMATION_REQUIRED">;
  evidence_epoch: string;
  request_epoch: string | null;
  job_id: string | null;
  updated_at: string;
  completed_at: string | null;
  retry_not_before: string | null;
  detail_json: string | null;
  owner: string;
  name: string;
  github_host: string | null;
};
type DashboardRequestRow = {
  repository_id: string;
  pull_request_number: number;
  head_sha: string;
  requested_at: string | null;
  request_epoch: string | null;
  source: "webhook" | "poll";
  owner: string;
  name: string;
  github_host: string | null;
  ci_status: CiStatus | null;
  ci_running: number | null;
  require_passed_ci: number;
};
type DashboardCurrentCiRow = {
  repository_id: string;
  pull_request_number: number;
  head_sha: string;
  status: CiStatus;
  running: number;
  authorization_fingerprint: string | null;
  id: string;
  rowid: number;
};
type ClaimJobRow = JobRow & {
  authorization_id: string;
  authorization_fingerprint: string | null;
  authorization_rowid: number;
};
const mapJob = (row: JobRow): ReviewJob => ({
  id: row.id, repositoryId: row.repository_id, pullRequestNumber: row.pull_request_number, headSha: row.head_sha,
  baseSha: row.base_sha, reviewConfigId: row.review_config_id, state: row.state, priority: row.priority, requestedAt: row.requested_at,
  ...(row.evidence_epoch === null || row.evidence_epoch === undefined ? {} : { evidenceEpoch: row.evidence_epoch }),
  ...(row.request_epoch === null || row.request_epoch === undefined ? {} : { requestEpoch: row.request_epoch }),
  ...(row.ci_fingerprint === null || row.ci_fingerprint === undefined ? {} : { ciFingerprint: row.ci_fingerprint }),
  ...(row.policy_digest === null || row.policy_digest === undefined ? {} : { policyDigest: row.policy_digest }),
  ...(row.observed_description_digest === null || row.observed_description_digest === undefined ? {} : { observedDescriptionDigest: row.observed_description_digest.toLowerCase() }),
  ...(row.projection_digest === null || row.projection_digest === undefined ? {} : { projectionDigest: row.projection_digest.toLowerCase() }),
  ...(row.completion_code === null || row.completion_code === undefined ? {} : { completionCode: row.completion_code }),
  ...(row.retry_not_before === null || row.retry_not_before === undefined ? {} : { retryNotBefore: row.retry_not_before }),
  ...(row.request_authority === null || row.request_authority === undefined ? {} : { requestAuthority: row.request_authority }),
});
const TERMINAL_ERROR_LIMIT = 2_000;
const DASHBOARD_JOB_LIMIT = 200;
const LOCAL_COMPLETION_CONTINUITY_MS = 5 * 60 * 1_000;
const DASHBOARD_STOPPED_JOB_LIMIT = 50;
export const MERGED_WITHOUT_FIX_TAG = "MERGED WITHOUT FIX" as const;
export const DASHBOARD_STOP_REASONS = ["cancelled_by_dashboard", "cancelled_by_chat"] as const;
export const MAX_DASHBOARD_CONCURRENCY = 32;
/** Maximum number of queued/running jobs inspected during one request reconciliation turn. */
export const REVIEW_REQUEST_RECONCILIATION_LIMIT = 200;
export type DiscoveryHealthComponent = "completed_reviews" | "open_prs" | "ci";

/** Authenticated exact-head observation used only by the edited lifecycle admission. */
export interface AutomaticDescriptionEditAdmission {
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  readonly headSha: string;
  readonly baseSha: string;
  readonly reviewConfigId: string;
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

function validGitHubLogin(login: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(login);
}
function terminalError(error: string): string {
  const sanitized = error.replace(/[\u0000-\u001F\u007F]/g, " ").trim().slice(0, TERMINAL_ERROR_LIMIT);
  return sanitized || "Unknown review execution failure";
}
function completionCodeForReason(reason: string): string {
  if (/review request|request .*active|request .*removed/i.test(reason)) return "request_not_active";
  if (/ci .*running|checks? .*running/i.test(reason)) return "ci_running";
  if (/dashboard|chat/i.test(reason)) return reason;
  if (/operator|shutdown|stop/i.test(reason)) return "operator_stopped";
  return terminalError(reason);
}

const canonicalEvidence = (value: Omit<ReviewEvidenceEpoch, "digest">): string => canonicalizeJson({
  repositoryId: value.repositoryId,
  pullRequestNumber: value.pullRequestNumber,
  headSha: value.headSha.toLowerCase(),
  baseSha: value.baseSha.toLowerCase(),
  reviewConfigId: value.reviewConfigId,
  ...(value.policyDigest === undefined ? {} : { policyDigest: value.policyDigest }),
  ...(value.requestEpoch === undefined ? {} : { requestEpoch: value.requestEpoch }),
  ...(value.ciFingerprint === undefined ? {} : { ciFingerprint: value.ciFingerprint }),
  ...(value.observedDescriptionDigest === undefined ? {} : { observedDescriptionDigest: value.observedDescriptionDigest.toLowerCase() }),
  ...(value.projectionDigest === undefined ? {} : { projectionDigest: value.projectionDigest.toLowerCase() }),
});

function evidenceEpoch(value: Omit<ReviewEvidenceEpoch, "digest">): ReviewEvidenceEpoch {
  return { ...value, digest: sha256Hex(canonicalEvidence(value)) };
}

function normalizedDescriptionIdentity(identity: ReviewIdentity): Pick<ReviewIdentity, "observedDescriptionDigest" | "projectionDigest"> {
  const observedDescriptionDigest = identity.observedDescriptionDigest;
  const projectionDigest = identity.projectionDigest;
  if (observedDescriptionDigest === undefined && projectionDigest === undefined) return {};
  if (typeof observedDescriptionDigest !== "string" || typeof projectionDigest !== "string") throw new TypeError("review identity requires both description digests");
  const normalized = { observedDescriptionDigest: observedDescriptionDigest.toLowerCase(), projectionDigest: projectionDigest.toLowerCase() };
  if (!descriptionIdentityIsCurrent(normalized)) throw new TypeError("review identity description digests must be SHA-256 values");
  return normalized;
}

type PublicationDescriptionIdentityFields = {
  readonly observedDescriptionDigest?: string | undefined;
  readonly projectionDigest?: string | undefined;
  readonly descriptionSnapshotKey?: string | undefined;
  /** Short input alias; durable rows always expose descriptionSnapshotKey. */
  readonly snapshotKey?: string | undefined;
};

/**
 * Validates a description-bound publication write without deriving an
 * identity for historical rows.  Callers may omit all fields for the legacy
 * storage shape, but a partially supplied identity is always rejected.
 */
function normalizedPublicationDescriptionIdentity(
  input: PublicationDescriptionIdentityFields,
  location: { readonly repositoryId: string; readonly pullRequestNumber: number; readonly headSha: string; readonly baseSha: string },
): PublicationDescriptionIdentity | undefined {
  if (input.descriptionSnapshotKey !== undefined && input.snapshotKey !== undefined && input.descriptionSnapshotKey !== input.snapshotKey) throw new TypeError("publication description snapshot keys conflict");
  const snapshotKey = input.descriptionSnapshotKey ?? input.snapshotKey;
  const supplied = [input.observedDescriptionDigest, input.projectionDigest, snapshotKey].filter((value) => value !== undefined).length;
  if (supplied === 0) return undefined;
  if (supplied !== 3 || typeof input.observedDescriptionDigest !== "string" || typeof input.projectionDigest !== "string" || typeof snapshotKey !== "string") {
    throw new TypeError("publication description identity requires both digests and a snapshot key");
  }
  const observedDescriptionDigest = input.observedDescriptionDigest.toLowerCase();
  const projectionDigest = input.projectionDigest.toLowerCase();
  if (!descriptionIdentityIsCurrent({ observedDescriptionDigest, projectionDigest })) throw new TypeError("publication description identity digests must be SHA-256 values");
  const descriptionSnapshotKey = snapshotKey;
  if (descriptionSnapshotKey !== makeDescriptionSnapshotKey({ ...location, observedDescriptionDigest })) throw new TypeError("publication description snapshot key does not match its exact-head identity");
  return { observedDescriptionDigest, projectionDigest, descriptionSnapshotKey };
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

const publicationMarkerPattern = /<!-- parang:[A-Za-z0-9._:-]+ -->/g;
const reviewDescriptionCommitPattern = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;
const reviewDescriptionDigestPattern = /^[0-9a-f]{64}$/i;
const reviewDescriptionProjectionFieldKeys = ["text", "retainedUtf8Bytes", "totalUtf8Bytes", "omittedUtf8Bytes"] as const;

function parsedDetail(value: string | null | undefined): JsonValue | undefined {
  if (value === null || value === undefined) return undefined;
  try {
    return JSON.parse(value) as JsonValue;
  } catch {
    return undefined;
  }
}

function detailRecord(value: JsonValue | undefined): Readonly<Record<string, JsonValue>> | undefined {
  return value !== undefined && value !== null && !Array.isArray(value) && typeof value === "object" ? value as Readonly<Record<string, JsonValue>> : undefined;
}

function publicationBodyFromDetail(value: JsonValue | undefined): string | undefined {
  const record = detailRecord(value);
  const body = record?.body ?? record?.publicationBody;
  if (typeof body !== "string" || body.length === 0) return undefined;
  const markers = body.match(publicationMarkerPattern) ?? [];
  return markers.length === 1 ? body : undefined;
}

function publicationMarkerDigest(body: string): string | undefined {
  const marker = body.match(publicationMarkerPattern);
  return marker?.length === 1 ? sha256Hex(marker[0]!) : undefined;
}

const REVIEW_TREE_LANE_SET_V2 = new Set<ReviewTreeLaneV2>(REVIEW_TREE_LANES_V2);
const REVIEW_TREE_TERMINAL_ATTEMPT_STATES_V2 = new Set(["CHECKPOINTED", "RETRYABLE", "EXHAUSTED", "CANCELLED"]);
const REVIEW_TREE_LIVE_ATTEMPT_STATES_V2 = new Set(["ALLOCATED", "BOUND", "RUNNING", "TERMINAL"]);
const REVIEW_TREE_BATCH_REPLAY_ATTEMPT_STATES_V2 = new Set(["ALLOCATED", "BOUND", "RUNNING"]);
const REVIEW_TREE_ARTIFACT_KEYS_V2 = ["attempt", "coverageProof", "coverageProofDigest", "findings", "ircDigest", "lane", "limitations", "outputDigest", "schemaVersion", "snapshotDigest", "status", "terminalSdkSessionId", "terminalTaskId", "treeId"] as const;
const REVIEW_TREE_COVERAGE_KEYS_V2 = ["complete", "missingCoverage", "receiptsDigest"] as const;

function assertReviewTreeLaneV2(lane: string): asserts lane is ReviewTreeLaneV2 {
  if (!REVIEW_TREE_LANE_SET_V2.has(lane as ReviewTreeLaneV2)) throw new TypeError("review tree lane must be A1 through A5");
}
function assertSha256(value: string, label: string): string {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/i.test(value)) throw new TypeError(`${label} must be a SHA-256 digest`);
  return value.toLowerCase();
}
function boundedTreeText(value: string, label: string, maxBytes = MAX_REVIEW_TREE_TEXT_BYTES_V2): string {
  if (typeof value !== "string" || value.length === 0 || Buffer.byteLength(value, "utf8") > maxBytes) throw new TypeError(`${label} exceeds its bounded text limit`);
  return value;
}
function boundedTreeStrings(values: readonly string[], label: string, max: number, maxBytes: number): readonly string[] {
  if (!Array.isArray(values) || values.length > max) throw new TypeError(`${label} exceeds its bounded item limit`);
  const result = values.map((value) => boundedTreeText(value, label, maxBytes));
  if (Buffer.byteLength(canonicalizeJson(result), "utf8") > maxBytes * 2) throw new TypeError(`${label} exceeds its bounded payload limit`);
  return result;
}
function boundedTreeJsonArray(values: readonly JsonValue[], label: string): readonly JsonValue[] {
  if (!Array.isArray(values) || values.length > MAX_REVIEW_TREE_FINDINGS_V2) throw new TypeError(`${label} exceeds its bounded item limit`);
  if (Buffer.byteLength(canonicalizeJson(values), "utf8") > MAX_REVIEW_TREE_DIAGNOSTIC_BYTES_V2 * 4) throw new TypeError(`${label} exceeds its bounded payload limit`);
  return values;
}

function assertExactObjectKeys(value: unknown, keys: readonly string[], label: string, optionalKeys: readonly string[] = []): asserts value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new TypeError(`${label} must be an object`);
  const record = value as Record<string, unknown>;
  const allowed = new Set([...keys, ...optionalKeys]);
  if (Object.keys(record).some((key) => !allowed.has(key)) || keys.some((key) => !(key in record))) throw new TypeError(`${label} has unknown or missing fields`);
}

function assertPreCanonicalJsonBound(value: unknown, label: string, maxBytes: number): void {
  let encoded: string | undefined;
  try {
    encoded = JSON.stringify(value);
  } catch {
    throw new TypeError(`${label} is not serializable`);
  }
  if (encoded === undefined || Buffer.byteLength(encoded, "utf8") > maxBytes) throw new TypeError(`${label} exceeds its pre-canonical size bound`);
}
type ReviewTreeRowV2 = {
  id: string; authority_digest: string; repository_id: string; pull_request_number: number;
  head_sha: string; base_sha: string; preset_id: string; review_config_id: string;
  policy_digest: string | null; engine_digest: string | null; snapshot_digest: string; state: ReviewAgentTreeV2["state"];
  master_session_id: string | null; state_path: string | null; lease_token: string | null;
  lease_epoch: number; lease_expires_at: string | null; accepted_synthesis_digest: string | null;
  publication_intent_id: string | null; failure_code: string | null; created_at: string; updated_at: string;
};

function mapReviewTreeV2(row: ReviewTreeRowV2): ReviewAgentTreeV2 {
  const canonicalAuthorityDigest = sha256Hex(canonicalizeJson({ repositoryId: row.repository_id, pullRequestNumber: row.pull_request_number, headSha: row.head_sha.toLowerCase(), baseSha: row.base_sha.toLowerCase(), presetId: row.preset_id, reviewConfigId: row.review_config_id, policyDigest: row.policy_digest === null ? null : row.policy_digest.toLowerCase(), ...(row.engine_digest === null ? {} : { engineDigest: row.engine_digest.toLowerCase() }), snapshotDigest: row.snapshot_digest.toLowerCase() }));
  if (row.authority_digest !== canonicalAuthorityDigest) throw new Error(`review tree ${row.id} has an invalid authority digest`);
  return {
    schemaVersion: 2, id: row.id, authorityDigest: row.authority_digest,
    repositoryId: row.repository_id, pullRequestNumber: row.pull_request_number,
    headSha: row.head_sha, baseSha: row.base_sha, presetId: row.preset_id,
    reviewConfigId: row.review_config_id, snapshotDigest: row.snapshot_digest,
    state: row.state, leaseEpoch: row.lease_epoch, createdAt: row.created_at, updatedAt: row.updated_at,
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
  id: string; tree_id: string; lane: ReviewTreeLaneV2; attempt: number; max_attempts: number;
  state: LaneAttemptV2["state"]; child_session_id: string | null; task_id: string | null;
  launch_nonce: string; checkpoint_key: string; descriptor_digest: string; lease_epoch: number;
  lease_expires_at: string | null; descriptor_expires_at: string; failure_class: string | null; artifact_digest: string | null;
  terminal_status: LaneArtifactStatusV2 | null;
  created_at: string; updated_at: string; snapshot_digest: string;
};

function descriptorFromAttemptRowV2(row: ReviewTreeAttemptRowV2): AttemptDescriptorV2 {
  const descriptor = {
    schemaVersion: 2 as const, treeAuthorityId: row.tree_id, lane: row.lane, attemptId: row.id,
    attempt: row.attempt, maxAttempts: row.max_attempts, launchNonce: row.launch_nonce,
    checkpointKey: row.checkpoint_key, leaseEpoch: row.lease_epoch, snapshotDigest: row.snapshot_digest,
    expiresAt: row.descriptor_expires_at,
  };
  const descriptorDigest = attemptDescriptorV2Digest(descriptor);
  if (descriptorDigest !== row.descriptor_digest) throw new Error(`review tree attempt ${row.id} has an invalid descriptor digest`);
  return { ...descriptor, descriptorDigest };
}

function mapReviewTreeAttemptV2(row: ReviewTreeAttemptRowV2): LaneAttemptV2 {
  const descriptor = descriptorFromAttemptRowV2(row);
  return {
    schemaVersion: 2, id: row.id, treeId: row.tree_id, lane: row.lane, attempt: row.attempt,
    maxAttempts: row.max_attempts, state: row.state, launchNonce: row.launch_nonce,
    checkpointKey: row.checkpoint_key, leaseEpoch: row.lease_epoch, descriptorDigest: row.descriptor_digest,
    createdAt: row.created_at, updatedAt: row.updated_at, descriptor,
    ...(row.child_session_id === null ? {} : { childSessionId: row.child_session_id }),
    ...(row.task_id === null ? {} : { taskId: row.task_id }),
    ...(row.lease_expires_at === null ? {} : { leaseExpiresAt: row.lease_expires_at }),
    ...(row.failure_class === null ? {} : { failureClass: row.failure_class }),
    ...(row.artifact_digest === null ? {} : { artifactDigest: row.artifact_digest }),
  };
}

function publicationVerdictFromAction(actionKey: string, detail?: JsonValue): Exclude<Verdict, "OWNER_CONFIRMATION_REQUIRED"> | undefined {
  const explicit = detailRecord(detail)?.verdict;
  if (explicit === "APPROVED" || explicit === "CHANGES_REQUESTED") return explicit;
  const match = /^(?:publish|publish-ci):([^:]+)(?::|$)/.exec(actionKey);
  return match?.[1] === "APPROVED" || match?.[1] === "CHANGES_REQUESTED" ? match[1] : undefined;
}

function publicationEpochFromAction(actionKey: string, detail?: JsonValue): string | undefined {
  const explicit = detailRecord(detail)?.evidenceEpoch;
  if (typeof explicit === "string" && explicit.length > 0) return explicit;
  const match = /^(?:publish|publish-ci):(?:APPROVED|CHANGES_REQUESTED):(.+)$/.exec(actionKey);
  return match?.[1];
}

function exactCommitFromDetail(value: JsonValue | undefined, headSha: string): boolean {
  const record = detailRecord(value);
  const commit = record?.commitId ?? record?.commit_id ?? record?.headSha ?? record?.head_sha;
  return typeof commit === "string" && commit.toLowerCase() === headSha.toLowerCase();
}

function reviewDescriptionIdentity(identity: ReviewDescriptionSnapshotIdentity): ReviewDescriptionSnapshotIdentity {
  if (typeof identity.repositoryId !== "string" || identity.repositoryId.length === 0) throw new TypeError("review description snapshot requires a repository id");
  if (!Number.isSafeInteger(identity.pullRequestNumber) || identity.pullRequestNumber < 1) throw new TypeError("review description snapshot pull request number must be a positive safe integer");
  if (!reviewDescriptionCommitPattern.test(identity.headSha) || !reviewDescriptionCommitPattern.test(identity.baseSha)) throw new TypeError("review description snapshot requires valid head and base commit IDs");
  if (!reviewDescriptionDigestPattern.test(identity.observedDescriptionDigest)) throw new TypeError("review description observed digest must be a SHA-256 digest");
  return { ...identity, headSha: identity.headSha.toLowerCase(), baseSha: identity.baseSha.toLowerCase(), observedDescriptionDigest: identity.observedDescriptionDigest.toLowerCase() };
}

function boundedReviewDescriptionProjection(projection: ReviewDescriptionProjection, projectionDigest: string): string {
  if (!reviewDescriptionDigestPattern.test(projectionDigest)) throw new TypeError("review description projection digest must be a SHA-256 digest");
  if (projection === null || Array.isArray(projection) || typeof projection !== "object") throw new TypeError("review description projection must be an object");
  const record = projection as unknown as Readonly<Record<string, JsonValue>>;
  if (record.schemaVersion !== 1 || record.untrustedData !== true || typeof record.projectionDigest !== "string" || record.projectionDigest.toLowerCase() !== projectionDigest.toLowerCase()) throw new TypeError("review description projection has an invalid schema or digest");
  for (const field of ["title", "body"] as const) {
    const value = record[field];
    if (value === null || Array.isArray(value) || typeof value !== "object") throw new TypeError(`review description ${field} projection is invalid`);
    const fieldRecord = value as Readonly<Record<string, JsonValue>>;
    if (Object.keys(fieldRecord).some((key) => !(reviewDescriptionProjectionFieldKeys as readonly string[]).includes(key))) throw new TypeError(`review description ${field} projection has unexpected fields`);
    const text = fieldRecord.text;
    const retainedUtf8Bytes = fieldRecord.retainedUtf8Bytes;
    const totalUtf8Bytes = fieldRecord.totalUtf8Bytes;
    const omittedUtf8Bytes = fieldRecord.omittedUtf8Bytes;
    if (typeof text !== "string" || typeof retainedUtf8Bytes !== "number" || typeof totalUtf8Bytes !== "number" || typeof omittedUtf8Bytes !== "number" || !Number.isSafeInteger(retainedUtf8Bytes) || !Number.isSafeInteger(totalUtf8Bytes) || !Number.isSafeInteger(omittedUtf8Bytes) || retainedUtf8Bytes < 0 || totalUtf8Bytes < 0 || omittedUtf8Bytes < 0 || retainedUtf8Bytes > totalUtf8Bytes || omittedUtf8Bytes !== totalUtf8Bytes - retainedUtf8Bytes) throw new TypeError(`review description ${field} projection bounds are invalid`);
    const retainedBytes = Buffer.byteLength(text, "utf8");
    const maxRetainedBytes = field === "title" ? 1_024 : 16_384;
    if (retainedBytes !== retainedUtf8Bytes || retainedBytes > maxRetainedBytes || totalUtf8Bytes > (field === "title" ? 4_096 : 1_048_576)) throw new TypeError(`review description ${field} projection exceeds its retention bound`);
  }
  if (Object.keys(record).some((key) => !["schemaVersion", "untrustedData", "title", "body", "projectionDigest"].includes(key))) throw new TypeError("review description projection has unexpected fields");
  const title = record.title as Readonly<Record<string, JsonValue>>;
  const body = record.body as Readonly<Record<string, JsonValue>>;
  const expectedProjectionDigest = sha256Hex(canonicalizeJson({ schemaVersion: 1, untrustedData: true, title: title.text as string, body: body.text as string }));
  if (projectionDigest.toLowerCase() !== expectedProjectionDigest) throw new TypeError("review description projection digest does not match its retained projection");
  const encoded = canonicalizeJson(projection as unknown as JsonValue);
  if (Buffer.byteLength(encoded, "utf8") > MAX_REVIEW_DESCRIPTION_PROJECTION_BYTES) throw new TypeError("review description projection exceeds the storage bound");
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

export class RepositoryWork extends RepositoryLifecycle {
  /** Inserts one bounded exact-head description projection, or returns its existing row. */
  insertOrGetReviewDescriptionSnapshot(input: ReviewDescriptionSnapshotInput): ReviewDescriptionSnapshot {
    const identity = reviewDescriptionIdentity(input);
    const observedDescriptionDigest = identity.observedDescriptionDigest;
    const projectionDigest = input.projectionDigest.toLowerCase();
    const projectionJson = boundedReviewDescriptionProjection(input.projection, projectionDigest);
    const observedAt = input.observedAt ?? now();
    if (typeof observedAt !== "string" || observedAt.length === 0) throw new TypeError("review description observation time must be a non-empty string");
    return this.database.transaction(() => {
      const select = (): ReviewDescriptionSnapshotRow | null => this.database.sqlite.query<ReviewDescriptionSnapshotRow, [string, number, string, string, string]>(
        `SELECT repository_id, pull_request_number, head_sha, base_sha, observed_description_digest, projection_digest, projection_json, observed_at
         FROM review_description_snapshots
         WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND base_sha = ? AND observed_description_digest = ?`,
      ).get(identity.repositoryId, identity.pullRequestNumber, identity.headSha, identity.baseSha, observedDescriptionDigest);
      const assertCompatible = (row: ReviewDescriptionSnapshotRow): ReviewDescriptionSnapshot => {
        if (row.observed_description_digest.toLowerCase() !== observedDescriptionDigest || row.projection_digest.toLowerCase() !== projectionDigest || row.projection_json !== projectionJson) throw new ReviewDescriptionSnapshotConflictError(identity);
        return mapReviewDescriptionSnapshot(row);
      };
      const existing = select();
      if (existing !== null && existing !== undefined) return assertCompatible(existing);
      this.database.sqlite.query(`INSERT INTO review_description_snapshots (repository_id, pull_request_number, head_sha, base_sha, observed_description_digest, projection_digest, projection_json, observed_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(repository_id, pull_request_number, head_sha, base_sha, observed_description_digest) DO NOTHING`)
        .run(identity.repositoryId, identity.pullRequestNumber, identity.headSha, identity.baseSha, observedDescriptionDigest, projectionDigest, projectionJson, observedAt);
      const inserted = select();
      if (inserted === null || inserted === undefined) throw new Error("review description snapshot insert did not produce a row");
      return assertCompatible(inserted);
    });
  }

  /** Reads one bounded exact-head description projection without exposing raw prose. */
  readReviewDescriptionSnapshot(identityInput: ReviewDescriptionSnapshotIdentity): ReviewDescriptionSnapshot | undefined {
    const identity = reviewDescriptionIdentity(identityInput);
    return this.database.transaction(() => {
      const row = this.database.sqlite.query<ReviewDescriptionSnapshotRow, [string, number, string, string, string]>(
        `SELECT repository_id, pull_request_number, head_sha, base_sha, observed_description_digest, projection_digest, projection_json, observed_at
         FROM review_description_snapshots
         WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND base_sha = ? AND observed_description_digest = ?`,
      ).get(identity.repositoryId, identity.pullRequestNumber, identity.headSha, identity.baseSha, identity.observedDescriptionDigest);
      return row === null || row === undefined ? undefined : mapReviewDescriptionSnapshot(row);
    });
  }

  manualReviewCanRetry(repositoryId: string, pullRequestNumber: number, headSha: string): boolean {
    const job = this.database.sqlite.query<{ state: JobState; request_authority: "assignment" | "manual"; publication_committed_at: string | null; completion_code: string | null }, [string, number, string]>(
      "SELECT state, request_authority, publication_committed_at, completion_code FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND lower(head_sha) = lower(?) ORDER BY requested_at DESC LIMIT 1",
    ).get(repositoryId, pullRequestNumber, headSha);
    return job === null || job === undefined || (job.request_authority === "manual" && (job.state === "FAILED" || job.state === "CANCELLED") && job.publication_committed_at === null && job.completion_code !== "controller_summary_rejected");
  }
  recordPullRequestAuthor(repositoryId: string, pullRequestNumber: number, authorLogin: string): void {
    if (!Number.isSafeInteger(pullRequestNumber) || pullRequestNumber < 1 || !validGitHubLogin(authorLogin)) throw new TypeError("pull request author metadata requires a valid PR number and GitHub login");
    this.database.sqlite.query(`INSERT INTO pull_request_metadata (repository_id, pull_request_number, author_login, observed_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(repository_id, pull_request_number) DO UPDATE SET author_login = excluded.author_login, observed_at = excluded.observed_at`)
      .run(repositoryId, pullRequestNumber, authorLogin, now());
  }
  reviewJobRequestAuthority(jobId: string): "assignment" | "manual" {
    return this.database.sqlite.query<{ request_authority: "assignment" | "manual" }, [string]>("SELECT request_authority FROM review_jobs WHERE id = ?").get(jobId)?.request_authority ?? "assignment";
  }
  /** Returns a bounded, exact-head view of active jobs for request reconciliation. */
  listActiveReviewJobs(repositoryId: string, limit = REVIEW_REQUEST_RECONCILIATION_LIMIT): readonly ReviewJob[] {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new TypeError("active review job limit must be a positive safe integer");
    const boundedLimit = Math.min(limit, REVIEW_REQUEST_RECONCILIATION_LIMIT);
    const rows = this.database.sqlite.query<JobRow, [string, number]>(
      `SELECT id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, priority, requested_at, evidence_epoch, request_epoch, ci_fingerprint, policy_digest, observed_description_digest, projection_digest, completion_code, retry_not_before, request_authority
       FROM review_jobs
       WHERE repository_id = ? AND state IN ('QUEUED', 'RUNNING')
       ORDER BY requested_at, rowid, id
       LIMIT ?`,
    ).all(repositoryId, boundedLimit);
    return rows.map(mapJob);
  }

  runningReviewJobIds(repositoryId: string, pullRequestNumber: number, headSha: string): readonly string[] {
    return this.database.sqlite.query<{ id: string }, [string, number, string]>("SELECT id FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND state = 'RUNNING'")
      .all(repositoryId, pullRequestNumber, headSha).map((row) => row.id);
  }

  /** Returns every non-terminal job for a pull request so closure can cancel queued and running work. */
  reviewJobIdsForPullRequest(repositoryId: string, pullRequestNumber: number): readonly string[] {
    return this.database.sqlite.query<{ id: string }, [string, number]>(
      "SELECT id FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND state IN ('QUEUED', 'RUNNING') ORDER BY requested_at, id",
    ).all(repositoryId, pullRequestNumber).map((row) => row.id);
  }
  queuedReviewDepth(): number {
    const row = this.database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM review_jobs WHERE state = 'QUEUED'").get();
    return row?.count ?? 0;
  }

  /** Returns the operator-selected concurrency target, or undefined when unset. */
  getDashboardConcurrencyTarget(): number | undefined {
    const row = this.database.sqlite.query<{ max_concurrent_reviews: number }, []>(
      "SELECT max_concurrent_reviews FROM dashboard_settings WHERE id = 1",
    ).get();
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
    if (!Number.isSafeInteger(target) || target < 1 || target > MAX_DASHBOARD_CONCURRENCY) throw new TypeError(`dashboard concurrency target must be an integer between 1 and ${MAX_DASHBOARD_CONCURRENCY}`);
    const timestamp = now();
    this.database.sqlite.query(`INSERT INTO dashboard_settings (id, max_concurrent_reviews, updated_at)
      VALUES (1, ?, ?)
      ON CONFLICT(id) DO UPDATE SET max_concurrent_reviews = excluded.max_concurrent_reviews, updated_at = excluded.updated_at`)
      .run(target, timestamp);
    return target;
  }

  dashboardConcurrency(defaultConcurrency = 3): { readonly limit: number; readonly active: number; readonly queued: number } {
    const status = this.dashboardStatus(defaultConcurrency);
    return { limit: status.concurrency.target, active: status.concurrency.active, queued: status.queueDepth };
  }

  /** Records discovery health without touching any GitHub-derived snapshot. */
  recordDiscoveryHealth(repositoryId: string, component: DiscoveryHealthComponent, result: "success" | "rate_limited" | "transient" | "error"): void {
    const timestamp = now();
    this.database.sqlite.query(`INSERT INTO discovery_health (repository_id, component, last_attempt_at, last_success_at, last_error_kind)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(repository_id, component) DO UPDATE SET last_attempt_at = excluded.last_attempt_at,
        last_success_at = CASE WHEN excluded.last_success_at IS NOT NULL THEN excluded.last_success_at ELSE discovery_health.last_success_at END,
        last_error_kind = excluded.last_error_kind`)
      .run(repositoryId, component, timestamp, result === "success" ? timestamp : null, result === "success" ? null : result);
  }

  /** Stores only the non-secret authenticated GitHub login. Tokens never enter SQLite. */
  recordGitHubIdentity(host: string, login: string): void {
    if (host.length === 0 || !validGitHubLogin(login)) throw new TypeError("GitHub identity cache requires a valid host and login");
    this.database.sqlite.query(`INSERT INTO github_identity_cache (host, login, verified_at) VALUES (?, ?, ?)
      ON CONFLICT(host) DO UPDATE SET login = excluded.login, verified_at = excluded.verified_at`).run(host, login, now());
  }

  getGitHubIdentity(host: string): string | undefined {
    if (host.length === 0) return undefined;
    return this.database.sqlite.query<{ login: string }, [string]>("SELECT login FROM github_identity_cache WHERE host = ?").get(host)?.login;
  }

  /** Upserts only positively verified current review-request evidence. */
  upsertReviewRequest(request: Omit<ReviewRequestProjection, "observedAt">): void {
    if (!Number.isSafeInteger(request.pullRequestNumber) || request.pullRequestNumber < 1) throw new TypeError("review request pull request number must be a positive safe integer");
    if (!/^[0-9a-f]{40}$/i.test(request.headSha)) throw new TypeError("review request head SHA must be a 40-character Git commit ID");
    if (request.source !== "webhook" && request.source !== "poll") throw new TypeError("review request source must be webhook or poll");
    this.database.transaction(() => {
      const previous = this.database.sqlite.query<{ head_sha: string; request_epoch: string | null; requested_at: string | null; cleared_at: string | null }, [string, number]>(
        "SELECT head_sha, request_epoch, requested_at, cleared_at FROM review_requests WHERE repository_id = ? AND pull_request_number = ?",
      ).get(request.repositoryId, request.pullRequestNumber);
      // A delayed review_requested delivery must not resurrect a consumed
      // request after local publication already owns this exact-head card.
      // The webhook is still accepted for a genuinely newer request epoch.
      if (previous !== null && previous !== undefined && previous.cleared_at !== null && previous.head_sha.toLowerCase() === request.headSha.toLowerCase()) {
        const local = this.database.sqlite.query<{ submitted_at: string | null }, [string, number, string]>(
          "SELECT MAX(COALESCE(j.finished_at, j.requested_at)) AS submitted_at FROM review_jobs AS j WHERE j.repository_id = ? AND j.pull_request_number = ? AND lower(j.head_sha) = lower(?) AND j.state = 'COMPLETED' AND (j.completion_code IN ('publication_confirmed', 'publication_reconciled') OR j.publication_committed_at IS NOT NULL)",
        ).get(request.repositoryId, request.pullRequestNumber, request.headSha);
        const intent = this.database.sqlite.query<{ submitted_at: string | null }, [string, number, string]>(
          "SELECT MAX(completed_at) AS submitted_at FROM review_publication_intents WHERE repository_id = ? AND pull_request_number = ? AND lower(head_sha) = lower(?) AND state = 'COMPLETED'",
        ).get(request.repositoryId, request.pullRequestNumber, request.headSha);
        const remote = this.database.sqlite.query<{ submitted_at: string | null }, [string, number, string]>(
          "SELECT MAX(submitted_at) AS submitted_at FROM completed_review_snapshots WHERE repository_id = ? AND pull_request_number = ? AND lower(head_sha) = lower(?) AND status IN ('RESOLVED', 'MERGED')",
        ).get(request.repositoryId, request.pullRequestNumber, request.headSha);
        const durableSubmittedAt = [local?.submitted_at, intent?.submitted_at, remote?.submitted_at]
          .filter((value): value is string => value !== null && value !== undefined)
          .sort()
          .at(-1);
        const requestAt = request.requestedAt === undefined ? undefined : Date.parse(request.requestedAt);
        const durableAt = durableSubmittedAt === undefined ? Number.NaN : Date.parse(durableSubmittedAt);
        if (durableSubmittedAt !== undefined && (requestAt === undefined || !Number.isFinite(requestAt) || !Number.isFinite(durableAt) || requestAt <= durableAt)) return;
      }
      const timestamp = now();
      const requestEpoch = request.requestedAt ?? timestamp;
      this.database.sqlite.query(`INSERT INTO review_requests (repository_id, pull_request_number, head_sha, requested_at, request_epoch, source, observed_at, cleared_at, cleared_reason)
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
        .run(request.repositoryId, request.pullRequestNumber, request.headSha, request.requestedAt ?? null, requestEpoch, request.source, timestamp);
      const current = this.database.sqlite.query<{ head_sha: string; request_epoch: string | null }, [string, number]>(
        "SELECT head_sha, request_epoch FROM review_requests WHERE repository_id = ? AND pull_request_number = ?",
      ).get(request.repositoryId, request.pullRequestNumber);
      const requestEpochChanged = previous !== null && previous.cleared_at === null && previous.request_epoch !== current?.request_epoch;
      const headChanged = previous !== null && previous.cleared_at === null && previous.head_sha.toLowerCase() !== request.headSha.toLowerCase();
      if (headChanged || requestEpochChanged) this.cancelLiveReviewJobs(request.repositoryId, request.pullRequestNumber, headChanged ? "head_changed" : "stale_request");
    });
  }

  /** Clears visibility only after verified positive removal/closure evidence. */
  clearReviewRequest(repositoryId: string, pullRequestNumber: number, reason: string, headSha?: string): void {
    if (!Number.isSafeInteger(pullRequestNumber) || pullRequestNumber < 1) throw new TypeError("review request pull request number must be a positive safe integer");
    if (headSha !== undefined && !/^[0-9a-f]{40}$/i.test(headSha)) throw new TypeError("review request head SHA must be a 40-character Git commit ID");
    const boundedReason = terminalError(reason);
    this.database.transaction(() => {
      const timestamp = now();
      const updated = this.database.sqlite.query("UPDATE review_requests SET cleared_at = ?, cleared_reason = ? WHERE repository_id = ? AND pull_request_number = ? AND cleared_at IS NULL AND (? IS NULL OR lower(head_sha) = lower(?))")
        .run(timestamp, boundedReason, repositoryId, pullRequestNumber, headSha ?? null, headSha ?? null);
      if (updated.changes === 1) this.cancelLiveReviewJobs(repositoryId, pullRequestNumber, "request_not_active", undefined, "assignment");
    });
  }

  listOpenReviewRequests(repositoryId?: string): readonly ReviewRequestProjection[] {
    const rows = repositoryId === undefined
      ? this.database.sqlite.query<{ repository_id: string; pull_request_number: number; head_sha: string; requested_at: string | null; request_epoch: string | null; source: "webhook" | "poll"; observed_at: string }, []>("SELECT repository_id, pull_request_number, head_sha, requested_at, request_epoch, source, observed_at FROM review_requests WHERE cleared_at IS NULL ORDER BY observed_at DESC, repository_id, pull_request_number").all()
      : this.database.sqlite.query<{ repository_id: string; pull_request_number: number; head_sha: string; requested_at: string | null; request_epoch: string | null; source: "webhook" | "poll"; observed_at: string }, [string]>("SELECT repository_id, pull_request_number, head_sha, requested_at, request_epoch, source, observed_at FROM review_requests WHERE repository_id = ? AND cleared_at IS NULL ORDER BY observed_at DESC, pull_request_number").all(repositoryId);
    return rows.map((row) => ({ repositoryId: row.repository_id, pullRequestNumber: row.pull_request_number, headSha: row.head_sha, ...(row.requested_at === null ? {} : { requestedAt: row.requested_at }), source: row.source, observedAt: row.observed_at, ...(row.request_epoch === null ? {} : { requestEpoch: row.request_epoch }) } as ReviewRequestProjection));
  }

  /** Current request rows whose exact-head CI/job lifecycle needs refresh. */
  listReviewRequestsNeedingCi(repositoryId: string, limit = DASHBOARD_JOB_LIMIT): readonly ReviewRequestProjection[] {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new TypeError("review request CI bootstrap limit must be a positive safe integer");
    const boundedLimit = Math.min(limit, DASHBOARD_JOB_LIMIT);
    const rows = this.database.sqlite.query<{
      repository_id: string; pull_request_number: number; head_sha: string; requested_at: string | null; request_epoch: string | null; source: "webhook" | "poll"; observed_at: string;
    }, [string, number]>(`SELECT requests.repository_id, requests.pull_request_number, requests.head_sha, requests.requested_at, requests.request_epoch, requests.source, requests.observed_at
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
                AND (requests.requested_at IS NULL OR completed.submitted_at IS NULL OR completed.submitted_at >= requests.requested_at)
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
      LIMIT ?`).all(repositoryId, boundedLimit);
    return rows.map((row) => ({
      repositoryId: row.repository_id,
      pullRequestNumber: row.pull_request_number,
      headSha: row.head_sha,
      ...(row.requested_at === null ? {} : { requestedAt: row.requested_at }),
      ...(row.request_epoch === null ? {} : { requestEpoch: row.request_epoch }),
      source: row.source,
      observedAt: row.observed_at,
    }));
  }

  /**
   * Returns only the deployed pre-state-machine publication-stale shape.  The
   * reconciliation key is part of the predicate so a periodic turn cannot
   * classify the same legacy row twice.
   */
  listLegacyPublicationStaleCandidates(limit = 25): readonly LegacyPublicationStaleCandidate[] {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new TypeError("legacy publication migration limit must be a positive safe integer");
    const rows = this.database.sqlite.query<{
      id: string; repository_id: string; pull_request_number: number; head_sha: string; base_sha: string; review_config_id: string;
      priority: number; requested_at: string; error: string; completion_code: string | null; publication_committed_at: string | null;
      evidence_epoch: string | null; request_epoch: string | null; ci_fingerprint: string | null; policy_digest: string | null; historical_detail: string | null;
      observed_description_digest: string | null; projection_digest: string | null;
    }, [string, number]>(`SELECT jobs.id, jobs.repository_id, jobs.pull_request_number, jobs.head_sha, jobs.base_sha, jobs.review_config_id,
        jobs.priority, jobs.requested_at, jobs.error, jobs.completion_code, jobs.publication_committed_at,
        jobs.evidence_epoch, jobs.request_epoch, jobs.ci_fingerprint, jobs.policy_digest,
        jobs.observed_description_digest, jobs.projection_digest,
        (SELECT runs.detail_json FROM review_runs AS runs WHERE runs.job_id = jobs.id ORDER BY runs.attempt DESC LIMIT 1) AS historical_detail
      FROM review_jobs AS jobs
      WHERE jobs.state = 'CANCELLED'
        AND jobs.error = ?
        AND jobs.completion_code IS NULL
        AND NOT EXISTS (SELECT 1 FROM audit_log AS audit WHERE audit.reconciliation_key = 'review.legacy_publication_stale:' || jobs.id)
      ORDER BY jobs.finished_at, jobs.requested_at, jobs.rowid, jobs.id
      LIMIT ?`).all(LEGACY_PUBLICATION_STALE_ERROR, Math.min(limit, 100));
    return rows.map((row) => {
      const actions = this.database.sqlite.query<{
        action_key: string; state: LegacyPublicationStaleAction["state"]; job_id: string | null; evidence_epoch: string | null; detail_json: string | null;
        observed_description_digest: string | null; projection_digest: string | null; description_snapshot_key: string | null;
      }, [string, string, number, string]>("SELECT action_key, state, job_id, evidence_epoch, detail_json, observed_description_digest, projection_digest, description_snapshot_key FROM action_reservations WHERE job_id = ? OR (job_id IS NULL AND repository_id = ? AND pull_request_number = ? AND head_sha = ?) ORDER BY reserved_at, id").all(row.id, row.repository_id, row.pull_request_number, row.head_sha).map((action) => {
        const detail = parsedDetail(action.detail_json);
        return {
          actionKey: action.action_key,
          state: action.state,
          ...(action.job_id === null ? {} : { jobId: action.job_id }),
          ...(action.evidence_epoch === null ? {} : { evidenceEpoch: action.evidence_epoch }),
          ...(action.observed_description_digest === null ? {} : { observedDescriptionDigest: action.observed_description_digest.toLowerCase() }),
          ...(action.projection_digest === null ? {} : { projectionDigest: action.projection_digest.toLowerCase() }),
          ...(action.description_snapshot_key === null ? {} : { descriptionSnapshotKey: action.description_snapshot_key }),
          ...(detail === undefined ? {} : { detail }),
        };
      });
      const intents = this.database.sqlite.query<{
        id: string; action_key: string; state: LegacyPublicationStaleIntent["state"]; evidence_epoch: string; base_sha: string; review_config_id: string;
        policy_digest: string | null; request_epoch: string | null; ci_fingerprint: string | null; verdict: LegacyPublicationStaleIntent["verdict"];
        body: string; job_id: string | null; retry_not_before: string | null; detail_json: string | null;
        observed_description_digest: string | null; projection_digest: string | null; description_snapshot_key: string | null;
      }, [string, string, number, string]>(`SELECT id, action_key, state, evidence_epoch, base_sha, review_config_id, policy_digest, request_epoch,
        ci_fingerprint, verdict, body, job_id, retry_not_before, detail_json, observed_description_digest, projection_digest, description_snapshot_key
        FROM review_publication_intents WHERE job_id = ? OR (job_id IS NULL AND repository_id = ? AND pull_request_number = ? AND head_sha = ?) ORDER BY updated_at, id`).all(row.id, row.repository_id, row.pull_request_number, row.head_sha).map((intent) => {
        const detail = parsedDetail(intent.detail_json);
        return {
          id: intent.id, actionKey: intent.action_key, state: intent.state, evidenceEpoch: intent.evidence_epoch, baseSha: intent.base_sha,
          reviewConfigId: intent.review_config_id, ...(intent.policy_digest === null ? {} : { policyDigest: intent.policy_digest }),
          ...(intent.request_epoch === null ? {} : { requestEpoch: intent.request_epoch }), ...(intent.ci_fingerprint === null ? {} : { ciFingerprint: intent.ci_fingerprint }),
          ...(intent.observed_description_digest === null ? {} : { observedDescriptionDigest: intent.observed_description_digest.toLowerCase() }),
          ...(intent.projection_digest === null ? {} : { projectionDigest: intent.projection_digest.toLowerCase() }),
          ...(intent.description_snapshot_key === null ? {} : { descriptionSnapshotKey: intent.description_snapshot_key }),
          verdict: intent.verdict, body: intent.body, ...(intent.job_id === null ? {} : { jobId: intent.job_id }), ...(intent.retry_not_before === null ? {} : { retryNotBefore: intent.retry_not_before }),
          ...(detail === undefined ? {} : { detail }),
        };
      });
      const historicalDetail = parsedDetail(row.historical_detail);
      return {
        jobId: row.id, repositoryId: row.repository_id, pullRequestNumber: row.pull_request_number, headSha: row.head_sha,
        baseSha: row.base_sha, reviewConfigId: row.review_config_id, priority: row.priority, requestedAt: row.requested_at,
        error: LEGACY_PUBLICATION_STALE_ERROR, ...(row.completion_code === null ? {} : { completionCode: row.completion_code }),
        ...(row.publication_committed_at === null ? {} : { publicationCommittedAt: row.publication_committed_at }),
        ...(row.request_epoch === null ? {} : { requestEpoch: row.request_epoch }), ...(row.evidence_epoch === null ? {} : { evidenceEpoch: row.evidence_epoch }),
        ...(row.ci_fingerprint === null ? {} : { ciFingerprint: row.ci_fingerprint }), ...(row.policy_digest === null ? {} : { policyDigest: row.policy_digest }),
        ...(row.observed_description_digest === null ? {} : { observedDescriptionDigest: row.observed_description_digest.toLowerCase() }),
        ...(row.projection_digest === null ? {} : { projectionDigest: row.projection_digest.toLowerCase() }),
        ...(historicalDetail === undefined ? {} : { historicalDetail }), actions, intents,
      } satisfies LegacyPublicationStaleCandidate;
    });
  }

  /** Classifies durable local evidence without consulting GitHub. */
  classifyLegacyPublicationStaleCandidate(candidate: LegacyPublicationStaleCandidate): LegacyPublicationStaleLocalClassification {
    const completedIntent = candidate.intents.find((intent) => intent.state === "COMPLETED" && publicationBodyFromDetail({ body: intent.body }) !== undefined && (intent.verdict === "APPROVED" || intent.verdict === "CHANGES_REQUESTED"));
    const completedAction = candidate.actions.find((action) => action.state === "COMPLETED" && publicationBodyFromDetail(action.detail) !== undefined && publicationVerdictFromAction(action.actionKey, action.detail) !== undefined);
    const invalidCompletedEvidence = candidate.intents.some((intent) => intent.state === "COMPLETED" && publicationBodyFromDetail({ body: intent.body }) === undefined)
      || candidate.actions.some((action) => action.state === "COMPLETED" && publicationBodyFromDetail(action.detail) === undefined);
    const historicalBody = publicationBodyFromDetail(candidate.historicalDetail);
    const historicalVerdict = publicationVerdictFromAction(`publish:${String(detailRecord(candidate.historicalDetail)?.verdict ?? "")}`, candidate.historicalDetail);
    if (completedIntent !== undefined || completedAction !== undefined || (historicalBody !== undefined && historicalVerdict !== undefined && exactCommitFromDetail(candidate.historicalDetail, candidate.headSha))) {
      const completedBody = completedIntent?.body ?? publicationBodyFromDetail(completedAction?.detail) ?? historicalBody;
      const completedEpoch = completedIntent?.evidenceEpoch ?? completedAction?.evidenceEpoch ?? candidate.evidenceEpoch;
      const completedDetail: Record<string, JsonValue> = { phase: "reconciliation", code: "publication_reconciled", evidence: "completed_publication" };
      if (completedEpoch !== undefined) completedDetail.evidenceEpoch = completedEpoch;
      if (completedBody !== undefined) {
        const markerDigest = publicationMarkerDigest(completedBody);
        if (markerDigest !== undefined) completedDetail.markerDigest = markerDigest;
      }
      return { kind: "completed", detail: boundedOutcomeDetail(completedDetail) };
    }

    const boundaryIntent = candidate.intents.find((intent) => intent.state === "AMBIGUOUS" || intent.state === "RECONCILING");
    const boundaryAction = candidate.actions.find((action) => action.state === "RESERVED" || action.state === "AMBIGUOUS");
    const boundaryBody = boundaryIntent === undefined ? publicationBodyFromDetail(boundaryAction?.detail) ?? historicalBody : publicationBodyFromDetail({ body: boundaryIntent.body });
    const boundaryVerdict = boundaryIntent?.verdict ?? (boundaryAction === undefined ? undefined : publicationVerdictFromAction(boundaryAction.actionKey, boundaryAction.detail)) ?? historicalVerdict;
    const boundaryEpoch = boundaryIntent?.evidenceEpoch ?? boundaryAction?.evidenceEpoch ?? candidate.evidenceEpoch ?? (boundaryAction === undefined ? undefined : publicationEpochFromAction(boundaryAction.actionKey, boundaryAction.detail))
      ?? sha256Hex(canonicalizeJson({ legacyJobId: candidate.jobId, actionKey: boundaryIntent?.actionKey ?? boundaryAction?.actionKey ?? "publication", headSha: candidate.headSha.toLowerCase() }));
    if (boundaryIntent !== undefined || boundaryAction !== undefined || candidate.publicationCommittedAt !== undefined || invalidCompletedEvidence) {
      if (boundaryBody !== undefined && boundaryVerdict !== undefined && boundaryEpoch !== undefined) {
        const actionKey = boundaryIntent?.actionKey ?? boundaryAction?.actionKey ?? `publish:${boundaryVerdict}:${boundaryEpoch}`;
        const reconciliationDetail: Record<string, JsonValue> = { phase: "reconciliation", code: "publication_ambiguous", actionKey, evidenceEpoch: boundaryEpoch };
        return {
          kind: "reconciling", actionKey, verdict: boundaryVerdict, body: boundaryBody, evidenceEpoch: boundaryEpoch,
          detail: boundedOutcomeDetail(reconciliationDetail),
        };
      }
      return { kind: "unprovable", code: "legacy_publication_unprovable", detail: boundedOutcomeDetail({ phase: "reconciliation", code: "legacy_publication_unprovable", reason: "publication boundary has no valid deterministic marker" }) };
    }

    if (!descriptionIdentityIsCurrent(candidate)) return { kind: "unprovable", code: "legacy_publication_unprovable", detail: boundedOutcomeDetail({ phase: "reconciliation", code: "legacy_publication_unprovable", reason: "review job is not sealed to complete description identity" }) };
    const invalidResumableEvidence = candidate.intents.some((intent) => (intent.state === "PENDING" || intent.state === "DEFERRED") && (
      publicationBodyFromDetail({ body: intent.body }) === undefined
      || !publicationDescriptionIdentityIsCurrent(intent)
    ));
    if (invalidResumableEvidence) return { kind: "unprovable", code: "legacy_publication_unprovable", detail: boundedOutcomeDetail({ phase: "reconciliation", code: "legacy_publication_unprovable", reason: "publication intent is not sealed to complete description identity" }) };
    const resumable = candidate.intents.find((intent) => (intent.state === "PENDING" || intent.state === "DEFERRED") && publicationBodyFromDetail({ body: intent.body }) !== undefined && publicationDescriptionIdentityIsCurrent(intent));
    if (resumable !== undefined) {
      const resumeDetail: Record<string, JsonValue> = { phase: "reconciliation", code: "publication_resume", intentId: resumable.id };
      const markerDigest = publicationMarkerDigest(resumable.body);
      if (markerDigest !== undefined) resumeDetail.markerDigest = markerDigest;
      return { kind: "publication_resume", intentId: resumable.id, ...(resumable.retryNotBefore === undefined ? {} : { retryNotBefore: resumable.retryNotBefore }), detail: boundedOutcomeDetail(resumeDetail) };
    }
    return { kind: "controller_admission" };
  }

  /** Applies one classified migration under a compare-and-set transaction. */
  applyLegacyPublicationStaleDecision(jobId: string, decision: LegacyPublicationStaleLocalClassification | LegacyPublicationStaleRemoteDecision): LegacyPublicationStaleMigrationOutcome {
    return this.database.transaction(() => {
      const key = `review.legacy_publication_stale:${jobId}`;
      if (this.database.sqlite.query<{ id: string }, [string]>("SELECT id FROM audit_log WHERE reconciliation_key = ?").get(key)) return "already_applied";
      const current = this.database.sqlite.query<{
        repository_id: string; pull_request_number: number; head_sha: string; base_sha: string; review_config_id: string; priority: number;
        requested_at: string; state: JobState; error: string | null; completion_code: string | null; publication_committed_at: string | null;
        observed_description_digest: string | null; projection_digest: string | null;
      }, [string]>("SELECT repository_id, pull_request_number, head_sha, base_sha, review_config_id, priority, requested_at, state, error, completion_code, publication_committed_at, observed_description_digest, projection_digest FROM review_jobs WHERE id = ?").get(jobId);
      if (!current) return "not_found";
      if (current.state !== "CANCELLED" || current.error !== LEGACY_PUBLICATION_STALE_ERROR || current.completion_code !== null) return "already_applied";
      if (decision.kind === "defer") return "deferred";
      const timestamp = now();
      let outcome: LegacyPublicationStaleMigrationOutcome;
      let migrationIntentId: string | undefined;
      const suppliedDetail = "detail" in decision ? decision.detail : undefined;
      let detail: JsonValue = suppliedDetail ?? { phase: "reconciliation", code: decision.kind };
      if (decision.kind === "publication_resume" || decision.kind === "controller_requeued" || decision.kind === "reconciling") {
        if (!descriptionIdentityIsCurrent({ observedDescriptionDigest: current.observed_description_digest, projectionDigest: current.projection_digest })) {
          decision = { kind: "unprovable", code: "legacy_publication_unprovable", detail: boundedOutcomeDetail({ phase: "reconciliation", code: "legacy_publication_unprovable", reason: "review job is not sealed to complete description identity" }) };
          detail = decision.detail;
        }
      }
      if (decision.kind === "publication_resume") {
        const publicationIdentity = this.database.sqlite.query<{ observed_description_digest: string | null; projection_digest: string | null; description_snapshot_key: string | null }, [string]>("SELECT observed_description_digest, projection_digest, description_snapshot_key FROM review_publication_intents WHERE id = ?").get(decision.intentId);
        if (!publicationDescriptionIdentityIsCurrent(publicationIdentity === undefined || publicationIdentity === null ? {} : {
          observedDescriptionDigest: publicationIdentity.observed_description_digest,
          projectionDigest: publicationIdentity.projection_digest,
          descriptionSnapshotKey: publicationIdentity.description_snapshot_key,
        })) {
          decision = { kind: "unprovable", code: "legacy_publication_unprovable", detail: boundedOutcomeDetail({ phase: "reconciliation", code: "legacy_publication_unprovable", reason: "publication intent is not sealed to complete description identity" }) };
          detail = decision.detail;
        }
      }
      if (decision.kind === "publication_resume" || decision.kind === "controller_requeued") {
        const conflicting = this.database.sqlite.query<{ id: string }, [string, number, string]>(
          "SELECT id FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND id != ? AND state IN ('QUEUED', 'RUNNING') LIMIT 1",
        ).get(current.repository_id, current.pull_request_number, jobId);
        if (conflicting !== null && conflicting !== undefined) {
          this.auditLiveConstraintOutcome(current.repository_id, current.pull_request_number, `legacy_publication_${decision.kind}`, jobId, conflicting.id);
          return "live_conflict";
        }
      }
      if (decision.kind === "completed") {
        this.database.sqlite.query("UPDATE review_jobs SET state = 'COMPLETED', finished_at = ?, error = NULL, completion_code = 'publication_reconciled', heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE id = ? AND state = 'CANCELLED' AND error = ? AND completion_code IS NULL").run(timestamp, jobId, LEGACY_PUBLICATION_STALE_ERROR);
        outcome = "resolved";
      } else if (decision.kind === "reconciling") {
        const existingIntent = this.database.sqlite.query<{ id: string; job_id: string | null; state: PublicationIntentState }, [string, string, string, number, string, string]>("SELECT id, job_id, state FROM review_publication_intents WHERE (job_id = ? AND action_key = ?) OR (job_id IS NULL AND repository_id = ? AND pull_request_number = ? AND head_sha = ? AND action_key = ?) ORDER BY updated_at DESC LIMIT 1").get(jobId, decision.actionKey, current.repository_id, current.pull_request_number, current.head_sha, decision.actionKey);
        const intentId = existingIntent?.id ?? randomUUID();
        migrationIntentId = intentId;
        const intentDetail = canonicalizeJson(decision.detail);
        if (existingIntent === undefined || existingIntent === null) {
          this.database.sqlite.query(`INSERT INTO review_publication_intents (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, policy_digest, evidence_epoch, action_key, verdict, body, job_id, state, detail_json, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'RECONCILING', ?, ?, ?)`).run(intentId, current.repository_id, current.pull_request_number, current.head_sha, current.base_sha, current.review_config_id, null, decision.evidenceEpoch, decision.actionKey, decision.verdict, decision.body, jobId, intentDetail, timestamp, timestamp);
        } else {
          this.database.sqlite.query("UPDATE review_publication_intents SET state = 'RECONCILING', job_id = COALESCE(job_id, ?), detail_json = ?, updated_at = ? WHERE id = ? AND state NOT IN ('COMPLETED', 'RELEASED')").run(jobId, intentDetail, timestamp, intentId);
        }
        const action = this.database.sqlite.query<{ id: string; state: LegacyPublicationStaleAction["state"] }, [string, number, string, string]>("SELECT id, state FROM action_reservations WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND action_key = ?").get(current.repository_id, current.pull_request_number, current.head_sha, decision.actionKey);
        if (action === undefined || action === null) {
          this.database.sqlite.query("INSERT INTO action_reservations (id, repository_id, pull_request_number, head_sha, action_key, state, reserved_at, completed_at, detail_json, job_id, evidence_epoch) VALUES (?, ?, ?, ?, ?, 'AMBIGUOUS', ?, NULL, ?, ?, ?)").run(randomUUID(), current.repository_id, current.pull_request_number, current.head_sha, decision.actionKey, timestamp, canonicalizeJson({ body: decision.body, evidenceEpoch: decision.evidenceEpoch }), jobId, decision.evidenceEpoch);
        } else if (action.state === "RELEASED") {
          this.database.sqlite.query("UPDATE action_reservations SET state = 'AMBIGUOUS', reserved_at = ?, completed_at = NULL, detail_json = ?, job_id = ?, evidence_epoch = ? WHERE id = ?").run(timestamp, canonicalizeJson({ body: decision.body, evidenceEpoch: decision.evidenceEpoch }), jobId, decision.evidenceEpoch, action.id);
        } else if (action.state !== "COMPLETED") {
          this.database.sqlite.query("UPDATE action_reservations SET job_id = COALESCE(job_id, ?), evidence_epoch = COALESCE(evidence_epoch, ?), detail_json = COALESCE(detail_json, ?) WHERE id = ?").run(jobId, decision.evidenceEpoch, canonicalizeJson({ body: decision.body, evidenceEpoch: decision.evidenceEpoch }), action.id);
        }
        this.database.sqlite.query("UPDATE review_jobs SET state = 'FAILED', finished_at = ?, error = 'publication_ambiguous', completion_code = 'publication_ambiguous', heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE id = ? AND state = 'CANCELLED' AND error = ? AND completion_code IS NULL").run(timestamp, jobId, LEGACY_PUBLICATION_STALE_ERROR);
        outcome = "reconciling";
      } else if (decision.kind === "publication_resume") {
        const updated = this.database.sqlite.query("UPDATE review_jobs SET state = 'QUEUED', requested_at = ?, started_at = NULL, finished_at = NULL, error = NULL, completion_code = NULL, retry_not_before = ?, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE id = ? AND state = 'CANCELLED' AND error = ? AND completion_code IS NULL").run(timestamp, decision.retryNotBefore ?? null, jobId, LEGACY_PUBLICATION_STALE_ERROR);
        if (updated.changes !== 1) return "already_applied";
        this.database.sqlite.query("UPDATE review_publication_intents SET state = CASE WHEN state = 'PENDING' THEN 'DEFERRED' ELSE state END, job_id = COALESCE(job_id, ?), detail_json = COALESCE(?, detail_json), updated_at = ? WHERE id = ? AND state IN ('PENDING', 'DEFERRED')").run(jobId, canonicalizeJson(decision.detail), timestamp, decision.intentId);
        outcome = "publication_resume";
      } else if (decision.kind === "controller_requeued") {
        const updated = this.database.sqlite.query("UPDATE review_jobs SET state = 'QUEUED', base_sha = ?, requested_at = ?, started_at = NULL, finished_at = NULL, error = NULL, completion_code = NULL, retry_not_before = NULL, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL, publication_committed_at = NULL, ci_snapshot_id = ?, evidence_epoch = ?, request_epoch = ?, ci_fingerprint = ?, policy_digest = ? WHERE id = ? AND state = 'CANCELLED' AND error = ? AND completion_code IS NULL AND publication_committed_at IS NULL").run(decision.baseSha, timestamp, decision.snapshotId, decision.evidenceEpoch, decision.requestEpoch ?? null, decision.ciFingerprint ?? null, decision.policyDigest ?? null, jobId, LEGACY_PUBLICATION_STALE_ERROR);
        if (updated.changes !== 1) return "already_applied";
        outcome = "controller_requeued";
      } else if (decision.kind === "terminal" || decision.kind === "unprovable") {
        const code = decision.code;
        const terminalState = code === "legacy_publication_unprovable" || code === "ci_not_authorized" || code === "ci_running" ? "FAILED" : "CANCELLED";
        this.database.sqlite.query("UPDATE review_jobs SET state = ?, finished_at = ?, error = ?, completion_code = ?, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE id = ? AND state = 'CANCELLED' AND error = ? AND completion_code IS NULL").run(terminalState, timestamp, code, code, jobId, LEGACY_PUBLICATION_STALE_ERROR);
        outcome = "terminal";
      } else {
        return "deferred";
      }
      const detailObject = detailRecord(detail);
      const auditDetail: Record<string, JsonValue> = detailObject === undefined ? { detail } : { ...detailObject };
      auditDetail.migration = "legacy_publication_stale";
      auditDetail.jobId = jobId;
      auditDetail.outcome = outcome;
      auditDetail.oldState = current.state;
      auditDetail.oldError = current.error ?? "";
      auditDetail.headSha = current.head_sha;
      if (migrationIntentId !== undefined) auditDetail.intentId = migrationIntentId;
      if (decision.kind === "publication_resume") {
        auditDetail.intentId = decision.intentId;
        if (decision.retryNotBefore !== undefined) auditDetail.retryNotBefore = decision.retryNotBefore;
      }
      if (decision.kind === "reconciling") {
        auditDetail.actionKey = decision.actionKey;
        auditDetail.evidenceEpoch = decision.evidenceEpoch;
        const markerDigest = publicationMarkerDigest(decision.body);
        if (markerDigest !== undefined) auditDetail.markerDigest = markerDigest;
      }
      if (decision.kind === "controller_requeued") {
        auditDetail.snapshotId = decision.snapshotId;
        auditDetail.evidenceEpoch = decision.evidenceEpoch;
        if (decision.requestEpoch !== undefined) auditDetail.requestEpoch = decision.requestEpoch;
        if (decision.ciFingerprint !== undefined) auditDetail.ciFingerprint = decision.ciFingerprint;
        if (decision.policyDigest !== undefined) auditDetail.policyDigest = decision.policyDigest;
      }
      detail = boundedOutcomeDetail(auditDetail);
      this.database.sqlite.query("INSERT INTO audit_log (id, repository_id, event_type, subject, detail_json, created_at, reconciliation_key) VALUES (?, ?, 'review.legacy_publication_stale', ?, ?, ?, ?)").run(randomUUID(), current.repository_id, jobId, canonicalizeJson(detail), timestamp, key);
      return outcome;
    });
  }

  setDashboardConcurrency(target: number): { readonly limit: number; readonly active: number; readonly queued: number } {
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
    const terminalPullRequestKeys = new Set([...terminalExactHeadKeys].map((key) => key.slice(0, key.lastIndexOf(":"))));
    const authorByKey = new Map<string, string>(this.database.sqlite.query<{ repository_id: string; pull_request_number: number; author_login: string }, []>("SELECT repository_id, pull_request_number, author_login FROM pull_request_metadata").all()
      .map((row) => [`${row.repository_id}:${row.pull_request_number}`, row.author_login] as const));
    const timestamp = now();
    const localCompletionCutoff = Date.now() - LOCAL_COMPLETION_CONTINUITY_MS;
    const remoteCompletedKeys = new Set(completedReviews.filter((review) => review.tag !== MERGED_WITHOUT_FIX_TAG).map((review) => `${review.repositoryId}:${review.pullRequestNumber}`));
    const jobs = this.database.sqlite.query<DashboardCardJobRow, []>(`SELECT jobs.id, jobs.repository_id, jobs.pull_request_number,
      jobs.head_sha, jobs.base_sha, jobs.review_config_id, jobs.state, jobs.priority,
      jobs.requested_at, jobs.started_at, jobs.finished_at, jobs.error,
      jobs.completion_code, jobs.retry_not_before, jobs.evidence_epoch,
      jobs.request_epoch, jobs.policy_digest, jobs.observed_description_digest, jobs.projection_digest, jobs.ci_snapshot_id, jobs.request_authority,
      jobs.publication_committed_at, jobs.claim_token, jobs.lease_expires_at,
      (SELECT intents.state FROM review_publication_intents AS intents WHERE intents.job_id = jobs.id ORDER BY intents.updated_at DESC, intents.id DESC LIMIT 1) AS publication_state,
      (SELECT runs.verdict FROM review_runs AS runs WHERE runs.job_id = jobs.id AND runs.state = 'COMPLETED' ORDER BY runs.attempt DESC LIMIT 1) AS completed_verdict,
      (SELECT actions.action_key FROM action_reservations AS actions WHERE actions.job_id = jobs.id AND actions.state = 'COMPLETED' ORDER BY actions.completed_at DESC, actions.id DESC LIMIT 1) AS completed_action_key,
      (SELECT json_extract(intents.detail_json, '$.code') FROM review_publication_intents AS intents WHERE intents.job_id = jobs.id AND intents.state = 'COMPLETED' ORDER BY intents.completed_at DESC, intents.id DESC LIMIT 1) AS completed_publication_code,
      COALESCE(
        (SELECT intents.completed_at FROM review_publication_intents AS intents WHERE intents.job_id = jobs.id AND intents.state = 'COMPLETED' ORDER BY intents.completed_at DESC, intents.id DESC LIMIT 1),
        (SELECT actions.completed_at FROM action_reservations AS actions WHERE actions.job_id = jobs.id AND actions.state = 'COMPLETED' ORDER BY actions.completed_at DESC, actions.id DESC LIMIT 1)
      ) AS completed_submitted_at,
      repositories.owner, repositories.name, repositories.github_host,
      repositories.require_passed_ci
      FROM review_jobs AS jobs
      JOIN repositories ON repositories.id = jobs.repository_id
      ORDER BY jobs.rowid DESC LIMIT ${DASHBOARD_JOB_LIMIT * 5}`).all();
    const currentCi = this.database.sqlite.query<DashboardCurrentCiRow, []>(`SELECT current.id, current.rowid, current.repository_id,
      current.pull_request_number, current.head_sha, current.status, current.running,
      current.authorization_fingerprint
      FROM ci_snapshots AS current
      WHERE NOT EXISTS (
        SELECT 1 FROM ci_snapshots AS newer
        WHERE newer.repository_id = current.repository_id
          AND newer.pull_request_number = current.pull_request_number
          AND newer.rowid > current.rowid
      )`).all();
    const ciByKey = new Map(currentCi.map((row) => [`${row.repository_id}:${row.pull_request_number}`, row]));
    const publicationIntents = this.database.sqlite.query<DashboardPublicationRow, []>(`SELECT intents.repository_id, intents.pull_request_number, intents.head_sha,
      intents.action_key, intents.state, intents.verdict, intents.evidence_epoch, intents.request_epoch,
      intents.job_id, intents.updated_at, intents.completed_at, intents.retry_not_before, intents.detail_json,
      repositories.owner, repositories.name, repositories.github_host
      FROM review_publication_intents AS intents
      JOIN repositories ON repositories.id = intents.repository_id
      WHERE intents.state IN ('PENDING', 'DEFERRED', 'AMBIGUOUS', 'RECONCILING', 'COMPLETED')
      ORDER BY intents.updated_at DESC, intents.id DESC
      LIMIT ${DASHBOARD_JOB_LIMIT * 5}`).all();
    const publicationActions = this.database.sqlite.query<{
      repository_id: string; pull_request_number: number; head_sha: string; action_key: string;
      state: "RESERVED" | "AMBIGUOUS" | "COMPLETED"; evidence_epoch: string | null; job_id: string | null;
      detail_json: string | null; reserved_at: string; completed_at: string | null;
      owner: string; name: string; github_host: string | null;
    }, []>(`SELECT actions.repository_id, actions.pull_request_number, actions.head_sha, actions.action_key,
      actions.state, actions.evidence_epoch, actions.job_id, actions.detail_json, actions.reserved_at, actions.completed_at,
      repositories.owner, repositories.name, repositories.github_host
      FROM action_reservations AS actions
      JOIN repositories ON repositories.id = actions.repository_id
      WHERE actions.state IN ('RESERVED', 'AMBIGUOUS', 'COMPLETED')
      ORDER BY COALESCE(actions.completed_at, actions.reserved_at) DESC, actions.id DESC
      LIMIT ${DASHBOARD_JOB_LIMIT * 5}`).all().flatMap((row): DashboardPublicationRow[] => {
      const verdict = publicationVerdictFromAction(row.action_key, parsedDetail(row.detail_json));
      if (verdict === undefined) return [];
      return [{
        repository_id: row.repository_id, pull_request_number: row.pull_request_number, head_sha: row.head_sha,
        action_key: row.action_key, state: row.state === "COMPLETED" ? "COMPLETED" : row.state === "AMBIGUOUS" ? "AMBIGUOUS" : "PENDING",
        verdict, evidence_epoch: row.evidence_epoch ?? `action:${row.action_key}`, request_epoch: null, job_id: row.job_id,
        updated_at: row.completed_at ?? row.reserved_at, completed_at: row.completed_at, retry_not_before: null, detail_json: row.detail_json,
        owner: row.owner, name: row.name, github_host: row.github_host,
      }];
    });
    const publicationStateRank = (state: PublicationIntentState): number => state === "COMPLETED" ? 4 : state === "AMBIGUOUS" ? 3 : state === "RECONCILING" ? 2 : 1;
    const publicationEvidenceRank = (publication: DashboardPublicationRow): number => {
      const code = detailRecord(parsedDetail(publication.detail_json))?.code;
      return publicationStateRank(publication.state) * 10 + (code === "publication_reconciled" ? 2 : code === "publication_confirmed" ? 1 : 0);
    };
    const publicationByKey = new Map<string, DashboardPublicationRow>();
    for (const candidate of [...publicationIntents, ...publicationActions]) {
      const key = `${candidate.repository_id}:${candidate.pull_request_number}`;
      const current = publicationByKey.get(key);
      const exactHead = current !== undefined && candidate.head_sha.toLowerCase() === current.head_sha.toLowerCase();
      if (current === undefined || (!exactHead && candidate.updated_at > current.updated_at) || (exactHead && (publicationEvidenceRank(candidate) > publicationEvidenceRank(current) || (publicationEvidenceRank(candidate) === publicationEvidenceRank(current) && candidate.updated_at > current.updated_at)))) publicationByKey.set(key, candidate);
    }
    const requestByKey = new Map(requests.map((row) => [`${row.repository_id}:${row.pull_request_number}`, row]));
    const repositoryById = new Map(this.database.sqlite.query<{ id: string; owner: string; name: string; github_host: string | null }, []>("SELECT id, owner, name, github_host FROM repositories").all().map((row) => [row.id, row] as const));
    const cards = new Map<string, DashboardCard>();
    const keyOf = (repositoryId: string, pullRequestNumber: number): string => `${repositoryId}:${pullRequestNumber}`;
    const urlOf = (repositoryId: string, pullRequestNumber: number, owner?: string, name?: string, host?: string | null): string => {
      if (owner !== undefined && name !== undefined) return `https://${host ?? "github.com"}/${owner}/${name}/pull/${pullRequestNumber}`;
      const request = requestByKey.get(keyOf(repositoryId, pullRequestNumber));
      if (request) return `https://${request.github_host ?? "github.com"}/${request.owner}/${request.name}/pull/${pullRequestNumber}`;
      const repository = repositoryById.get(repositoryId);
      return repository === undefined ? `https://github.com/${repositoryId}/pull/${pullRequestNumber}` : `https://${repository.github_host ?? "github.com"}/${repository.owner}/${repository.name}/pull/${pullRequestNumber}`;
    };
    const sameHead = (left: string | undefined, right: string | undefined): boolean => left !== undefined && right !== undefined && left.toLowerCase() === right.toLowerCase();
    const requestEpochOf = (request: DashboardRequestRow): string => request.request_epoch ?? request.requested_at ?? "";
    const isNewer = (left: string | undefined, right: string | undefined): boolean => {
      if (left === undefined || right === undefined) return false;
      const leftTime = Date.parse(left);
      const rightTime = Date.parse(right);
      return Number.isFinite(leftTime) && Number.isFinite(rightTime) ? leftTime > rightTime : left > right;
    };
    const currentEpochFor = (job: DashboardCardJobRow, ci: DashboardCurrentCiRow | undefined): string | undefined => {
      if (!ci || !sameHead(ci.head_sha, job.head_sha)) return undefined;
      return this.getReviewEvidenceEpoch(job.repository_id, job.pull_request_number, job.head_sha, {
        baseSha: job.base_sha,
        reviewConfigId: job.review_config_id,
        ...(job.policy_digest === null ? {} : { policyDigest: job.policy_digest }),
        ...(job.observed_description_digest === null ? {} : { observedDescriptionDigest: job.observed_description_digest }),
        ...(job.projection_digest === null ? {} : { projectionDigest: job.projection_digest }),
      }, ci.id).digest;
    };
    const isCurrentJob = (job: DashboardCardJobRow, ci: DashboardCurrentCiRow | undefined): boolean => {
      const expected = currentEpochFor(job, ci);
      return expected !== undefined && job.evidence_epoch !== null && job.evidence_epoch === expected;
    };
    const currentCiAuthorized = (job: DashboardCardJobRow, ci: DashboardCurrentCiRow | undefined): boolean =>
      job.require_passed_ci === 0 || (ci !== undefined && sameHead(ci.head_sha, job.head_sha) && ci.running === 0 && ci.status === "PASSED");
    const liveReviewRun = (job: DashboardCardJobRow): boolean =>
      job.state === "RUNNING" && job.claim_token !== null && job.lease_expires_at !== null && job.lease_expires_at > timestamp
      && this.database.sqlite.query<{ id: string }, [string]>("SELECT id FROM review_runs WHERE job_id = ? AND state = 'RUNNING' LIMIT 1").get(job.id) !== null;
    const liveClaim = (job: DashboardCardJobRow): boolean => liveReviewRun(job);
    const actionFields = (job: DashboardCardJobRow): Pick<DashboardCard, "jobId" | "priority" | "cancellable" | "retryable"> => ({
      jobId: job.id,
      priority: job.priority,
      cancellable: job.state === "QUEUED" || job.state === "RUNNING",
      ...(job.state === "FAILED" && job.publication_committed_at === null && isRetryableReviewFailure(job.error ?? undefined, job.completion_code ?? undefined) ? { retryable: true } : {}),
    });
    const queuedCard = (job: DashboardCardJobRow, ci: DashboardCurrentCiRow | undefined, requestedAt?: string): DashboardCard => {
      const gate: DashboardQueuedCard["gate"] = (ci !== undefined && sameHead(ci.head_sha, job.head_sha) && (ci.running === 1 || ci.status === "PENDING")) || job.completion_code === "ci_running"
        ? { kind: "CI_RUNNING", tag: "CI RUNNING", copy: "Waiting for CI checks to finish.", ...(job.retry_not_before === null ? {} : { retryNotBefore: job.retry_not_before }) }
        : job.retry_not_before === null
          ? { kind: "NONE", tag: "QUEUED", copy: "Queued for review." }
          : { kind: "RATE_LIMITED", tag: "RATE LIMITED", copy: "Retry deferred by the controller.", retryNotBefore: job.retry_not_before };
      return {
        kind: "QUEUED", lane: "Queued", gate, tag: gate.tag, copy: gate.copy, ...(gate.retryNotBefore === undefined ? {} : { retryNotBefore: gate.retryNotBefore }), repositoryId: job.repository_id, pullRequestNumber: job.pull_request_number,
        pullRequestUrl: urlOf(job.repository_id, job.pull_request_number, job.owner, job.name, job.github_host), headSha: job.head_sha,
        ...(requestedAt === undefined ? {} : { requestedAt }), ...(job.request_epoch === null ? {} : { requestEpoch: job.request_epoch }), ...(job.evidence_epoch === null ? {} : { evidenceEpoch: job.evidence_epoch }), ...actionFields(job),
        ...(job.publication_state === null ? {} : { publicationState: job.publication_state }),
        ...(job.error === null ? {} : { error: job.error }),
      };
    };
    const inactiveCard = (job: DashboardCardJobRow, requestedAt?: string): DashboardCard => ({
      kind: "INACTIVE", lane: "Inactive", tag: job.state === "FAILED" ? "FAILED" : job.completion_code === "cancelled_by_dashboard" || job.completion_code === "cancelled_by_chat" ? "STOPPED" : "CANCELLED",
      reason: job.completion_code ?? job.error ?? job.state, repositoryId: job.repository_id, pullRequestNumber: job.pull_request_number,
      pullRequestUrl: urlOf(job.repository_id, job.pull_request_number, job.owner, job.name, job.github_host), headSha: job.head_sha,
      ...(requestedAt === undefined ? {} : { requestedAt }), ...(job.request_epoch === null ? {} : { requestEpoch: job.request_epoch }), ...(job.evidence_epoch === null ? {} : { evidenceEpoch: job.evidence_epoch }), ...actionFields(job), ...(job.error === null ? {} : { error: job.error }),
      ...(job.publication_state === null ? {} : { publicationState: job.publication_state }),
    });
    const completedCard = (review: {
      readonly repositoryId: string; readonly pullRequestNumber: number; readonly pullRequestUrl: string; readonly headSha: string;
      readonly reviewState: CompletedReviewState; readonly submittedAt: string; readonly tag?: "MERGED WITHOUT FIX"; readonly completionSource?: import("./repository-types.js").DashboardCompletionSource;
    }, requestedAt?: string): DashboardCard => ({
      kind: "COMPLETED", lane: review.tag === "MERGED WITHOUT FIX" ? "Inactive" : "Completed", tag: review.tag ?? (review.reviewState === "CHANGES_REQUESTED" ? "CHANGES REQUESTED" : review.reviewState), copy: review.tag === "MERGED WITHOUT FIX" ? "Merged without a fix." : "Review completed.",
      reviewState: review.reviewState, submittedAt: review.submittedAt, ...(review.tag === "MERGED WITHOUT FIX" ? { mergedWithoutFix: true } : {}),
      ...(review.completionSource === undefined ? {} : { completionSource: review.completionSource }),
      repositoryId: review.repositoryId, pullRequestNumber: review.pullRequestNumber, pullRequestUrl: review.pullRequestUrl, headSha: review.headSha,
      ...(requestedAt === undefined ? {} : { requestedAt }), cancellable: false,
    });
    const publicationCard = (publication: DashboardPublicationRow, requestedAt?: string): DashboardCard => {
      const job = publication.job_id === null ? undefined : jobs.find((candidate) => candidate.id === publication.job_id);
      const live = job !== undefined && liveReviewRun(job);
      const terminal = job !== undefined && (job.state === "FAILED" || job.state === "CANCELLED");
      const identity = {
        repositoryId: publication.repository_id, pullRequestNumber: publication.pull_request_number,
        pullRequestUrl: urlOf(publication.repository_id, publication.pull_request_number, publication.owner, publication.name, publication.github_host),
        headSha: publication.head_sha, ...(requestedAt === undefined ? {} : { requestedAt }),
        ...(publication.request_epoch === null ? {} : { requestEpoch: publication.request_epoch }),
        evidenceEpoch: publication.evidence_epoch, publicationState: publication.state,
        ...(job === undefined
          ? { cancellable: false }
          : { ...actionFields(job), ...(publication.state === "AMBIGUOUS" || publication.state === "RECONCILING" ? { cancellable: false } : {}) }),
      };
      if (terminal && publication.state === "PENDING") return inactiveCard(job!, requestedAt);
      if (publication.state === "PENDING" && live) return {
        kind: "RUNNING", lane: "In progress", tag: "IN PROGRESS", copy: "Review is running.",
        ...identity, claimEpoch: publication.evidence_epoch,
      };
      if (publication.state === "DEFERRED") {
        const retryNotBefore = publication.retry_not_before ?? job?.retry_not_before;
        const waitingForCi = job?.completion_code === "ci_running";
        if (waitingForCi) {
          const gate: DashboardQueuedCard["gate"] = { kind: "CI_RUNNING", tag: "CI RUNNING", copy: "Waiting for CI checks to finish.", ...(retryNotBefore === null || retryNotBefore === undefined ? {} : { retryNotBefore }) };
          return { kind: "QUEUED", lane: "Queued", gate, tag: gate.tag, copy: gate.copy, ...(gate.retryNotBefore === undefined ? {} : { retryNotBefore: gate.retryNotBefore }), ...identity };
        }
        return { kind: "PUBLICATION_RETRYING", lane: "In progress", tag: "PUBLICATION RETRY", copy: "Publication retry is deferred.", ...(retryNotBefore === null || retryNotBefore === undefined ? {} : { retryNotBefore }), ...identity };
      }
      if (publication.state === "AMBIGUOUS" || publication.state === "RECONCILING") {
        return { kind: "PUBLICATION_RECONCILING", lane: "In progress", tag: "PUBLICATION RECONCILIATION", copy: "Publication requires reconciliation.", ...identity };
      }
      return {
        kind: "QUEUED", lane: "Queued", gate: { kind: "NONE", tag: "QUEUED", copy: "Queued for review." },
        tag: "QUEUED", copy: "Queued for review.", ...identity,
      };
    };
    const reviewStateFromVerdict = (verdict: Verdict | undefined | null): CompletedReviewState => verdict === "APPROVED" ? "APPROVED" : verdict === "CHANGES_REQUESTED" ? "CHANGES_REQUESTED" : "COMMENTED";
    const publicationCompletionSource = (publication: DashboardPublicationRow): import("./repository-types.js").DashboardCompletionSource => detailRecord(parsedDetail(publication.detail_json))?.code === "publication_reconciled" ? "LOCAL_VERIFIED" : "LOCAL_PROVISIONAL";
    const localCompletedCard = (job: DashboardCardJobRow, requestedAt?: string): DashboardCard | undefined => {
      const actionVerdict = job.completed_action_key === null ? undefined : publicationVerdictFromAction(job.completed_action_key);
      const verdict = job.completed_verdict ?? actionVerdict;
      if (verdict === null || verdict === undefined || verdict === "OWNER_CONFIRMATION_REQUIRED") return undefined;
      const source = job.completed_action_key !== null || job.completion_code === "publication_reconciled" || job.completed_publication_code === "publication_reconciled" ? "LOCAL_VERIFIED" as const : "LOCAL_PROVISIONAL" as const;
      return completedCard({
        repositoryId: job.repository_id, pullRequestNumber: job.pull_request_number,
        pullRequestUrl: urlOf(job.repository_id, job.pull_request_number, job.owner, job.name, job.github_host),
        headSha: job.head_sha, reviewState: reviewStateFromVerdict(verdict),
        submittedAt: job.completed_submitted_at ?? job.publication_committed_at ?? job.finished_at ?? job.requested_at,
        completionSource: source,
      }, requestedAt);
    };
    const requestedCard = (request: DashboardRequestRow, ci: DashboardCurrentCiRow | undefined): DashboardCard => {
      const base = { repositoryId: request.repository_id, pullRequestNumber: request.pull_request_number, pullRequestUrl: urlOf(request.repository_id, request.pull_request_number, request.owner, request.name, request.github_host), headSha: request.head_sha, ...(request.requested_at === null ? {} : { requestedAt: request.requested_at }), ...(request.request_epoch === null ? {} : { requestEpoch: request.request_epoch }), cancellable: false };
      if (request.require_passed_ci === 1 && ci !== undefined && sameHead(ci.head_sha, request.head_sha) && ci.status !== "PASSED" && ci.status !== "PENDING" && ci.running === 0) return { ...base, kind: "CI_BLOCKED", lane: "Queued", tag: "CI BLOCKED", copy: "CI checks are not authorized for review.", ciStatus: ci.status };
      if (ci !== undefined && sameHead(ci.head_sha, request.head_sha) && ci.status === "PENDING") return { ...base, kind: "REQUESTED_AWAITING_CI", lane: "Queued", tag: "REVIEW REQUESTED", copy: "Review requested · awaiting CI observation.", ciStatus: ci.status };
      if (ci !== undefined && sameHead(ci.head_sha, request.head_sha)) return { ...base, kind: "REQUESTED_AWAITING_ADMISSION", lane: "Queued", tag: "CI OBSERVED", copy: "CI observed · awaiting admission.", ciStatus: ci.status };
      return { ...base, kind: "REQUESTED_AWAITING_CI", lane: "Queued", tag: "REVIEW REQUESTED", copy: "Review requested · awaiting CI observation.", ...(request.ci_status === null ? {} : { ciStatus: request.ci_status }) };
    };

    for (const request of requests) {
      const key = keyOf(request.repository_id, request.pull_request_number);
      if (terminalExactHeadKeys.has(`${key}:${request.head_sha.toLowerCase()}`)) continue;
      const ci = ciByKey.get(key);
      const exactJobs = jobs.filter((job) => job.repository_id === request.repository_id && job.pull_request_number === request.pull_request_number && sameHead(job.head_sha, request.head_sha));
      const currentJobs = exactJobs.filter((job) => (job.request_epoch === null || job.request_epoch === undefined || !isNewer(requestEpochOf(request), job.request_epoch)) && (liveClaim(job) || isCurrentJob(job, ci) || (job.state === "QUEUED" && job.completion_code === "ci_running" && ci !== undefined && sameHead(ci.head_sha, request.head_sha))));
      const currentJob = currentJobs.find((job) => job.state === "RUNNING" || job.state === "QUEUED") ?? currentJobs[0];
      const requestedAt = request.requested_at ?? undefined;
      const publication = publicationByKey.get(key);
      const publicationSuperseded = publication !== undefined && sameHead(publication.head_sha, request.head_sha) && isNewer(requestEpochOf(request), publication.request_epoch ?? publication.completed_at ?? publication.updated_at);
      const merged = completedReviews.find((review) => review.repositoryId === request.repository_id && review.pullRequestNumber === request.pull_request_number && sameHead(review.headSha, request.head_sha) && review.tag === MERGED_WITHOUT_FIX_TAG && !isNewer(requestEpochOf(request), review.submittedAt));
      if (merged !== undefined) {
        cards.set(key, completedCard({ ...merged, completionSource: "REMOTE_VERIFIED" }, requestedAt));
        continue;
      }
      if (!publicationSuperseded && publication !== undefined && sameHead(publication.head_sha, request.head_sha) && publication.state === "COMPLETED") {
        cards.set(key, completedCard({ repositoryId: publication.repository_id, pullRequestNumber: publication.pull_request_number, pullRequestUrl: urlOf(publication.repository_id, publication.pull_request_number, publication.owner, publication.name, publication.github_host), headSha: publication.head_sha, reviewState: reviewStateFromVerdict(publication.verdict), submittedAt: publication.completed_at ?? publication.updated_at, completionSource: publicationCompletionSource(publication) }, requestedAt));
        continue;
      }
      if (!publicationSuperseded && publication !== undefined && sameHead(publication.head_sha, request.head_sha) && publication.state !== "COMPLETED") {
        cards.set(key, publicationCard(publication, requestedAt));
        continue;
      }
      const exactCompletedJob = exactJobs.find((job) => job.state === "COMPLETED");
      const exactLocalCompleted = exactCompletedJob === undefined ? undefined : localCompletedCard(exactCompletedJob, requestedAt);
      if (exactLocalCompleted !== undefined && (exactCompletedJob?.request_epoch === null || exactCompletedJob?.request_epoch === undefined || !isNewer(requestEpochOf(request), exactCompletedJob.request_epoch))) {
        cards.set(key, exactLocalCompleted);
        continue;
      }
      const committedJob = exactJobs.find((job) => job.publication_committed_at !== null);
      if (committedJob !== undefined && (committedJob.request_epoch === null || committedJob.request_epoch === undefined || !isNewer(requestEpochOf(request), committedJob.request_epoch))) {
        const committedPublication: DashboardPublicationRow = {
          repository_id: committedJob.repository_id, pull_request_number: committedJob.pull_request_number, head_sha: committedJob.head_sha,
          action_key: "publication:committed", state: "AMBIGUOUS", verdict: "APPROVED", evidence_epoch: committedJob.evidence_epoch ?? `job:${committedJob.id}`,
          request_epoch: committedJob.request_epoch, job_id: committedJob.id, updated_at: committedJob.publication_committed_at ?? committedJob.requested_at,
          completed_at: null, retry_not_before: null, detail_json: null, owner: committedJob.owner, name: committedJob.name, github_host: committedJob.github_host,
        };
        cards.set(key, publicationCard(committedPublication, requestedAt));
        continue;
      }
      if (currentJob !== undefined && (currentJob.state === "QUEUED" || currentJob.state === "RUNNING")) {
        if (currentJob.state === "RUNNING" && liveClaim(currentJob) && currentCiAuthorized(currentJob, ci)) {
          cards.set(key, { kind: "RUNNING", lane: "In progress", tag: "IN PROGRESS", copy: "Review is running.", claimEpoch: currentJob.evidence_epoch ?? "", ...(currentJob.request_epoch === null ? {} : { requestEpoch: currentJob.request_epoch }), ...(currentJob.evidence_epoch === null ? {} : { evidenceEpoch: currentJob.evidence_epoch }), ...(currentJob.publication_state === null ? {} : { publicationState: currentJob.publication_state }), repositoryId: currentJob.repository_id, pullRequestNumber: currentJob.pull_request_number, pullRequestUrl: urlOf(currentJob.repository_id, currentJob.pull_request_number, currentJob.owner, currentJob.name, currentJob.github_host), headSha: currentJob.head_sha, ...(requestedAt === undefined ? {} : { requestedAt }), ...actionFields(currentJob) });
        } else {
          cards.set(key, queuedCard(currentJob, ci, requestedAt));
        }
        continue;
      }
      if (currentJob !== undefined && (currentJob.state === "FAILED" || currentJob.state === "CANCELLED")) {
        if (ci?.running === 1 && sameHead(ci.head_sha, request.head_sha)) cards.set(key, queuedCard(currentJob, ci, requestedAt));
        else cards.set(key, inactiveCard(currentJob, requestedAt));
        continue;
      }
      const completed = completedReviews.find((review) => review.repositoryId === request.repository_id && review.pullRequestNumber === request.pull_request_number && sameHead(review.headSha, request.head_sha) && !isNewer(requestEpochOf(request), review.submittedAt));
      if (completed !== undefined) cards.set(key, completedCard({ ...completed, completionSource: "REMOTE_VERIFIED" }, requestedAt));
      else if (ci?.running === 1 && sameHead(ci.head_sha, request.head_sha)) cards.set(key, {
        kind: "QUEUED", lane: "Queued", gate: { kind: "CI_RUNNING", tag: "CI RUNNING", copy: "Waiting for CI checks to finish." }, tag: "CI RUNNING", copy: "Waiting for CI checks to finish.", repositoryId: request.repository_id,
        pullRequestNumber: request.pull_request_number, pullRequestUrl: urlOf(request.repository_id, request.pull_request_number, request.owner, request.name, request.github_host), headSha: request.head_sha, ...(requestedAt === undefined ? {} : { requestedAt }), ...(request.request_epoch === null ? {} : { requestEpoch: request.request_epoch }), cancellable: false,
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
      const publicationJob = publication.job_id === null ? undefined : jobs.find((job) => job.id === publication.job_id);
      if (!remoteCompletedKeys.has(key) && publicationJob?.request_authority !== "manual" && Date.parse(publication.completed_at ?? publication.updated_at) < localCompletionCutoff) continue;
      if (publication.state === "COMPLETED") cards.set(key, completedCard({
        repositoryId: publication.repository_id, pullRequestNumber: publication.pull_request_number,
        pullRequestUrl: urlOf(publication.repository_id, publication.pull_request_number, publication.owner, publication.name, publication.github_host),
        headSha: publication.head_sha, reviewState: reviewStateFromVerdict(publication.verdict), submittedAt: publication.completed_at ?? publication.updated_at,
        completionSource: publicationCompletionSource(publication),
      }));
      else cards.set(key, publicationCard(publication));
    }
    for (const job of jobs) {
      const key = keyOf(job.repository_id, job.pull_request_number);
      if (terminalPullRequestKeys.has(key)) continue;
      if (cards.has(key)) continue;
      if (job.state === "FAILED" && job.request_authority === "manual" && job.completion_code === "controller_summary_rejected") {
        cards.set(key, inactiveCard(job));
        continue;
      }
      if (!remoteCompletedKeys.has(key) && job.request_authority !== "manual" && Date.parse(job.completed_submitted_at ?? job.publication_committed_at ?? job.finished_at ?? job.requested_at) < localCompletionCutoff) continue;
      const ci = ciByKey.get(key);
      if (job.request_authority === "manual" && (job.state === "RUNNING" || job.state === "QUEUED")) {
        if (job.state === "RUNNING" && liveClaim(job) && currentCiAuthorized(job, ci)) {
          cards.set(key, { kind: "RUNNING", lane: "In progress", tag: "IN PROGRESS", copy: "Review is running.", claimEpoch: job.evidence_epoch ?? "", ...(job.request_epoch === null ? {} : { requestEpoch: job.request_epoch }), ...(job.evidence_epoch === null ? {} : { evidenceEpoch: job.evidence_epoch }), ...(job.publication_state === null ? {} : { publicationState: job.publication_state }), repositoryId: job.repository_id, pullRequestNumber: job.pull_request_number, pullRequestUrl: urlOf(job.repository_id, job.pull_request_number, job.owner, job.name, job.github_host), headSha: job.head_sha, ...actionFields(job) });
        } else {
          cards.set(key, queuedCard(job, ci));
        }
        continue;
      }
      const completed = localCompletedCard(job);
      if (completed !== undefined) cards.set(key, completed);
      else if (job.publication_committed_at !== null) {
        const committedPublication: DashboardPublicationRow = {
          repository_id: job.repository_id, pull_request_number: job.pull_request_number, head_sha: job.head_sha,
          action_key: "publication:committed", state: "AMBIGUOUS", verdict: "APPROVED", evidence_epoch: job.evidence_epoch ?? `job:${job.id}`,
          request_epoch: job.request_epoch, job_id: job.id, updated_at: job.publication_committed_at ?? job.requested_at,
          completed_at: null, retry_not_before: null, detail_json: null, owner: job.owner, name: job.name, github_host: job.github_host,
        };
        cards.set(key, publicationCard(committedPublication));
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
      cards.set(key, { kind: "QUEUED", lane: "Queued", gate: { kind: "CI_RUNNING", tag: "CI RUNNING", copy: "Waiting for CI checks to finish." }, tag: "CI RUNNING", copy: "Waiting for CI checks to finish.", repositoryId: ci.repository_id, pullRequestNumber: ci.pull_request_number, pullRequestUrl: urlOf(ci.repository_id, ci.pull_request_number), headSha: ci.head_sha, cancellable: false });
    }
    // Local completion is the continuity authority until remote evidence is
    // available. Once a matching current exact-head RESOLVED snapshot arrives,
    // enrich that same card in place without allowing a newer request or
    // positive stale/merged observation to be downgraded.
    for (const review of completedReviews) {
      if (review.tag === MERGED_WITHOUT_FIX_TAG) continue;
      const key = keyOf(review.repositoryId, review.pullRequestNumber);
      const current = cards.get(key);
      if (current === undefined || current.kind !== "COMPLETED") continue;
      if (!sameHead(current.headSha, review.headSha) || (current.completionSource !== "LOCAL_PROVISIONAL" && current.completionSource !== "LOCAL_VERIFIED")) continue;
      const request = requestByKey.get(key);
      if (request !== undefined && isNewer(requestEpochOf(request), review.submittedAt)) continue;
      cards.set(key, completedCard({ ...review, completionSource: "REMOTE_VERIFIED" }, request?.requested_at ?? undefined));
    }
    const completedDismissals = this.database.sqlite.query<{ repository_id: string; pull_request_number: number; head_sha: string; submitted_at: string; request_epoch: string }, []>(
      "SELECT repository_id, pull_request_number, head_sha, submitted_at, request_epoch FROM completed_review_card_dismissals",
    ).all();
    return [...cards.values()].filter((card) => {
      if (card.kind !== "COMPLETED") return true;
      const dismissal = completedDismissals.find((candidate) =>
        candidate.repository_id === card.repositoryId
        && candidate.pull_request_number === card.pullRequestNumber
        && sameHead(candidate.head_sha, card.headSha)
        && candidate.submitted_at === card.submittedAt,
      );
      if (dismissal === undefined) return true;
      const request = requestByKey.get(keyOf(card.repositoryId, card.pullRequestNumber));
      return request !== undefined && isNewer(requestEpochOf(request), dismissal.request_epoch);
    }).map((card) => {
      const authorLogin = authorByKey.get(keyOf(card.repositoryId, card.pullRequestNumber));
      return authorLogin === undefined ? card : { ...card, authorLogin };
    });
  }

  /**
   * A deliberately bounded, read-only dashboard projection. It excludes claim
   * tokens and controller internals so status cannot expose execution authority.
   */
  dashboardStatus(defaultConcurrency = 3): DashboardStatus {
    if (!Number.isSafeInteger(defaultConcurrency) || defaultConcurrency < 1) throw new TypeError("default dashboard concurrency must be a positive safe integer");
    const target = this.getDashboardConcurrencyTarget() ?? defaultConcurrency;
    const rows = this.database.sqlite.query<DashboardJobRow, []>(`SELECT review_jobs.id, review_jobs.repository_id, review_jobs.pull_request_number, repositories.owner, repositories.name, repositories.github_host, review_jobs.head_sha, review_jobs.base_sha, review_jobs.state, review_jobs.priority, review_jobs.requested_at, review_jobs.started_at, review_jobs.finished_at, review_jobs.error, review_jobs.completion_code, review_jobs.retry_not_before, (SELECT intents.state FROM review_publication_intents AS intents WHERE intents.job_id = review_jobs.id ORDER BY intents.updated_at DESC LIMIT 1) AS publication_state, review_jobs.publication_committed_at
      FROM review_jobs JOIN repositories ON repositories.id = review_jobs.repository_id
      WHERE review_jobs.state IN ('RUNNING', 'QUEUED')
      ORDER BY CASE review_jobs.state WHEN 'RUNNING' THEN 0 WHEN 'QUEUED' THEN 1 ELSE 2 END, review_jobs.priority DESC, review_jobs.requested_at, review_jobs.rowid, review_jobs.id
      LIMIT ${DASHBOARD_JOB_LIMIT}`).all();
    const inactive = this.database.sqlite.query<DashboardJobRow, [string]>(`SELECT review_jobs.id, review_jobs.repository_id, review_jobs.pull_request_number, repositories.owner, repositories.name, repositories.github_host, review_jobs.head_sha, review_jobs.base_sha, review_jobs.state, review_jobs.priority, review_jobs.requested_at, review_jobs.started_at, review_jobs.finished_at, review_jobs.error, review_jobs.completion_code, review_jobs.retry_not_before, (SELECT intents.state FROM review_publication_intents AS intents WHERE intents.job_id = review_jobs.id ORDER BY intents.updated_at DESC LIMIT 1) AS publication_state, review_jobs.publication_committed_at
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
        SELECT 1 FROM completed_review_snapshots AS snapshot
        WHERE snapshot.repository_id = review_jobs.repository_id AND snapshot.pull_request_number = review_jobs.pull_request_number
          AND snapshot.status IN ('STALE', 'MERGED')
          AND NOT EXISTS (
            SELECT 1 FROM completed_review_snapshots AS newer
            WHERE newer.repository_id = snapshot.repository_id AND newer.pull_request_number = snapshot.pull_request_number
              AND newer.rowid > snapshot.rowid
          )
      )
      AND NOT EXISTS (
        SELECT 1 FROM completed_review_snapshots AS resolved
        WHERE resolved.repository_id = review_jobs.repository_id AND resolved.pull_request_number = review_jobs.pull_request_number
          AND resolved.status = 'RESOLVED'
          AND NOT EXISTS (
            SELECT 1 FROM completed_review_snapshots AS newer_resolved
            WHERE newer_resolved.repository_id = resolved.repository_id AND newer_resolved.pull_request_number = resolved.pull_request_number
              AND newer_resolved.rowid > resolved.rowid
          )
      )
      AND NOT EXISTS (
        SELECT 1 FROM review_jobs AS newer_job
        WHERE newer_job.repository_id = review_jobs.repository_id AND newer_job.pull_request_number = review_jobs.pull_request_number
          AND newer_job.rowid > review_jobs.rowid
          AND newer_job.state IN ('QUEUED', 'RUNNING', 'COMPLETED')
      )
      ORDER BY review_jobs.finished_at DESC, review_jobs.rowid DESC, review_jobs.id
      LIMIT ${DASHBOARD_STOPPED_JOB_LIMIT}`).all(LEGACY_PUBLICATION_STALE_ERROR);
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
      ...(row.state === "FAILED" && row.publication_committed_at === null && isRetryableReviewFailure(row.error ?? undefined, row.completion_code ?? undefined) ? { retryable: true } : {}),

    });
    const rawJobs = rows.map((row) => mapDashboardJob(row, true));
    const exactRequestedInactive = this.database.sqlite.query<DashboardJobRow, [string]>(`SELECT review_jobs.id, review_jobs.repository_id, review_jobs.pull_request_number, repositories.owner, repositories.name, repositories.github_host, review_jobs.head_sha, review_jobs.base_sha, review_jobs.state, review_jobs.priority, review_jobs.requested_at, review_jobs.started_at, review_jobs.finished_at, review_jobs.error, review_jobs.completion_code, review_jobs.retry_not_before, (SELECT intents.state FROM review_publication_intents AS intents WHERE intents.job_id = review_jobs.id ORDER BY intents.updated_at DESC LIMIT 1) AS publication_state, review_jobs.publication_committed_at
      FROM review_jobs JOIN repositories ON repositories.id = review_jobs.repository_id
      JOIN review_requests ON review_requests.repository_id = review_jobs.repository_id AND review_requests.pull_request_number = review_jobs.pull_request_number AND review_requests.head_sha = review_jobs.head_sha
      WHERE review_requests.cleared_at IS NULL AND review_jobs.state IN ('FAILED', 'CANCELLED')
      AND (review_jobs.state = 'FAILED' OR review_jobs.completion_code IN ('request_not_active', 'review_request_removed', 'publication_prepost_transient', 'publication_ambiguous', 'publication_duplicate_active', 'publication_reconciliation', 'publication_retry_exhausted', 'self_review_unpublishable', 'publication_reconciled', 'legacy_publication_unprovable', 'head_changed', 'base_changed', 'description_changed', 'review_config_changed', 'controller_policy_changed', 'ci_running', 'ci_not_authorized') OR (review_jobs.state = 'CANCELLED' AND (review_jobs.error IN ('cancelled_by_dashboard', 'cancelled_by_chat') OR (review_jobs.error = ? AND review_jobs.completion_code IS NULL))))
      ORDER BY review_jobs.finished_at DESC, review_jobs.rowid DESC, review_jobs.id
      LIMIT ${DASHBOARD_STOPPED_JOB_LIMIT}`).all(LEGACY_PUBLICATION_STALE_ERROR);
    const rawInactive = inactive.map((row) => mapDashboardJob(row, false)).concat(exactRequestedInactive.map((row) => mapDashboardJob(row, false)))
      .filter((job, index, all) => all.findIndex((candidate) => candidate.id === job.id) === index);
    const active = this.database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM review_jobs WHERE state = 'RUNNING'").get()?.count ?? 0;
    const rawWaitingForCi = this.database.sqlite.query<{ repository_id: string; pull_request_number: number; owner: string; name: string; github_host: string | null; head_sha: string; status: "PENDING" | "FAILED" }, []>(`SELECT ci.repository_id, ci.pull_request_number, repositories.owner, repositories.name, repositories.github_host, ci.head_sha, ci.status
      FROM ci_snapshots ci JOIN repositories ON repositories.id = ci.repository_id
      WHERE ci.running = 1 AND ci.status IN ('PENDING', 'FAILED')
      AND NOT EXISTS (SELECT 1 FROM ci_snapshots newer WHERE newer.repository_id = ci.repository_id AND newer.pull_request_number = ci.pull_request_number AND newer.rowid > ci.rowid)
      AND NOT EXISTS (SELECT 1 FROM review_jobs job WHERE job.repository_id = ci.repository_id AND job.pull_request_number = ci.pull_request_number AND job.head_sha = ci.head_sha AND job.state IN ('RUNNING', 'QUEUED'))
      ORDER BY ci.rowid DESC LIMIT ${DASHBOARD_JOB_LIMIT}`).all().map((row) => ({
      repositoryId: row.repository_id,
      pullRequestNumber: row.pull_request_number,
      pullRequestUrl: `https://${row.github_host ?? "github.com"}/${row.owner}/${row.name}/pull/${row.pull_request_number}`,
      headSha: row.head_sha,
      status: row.status,
    }));
    const rawCompletedReviews = this.database.sqlite.query<{
      repository_id: string;
      pull_request_number: number;
      owner: string;
      name: string;
      github_host: string | null;
      head_sha: string;
      status: "RESOLVED" | "MERGED";
      review_state: CompletedReviewState;
      submitted_at: string;
    }, []>(`SELECT current.repository_id, current.pull_request_number, repositories.owner, repositories.name, repositories.github_host, current.head_sha, current.status, current.review_state, current.submitted_at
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
        SELECT 1 FROM ci_snapshots AS waiting
        WHERE waiting.repository_id = current.repository_id AND waiting.pull_request_number = current.pull_request_number
          AND waiting.running = 1 AND waiting.status IN ('PENDING', 'FAILED')
          AND NOT EXISTS (
            SELECT 1 FROM ci_snapshots AS waiting_newer
            WHERE waiting_newer.repository_id = waiting.repository_id AND waiting_newer.pull_request_number = waiting.pull_request_number AND waiting_newer.rowid > waiting.rowid
          )
          AND NOT EXISTS (
            SELECT 1 FROM review_jobs AS waiting_job
            WHERE waiting_job.repository_id = waiting.repository_id AND waiting_job.pull_request_number = waiting.pull_request_number AND waiting_job.head_sha = waiting.head_sha AND waiting_job.state IN ('RUNNING', 'QUEUED')
          )
      )
      AND NOT EXISTS (
        SELECT 1 FROM merged_review_dismissals AS dismissed
        WHERE dismissed.repository_id = current.repository_id
          AND dismissed.pull_request_number = current.pull_request_number
          AND current.status = 'MERGED'
          AND dismissed.head_sha = current.head_sha
          AND dismissed.submitted_at = current.submitted_at
      )
      AND NOT EXISTS (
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
      )
      ORDER BY current.rowid DESC
      LIMIT ${DASHBOARD_JOB_LIMIT}`).all().map((row) => ({
      repositoryId: row.repository_id,
      pullRequestNumber: row.pull_request_number,
      pullRequestUrl: `https://${row.github_host ?? "github.com"}/${row.owner}/${row.name}/pull/${row.pull_request_number}`,
      headSha: row.head_sha,
      reviewState: row.review_state,
      submittedAt: row.submitted_at,
      ...(row.status === "MERGED" ? { tag: MERGED_WITHOUT_FIX_TAG } : {}),
    }));

    // A current request owns one dashboard identity. Select exact-head evidence
    // once for cards; legacy feeds remain available to internal callers.
    const requestedRows = this.database.sqlite.query<DashboardRequestRow, []>(`SELECT requests.repository_id, requests.pull_request_number, requests.head_sha, requests.requested_at, requests.request_epoch, requests.source,
      repositories.owner, repositories.name, repositories.github_host, repositories.require_passed_ci,
      (SELECT snapshots.status FROM ci_snapshots AS snapshots WHERE snapshots.repository_id = requests.repository_id AND snapshots.pull_request_number = requests.pull_request_number AND snapshots.head_sha = requests.head_sha ORDER BY snapshots.rowid DESC LIMIT 1) AS ci_status,
      (SELECT snapshots.running FROM ci_snapshots AS snapshots WHERE snapshots.repository_id = requests.repository_id AND snapshots.pull_request_number = requests.pull_request_number AND snapshots.head_sha = requests.head_sha ORDER BY snapshots.rowid DESC LIMIT 1) AS ci_running
      FROM review_requests AS requests JOIN repositories ON repositories.id = requests.repository_id
      WHERE requests.cleared_at IS NULL ORDER BY requests.observed_at DESC, requests.repository_id, requests.pull_request_number
      LIMIT ${DASHBOARD_JOB_LIMIT}`).all();
    const terminalPullRequestKeys = new Set(this.database.sqlite.query<{ repository_id: string; pull_request_number: number; head_sha: string }, []>(`SELECT current.repository_id, current.pull_request_number, current.head_sha
      FROM completed_review_snapshots AS current
      WHERE current.status = 'STALE'
      AND current.stale_reason IN ('closed', 'merged', 'merged_with_fix')
      AND NOT EXISTS (
        SELECT 1 FROM completed_review_snapshots AS newer
        WHERE newer.repository_id = current.repository_id
          AND newer.pull_request_number = current.pull_request_number
          AND newer.rowid > current.rowid
      )`).all().map((row) => `${row.repository_id}:${row.pull_request_number}:${row.head_sha.toLowerCase()}`));
    const cards = this.dashboardCards(requestedRows, rawCompletedReviews, terminalPullRequestKeys);
    const cardByKey = new Map(cards.map((card) => [`${card.repositoryId}:${card.pullRequestNumber}`, card]));
    const jobs = [...new Map([...rawJobs, ...rawInactive].map((job) => [job.id, job] as const)).values()];
    const waitingForCi = rawWaitingForCi;
    const completedReviews = rawCompletedReviews;
    const requested = requestedRows.filter((row) => {
      const card = cardByKey.get(`${row.repository_id}:${row.pull_request_number}`);
      return card?.kind === "REQUESTED_AWAITING_CI" || card?.kind === "REQUESTED_AWAITING_ADMISSION" || card?.kind === "CI_BLOCKED";
    }).map((row): import("./repository-types.js").DashboardRequestedReview => ({
      repositoryId: row.repository_id,
      pullRequestNumber: row.pull_request_number,
      pullRequestUrl: `https://${row.github_host ?? "github.com"}/${row.owner}/${row.name}/pull/${row.pull_request_number}`,
      headSha: row.head_sha,
      ...(row.requested_at === null ? {} : { requestedAt: row.requested_at }),
      ...(row.request_epoch === null ? {} : { requestEpoch: row.request_epoch }),
      source: row.source,
      ...(row.ci_status === null ? {} : { ciStatus: row.ci_status, ciDisposition: row.ci_running === 1 || row.ci_status === "PENDING" ? "awaiting_ci" as const : "awaiting_admission" as const }),
    }));
    return { cards, jobs, waitingForCi, completedReviews, requested, queueDepth: this.queuedReviewDepth(), concurrency: { target, active } };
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
    publication_committed_at: string | null;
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
      ...(row.observed_description_digest === null || row.observed_description_digest === undefined ? {} : { observedDescriptionDigest: row.observed_description_digest.toLowerCase() }),
      ...(row.projection_digest === null || row.projection_digest === undefined ? {} : { projectionDigest: row.projection_digest.toLowerCase() }),
      publicationCommittedAt: row.publication_committed_at !== null,
    };
  }


  getRetryableFailedJob(jobId: string): RetryableFailedJob | undefined {
    const row = this.database.sqlite.query<{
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
      publication_committed_at: string | null;
    }, [string]>("SELECT id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, priority, error, completion_code, evidence_epoch, request_epoch, ci_fingerprint, policy_digest, observed_description_digest, projection_digest, publication_committed_at FROM review_jobs WHERE id = ? AND state = 'FAILED'").get(jobId);
    if (row === null || row === undefined) return undefined;
    return this.retryableFailedJobFromRow(row);
  }


  /** Requeues only a currently failed, uncommitted job; claims remain queue-owned. */
  retryFailedReviewJob(jobId: string, ciSnapshotId: string, priority: number, baseSha?: string): RetryReviewOutcome {
    if (!Number.isSafeInteger(priority) || priority < -100 || priority > 100) throw new TypeError("review priority must be an integer between -100 and 100");
    return this.database.transaction(() => {
      const current = this.database.sqlite.query<{ repository_id: string; pull_request_number: number; state: JobState; publication_committed_at: string | null; completion_code: string | null; observed_description_digest: string | null; projection_digest: string | null }, [string]>("SELECT repository_id, pull_request_number, state, publication_committed_at, completion_code, observed_description_digest, projection_digest FROM review_jobs WHERE id = ?").get(jobId);
      if (current === null || current === undefined) return "not_found";
      if (current.state !== "FAILED") return "terminal";
      if (current.publication_committed_at !== null) return "blocked_publication_committed";
      if (!descriptionIdentityIsCurrent({ observedDescriptionDigest: current.observed_description_digest, projectionDigest: current.projection_digest })) return "blocked_stale";
      if (["request_not_active", "head_changed", "base_changed", "description_changed", "review_config_changed", "controller_policy_changed", "ci_running", "ci_not_authorized", "controller_lanes_exhausted", "snapshot_capacity_exceeded", "publication_ambiguous", "publication_duplicate_active", "self_review_unpublishable", "claim_cancelled", "operator_stopped"].includes(current.completion_code ?? "")) return "blocked_stale";
      const conflicting = this.database.sqlite.query<{ id: string }, [string, number, string]>("SELECT id FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND id != ? AND state IN ('QUEUED', 'RUNNING') LIMIT 1").get(current.repository_id, current.pull_request_number, jobId);
      if (conflicting !== null && conflicting !== undefined) {
        this.auditLiveConstraintOutcome(current.repository_id, current.pull_request_number, "retry_blocked_live_job", jobId, conflicting.id);
        return "blocked_stale";
      }
      const requestedAt = now();
      const result = this.database.sqlite.query(`UPDATE review_jobs SET state = 'QUEUED', priority = ?, requested_at = ?, started_at = NULL, finished_at = NULL, error = NULL, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL, ci_snapshot_id = ?, base_sha = COALESCE(?, base_sha) WHERE id = ? AND state = 'FAILED' AND publication_committed_at IS NULL`)
        .run(priority, requestedAt, ciSnapshotId, baseSha ?? null, jobId);
      return result.changes === 1 ? "requeued" : "terminal";
    });
  }

  /** Resolves a failed job only after the runtime has confirmed marker/verdict/commit evidence. */
  resolvePublicationReconciledJob(jobId: string, _claimless = true): "resolved" | "not_found" | "conflict" {
    return this.database.transaction(() => {
      const current = this.database.sqlite.query<{ repository_id: string; pull_request_number: number; head_sha: string; state: JobState; publication_committed_at: string | null }, [string]>("SELECT repository_id, pull_request_number, head_sha, state, publication_committed_at FROM review_jobs WHERE id = ?").get(jobId);
      if (current === null || current === undefined) return "not_found";
      if (current.state !== "FAILED") return "not_found";
      const confirmedAction = this.database.sqlite.query<{ id: string; action_key: string; detail_json: string | null; completed_at: string | null }, [string]>("SELECT id, action_key, detail_json, completed_at FROM action_reservations WHERE job_id = ? AND state = 'COMPLETED' LIMIT 1").get(jobId);
      const confirmedIntent = this.database.sqlite.query<{ id: string; verdict: Exclude<Verdict, "OWNER_CONFIRMATION_REQUIRED">; completed_at: string | null }, [string]>("SELECT id, verdict, completed_at FROM review_publication_intents WHERE job_id = ? AND state = 'COMPLETED' LIMIT 1").get(jobId);
      const migrated = this.database.sqlite.query<{ id: string }, [string]>("SELECT id FROM audit_log WHERE reconciliation_key = ?").get(`review.legacy_publication_stale:${jobId}`);
      if (confirmedAction === null && confirmedIntent === null && (current.publication_committed_at === null || migrated !== null)) return "conflict";
      const reconciledVerdict = confirmedIntent?.verdict ?? (confirmedAction === null ? undefined : publicationVerdictFromAction(confirmedAction.action_key, parsedDetail(confirmedAction.detail_json)));
      const submittedAt = confirmedIntent?.completed_at ?? confirmedAction?.completed_at ?? now();
      const timestamp = now();
      const publicationProof = migrated === null ? "(publication_committed_at IS NOT NULL OR EXISTS (SELECT 1 FROM action_reservations WHERE action_reservations.job_id = review_jobs.id AND action_reservations.state = 'COMPLETED') OR EXISTS (SELECT 1 FROM review_publication_intents WHERE review_publication_intents.job_id = review_jobs.id AND review_publication_intents.state = 'COMPLETED'))" : "(EXISTS (SELECT 1 FROM action_reservations WHERE action_reservations.job_id = review_jobs.id AND action_reservations.state = 'COMPLETED') OR EXISTS (SELECT 1 FROM review_publication_intents WHERE review_publication_intents.job_id = review_jobs.id AND review_publication_intents.state = 'COMPLETED'))";
      const updated = this.database.sqlite.query(`UPDATE review_jobs SET state = 'COMPLETED', finished_at = ?, error = NULL, completion_code = 'publication_reconciled', heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE id = ? AND state = 'FAILED' AND ${publicationProof}`)
        .run(timestamp, jobId);
      if (updated.changes !== 1) return "not_found";
      const detail = canonicalizeJson({ headSha: current.head_sha, jobId, publicationCommitted: current.publication_committed_at !== null, outcome: "publication_reconciled", submittedAt, ...(reconciledVerdict === undefined ? {} : { verdict: reconciledVerdict }) });
      this.database.sqlite.query("UPDATE review_runs SET state = 'COMPLETED', finished_at = ?, verdict = COALESCE(?, verdict), detail_json = COALESCE(detail_json, ?), error = NULL, outcome_kind = 'completed_publication', outcome_code = 'publication_reconciled', phase = 'reconciliation' WHERE job_id = ? AND state = 'FAILED'").run(timestamp, reconciledVerdict ?? null, detail, jobId);
      this.database.sqlite.query(`INSERT INTO audit_log (id, repository_id, event_type, subject, detail_json, created_at, reconciliation_key)
        VALUES (?, ?, 'review.publication_reconciled', ?, ?, ?, ?) ON CONFLICT DO NOTHING`)
        .run(randomUUID(), current.repository_id, `${current.pull_request_number}:${current.head_sha}`, detail, timestamp, `resolve:${jobId}:${current.head_sha}`);
      return "resolved";
    });
  }

  /** Changes only queued work; an active claim remains governed by its lease. */
  setReviewPriority(jobId: string, priority: number): "updated" | "not_found" | "terminal" {
    if (!Number.isSafeInteger(priority) || priority < -100 || priority > 100) throw new TypeError("review priority must be an integer between -100 and 100");
    const result = this.database.sqlite.query("UPDATE review_jobs SET priority = ? WHERE id = ? AND state = 'QUEUED'")
      .run(priority, jobId);
    if (result.changes === 1) return "updated";
    const row = this.database.sqlite.query<{ state: JobState }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(jobId);
    return row === null || row === undefined ? "not_found" : "terminal";
  }

  setReviewJobPriority(jobId: string, priority: number): "updated" | "not_found" | "terminal" {
    return this.setReviewPriority(jobId, priority);
  }

  /**
   * Dashboard cancellation is job-led: first make the durable job terminal,
   * then the daemon may abort its in-memory execution by job identity.
   */
  private cancelDashboardJobInternal(jobId: string, reason: string): DashboardCancellationResult {
    const cancellation = terminalError(reason);
    const code = completionCodeForReason(reason);
    return this.database.transaction(() => {
      const existing = this.database.sqlite.query<{
        state: JobState;
      }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(jobId);
      if (!existing) return { outcome: "not_found" };
      if (existing.state !== "QUEUED" && existing.state !== "RUNNING") return { outcome: "terminal" };
      const timestamp = now();
      const updated = this.database.sqlite.query("UPDATE review_jobs SET state = 'CANCELLED', finished_at = ?, error = ?, completion_code = ?, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE id = ? AND state IN ('QUEUED', 'RUNNING') AND publication_committed_at IS NULL")
        .run(timestamp, code === reason ? cancellation : code, code, jobId);
      if (updated.changes !== 1) return { outcome: "terminal" };
      const detail = canonicalizeJson({ phase: code === "operator_stopped" ? "operator" : "admission", code, reason: cancellation });
      this.database.sqlite.query("UPDATE review_runs SET state = 'CANCELLED', finished_at = ?, error = ?, detail_json = ?, outcome_kind = ?, outcome_code = ?, phase = ? WHERE job_id = ? AND state = 'RUNNING'")
        .run(timestamp, code === reason ? cancellation : code, detail, code === "request_not_active" ? "review_request_removed" : code === "operator_stopped" ? "operator_stopped" : "claim_cancelled", code, code === "operator_stopped" ? "operator" : "admission", jobId);
      // A job owns at most one current controller generation. Mark that
      // generation terminal as part of the same durable transition; the
      // runtime abort hook then stops its in-memory work by job identity.
      const session = this.database.sqlite.query<{ id: string; generation: number }, [string]>(
        "SELECT id, generation FROM review_sessions WHERE job_id = ? AND state IN ('ADMITTED', 'SYNTHESIZING') LIMIT 1",
      ).get(jobId);
      if (session) {
        this.database.sqlite.query("UPDATE review_lane_allocations SET state = 'CANCELLED', error = ?, lease_token = NULL, lease_expires_at = NULL, updated_at = ?, finished_at = ? WHERE session_id = ? AND generation = ? AND state IN ('ALLOCATED', 'RUNNING')")
          .run(cancellation, timestamp, timestamp, session.id, session.generation);
        this.database.sqlite.query("UPDATE review_sessions SET state = 'CANCELLED', cancellation_reason = ?, updated_at = ?, finished_at = ? WHERE id = ? AND generation = ? AND state IN ('ADMITTED', 'SYNTHESIZING')")
          .run(cancellation, timestamp, timestamp, session.id, session.generation);
      }
      return { outcome: "cancelled", jobId, ...(session == null ? {} : { sessionId: session.id }) };
    });
  }

  cancelReviewJobById(jobId: string, reason: string): DashboardCancellationOutcome {
    return this.cancelDashboardJobInternal(jobId, reason).outcome;
  }

  cancelDashboardJob(jobId: string, reason: string): DashboardCancellationResult {
    return this.cancelDashboardJobInternal(jobId, reason);
  }

  cancelDashboardReview(jobId: string, reason: string): DashboardCancellationResult {
    return this.cancelDashboardJobInternal(jobId, reason);
  }

  /** Atomically makes a running job non-cancellable before an irreversible review POST. */
  commitDashboardPublication(jobId: string, claimToken: string): boolean {
    const timestamp = now();
    return this.database.sqlite.query("UPDATE review_jobs SET publication_committed_at = ? WHERE id = ? AND state = 'RUNNING' AND claim_token = ? AND lease_expires_at > ? AND publication_committed_at IS NULL")
      .run(timestamp, jobId, claimToken, timestamp).changes === 1;
  }
  hasCommittedPublication(jobId: string): boolean {
    return this.database.sqlite.query<{ id: string }, [string]>("SELECT id FROM review_jobs WHERE id = ? AND publication_committed_at IS NOT NULL").get(jobId) !== null;
  }

  recordCiSnapshot(repositoryId: string, pullRequestNumber: number, headSha: string, status: CiStatus, sourceUrl?: string, running = false, authorizationFingerprint?: string): string {
    const id = randomUUID();
    this.database.sqlite.query("INSERT INTO ci_snapshots (id, repository_id, pull_request_number, head_sha, status, observed_at, source_url, running, authorization_fingerprint) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(id, repositoryId, pullRequestNumber, headSha, status, now(), sourceUrl ?? null, running ? 1 : 0, ciFingerprint(headSha, status, running, authorizationFingerprint));
    return id;
  }
  recordCompletedReviewSnapshot(snapshot: CompletedReviewObservation | CompletedReviewSnapshot): string {
    if (!Number.isSafeInteger(snapshot.pullRequestNumber) || snapshot.pullRequestNumber < 1) throw new TypeError("completed review pull request number must be a positive safe integer");
    if (!/^[0-9a-f]{40}$/i.test(snapshot.headSha)) throw new TypeError("completed review head SHA must be a 40-character Git commit ID");
    if (snapshot.status === "RESOLVED" && snapshot.reviewState === undefined) throw new TypeError("resolved completed review requires a review state");
    if (snapshot.status === "MERGED" && (snapshot.reviewState !== "CHANGES_REQUESTED" || snapshot.submittedAt === undefined)) throw new TypeError("merged completed review requires CHANGES_REQUESTED review state and submitted time");
    if (snapshot.status === "STALE" && !/^(?:closed|merged|merged_with_fix|dismissed|new_request|stale_head)$/i.test(snapshot.staleReason ?? "")) {
      const current = this.database.sqlite.query<{ id: string; head_sha: string; status: "RESOLVED" | "STALE" | "MERGED" }, [string, number]>(
        "SELECT id, head_sha, status FROM completed_review_snapshots WHERE repository_id = ? AND pull_request_number = ? ORDER BY rowid DESC LIMIT 1",
      ).get(snapshot.repositoryId, snapshot.pullRequestNumber);
      if (current !== null && current !== undefined && (current.status === "RESOLVED" || current.status === "MERGED") && current.head_sha.toLowerCase() === snapshot.headSha.toLowerCase()) return current.id;
    }
    const id = randomUUID();
    this.database.sqlite.query("INSERT INTO completed_review_snapshots (id, repository_id, pull_request_number, head_sha, status, review_state, stale_reason, submitted_at, observed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(id, snapshot.repositoryId, snapshot.pullRequestNumber, snapshot.headSha, snapshot.status, snapshot.reviewState ?? null, snapshot.staleReason ?? null, snapshot.submittedAt ?? null, snapshot.observedAt ?? now());
    return id;
  }
  /** Latest completed-review observations used to seed bounded GitHub revalidation. */
  listOpenCompletedReviewSnapshots(maxAgeMs = Number.POSITIVE_INFINITY): readonly CompletedReviewSnapshot[] {
    const rows = Number.isFinite(maxAgeMs)
      ? this.database.sqlite.query<{
        repository_id: string; pull_request_number: number; head_sha: string; status: "RESOLVED" | "STALE" | "MERGED"; review_state: CompletedReviewState | null; stale_reason: string | null; submitted_at: string | null; observed_at: string;
      }, [string]>(`SELECT current.repository_id, current.pull_request_number, current.head_sha, current.status, current.review_state, current.stale_reason, current.submitted_at, current.observed_at
        FROM completed_review_snapshots AS current
        WHERE current.status = 'RESOLVED' AND current.observed_at >= ? AND NOT EXISTS (
          SELECT 1 FROM completed_review_snapshots AS newer
          WHERE newer.repository_id = current.repository_id AND newer.pull_request_number = current.pull_request_number
            AND newer.rowid > current.rowid
            AND (lower(newer.head_sha) <> lower(current.head_sha) OR newer.status IN ('RESOLVED', 'MERGED') OR (newer.status = 'STALE' AND newer.stale_reason IN ('closed', 'merged', 'merged_with_fix', 'dismissed', 'new_request', 'stale_head')))
        ) ORDER BY current.rowid DESC`).all(new Date(Date.now() - maxAgeMs).toISOString())
      : this.database.sqlite.query<{
        repository_id: string; pull_request_number: number; head_sha: string; status: "RESOLVED" | "STALE" | "MERGED"; review_state: CompletedReviewState | null; stale_reason: string | null; submitted_at: string | null; observed_at: string;
      }, []>(`SELECT current.repository_id, current.pull_request_number, current.head_sha, current.status, current.review_state, current.stale_reason, current.submitted_at, current.observed_at
        FROM completed_review_snapshots AS current
        WHERE current.status = 'RESOLVED' AND NOT EXISTS (
          SELECT 1 FROM completed_review_snapshots AS newer
          WHERE newer.repository_id = current.repository_id AND newer.pull_request_number = current.pull_request_number
            AND newer.rowid > current.rowid
            AND (lower(newer.head_sha) <> lower(current.head_sha) OR newer.status IN ('RESOLVED', 'MERGED') OR (newer.status = 'STALE' AND newer.stale_reason IN ('closed', 'merged', 'merged_with_fix', 'dismissed', 'new_request', 'stale_head')))
        ) ORDER BY current.rowid DESC`).all();
    return rows.map((row) => ({
      repositoryId: row.repository_id,
      pullRequestNumber: row.pull_request_number,
      headSha: row.head_sha,
      status: row.status,
      ...(row.review_state === null ? {} : { reviewState: row.review_state }),
      ...(row.stale_reason === null ? {} : { staleReason: row.stale_reason }),
      ...(row.submitted_at === null ? {} : { submittedAt: row.submitted_at }),
      observedAt: row.observed_at,
    }));
  }
  dismissMergedCompletedReview(repositoryId: string, pullRequestNumber: number, headSha: string): DismissMergedReviewOutcome {
    if (!Number.isSafeInteger(pullRequestNumber) || pullRequestNumber < 1) throw new TypeError("merged review pull request number must be a positive safe integer");
    if (!/^[0-9a-f]{40}$/i.test(headSha)) throw new TypeError("merged review head SHA must be a 40-character Git commit ID");
    return this.database.transaction((): DismissMergedReviewOutcome => {
      const repository = this.database.sqlite.query<{ id: string }, [string]>("SELECT id FROM repositories WHERE id = ?").get(repositoryId);
      if (!repository) return "not_found";
      const current = this.database.sqlite.query<{ head_sha: string; status: "RESOLVED" | "STALE" | "MERGED"; submitted_at: string | null }, [string, number]>(
        "SELECT head_sha, status, submitted_at FROM completed_review_snapshots WHERE repository_id = ? AND pull_request_number = ? ORDER BY rowid DESC LIMIT 1",
      ).get(repositoryId, pullRequestNumber);
      if (!current) return "not_found";
      const submittedAt = current.submitted_at;
      if (current.status !== "MERGED" || current.head_sha !== headSha || submittedAt === null) return "conflict";
      const dismissal = this.database.sqlite.query<{ head_sha: string; submitted_at: string }, [string, number]>(
        "SELECT head_sha, submitted_at FROM merged_review_dismissals WHERE repository_id = ? AND pull_request_number = ?",
      ).get(repositoryId, pullRequestNumber);
      if (dismissal?.head_sha === current.head_sha && dismissal.submitted_at === submittedAt) return "dismissed";
      const dismissedAt = now();
      this.database.sqlite.query(`INSERT INTO merged_review_dismissals (id, repository_id, pull_request_number, head_sha, submitted_at, dismissed_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(repository_id, pull_request_number) DO UPDATE SET head_sha = excluded.head_sha, submitted_at = excluded.submitted_at, dismissed_at = excluded.dismissed_at`)
        .run(randomUUID(), repositoryId, pullRequestNumber, current.head_sha, submittedAt, dismissedAt);
      const detail = canonicalizeJson({ headSha: current.head_sha, submittedAt });
      this.database.sqlite.query(`INSERT INTO audit_log (id, repository_id, event_type, subject, detail_json, created_at, reconciliation_key)
        VALUES (?, ?, 'dashboard.merged_review_dismissed', ?, ?, ?, ?) ON CONFLICT DO NOTHING`)
        .run(randomUUID(), repositoryId, `${pullRequestNumber}:${current.head_sha}`, detail, dismissedAt, `dismissed:${repositoryId}:${pullRequestNumber}:${current.head_sha}:${submittedAt}`);
      return "dismissed";
    });
  }
  dismissCompletedCard(repositoryId: string, pullRequestNumber: number, headSha: string): DismissCompletedCardOutcome {
    if (!Number.isSafeInteger(pullRequestNumber) || pullRequestNumber < 1) throw new TypeError("completed card pull request number must be a positive safe integer");
    if (!/^[0-9a-f]{40}$/i.test(headSha)) throw new TypeError("completed card head SHA must be a 40-character Git commit ID");
    return this.database.transaction((): DismissCompletedCardOutcome => {
      const repository = this.database.sqlite.query<{ id: string }, [string]>("SELECT id FROM repositories WHERE id = ?").get(repositoryId);
      if (!repository) return "not_found";
      let current = this.database.sqlite.query<{ head_sha: string; submitted_at: string }, [string, number, string]>(
        "SELECT head_sha, status, submitted_at FROM completed_review_snapshots WHERE repository_id = ? AND pull_request_number = ? AND lower(head_sha) = lower(?) AND status IN ('RESOLVED','MERGED') AND submitted_at IS NOT NULL ORDER BY rowid DESC LIMIT 1",
      ).get(repositoryId, pullRequestNumber, headSha);
      current ??= this.database.sqlite.query<{ head_sha: string; submitted_at: string }, [string, number, string]>(
        `SELECT jobs.head_sha, COALESCE(
           (SELECT intents.completed_at FROM review_publication_intents AS intents WHERE intents.job_id = jobs.id AND intents.state = 'COMPLETED' ORDER BY intents.completed_at DESC, intents.id DESC LIMIT 1),
           (SELECT actions.completed_at FROM action_reservations AS actions WHERE actions.job_id = jobs.id AND actions.state = 'COMPLETED' ORDER BY actions.completed_at DESC, actions.id DESC LIMIT 1),
           jobs.publication_committed_at, jobs.finished_at, jobs.requested_at
         ) AS submitted_at
         FROM review_jobs AS jobs
         WHERE jobs.repository_id = ? AND jobs.pull_request_number = ? AND lower(jobs.head_sha) = lower(?) AND jobs.state = 'COMPLETED'
           AND (
             EXISTS (SELECT 1 FROM review_runs AS runs WHERE runs.job_id = jobs.id AND runs.state = 'COMPLETED' AND runs.verdict IN ('APPROVED','CHANGES_REQUESTED'))
             OR EXISTS (SELECT 1 FROM action_reservations AS actions WHERE actions.job_id = jobs.id AND actions.state = 'COMPLETED')
           )
         ORDER BY jobs.rowid DESC LIMIT 1`,
      ).get(repositoryId, pullRequestNumber, headSha);
      if (!current) return "not_found";
      if (current.head_sha.toLowerCase() !== headSha.toLowerCase()) return "conflict";
      const dismissedAt = now();
      const request = this.database.sqlite.query<{ request_epoch: string | null; observed_at: string }, [string, number]>(
        "SELECT request_epoch, observed_at FROM review_requests WHERE repository_id = ? AND pull_request_number = ?",
      ).get(repositoryId, pullRequestNumber);
      const requestEpoch = request?.request_epoch ?? request?.observed_at ?? current.submitted_at;
      this.database.sqlite.query(`INSERT INTO completed_review_card_dismissals (repository_id, pull_request_number, head_sha, submitted_at, request_epoch, dismissed_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(repository_id, pull_request_number, head_sha, submitted_at) DO UPDATE SET request_epoch = excluded.request_epoch, dismissed_at = excluded.dismissed_at`)
        .run(repositoryId, pullRequestNumber, current.head_sha, current.submitted_at, requestEpoch, dismissedAt);
      return "dismissed";
    });
  }
  /** Historical terminal jobs are candidate seeds only; they never render directly. */
  listTerminalReviewCandidates(repositoryId: string): readonly { readonly repositoryId: string; readonly pullRequestNumber: number; readonly headSha: string }[] {
    return this.database.sqlite.query<{ repository_id: string; pull_request_number: number; head_sha: string }, [string]>(
      `SELECT jobs.repository_id, jobs.pull_request_number, jobs.head_sha
       FROM review_jobs AS jobs
       WHERE jobs.repository_id = ?
         AND (jobs.state = 'COMPLETED' OR jobs.state = 'FAILED' OR (jobs.state = 'CANCELLED' AND jobs.error IN ('cancelled_by_dashboard', 'cancelled_by_chat')))
         AND NOT EXISTS (
           SELECT 1 FROM completed_review_snapshots AS terminal
           WHERE terminal.repository_id = jobs.repository_id
             AND terminal.pull_request_number = jobs.pull_request_number
             AND (terminal.status = 'MERGED' OR (terminal.status = 'STALE' AND terminal.stale_reason IN ('closed', 'merged', 'merged_with_fix', 'dismissed')))
         )
       ORDER BY jobs.finished_at DESC, jobs.rowid DESC LIMIT 100`,
    ).all(repositoryId).map((row) => ({ repositoryId: row.repository_id, pullRequestNumber: row.pull_request_number, headSha: row.head_sha }));
  }

  /**
   * Atomically admits an authenticated PR-description edit for automatic work.
   * Webhook prose is intentionally absent: only the refreshed two-digest
   * identity, fresh assignment epoch, and durable request/CI evidence
   * participate in this transition.
   */
  reconcileAutomaticDescriptionEdit(input: AutomaticDescriptionEditAdmission): AutomaticDescriptionEditAdmissionOutcome {
    if (input.requestAuthority !== "assignment") return { outcome: "not_admitted" };
    if (!Number.isSafeInteger(input.pullRequestNumber) || input.pullRequestNumber < 1 || !/^[0-9a-f]{40}$/i.test(input.headSha) || !/^[0-9a-f]{40}$/i.test(input.baseSha) || !/^[0-9a-f]{64}$/i.test(input.reviewConfigId) || typeof input.requestEpoch !== "string" || input.requestEpoch.length === 0 || !descriptionIdentityIsCurrent({ observedDescriptionDigest: input.observedDescriptionDigest, projectionDigest: input.projectionDigest })) return { outcome: "stale" };
    if (input.projection !== undefined) {
      // Validate the bounded projection against the supplied digest before the
      // transaction can mutate lifecycle state.
      boundedReviewDescriptionProjection(input.projection, input.projectionDigest);
    }
    return this.database.transaction((): AutomaticDescriptionEditAdmissionOutcome => {
      const repository = this.getEnabledRepository(input.repositoryId);
      if (!repository || (repository.reviewConfigId !== undefined && repository.reviewConfigId !== input.reviewConfigId)) return { outcome: "stale" };
      const request = this.database.sqlite.query<{ request_epoch: string | null; requested_at: string | null; observed_at: string }, [string, number, string]>(
        "SELECT request_epoch, requested_at, observed_at FROM review_requests WHERE repository_id = ? AND pull_request_number = ? AND lower(head_sha) = lower(?) AND cleared_at IS NULL",
      ).get(input.repositoryId, input.pullRequestNumber, input.headSha);
      if (!request) return { outcome: "not_admitted" };
      const durableRequestEpoch = request.request_epoch ?? request.requested_at ?? request.observed_at;
      if (durableRequestEpoch !== input.requestEpoch) return { outcome: "not_admitted" };

      const snapshotId = this.recordCiSnapshot(input.repositoryId, input.pullRequestNumber, input.headSha, input.status, input.sourceUrl, input.running === true, input.ciFingerprint);
      if (input.projection !== undefined) this.insertOrGetReviewDescriptionSnapshot({
        repositoryId: input.repositoryId,
        pullRequestNumber: input.pullRequestNumber,
        headSha: input.headSha,
        baseSha: input.baseSha,
        observedDescriptionDigest: input.observedDescriptionDigest,
        projectionDigest: input.projectionDigest,
        projection: input.projection,
      });

      const current = this.database.sqlite.query<JobRow, [string, number, string]>(
        "SELECT id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, priority, requested_at, finished_at, evidence_epoch, request_epoch, ci_fingerprint, policy_digest, observed_description_digest, projection_digest, completion_code, retry_not_before, request_authority FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND lower(head_sha) = lower(?) ORDER BY requested_at DESC, rowid DESC LIMIT 1",
      ).get(input.repositoryId, input.pullRequestNumber, input.headSha);
      if (current?.request_authority === "manual" && (current.state === "QUEUED" || current.state === "RUNNING")) return { outcome: "not_admitted" };
      const identityMatches = current !== null && current !== undefined
        && current.observed_description_digest?.toLowerCase() === input.observedDescriptionDigest.toLowerCase()
        && current.projection_digest?.toLowerCase() === input.projectionDigest.toLowerCase();
      if (identityMatches) return { outcome: "unchanged" };

      // A changed identity supersedes every live automatic job for this PR,
      // while the inherited cancellation primitive deliberately leaves manual
      // work untouched.
      const liveAutomatic = this.database.sqlite.query<{ id: string }, [string, number]>(
        "SELECT id FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND (request_authority IS NULL OR request_authority = 'assignment') AND state IN ('QUEUED', 'RUNNING')",
      ).all(input.repositoryId, input.pullRequestNumber);
      for (const row of liveAutomatic) this.cancelLiveReviewJob(row.id, "description_changed");
      this.releaseDescriptionChangedPublicationState(input.repositoryId, input.pullRequestNumber, input.headSha);
      const manualLive = this.database.sqlite.query<{ id: string }, [string, number]>(
        "SELECT id FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND request_authority = 'manual' AND state IN ('QUEUED', 'RUNNING') LIMIT 1",
      ).get(input.repositoryId, input.pullRequestNumber);
      if (manualLive || (input.running === true) || (requiresPassedCi(repository) && input.status !== "PASSED")) return { outcome: "not_admitted" };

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
      const epoch = this.getReviewEvidenceEpoch(input.repositoryId, input.pullRequestNumber, input.headSha, identity, snapshotId);
      const blockingLive = this.database.sqlite.query<{ id: string }, [string, number]>(
        "SELECT id FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND state IN ('QUEUED', 'RUNNING') LIMIT 1",
      ).get(input.repositoryId, input.pullRequestNumber);
      if (blockingLive) return { outcome: "not_admitted" };
      const requestedAt = now();
      const job: ReviewJob = {
        id: current !== null && current !== undefined && current.base_sha.toLowerCase() === input.baseSha.toLowerCase() && current.review_config_id === input.reviewConfigId ? current.id : randomUUID(), repositoryId: input.repositoryId, pullRequestNumber: input.pullRequestNumber, headSha: input.headSha, baseSha: input.baseSha, reviewConfigId: input.reviewConfigId,
        state: "QUEUED", priority: 0, requestedAt, evidenceEpoch: epoch.digest,
        ...(epoch.requestEpoch === undefined ? {} : { requestEpoch: epoch.requestEpoch }),
        ...(epoch.ciFingerprint === undefined ? {} : { ciFingerprint: epoch.ciFingerprint }),
        policyDigest,
        observedDescriptionDigest: input.observedDescriptionDigest,
        projectionDigest: input.projectionDigest,
        requestAuthority: "assignment",
      };
      if (current !== null && current !== undefined && current.id === job.id) {
        this.database.sqlite.query("UPDATE review_jobs SET ci_snapshot_id = ?, state = 'QUEUED', priority = ?, requested_at = ?, started_at = NULL, finished_at = NULL, error = NULL, evidence_epoch = ?, request_epoch = ?, ci_fingerprint = ?, policy_digest = ?, observed_description_digest = ?, projection_digest = ?, request_authority = 'assignment', completion_code = NULL, retry_not_before = NULL WHERE id = ?")
          .run(snapshotId, job.priority, job.requestedAt, epoch.digest, job.requestEpoch ?? null, job.ciFingerprint ?? null, policyDigest, input.observedDescriptionDigest, input.projectionDigest, job.id);
      } else {
        this.database.sqlite.query("INSERT INTO review_jobs (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, ci_snapshot_id, state, priority, requested_at, evidence_epoch, request_epoch, ci_fingerprint, policy_digest, observed_description_digest, projection_digest, request_authority) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
          .run(job.id, job.repositoryId, job.pullRequestNumber, job.headSha, job.baseSha, job.reviewConfigId, snapshotId, job.state, job.priority, job.requestedAt, epoch.digest, job.requestEpoch ?? null, job.ciFingerprint ?? null, policyDigest, input.observedDescriptionDigest, input.projectionDigest, "assignment");
      }
      return { outcome: "requeued", job };
    });
  }

  recordCiAndEnqueue(repositoryId: string, pullRequestNumber: number, headSha: string, status: CiStatus, sourceUrl?: string, identity?: ReviewIdentity, running = false, force = false, priority = 0, authorizationFingerprint?: string): ReviewJob | null {
    // A supplied identity must be complete. Legacy fixture/recovery callers
    // may still create readable unsealed rows; production ingress rejects
    // those before this store boundary and execution fails them closed.
    const carriesDescriptionIdentity = identity?.observedDescriptionDigest !== undefined || identity?.projectionDigest !== undefined;
    if (status !== "CANCELLED" && carriesDescriptionIdentity && !descriptionIdentityIsCurrent(identity!)) {
      throw new TypeError("CI admission requires both description digests");
    }
    return this.database.transaction(() => {
      const snapshotId = this.recordCiSnapshot(repositoryId, pullRequestNumber, headSha, status, sourceUrl, running, authorizationFingerprint ?? identity?.ciFingerprint);
      const repository = this.getEnabledRepository(repositoryId);
      if (!repository) return null;
      const existingAuthority = this.database.sqlite.query<{ request_authority: "assignment" | "manual" }, [string, number, string]>("SELECT request_authority FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? ORDER BY requested_at DESC LIMIT 1").get(repositoryId, pullRequestNumber, headSha)?.request_authority ?? "assignment";
      const removedRequest = this.database.sqlite.query<{ cleared_at: string | null }, [string, number, string]>("SELECT cleared_at FROM review_requests WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ?").get(repositoryId, pullRequestNumber, headSha);
      if (existingAuthority !== "manual" && removedRequest && removedRequest.cleared_at !== null && status !== "CANCELLED") {
        this.cancelLiveReviewJobsForHead(repositoryId, pullRequestNumber, headSha, "request_not_active");
        return null;
      }
      if (running && requiresPassedCi(repository)) {
        if (existingAuthority === "manual") {
          return this.enqueueReviewForPassedHead(repositoryId, pullRequestNumber, headSha, identity, snapshotId, force, priority, "manual");
        }
        const timestamp = now();
        const detail = canonicalizeJson({ phase: "admission", code: "ci_running", repositoryId, pullRequestNumber, headSha, ciFingerprint: ciFingerprint(headSha, status, true, authorizationFingerprint) });
        this.database.sqlite.query("UPDATE review_runs SET state = 'CANCELLED', finished_at = ?, error = 'ci_running', outcome_kind = 'ci_running', outcome_code = 'ci_running', detail_json = ?, phase = 'admission' WHERE state = 'RUNNING' AND job_id IN (SELECT id FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND state = 'RUNNING' AND publication_committed_at IS NULL)")
          .run(timestamp, detail, repositoryId, pullRequestNumber, headSha);
        this.database.sqlite.query("UPDATE review_jobs SET state = 'CANCELLED', finished_at = ?, error = 'ci_running', completion_code = 'ci_running', retry_not_before = NULL, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND state IN ('QUEUED', 'RUNNING') AND publication_committed_at IS NULL")
          .run(timestamp, repositoryId, pullRequestNumber, headSha);
        this.database.sqlite.query("UPDATE review_lane_allocations SET state = 'CANCELLED', error = 'ci_running', lease_token = NULL, lease_expires_at = NULL, updated_at = ?, finished_at = ? WHERE session_id IN (SELECT id FROM review_sessions WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND state IN ('ADMITTED', 'SYNTHESIZING')) AND state IN ('ALLOCATED', 'RUNNING')").run(timestamp, timestamp, repositoryId, pullRequestNumber, headSha);
        this.database.sqlite.query("UPDATE review_sessions SET state = 'CANCELLED', cancellation_reason = 'ci_running', updated_at = ?, finished_at = ? WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND state IN ('ADMITTED', 'SYNTHESIZING')").run(timestamp, timestamp, repositoryId, pullRequestNumber, headSha);
        return null;
      }
      const activeRequest = this.database.sqlite.query<{ head_sha: string }, [string, number, string]>("SELECT head_sha FROM review_requests WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND cleared_at IS NULL").get(repositoryId, pullRequestNumber, headSha);
      if (status === "CANCELLED" && !activeRequest) {
        const timestamp = now();
        const detail = canonicalizeJson({ phase: "admission", code: "request_not_active", repositoryId, pullRequestNumber, headSha, reason: "Review request is no longer active for this exact head." });
        this.database.sqlite.query("UPDATE review_runs SET state = 'CANCELLED', finished_at = ?, error = 'request_not_active', outcome_kind = 'review_request_removed', outcome_code = 'request_not_active', detail_json = ?, phase = 'admission' WHERE state = 'RUNNING' AND job_id IN (SELECT id FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND state = 'RUNNING' AND publication_committed_at IS NULL)").run(timestamp, detail, repositoryId, pullRequestNumber, headSha);
        this.database.sqlite.query("UPDATE review_jobs SET state = 'CANCELLED', finished_at = ?, error = 'request_not_active', completion_code = 'request_not_active', heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND state IN ('QUEUED', 'RUNNING') AND publication_committed_at IS NULL").run(timestamp, repositoryId, pullRequestNumber, headSha);
        return null;
      }
      if (status !== "PASSED" && requiresPassedCi(repository)) {
        const timestamp = now();
        const code = status === "PENDING" ? "ci_running" : "ci_not_authorized";
        const detail = canonicalizeJson({ phase: "admission", code, repositoryId, pullRequestNumber, headSha, ciFingerprint: ciFingerprint(headSha, status, running, authorizationFingerprint) });
        this.database.sqlite.query("UPDATE review_runs SET state = 'CANCELLED', finished_at = ?, error = ?, outcome_kind = ?, outcome_code = ?, detail_json = ?, phase = 'admission' WHERE state = 'RUNNING' AND job_id IN (SELECT id FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND state = 'RUNNING' AND publication_committed_at IS NULL)")
          .run(timestamp, code, code, code, detail, repositoryId, pullRequestNumber, headSha);
        this.database.sqlite.query("UPDATE review_jobs SET state = 'CANCELLED', finished_at = ?, error = ?, completion_code = ?, retry_not_before = NULL, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND state IN ('QUEUED', 'RUNNING') AND publication_committed_at IS NULL")
          .run(timestamp, code, code, repositoryId, pullRequestNumber, headSha);
        this.database.sqlite.query("UPDATE review_lane_allocations SET state = 'CANCELLED', error = ?, lease_token = NULL, lease_expires_at = NULL, updated_at = ?, finished_at = ? WHERE session_id IN (SELECT id FROM review_sessions WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND state IN ('ADMITTED', 'SYNTHESIZING')) AND state IN ('ALLOCATED', 'RUNNING')").run(code, timestamp, timestamp, repositoryId, pullRequestNumber, headSha);
        this.database.sqlite.query("UPDATE review_sessions SET state = 'CANCELLED', cancellation_reason = ?, updated_at = ?, finished_at = ? WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND state IN ('ADMITTED', 'SYNTHESIZING')").run(code, timestamp, timestamp, repositoryId, pullRequestNumber, headSha);
        return null;
      }
      if (!identity || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(identity.baseSha) ||
        !/^[0-9a-f]{64}$/i.test(identity.reviewConfigId)) {
        throw new TypeError("current base SHA and review policy identity are required");
      }
      const fingerprint = ciFingerprint(headSha, status, running, authorizationFingerprint ?? identity.ciFingerprint);
      return this.enqueueReviewForPassedHead(repositoryId, pullRequestNumber, headSha, { ...identity, ciFingerprint: fingerprint }, snapshotId, force, priority, existingAuthority);
    });
  }

  /** Returns each PR's latest exact-head observation that can still affect a review. */
  listPendingCiObservations(limit = REVIEW_REQUEST_RECONCILIATION_LIMIT): readonly PendingCiObservation[] {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new TypeError("pending CI observation limit must be a positive safe integer");
    const rows = this.database.sqlite.query<{
      repository_id: string;
      pull_request_number: number;
      head_sha: string;
      review_request_at: string | null;
      request_epoch: string | null;
      ci_fingerprint: string | null;
      request_authority: "assignment" | "manual" | null;
    }, [number]>("SELECT current.repository_id, current.pull_request_number, current.head_sha, CASE WHEN requests.requested_at IS NULL THEN requests.observed_at ELSE requests.requested_at END AS review_request_at, requests.request_epoch, current.authorization_fingerprint AS ci_fingerprint, (SELECT jobs.request_authority FROM review_jobs AS jobs WHERE jobs.repository_id = current.repository_id AND jobs.pull_request_number = current.pull_request_number AND jobs.head_sha = current.head_sha ORDER BY jobs.requested_at DESC LIMIT 1) AS request_authority FROM ci_snapshots AS current LEFT JOIN review_requests AS requests ON requests.repository_id = current.repository_id AND requests.pull_request_number = current.pull_request_number AND requests.head_sha = current.head_sha AND requests.cleared_at IS NULL WHERE NOT EXISTS (SELECT 1 FROM ci_snapshots AS newer WHERE newer.repository_id = current.repository_id AND newer.pull_request_number = current.pull_request_number AND newer.rowid > current.rowid) AND (current.status IN ('PENDING', 'FAILED') OR (current.status = 'PASSED' AND EXISTS (SELECT 1 FROM review_jobs AS jobs WHERE jobs.repository_id = current.repository_id AND jobs.pull_request_number = current.pull_request_number AND jobs.head_sha = current.head_sha AND jobs.state IN ('QUEUED', 'RUNNING', 'COMPLETED')))) ORDER BY current.rowid LIMIT ?").all(Math.min(limit, REVIEW_REQUEST_RECONCILIATION_LIMIT));
    return rows.map((row) => ({
      repositoryId: row.repository_id,
      pullRequestNumber: row.pull_request_number,
      headSha: row.head_sha,
      ...(row.review_request_at === null ? {} : { reviewRequestAt: row.review_request_at }),
      ...(row.request_authority === "manual" ? { requestAuthority: "manual" as const } : {}),

    }));
  }
  getCompletedReviewDetail(repositoryId: string, pullRequestNumber: number, headSha: string): JsonValue | undefined {
    const row = this.database.sqlite.query<{ detail_json: string }, [string, number, string]>(
      "SELECT runs.detail_json FROM review_runs AS runs JOIN review_jobs AS jobs ON jobs.id = runs.job_id WHERE jobs.repository_id = ? AND jobs.pull_request_number = ? AND jobs.head_sha = ? AND runs.state = 'COMPLETED' AND runs.detail_json IS NOT NULL ORDER BY runs.attempt DESC LIMIT 1",
    ).get(repositoryId, pullRequestNumber, headSha);
    return row === null || row === undefined ? undefined : JSON.parse(row.detail_json) as JsonValue;
  }
  getReviewIdentity(repositoryId: string, pullRequestNumber: number, headSha: string): ReviewIdentity | undefined {
    const row = this.database.sqlite.query<{ base_sha: string; review_config_id: string; policy_digest: string | null; observed_description_digest: string | null; projection_digest: string | null }, [string, number, string]>(
      "SELECT base_sha, review_config_id, policy_digest, observed_description_digest, projection_digest FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? ORDER BY requested_at DESC LIMIT 1",
    ).get(repositoryId, pullRequestNumber, headSha);
    return row === null || row === undefined ? undefined : {
      baseSha: row.base_sha,
      reviewConfigId: row.review_config_id,
      ...(row.policy_digest === null ? {} : { policyDigest: row.policy_digest }),
      ...(row.observed_description_digest === null ? {} : { observedDescriptionDigest: row.observed_description_digest.toLowerCase() }),
      ...(row.projection_digest === null ? {} : { projectionDigest: row.projection_digest.toLowerCase() }),
    };
  }

  /** Builds the stable exact-head/request/CI evidence epoch for admission. */
  getReviewEvidenceEpoch(repositoryId: string, pullRequestNumber: number, headSha: string, identity: ReviewIdentity, snapshotId?: string): ReviewEvidenceEpoch {
    const request = this.database.sqlite.query<{ request_epoch: string | null; requested_at: string | null; observed_at: string }, [string, number, string]>(
      "SELECT request_epoch, requested_at, observed_at FROM review_requests WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND cleared_at IS NULL",
    ).get(repositoryId, pullRequestNumber, headSha);
    const snapshot = snapshotId === undefined
      ? this.database.sqlite.query<{ authorization_fingerprint: string | null; status: CiStatus; running: number }, [string, number, string]>("SELECT authorization_fingerprint, status, running FROM ci_snapshots WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? ORDER BY rowid DESC LIMIT 1").get(repositoryId, pullRequestNumber, headSha)
      : this.database.sqlite.query<{ authorization_fingerprint: string | null; status: CiStatus; running: number }, [string]>("SELECT authorization_fingerprint, status, running FROM ci_snapshots WHERE id = ?").get(snapshotId);
    const requestEpoch = identity.requestEpoch ?? request?.request_epoch ?? request?.requested_at ?? request?.observed_at;
    const fingerprint = identity.ciFingerprint ?? snapshot?.authorization_fingerprint ?? (snapshot == null ? undefined : ciFingerprint(headSha, snapshot.status, snapshot.running === 1));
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

  getReviewPublicationIntent(repositoryId: string, pullRequestNumber: number, headSha: string, actionKey: string, epoch?: string): ReviewPublicationIntent | undefined {
    const row = this.database.sqlite.query<{
      id: string; repository_id: string; pull_request_number: number; head_sha: string; base_sha: string; review_config_id: string; policy_digest: string | null; evidence_epoch: string; request_epoch: string | null; ci_fingerprint: string | null; observed_description_digest: string | null; projection_digest: string | null; description_snapshot_key: string | null; action_key: string; verdict: Exclude<Verdict, "OWNER_CONFIRMATION_REQUIRED">; body: string; job_id: string | null; state: ReviewPublicationIntent["state"]; detail_json: string | null; last_error: string | null; retry_not_before: string | null; retry_count: number; retry_limit: number;
    }, [string, number, string, string, string | null, string | null]>("SELECT id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, policy_digest, evidence_epoch, request_epoch, ci_fingerprint, observed_description_digest, projection_digest, description_snapshot_key, action_key, verdict, body, job_id, state, detail_json, last_error, retry_not_before, retry_count, retry_limit FROM review_publication_intents WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND action_key = ? AND (? IS NULL OR evidence_epoch = ?) ORDER BY updated_at DESC LIMIT 1").get(repositoryId, pullRequestNumber, headSha, actionKey, epoch ?? null, epoch ?? null);
    if (!row) return undefined;
    return {
      id: row.id, repositoryId: row.repository_id, pullRequestNumber: row.pull_request_number, headSha: row.head_sha, baseSha: row.base_sha,
      reviewConfigId: row.review_config_id, ...(row.policy_digest === null ? {} : { policyDigest: row.policy_digest }), evidenceEpoch: row.evidence_epoch,
      ...(row.request_epoch === null ? {} : { requestEpoch: row.request_epoch }), ...(row.ci_fingerprint === null ? {} : { ciFingerprint: row.ci_fingerprint }),
      ...(row.observed_description_digest === null ? {} : { observedDescriptionDigest: row.observed_description_digest.toLowerCase() }),
      ...(row.projection_digest === null ? {} : { projectionDigest: row.projection_digest.toLowerCase() }),
      ...(row.description_snapshot_key === null ? {} : { descriptionSnapshotKey: row.description_snapshot_key }),
      actionKey: row.action_key, verdict: row.verdict, body: row.body, ...(row.job_id === null ? {} : { jobId: row.job_id }), state: row.state,
      ...(row.detail_json === null ? {} : { detail: JSON.parse(row.detail_json) as JsonValue }), ...(row.last_error === null ? {} : { lastError: row.last_error }), ...(row.retry_not_before === null ? {} : { retryNotBefore: row.retry_not_before }), retryCount: row.retry_count, retryLimit: row.retry_limit,
    };
  }

  listReviewPublicationIntentsForAction(repositoryId: string, pullRequestNumber: number, headSha: string, actionKey: string): readonly ReviewPublicationIntent[] {
    const rows = this.database.sqlite.query<{ evidence_epoch: string }, [string, number, string, string]>(
      "SELECT evidence_epoch FROM review_publication_intents WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND action_key = ? ORDER BY updated_at, id",
    ).all(repositoryId, pullRequestNumber, headSha, actionKey);
    return rows.flatMap((row) => {
      const intent = this.getReviewPublicationIntent(repositoryId, pullRequestNumber, headSha, actionKey, row.evidence_epoch);
      return intent === undefined ? [] : [intent];
    });
  }

  getReviewPublicationIntentForJob(repositoryId: string, pullRequestNumber: number, headSha: string, actionKey: string, jobId: string, epoch?: string): ReviewPublicationIntent | undefined {
    return this.listReviewPublicationIntentsForAction(repositoryId, pullRequestNumber, headSha, actionKey)
      .find((intent) => intent.jobId === jobId && (epoch === undefined || intent.evidenceEpoch === epoch));
  }

  listPendingReviewPublicationIntents(limit = 100): readonly ReviewPublicationIntent[] {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new TypeError("publication intent limit must be a positive safe integer");
    const rows = this.database.sqlite.query<{ repository_id: string; pull_request_number: number; head_sha: string; action_key: string; evidence_epoch: string }, [string, number]>("SELECT repository_id, pull_request_number, head_sha, action_key, evidence_epoch FROM review_publication_intents WHERE state IN ('PENDING', 'DEFERRED', 'AMBIGUOUS', 'RECONCILING') AND (retry_not_before IS NULL OR retry_not_before <= ?) ORDER BY updated_at, id LIMIT ?").all(now(), Math.min(limit, 500));
    return rows.flatMap((row) => {
      const intent = this.getReviewPublicationIntent(row.repository_id, row.pull_request_number, row.head_sha, row.action_key, row.evidence_epoch);
      if (intent === undefined) return [];
      if ((intent.state === "PENDING" || intent.state === "DEFERRED") && !publicationDescriptionIdentityIsCurrent(intent)) return [];
      return [intent];
    });
  }

  /** Persists the controller's final body before any external publication call. */
  upsertReviewPublicationIntent(input: Omit<ReviewPublicationIntent, "id" | "state"> & { readonly state?: ReviewPublicationIntent["state"]; readonly descriptionIdentity?: PublicationDescriptionIdentityInput }): ReviewPublicationIntent {
    if (!input.body) throw new TypeError("publication intent requires a publishable verdict and body");
    const suppliedIdentity = input.descriptionIdentity === undefined ? input : {
      observedDescriptionDigest: input.observedDescriptionDigest ?? input.descriptionIdentity.observedDescriptionDigest,
      projectionDigest: input.projectionDigest ?? input.descriptionIdentity.projectionDigest,
      descriptionSnapshotKey: input.descriptionSnapshotKey,
      snapshotKey: input.descriptionIdentity.snapshotKey,
    };
    const descriptionIdentity = normalizedPublicationDescriptionIdentity(suppliedIdentity, input);
    return this.database.transaction(() => {
      const timestamp = now();
      const id = randomUUID();
      const existing = this.database.sqlite.query<{
        observed_description_digest: string | null; projection_digest: string | null; description_snapshot_key: string | null;
      }, [string, number, string, string, string, string | null, string]>("SELECT observed_description_digest, projection_digest, description_snapshot_key FROM review_publication_intents WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND action_key = ? AND evidence_epoch = ? AND (job_id IS ? OR job_id = ?)").get(input.repositoryId, input.pullRequestNumber, input.headSha, input.actionKey, input.evidenceEpoch, input.jobId ?? null, input.jobId ?? "__no_job__");
      if (existing && descriptionIdentity !== undefined) {
        if (existing.observed_description_digest === null && existing.projection_digest === null && existing.description_snapshot_key === null) throw new TypeError("legacy publication intent cannot be backfilled with description identity");
        if (existing.observed_description_digest?.toLowerCase() !== descriptionIdentity.observedDescriptionDigest || existing.projection_digest?.toLowerCase() !== descriptionIdentity.projectionDigest || existing.description_snapshot_key !== descriptionIdentity.descriptionSnapshotKey) {
          throw new TypeError("publication intent description identity conflicts with the durable row");
        }
      }
      this.database.sqlite.query(`INSERT INTO review_publication_intents (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, policy_digest, evidence_epoch, request_epoch, ci_fingerprint, observed_description_digest, projection_digest, description_snapshot_key, action_key, verdict, body, job_id, state, detail_json, last_error, retry_not_before, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(repository_id, pull_request_number, head_sha, action_key, evidence_epoch, job_id) DO UPDATE SET
          base_sha = excluded.base_sha, review_config_id = excluded.review_config_id, policy_digest = excluded.policy_digest,
          request_epoch = excluded.request_epoch, ci_fingerprint = excluded.ci_fingerprint, verdict = excluded.verdict, body = excluded.body,
          observed_description_digest = review_publication_intents.observed_description_digest,
          projection_digest = review_publication_intents.projection_digest,
          description_snapshot_key = review_publication_intents.description_snapshot_key,
          job_id = COALESCE(excluded.job_id, review_publication_intents.job_id), state = CASE WHEN review_publication_intents.state IN ('COMPLETED', 'AMBIGUOUS', 'RECONCILING') THEN review_publication_intents.state ELSE excluded.state END,
          detail_json = COALESCE(excluded.detail_json, review_publication_intents.detail_json), last_error = excluded.last_error,
          retry_not_before = excluded.retry_not_before, updated_at = excluded.updated_at`)
        .run(id, input.repositoryId, input.pullRequestNumber, input.headSha, input.baseSha, input.reviewConfigId, input.policyDigest ?? null, input.evidenceEpoch, input.requestEpoch ?? null, input.ciFingerprint ?? null, descriptionIdentity?.observedDescriptionDigest ?? null, descriptionIdentity?.projectionDigest ?? null, descriptionIdentity?.descriptionSnapshotKey ?? null, input.actionKey, input.verdict, input.body, input.jobId ?? null, input.state ?? "PENDING", input.detail === undefined ? null : canonicalizeJson(boundedOutcomeDetail(input.detail)), input.lastError === undefined ? null : terminalError(input.lastError), input.retryNotBefore ?? null, timestamp, timestamp);
      const row = this.getReviewPublicationIntent(input.repositoryId, input.pullRequestNumber, input.headSha, input.actionKey, input.evidenceEpoch);
      if (!row) throw new Error("publication intent was not persisted");
      return row;
    });
  }

  updateReviewPublicationIntent(id: string, state: ReviewPublicationIntent["state"], detail?: JsonValue, error?: string, retryNotBefore?: string): boolean {
    return this.database.transaction(() => {
      const current = this.database.sqlite.query<{ state: ReviewPublicationIntent["state"]; retry_count: number; retry_limit: number }, [string]>("SELECT state, retry_count, retry_limit FROM review_publication_intents WHERE id = ?").get(id);
      if (!current || current.state === "COMPLETED" || current.state === "RELEASED") return false;
      const timestamp = now();
      const retryCount = state === "DEFERRED" ? current.retry_count + 1 : current.retry_count;
      const backoffMs = Math.min(15 * 60_000, 1_000 * (2 ** Math.max(0, retryCount - 1)));
      const notBefore = state === "DEFERRED" ? retryNotBefore ?? new Date(Date.now() + backoffMs).toISOString() : retryNotBefore ?? null;
      const result = this.database.sqlite.query("UPDATE review_publication_intents SET state = ?, retry_count = ?, detail_json = COALESCE(?, detail_json), last_error = ?, retry_not_before = ?, updated_at = ?, completed_at = CASE WHEN ? = 'COMPLETED' THEN ? ELSE completed_at END WHERE id = ? AND state NOT IN ('COMPLETED', 'RELEASED')")
        .run(state, retryCount, detail === undefined ? null : canonicalizeJson(boundedOutcomeDetail(detail)), error === undefined ? null : terminalError(error), notBefore, timestamp, state, timestamp, id);
      return result.changes === 1;
    });
  }

  /** Requeues only the publication stage after reconciliation proved absence. */
  requeuePublicationIntentJob(jobId: string, intentId: string, detail?: JsonValue, retryNotBefore?: string): "requeued" | "not_found" | "terminal" {
    return this.database.transaction(() => {
      const intent = this.database.sqlite.query<{ state: ReviewPublicationIntent["state"]; job_id: string | null }, [string]>("SELECT state, job_id FROM review_publication_intents WHERE id = ?").get(intentId);
      if (!intent || (intent.job_id !== null && intent.job_id !== jobId)) return "not_found";
      if (intent.state === "COMPLETED" || intent.state === "RELEASED") return "terminal";
      const job = this.database.sqlite.query<{ repository_id: string; pull_request_number: number; observed_description_digest: string | null; projection_digest: string | null }, [string]>("SELECT repository_id, pull_request_number, observed_description_digest, projection_digest FROM review_jobs WHERE id = ?").get(jobId);
      if (!job) return "not_found";
      const publicationIdentity = this.database.sqlite.query<{ observed_description_digest: string | null; projection_digest: string | null; description_snapshot_key: string | null }, [string]>("SELECT observed_description_digest, projection_digest, description_snapshot_key FROM review_publication_intents WHERE id = ?").get(intentId);
      if (!descriptionIdentityIsCurrent({ observedDescriptionDigest: job.observed_description_digest, projectionDigest: job.projection_digest }) || !publicationDescriptionIdentityIsCurrent(publicationIdentity === undefined || publicationIdentity === null ? {} : {
        observedDescriptionDigest: publicationIdentity.observed_description_digest,
        projectionDigest: publicationIdentity.projection_digest,
        descriptionSnapshotKey: publicationIdentity.description_snapshot_key,
      })) return "terminal";
      const conflicting = this.database.sqlite.query<{ id: string }, [string, number, string]>("SELECT id FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND id != ? AND state IN ('QUEUED', 'RUNNING') LIMIT 1").get(job.repository_id, job.pull_request_number, jobId);
      if (conflicting !== null && conflicting !== undefined) {
        this.auditLiveConstraintOutcome(job.repository_id, job.pull_request_number, "requeue_blocked_live_job", jobId, conflicting.id);
        return "terminal";
      }
      const timestamp = now();
      const updated = this.database.sqlite.query("UPDATE review_jobs SET state = 'QUEUED', started_at = NULL, finished_at = NULL, error = NULL, completion_code = NULL, retry_not_before = ?, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL, publication_committed_at = NULL WHERE id = ? AND state IN ('FAILED', 'CANCELLED')").run(retryNotBefore ?? null, jobId);
      if (updated.changes !== 1) return "terminal";
      this.database.sqlite.query("UPDATE review_publication_intents SET state = 'DEFERRED', detail_json = COALESCE(?, detail_json), retry_not_before = ?, updated_at = ? WHERE id = ? AND state NOT IN ('COMPLETED', 'RELEASED')").run(detail === undefined ? null : canonicalizeJson(boundedOutcomeDetail(detail)), retryNotBefore ?? null, timestamp, intentId);
      this.database.sqlite.query("INSERT INTO audit_log (id, repository_id, event_type, subject, detail_json, created_at, reconciliation_key) SELECT ?, repository_id, 'review.publication_requeued', id, ?, ?, ? FROM review_jobs WHERE id = ? ON CONFLICT DO NOTHING").run(randomUUID(), canonicalizeJson(detail ?? { phase: "reconciliation", code: "publication_absent" }), timestamp, `review.publication_requeued:${jobId}:${intentId}`, jobId);
      return "requeued";
    });
  }
  /** Explicitly re-evaluates a completed review after a policy-relevant review event. */
  requeueCompletedReviewForExactHead(repositoryId: string, pullRequestNumber: number, headSha: string): ReviewJob | null {
    return this.database.transaction(() => {
      const repository = this.getEnabledRepository(repositoryId);
      if (!repository) return null;
      const request = this.database.sqlite.query<{ cleared_at: string | null }, [string, number, string]>("SELECT cleared_at FROM review_requests WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ?").get(repositoryId, pullRequestNumber, headSha);
      if (request && request.cleared_at !== null) return null;
      const current = this.database.sqlite.query<{ id: string; head_sha: string; status: CiStatus; running: number }, [string, number]>(
        "SELECT id, head_sha, status, running FROM ci_snapshots WHERE repository_id = ? AND pull_request_number = ? ORDER BY rowid DESC LIMIT 1",
      ).get(repositoryId, pullRequestNumber);
      if (!current || current.head_sha !== headSha || current.running === 1 || (requiresPassedCi(repository) && current.status !== "PASSED")) return null;
      const completed = this.database.sqlite.query<JobRow, [string, number, string]>(
        "SELECT id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, priority, requested_at, evidence_epoch, request_epoch, ci_fingerprint, policy_digest, observed_description_digest, projection_digest, completion_code, retry_not_before, request_authority FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND state = 'COMPLETED' ORDER BY finished_at DESC LIMIT 1",
      ).get(repositoryId, pullRequestNumber, headSha);
      if (!completed) return null;
      if (!descriptionIdentityIsCurrent({ observedDescriptionDigest: completed.observed_description_digest ?? null, projectionDigest: completed.projection_digest ?? null })) return null;
      const conflicting = this.database.sqlite.query<{ id: string }, [string, number, string]>("SELECT id FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND id != ? AND state IN ('QUEUED', 'RUNNING') LIMIT 1").get(repositoryId, pullRequestNumber, completed.id);
      if (conflicting !== null && conflicting !== undefined) {
        this.auditLiveConstraintOutcome(repositoryId, pullRequestNumber, "requeue_completed_blocked_live_job", completed.id, conflicting.id);
        return null;
      }
      const epoch = this.getReviewEvidenceEpoch(repositoryId, pullRequestNumber, headSha, {
        baseSha: completed.base_sha,
        reviewConfigId: completed.review_config_id,
        ...(completed.policy_digest === null || completed.policy_digest === undefined ? {} : { policyDigest: completed.policy_digest }),
        ...(completed.observed_description_digest === null || completed.observed_description_digest === undefined ? {} : { observedDescriptionDigest: completed.observed_description_digest }),
        ...(completed.projection_digest === null || completed.projection_digest === undefined ? {} : { projectionDigest: completed.projection_digest }),
      }, current.id);
      if (completed.evidence_epoch !== null && completed.evidence_epoch !== undefined && completed.evidence_epoch === epoch.digest) return null;
      const requestedAt = now();
      const result = this.database.sqlite.query("UPDATE review_jobs SET state = 'QUEUED', requested_at = ?, started_at = NULL, finished_at = NULL, error = NULL, completion_code = NULL, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL, ci_snapshot_id = ?, evidence_epoch = ?, request_epoch = ?, ci_fingerprint = ? WHERE id = ? AND state = 'COMPLETED'")
        .run(requestedAt, current.id, epoch.digest, epoch.requestEpoch ?? null, epoch.ciFingerprint ?? null, completed.id);
      return result.changes === 1 ? { ...mapJob(completed), state: "QUEUED", requestedAt, evidenceEpoch: epoch.digest, ...(epoch.requestEpoch === undefined ? {} : { requestEpoch: epoch.requestEpoch }), ...(epoch.ciFingerprint === undefined ? {} : { ciFingerprint: epoch.ciFingerprint }) } : null;
    });
  }
  enqueueReviewForPassedHead(repositoryId: string, pullRequestNumber: number, headSha: string, identity?: ReviewIdentity, snapshotId?: string, force = false, priority = 0, requestAuthority: "assignment" | "manual" = "assignment"): ReviewJob | null {
    if (!identity?.baseSha || !identity.reviewConfigId) throw new TypeError("current base SHA and review policy identity are required");
    if (!Number.isSafeInteger(priority) || priority < -100 || priority > 100) throw new TypeError("review priority must be an integer between -100 and 100");
    const requestedDescriptionIdentity = normalizedDescriptionIdentity(identity);
    const carriesDescriptionIdentity = requestedDescriptionIdentity.observedDescriptionDigest !== undefined || requestedDescriptionIdentity.projectionDigest !== undefined;
    if (carriesDescriptionIdentity && !descriptionIdentityIsCurrent(requestedDescriptionIdentity)) throw new TypeError("review admission requires both description digests");
    return this.database.transaction(() => {
      const repository = this.getEnabledRepository(repositoryId);
      if (!repository) return null;
      const storedAuthority = this.database.sqlite.query<{ request_authority: "assignment" | "manual" }, [string, number, string, string, string]>("SELECT request_authority FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND base_sha = ? AND review_config_id = ?").get(repositoryId, pullRequestNumber, headSha, identity.baseSha, identity.reviewConfigId)?.request_authority;
      const effectiveAuthority = requestAuthority === "manual" || storedAuthority === "manual" ? "manual" : "assignment";
      const removedRequest = this.database.sqlite.query<{ cleared_at: string | null }, [string, number, string]>("SELECT cleared_at FROM review_requests WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ?").get(repositoryId, pullRequestNumber, headSha);
      if (effectiveAuthority !== "manual" && removedRequest && removedRequest.cleared_at !== null) return null;
      const activeRequest = this.database.sqlite.query<{ head_sha: string }, [string, number]>(
        "SELECT head_sha FROM review_requests WHERE repository_id = ? AND pull_request_number = ? AND cleared_at IS NULL",
      ).get(repositoryId, pullRequestNumber);
      if (effectiveAuthority !== "manual" && activeRequest !== null && activeRequest !== undefined && activeRequest.head_sha.toLowerCase() !== headSha.toLowerCase()) return null;
      const current = this.database.sqlite.query<{ id: string; head_sha: string; status: CiStatus; running: number; authorization_fingerprint: string | null }, [string, number]>(
        "SELECT id, head_sha, status, running, authorization_fingerprint FROM ci_snapshots WHERE repository_id = ? AND pull_request_number = ? ORDER BY rowid DESC LIMIT 1",
      ).get(repositoryId, pullRequestNumber);
      if (!current || current.head_sha.toLowerCase() !== headSha.toLowerCase() || (current.running === 1 && effectiveAuthority !== "manual") || (current.running === 0 && requiresPassedCi(repository) && current.status !== "PASSED")) return null;
      const request = this.database.sqlite.query<{ request_epoch: string | null; requested_at: string | null; observed_at: string }, [string, number, string]>(
        "SELECT request_epoch, requested_at, observed_at FROM review_requests WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND cleared_at IS NULL",
      ).get(repositoryId, pullRequestNumber, headSha);
      const durableRequestEpoch = request?.request_epoch ?? request?.requested_at ?? request?.observed_at;
      if (effectiveAuthority !== "manual" && identity.requestEpoch !== undefined && durableRequestEpoch !== identity.requestEpoch) return null;
      const requestEpoch = identity.requestEpoch ?? request?.request_epoch ?? request?.requested_at ?? request?.observed_at;
      const baseFingerprint = identity.ciFingerprint ?? current.authorization_fingerprint ?? ciFingerprint(headSha, current.status, current.running === 1);
      const lastRevocation = this.database.sqlite.query<{ authorization_fingerprint: string | null; status: CiStatus; rowid: number }, [string, number, string]>(
        "SELECT authorization_fingerprint, status, rowid FROM ci_snapshots WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND status <> 'PASSED' ORDER BY rowid DESC LIMIT 1",
      ).get(repositoryId, pullRequestNumber, headSha);
      const fingerprint = lastRevocation === null
        ? baseFingerprint
        : sha256Hex(canonicalizeJson({ current: baseFingerprint, lastRevocation: lastRevocation.authorization_fingerprint ?? lastRevocation.status, transition: lastRevocation.rowid }));
      const unresolvedPublication = this.database.sqlite.query<{ id: string }, [string, number, string]>("SELECT id FROM review_publication_intents WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND state IN ('AMBIGUOUS', 'RECONCILING') LIMIT 1").get(repositoryId, pullRequestNumber, headSha);
      const existing = this.database.sqlite.query<JobRow, [string, number, string, string, string]>(
        "SELECT id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, priority, requested_at, finished_at, evidence_epoch, request_epoch, ci_fingerprint, policy_digest, observed_description_digest, projection_digest, completion_code, retry_not_before, request_authority FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND base_sha = ? AND review_config_id = ?",
      ).get(repositoryId, pullRequestNumber, headSha, identity.baseSha, identity.reviewConfigId);
      const descriptionIdentity = requestedDescriptionIdentity.observedDescriptionDigest === undefined && requestedDescriptionIdentity.projectionDigest === undefined
        && existing !== null && existing !== undefined && typeof existing.observed_description_digest === "string" && typeof existing.projection_digest === "string"
        ? { observedDescriptionDigest: existing.observed_description_digest.toLowerCase(), projectionDigest: existing.projection_digest.toLowerCase() }
        : requestedDescriptionIdentity;
      const policyDigest = identity.policyDigest ?? identity.reviewConfigId;
      const epoch = evidenceEpoch({ repositoryId, pullRequestNumber, headSha, baseSha: identity.baseSha, reviewConfigId: identity.reviewConfigId, policyDigest, ...(requestEpoch === undefined ? {} : { requestEpoch }), ciFingerprint: fingerprint, ...descriptionIdentity });
      const descriptionIdentityMatches = existing === null || existing === undefined
        ? false
        : (existing.observed_description_digest?.toLowerCase() ?? undefined) === (descriptionIdentity.observedDescriptionDigest ?? undefined)
          && (existing.projection_digest?.toLowerCase() ?? undefined) === (descriptionIdentity.projectionDigest ?? undefined);
      if (unresolvedPublication !== null && existing !== null && existing.state !== "QUEUED") return mapJob(existing);
      if (existing !== null && existing.state === "RUNNING" && this.database.sqlite.query<{ id: string }, [string]>("SELECT id FROM review_jobs WHERE id = ? AND publication_committed_at IS NOT NULL").get(existing.id) !== null) return mapJob(existing);
      if (existing !== null && existing.state === "COMPLETED" && descriptionIdentityMatches && existing.finished_at !== null && existing.finished_at !== undefined && (requestEpoch === undefined || Date.parse(requestEpoch) <= Date.parse(existing.finished_at))) return mapJob(existing);
      if (existing !== null && existing.state === "RUNNING" && descriptionIdentityMatches && (existing.request_epoch ?? null) === (epoch.requestEpoch ?? null)) {
        this.cancelLiveReviewJobs(repositoryId, pullRequestNumber, "head_changed", existing.id);
        this.database.sqlite.query("UPDATE review_jobs SET ci_snapshot_id = ?, ci_fingerprint = ? WHERE id = ? AND state = 'RUNNING'")
          .run(current.id, epoch.ciFingerprint ?? null, existing.id);
        return { ...mapJob(existing), ...(epoch.ciFingerprint === undefined ? {} : { ciFingerprint: epoch.ciFingerprint }) };
      }
      if (existing !== null && existing.state === "RUNNING" && existing.evidence_epoch === epoch.digest) {
        this.cancelLiveReviewJobs(repositoryId, pullRequestNumber, "head_changed", existing.id);
        return mapJob(existing);
      }
      if (existing !== null && existing.state === "RUNNING") this.cancelLiveReviewJob(existing.id, "head_changed", "head_changed");
      this.cancelLiveReviewJobs(repositoryId, pullRequestNumber, "head_changed", existing?.id);
      // A terminal controller/publication result owns its evidence epoch. A
      // repeated webhook/poll/CI row may not re-admit it, even when callers
      // pass the historical `force` flag. Only a materially newer request,
      // CI authorization, head, base, policy, or description identity changes
      // the epoch.
      if (existing?.evidence_epoch === epoch.digest) {
        // Equivalent CI rediscovery advances the queued job's authorization
        // pointer without advancing its evidence epoch. Otherwise the claim
        // query rejects the job because its older snapshot has a newer sibling.
        if (existing.state === "QUEUED") {
          this.database.sqlite.query("UPDATE review_jobs SET ci_snapshot_id = ?, ci_fingerprint = ?, retry_not_before = NULL, error = CASE WHEN completion_code = 'ci_running' THEN NULL ELSE error END, completion_code = CASE WHEN completion_code = 'ci_running' THEN NULL ELSE completion_code END WHERE id = ? AND state = 'QUEUED'")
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
        const requestedAt = now();
        this.database.sqlite.query("UPDATE review_jobs SET state = 'QUEUED', priority = ?, requested_at = ?, started_at = NULL, finished_at = NULL, error = NULL, completion_code = NULL, retry_not_before = NULL, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL, ci_snapshot_id = ?, evidence_epoch = ?, request_epoch = ?, ci_fingerprint = ?, policy_digest = ?, observed_description_digest = COALESCE(?, observed_description_digest), projection_digest = COALESCE(?, projection_digest), request_authority = ? WHERE id = ?")
          .run(priority, requestedAt, snapshotId ?? current.id, epoch.digest, requestEpoch ?? null, fingerprint, identity.policyDigest ?? null, descriptionIdentity.observedDescriptionDigest ?? null, descriptionIdentity.projectionDigest ?? null, effectiveAuthority, existing.id);
        return {
          ...mapJob(existing), state: "QUEUED", priority, requestedAt, evidenceEpoch: epoch.digest,
          ...(requestEpoch === undefined ? {} : { requestEpoch }), ciFingerprint: fingerprint,
          ...(identity.policyDigest === undefined ? {} : { policyDigest: identity.policyDigest }),
          ...(descriptionIdentity.observedDescriptionDigest === undefined ? {} : { observedDescriptionDigest: descriptionIdentity.observedDescriptionDigest }),
          ...(descriptionIdentity.projectionDigest === undefined ? {} : { projectionDigest: descriptionIdentity.projectionDigest }),
          requestAuthority: effectiveAuthority,
        };
      }
      const blockingLive = this.database.sqlite.query<{ id: string }, [string, number]>(
        "SELECT id FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND state IN ('QUEUED', 'RUNNING') LIMIT 1",
      ).get(repositoryId, pullRequestNumber);
      if (blockingLive !== null && blockingLive !== undefined) {
        this.auditLiveConstraintOutcome(repositoryId, pullRequestNumber, "enqueue_blocked_live_job", undefined, blockingLive.id);
        return null;
      }
      const job: ReviewJob = {
        id: randomUUID(), repositoryId, pullRequestNumber, headSha, baseSha: identity.baseSha, reviewConfigId: identity.reviewConfigId,
        state: "QUEUED", priority, requestedAt: now(), evidenceEpoch: epoch.digest,
        ...(requestEpoch === undefined ? {} : { requestEpoch }), ciFingerprint: fingerprint,
        ...(identity.policyDigest === undefined ? {} : { policyDigest: identity.policyDigest }),
        ...(descriptionIdentity.observedDescriptionDigest === undefined ? {} : { observedDescriptionDigest: descriptionIdentity.observedDescriptionDigest }),
        ...(descriptionIdentity.projectionDigest === undefined ? {} : { projectionDigest: descriptionIdentity.projectionDigest }),
        requestAuthority: effectiveAuthority,
      };
      this.database.sqlite.query("INSERT INTO review_jobs (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, ci_snapshot_id, state, priority, requested_at, evidence_epoch, request_epoch, ci_fingerprint, policy_digest, observed_description_digest, projection_digest, request_authority) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(job.id, job.repositoryId, job.pullRequestNumber, job.headSha, job.baseSha, job.reviewConfigId, snapshotId ?? current.id, job.state, job.priority, job.requestedAt, epoch.digest, requestEpoch ?? null, fingerprint, identity.policyDigest ?? null, descriptionIdentity.observedDescriptionDigest ?? null, descriptionIdentity.projectionDigest ?? null, effectiveAuthority);
      return job;
    });
  }

  claimNextReviewJob(leaseMs = DEFAULT_LEASE_MS): ReviewJob | null {
    return this.database.transaction(() => {
      // Legacy rows may still be readable after migration, but they must not
      // reach a controller. Terminalize them in this transaction before any
      // claim, lease allocation, or RUNNING transition can occur.
      const timestamp = now();
      this.database.sqlite.query(`UPDATE review_jobs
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
          )`).run(timestamp);
      const durableTarget = this.getDashboardConcurrencyTarget();
      if (durableTarget !== undefined) {
        const active = this.database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM review_jobs WHERE state = 'RUNNING'").get()?.count ?? 0;
        if (active >= durableTarget) return null;
      }
      const job = this.database.sqlite.query<ClaimJobRow, [string]>(`WITH latest_ci AS (
        SELECT current.id, current.repository_id, current.pull_request_number,
          current.head_sha, current.running, current.status,
          current.authorization_fingerprint, current.rowid AS authorization_rowid
        FROM ci_snapshots AS current
        WHERE current.rowid = (
          SELECT MAX(newer.rowid)
          FROM ci_snapshots AS newer
          WHERE newer.repository_id = current.repository_id
            AND newer.pull_request_number = current.pull_request_number
        )
      )
      SELECT review_jobs.id, review_jobs.repository_id, review_jobs.pull_request_number,
        review_jobs.head_sha, review_jobs.base_sha, review_jobs.review_config_id,
        review_jobs.state, review_jobs.priority, review_jobs.requested_at,
        review_jobs.evidence_epoch, review_jobs.request_epoch,
        review_jobs.ci_fingerprint, review_jobs.policy_digest,
        review_jobs.observed_description_digest, review_jobs.projection_digest,
        review_jobs.completion_code, review_jobs.retry_not_before, review_jobs.request_authority,
        latest_ci.id AS authorization_id,
        latest_ci.authorization_fingerprint,
        latest_ci.authorization_rowid
      FROM review_jobs
      JOIN repositories ON repositories.id = review_jobs.repository_id
      JOIN latest_ci ON latest_ci.repository_id = review_jobs.repository_id
        AND latest_ci.pull_request_number = review_jobs.pull_request_number
      WHERE review_jobs.state = 'QUEUED'
        AND (review_jobs.retry_not_before IS NULL OR review_jobs.retry_not_before <= ?)
        AND repositories.enabled = 1
        AND (repositories.review_config_id IS NULL OR review_jobs.review_config_id = repositories.review_config_id)
        AND lower(latest_ci.head_sha) = lower(review_jobs.head_sha)
        AND latest_ci.running = 0
        AND (repositories.require_passed_ci = 0 OR latest_ci.status = 'PASSED')
        AND (review_jobs.completion_code IS NULL
          OR review_jobs.completion_code <> 'ci_running'
          OR (latest_ci.authorization_rowid > COALESCE(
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
        AND (review_jobs.request_authority = 'manual' OR NOT EXISTS (
          SELECT 1 FROM review_requests AS newer_request
          WHERE newer_request.repository_id = review_jobs.repository_id
            AND newer_request.pull_request_number = review_jobs.pull_request_number
            AND newer_request.cleared_at IS NULL
            AND lower(newer_request.head_sha) = lower(review_jobs.head_sha)
            AND COALESCE(newer_request.request_epoch, newer_request.requested_at, newer_request.observed_at)
              > COALESCE(review_jobs.request_epoch, review_jobs.requested_at)
        ))
      ORDER BY review_jobs.priority DESC, review_jobs.requested_at,
        review_jobs.rowid, review_jobs.id LIMIT 1`).get(now());
      if (!job) return null;
      const epoch = this.getReviewEvidenceEpoch(job.repository_id, job.pull_request_number, job.head_sha, {
        baseSha: job.base_sha,
        reviewConfigId: job.review_config_id,
        ...(job.policy_digest === null || job.policy_digest === undefined ? {} : { policyDigest: job.policy_digest }),
        ...(job.authorization_fingerprint === null ? {} : { ciFingerprint: job.authorization_fingerprint }),
        ...(job.observed_description_digest === null || job.observed_description_digest === undefined ? {} : { observedDescriptionDigest: job.observed_description_digest }),
        ...(job.projection_digest === null || job.projection_digest === undefined ? {} : { projectionDigest: job.projection_digest }),
      }, job.authorization_id);
      this.database.sqlite.query("UPDATE review_jobs SET ci_snapshot_id = ?, evidence_epoch = ?, request_epoch = ?, ci_fingerprint = ?, completion_code = NULL, error = NULL WHERE id = ? AND state = 'QUEUED'")
        .run(job.authorization_id, epoch.digest, epoch.requestEpoch ?? null, job.authorization_fingerprint, job.id);
      const claimJob: JobRow = { ...job, evidence_epoch: epoch.digest, request_epoch: epoch.requestEpoch ?? null, ci_fingerprint: job.authorization_fingerprint, completion_code: null, retry_not_before: null };
      const startedAt = now();
      const claimToken = randomUUID();
      const result = this.database.sqlite.query("UPDATE review_jobs SET state = 'RUNNING', started_at = ?, heartbeat_at = ?, lease_expires_at = ?, claim_token = ?, error = NULL, completion_code = NULL, retry_not_before = NULL WHERE id = ? AND state = 'QUEUED'")
        .run(startedAt, startedAt, leaseExpiry(leaseMs), claimToken, job.id);
      if (result.changes !== 1) return null;
      this.database.sqlite.query("INSERT INTO review_runs (id, job_id, attempt, state, started_at, evidence_epoch, request_epoch, ci_fingerprint, phase) VALUES (?, ?, ?, 'RUNNING', ?, ?, ?, ?, 'controller')")
        .run(claimToken, job.id, this.nextAttempt(job.id), startedAt, claimJob.evidence_epoch ?? null, claimJob.request_epoch ?? null, claimJob.ci_fingerprint ?? null);
      return { ...mapJob(claimJob), state: "RUNNING", claimToken };
    });
  }
  heartbeatReviewJob(jobId: string, claimToken: string, leaseMs = DEFAULT_LEASE_MS): ReviewHeartbeatOutcome {
    return this.database.transaction(() => {
      const timestamp = now();
      const result = this.database.sqlite.query("UPDATE review_jobs SET heartbeat_at = ?, lease_expires_at = ? WHERE id = ? AND state = 'RUNNING' AND claim_token = ? AND lease_expires_at > ?")
        .run(timestamp, leaseExpiry(leaseMs), jobId, claimToken, timestamp);
      if (result.changes === 1) return "renewed";
      const job = this.database.sqlite.query<{ state: JobState; claim_token: string | null; lease_expires_at: string | null }, [string]>(
        "SELECT state, claim_token, lease_expires_at FROM review_jobs WHERE id = ?",
      ).get(jobId);
      if (!job || job.state !== "RUNNING" || job.claim_token !== claimToken) return "revoked";
      if (job.lease_expires_at !== null && job.lease_expires_at <= timestamp) return "expired";
      throw new Error(`Review job ${jobId} heartbeat could not be classified`);
    });
  }


  getRunningReviewAttempt(jobId: string, claimToken: string): Readonly<{ runId: string; attempt: number }> | undefined {
    const row = this.database.sqlite.query<{ id: string; attempt: number }, [string, string]>(
      "SELECT id, attempt FROM review_runs WHERE id = ? AND job_id = ? AND state = 'RUNNING'",
    ).get(claimToken, jobId);
    return row === null || row === undefined ? undefined : { runId: row.id, attempt: row.attempt };
  }
  hasLiveReviewClaim(jobId: string, claimToken: string): boolean {
    return this.database.sqlite.query<{ id: string }, [string, string, string]>(
      "SELECT id FROM review_jobs WHERE id = ? AND state = 'RUNNING' AND claim_token = ? AND lease_expires_at > ?",
    ).get(jobId, claimToken, now()) !== null;
  }


  completeReviewJob(jobId: string, claimToken: string, verdict: Verdict, detail: JsonValue, completion?: ReviewCompletion): void {
    this.finishReviewJob(jobId, claimToken, "COMPLETED", verdict, canonicalizeJson(boundedOutcomeDetail(detail)), null, completion);
  }

  cancelReviewJob(jobId: string, claimToken: string, reason: string, detail?: JsonValue, completion?: ReviewCompletion): void {
    const bounded = detail ?? { phase: "operator", code: "claim_cancelled", reason: terminalError(reason) };
    this.finishReviewJob(jobId, claimToken, "CANCELLED", null, canonicalizeJson(boundedOutcomeDetail(bounded)), terminalError(reason), completion);
  }

  failReviewJob(jobId: string, claimToken: string, error: string, detail?: JsonValue, completion?: ReviewCompletion): void {
    this.finishReviewJob(jobId, claimToken, "FAILED", null, detail === undefined ? null : canonicalizeJson(boundedOutcomeDetail(detail)), terminalError(error), completion);
  }

  /** Defers only the current claimed execution; CI admission remains durable. */
  deferReviewJob(jobId: string, claimToken: string, completion: ReviewCompletion, retryNotBefore?: string): boolean {
    assertReviewCompletion(completion);
    return this.database.transaction(() => {
      const timestamp = now();
      const detail = canonicalizeJson(boundedOutcomeDetail(completion.detail));
      const intent = this.database.sqlite.query<{ retry_count: number; retry_limit: number; retry_not_before: string | null }, [string]>("SELECT retry_count, retry_limit, retry_not_before FROM review_publication_intents WHERE job_id = ? AND state = 'DEFERRED' ORDER BY updated_at DESC LIMIT 1").get(jobId);
      const exhausted = intent !== null && intent.retry_count >= intent.retry_limit;
      if (exhausted) {
        const updated = this.database.sqlite.query("UPDATE review_jobs SET state = 'FAILED', started_at = NULL, finished_at = ?, error = 'publication_retry_exhausted', completion_code = 'publication_retry_exhausted', retry_not_before = NULL, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE id = ? AND state = 'RUNNING' AND claim_token = ? AND lease_expires_at > ?")
          .run(timestamp, jobId, claimToken, timestamp);
        if (updated.changes !== 1) return false;
        this.database.sqlite.query("UPDATE review_runs SET state = 'FAILED', finished_at = ?, detail_json = ?, error = 'publication_retry_exhausted', outcome_kind = 'retryable_lane_runtime_failure', outcome_code = 'publication_retry_exhausted', phase = 'publication' WHERE id = ? AND job_id = ? AND state = 'RUNNING'")
          .run(timestamp, detail, claimToken, jobId);
        return false;
      }
      const effectiveNotBefore = retryNotBefore ?? intent?.retry_not_before ?? new Date(Date.now() + Math.min(15 * 60_000, 1_000 * (2 ** Math.max(0, (intent?.retry_count ?? 1) - 1)))).toISOString();
      const updated = this.database.sqlite.query("UPDATE review_jobs SET state = 'QUEUED', started_at = NULL, finished_at = NULL, error = ?, completion_code = ?, retry_not_before = ?, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE id = ? AND state = 'RUNNING' AND claim_token = ? AND lease_expires_at > ?")
        .run(terminalError(completion.code), completion.code, effectiveNotBefore, jobId, claimToken, timestamp);
      if (updated.changes !== 1) return false;
      this.database.sqlite.query("UPDATE review_runs SET state = 'CANCELLED', finished_at = ?, detail_json = ?, error = ?, outcome_kind = ?, outcome_code = ?, phase = ? WHERE id = ? AND job_id = ? AND state = 'RUNNING'")
        .run(timestamp, detail, terminalError(completion.code), completion.kind, completion.code, completion.phase, claimToken, jobId);
      this.database.sqlite.query("INSERT INTO audit_log (id, repository_id, event_type, subject, detail_json, created_at, reconciliation_key) SELECT ?, repository_id, 'review.deferred', id, ?, ?, ? FROM review_jobs WHERE id = ? ON CONFLICT DO NOTHING")
        .run(randomUUID(), detail, timestamp, `review.deferred:${jobId}:${completion.evidenceEpoch ?? "unknown"}`, jobId);
      return true;
    });
  }
  /** Requeues a failed execution while attempts remain; otherwise records terminal failure. */
  retryReviewJob(jobId: string, claimToken: string, error: string, maxAttempts = 3, detail?: JsonValue, completion?: ReviewCompletion): boolean {
    if (completion !== undefined) assertReviewCompletion(completion);
    return this.database.transaction(() => {
      const run = this.getRunningReviewAttempt(jobId, claimToken);
      if (!run) throw new Error(`Review job ${jobId} has no running attempt`);
      const timestamp = now();
      const failure = terminalError(error);
      if (run.attempt >= maxAttempts) {
        const job = this.database.sqlite.query<{ repository_id: string; pull_request_number: number; head_sha: string }, [string]>(
          "SELECT repository_id, pull_request_number, head_sha FROM review_jobs WHERE id = ?",
        ).get(jobId);
        if (!job) throw new Error(`Review job ${jobId} does not exist`);
        const updated = this.database.sqlite.query("UPDATE review_jobs SET state = 'FAILED', finished_at = ?, error = ?, completion_code = ?, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE id = ? AND state = 'RUNNING' AND claim_token = ? AND lease_expires_at > ?")
          .run(timestamp, completion?.code ?? failure, completion?.code ?? failure, jobId, claimToken, timestamp);
        if (updated.changes !== 1) throw new Error(`Review job ${jobId} cannot transition to FAILED`);
        const durableDetail = detail === undefined ? canonicalizeJson({ phase: "controller", code: completion?.code ?? "runtime_failure", error: failure }) : canonicalizeJson(boundedOutcomeDetail(detail));
        this.database.sqlite.query("UPDATE review_runs SET state = 'FAILED', finished_at = ?, error = ?, detail_json = ?, outcome_kind = ?, outcome_code = ?, phase = ? WHERE id = ? AND job_id = ? AND state = 'RUNNING'")
          .run(timestamp, failure, durableDetail, completion?.kind ?? "retryable_lane_runtime_failure", completion?.code ?? failure, completion?.phase ?? "controller", claimToken, jobId);
        const payload = { repositoryId: job.repository_id, pullRequestNumber: job.pull_request_number, headSha: job.head_sha, attempt: run.attempt, error: failure, ...(completion === undefined ? {} : { outcome: completion.kind, code: completion.code }), detail: JSON.parse(durableDetail) as JsonValue };
        this.database.sqlite.query("INSERT INTO audit_log (id, repository_id, event_type, subject, detail_json, created_at, reconciliation_key) VALUES (?, ?, 'review.failed', ?, ?, ?, ?) ON CONFLICT DO NOTHING")
          .run(randomUUID(), job.repository_id, `${job.pull_request_number}:${job.head_sha}`, canonicalizeJson(payload), timestamp, `review.failed:${jobId}:${run.attempt}`);
        this.database.sqlite.query("INSERT INTO outbox (id, topic, payload_json, state, available_at, created_at) VALUES (?, 'review.failed', ?, 'PENDING', ?, ?)")
          .run(randomUUID(), canonicalizeJson(payload), timestamp, timestamp);
        return false;
      }
      const committed = this.hasCommittedPublication(jobId);
      if (committed) {
        const updated = this.database.sqlite.query("UPDATE review_jobs SET state = 'FAILED', finished_at = ?, error = ?, completion_code = ?, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE id = ? AND state = 'RUNNING' AND claim_token = ? AND lease_expires_at > ?")
          .run(timestamp, completion?.code ?? failure, completion?.code ?? failure, jobId, claimToken, timestamp);
        if (updated.changes !== 1) throw new Error(`Review job ${jobId} cannot retain committed publication failure`);
        this.database.sqlite.query("UPDATE review_runs SET state = 'FAILED', finished_at = ?, error = ?, detail_json = ?, outcome_kind = ?, outcome_code = ?, phase = ? WHERE id = ? AND job_id = ? AND state = 'RUNNING'")
          .run(timestamp, failure, detail === undefined ? canonicalizeJson({ phase: "controller", code: completion?.code ?? "runtime_failure", error: failure }) : canonicalizeJson(boundedOutcomeDetail(detail)), completion?.kind ?? "retryable_lane_runtime_failure", completion?.code ?? failure, completion?.phase ?? "controller", claimToken, jobId);
        return false;
      }
      const updated = this.database.sqlite.query("UPDATE review_jobs SET state = 'QUEUED', started_at = NULL, finished_at = NULL, error = ?, completion_code = ?, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE id = ? AND state = 'RUNNING' AND claim_token = ? AND lease_expires_at > ?")
        .run(completion?.code ?? failure, completion?.code ?? failure, jobId, claimToken, timestamp);
      if (updated.changes !== 1) throw new Error(`Review job ${jobId} cannot be retried`);
      this.database.sqlite.query("UPDATE review_runs SET state = 'FAILED', finished_at = ?, error = ?, detail_json = ?, outcome_kind = ?, outcome_code = ?, phase = ? WHERE id = ? AND job_id = ? AND state = 'RUNNING'")
        .run(timestamp, failure, detail === undefined ? canonicalizeJson({ phase: "controller", code: completion?.code ?? "runtime_failure", error: failure }) : canonicalizeJson(boundedOutcomeDetail(detail)), completion?.kind ?? "retryable_lane_runtime_failure", completion?.code ?? failure, completion?.phase ?? "controller", claimToken, jobId);
      return true;
    });
  }

  protected finishReviewJob(jobId: string, claimToken: string, state: "COMPLETED" | "FAILED" | "CANCELLED", verdict: Verdict | null, detailJson: string | null, error: string | null, completion?: ReviewCompletion): void {
    if (completion !== undefined) assertReviewCompletion(completion);
    this.database.transaction(() => {
      const timestamp = now();
      const code = completion?.code ?? (error === null ? null : terminalError(error));
      const updated = this.database.sqlite.query("UPDATE review_jobs SET state = ?, finished_at = ?, error = ?, completion_code = ?, retry_not_before = NULL, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE id = ? AND state = 'RUNNING' AND claim_token = ? AND lease_expires_at > ?")
        .run(state, timestamp, error, code, jobId, claimToken, timestamp);
      if (updated.changes !== 1) throw new Error(`Review job ${jobId} cannot transition to ${state}`);
      const run = this.database.sqlite.query<{ id: string }, [string, string]>("SELECT id FROM review_runs WHERE id = ? AND job_id = ? AND state = 'RUNNING'").get(claimToken, jobId);
      if (!run) throw new Error(`Review job ${jobId} has no running attempt`);
      this.database.sqlite.query("UPDATE review_runs SET state = ?, finished_at = ?, verdict = ?, detail_json = ?, error = ?, outcome_kind = ?, outcome_code = ?, evidence_epoch = COALESCE(?, evidence_epoch), request_epoch = COALESCE(?, request_epoch), ci_fingerprint = COALESCE(?, ci_fingerprint), phase = COALESCE(?, phase) WHERE id = ?")
        .run(state, timestamp, verdict, detailJson, error, completion?.kind ?? (state === "COMPLETED" ? "completed_publication" : null), code, completion?.evidenceEpoch ?? null, completion?.requestEpoch ?? null, completion?.ciFingerprint ?? null, completion?.phase ?? null, run.id);
      if (completion) {
        const detail = detailJson ?? canonicalizeJson(boundedOutcomeDetail(completion.detail));
        this.database.sqlite.query("INSERT INTO audit_log (id, repository_id, event_type, subject, detail_json, created_at, reconciliation_key) SELECT ?, repository_id, ?, id, ?, ?, ? FROM review_jobs WHERE id = ? ON CONFLICT DO NOTHING")
          .run(randomUUID(), `review.${completion.kind}`, detail, timestamp, `review.${jobId}:${completion.evidenceEpoch ?? "unknown"}:${completion.code}`, jobId);
      }
    });
  }

  /** Creates or returns the durable v2 tree for one exact review authority. */
  admitReviewAgentTreeV2(input: ReviewAgentTreeAdmissionV2): ReviewAgentTreeV2 {
    if (!Number.isSafeInteger(input.pullRequestNumber) || input.pullRequestNumber < 1) throw new TypeError("review tree pull request number is invalid");
    const repositoryId = boundedTreeText(input.repositoryId, "repositoryId", 256);
    const presetId = boundedTreeText(input.presetId, "presetId", 256);
    const reviewConfigId = boundedTreeText(input.reviewConfigId, "reviewConfigId", 256);
    if (input.id !== undefined) boundedTreeText(input.id, "treeId", 256);
    const snapshotDigest = assertSha256(input.snapshotDigest, "snapshotDigest");
    const policyDigest = input.policyDigest === undefined ? undefined : assertSha256(input.policyDigest, "policyDigest");
    const engineDigest = input.engineDigest === undefined ? undefined : assertSha256(input.engineDigest, "engineDigest");
    if (typeof input.headSha !== "string" || !reviewDescriptionCommitPattern.test(input.headSha) || typeof input.baseSha !== "string" || !reviewDescriptionCommitPattern.test(input.baseSha)) throw new TypeError("review tree head/base must be exact commit IDs");
    const headSha = input.headSha.toLowerCase();
    const baseSha = input.baseSha.toLowerCase();
    const canonicalAuthorityDigest = sha256Hex(canonicalizeJson({ repositoryId, pullRequestNumber: input.pullRequestNumber, headSha, baseSha, presetId, reviewConfigId, policyDigest: policyDigest ?? null, ...(engineDigest === undefined ? {} : { engineDigest }), snapshotDigest }));
    const authorityDigest = input.authorityDigest === undefined ? canonicalAuthorityDigest : assertSha256(input.authorityDigest, "authorityDigest");
    if (authorityDigest !== canonicalAuthorityDigest) throw new TypeError("authorityDigest does not match canonical review tree identity");
    const leaseToken = randomUUID();
    const leaseMs = input.leaseMs ?? DEFAULT_LEASE_MS;
    if (!Number.isSafeInteger(leaseMs) || leaseMs < 1) throw new TypeError("review tree lease must be positive");
    return this.database.transaction(() => {
      const existing = this.database.sqlite.query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE authority_digest = ? AND state NOT IN ('COMPLETED','FAILED','CANCELLED') ORDER BY rowid DESC LIMIT 1").get(authorityDigest);
      if (existing !== null && existing !== undefined) {
        if (existing.repository_id !== repositoryId || existing.pull_request_number !== input.pullRequestNumber || existing.head_sha.toLowerCase() !== headSha || existing.base_sha.toLowerCase() !== baseSha || existing.preset_id !== presetId || existing.review_config_id !== reviewConfigId || (existing.policy_digest ?? undefined) !== policyDigest || existing.snapshot_digest.toLowerCase() !== snapshotDigest) throw new Error("review tree authority conflicts with existing identity");
        if (existing.state === "ADMITTED" && existing.master_session_id === null && (existing.lease_expires_at === null || existing.lease_expires_at <= now())) {
          const timestamp = now();
          const nextToken = randomUUID();
          const changed = this.database.sqlite.query("UPDATE review_agent_trees_v2 SET lease_token = ?, lease_epoch = ?, lease_expires_at = ?, updated_at = ? WHERE id = ? AND state = 'ADMITTED' AND master_session_id IS NULL AND lease_epoch = ? AND (lease_expires_at IS NULL OR lease_expires_at <= ?)").run(nextToken, existing.lease_epoch + 1, leaseExpiry(leaseMs), timestamp, existing.id, existing.lease_epoch, timestamp);
          if (changed.changes !== 1) throw new Error("review tree admission lease recovery CAS failed");
          this.appendAudit(existing.repository_id, "review.tree.admission_lease_recovered", existing.id, { priorLeaseEpoch: existing.lease_epoch, leaseEpoch: existing.lease_epoch + 1 });
          const recovered = this.database.sqlite.query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE id = ?").get(existing.id);
          if (recovered === null || recovered === undefined) throw new Error("review tree admission lease recovery did not persist");
          return mapReviewTreeV2(recovered);
        }
        return mapReviewTreeV2(existing);
      }
      const timestamp = now();
      const id = input.id ?? randomUUID();
      this.database.sqlite.query(`INSERT INTO review_agent_trees_v2
        (id, authority_digest, repository_id, pull_request_number, head_sha, base_sha, preset_id, review_config_id, policy_digest, engine_digest, snapshot_digest, state, lease_token, lease_epoch, lease_expires_at, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ADMITTED', ?, 1, ?, ?, ?)`).run(id, authorityDigest, repositoryId, input.pullRequestNumber, headSha, baseSha, presetId, reviewConfigId, policyDigest ?? null, engineDigest ?? null, snapshotDigest, leaseToken, leaseExpiry(leaseMs), timestamp, timestamp);
      this.appendAudit(repositoryId, "review.tree.admitted", id, { authorityDigest, snapshotDigest });
      const row = this.database.sqlite.query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE id = ?").get(id);
      if (row === null || row === undefined) throw new Error("review tree admission did not persist");
      return mapReviewTreeV2(row);
    });
  }

  admitReviewTreeV2(input: ReviewAgentTreeAdmissionV2): ReviewAgentTreeV2 { return this.admitReviewAgentTreeV2(input); }

  readReviewAgentTreeV2(treeId: string): ReviewAgentTreeV2 | undefined {
    const row = this.database.sqlite.query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE id = ?").get(treeId);
    return row === null || row === undefined ? undefined : mapReviewTreeV2(row);
  }

  bindReviewAgentTreeMasterV2(input: ReviewTreeMasterBindV2): ReviewAgentTreeV2 {
    const sessionId = boundedTreeText(input.masterSessionId, "masterSessionId", 256);
    const statePath = boundedTreeText(input.statePath, "statePath", 4096);
    if (!input.leaseToken || !Number.isSafeInteger(input.leaseEpoch) || input.leaseEpoch < 0) throw new TypeError("review tree lease authority is invalid");
    const leaseMs = input.leaseMs ?? DEFAULT_LEASE_MS;
    if (!Number.isSafeInteger(leaseMs) || leaseMs < 1) throw new TypeError("review tree lease must be positive");
    return this.database.transaction(() => {
      const row = this.database.sqlite.query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE id = ?").get(input.treeId);
      if (row === null || row === undefined) throw new Error("review tree does not exist");
      if (row.master_session_id !== null) {
        if (row.master_session_id !== sessionId || row.state_path !== statePath) throw new Error("review tree master identity is already bound");
        if (row.lease_token !== input.leaseToken || row.lease_epoch !== input.leaseEpoch) throw new Error("review tree lease is stale or foreign");
        if (row.state !== "RUNNING" && row.state !== "SYNTHESIS_READY" && row.state !== "SYNTHESIZING") throw new Error("review tree is not live");
        const timestamp = now();
        if (row.lease_expires_at !== null && row.lease_expires_at > timestamp) {
          const renewed = this.database.sqlite.query("UPDATE review_agent_trees_v2 SET lease_expires_at = ?, updated_at = ? WHERE id = ? AND master_session_id = ? AND lease_token = ? AND lease_epoch = ? AND state IN ('RUNNING','SYNTHESIS_READY','SYNTHESIZING')").run(leaseExpiry(leaseMs), timestamp, input.treeId, sessionId, input.leaseToken, input.leaseEpoch);
          if (renewed.changes !== 1) throw new Error("review tree live reconnect CAS failed");
          const recovery = this.recoverLostReviewTreeAttemptsV2(row, input.leaseEpoch, leaseMs, timestamp);
          this.appendAudit(row.repository_id, "review.tree.master_reconnected", input.treeId, { masterSessionId: sessionId, leaseEpoch: input.leaseEpoch, preservedCompleteArtifacts: true, processLostLanes: recovery.processLostLanes, replacementLanes: recovery.replacementLanes, exhaustedLanes: recovery.exhaustedLanes });
          const reconnected = this.database.sqlite.query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE id = ?").get(input.treeId);
          if (reconnected === null || reconnected === undefined) throw new Error("review tree live reconnect did not persist");
          return mapReviewTreeV2(reconnected);
        }
        const nextToken = randomUUID();
        const expiresAt = leaseExpiry(leaseMs);
        const changed = this.database.sqlite.query("UPDATE review_agent_trees_v2 SET lease_token = ?, lease_expires_at = ?, updated_at = ? WHERE id = ? AND master_session_id = ? AND state IN ('RUNNING','SYNTHESIS_READY','SYNTHESIZING') AND lease_token = ? AND lease_epoch = ? AND (lease_expires_at IS NULL OR lease_expires_at <= ?)").run(nextToken, expiresAt, timestamp, input.treeId, sessionId, input.leaseToken, input.leaseEpoch, timestamp);
        if (changed.changes !== 1) throw new Error("review tree expired lease recovery CAS failed");
        const recovery = this.recoverLostReviewTreeAttemptsV2(row, input.leaseEpoch, leaseMs, timestamp);
        this.appendAudit(row.repository_id, "review.tree.master_recovered", input.treeId, { masterSessionId: sessionId, leaseEpoch: input.leaseEpoch, preservedCompleteArtifacts: true, processLostLanes: recovery.processLostLanes, replacementLanes: recovery.replacementLanes, exhaustedLanes: recovery.exhaustedLanes });
        const recovered = this.database.sqlite.query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE id = ?").get(input.treeId);
        if (recovered === null || recovered === undefined) throw new Error("review tree expired lease recovery did not persist");
        return mapReviewTreeV2(recovered);
      }
      if (row.state !== "ADMITTED") throw new Error("review tree master bind is not allowed in its current state");
      const timestamp = now();
      const expired = row.lease_expires_at === null || row.lease_expires_at <= timestamp;
      const nextToken = expired ? randomUUID() : input.leaseToken;
      const nextEpoch = expired ? row.lease_epoch + 1 : input.leaseEpoch;
      const changed = this.database.sqlite.query("UPDATE review_agent_trees_v2 SET master_session_id = ?, state_path = ?, state = 'RUNNING', lease_token = ?, lease_epoch = ?, lease_expires_at = ?, updated_at = ? WHERE id = ? AND state = 'ADMITTED' AND lease_token = ? AND lease_epoch = ? AND master_session_id IS NULL AND (? = 1 OR lease_expires_at > ?)").run(sessionId, statePath, nextToken, nextEpoch, leaseExpiry(leaseMs), timestamp, input.treeId, input.leaseToken, input.leaseEpoch, expired ? 1 : 0, timestamp);
      if (changed.changes !== 1) throw new Error("review tree master bind CAS failed");
      this.appendAudit(row.repository_id, "review.tree.master_bound", input.treeId, { masterSessionId: sessionId, recoveredExpiredLease: expired, ...(expired ? { priorLeaseEpoch: row.lease_epoch, leaseEpoch: nextEpoch } : {}) });
      const bound = this.database.sqlite.query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE id = ?").get(input.treeId);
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
    if (!input.leaseToken || !Number.isSafeInteger(input.leaseEpoch) || input.leaseEpoch < 0) throw new TypeError("review tree lease authority is invalid");
    const leaseMs = input.leaseMs ?? DEFAULT_LEASE_MS;
    if (!Number.isSafeInteger(leaseMs) || leaseMs < 1) throw new TypeError("review tree lease must be positive");
    return this.database.transaction(() => {
      const row = this.database.sqlite.query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE id = ?").get(input.treeId);
      if (row === null || row === undefined) throw new Error("review tree does not exist");
      if (row.master_session_id === null || row.state_path === null) throw new Error("review tree master identity is not bound");
      if (row.master_session_id !== sessionId || row.state_path !== statePath) throw new Error("review tree master identity is already bound to another owner");
      if (row.lease_token !== input.leaseToken || row.lease_epoch !== input.leaseEpoch) throw new Error("review tree lease is stale or foreign");
      if (row.state !== "RUNNING" && row.state !== "SYNTHESIS_READY" && row.state !== "SYNTHESIZING") throw new Error("review tree is not live");
      const timestamp = now();
      if (row.lease_expires_at !== null && row.lease_expires_at > timestamp) return mapReviewTreeV2(row);
      const nextToken = randomUUID();
      const expiresAt = leaseExpiry(leaseMs);
      const changed = this.database.sqlite.query("UPDATE review_agent_trees_v2 SET lease_token = ?, lease_expires_at = ?, updated_at = ? WHERE id = ? AND master_session_id = ? AND state IN ('RUNNING','SYNTHESIS_READY','SYNTHESIZING') AND lease_token = ? AND lease_epoch = ? AND (lease_expires_at IS NULL OR lease_expires_at <= ?)").run(nextToken, expiresAt, timestamp, input.treeId, sessionId, input.leaseToken, input.leaseEpoch, timestamp);
      if (changed.changes !== 1) throw new Error("review tree expired master recovery CAS failed");
      const recovery = this.recoverLostReviewTreeAttemptsV2(row, input.leaseEpoch, leaseMs, timestamp);
      this.appendAudit(row.repository_id, "review.tree.master_recovered", input.treeId, { masterSessionId: sessionId, leaseEpoch: input.leaseEpoch, preservedCompleteArtifacts: true, processLostLanes: recovery.processLostLanes, replacementLanes: recovery.replacementLanes, exhaustedLanes: recovery.exhaustedLanes });
      const recovered = this.database.sqlite.query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE id = ?").get(input.treeId);
      if (recovered === null || recovered === undefined) throw new Error("review tree expired master recovery did not persist");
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
  ): { readonly processLostLanes: readonly ReviewTreeLaneV2[]; readonly replacementLanes: readonly ReviewTreeLaneV2[]; readonly exhaustedLanes: readonly ReviewTreeLaneV2[] } {
    const acceptedRows = this.database.sqlite.query<{ lane: ReviewTreeLaneV2 }, [string]>("SELECT lane FROM review_lane_artifacts_v2 WHERE tree_id = ? AND status = 'COMPLETE'").all(tree.id);
    const acceptedLanes = new Set(acceptedRows.map((row) => row.lane));
    const liveRows = this.database.sqlite.query<ReviewTreeAttemptRowV2, [string, number]>("SELECT a.*, t.snapshot_digest FROM review_lane_attempts_v2 a JOIN review_agent_trees_v2 t ON t.id = a.tree_id WHERE a.tree_id = ? AND a.lease_epoch = ? AND a.state IN ('ALLOCATED','BOUND','RUNNING','TERMINAL') ORDER BY a.lane, a.attempt").all(tree.id, leaseEpoch);
    // A live row is never a durable COMPLETE artifact. Fence every such row;
    // rows for an already accepted lane are tombstoned without replacement,
    // while genuinely unfinished lanes receive the bounded replacement.
    const processLost = liveRows;
    const processLostLanes = [...new Set(processLost.map((row) => row.lane))].sort() as ReviewTreeLaneV2[];
    if (processLost.length === 0) return { processLostLanes, replacementLanes: [], exhaustedLanes: [] };

    const exhaustedLanes: ReviewTreeLaneV2[] = [];
    const replacementLanes: ReviewTreeLaneV2[] = [];
    for (const row of processLost) {
      const markerDigest = sha256Hex(canonicalizeJson({ reason: "process_lost", treeId: tree.id, attemptId: row.id } as unknown as JsonValue));
      const tombstoned = this.database.sqlite.query("UPDATE review_lane_attempts_v2 SET state = ?, child_session_id = NULL, task_id = NULL, failure_class = ?, artifact_digest = NULL, terminal_status = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ? AND tree_id = ? AND lease_epoch = ? AND state IN ('ALLOCATED','BOUND','RUNNING','TERMINAL')").run(row.attempt >= row.max_attempts ? "EXHAUSTED" : "RETRYABLE", "process_lost", timestamp, row.id, tree.id, leaseEpoch);
      if (tombstoned.changes !== 1) throw new Error("review tree process-lost tombstone CAS failed");
      this.appendAudit(tree.repository_id, "review.tree.child.process_lost", row.id, { treeId: tree.id, lane: row.lane, attempt: row.attempt, failureClass: "process_lost", artifactDigest: markerDigest });
      if (acceptedLanes.has(row.lane)) continue;
      if (row.attempt >= row.max_attempts) {
        exhaustedLanes.push(row.lane);
        continue;
      }
      const replacement = this.allocateReviewTreeAttemptV2(tree, row.lane, row.attempt + 1, row.max_attempts, leaseMs);
      const permitId = `recovery:${sha256Hex(`${tree.id}:${row.id}`)}`;
      this.database.sqlite.query("INSERT INTO review_tree_retry_permits_v2 (id, tree_id, lane, prior_attempt_id, prior_artifact_digest, failure_class, descriptor_json, descriptor_digest, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(permitId, tree.id, row.lane, row.id, markerDigest, "process_lost", canonicalizeJson(replacement.descriptor as unknown as JsonValue), replacement.descriptor.descriptorDigest, timestamp);
      replacementLanes.push(row.lane);
      this.appendAudit(tree.repository_id, "review.tree.child.replacement_issued", replacement.id, { treeId: tree.id, lane: row.lane, priorAttemptId: row.id, permitId, failureClass: "process_lost" });
    }
    if (exhaustedLanes.length > 0) {
      this.closeAllLiveTreeAttemptsV2(tree.id, "lane_exhausted");
      this.database.sqlite.query("UPDATE review_agent_trees_v2 SET state = 'FAILED', failure_code = 'lane_exhausted', lease_token = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ? AND state NOT IN ('COMPLETED','FAILED','CANCELLED')").run(timestamp, tree.id);
    }
    return { processLostLanes, replacementLanes: [...new Set(replacementLanes)].sort() as ReviewTreeLaneV2[], exhaustedLanes: [...new Set(exhaustedLanes)].sort() as ReviewTreeLaneV2[] };
  }

  private reviewTreeLeaseV2(treeId: string, leaseToken: string, leaseEpoch: number, snapshotDigest?: string): ReviewTreeRowV2 {
    const row = this.database.sqlite.query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE id = ?").get(treeId);
    if (row === null || row === undefined) throw new Error("review tree does not exist");
    if (!leaseToken || row.lease_token !== leaseToken || row.lease_epoch !== leaseEpoch || row.lease_expires_at === null || row.lease_expires_at <= now()) throw new Error("review tree lease is stale or foreign");
    if (snapshotDigest !== undefined && row.snapshot_digest !== assertSha256(snapshotDigest, "snapshotDigest")) throw new Error("review tree snapshot digest is stale");
    if (row.state !== "RUNNING" && row.state !== "SYNTHESIS_READY" && row.state !== "SYNTHESIZING") throw new Error("review tree is not live");
    return row;
  }

  private reviewTreeAttemptRowV2(treeId: string, attemptId: string): ReviewTreeAttemptRowV2 {
    const row = this.database.sqlite.query<ReviewTreeAttemptRowV2, [string, string]>(`SELECT a.*, t.snapshot_digest FROM review_lane_attempts_v2 a JOIN review_agent_trees_v2 t ON t.id = a.tree_id WHERE a.tree_id = ? AND a.id = ?`).get(treeId, attemptId);
    if (row === null || row === undefined) throw new Error("review tree attempt does not exist");
    return row;
  }

  private assertChildIdentityV2(value: string, label: string): string {
    return boundedTreeText(value, label, 256);
  }

  private reviewTreeAttemptAuthorityV2(row: ReviewTreeAttemptRowV2, input: { readonly treeId: string; readonly descriptorDigest: string; readonly leaseToken?: string; readonly leaseEpoch: number; readonly snapshotDigest?: string }): ReviewTreeRowV2 {
    const tree = this.reviewTreeLeaseV2(input.treeId, input.leaseToken ?? "", input.leaseEpoch, input.snapshotDigest);
    if (row.lease_epoch !== input.leaseEpoch || row.descriptor_digest !== input.descriptorDigest || (row.descriptor_expires_at <= now() && row.state !== "TERMINAL" && (row.lease_expires_at === null || row.lease_expires_at <= now()))) throw new Error("review tree attempt authority is stale or expired");
    if ((row.state === "ALLOCATED" || row.state === "BOUND" || row.state === "RUNNING") && (row.lease_expires_at === null || row.lease_expires_at <= now())) throw new Error("review tree attempt lease is stale or expired");
    return tree;
  }

  private canonicalReviewTreeArtifactV2(artifact: LaneArtifactV2): { readonly artifact: LaneArtifactV2; readonly findings: readonly JsonValue[]; readonly limitations: readonly string[]; readonly missingCoverage: readonly string[]; readonly canonical: string } {
    assertExactObjectKeys(artifact, REVIEW_TREE_ARTIFACT_KEYS_V2, "review tree lane artifact", ["failureClass", "summary", "coverageSummary"]);
    assertPreCanonicalJsonBound(artifact, "review tree lane artifact", MAX_REVIEW_TREE_SNAPSHOT_BYTES_V2);
    if (artifact.schemaVersion !== 2 || typeof artifact.treeId !== "string" || typeof artifact.lane !== "string" || typeof artifact.attempt !== "number" || !Number.isSafeInteger(artifact.attempt) || typeof artifact.status !== "string") throw new TypeError("review tree lane artifact identity is invalid");
    if (!new Set(["COMPLETE", "INCONCLUSIVE", "FAILED", "CANCELLED"]).has(artifact.status)) throw new TypeError("review tree lane artifact status is invalid");
    const coverageProof = artifact.coverageProof;
    assertExactObjectKeys(coverageProof, REVIEW_TREE_COVERAGE_KEYS_V2.slice(0, 2), "review tree coverage proof", [REVIEW_TREE_COVERAGE_KEYS_V2[2]]);
    if (typeof coverageProof.complete !== "boolean") throw new TypeError("artifact coverage proof is invalid");
    const findings = boundedTreeJsonArray(artifact.findings, "artifact findings");
    const limitations = boundedTreeStrings(artifact.limitations, "artifact limitations", MAX_REVIEW_TREE_LIMITATIONS_V2, 1_000);
    const missingCoverage = boundedTreeStrings(coverageProof.missingCoverage, "artifact missing coverage", MAX_REVIEW_TREE_LIMITATIONS_V2, 1_000);
    if (artifact.failureClass !== undefined) boundedTreeText(artifact.failureClass, "artifact failureClass", 128);
    if (artifact.summary !== undefined) boundedTreeText(artifact.summary, "artifact summary", 4_000);
    if (artifact.coverageSummary !== undefined) boundedTreeText(artifact.coverageSummary, "artifact coverageSummary", 180);
    if (artifact.outputDigest !== assertSha256(artifact.outputDigest, "outputDigest") || artifact.snapshotDigest !== assertSha256(artifact.snapshotDigest, "snapshotDigest") || artifact.coverageProofDigest !== assertSha256(artifact.coverageProofDigest, "coverageProofDigest") || artifact.ircDigest !== assertSha256(artifact.ircDigest, "ircDigest")) throw new TypeError("review tree lane artifact digests must be lowercase SHA-256 values");
    if (coverageProof.receiptsDigest !== undefined && coverageProof.receiptsDigest !== assertSha256(coverageProof.receiptsDigest, "coverage proof receiptsDigest")) throw new TypeError("coverage proof receiptsDigest must be a lowercase SHA-256 value");
    const canonical = canonicalizeJson({ ...artifact, findings, limitations, coverageProof: { ...coverageProof, missingCoverage } } as unknown as JsonValue);
    if (Buffer.byteLength(canonical, "utf8") > MAX_REVIEW_TREE_SNAPSHOT_BYTES_V2) throw new TypeError("review tree lane artifact exceeds its canonical size bound");
    return { artifact, findings, limitations, missingCoverage, canonical };
  }

  private closeLiveTreeAttemptsV2(treeId: string, failureClass: string, epoch?: number): void {
    boundedTreeText(failureClass, "failureClass", 128);
    const rows = this.database.sqlite.query<{ id: string; lane: ReviewTreeLaneV2 }, [string, number | null, number | null]>("SELECT id, lane FROM review_lane_attempts_v2 WHERE tree_id = ? AND state IN ('ALLOCATED','BOUND','RUNNING','TERMINAL') AND (? IS NULL OR lease_epoch = ?) ORDER BY lane, attempt").all(treeId, epoch ?? null, epoch ?? null);
    const timestamp = now();
    this.database.sqlite.query("UPDATE review_lane_attempts_v2 SET state = 'CANCELLED', failure_class = ?, lease_expires_at = NULL, updated_at = ? WHERE tree_id = ? AND state IN ('ALLOCATED','BOUND','RUNNING','TERMINAL') AND (? IS NULL OR lease_epoch = ?)").run(failureClass, timestamp, treeId, epoch ?? null, epoch ?? null);
    for (const row of rows) this.appendAudit(null, "review.tree.child.cancelled", row.id, { treeId, lane: row.lane, failureClass });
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
    this.database.sqlite.query("UPDATE review_agent_trees_v2 SET state = 'FAILED', failure_code = ?, lease_token = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ? AND state NOT IN ('COMPLETED','FAILED','CANCELLED')").run(failureCode, now(), treeId);
  }

  private failExpiredReviewTreeAttemptAuthorityV2(input: ReviewTreeArtifactCheckpointV2): void {
    this.database.transaction(() => {
      const tree = this.database.sqlite.query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE id = ?").get(input.treeId);
      if (tree === null || tree === undefined || tree.lease_token !== input.leaseToken || tree.lease_epoch !== input.leaseEpoch || tree.lease_expires_at === null || tree.lease_expires_at <= now() || (tree.state !== "RUNNING" && tree.state !== "SYNTHESIS_READY" && tree.state !== "SYNTHESIZING")) return;
      const row = this.database.sqlite.query<ReviewTreeAttemptRowV2, [string, string]>("SELECT a.*, t.snapshot_digest FROM review_lane_attempts_v2 a JOIN review_agent_trees_v2 t ON t.id = a.tree_id WHERE a.tree_id = ? AND a.id = ?").get(input.treeId, input.attemptId);
      if (row === null || row === undefined || row.lease_epoch !== input.leaseEpoch || row.descriptor_digest !== input.descriptorDigest || (row.descriptor_expires_at <= now() && (row.lease_expires_at === null || row.lease_expires_at <= now()))) return;
      this.failReviewTreeAfterAuthorityLossV2(input.treeId, "lease_expired", input.leaseEpoch);
    });
  }

  private allocateReviewTreeAttemptV2(tree: ReviewTreeRowV2, lane: ReviewTreeLaneV2, attempt: number, maxAttempts: number, leaseMs: number): LaneAttemptV2 {
    const timestamp = now();
    const id = randomUUID();
    const launchNonce = randomUUID();
    const checkpointKey = randomUUID();
    const expiresAt = leaseExpiry(leaseMs);
    const descriptor = withAttemptDescriptorV2Digest({ schemaVersion: 2, treeAuthorityId: tree.id, lane, attemptId: id, attempt, maxAttempts, launchNonce, checkpointKey, leaseEpoch: tree.lease_epoch, snapshotDigest: tree.snapshot_digest, expiresAt });
    this.database.sqlite.query(`INSERT INTO review_lane_attempts_v2
      (id, tree_id, lane, attempt, max_attempts, state, launch_nonce, checkpoint_key, descriptor_expires_at, descriptor_digest, lease_epoch, lease_expires_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'ALLOCATED', ?, ?, ?, ?, ?, ?, ?, ?)`).run(id, tree.id, lane, attempt, maxAttempts, launchNonce, checkpointKey, expiresAt, descriptor.descriptorDigest, tree.lease_epoch, expiresAt, timestamp, timestamp);
    this.appendAudit(tree.repository_id, "review.tree.child.allocated", id, { treeId: tree.id, lane, attempt, descriptorDigest: descriptor.descriptorDigest });
    return mapReviewTreeAttemptV2(this.reviewTreeAttemptRowV2(tree.id, id));
  }

  private recycleCancelledReviewTreeAttemptV2(tree: ReviewTreeRowV2, row: ReviewTreeAttemptRowV2, leaseMs: number): LaneAttemptV2 {
    const timestamp = now();
    const expiresAt = leaseExpiry(leaseMs);
    const launchNonce = randomUUID();
    const checkpointKey = randomUUID();
    const descriptor = withAttemptDescriptorV2Digest({ schemaVersion: 2, treeAuthorityId: tree.id, lane: row.lane, attemptId: row.id, attempt: row.attempt, maxAttempts: row.max_attempts, launchNonce, checkpointKey, leaseEpoch: tree.lease_epoch, snapshotDigest: tree.snapshot_digest, expiresAt });
    const changed = this.database.sqlite.query("UPDATE review_lane_attempts_v2 SET state = 'ALLOCATED', child_session_id = NULL, task_id = NULL, launch_nonce = ?, checkpoint_key = ?, descriptor_expires_at = ?, descriptor_digest = ?, lease_epoch = ?, lease_expires_at = ?, terminal_status = NULL, failure_class = NULL, artifact_digest = NULL, updated_at = ? WHERE id = ? AND state = 'CANCELLED'").run(launchNonce, checkpointKey, expiresAt, descriptor.descriptorDigest, tree.lease_epoch, expiresAt, timestamp, row.id);
    if (changed.changes !== 1) throw new Error("review tree retry allocation recovery CAS failed");
    this.appendAudit(tree.repository_id, "review.tree.child.allocated", row.id, { treeId: tree.id, lane: row.lane, attempt: row.attempt, descriptorDigest: descriptor.descriptorDigest, recycled: true });
    return mapReviewTreeAttemptV2(this.reviewTreeAttemptRowV2(tree.id, row.id));
  }

  allocateReviewTreeAttemptBatchV2(input: ReviewTreeAttemptBatchRequestV2): readonly AttemptDescriptorV2[] {
    const lanes = [...(input.lanes ?? REVIEW_TREE_LANES_V2)].sort();
    lanes.forEach(assertReviewTreeLaneV2);
    const maxAttempts = input.maxAttempts ?? REVIEW_TREE_LANE_MAX_ATTEMPTS_V2;
    const leaseMs = input.leaseMs ?? DEFAULT_LEASE_MS;
    if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 20) throw new TypeError("review tree attempt budget is invalid");
    if (!Number.isSafeInteger(leaseMs) || leaseMs < 1) throw new TypeError("review tree lease must be positive");
    if (input.idempotencyKey !== undefined) boundedTreeText(input.idempotencyKey, "idempotencyKey", 256);
    let rejection: string | undefined;
    const result = this.database.transaction(() => {
      const tree = this.reviewTreeLeaseV2(input.treeId, input.leaseToken, input.leaseEpoch, input.snapshotDigest);
      const requestJson = canonicalizeJson({ lanes, snapshotDigest: tree.snapshot_digest, maxAttempts, leaseMs } as unknown as JsonValue);
      if (input.idempotencyKey !== undefined) {
        const prior = this.database.sqlite.query<{ request_json: string; descriptors_json: string }, [string, string]>("SELECT request_json, descriptors_json FROM review_tree_attempt_batches_v2 WHERE tree_id = ? AND idempotency_key = ?").get(tree.id, input.idempotencyKey);
        if (prior !== null && prior !== undefined) {
          if (prior.request_json !== requestJson) throw new Error("review tree attempt batch idempotency key conflicts");
          let parsed: unknown;
          try {
            parsed = JSON.parse(prior.descriptors_json) as unknown;
          } catch {
            this.database.sqlite.query("DELETE FROM review_tree_attempt_batches_v2 WHERE tree_id = ? AND idempotency_key = ?").run(tree.id, input.idempotencyKey);
            rejection = "review tree attempt batch receipt is invalid";
            return [];
          }
          if (!Array.isArray(parsed)) {
            this.database.sqlite.query("DELETE FROM review_tree_attempt_batches_v2 WHERE tree_id = ? AND idempotency_key = ?").run(tree.id, input.idempotencyKey);
            rejection = "review tree attempt batch receipt is invalid";
            return [];
          }
          const timestamp = now();
          const descriptors: AttemptDescriptorV2[] = [];
          let stale = false;
          let authorityExpired = false;
          for (const value of parsed) {
            if (value === null || typeof value !== "object" || Array.isArray(value)) { stale = true; break; }
            const descriptor = value as AttemptDescriptorV2;
            if (!REVIEW_TREE_LANE_SET_V2.has(descriptor.lane) || descriptor.treeAuthorityId !== tree.id || typeof descriptor.attemptId !== "string") { stale = true; break; }
            const row = this.database.sqlite.query<ReviewTreeAttemptRowV2, [string, string]>("SELECT a.*, t.snapshot_digest FROM review_lane_attempts_v2 a JOIN review_agent_trees_v2 t ON t.id = a.tree_id WHERE a.tree_id = ? AND a.id = ?").get(tree.id, descriptor.attemptId);
            if (row === null || row === undefined) { stale = true; break; }
            if (row.lease_epoch !== tree.lease_epoch || row.lease_expires_at === null || row.lease_expires_at <= timestamp || row.descriptor_expires_at <= timestamp) authorityExpired = true;
            if (!REVIEW_TREE_BATCH_REPLAY_ATTEMPT_STATES_V2.has(row.state) || authorityExpired) { stale = true; break; }
            let expected: AttemptDescriptorV2;
            try {
              expected = descriptorFromAttemptRowV2(row);
            } catch {
              stale = true;
              break;
            }
            if (canonicalizeJson(descriptor as unknown as JsonValue) !== canonicalizeJson(expected as unknown as JsonValue)) { stale = true; break; }
            descriptors.push(expected);
          }
          if (stale) {
            this.database.sqlite.query("DELETE FROM review_tree_attempt_batches_v2 WHERE tree_id = ? AND idempotency_key = ?").run(tree.id, input.idempotencyKey);
            if (authorityExpired) this.failReviewTreeAfterAuthorityLossV2(tree.id, "lease_expired");
            rejection = "review tree attempt batch receipt is stale or expired";
            return [];
          }
          return descriptors;
        }
      }
      const descriptors: AttemptDescriptorV2[] = [];
      for (const lane of lanes) {
        const complete = this.database.sqlite.query<{ id: string }, [string, string]>("SELECT id FROM review_lane_artifacts_v2 WHERE tree_id = ? AND lane = ? AND status = 'COMPLETE' LIMIT 1").get(tree.id, lane);
        if (complete !== null && complete !== undefined) continue;
        const current = this.database.sqlite.query<ReviewTreeAttemptRowV2, [string, string]>("SELECT a.*, t.snapshot_digest FROM review_lane_attempts_v2 a JOIN review_agent_trees_v2 t ON t.id = a.tree_id WHERE a.tree_id = ? AND a.lane = ? AND a.state IN ('ALLOCATED','BOUND','RUNNING','TERMINAL') ORDER BY a.attempt DESC LIMIT 1").get(tree.id, lane);
        if (current !== null && current !== undefined) {
          if ((current.lease_expires_at !== null && current.lease_expires_at <= now() && REVIEW_TREE_LIVE_ATTEMPT_STATES_V2.has(current.state)) || current.lease_expires_at === null || current.lease_expires_at <= now()) {
            this.failReviewTreeAfterAuthorityLossV2(tree.id, "lease_expired");
            this.appendAudit(tree.repository_id, "review.tree.child.reaped", current.id, { treeId: tree.id, lane, reason: "lease_expired", treeTerminal: true });
            rejection = "review tree attempt lease expired; tree was terminalized";
            return [];
          }
          if (current.lease_expires_at !== null && current.lease_expires_at > now()) descriptors.push(descriptorFromAttemptRowV2(current));
          continue;
        }
        const latest = this.database.sqlite.query<{ attempt: number }, [string, string]>("SELECT attempt FROM review_lane_attempts_v2 WHERE tree_id = ? AND lane = ? ORDER BY attempt DESC LIMIT 1").get(tree.id, lane);
        if (latest !== null && latest !== undefined) continue;
        descriptors.push(this.allocateReviewTreeAttemptV2(tree, lane, 1, maxAttempts, leaseMs).descriptor);
      }
      if (input.idempotencyKey !== undefined) this.database.sqlite.query("INSERT INTO review_tree_attempt_batches_v2 (tree_id, idempotency_key, request_json, descriptors_json, created_at) VALUES (?, ?, ?, ?, ?)").run(tree.id, input.idempotencyKey, requestJson, canonicalizeJson(descriptors as unknown as JsonValue), now());
      return descriptors;
    });
    if (rejection !== undefined) throw new Error(rejection);
    return result;
  }

  allocateReviewTreeAttemptsV2(input: ReviewTreeAttemptBatchRequestV2): readonly AttemptDescriptorV2[] { return this.allocateReviewTreeAttemptBatchV2(input); }

  bindReviewTreeAttemptV2(input: ReviewTreeAttemptBindV2): LaneAttemptV2 {
    const childSessionId = this.assertChildIdentityV2(input.childSessionId, "childSessionId");
    const taskId = this.assertChildIdentityV2(input.taskId, "taskId");
    return this.database.transaction(() => {
      const row = this.reviewTreeAttemptRowV2(input.treeId, input.attemptId);
      this.reviewTreeAttemptAuthorityV2(row, input);
      if (row.descriptor_digest !== input.descriptorDigest || row.launch_nonce !== input.launchNonce) throw new Error("review tree attempt descriptor is stale or foreign");
      if (row.attempt === 1 && input.permitId !== undefined) throw new Error("initial review tree attempt cannot consume a retry permit");
      const permit = row.attempt > 1
        ? input.permitId !== undefined
          ? this.database.sqlite.query<{ id: string; tree_id: string; lane: ReviewTreeLaneV2; prior_attempt_id: string; prior_artifact_digest: string; failure_class: string; descriptor_json: string; descriptor_digest: string; consumed_at: string | null }, [string, string]>("SELECT * FROM review_tree_retry_permits_v2 WHERE id = ? AND tree_id = ?").get(input.permitId, input.treeId)
          : this.database.sqlite.query<{ id: string; tree_id: string; lane: ReviewTreeLaneV2; prior_attempt_id: string; prior_artifact_digest: string; failure_class: string; descriptor_json: string; descriptor_digest: string; consumed_at: string | null }, [string, string]>("SELECT * FROM review_tree_retry_permits_v2 WHERE tree_id = ? AND descriptor_digest = ? AND failure_class = 'process_lost' LIMIT 1").get(input.treeId, row.descriptor_digest)
        : null;
      if (row.attempt > 1) {
        if (permit === null || permit === undefined) throw new Error("retry attempts require a retry permit");
        const prior = this.reviewTreeAttemptRowV2(input.treeId, permit.prior_attempt_id);
        const descriptor = descriptorFromAttemptRowV2(row);
        const priorArtifactMatches = prior.artifact_digest === permit.prior_artifact_digest || (permit.failure_class === "process_lost" && prior.artifact_digest === null && prior.failure_class === "process_lost");
        if (permit.lane !== row.lane || prior.attempt + 1 !== row.attempt || prior.lane !== row.lane || prior.state !== "RETRYABLE" || !priorArtifactMatches || prior.failure_class !== permit.failure_class || permit.descriptor_digest !== row.descriptor_digest || permit.descriptor_json !== canonicalizeJson(descriptor as unknown as JsonValue)) throw new Error("review tree retry permit does not match attempt descriptor");
        if (permit.consumed_at !== null && (row.child_session_id === null || row.task_id === null)) throw new Error("review tree retry permit was already consumed");
        if (permit.consumed_at === null) {
          const consumed = this.database.sqlite.query("UPDATE review_tree_retry_permits_v2 SET consumed_at = ? WHERE id = ? AND tree_id = ? AND consumed_at IS NULL").run(now(), permit.id, input.treeId);
          if (consumed.changes !== 1) throw new Error("review tree retry permit was already consumed");
        }
      }
      if (row.child_session_id !== null || row.task_id !== null) {
        if (row.child_session_id === childSessionId && row.task_id === taskId) return mapReviewTreeAttemptV2(row);
        throw new Error("review tree attempt is already bound to another child");
      }
      const changed = this.database.sqlite.query("UPDATE review_lane_attempts_v2 SET child_session_id = ?, task_id = ?, state = 'BOUND', updated_at = ? WHERE id = ? AND state = 'ALLOCATED' AND descriptor_digest = ? AND launch_nonce = ? AND lease_epoch = ? AND (descriptor_expires_at > ? OR lease_expires_at > ?) AND lease_expires_at > ?").run(childSessionId, taskId, now(), input.attemptId, input.descriptorDigest, input.launchNonce, input.leaseEpoch, now(), now(), now());
      if (changed.changes !== 1) throw new Error("review tree attempt bind CAS failed");
      this.appendAudit(null, "review.tree.child.bound", input.attemptId, { treeId: input.treeId, childSessionId, taskId });
      return mapReviewTreeAttemptV2(this.reviewTreeAttemptRowV2(input.treeId, input.attemptId));
    });
  }

  transitionReviewTreeAttemptV2(input: ReviewTreeAttemptLifecycleV2): LaneAttemptV2 {
    const childSessionId = this.assertChildIdentityV2(input.childSessionId, "childSessionId");
    const taskId = this.assertChildIdentityV2(input.taskId, "taskId");
    return this.database.transaction(() => {
      const row = this.reviewTreeAttemptRowV2(input.treeId, input.attemptId);
      this.reviewTreeAttemptAuthorityV2(row, input);
      if (row.descriptor_digest !== input.descriptorDigest || row.child_session_id !== childSessionId || row.task_id !== taskId) throw new Error("review tree child lifecycle identity is foreign or stale");
      if (input.status === undefined) {
        if (row.state === "RUNNING") return mapReviewTreeAttemptV2(row);
        if (row.state !== "BOUND") throw new Error("review tree attempt cannot start from its current state");
        const started = this.database.sqlite.query("UPDATE review_lane_attempts_v2 SET state = 'RUNNING', updated_at = ? WHERE id = ? AND state = 'BOUND' AND (descriptor_expires_at > ? OR lease_expires_at > ?) AND lease_expires_at > ?").run(now(), input.attemptId, now(), now(), now());
        if (started.changes !== 1) throw new Error("review tree attempt start CAS failed");
      } else {
        if (row.state === "TERMINAL" && row.artifact_digest === null) {
          if (row.terminal_status === input.status && (input.status === "COMPLETE" || row.failure_class === (input.status === "CANCELLED" ? "cancelled" : input.failureClass))) return mapReviewTreeAttemptV2(row);
          throw new Error("review tree attempt terminal status conflicts with durable lifecycle");
        }
        if (row.state !== "RUNNING") throw new Error("review tree attempt cannot terminalize from its current state");
        const status = input.status;
        const failureClass = status === "CANCELLED" ? "cancelled" : input.failureClass;
        if (status !== "COMPLETE" && status !== "CANCELLED" && !failureClass) throw new Error("terminal retryable attempt requires failureClass");
        if (failureClass !== undefined) boundedTreeText(failureClass, "failureClass", 128);
        const terminalized = this.database.sqlite.query("UPDATE review_lane_attempts_v2 SET state = 'TERMINAL', terminal_status = ?, failure_class = ?, lease_expires_at = NULL, updated_at = ? WHERE id = ? AND state = 'RUNNING' AND descriptor_digest = ? AND (descriptor_expires_at > ? OR lease_expires_at > ?) AND lease_expires_at > ?").run(status, failureClass ?? null, now(), input.attemptId, input.descriptorDigest, now(), now(), now());
        if (terminalized.changes !== 1) throw new Error("review tree attempt terminal CAS failed");
      }
      this.appendAudit(null, "review.tree.child.lifecycle", input.attemptId, { treeId: input.treeId, status: input.status ?? "RUNNING" });
      return mapReviewTreeAttemptV2(this.reviewTreeAttemptRowV2(input.treeId, input.attemptId));
    });
  }

  checkpointReviewTreeArtifactV2(input: ReviewTreeArtifactCheckpointV2): LaneAttemptV2 {
    let result: LaneAttemptV2 | undefined;
    try {
      result = this.database.transaction(() => {
      const row = this.reviewTreeAttemptRowV2(input.treeId, input.attemptId);
      const artifactDigest = assertSha256(input.artifactDigest, "artifactDigest");
      if (row.descriptor_digest !== input.descriptorDigest || row.checkpoint_key !== input.checkpointKey) {
        this.failReviewTreeAfterAuthorityLossV2(input.treeId, "descriptor_conflict");
        return undefined;
      }
      const artifact = input.artifact;
      const normalized = this.canonicalReviewTreeArtifactV2(artifact);
      const canonical = normalized.canonical;
      const terminalSessionId = this.assertChildIdentityV2(artifact.terminalSdkSessionId, "terminalSdkSessionId");
      const terminalTaskId = this.assertChildIdentityV2(artifact.terminalTaskId, "terminalTaskId");
      if (artifact.treeId !== row.tree_id || artifact.lane !== row.lane || artifact.attempt !== row.attempt || artifact.snapshotDigest !== row.snapshot_digest || row.child_session_id === null || row.task_id === null || terminalSessionId !== row.child_session_id || terminalTaskId !== row.task_id) throw new Error("review tree artifact identity is invalid");
      if (row.terminal_status !== artifact.status) throw new Error("review tree artifact status does not match durable lifecycle");
      if ((artifact.failureClass ?? null) !== row.failure_class) throw new Error("review tree artifact failure class does not match durable lifecycle");
      const findings = normalized.findings;
      const limitations = normalized.limitations;
      const missingCoverage = normalized.missingCoverage;
      if (artifact.status === "COMPLETE" && (!artifact.coverageProof.complete || artifact.coverageProof.missingCoverage.length > 0)) throw new Error("COMPLETE artifact lacks complete coverage proof");
      if (artifact.status === "INCONCLUSIVE" && missingCoverage.length === 0) throw new Error("INCONCLUSIVE artifact requires missing coverage");
      if (artifact.status === "INCONCLUSIVE" && !artifact.failureClass) throw new Error("INCONCLUSIVE artifact requires failureClass");
      if (artifact.status === "FAILED" && !artifact.failureClass) throw new Error("FAILED artifact requires failureClass");
      const digest = sha256Hex(canonical);
      if (digest !== artifactDigest) throw new Error("review tree artifact digest mismatch");
      const existing = this.database.sqlite.query<{ artifact_digest: string; canonical_json: string }, [string, string, number]>("SELECT artifact_digest, canonical_json FROM review_lane_artifacts_v2 WHERE tree_id = ? AND lane = ? AND attempt = ?").get(row.tree_id, row.lane, row.attempt);
      if (existing !== null && existing !== undefined) {
        if (existing.artifact_digest === artifactDigest && existing.canonical_json === canonical && REVIEW_TREE_TERMINAL_ATTEMPT_STATES_V2.has(row.state) && row.artifact_digest === artifactDigest) return mapReviewTreeAttemptV2(row);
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
        this.database.sqlite.query("UPDATE review_agent_trees_v2 SET state = 'FAILED', failure_code = 'artifact_checksum_conflict', lease_token = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ? AND state NOT IN ('COMPLETED','FAILED','CANCELLED')").run(now(), tree.id);
        this.appendAudit(tree.repository_id, "review.tree.artifact.rejected", row.id, { treeId: tree.id, lane: row.lane, reason: "artifact_checksum_conflict" });
        return undefined;
      }
      const tree = this.reviewTreeAttemptAuthorityV2(row, input);
      if (row.state !== "TERMINAL") throw new Error("review tree attempt is not awaiting a checkpoint");
      const timestamp = now();
      this.database.sqlite.query(`INSERT INTO review_lane_artifacts_v2
        (id, tree_id, lane, attempt, status, snapshot_digest, output_digest, findings_json, limitations_json, coverage_proof_json, coverage_proof_digest, irc_digest, terminal_sdk_session_id, terminal_task_id, checkpoint_key, artifact_digest, canonical_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(randomUUID(), tree.id, row.lane, row.attempt, artifact.status, tree.snapshot_digest, artifact.outputDigest, canonicalizeJson(findings), canonicalizeJson(limitations), canonicalizeJson(artifact.coverageProof as unknown as JsonValue), artifact.coverageProofDigest, artifact.ircDigest, terminalSessionId, terminalTaskId, row.checkpoint_key, artifactDigest, canonical, timestamp);
      const nextState: LaneAttemptV2["state"] = artifact.status === "COMPLETE" ? "CHECKPOINTED" : artifact.status === "CANCELLED" ? "CANCELLED" : row.attempt >= row.max_attempts ? "EXHAUSTED" : "RETRYABLE";
      const checkpointFailureClass = artifact.status === "COMPLETE" ? null : (artifact.failureClass ?? (artifact.status === "CANCELLED" ? "cancelled" : row.failure_class));
      const checkpointed = this.database.sqlite.query("UPDATE review_lane_attempts_v2 SET state = ?, artifact_digest = ?, failure_class = ?, updated_at = ? WHERE id = ? AND state = 'TERMINAL' AND terminal_status = ?").run(nextState, artifactDigest, checkpointFailureClass, timestamp, row.id, artifact.status);
      if (checkpointed.changes !== 1) throw new Error("review tree artifact checkpoint CAS failed");
      if (artifact.status === "COMPLETE") {
        const count = this.database.sqlite.query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM review_lane_artifacts_v2 WHERE tree_id = ? AND status = 'COMPLETE'").get(tree.id)?.count ?? 0;
        if (count === 5) {
          const ready = this.database.sqlite.query("UPDATE review_agent_trees_v2 SET state = 'SYNTHESIS_READY', updated_at = ? WHERE id = ? AND state = 'RUNNING'").run(timestamp, tree.id);
          if (ready.changes !== 1) throw new Error("review tree synthesis readiness CAS failed");
        }
      } else if (nextState === "CANCELLED") {
        this.closeAllLiveTreeAttemptsV2(tree.id, "lane_cancelled");
        this.database.sqlite.query("UPDATE review_agent_trees_v2 SET state = 'CANCELLED', failure_code = 'lane_cancelled', lease_token = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ? AND state NOT IN ('COMPLETED','FAILED','CANCELLED')").run(timestamp, tree.id);
      } else if (nextState === "EXHAUSTED") {
        this.closeAllLiveTreeAttemptsV2(tree.id, "lane_exhausted");
        this.database.sqlite.query("UPDATE review_agent_trees_v2 SET state = 'FAILED', failure_code = 'lane_exhausted', lease_token = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ? AND state NOT IN ('COMPLETED','FAILED','CANCELLED')").run(timestamp, tree.id);
      }
      this.appendAudit(tree.repository_id, "review.tree.artifact.accepted", row.id, { treeId: tree.id, lane: row.lane, status: artifact.status, artifactDigest: input.artifactDigest });
        return mapReviewTreeAttemptV2(this.reviewTreeAttemptRowV2(tree.id, row.id));
      });
    } catch (error) {
      if (error instanceof Error && (error.message === "review tree attempt authority is stale or expired" || error.message === "review tree attempt lease is stale or expired")) this.failExpiredReviewTreeAttemptAuthorityV2(input);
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
    if (!Number.isSafeInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 20 || !Number.isSafeInteger(leaseMs) || leaseMs < 1) throw new TypeError("review tree retry budget or lease is invalid");
    return this.database.transaction(() => {
      const tree = this.reviewTreeLeaseV2(input.treeId, input.leaseToken, input.leaseEpoch);
      const prior = this.reviewTreeAttemptRowV2(input.treeId, input.priorAttemptId);
      const priorArtifactDigest = assertSha256(input.priorArtifactDigest, "priorArtifactDigest");
      if (prior.lane !== input.lane || prior.state !== "RETRYABLE" || prior.artifact_digest !== priorArtifactDigest || prior.failure_class !== input.failureClass) throw new Error("review tree retry request does not bind a retryable attempt");
      const existing = this.database.sqlite.query<{ id: string; lane: ReviewTreeLaneV2; prior_artifact_digest: string; failure_class: string; descriptor_json: string; descriptor_digest: string; consumed_at: string | null }, [string, string]>("SELECT id, lane, prior_artifact_digest, failure_class, descriptor_json, descriptor_digest, consumed_at FROM review_tree_retry_permits_v2 WHERE tree_id = ? AND prior_attempt_id = ?").get(tree.id, prior.id);
      if (existing !== null && existing !== undefined) {
        if (existing.consumed_at !== null) throw new Error("review tree retry permit was already consumed");
        let target = this.database.sqlite.query<ReviewTreeAttemptRowV2, [string, string]>("SELECT a.*, t.snapshot_digest FROM review_lane_attempts_v2 a JOIN review_agent_trees_v2 t ON t.id = a.tree_id WHERE a.id = ? AND a.tree_id = ?").get(JSON.parse(existing.descriptor_json).attemptId as string, tree.id);
        if (target === null || target === undefined || existing.lane !== prior.lane || existing.prior_artifact_digest !== priorArtifactDigest || existing.failure_class !== input.failureClass || existing.descriptor_digest !== target.descriptor_digest || existing.descriptor_json !== canonicalizeJson(descriptorFromAttemptRowV2(target) as unknown as JsonValue)) throw new Error("review tree retry permit conflicts with its target descriptor");
        if (target.state === "CANCELLED" || target.lease_expires_at === null || target.lease_expires_at <= now() || target.descriptor_expires_at <= now()) {
          if (target.state !== "CANCELLED") {
            const cancelled = this.database.sqlite.query("UPDATE review_lane_attempts_v2 SET state = 'CANCELLED', failure_class = 'lease_expired', lease_expires_at = NULL, updated_at = ? WHERE id = ? AND state IN ('ALLOCATED','BOUND','RUNNING','TERMINAL')").run(now(), target.id);
            if (cancelled.changes !== 1) throw new Error("review tree expired retry allocation CAS failed");
          }
          target = this.reviewTreeAttemptRowV2(tree.id, target.id);
          const recycled = this.recycleCancelledReviewTreeAttemptV2(tree, target, leaseMs);
          const descriptorJson = canonicalizeJson(recycled.descriptor as unknown as JsonValue);
          const refreshed = this.database.sqlite.query("UPDATE review_tree_retry_permits_v2 SET descriptor_json = ?, descriptor_digest = ? WHERE id = ? AND consumed_at IS NULL").run(descriptorJson, recycled.descriptor.descriptorDigest, existing.id);
          if (refreshed.changes !== 1) throw new Error("review tree retry permit recovery CAS failed");
          return { permitId: existing.id, treeId: tree.id, lane: prior.lane, priorAttemptId: prior.id, priorArtifactDigest, descriptor: recycled.descriptor, failureClass: existing.failure_class };
        }
        const descriptor = JSON.parse(existing.descriptor_json) as AttemptDescriptorV2;
        return { permitId: existing.id, treeId: tree.id, lane: prior.lane, priorAttemptId: prior.id, priorArtifactDigest, descriptor, failureClass: existing.failure_class };
      }
      if (prior.attempt >= prior.max_attempts) {
        this.database.sqlite.query("UPDATE review_lane_attempts_v2 SET state = 'EXHAUSTED', updated_at = ? WHERE id = ? AND state = 'RETRYABLE'").run(now(), prior.id);
        this.closeAllLiveTreeAttemptsV2(tree.id, "lane_exhausted");
        this.database.sqlite.query("UPDATE review_agent_trees_v2 SET state = 'FAILED', failure_code = 'lane_exhausted', lease_token = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ? AND state NOT IN ('COMPLETED','FAILED','CANCELLED')").run(now(), tree.id);
        return undefined;
      }
      const priorBudget = prior.max_attempts || maxAttempts;
      const cancelledTarget = this.database.sqlite.query<ReviewTreeAttemptRowV2, [string, string, number]>("SELECT a.*, t.snapshot_digest FROM review_lane_attempts_v2 a JOIN review_agent_trees_v2 t ON t.id = a.tree_id WHERE a.tree_id = ? AND a.lane = ? AND a.attempt = ? AND a.state = 'CANCELLED'").get(tree.id, prior.lane, prior.attempt + 1);
      const next = cancelledTarget === null || cancelledTarget === undefined ? this.allocateReviewTreeAttemptV2(tree, prior.lane, prior.attempt + 1, priorBudget, leaseMs) : this.recycleCancelledReviewTreeAttemptV2(tree, cancelledTarget, leaseMs);
      const permitId = input.permitId ?? randomUUID();
      this.database.sqlite.query("INSERT INTO review_tree_retry_permits_v2 (id, tree_id, lane, prior_attempt_id, prior_artifact_digest, failure_class, descriptor_json, descriptor_digest, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(permitId, tree.id, prior.lane, prior.id, priorArtifactDigest, input.failureClass, canonicalizeJson(next.descriptor as unknown as JsonValue), next.descriptor.descriptorDigest, now());
      this.appendAudit(tree.repository_id, "review.tree.child.retried", next.id, { treeId: tree.id, lane: prior.lane, priorAttemptId: prior.id, permitId });
      return { permitId, treeId: tree.id, lane: prior.lane, priorAttemptId: prior.id, priorArtifactDigest, descriptor: next.descriptor, failureClass: input.failureClass };
    });
  }

  createReviewTreeRetryPermitV2(input: ReviewTreeRetryRequestV2): ReviewTreeRetryPermitV2 | undefined { return this.issueReviewTreeRetryPermitV2(input); }

  readReviewTreeRecoverySnapshotV2(treeId: string): TreeRecoverySnapshotV2 {
    return this.database.transaction(() => {
      const treeRow = this.database.sqlite.query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE id = ?").get(treeId);
      if (treeRow === null || treeRow === undefined) throw new Error("review tree does not exist");
      const tree = mapReviewTreeV2(treeRow);
      const acceptedRows = this.database.sqlite.query<{ lane: ReviewTreeLaneV2; attempt: number; id: string; artifact_digest: string; checkpoint_key: string; terminal_sdk_session_id: string; terminal_task_id: string; attempt_id: string; child_session_id: string | null; task_id: string | null }, [string]>("SELECT a.lane, a.attempt, a.id, a.artifact_digest, a.checkpoint_key, a.terminal_sdk_session_id, a.terminal_task_id, l.id AS attempt_id, l.child_session_id, l.task_id FROM review_lane_artifacts_v2 a LEFT JOIN review_lane_attempts_v2 l ON l.tree_id = a.tree_id AND l.lane = a.lane AND l.attempt = a.attempt WHERE a.tree_id = ? AND a.status = 'COMPLETE' ORDER BY a.lane").all(treeId);
      const acceptedArtifacts = acceptedRows.map((row) => {
        if (row.attempt_id === null || row.child_session_id === null || row.task_id === null || row.child_session_id !== row.terminal_sdk_session_id || row.task_id !== row.terminal_task_id) throw new Error("review tree recovery found an unbound accepted artifact");
        return { lane: row.lane, attemptId: row.attempt_id, artifactDigest: row.artifact_digest, checkpointKey: row.checkpoint_key, childSessionId: row.terminal_sdk_session_id, taskId: row.terminal_task_id };
      });
      const attemptRows = this.database.sqlite.query<ReviewTreeAttemptRowV2, [string]>("SELECT a.*, t.snapshot_digest FROM review_lane_attempts_v2 a JOIN review_agent_trees_v2 t ON t.id = a.tree_id WHERE a.tree_id = ? AND a.state IN ('ALLOCATED','BOUND','RUNNING','TERMINAL') ORDER BY a.lane, a.attempt").all(treeId);
      const currentAttempts = attemptRows.map((row) => ({ descriptor: descriptorFromAttemptRowV2(row), state: row.state, ...(row.child_session_id === null ? {} : { childSessionId: row.child_session_id }), ...(row.task_id === null ? {} : { taskId: row.task_id }), ...(row.lease_expires_at === null ? {} : { leaseExpiresAt: row.lease_expires_at }), ...(row.artifact_digest === null ? {} : { artifactDigest: row.artifact_digest }) }));
      const remainingAttempts = Object.fromEntries(REVIEW_TREE_LANES_V2.map((lane) => {
        const row = this.database.sqlite.query<{ attempt: number; max_attempts: number }, [string, string]>("SELECT attempt, max_attempts FROM review_lane_attempts_v2 WHERE tree_id = ? AND lane = ? ORDER BY attempt DESC LIMIT 1").get(treeId, lane);
        const complete = acceptedRows.some((artifact) => artifact.lane === lane);
        return [lane, complete ? 0 : Math.max(0, (row?.max_attempts ?? 2) - (row?.attempt ?? 0))];
      })) as Record<ReviewTreeLaneV2, number>;
      const synthesisRow = this.database.sqlite.query<{ id: string; attempt: number; state: SynthesisAttemptV2["state"]; candidate_digest: string | null; accepted_digest: string | null }, [string]>("SELECT id, attempt, state, candidate_digest, accepted_digest FROM review_synthesis_attempts_v2 WHERE tree_id = ? ORDER BY attempt DESC LIMIT 1").get(treeId);
      const publicationRow = this.database.sqlite.query<{ id: string; state: string; action_key: string; evidence_epoch: string }, [string]>("SELECT id, state, action_key, evidence_epoch FROM review_tree_publication_intents_v2 WHERE tree_id = ?").get(treeId);
      const snapshot: TreeRecoverySnapshotV2 = { schemaVersion: 2, tree, acceptedArtifacts, currentAttempts, remainingAttempts, synthesis: synthesisRow === null || synthesisRow === undefined ? null : { id: synthesisRow.id, attempt: synthesisRow.attempt, state: synthesisRow.state, ...(synthesisRow.candidate_digest === null ? {} : { candidateDigest: synthesisRow.candidate_digest }), ...(synthesisRow.accepted_digest === null ? {} : { acceptedDigest: synthesisRow.accepted_digest }) }, publication: publicationRow === null || publicationRow === undefined ? null : { intentId: publicationRow.id, state: publicationRow.state, actionKey: publicationRow.action_key, evidenceEpoch: publicationRow.evidence_epoch }, lastDurableSequences: [] };
      if (Buffer.byteLength(canonicalizeJson(snapshot as unknown as JsonValue), "utf8") > MAX_REVIEW_TREE_SNAPSHOT_BYTES_V2) throw new Error("review tree recovery snapshot exceeds bounded size");
      return snapshot;
    });
  }

  recoverReviewTreeV2(treeId: string): TreeRecoverySnapshotV2 { return this.readReviewTreeRecoverySnapshotV2(treeId); }

  reviewTreeSynthesisEvidenceDigestV2(treeId: string): string {
    const rows = this.database.sqlite.query<{ lane: ReviewTreeLaneV2; artifact_digest: string }, [string]>("SELECT lane, artifact_digest FROM review_lane_artifacts_v2 WHERE tree_id = ? AND status = 'COMPLETE' ORDER BY lane").all(treeId);
    if (rows.length !== REVIEW_TREE_LANES_V2.length || rows.some((row, index) => row.lane !== REVIEW_TREE_LANES_V2[index])) throw new Error("review synthesis requires exactly one COMPLETE artifact for each lane");
    return sha256Hex(canonicalizeJson(rows.map((row) => ({ lane: row.lane, artifactDigest: row.artifact_digest })) as unknown as JsonValue));
  }

  private canonicalReviewTreeSynthesisCandidateV2(candidate: ReviewTreeSynthesisCandidateV2): string {
    if (candidate === null || typeof candidate !== "object" || Array.isArray(candidate)) throw new TypeError("synthesis candidate must be an object");
    const keys = Object.keys(candidate).sort();
    if (keys.join(",") !== "axisVerdicts,coverage,evidenceDigest,findings,limitations,summary") throw new TypeError("synthesis candidate has unknown or missing fields");
    boundedTreeText(candidate.summary, "synthesis summary", MAX_REVIEW_TREE_TEXT_BYTES_V2);
    boundedTreeJsonArray(candidate.findings, "synthesis findings");
    boundedTreeStrings(candidate.limitations, "synthesis limitations", MAX_REVIEW_TREE_LIMITATIONS_V2, 1_000);
    const coverage = candidate.coverage;
    const axisVerdicts = candidate.axisVerdicts;
    if (coverage === null || typeof coverage !== "object" || Array.isArray(coverage) || axisVerdicts === null || typeof axisVerdicts !== "object" || Array.isArray(axisVerdicts)) throw new TypeError("synthesis lane maps are invalid");
    const laneKeys = [...REVIEW_TREE_LANES_V2].sort().join(",");
    if (Object.keys(coverage).sort().join(",") !== laneKeys || Object.keys(axisVerdicts).sort().join(",") !== laneKeys) throw new TypeError("synthesis lane maps have unknown or missing lanes");
    for (const lane of REVIEW_TREE_LANES_V2) {
      boundedTreeText(coverage[lane], `synthesis coverage ${lane}`, 2_000);
      if (axisVerdicts[lane] !== "APPROVED" && axisVerdicts[lane] !== "CHANGES_REQUESTED") throw new TypeError("synthesis axis verdict is invalid");
    }
    assertSha256(candidate.evidenceDigest, "evidenceDigest");
    const canonical = canonicalizeJson(candidate as unknown as JsonValue);
    if (Buffer.byteLength(canonical, "utf8") > MAX_REVIEW_TREE_CANDIDATE_BYTES_V2) throw new TypeError("synthesis candidate is too large");
    return canonical;
  }

  /**
   * Rebuilds the synthesis payload from the immutable COMPLETE artifacts.  A
   * native master may propose a candidate, but it cannot choose the verdict,
   * findings, coverage, or summary that cross the host publication boundary.
   */
  private hostReviewTreeSynthesisCandidateV2(treeId: string): ReviewTreeSynthesisCandidateV2 {
    const tree = this.database.sqlite.query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE id = ?").get(treeId);
    if (tree === null || tree === undefined) throw new Error("review tree does not exist");
    if (tree.state === "FINALIZING" || tree.state === "COMPLETED") {
      const accepted = this.database.sqlite.query<{ accepted_digest: string | null }, [string]>("SELECT accepted_digest FROM review_synthesis_attempts_v2 WHERE tree_id = ? AND state = 'ACCEPTED' ORDER BY attempt DESC LIMIT 1").get(treeId);
      if (accepted === null || accepted === undefined || accepted.accepted_digest === null || tree.accepted_synthesis_digest !== accepted.accepted_digest) throw new Error("review synthesis acceptance is not durably bound to the tree");
    }
    const rows = this.database.sqlite.query<{ lane: ReviewTreeLaneV2; artifact_digest: string; output_digest: string; canonical_json: string }, [string]>(
      "SELECT lane, artifact_digest, output_digest, canonical_json FROM review_lane_artifacts_v2 WHERE tree_id = ? AND status = 'COMPLETE' ORDER BY lane",
    ).all(treeId);
    if (rows.length !== REVIEW_TREE_LANES_V2.length || rows.some((row, index) => row.lane !== REVIEW_TREE_LANES_V2[index])) {
      throw new Error("review synthesis requires exactly one COMPLETE artifact for each lane");
    }
    let publicSummary: string | undefined;
    const results: ControllerLaneResultV1[] = rows.map((row) => {
      let value: unknown;
      try {
        value = JSON.parse(row.canonical_json) as unknown;
      } catch {
        throw new Error("review synthesis found malformed canonical artifact");
      }
      const artifact = this.canonicalReviewTreeArtifactV2(value as LaneArtifactV2);
      if (row.lane === "A1") publicSummary = artifact.artifact.summary;
      if (artifact.artifact.status !== "COMPLETE" || !artifact.artifact.coverageProof.complete || artifact.artifact.coverageProof.missingCoverage.length > 0 || artifact.artifact.lane !== row.lane || artifact.artifact.treeId !== treeId || artifact.artifact.snapshotDigest !== tree.snapshot_digest) throw new Error("review synthesis found a foreign COMPLETE artifact");
      if (sha256Hex(artifact.canonical) !== row.artifact_digest) throw new Error("review synthesis found a tampered COMPLETE artifact");
      if (artifact.artifact.outputDigest !== row.output_digest) throw new Error("review synthesis found a tampered COMPLETE output");
      const findings = artifact.findings.map((finding, index) => {
        if (finding === null || typeof finding !== "object" || Array.isArray(finding)) throw new Error(`review synthesis finding ${row.lane}[${index}] is invalid`);
        const source = finding as Record<string, unknown>;
        if (typeof source.priority !== "string" || !["P0", "P1", "P2", "P3"].includes(source.priority) || typeof source.text !== "string" || source.text.length === 0) {
          throw new Error(`review synthesis finding ${row.lane}[${index}] is invalid`);
        }
        return { priority: source.priority as "P0" | "P1" | "P2" | "P3", text: source.text };
      });
      return {
        schemaVersion: 1,
        allocationId: row.lane,
        generation: treeId,
        lane: row.lane,
        status: "COMPLETE",
        snapshotDigest: tree.snapshot_digest,
        // V2 deliberately stores only the immutable output digest.  The
        // deterministic host synthesis uses that digest as its output token;
        // no sandbox output bytes are accepted as authority.
        output: artifact.artifact.outputDigest,
        outputDigest: artifact.artifact.outputDigest,
        findings,
        limitations: artifact.limitations,
        coverage: artifact.artifact.coverageSummary ?? (row.lane === "A1"
          ? "Complete — host verified the manifest, PR metadata, intent projection, CI summary, full diff, and every changed file."
          : "Complete — host verified the manifest, PR metadata, CI summary, full diff, and every changed file."),
      };
    });
    const decision = synthesizeControllerResults(results);
    if (decision.decision === "OWNER_CONFIRMATION_REQUIRED") throw new Error("review synthesis artifacts are not publishable");
    return {
      summary: publicSummary ?? decision.reason,
      findings: decision.findings.slice(0, MAX_REVIEW_TREE_FINDINGS_V2) as unknown as JsonValue[],
      limitations: decision.limitations,
      coverage: decision.coverage,
      axisVerdicts: decision.axisVerdicts,
      evidenceDigest: this.reviewTreeSynthesisEvidenceDigestV2(treeId),
    };
  }

  /** Returns the host-composed candidate for diagnostics and crash recovery. */
  reviewTreeSynthesisCandidateV2(treeId: string): ReviewTreeSynthesisCandidateV2 {
    return this.database.transaction(() => this.hostReviewTreeSynthesisCandidateV2(treeId));
  }

  /** Resolves a sealed native publication binding by the reconciler action key. */
  reviewTreePublicationBindingV2(repositoryId: string, pullRequestNumber: number, headSha: string, actionKey: string): Readonly<{ readonly treeId: string; readonly publicationIntentId: string }> | undefined {
    const row = this.database.sqlite.query<{ tree_id: string; publication_intent_id: string }, [string, number, string, string]>(
      "SELECT trees.id AS tree_id, trees.publication_intent_id FROM review_agent_trees_v2 AS trees JOIN review_tree_publication_intents_v2 AS intents ON intents.tree_id = trees.id WHERE trees.repository_id = ? AND trees.pull_request_number = ? AND trees.head_sha = ? AND intents.action_key = ? AND trees.publication_intent_id = intents.id LIMIT 1",
    ).get(repositoryId, pullRequestNumber, headSha, actionKey);
    return row === null || row === undefined ? undefined : { treeId: row.tree_id, publicationIntentId: row.publication_intent_id };
  }

  allocateReviewTreeSynthesisV2(treeId: string, leaseToken: string, leaseEpoch: number): SynthesisAttemptV2 {
    return this.database.transaction(() => {
      const tree = this.reviewTreeLeaseV2(treeId, leaseToken, leaseEpoch);
      if (tree.state !== "SYNTHESIS_READY") throw new Error("review tree is not synthesis-ready");
      const complete = this.database.sqlite.query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM review_lane_artifacts_v2 WHERE tree_id = ? AND status = 'COMPLETE'").get(treeId)?.count ?? 0;
      if (complete !== 5) throw new Error("review synthesis requires exactly five COMPLETE artifacts");
      const existing = this.database.sqlite.query<{ id: string; attempt: number; max_attempts: number; state: SynthesisAttemptV2["state"]; candidate_digest: string | null; accepted_digest: string | null; rejection_code: SynthesisRejectionCodeV2 | null; created_at: string; updated_at: string }, [string]>("SELECT * FROM review_synthesis_attempts_v2 WHERE tree_id = ? AND state IN ('ALLOCATED','SUBMITTED') LIMIT 1").get(treeId);
      if (existing !== null && existing !== undefined) return { schemaVersion: 2, id: existing.id, treeId, attempt: existing.attempt, maxAttempts: existing.max_attempts, state: existing.state, createdAt: existing.created_at, updatedAt: existing.updated_at, ...(existing.candidate_digest === null ? {} : { candidateDigest: existing.candidate_digest }), ...(existing.accepted_digest === null ? {} : { acceptedDigest: existing.accepted_digest }), ...(existing.rejection_code === null ? {} : { rejectionCode: existing.rejection_code }) };
      const prior = this.database.sqlite.query<{ attempt: number }, [string]>("SELECT MAX(attempt) AS attempt FROM review_synthesis_attempts_v2 WHERE tree_id = ?").get(treeId);
      const attempt = (prior?.attempt ?? 0) + 1;
      if (attempt > REVIEW_TREE_SYNTHESIS_MAX_ATTEMPTS_V2) throw new Error("review synthesis budget exhausted");
      const timestamp = now();
      const id = randomUUID();
      this.database.sqlite.query("INSERT INTO review_synthesis_attempts_v2 (id, tree_id, attempt, max_attempts, state, created_at, updated_at) VALUES (?, ?, ?, 2, 'ALLOCATED', ?, ?)").run(id, treeId, attempt, timestamp, timestamp);
      const synthesizing = this.database.sqlite.query("UPDATE review_agent_trees_v2 SET state = 'SYNTHESIZING', updated_at = ? WHERE id = ? AND state = 'SYNTHESIS_READY'").run(timestamp, treeId);
      if (synthesizing.changes !== 1) throw new Error("review synthesis allocation CAS failed");
      this.appendAudit(tree.repository_id, "review.tree.synthesis.allocated", id, { treeId, attempt });
      return { schemaVersion: 2, id, treeId, attempt, maxAttempts: 2, state: "ALLOCATED", createdAt: timestamp, updatedAt: timestamp };
    });
  }

  submitReviewTreeSynthesisV2(input: ReviewTreeSynthesisSubmitV2): SynthesisAttemptV2 {
    return this.database.transaction(() => {
      const tree = this.reviewTreeLeaseV2(input.treeId, input.leaseToken, input.leaseEpoch);
      if (tree.state !== "SYNTHESIZING") throw new Error("review tree is not synthesizing");
      const row = this.database.sqlite.query<{ id: string; attempt: number; max_attempts: number; state: SynthesisAttemptV2["state"]; candidate_digest: string | null; candidate_json: string | null; accepted_digest: string | null; rejection_code: SynthesisRejectionCodeV2 | null; created_at: string; updated_at: string }, [string, string]>("SELECT * FROM review_synthesis_attempts_v2 WHERE tree_id = ? AND id = ?").get(input.treeId, input.synthesisAttemptId);
      if (row === null || row === undefined) throw new Error("review synthesis attempt does not exist");
      const canonicalCandidate = this.canonicalReviewTreeSynthesisCandidateV2(input.candidate);
      const candidateDigest = sha256Hex(canonicalCandidate);
      if (candidateDigest !== assertSha256(input.candidateDigest, "candidateDigest")) throw new Error("review synthesis candidate digest mismatch");
      if (row.state === "SUBMITTED" && row.candidate_digest === candidateDigest && row.candidate_json === canonicalCandidate) return { schemaVersion: 2, id: row.id, treeId: input.treeId, attempt: row.attempt, maxAttempts: row.max_attempts, state: row.state, candidateDigest, createdAt: row.created_at, updatedAt: row.updated_at };
      if (row.state !== "ALLOCATED") throw new Error("review synthesis attempt cannot be submitted");
      const timestamp = now();
      const changed = this.database.sqlite.query("UPDATE review_synthesis_attempts_v2 SET state = 'SUBMITTED', candidate_digest = ?, candidate_json = ?, updated_at = ? WHERE id = ? AND state = 'ALLOCATED'").run(candidateDigest, canonicalCandidate, timestamp, row.id);
      if (changed.changes !== 1) throw new Error("review synthesis submission CAS failed");
      this.appendAudit(tree.repository_id, "review.tree.synthesis.submitted", row.id, { treeId: input.treeId, candidateDigest });
      return { schemaVersion: 2, id: row.id, treeId: input.treeId, attempt: row.attempt, maxAttempts: row.max_attempts, state: "SUBMITTED", candidateDigest, createdAt: row.created_at, updatedAt: timestamp };
    });
  }

  acceptReviewTreeSynthesisV2(input: ReviewTreeSynthesisAcceptV2 & Readonly<{ readonly publicationBody?: string; readonly publicationJobId?: string }>): ReviewAgentTreeV2 {
    return this.database.transaction(() => {
      const committedTree = this.database.sqlite.query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE id = ?").get(input.treeId);
      if (committedTree === null || committedTree === undefined) throw new Error("review tree does not exist");
      const acceptedDigest = assertSha256(input.acceptedSynthesisDigest, "acceptedSynthesisDigest");
      boundedTreeText(input.actionKey, "publication action key", 512);
      boundedTreeText(input.evidenceEpoch, "evidenceEpoch", 256);
      if (input.requestEpoch !== undefined) boundedTreeText(input.requestEpoch, "requestEpoch", 256);
      if (input.ciFingerprint !== undefined) boundedTreeText(input.ciFingerprint, "ciFingerprint", 256);
      if (input.publicationBody !== undefined) boundedTreeText(input.publicationBody, "publication body", MAX_REVIEW_TREE_CANDIDATE_BYTES_V2);
      if (input.publicationJobId !== undefined) boundedTreeText(input.publicationJobId, "publication job id", 256);
      let descriptionIdentityJson: string | null = null;
      let actionObservedDescriptionDigest: string | null = null;
      let actionProjectionDigest: string | null = null;
      let actionDescriptionSnapshotKey: string | null = null;
      if (input.descriptionIdentity !== undefined) {
        const identity = input.descriptionIdentity;
        if (identity === null || typeof identity !== "object" || Array.isArray(identity)) throw new TypeError("description identity is invalid");
        const identityRecord = identity as Readonly<Record<string, JsonValue>>;
        const identityKeys = Object.keys(identityRecord).sort();
        if (identityKeys.join(",") !== "descriptionSnapshotKey,observedDescriptionDigest,projectionDigest" && identityKeys.join(",") !== "observedDescriptionDigest,projectionDigest,snapshotKey") throw new TypeError("description identity has unknown or missing fields");
        const observedDescriptionDigest = identityRecord.observedDescriptionDigest;
        const projectionDigest = identityRecord.projectionDigest;
        const snapshotKey = identityRecord.descriptionSnapshotKey ?? identityRecord.snapshotKey;
        if (typeof observedDescriptionDigest !== "string" || typeof projectionDigest !== "string" || typeof snapshotKey !== "string" || !publicationDescriptionIdentityIsCurrent({ observedDescriptionDigest, projectionDigest, descriptionSnapshotKey: snapshotKey, repositoryId: committedTree.repository_id, pullRequestNumber: committedTree.pull_request_number, headSha: committedTree.head_sha, baseSha: committedTree.base_sha })) throw new TypeError("description identity does not match exact review head");
        descriptionIdentityJson = canonicalizeJson({ observedDescriptionDigest: observedDescriptionDigest.toLowerCase(), projectionDigest: projectionDigest.toLowerCase(), descriptionSnapshotKey: snapshotKey });
        if (Buffer.byteLength(descriptionIdentityJson, "utf8") > MAX_REVIEW_TREE_DIAGNOSTIC_BYTES_V2) throw new TypeError("description identity is too large");
        actionObservedDescriptionDigest = observedDescriptionDigest.toLowerCase();
        actionProjectionDigest = projectionDigest.toLowerCase();
        actionDescriptionSnapshotKey = snapshotKey;
      }
      const row = this.database.sqlite.query<{ id: string; attempt: number; state: SynthesisAttemptV2["state"]; candidate_digest: string | null; candidate_json: string | null; accepted_digest: string | null }, [string, string]>("SELECT id, attempt, state, candidate_digest, candidate_json, accepted_digest FROM review_synthesis_attempts_v2 WHERE tree_id = ? AND id = ?").get(input.treeId, input.synthesisAttemptId);
      if (row === null) throw new Error("review synthesis attempt does not exist");
      const canonicalCandidate = this.canonicalReviewTreeSynthesisCandidateV2(input.candidate);
      if (canonicalCandidate !== canonicalizeJson(this.hostReviewTreeSynthesisCandidateV2(input.treeId) as unknown as JsonValue)) throw new Error("review synthesis candidate is not host-composed");
      const candidateDigest = sha256Hex(canonicalCandidate);
      if (input.candidateDigest !== candidateDigest || row.candidate_digest !== candidateDigest || row.candidate_json !== canonicalCandidate) throw new Error("review synthesis candidate does not match submitted bytes");
      const committedIntent = this.database.sqlite.query<{ id: string; authority_digest: string; snapshot_digest: string; accepted_synthesis_digest: string; evidence_epoch: string; request_epoch: string | null; ci_fingerprint: string | null; description_identity_json: string | null; action_key: string; state: "PENDING" | "COMPLETED" | "RELEASED" }, [string]>("SELECT id, authority_digest, snapshot_digest, accepted_synthesis_digest, evidence_epoch, request_epoch, ci_fingerprint, description_identity_json, action_key, state FROM review_tree_publication_intents_v2 WHERE tree_id = ?").get(input.treeId);
      const committedMatches = committedIntent !== null && (committedIntent.state === "PENDING" || committedIntent.state === "COMPLETED") && committedIntent.authority_digest === committedTree.authority_digest && committedIntent.snapshot_digest === committedTree.snapshot_digest && committedIntent.accepted_synthesis_digest === acceptedDigest && committedIntent.evidence_epoch === input.evidenceEpoch && committedIntent.request_epoch === (input.requestEpoch ?? null) && committedIntent.ci_fingerprint === (input.ciFingerprint ?? null) && committedIntent.description_identity_json === descriptionIdentityJson && committedIntent.action_key === input.actionKey && committedTree.accepted_synthesis_digest === acceptedDigest && committedTree.publication_intent_id === committedIntent.id && row.state === "ACCEPTED" && row.accepted_digest === acceptedDigest;
      if (committedTree.state === "FINALIZING" || committedTree.state === "COMPLETED") {
        if (!committedMatches) throw new Error("review synthesis acceptance conflicts with committed publication identity");
        return mapReviewTreeV2(committedTree);
      }
      const tree = this.reviewTreeLeaseV2(input.treeId, input.leaseToken, input.leaseEpoch);
      if (row.state !== "SUBMITTED") throw new Error("review synthesis attempt is not submitted");
      const intentId = randomUUID();
      const timestamp = now();
      const accepted = this.database.sqlite.query("UPDATE review_synthesis_attempts_v2 SET state = 'ACCEPTED', accepted_digest = ?, updated_at = ? WHERE id = ? AND state = 'SUBMITTED' AND candidate_digest = ? AND candidate_json = ?").run(acceptedDigest, timestamp, row.id, candidateDigest, canonicalCandidate);
      if (accepted.changes !== 1) throw new Error("review synthesis acceptance CAS failed");
      const intent = this.database.sqlite.query<{ id: string }, [string]>("SELECT id FROM review_tree_publication_intents_v2 WHERE tree_id = ?").get(tree.id);
      const publicationId = intent?.id ?? intentId;
      const verdict = REVIEW_TREE_LANES_V2.some((lane) => input.candidate.axisVerdicts[lane] === "CHANGES_REQUESTED") ? "CHANGES_REQUESTED" : "APPROVED";
      if (intent === null || intent === undefined) {
        this.database.sqlite.query(`INSERT INTO review_tree_publication_intents_v2
          (id, tree_id, authority_digest, snapshot_digest, accepted_synthesis_digest, evidence_epoch, request_epoch, ci_fingerprint, description_identity_json, action_key, state, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?)`).run(publicationId, tree.id, tree.authority_digest, tree.snapshot_digest, acceptedDigest, input.evidenceEpoch, input.requestEpoch ?? null, input.ciFingerprint ?? null, descriptionIdentityJson, input.actionKey, timestamp, timestamp);
      } else {
        const existing = this.database.sqlite.query<{ authority_digest: string; snapshot_digest: string; accepted_synthesis_digest: string; evidence_epoch: string; request_epoch: string | null; ci_fingerprint: string | null; description_identity_json: string | null; action_key: string }, [string]>("SELECT authority_digest, snapshot_digest, accepted_synthesis_digest, evidence_epoch, request_epoch, ci_fingerprint, description_identity_json, action_key FROM review_tree_publication_intents_v2 WHERE id = ?").get(publicationId);
        if (existing === null || existing.authority_digest !== tree.authority_digest || existing.snapshot_digest !== tree.snapshot_digest || existing.accepted_synthesis_digest !== acceptedDigest || existing.evidence_epoch !== input.evidenceEpoch || existing.request_epoch !== (input.requestEpoch ?? null) || existing.ci_fingerprint !== (input.ciFingerprint ?? null) || existing.description_identity_json !== descriptionIdentityJson || existing.action_key !== input.actionKey) throw new Error("review publication intent conflicts with accepted synthesis");
      }
      if (input.publicationBody !== undefined && input.publicationJobId !== undefined) {
        const publicationDetail = canonicalizeJson({ treeId: tree.id, publicationIntentId: publicationId, acceptedSynthesisDigest: acceptedDigest, phase: "publication" } as unknown as JsonValue);
        this.database.sqlite.query(`INSERT INTO review_publication_intents
          (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, policy_digest, evidence_epoch, request_epoch, ci_fingerprint, observed_description_digest, projection_digest, description_snapshot_key, action_key, verdict, body, job_id, state, detail_json, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, ?)
          ON CONFLICT(repository_id, pull_request_number, head_sha, action_key, evidence_epoch, job_id) DO UPDATE SET
            base_sha = excluded.base_sha, review_config_id = excluded.review_config_id, policy_digest = excluded.policy_digest,
            request_epoch = excluded.request_epoch, ci_fingerprint = excluded.ci_fingerprint, verdict = excluded.verdict, body = excluded.body,
            observed_description_digest = excluded.observed_description_digest, projection_digest = excluded.projection_digest, description_snapshot_key = excluded.description_snapshot_key,
            detail_json = excluded.detail_json, updated_at = excluded.updated_at`).run(
          publicationId, tree.repository_id, tree.pull_request_number, tree.head_sha, tree.base_sha, tree.review_config_id, tree.policy_digest,
          input.evidenceEpoch, input.requestEpoch ?? null, input.ciFingerprint ?? null, actionObservedDescriptionDigest, actionProjectionDigest, actionDescriptionSnapshotKey,
          input.actionKey, verdict, input.publicationBody, input.publicationJobId, publicationDetail, timestamp, timestamp,
        );
      }
      // Bind the native seal to the same exact-once action row consumed by
      // publishReview and its reconciler.  This transaction deliberately
      // precedes FINALIZING so a crash cannot leave a tree-only intent.
      const actionDetail = canonicalizeJson({ treeId: tree.id, publicationIntentId: publicationId, acceptedSynthesisDigest: acceptedDigest, evidenceEpoch: input.evidenceEpoch, verdict, ...(input.publicationBody === undefined ? {} : { body: input.publicationBody }) } as unknown as JsonValue);
      const existingAction = this.database.sqlite.query<{ id: string; state: "RESERVED" | "AMBIGUOUS" | "COMPLETED" | "RELEASED"; detail_json: string | null; observed_description_digest: string | null; projection_digest: string | null; description_snapshot_key: string | null }, [string, number, string, string]>(
        "SELECT id, state, detail_json, observed_description_digest, projection_digest, description_snapshot_key FROM action_reservations WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND action_key = ?",
      ).get(tree.repository_id, tree.pull_request_number, tree.head_sha, input.actionKey);
      if (existingAction === null || existingAction === undefined) {
        this.database.sqlite.query(`INSERT INTO action_reservations
          (id, repository_id, pull_request_number, head_sha, action_key, state, reserved_at, completed_at, detail_json, job_id, evidence_epoch, observed_description_digest, projection_digest, description_snapshot_key)
          VALUES (?, ?, ?, ?, ?, 'RESERVED', ?, NULL, ?, ?, ?, ?, ?, ?)`).run(randomUUID(), tree.repository_id, tree.pull_request_number, tree.head_sha, input.actionKey, timestamp, actionDetail, input.publicationJobId ?? null, input.evidenceEpoch, actionObservedDescriptionDigest, actionProjectionDigest, actionDescriptionSnapshotKey);
      } else {
        const priorDetail = parsedDetail(existingAction.detail_json);
        const priorRecord = detailRecord(priorDetail);
        if (typeof priorRecord?.treeId === "string" && priorRecord.treeId !== tree.id) throw new Error("review publication action is bound to another tree");
        if (typeof priorRecord?.acceptedSynthesisDigest === "string" && priorRecord.acceptedSynthesisDigest !== acceptedDigest) throw new Error("review publication action is bound to another synthesis");
        if (typeof priorRecord?.publicationIntentId === "string" && priorRecord.publicationIntentId !== publicationId) throw new Error("review publication action is bound to another publication intent");
        const existingObserved = existingAction.observed_description_digest;
        const existingProjection = existingAction.projection_digest;
        const identityConflicts = (existingObserved === null ? actionObservedDescriptionDigest !== null : actionObservedDescriptionDigest === null || existingObserved.toLowerCase() !== actionObservedDescriptionDigest)
          || (existingProjection === null ? actionProjectionDigest !== null : actionProjectionDigest === null || existingProjection.toLowerCase() !== actionProjectionDigest)
          || (existingAction.description_snapshot_key === null ? actionDescriptionSnapshotKey !== null : actionDescriptionSnapshotKey === null || existingAction.description_snapshot_key !== actionDescriptionSnapshotKey);
        if (identityConflicts) throw new Error("review publication action identity conflicts with accepted synthesis");
        const mergedActionDetail = canonicalizeJson({ ...(priorRecord ?? {}), treeId: tree.id, publicationIntentId: publicationId, acceptedSynthesisDigest: acceptedDigest, evidenceEpoch: input.evidenceEpoch, verdict, ...(input.publicationBody === undefined ? {} : { body: input.publicationBody }) } as unknown as JsonValue);
        if (existingAction.state === "RELEASED") {
          this.database.sqlite.query("UPDATE action_reservations SET state = 'RESERVED', reserved_at = ?, completed_at = NULL, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL, detail_json = ?, job_id = ?, evidence_epoch = ?, observed_description_digest = ?, projection_digest = ?, description_snapshot_key = ? WHERE id = ? AND state = 'RELEASED'")
            .run(timestamp, mergedActionDetail, input.publicationJobId ?? null, input.evidenceEpoch, actionObservedDescriptionDigest, actionProjectionDigest, actionDescriptionSnapshotKey, existingAction.id);
        } else {
          this.database.sqlite.query("UPDATE action_reservations SET detail_json = ?, job_id = COALESCE(job_id, ?), evidence_epoch = COALESCE(evidence_epoch, ?), observed_description_digest = COALESCE(observed_description_digest, ?), projection_digest = COALESCE(projection_digest, ?), description_snapshot_key = COALESCE(description_snapshot_key, ?) WHERE id = ?")
            .run(mergedActionDetail, input.publicationJobId ?? null, input.evidenceEpoch, actionObservedDescriptionDigest, actionProjectionDigest, actionDescriptionSnapshotKey, existingAction.id);
        }
      }
      const finalized = this.database.sqlite.query("UPDATE review_agent_trees_v2 SET state = 'FINALIZING', accepted_synthesis_digest = ?, publication_intent_id = ?, lease_token = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ? AND state = 'SYNTHESIZING'").run(acceptedDigest, publicationId, timestamp, tree.id);
      if (finalized.changes !== 1) throw new Error("review synthesis finalization CAS failed");
      this.appendAudit(tree.repository_id, "review.tree.synthesis.accepted", row.id, { treeId: tree.id, acceptedSynthesisDigest: acceptedDigest, publicationIntentId: publicationId });
      const updated = this.database.sqlite.query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE id = ?").get(tree.id);
      if (updated === null || updated === undefined) throw new Error("review synthesis acceptance did not persist");
      return mapReviewTreeV2(updated);
    });
  }

  rejectReviewTreeSynthesisV2(treeId: string, synthesisAttemptId: string, code: SynthesisRejectionCodeV2, leaseToken: string, leaseEpoch: number): SynthesisAttemptV2 {
    return this.database.transaction(() => {
      const treeRow = this.database.sqlite.query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE id = ?").get(treeId);
      if (treeRow === null || treeRow === undefined) throw new Error("review tree does not exist");
      const row = this.database.sqlite.query<{ id: string; attempt: number; max_attempts: number; state: SynthesisAttemptV2["state"]; candidate_digest: string | null; accepted_digest: string | null; rejection_code: SynthesisRejectionCodeV2 | null; created_at: string; updated_at: string }, [string, string]>("SELECT * FROM review_synthesis_attempts_v2 WHERE tree_id = ? AND id = ?").get(treeId, synthesisAttemptId);
      if (row === null) throw new Error("review synthesis attempt cannot be rejected");
      if ((row.state === "REJECTED" || row.state === "EXHAUSTED") && row.rejection_code === code) return { schemaVersion: 2, id: row.id, treeId, attempt: row.attempt, maxAttempts: row.max_attempts, state: row.state, ...(row.candidate_digest === null ? {} : { candidateDigest: row.candidate_digest }), ...(row.accepted_digest === null ? {} : { acceptedDigest: row.accepted_digest }), rejectionCode: code, createdAt: row.created_at, updatedAt: row.updated_at };
      const tree = this.reviewTreeLeaseV2(treeId, leaseToken, leaseEpoch);
      if (row.state !== "SUBMITTED") throw new Error("review synthesis attempt cannot be rejected");
      const terminal = code === "stale_authority" || code === "sdk_protocol_failure" || row.attempt >= REVIEW_TREE_SYNTHESIS_MAX_ATTEMPTS_V2;
      const state: SynthesisAttemptV2["state"] = terminal ? "EXHAUSTED" : "REJECTED";
      const timestamp = now();
      const rejected = this.database.sqlite.query("UPDATE review_synthesis_attempts_v2 SET state = ?, rejection_code = ?, updated_at = ? WHERE id = ? AND state = 'SUBMITTED'").run(state, code, timestamp, row.id);
      if (rejected.changes !== 1) throw new Error("review synthesis rejection CAS failed");
      const nextTreeState = terminal ? (code === "stale_authority" ? "CANCELLED" : "FAILED") : "SYNTHESIS_READY";
      const treeChanged = this.database.sqlite.query("UPDATE review_agent_trees_v2 SET state = ?, failure_code = ?, lease_token = CASE WHEN ? = 'SYNTHESIS_READY' THEN lease_token ELSE NULL END, lease_expires_at = CASE WHEN ? = 'SYNTHESIS_READY' THEN lease_expires_at ELSE NULL END, updated_at = ? WHERE id = ? AND state = 'SYNTHESIZING'").run(nextTreeState, terminal ? code : null, nextTreeState, nextTreeState, timestamp, treeId);
      if (treeChanged.changes !== 1) throw new Error("review synthesis tree transition CAS failed");
      if (terminal) this.closeAllLiveTreeAttemptsV2(treeId, code);
      this.appendAudit(tree.repository_id, "review.tree.synthesis.rejected", row.id, { treeId, code, attempt: row.attempt });
      return { schemaVersion: 2, id: row.id, treeId, attempt: row.attempt, maxAttempts: row.max_attempts, state, ...(row.candidate_digest === null ? {} : { candidateDigest: row.candidate_digest }), rejectionCode: code, createdAt: row.created_at, updatedAt: timestamp };
    });
  }

  /** Bounded forward-migration drain evidence; this does not launch or reconcile runtime work. */
  recordReviewTreeMigrationDrainV2(legacySessionId: string, detail: JsonValue = { reason: "orchestration_migration" }): "recorded" | "already_recorded" {
    boundedTreeText(legacySessionId, "legacySessionId", 256);
    const id = randomUUID();
    const detailJson = canonicalizeJson(detail);
    if (Buffer.byteLength(detailJson, "utf8") > MAX_REVIEW_TREE_DIAGNOSTIC_BYTES_V2) throw new TypeError("migration drain detail is too large");
    return this.database.transaction(() => {
      const existing = this.database.sqlite.query<{ id: string }, [string]>("SELECT id FROM review_tree_migration_drain_v2 WHERE legacy_session_id = ?").get(legacySessionId);
      if (existing !== null && existing !== undefined) return "already_recorded";
      this.database.sqlite.query("INSERT INTO review_tree_migration_drain_v2 (id, legacy_session_id, observed_at, state, detail_json) VALUES (?, ?, ?, 'DRAINED', ?)").run(id, legacySessionId, now(), detailJson);
      return "recorded";
    });
  }

  listReviewTreeMigrationDrainV2(limit = 100): readonly { readonly legacySessionId: string; readonly state: "PENDING" | "DRAINED"; readonly observedAt: string; readonly detail: JsonValue }[] {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new TypeError("migration drain limit must be positive");
    const rows = this.database.sqlite.query<{ legacy_session_id: string; state: "PENDING" | "DRAINED"; observed_at: string; detail_json: string }, [number]>("SELECT legacy_session_id, state, observed_at, detail_json FROM review_tree_migration_drain_v2 ORDER BY observed_at, id LIMIT ?").all(Math.min(limit, 500));
    return rows.map((row) => ({ legacySessionId: row.legacy_session_id, state: row.state, observedAt: row.observed_at, detail: parsedDetail(row.detail_json) ?? { category: "invalid_detail" } }));
  }

  renewReviewAgentTreeLeaseV2(treeId: string, leaseToken: string, leaseEpoch: number, leaseMs = DEFAULT_LEASE_MS): ReviewAgentTreeV2 {
    return this.database.transaction(() => {
      this.reviewTreeLeaseV2(treeId, leaseToken, leaseEpoch);
      if (!Number.isSafeInteger(leaseMs) || leaseMs < 1) throw new TypeError("review tree lease must be positive");
      const timestamp = now();
      const changed = this.database.sqlite.query("UPDATE review_agent_trees_v2 SET lease_expires_at = ?, updated_at = ? WHERE id = ? AND lease_token = ? AND lease_epoch = ? AND state IN ('RUNNING','SYNTHESIS_READY','SYNTHESIZING')").run(leaseExpiry(leaseMs), timestamp, treeId, leaseToken, leaseEpoch);
      if (changed.changes !== 1) throw new Error("review tree lease renewal CAS failed");
      const updated = this.database.sqlite.query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE id = ?").get(treeId);
      if (updated === null || updated === undefined) throw new Error("review tree lease renewal did not persist");
      return mapReviewTreeV2(updated);
    });
  }

  reconnectReviewAgentTreeV2(treeId: string, leaseToken: string, leaseEpoch: number, leaseMs = DEFAULT_LEASE_MS): ReviewAgentTreeV2 {
    return this.database.transaction(() => {
      const tree = this.database.sqlite.query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE id = ?").get(treeId);
      if (tree === null || tree === undefined) throw new Error("review tree does not exist");
      if (!leaseToken || tree.lease_token !== leaseToken || tree.lease_epoch !== leaseEpoch) throw new Error("review tree lease is stale or foreign");
      if (tree.state !== "RUNNING" && tree.state !== "SYNTHESIS_READY" && tree.state !== "SYNTHESIZING") throw new Error("review tree is not live");
      if (!Number.isSafeInteger(leaseMs) || leaseMs < 1) throw new TypeError("review tree lease must be positive");
      const nextToken = randomUUID();
      const nextEpoch = tree.lease_epoch + 1;
      const timestamp = now();
      const activeAttempts = this.database.sqlite.query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM review_lane_attempts_v2 WHERE tree_id = ? AND state IN ('ALLOCATED','BOUND','RUNNING','TERMINAL')").get(treeId)?.count ?? 0;
      const changed = activeAttempts > 0
        ? this.database.sqlite.query("UPDATE review_agent_trees_v2 SET state = 'FAILED', failure_code = 'master_reconnect', lease_token = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ? AND lease_token = ? AND lease_epoch = ? AND state IN ('RUNNING','SYNTHESIS_READY','SYNTHESIZING')").run(timestamp, treeId, leaseToken, leaseEpoch)
        : this.database.sqlite.query("UPDATE review_agent_trees_v2 SET lease_token = ?, lease_epoch = ?, lease_expires_at = ?, updated_at = ? WHERE id = ? AND lease_token = ? AND lease_epoch = ?").run(nextToken, nextEpoch, leaseExpiry(leaseMs), timestamp, treeId, leaseToken, leaseEpoch);
      if (changed.changes !== 1) throw new Error("review tree reconnect CAS failed");
      this.closeAllLiveTreeAttemptsV2(treeId, "master_reconnect");
      this.database.sqlite.query("DELETE FROM review_tree_retry_permits_v2 WHERE tree_id = ? AND prior_attempt_id IN (SELECT id FROM review_lane_attempts_v2 WHERE tree_id = ? AND lease_epoch = ?)").run(treeId, treeId, leaseEpoch);
      this.clearReviewTreeAttemptBatchReceiptsV2(treeId);
      this.appendAudit(tree.repository_id, "review.tree.reconnected", treeId, { priorLeaseEpoch: leaseEpoch, ...(activeAttempts > 0 ? { failureCode: "master_reconnect", treeTerminal: true } : { leaseEpoch: nextEpoch }) });
      const updated = this.database.sqlite.query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE id = ?").get(treeId);
      if (updated === null || updated === undefined) throw new Error("review tree reconnect did not persist");
      return mapReviewTreeV2(updated);
    });
  }

  /** Atomically releases a v2 publication intent and terminalizes its FINALIZING tree. */
  releaseReviewTreePublicationIntentV2(treeId: string, publicationIntentId: string, failureCode = "publication_released"): boolean {
    boundedTreeText(publicationIntentId, "publicationIntentId", 256);
    boundedTreeText(failureCode, "failureCode", 128);
    return this.database.transaction(() => {
      const tree = this.database.sqlite.query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE id = ?").get(treeId);
      if (tree === null || tree === undefined || tree.publication_intent_id !== publicationIntentId || tree.accepted_synthesis_digest === null) return false;
      const intent = this.database.sqlite.query<{ id: string; tree_id: string; authority_digest: string; snapshot_digest: string; accepted_synthesis_digest: string; action_key: string; state: "PENDING" | "COMPLETED" | "RELEASED" }, [string, string]>("SELECT id, tree_id, authority_digest, snapshot_digest, accepted_synthesis_digest, action_key, state FROM review_tree_publication_intents_v2 WHERE id = ? AND tree_id = ?").get(publicationIntentId, treeId);
      if (intent === null || intent === undefined || intent.authority_digest !== tree.authority_digest || intent.snapshot_digest !== tree.snapshot_digest || intent.accepted_synthesis_digest !== tree.accepted_synthesis_digest || (intent.state !== "PENDING" && intent.state !== "RELEASED")) return false;
      if (tree.state === "COMPLETED") return false;
      if (tree.state === "FAILED" || tree.state === "CANCELLED") return intent.state === "RELEASED";
      if (tree.state !== "FINALIZING") return false;
      const timestamp = now();
      if (intent.state === "PENDING") {
        const released = this.database.sqlite.query("UPDATE review_tree_publication_intents_v2 SET state = 'RELEASED', updated_at = ? WHERE id = ? AND tree_id = ? AND state = 'PENDING' AND authority_digest = ? AND snapshot_digest = ? AND accepted_synthesis_digest = ?").run(timestamp, publicationIntentId, treeId, tree.authority_digest, tree.snapshot_digest, tree.accepted_synthesis_digest);
        if (released.changes !== 1) throw new Error("review publication intent release CAS failed");
      }
      this.database.sqlite.query("UPDATE action_reservations SET state = 'RELEASED', heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND action_key = ? AND state IN ('RESERVED','AMBIGUOUS')").run(tree.repository_id, tree.pull_request_number, tree.head_sha, intent.action_key);
      const terminalized = this.database.sqlite.query("UPDATE review_agent_trees_v2 SET state = 'FAILED', failure_code = ?, publication_intent_id = NULL, accepted_synthesis_digest = NULL, lease_token = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ? AND state = 'FINALIZING' AND publication_intent_id = ? AND accepted_synthesis_digest = ?").run(failureCode, timestamp, treeId, publicationIntentId, tree.accepted_synthesis_digest);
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
      const changed = this.database.sqlite.query("UPDATE review_agent_trees_v2 SET state = 'CANCELLED', failure_code = ?, lease_token = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ? AND state NOT IN ('COMPLETED','FAILED','CANCELLED') AND lease_token = ? AND lease_epoch = ?").run(failureCode, now(), input.treeId, input.leaseToken, input.leaseEpoch);
      if (changed.changes !== 1) return false;
      this.closeAllLiveTreeAttemptsV2(input.treeId, failureCode);
      this.appendAudit(tree.repository_id, "review.tree.cancelled", input.treeId, { failureCode });
      return true;
    });
  }

  completeReviewAgentTreeV2(treeId: string, publicationIntentId: string): boolean {
    boundedTreeText(publicationIntentId, "publicationIntentId", 256);
    return this.database.transaction(() => {
      const tree = this.database.sqlite.query<ReviewTreeRowV2, [string]>("SELECT * FROM review_agent_trees_v2 WHERE id = ?").get(treeId);
      if (tree === null || tree === undefined) return false;
      const intent = this.database.sqlite.query<{ id: string; tree_id: string; authority_digest: string; snapshot_digest: string; accepted_synthesis_digest: string; action_key: string; state: "PENDING" | "COMPLETED" | "RELEASED" }, [string, string]>("SELECT id, tree_id, authority_digest, snapshot_digest, accepted_synthesis_digest, action_key, state FROM review_tree_publication_intents_v2 WHERE id = ? AND tree_id = ?").get(publicationIntentId, treeId);
      if (intent === null || intent === undefined || tree.publication_intent_id !== publicationIntentId || tree.accepted_synthesis_digest === null || intent.authority_digest !== tree.authority_digest || intent.snapshot_digest !== tree.snapshot_digest || intent.accepted_synthesis_digest !== tree.accepted_synthesis_digest || (intent.state !== "PENDING" && intent.state !== "COMPLETED")) return false;
      if (tree.state === "COMPLETED") return intent.state === "COMPLETED";
      if (tree.state !== "FINALIZING") return false;
      const timestamp = now();
      if (intent.state === "PENDING") {
        const intentChanged = this.database.sqlite.query("UPDATE review_tree_publication_intents_v2 SET state = 'COMPLETED', updated_at = ? WHERE id = ? AND tree_id = ? AND state = 'PENDING' AND authority_digest = ? AND snapshot_digest = ? AND accepted_synthesis_digest = ?").run(timestamp, publicationIntentId, treeId, tree.authority_digest, tree.snapshot_digest, tree.accepted_synthesis_digest);
        if (intentChanged.changes !== 1) throw new Error("review publication intent completion CAS failed");
      }
      const action = this.database.sqlite.query<{ state: "RESERVED" | "AMBIGUOUS" | "COMPLETED" | "RELEASED" }, [string, number, string, string]>("SELECT state FROM action_reservations WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND action_key = ?").get(tree.repository_id, tree.pull_request_number, tree.head_sha, intent.action_key);
      if (action === null || action === undefined || (action.state !== "COMPLETED" && action.state !== "RESERVED" && action.state !== "AMBIGUOUS")) throw new Error("review tree completion has no live publication action");
      if (action.state !== "COMPLETED") {
        const actionChanged = this.database.sqlite.query("UPDATE action_reservations SET state = 'COMPLETED', completed_at = ?, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND action_key = ? AND state IN ('RESERVED','AMBIGUOUS')").run(timestamp, tree.repository_id, tree.pull_request_number, tree.head_sha, intent.action_key);
        if (actionChanged.changes !== 1) throw new Error("review tree publication action completion CAS failed");
      }
      const changed = this.database.sqlite.query("UPDATE review_agent_trees_v2 SET state = 'COMPLETED', lease_token = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ? AND state = 'FINALIZING' AND publication_intent_id = ? AND accepted_synthesis_digest = ?").run(timestamp, treeId, publicationIntentId, tree.accepted_synthesis_digest);
      if (changed.changes !== 1) throw new Error("review tree completion CAS failed");
      this.appendAudit(null, "review.tree.completed", treeId, { publicationIntentId });
      return true;
    });
  }

  appendAudit(repositoryId: string | null, eventType: string, subject: string, detail: JsonValue): void {
    this.database.sqlite.query("INSERT INTO audit_log (id, repository_id, event_type, subject, detail_json, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(randomUUID(), repositoryId, eventType, subject, canonicalizeJson(detail), now());
  }

  protected nextAttempt(jobId: string): number {
    const row = this.database.sqlite.query<{ next_attempt: number }, [string]>("SELECT COALESCE(MAX(attempt), 0) + 1 AS next_attempt FROM review_runs WHERE job_id = ?").get(jobId);
    return row?.next_attempt ?? 1;
  }
}
