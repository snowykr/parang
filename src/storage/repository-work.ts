import { randomUUID } from "node:crypto";
import { canonicalizeJson, sha256Hex, type JsonValue } from "../contracts/canonical.js";
import { DEFAULT_LEASE_MS, leaseExpiry, now } from "./lease.js";
import { RepositoryLifecycle } from "./repository-lifecycle.js";
import type { CiStatus, CompletedReviewObservation, CompletedReviewSnapshot, CompletedReviewState, ControllerRestartClassification, DashboardCard, DashboardQueuedCard, DashboardStatus, DismissMergedReviewOutcome, JobState, LaneExhaustionEvidence, LegacyPublicationStaleAction, LegacyPublicationStaleCandidate, LegacyPublicationStaleIntent, LegacyPublicationStaleLocalClassification, LegacyPublicationStaleMigrationOutcome, LegacyPublicationStaleRemoteDecision, PendingCiObservation, PublicationDescriptionIdentity, PublicationDescriptionIdentityInput, PublicationIntentState, ReviewCompletion, ReviewDescriptionProjection, ReviewDescriptionSnapshot, ReviewDescriptionSnapshotIdentity, ReviewDescriptionSnapshotInput, ReviewEvidenceEpoch, ReviewPublicationIntent, RestartableControllerJob, RetryableFailedJob, RetryReviewOutcome, ReviewIdentity, ReviewJob, ReviewRequestProjection, Verdict } from "./repository-types.js";
import { assertReviewCompletion, classifyLanesExhaustion, CONTROLLER_LANES_RESTART_BUDGET, descriptionIdentityIsCurrent, isControllerLanesExhaustedFailure, isLegacyControllerGenerationBudgetError, isRetryableReviewFailure, LEGACY_PUBLICATION_STALE_ERROR, makeDescriptionSnapshotKey, MAX_REVIEW_DESCRIPTION_PROJECTION_BYTES, publicationDescriptionIdentityIsCurrent, ReviewDescriptionSnapshotConflictError } from "./repository-types.js";
import { requiresPassedCi } from "../config/types.js";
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
/** Maximum number of failed lane generations considered by one recovery turn. */
export const CONTROLLER_LANES_RESTART_LIMIT = 25;
const CONTROLLER_RESTART_EVENT = "review.controller_lanes.restarted";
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
      ci !== undefined && sameHead(ci.head_sha, job.head_sha) && ci.running === 0 && (job.require_passed_ci === 0 || ci.status === "PASSED");
    const liveReviewRun = (job: DashboardCardJobRow): boolean =>
      job.state === "RUNNING" && job.claim_token !== null && job.lease_expires_at !== null && job.lease_expires_at > timestamp
      && this.database.sqlite.query<{ id: string }, [string]>("SELECT id FROM review_runs WHERE job_id = ? AND state = 'RUNNING' LIMIT 1").get(job.id) !== null;
    const liveClaim = (job: DashboardCardJobRow): boolean =>
      liveReviewRun(job)
      && this.database.sqlite.query<{ id: string }, [string]>("SELECT id FROM review_sessions WHERE job_id = ? AND state IN ('ADMITTED', 'SYNTHESIZING') LIMIT 1").get(job.id) !== null;
    const actionFields = (job: DashboardCardJobRow): Pick<DashboardCard, "jobId" | "priority" | "cancellable" | "retryable" | "restartable"> => ({
      jobId: job.id,
      priority: job.priority,
      cancellable: job.state === "QUEUED" || job.state === "RUNNING",
      ...(job.state === "FAILED" && job.publication_committed_at === null && isRetryableReviewFailure(job.error ?? undefined, job.completion_code ?? undefined) ? { retryable: true } : {}),
      ...(job.state === "FAILED" && job.publication_committed_at === null && this.controllerExhaustionRestartAdmissible(job.id, job.completion_code, job.error) ? { restartable: true } : {}),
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
      const currentJobs = exactJobs.filter((job) => (job.request_epoch === null || job.request_epoch === undefined || !isNewer(requestEpochOf(request), job.request_epoch)) && (isCurrentJob(job, ci) || (job.state === "QUEUED" && job.completion_code === "ci_running" && ci !== undefined && sameHead(ci.head_sha, request.head_sha))));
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
    return [...cards.values()].map((card) => {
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
      ...(row.state === "FAILED" && row.publication_committed_at === null && this.controllerExhaustionRestartAdmissible(row.id, row.completion_code, row.error) ? { restartable: true } : {}),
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

  /**
   * Reads one complete generation of bounded lane evidence.  Current sessions
   * owned by this failed job are authoritative; detached legacy sessions are
   * considered only when no current owner exists, and only one latest complete
   * generation is selected.  This prevents cross-generation lane synthesis.
   */
  protected controllerExhaustionEvidence(jobId: string): readonly LaneExhaustionEvidence[] {
    const job = this.database.sqlite.query<{
      repository_id: string;
      pull_request_number: number;
      head_sha: string;
      base_sha: string;
    }, [string]>("SELECT repository_id, pull_request_number, head_sha, base_sha FROM review_jobs WHERE id = ?").get(jobId);
    if (job === null || job === undefined) return [];
    const diagnosticFrom = (lane: string, terminalJson: string | null, error: string | null): LaneExhaustionEvidence | undefined => {
      const source = detailRecord(parsedDetail(terminalJson));
      const category = typeof source?.category === "string" ? source.category : undefined;
      const rawErrorStatus = source?.errorStatus;
      const errorStatus = typeof rawErrorStatus === "number" && Number.isSafeInteger(rawErrorStatus) ? rawErrorStatus : undefined;
      const legacySignature = typeof source?.legacySignature === "string" ? source.legacySignature : undefined;
      const rootError = typeof source?.rootError === "string" ? source.rootError : (typeof source?.error === "string" ? source.error : error ?? undefined);
      const rootCause = typeof source?.rootCause === "string" ? source.rootCause : undefined;
      const evidence = typeof source?.evidence === "string" ? source.evidence : undefined;
      const retryable = typeof source?.retryable === "boolean" ? source.retryable : undefined;
      if (category === undefined && errorStatus === undefined && legacySignature === undefined && rootError === undefined && rootCause === undefined && evidence === undefined && retryable === undefined) return undefined;
      return { lane, ...(category === undefined ? {} : { category }), ...(errorStatus === undefined ? {} : { errorStatus }), ...(legacySignature === undefined ? {} : { legacySignature }), ...(rootError === undefined ? {} : { rootError }), ...(rootCause === undefined ? {} : { rootCause }), ...(evidence === undefined ? {} : { evidence }), ...(retryable === undefined ? {} : { retryable }) };
    };
    const lanes = ["A1", "A2", "A3", "A4", "A5"] as const;
    const generationEvidence = (sessionId: string, generation: number): readonly LaneExhaustionEvidence[] | undefined => {
      const rows = this.database.sqlite.query<{ lane: string; attempt: number; terminal_json: string | null; error: string | null }, [string, number]>(
        "SELECT lane, attempt, terminal_json, error FROM review_lane_allocations WHERE session_id = ? AND generation = ? AND state = 'FAILED' ORDER BY lane, attempt DESC",
      ).all(sessionId, generation);
      const byLane = new Map<string, LaneExhaustionEvidence>();
      for (const row of rows) {
        if (byLane.has(row.lane)) continue;
        const diagnostic = diagnosticFrom(row.lane, row.terminal_json, row.error);
        if (diagnostic === undefined) return undefined;
        byLane.set(row.lane, diagnostic);
      }
      if (byLane.size !== lanes.length || lanes.some((lane) => !byLane.has(lane))) return undefined;
      return lanes.map((lane) => byLane.get(lane)!);
    };
    const ownedSessions = this.database.sqlite.query<{ id: string; generation: number }, [string, number, string, string, string]>(
      "SELECT id, generation FROM review_sessions WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND base_sha = ? AND job_id = ? ORDER BY generation DESC, updated_at DESC LIMIT 8",
    ).all(job.repository_id, job.pull_request_number, job.head_sha, job.base_sha, jobId);
    // A current owner is authoritative even when its diagnostics are partial;
    // never fall through to detached rows from an older generation.
    if (ownedSessions.length > 0) return generationEvidence(ownedSessions[0]!.id, ownedSessions[0]!.generation) ?? [];
    const detachedSessions = this.database.sqlite.query<{ id: string; generation: number }, [string, number, string, string]>(
      "SELECT id, generation FROM review_sessions WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND base_sha = ? AND job_id IS NULL ORDER BY generation DESC, updated_at DESC",
    ).all(job.repository_id, job.pull_request_number, job.head_sha, job.base_sha);
    for (const session of detachedSessions) {
      const evidence = generationEvidence(session.id, session.generation);
      if (evidence !== undefined) return evidence;
    }
    // Presence of detached generations without one complete generation is
    // authoritative evidence of a damaged/partial legacy epoch; do not merge
    // it with a review-run detail or another generation.
    if (detachedSessions.length > 0) return [];
    const run = this.database.sqlite.query<{ detail_json: string | null }, [string]>("SELECT detail_json FROM review_runs WHERE job_id = ? AND state = 'FAILED' ORDER BY attempt DESC LIMIT 1").get(jobId);
    const detail = detailRecord(parsedDetail(run?.detail_json));
    const candidates = detail?.laneDiagnostics ?? detail?.lanes;
    if (!Array.isArray(candidates)) return [];
    const fallback = candidates.flatMap((candidate, index): LaneExhaustionEvidence[] => {
      const source = detailRecord(candidate);
      if (source === undefined) return [];
      const lane = typeof source.lane === "string" ? source.lane : `lane-${index + 1}`;
      const category = typeof source.category === "string" ? source.category : undefined;
      const errorStatus = typeof source.errorStatus === "number" && Number.isSafeInteger(source.errorStatus) ? source.errorStatus : undefined;
      const legacySignature = typeof source.legacySignature === "string" ? source.legacySignature : undefined;
      const rootError = typeof source.rootError === "string" ? source.rootError : typeof source.output === "string" ? source.output : undefined;
      const rootCause = typeof source.rootCause === "string" ? source.rootCause : undefined;
      const evidence = typeof source.evidence === "string" ? source.evidence : undefined;
      const retryable = typeof source.retryable === "boolean" ? source.retryable : undefined;
      if (category === undefined && errorStatus === undefined && legacySignature === undefined && rootError === undefined && rootCause === undefined && evidence === undefined && retryable === undefined) return [];
      return [{ lane, ...(category === undefined ? {} : { category }), ...(errorStatus === undefined ? {} : { errorStatus }), ...(legacySignature === undefined ? {} : { legacySignature }), ...(rootError === undefined ? {} : { rootError }), ...(rootCause === undefined ? {} : { rootCause }), ...(evidence === undefined ? {} : { evidence }), ...(retryable === undefined ? {} : { retryable }) }];
    });
    const fallbackByLane = new Map(fallback.map((diagnostic) => [diagnostic.lane, diagnostic] as const));
    if (fallbackByLane.size !== lanes.length || lanes.some((lane) => !fallbackByLane.has(lane))) return [];
    return lanes.map((lane) => fallbackByLane.get(lane)!);
  }

  /** Shared server-side classification used by projection, API, and lifecycle. */
  controllerLanesExhaustionClassification(jobId: string): ControllerRestartClassification {
    return classifyLanesExhaustion(this.controllerExhaustionEvidence(jobId));
  }

  /** Derives one stable restart epoch from the validated exact-head snapshot. */
  getControllerRestartEvidenceEpoch(jobId: string, snapshotId: string, baseSha: string): string {
    const job = this.database.sqlite.query<{ repository_id: string; pull_request_number: number; head_sha: string; review_config_id: string; policy_digest: string | null; observed_description_digest: string | null; projection_digest: string | null }, [string]>(
      "SELECT repository_id, pull_request_number, head_sha, review_config_id, policy_digest, observed_description_digest, projection_digest FROM review_jobs WHERE id = ?",
    ).get(jobId);
    const snapshot = this.database.sqlite.query<{ authorization_fingerprint: string | null; status: CiStatus; running: number }, [string]>(
      "SELECT authorization_fingerprint, status, running FROM ci_snapshots WHERE id = ?",
    ).get(snapshotId);
    if (!job || !snapshot) return snapshotId;
    const request = this.database.sqlite.query<{ request_epoch: string | null; requested_at: string | null; observed_at: string }, [string, number, string]>(
      "SELECT request_epoch, requested_at, observed_at FROM review_requests WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND cleared_at IS NULL",
    ).get(job.repository_id, job.pull_request_number, job.head_sha);
    const requestEpoch = request?.request_epoch ?? request?.requested_at ?? request?.observed_at;
    const fingerprint = snapshot.authorization_fingerprint ?? ciFingerprint(job.head_sha, snapshot.status, snapshot.running === 1);
    return this.getReviewEvidenceEpoch(job.repository_id, job.pull_request_number, job.head_sha, {
      baseSha,
      reviewConfigId: job.review_config_id,
      ...(job.policy_digest === null ? {} : { policyDigest: job.policy_digest }),
      ...(requestEpoch === undefined || requestEpoch === null ? {} : { requestEpoch }),
      ciFingerprint: fingerprint,
      ...(job.observed_description_digest === null ? {} : { observedDescriptionDigest: job.observed_description_digest }),
      ...(job.projection_digest === null ? {} : { projectionDigest: job.projection_digest }),
    }, snapshotId).digest;
  }

  private controllerExhaustionRestartAdmissible(jobId: string, completionCode: string | null, error: string | null): boolean {
    if (!isControllerLanesExhaustedFailure(error ?? undefined, completionCode ?? undefined)) return false;
    const identity = this.database.sqlite.query<{ repository_id: string; pull_request_number: number; head_sha: string }, [string]>(
      "SELECT repository_id, pull_request_number, head_sha FROM review_jobs WHERE id = ?",
    ).get(jobId);
    if (!identity) return false;
    const boundary = this.database.sqlite.query<{ id: string }, [string, string, number, string, string, string, number, string]>(`SELECT id FROM review_publication_intents WHERE (job_id = ? OR (job_id IS NULL AND repository_id = ? AND pull_request_number = ? AND head_sha = ?)) AND state IN ('PENDING', 'DEFERRED', 'AMBIGUOUS', 'RECONCILING')
      UNION ALL
      SELECT id FROM action_reservations WHERE (job_id = ? OR (job_id IS NULL AND repository_id = ? AND pull_request_number = ? AND head_sha = ?)) AND state IN ('RESERVED', 'AMBIGUOUS', 'COMPLETED') LIMIT 1`).get(jobId, identity.repository_id, identity.pull_request_number, identity.head_sha, jobId, identity.repository_id, identity.pull_request_number, identity.head_sha);
    if (boundary !== null && boundary !== undefined) return false;
    const restartCount = this.database.sqlite.query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM audit_log WHERE event_type = 'review.controller_lanes.restarted' AND subject = ?").get(jobId)?.count ?? 0;
    if (restartCount >= CONTROLLER_LANES_RESTART_BUDGET) return false;
    return this.controllerLanesExhaustionClassification(jobId).kind === "restartable";
  }

  /** Returns bounded, classified failed controller-lane jobs eligible for automatic recovery. */
  listRestartableExhaustedControllerJobs(limit = CONTROLLER_LANES_RESTART_LIMIT): readonly RestartableControllerJob[] {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new TypeError("controller restart job limit must be a positive safe integer");
    const rows = this.database.sqlite.query<{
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
    }, [number]>(`SELECT id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, priority, error, completion_code, evidence_epoch, request_epoch, ci_fingerprint, policy_digest, observed_description_digest, projection_digest, publication_committed_at
      FROM review_jobs
      WHERE state = 'FAILED' AND publication_committed_at IS NULL
        AND (completion_code = 'controller_lanes_exhausted' OR lower(COALESCE(error, '')) LIKE '%lanes%exhausted%' OR lower(COALESCE(error, '')) LIKE '%lane context%json%')
        AND NOT EXISTS (SELECT 1 FROM review_publication_intents WHERE review_publication_intents.repository_id = review_jobs.repository_id AND review_publication_intents.pull_request_number = review_jobs.pull_request_number AND review_publication_intents.head_sha = review_jobs.head_sha AND review_publication_intents.state IN ('PENDING', 'DEFERRED', 'AMBIGUOUS', 'RECONCILING'))
        AND NOT EXISTS (SELECT 1 FROM action_reservations WHERE action_reservations.repository_id = review_jobs.repository_id AND action_reservations.pull_request_number = review_jobs.pull_request_number AND action_reservations.head_sha = review_jobs.head_sha AND action_reservations.state IN ('RESERVED', 'AMBIGUOUS', 'COMPLETED'))
      ORDER BY finished_at, rowid, id LIMIT ?`).all(Math.min(limit, CONTROLLER_LANES_RESTART_LIMIT));
    const result: RestartableControllerJob[] = [];
    for (const row of rows) {
      const classification = this.controllerLanesExhaustionClassification(row.id);
      if (classification.kind !== "restartable") continue;
      const audit = this.database.sqlite.query<{ count: number; last_created_at: string | null }, [string, string]>(`SELECT COUNT(*) AS count, MAX(created_at) AS last_created_at FROM audit_log WHERE event_type = ? AND subject = ?`).get(CONTROLLER_RESTART_EVENT, row.id);
      const restartCount = audit?.count ?? 0;
      if (restartCount >= CONTROLLER_LANES_RESTART_BUDGET) continue;
      const lastRestartedAt = audit?.last_created_at ?? undefined;
      if (lastRestartedAt !== undefined) {
        const elapsed = Date.now() - Date.parse(lastRestartedAt);
        const backoffMs = Math.min(15 * 60 * 1_000, 60 * 1_000 * 2 ** Math.max(0, restartCount - 1));
        if (Number.isFinite(elapsed) && elapsed < backoffMs) continue;
      }
      result.push({ ...this.retryableFailedJobFromRow(row), classification, restartCount, ...(lastRestartedAt === undefined ? {} : { lastRestartedAt }), ...(row.evidence_epoch === null ? {} : { evidenceEpoch: row.evidence_epoch }) });
    }
    return result;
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

  /** Idempotence probe for a manual/automatic restart submitted after requeue. */
  controllerRestartAlreadyApplied(jobId: string): boolean {
    const row = this.database.sqlite.query<{ id: string }, [string]>(
      "SELECT id FROM audit_log WHERE event_type = 'review.controller_lanes.restarted' AND subject = ? LIMIT 1",
    ).get(jobId);
    return row !== null && row !== undefined;
  }

  /** Returns a bounded set of failed jobs carrying the pre-fix budget error. */
  listLegacyControllerBudgetJobs(limit = 50): readonly RetryableFailedJob[] {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new TypeError("legacy recovery job limit must be a positive safe integer");
    const rows = this.database.sqlite.query<{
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
    }, [number]>("SELECT id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, priority, error, completion_code, evidence_epoch, request_epoch, ci_fingerprint, policy_digest, observed_description_digest, projection_digest, publication_committed_at FROM review_jobs WHERE state = 'FAILED' AND publication_committed_at IS NULL AND error LIKE '%bounded controller generation restart budget%' ORDER BY finished_at, rowid LIMIT ?").all(limit);
    return rows.filter((row) => isLegacyControllerGenerationBudgetError(row.error ?? undefined)).map((row) => ({
      id: row.id,
      repositoryId: row.repository_id,
      pullRequestNumber: row.pull_request_number,
      headSha: row.head_sha,
      baseSha: row.base_sha,
      reviewConfigId: row.review_config_id,
      priority: row.priority,
      ...(row.error === null ? {} : { error: row.error }),
      ...(row.completion_code === null ? {} : { completionCode: row.completion_code }),
      ...(row.evidence_epoch === null ? {} : { evidenceEpoch: row.evidence_epoch }),
      ...(row.request_epoch === null ? {} : { requestEpoch: row.request_epoch }),
      ...(row.ci_fingerprint === null ? {} : { ciFingerprint: row.ci_fingerprint }),
      ...(row.policy_digest === null ? {} : { policyDigest: row.policy_digest }),
      ...(row.observed_description_digest === null ? {} : { observedDescriptionDigest: row.observed_description_digest.toLowerCase() }),
      ...(row.projection_digest === null ? {} : { projectionDigest: row.projection_digest.toLowerCase() }),
      publicationCommittedAt: row.publication_committed_at !== null,
    }));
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
      if (running) {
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
  protected nextAttempt(jobId: string): number {
    const row = this.database.sqlite.query<{ next_attempt: number }, [string]>("SELECT COALESCE(MAX(attempt), 0) + 1 AS next_attempt FROM review_runs WHERE job_id = ?").get(jobId);
    return row?.next_attempt ?? 1;
  }
}
