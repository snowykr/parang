import { randomUUID } from "node:crypto";
import { canonicalizeJson, type JsonValue } from "../contracts/canonical.js";
import { requiresPassedCi } from "../config/types.js";
import { DEFAULT_LEASE_MS, leaseExpiry, now } from "./lease.js";
import { RepositoryWork } from "./repository-work.js";
import { CONTROLLER_LANES_RESTART_BUDGET, descriptionIdentityIsCurrent, isControllerLanesExhaustedFailure, isLegacyControllerGenerationBudgetError, makeDescriptionSnapshotKey, publicationDescriptionIdentityIsCurrent, type ActionReservation, type AmbiguousActionReservation, type ControllerRestartRequest, type LaneAllocation, type LaneAllocationRequest, type LaneResumeOutcome, type LaneResumeRequest, type LaneRetryPermit, type LegacyControllerBudgetRecoveryRequest, type LegacyControllerRecoveryOutcome, type LegacyControllerRecoveryRequest, type OutboxMessage, type PublicationDescriptionIdentity, type PublicationDescriptionIdentityInput, type PublicationReconciliationAction, type PublicationIntentState, type ReviewGeneration, type ReviewLaneState, type RetryReviewOutcome, type StartupReconciliation } from "./repository-types.js";

const REVIEW_LANES = new Set(["A1", "A2", "A3", "A4", "A5"]);
const DASHBOARD_SESSION_LIMIT = 200;
const LANE_DIAGNOSTIC_BYTES = 8_192;

type PublicationDescriptionIdentityOptionalFields = {
  readonly observedDescriptionDigest?: string | undefined;
  readonly projectionDigest?: string | undefined;
  readonly descriptionSnapshotKey?: string | undefined;
  /** Short input alias; durable rows always expose descriptionSnapshotKey. */
  readonly snapshotKey?: string | undefined;
};

function normalizedPublicationDescriptionIdentity(
  input: PublicationDescriptionIdentityOptionalFields | undefined,
  location: { readonly repositoryId: string; readonly pullRequestNumber: number; readonly headSha: string; readonly baseSha?: string },
): PublicationDescriptionIdentity | undefined {
  if (input === undefined) return undefined;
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
  if (snapshotKey.length === 0) throw new TypeError("publication description snapshot key is required");
  if (location.baseSha !== undefined && snapshotKey !== makeDescriptionSnapshotKey({ ...location, baseSha: location.baseSha, observedDescriptionDigest })) throw new TypeError("publication description snapshot key does not match its exact-head identity");
  return { observedDescriptionDigest, projectionDigest, descriptionSnapshotKey: snapshotKey };
}

function boundedLaneError(value: string): string {
  return value.length > 1_000 ? value.slice(0, 1_000) : value;
}

function boundedLaneDetail(detail: JsonValue): JsonValue {
  const encoded = canonicalizeJson(detail);
  if (Buffer.byteLength(encoded) <= LANE_DIAGNOSTIC_BYTES) return detail;
  return { category: "bounded_diagnostic", detail: encoded.slice(0, LANE_DIAGNOSTIC_BYTES - 96) };
}

function parseStoredJson(value: string | null): JsonValue | undefined {
  if (value === null) return undefined;
  try {
    const parsed = JSON.parse(value) as unknown;
    if (parsed === null || typeof parsed === "boolean" || typeof parsed === "number" || typeof parsed === "string" || Array.isArray(parsed) || typeof parsed === "object") return parsed as JsonValue;
  } catch {
    // A malformed historical terminal payload must not prevent bounded status
    // or retry recovery from proceeding.
  }
  return undefined;
}

function isPublicationReconciliationQuarantined(value: string | null): boolean {
  const parsed = parseStoredJson(value);
  return parsed !== undefined && parsed !== null && !Array.isArray(parsed) && typeof parsed === "object"
    && (parsed as Readonly<Record<string, JsonValue>>).reconciliation === "quarantined";
}

function laneDiagnosticProjection(state: string, terminalJson: string | null, error: string | null): JsonValue | undefined {
  if (state !== "FAILED") return undefined;
  const parsed = parseStoredJson(terminalJson);
  const source = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : undefined;
  const projection: Record<string, JsonValue> = {};
  for (const key of ["category", "stopReason", "lastEventType", "rootError", "rootCause", "evidence"]) {
    const value = source?.[key];
    if (typeof value === "string" && value.length > 0) projection[key] = value.slice(0, key === "rootCause" || key === "evidence" ? 768 : key === "rootError" ? 512 : 128);
  }
  if (typeof source?.retryable === "boolean") projection.retryable = source.retryable;
  if (typeof error === "string" && error.length > 0 && projection.error === undefined) projection.error = boundedLaneError(error);
  return Object.keys(projection).length === 0 ? undefined : boundedLaneDetail(projection);
}

export class Repositories extends RepositoryWork {
  /** Reserves a generation/session identity before touching the workspace filesystem.
   * A retry for the same running job reuses its existing non-terminal reservation;
   * it must not allocate another generation or bind a second session to the job.
   */
  reserveControllerGeneration(identity: Omit<ReviewGeneration, "generation"> & { readonly sessionId: string }): { readonly generation: number; readonly taskId: string; readonly sessionId: string } {
    if (!identity.sessionId) throw new TypeError("controller session identity is required");
    return this.database.transaction(() => {
      const timestamp = now();
      if (identity.jobId !== undefined) {
        const job = this.database.sqlite.query<{
          repository_id: string;
          pull_request_number: number;
          head_sha: string;
          base_sha: string;
          state: string;
        }, [string]>("SELECT repository_id, pull_request_number, head_sha, base_sha, state FROM review_jobs WHERE id = ?").get(identity.jobId);
        if (!job || job.state !== "RUNNING" || job.repository_id !== identity.repositoryId || job.pull_request_number !== identity.pullRequestNumber || job.head_sha !== identity.headSha || job.base_sha !== identity.baseSha) {
          throw new Error(`Review job ${identity.jobId} is not running for this controller generation`);
        }
        // Terminal rows retain job_id for historical linkage. Release that
        // linkage before reserving a fresh generation; non-terminal rows are
        // authoritative and are returned below for idempotent retry.
        this.database.sqlite.query("UPDATE review_sessions SET job_id = NULL WHERE job_id = ? AND state IN ('SUCCEEDED', 'FAILED', 'CANCELLED')").run(identity.jobId);
        const existing = this.database.sqlite.query<{
          id: string;
          generation: number;
          task_id: string | null;
          repository_id: string;
          pull_request_number: number;
          head_sha: string;
          base_sha: string;
          preset_id: string;
          state: string;
        }, [string]>(
          "SELECT id, generation, task_id, repository_id, pull_request_number, head_sha, base_sha, preset_id, state FROM review_sessions WHERE job_id = ? AND state IN ('ADMITTED', 'SYNTHESIZING') ORDER BY generation DESC LIMIT 1",
        ).get(identity.jobId);
        if (existing) {
          if (existing.repository_id !== identity.repositoryId || existing.pull_request_number !== identity.pullRequestNumber || existing.head_sha !== identity.headSha || existing.base_sha !== identity.baseSha || existing.preset_id !== identity.presetId) {
            throw new Error(`Review job ${identity.jobId} is already bound to another controller generation`);
          }
          if (existing.task_id === null) throw new Error(`Review job ${identity.jobId} has an admitted controller session without a task binding`);
          return { generation: existing.generation, taskId: existing.task_id, sessionId: existing.id };
        }
      }
      const row = this.database.sqlite.query<{ generation: number }, [string, number, string, string, string]>(
        "SELECT COALESCE(MAX(generation), 0) AS generation FROM review_sessions WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND base_sha = ? AND preset_id = ?",
      ).get(identity.repositoryId, identity.pullRequestNumber, identity.headSha, identity.baseSha, identity.presetId);
      const generation = (row?.generation ?? 0) + 1;
      const taskId = `${identity.jobId ?? identity.sessionId}:g${generation}`;
      this.database.sqlite.query(
        "INSERT INTO review_sessions (id, repository_id, pull_request_number, head_sha, base_sha, preset_id, generation, task_id, job_id, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ADMITTED', ?, ?)",
      ).run(identity.sessionId, identity.repositoryId, identity.pullRequestNumber, identity.headSha, identity.baseSha, identity.presetId, generation, taskId, identity.jobId ?? null, timestamp, timestamp);
      return { generation, taskId, sessionId: identity.sessionId };
    });
  }

  /**
   * Repairs pre-resume generations which were left ADMITTED around a canceled
   * session or bound to a different exact-head snapshot.  The old generation
   * is closed and detached before one fresh generation is inserted, so a
   * queued job cannot spin forever on the same durable mismatch.
   */
  recoverLegacyControllerGeneration(request: LegacyControllerRecoveryRequest): LegacyControllerRecoveryOutcome {
    return this.database.transaction(() => {
      const maxRestarts = request.maxRestarts ?? 3;
      if (!Number.isSafeInteger(maxRestarts) || maxRestarts < 1 || !request.jobId || !request.sessionId || !/^[a-f0-9]{64}$/i.test(request.snapshotDigest)) {
        return { kind: "rejected", reason: "legacy recovery requires bounded job/session/snapshot authority", restartCount: 0 };
      }
      const timestamp = now();
      const job = this.database.sqlite.query<{
        state: string; lease_expires_at: string | null; repository_id: string; pull_request_number: number; head_sha: string; base_sha: string;
      }, [string]>("SELECT state, lease_expires_at, repository_id, pull_request_number, head_sha, base_sha FROM review_jobs WHERE id = ?").get(request.jobId);
      if (!job || job.state !== "RUNNING" || !job.lease_expires_at || job.lease_expires_at <= timestamp || job.repository_id !== request.repositoryId || job.pull_request_number !== request.pullRequestNumber || job.head_sha !== request.headSha || job.base_sha !== request.baseSha) {
        return { kind: "rejected", reason: "legacy recovery requires a live exact-head review claim", restartCount: 0 };
      }
      const session = this.database.sqlite.query<{
        id: string; generation: number; task_id: string | null; state: string; job_id: string | null; snapshot_digest: string | null;
        lane_mismatch_count: number; lane_count: number;
        repository_id: string; pull_request_number: number; head_sha: string; base_sha: string; preset_id: string;
      }, [string, string]>(
        "SELECT id, generation, task_id, state, job_id, repository_id, pull_request_number, head_sha, base_sha, preset_id, (SELECT snapshot_digest FROM review_lane_allocations WHERE session_id = review_sessions.id AND generation = review_sessions.generation ORDER BY attempt DESC LIMIT 1) AS snapshot_digest, (SELECT COUNT(*) FROM review_lane_allocations WHERE session_id = review_sessions.id AND generation = review_sessions.generation AND snapshot_digest <> ?) AS lane_mismatch_count, (SELECT COUNT(*) FROM review_lane_allocations WHERE session_id = review_sessions.id AND generation = review_sessions.generation) AS lane_count FROM review_sessions WHERE id = ?",
      ).get(request.snapshotDigest, request.sessionId);
      if (!session || session.task_id === null || session.generation !== request.generation || session.repository_id !== request.repositoryId || session.pull_request_number !== request.pullRequestNumber || session.head_sha !== request.headSha || session.base_sha !== request.baseSha || session.preset_id !== request.presetId) {
        return { kind: "rejected", reason: "legacy session is absent, foreign, or no longer owned by the review job", restartCount: 0 };
      }
      if (session.job_id !== null && session.job_id !== request.jobId) {
        return { kind: "rejected", reason: "legacy session is actively owned by another review job", restartCount: 0 };
      }
      const unowned = session.job_id !== request.jobId;
      const terminal = session.state === "CANCELLED" || session.state === "FAILED" || session.state === "SUCCEEDED";
      // A terminal session with completed lane allocations is a normal prior
      // controller attempt, not a legacy recovery candidate. Terminal rows
      // without lanes are the pre-admission legacy shape and remain bounded by
      // the explicit recovery budget.
      const preAdmissionTerminal = terminal && session.lane_count === 0;
      const mismatch = unowned || preAdmissionTerminal || session.lane_mismatch_count > 0;
      if (!mismatch) return { kind: "valid" };
      const count = this.database.sqlite.query<{ count: number }, [string]>(
        "SELECT COUNT(*) AS count FROM audit_log WHERE event_type = 'review.generation.restarted' AND subject = ?",
      ).get(request.jobId)?.count ?? 0;
      const alreadyRecovered = this.database.sqlite.query<{ count: number }, [string, string]>(
        "SELECT COUNT(*) AS count FROM audit_log WHERE event_type = 'review.generation.restarted' AND subject = ? AND detail_json LIKE '%' || ? || '%'",
      ).get(request.jobId, session.id)?.count ?? 0;
      if (alreadyRecovered > 0) return { kind: "rejected", reason: "legacy controller generation was already recovered", restartCount: count };
      if (count >= maxRestarts) return { kind: "rejected", reason: "legacy controller restart budget exhausted", restartCount: count };
      const reason = unowned ? "legacy controller session is unowned" : preAdmissionTerminal ? "legacy pre-admission controller session is terminal" : "legacy lane snapshot digest mismatch";
      const terminalJson = canonicalizeJson({ category: "legacy_generation_recovered", reason, replacementSnapshotDigest: request.snapshotDigest, observedAt: timestamp });
      this.database.sqlite.query(
        "UPDATE review_lane_allocations SET state = CASE WHEN state IN ('SUCCEEDED', 'FAILED', 'CANCELLED') THEN state ELSE 'FAILED' END, terminal_json = CASE WHEN state IN ('SUCCEEDED', 'FAILED', 'CANCELLED') AND terminal_json IS NOT NULL THEN terminal_json ELSE ? END, error = CASE WHEN state IN ('SUCCEEDED', 'FAILED', 'CANCELLED') AND error IS NOT NULL THEN error ELSE ? END, lease_token = NULL, lease_expires_at = NULL, updated_at = ?, finished_at = CASE WHEN finished_at IS NULL THEN ? ELSE finished_at END WHERE session_id = ? AND generation = ?",
      ).run(terminalJson, reason, timestamp, timestamp, session.id, session.generation);
      this.database.sqlite.query(
        "UPDATE review_sessions SET state = CASE WHEN state IN ('ADMITTED', 'SYNTHESIZING') THEN 'FAILED' ELSE state END, cancellation_reason = COALESCE(cancellation_reason, ?), job_id = NULL, updated_at = ?, finished_at = CASE WHEN finished_at IS NULL THEN ? ELSE finished_at END WHERE id = ? AND generation = ?",
      ).run(reason, timestamp, timestamp, session.id, session.generation);
      const row = this.database.sqlite.query<{ generation: number }, [string, number, string, string, string]>(
        "SELECT COALESCE(MAX(generation), 0) AS generation FROM review_sessions WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND base_sha = ? AND preset_id = ?",
      ).get(request.repositoryId, request.pullRequestNumber, request.headSha, request.baseSha, request.presetId);
      const generation = (row?.generation ?? request.generation) + 1;
      const sessionId = randomUUID();
      const taskId = `${request.jobId}:g${generation}`;
      this.database.sqlite.query(
        "INSERT INTO review_sessions (id, repository_id, pull_request_number, head_sha, base_sha, preset_id, generation, task_id, job_id, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ADMITTED', ?, ?)",
      ).run(sessionId, request.repositoryId, request.pullRequestNumber, request.headSha, request.baseSha, request.presetId, generation, taskId, request.jobId, timestamp, timestamp);
      this.appendAudit(request.repositoryId, "review.generation.restarted", request.jobId, { oldSessionId: session.id, oldGeneration: session.generation, newSessionId: sessionId, newGeneration: generation, reason, restartCount: count + 1 });
      return { kind: "restarted", generation, sessionId, taskId, restartCount: count + 1 };
    });
  }

  /**
   * Migrates a failed job produced by the pre-classification generation-budget
   * guard.  GitHub/request/policy/CI evidence is validated by the runtime
   * before this method is called; this transaction only applies that evidence
   * to the exact failed job and records an idempotency key for the epoch.
   */
  recoverLegacyControllerBudgetJob(request: LegacyControllerBudgetRecoveryRequest): RetryReviewOutcome;
  recoverLegacyControllerBudgetJob(jobId: string, ciSnapshotId: string, priority: number, baseSha: string, evidenceEpoch: string): RetryReviewOutcome;
  recoverLegacyControllerBudgetJob(jobIdOrRequest: string | LegacyControllerBudgetRecoveryRequest, ciSnapshotId?: string, priority?: number, baseSha?: string, evidenceEpoch?: string): RetryReviewOutcome {
    const request = typeof jobIdOrRequest === "string"
      ? { jobId: jobIdOrRequest, ciSnapshotId: ciSnapshotId ?? "", priority: priority ?? Number.NaN, baseSha: baseSha ?? "", evidenceEpoch: evidenceEpoch ?? "" }
      : jobIdOrRequest;
    const { jobId, ciSnapshotId: snapshotId, priority: requestedPriority, baseSha: requestedBaseSha, evidenceEpoch: epoch } = request;
    if (!jobId || !snapshotId || !epoch || !Number.isSafeInteger(requestedPriority) || requestedPriority < -100 || requestedPriority > 100) throw new TypeError("legacy recovery requires a bounded job, snapshot, epoch and priority");
    return this.database.transaction(() => {
      const reconciliationKey = `review.legacy_controller_budget_recovered:${jobId}:${epoch}`;
      const prior = this.database.sqlite.query<{ id: string }, [string]>("SELECT id FROM audit_log WHERE reconciliation_key = ?").get(reconciliationKey);
      if (prior) return "legacy_recovery_already_applied";
      const current = this.database.sqlite.query<{
        repository_id: string;
        pull_request_number: number;
        head_sha: string;
        base_sha: string;
        review_config_id: string;
        state: string;
        error: string | null;
        publication_committed_at: string | null;
      }, [string]>("SELECT repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, error, publication_committed_at FROM review_jobs WHERE id = ?").get(jobId);
      if (!current) return "not_found";
      if (current.publication_committed_at !== null) return "blocked_publication_committed";
      if (current.state !== "FAILED") return "terminal";
      if (!isLegacyControllerGenerationBudgetError(current.error ?? undefined)) return "blocked_legacy_budget";
      if (current.base_sha !== requestedBaseSha) return "blocked_stale";
      const snapshot = this.database.sqlite.query<{ repository_id: string; pull_request_number: number; head_sha: string; running: number }, [string]>(
        "SELECT repository_id, pull_request_number, head_sha, running FROM ci_snapshots WHERE id = ?",
      ).get(snapshotId);
      if (!snapshot || snapshot.repository_id !== current.repository_id || snapshot.pull_request_number !== current.pull_request_number || snapshot.head_sha.toLowerCase() !== current.head_sha.toLowerCase() || snapshot.running !== 0) return "blocked_stale";
      const conflicting = this.database.sqlite.query<{ id: string }, [string, number, string]>("SELECT id FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND id != ? AND state IN ('QUEUED', 'RUNNING') LIMIT 1").get(current.repository_id, current.pull_request_number, jobId);
      if (conflicting !== null && conflicting !== undefined) {
        this.auditLiveConstraintOutcome(current.repository_id, current.pull_request_number, "legacy_recovery_blocked_live_job", jobId, conflicting.id);
        return "blocked_stale";
      }

      const timestamp = now();
      const obsoleteSessions = this.database.sqlite.query<{
        id: string;
        generation: number;
        state: string;
        job_id: string | null;
      }, [string, number, string, string]>(
        "SELECT id, generation, state, job_id FROM review_sessions WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND base_sha = ?",
      ).all(current.repository_id, current.pull_request_number, current.head_sha, current.base_sha);
      const obsoleteSessionIds = obsoleteSessions.filter((session) => session.job_id === null || session.job_id === jobId).map((session) => session.id);
      for (const session of obsoleteSessions) {
        if (!obsoleteSessionIds.includes(session.id)) continue;
        this.database.sqlite.query(
          "UPDATE review_lane_allocations SET state = CASE WHEN state IN ('ALLOCATED', 'RUNNING') THEN 'FAILED' ELSE state END, error = CASE WHEN state IN ('ALLOCATED', 'RUNNING') THEN 'legacy controller generation migrated' ELSE error END, lease_token = NULL, lease_expires_at = NULL, updated_at = ?, finished_at = CASE WHEN finished_at IS NULL THEN ? ELSE finished_at END WHERE session_id = ? AND generation = ?",
        ).run(timestamp, timestamp, session.id, session.generation);
        this.database.sqlite.query(
          "UPDATE review_sessions SET state = CASE WHEN state IN ('ADMITTED', 'SYNTHESIZING') THEN 'FAILED' ELSE state END, cancellation_reason = COALESCE(cancellation_reason, 'legacy controller generation migrated'), job_id = NULL, updated_at = ?, finished_at = CASE WHEN finished_at IS NULL THEN ? ELSE finished_at END WHERE id = ? AND generation = ?",
        ).run(timestamp, timestamp, session.id, session.generation);
      }
      const updated = this.database.sqlite.query(
        "UPDATE review_jobs SET state = 'QUEUED', priority = ?, base_sha = ?, requested_at = ?, started_at = NULL, finished_at = NULL, error = NULL, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL, ci_snapshot_id = ? WHERE id = ? AND state = 'FAILED' AND publication_committed_at IS NULL",
      ).run(requestedPriority, requestedBaseSha, timestamp, snapshotId, jobId);
      if (updated.changes !== 1) return "terminal";
      // The legacy guard consumed the ordinary review-run retry attempts while
      // no controller generation was admitted.  Preserve those failures in
      // audit_log but start the migrated job at a fresh normal attempt.
      this.database.sqlite.query("DELETE FROM review_runs WHERE job_id = ?").run(jobId);
      const detail = canonicalizeJson({
        jobId,
        evidenceEpoch: epoch,
        ciSnapshotId: snapshotId,
        oldError: current.error,
        detachedSessionIds: obsoleteSessionIds,
        migratedAt: timestamp,
      });
      this.database.sqlite.query(
        "INSERT INTO audit_log (id, repository_id, event_type, subject, detail_json, created_at, reconciliation_key) VALUES (?, ?, 'review.legacy_controller_budget.recovered', ?, ?, ?, ?)",
      ).run(randomUUID(), current.repository_id, jobId, detail, timestamp, reconciliationKey);
      return "legacy_recovered";
    });
  }

  /**
   * Atomically restarts an exhausted controller generation after the runtime
   * has revalidated exact head, request, CI, and policy evidence.  The durable
   * classifier is recomputed here so callers cannot smuggle a broader retry
   * authority across the transaction boundary.
   */
  restartExhaustedControllerJob(request: ControllerRestartRequest): RetryReviewOutcome {
    const { jobId, ciSnapshotId: snapshotId, priority, baseSha: requestedBaseSha, evidenceEpoch: epoch } = request;
    if (!jobId || !snapshotId || !epoch || !Number.isSafeInteger(priority) || priority < -100 || priority > 100) throw new TypeError("controller restart requires a bounded job, snapshot, epoch and priority");
    return this.database.transaction(() => {
      const reconciliationKey = `review.controller_lanes.restart:${jobId}:${epoch}`;
      const prior = this.database.sqlite.query<{ id: string }, [string]>("SELECT id FROM audit_log WHERE reconciliation_key = ?").get(reconciliationKey);
      if (prior) return "restart_already_applied";
      const current = this.database.sqlite.query<{
        repository_id: string;
        pull_request_number: number;
        head_sha: string;
        base_sha: string;
        review_config_id: string;
        policy_digest: string | null;
        state: string;
        error: string | null;
        completion_code: string | null;
        publication_committed_at: string | null;
        observed_description_digest: string | null; projection_digest: string | null;
      }, [string]>("SELECT repository_id, pull_request_number, head_sha, base_sha, review_config_id, policy_digest, state, error, completion_code, publication_committed_at, observed_description_digest, projection_digest FROM review_jobs WHERE id = ?").get(jobId);
      if (!current) return "not_found";
      if (current.publication_committed_at !== null) return "blocked_publication_committed";
      if (current.state !== "FAILED") return "terminal";
      if (!isControllerLanesExhaustedFailure(current.error ?? undefined, current.completion_code ?? undefined)) return "restart_rejected_unclassified";
      const repository = this.getEnabledRepository(current.repository_id);
      if (!repository || repository.reviewConfigId !== current.review_config_id) return "blocked_stale";
      if (current.base_sha !== requestedBaseSha) return "blocked_stale";
      const snapshot = this.database.sqlite.query<{ repository_id: string; pull_request_number: number; head_sha: string; status: "PENDING" | "PASSED" | "FAILED" | "CANCELLED"; running: number; authorization_fingerprint: string | null }, [string]>(
        "SELECT repository_id, pull_request_number, head_sha, status, running, authorization_fingerprint FROM ci_snapshots WHERE id = ?",
      ).get(snapshotId);
      if (!snapshot || snapshot.repository_id !== current.repository_id || snapshot.pull_request_number !== current.pull_request_number || snapshot.head_sha.toLowerCase() !== current.head_sha.toLowerCase() || snapshot.running !== 0) return "blocked_stale";
      const conflicting = this.database.sqlite.query<{ id: string }, [string, number, string]>("SELECT id FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND id != ? AND state IN ('QUEUED', 'RUNNING') LIMIT 1").get(current.repository_id, current.pull_request_number, jobId);
      if (conflicting !== null && conflicting !== undefined) {
        this.auditLiveConstraintOutcome(current.repository_id, current.pull_request_number, "restart_blocked_live_job", jobId, conflicting.id);
        return "blocked_stale";
      }
      const requestState = this.database.sqlite.query<{ cleared_at: string | null }, [string, number, string]>(
        "SELECT cleared_at FROM review_requests WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ?",
      ).get(current.repository_id, current.pull_request_number, current.head_sha);
      if (requestState?.cleared_at !== undefined && requestState.cleared_at !== null) return "blocked_stale";
      if (snapshot.status === "CANCELLED") return "blocked_stale";
      if (requiresPassedCi(repository) && snapshot.status !== "PASSED") return "ci_blocked";
      const requestEvidence = this.database.sqlite.query<{ request_epoch: string | null; requested_at: string | null; observed_at: string }, [string, number, string]>(
        "SELECT request_epoch, requested_at, observed_at FROM review_requests WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND cleared_at IS NULL",
      ).get(current.repository_id, current.pull_request_number, current.head_sha);
      const requestEpoch = requestEvidence?.request_epoch ?? requestEvidence?.requested_at ?? requestEvidence?.observed_at;
      const fingerprint = snapshot.authorization_fingerprint;
      const expectedEpoch = this.getReviewEvidenceEpoch(current.repository_id, current.pull_request_number, current.head_sha, {
        baseSha: requestedBaseSha,
        reviewConfigId: current.review_config_id,
        ...(current.policy_digest === null ? {} : { policyDigest: current.policy_digest }),
        ...(requestEpoch === undefined || requestEpoch === null ? {} : { requestEpoch }),
        ...(fingerprint === null ? {} : { ciFingerprint: fingerprint }),
        ...(current.observed_description_digest === null ? {} : { observedDescriptionDigest: current.observed_description_digest }),
        ...(current.projection_digest === null ? {} : { projectionDigest: current.projection_digest }),
      }, snapshotId).digest;
      if (epoch !== expectedEpoch) return "blocked_stale";
      const publicationBoundary = this.database.sqlite.query<{ id: string }, [string, number, string]>(
        "SELECT id FROM review_publication_intents WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND state IN ('PENDING', 'DEFERRED', 'AMBIGUOUS', 'RECONCILING') LIMIT 1",
      ).get(current.repository_id, current.pull_request_number, current.head_sha);
      if (publicationBoundary) return "blocked_stale";
      const publicationAction = this.database.sqlite.query<{ id: string }, [string, number, string]>(
        "SELECT id FROM action_reservations WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND state IN ('RESERVED', 'AMBIGUOUS', 'COMPLETED') LIMIT 1",
      ).get(current.repository_id, current.pull_request_number, current.head_sha);
      if (publicationAction) return "blocked_stale";
      const classification = this.controllerLanesExhaustionClassification(jobId);
      if (classification.kind === "rejected") {
        const rejectedKey = `${reconciliationKey}:rejected:${classification.outcome}`;
        this.database.sqlite.query(
          "INSERT INTO audit_log (id, repository_id, event_type, subject, detail_json, created_at, reconciliation_key) VALUES (?, ?, 'review.controller_lanes.restart_rejected', ?, ?, ?, ?) ON CONFLICT DO NOTHING",
        ).run(randomUUID(), current.repository_id, jobId, canonicalizeJson({ jobId, evidenceEpoch: epoch, classification }), now(), rejectedKey);
        return classification.outcome;
      }
      const count = this.database.sqlite.query<{ count: number }, [string, string]>(
        "SELECT COUNT(*) AS count FROM audit_log WHERE event_type = ? AND subject = ?",
      ).get("review.controller_lanes.restarted", jobId)?.count ?? 0;
      if (count >= CONTROLLER_LANES_RESTART_BUDGET) return "restart_budget_exhausted";
      const timestamp = now();
      const obsoleteSessions = this.database.sqlite.query<{
        id: string;
        generation: number;
        state: string;
        job_id: string | null;
      }, [string, number, string, string, string]>(
        "SELECT id, generation, state, job_id FROM review_sessions WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND base_sha = ? AND (job_id IS NULL OR job_id = ?)",
      ).all(current.repository_id, current.pull_request_number, current.head_sha, current.base_sha, jobId);
      const obsoleteSessionIds = obsoleteSessions.map((session) => session.id);
      for (const session of obsoleteSessions) {
        this.database.sqlite.query(
          "UPDATE review_lane_allocations SET state = CASE WHEN state IN ('ALLOCATED', 'RUNNING') THEN 'FAILED' ELSE state END, error = CASE WHEN state IN ('ALLOCATED', 'RUNNING') THEN 'controller lanes restart migrated' ELSE error END, lease_token = NULL, lease_expires_at = NULL, updated_at = ?, finished_at = CASE WHEN finished_at IS NULL THEN ? ELSE finished_at END WHERE session_id = ? AND generation = ?",
        ).run(timestamp, timestamp, session.id, session.generation);
        this.database.sqlite.query(
          "UPDATE review_sessions SET state = CASE WHEN state IN ('ADMITTED', 'SYNTHESIZING') THEN 'FAILED' ELSE state END, cancellation_reason = COALESCE(cancellation_reason, 'controller lanes restart migrated'), job_id = NULL, updated_at = ?, finished_at = CASE WHEN finished_at IS NULL THEN ? ELSE finished_at END WHERE id = ? AND generation = ?",
        ).run(timestamp, timestamp, session.id, session.generation);
      }
      const updated = this.database.sqlite.query(
        "UPDATE review_jobs SET state = 'QUEUED', priority = ?, base_sha = ?, requested_at = ?, started_at = NULL, finished_at = NULL, error = NULL, completion_code = NULL, retry_not_before = NULL, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL, ci_snapshot_id = ?, evidence_epoch = ?, request_epoch = ?, ci_fingerprint = ?, policy_digest = COALESCE(?, policy_digest) WHERE id = ? AND state = 'FAILED' AND publication_committed_at IS NULL",
      ).run(priority, requestedBaseSha, timestamp, snapshotId, epoch, requestEpoch ?? null, fingerprint, current.policy_digest, jobId);
      if (updated.changes !== 1) return "terminal";
      this.database.sqlite.query("DELETE FROM review_runs WHERE job_id = ?").run(jobId);
      const detail = canonicalizeJson({
        jobId,
        evidenceEpoch: epoch,
        ciSnapshotId: snapshotId,
        classification,
        detachedSessionIds: obsoleteSessionIds,
        restartedAt: timestamp,
      });
      this.database.sqlite.query(
        "INSERT INTO audit_log (id, repository_id, event_type, subject, detail_json, created_at, reconciliation_key) VALUES (?, ?, 'review.controller_lanes.restarted', ?, ?, ?, ?)",
      ).run(randomUUID(), current.repository_id, jobId, detail, timestamp, reconciliationKey);
      return "restart_queued";
    });
  }

  /** Durable ownership evidence for safe controller worktree reclaim. */
  controllerWorktreeEvidence(repositoryId: string, pullRequestNumber: number, generation: number): {
    readonly sessions: readonly { readonly id: string; readonly state: string; readonly jobId: string | null; readonly finishedAt: string | null }[];
    readonly liveJobIds: readonly string[];
  } {
    const sessions = this.database.sqlite.query<{
      id: string;
      state: string;
      job_id: string | null;
      finished_at: string | null;
    }, [string, number, number]>(
      "SELECT id, state, job_id, finished_at FROM review_sessions WHERE repository_id = ? AND pull_request_number = ? AND generation = ? ORDER BY created_at, id",
    ).all(repositoryId, pullRequestNumber, generation).map((session) => ({ id: session.id, state: session.state, jobId: session.job_id, finishedAt: session.finished_at }));
    const liveJobIds = sessions.flatMap((session) => session.jobId === null ? [] : this.database.sqlite.query<{ id: string }, [string, string]>(
      "SELECT id FROM review_jobs WHERE id = ? AND state = 'RUNNING' AND lease_expires_at > ?",
    ).get(session.jobId, now())?.id === undefined ? [] : [session.jobId]);
    return { sessions, liveJobIds };
  }

  /** Durably cancels all non-terminal controller sessions for a closed pull request. */
  cancelControllerSessionsForPullRequest(repositoryId: string, pullRequestNumber: number, reason: string): readonly { readonly id: string; readonly jobId: string | null }[] {
    return this.database.transaction(() => {
      const sessions = this.database.sqlite.query<{ id: string; generation: number; job_id: string | null }, [string, number]>(
        "SELECT id, generation, job_id FROM review_sessions WHERE repository_id = ? AND pull_request_number = ? AND state IN ('ADMITTED', 'SYNTHESIZING')",
      ).all(repositoryId, pullRequestNumber);
      if (sessions.length === 0) return [];
      const timestamp = now();
      for (const session of sessions) {
        this.database.sqlite.query("UPDATE review_lane_allocations SET state = 'CANCELLED', error = ?, lease_token = NULL, lease_expires_at = NULL, updated_at = ?, finished_at = ? WHERE session_id = ? AND generation = ? AND state IN ('ALLOCATED', 'RUNNING')")
          .run(reason, timestamp, timestamp, session.id, session.generation);
        this.database.sqlite.query("UPDATE review_sessions SET state = 'CANCELLED', cancellation_reason = ?, updated_at = ?, finished_at = ? WHERE id = ? AND state IN ('ADMITTED', 'SYNTHESIZING')")
          .run(reason, timestamp, timestamp, session.id);
      }
      return sessions.map((session) => ({ id: session.id, jobId: session.job_id }));
    });
  }


  /** Persists the SDK-issued controller identity before it can perform work. */
  admitControllerSession(generation: ReviewGeneration, sessionId: string, taskId: string): void {
    if (!sessionId || !taskId) throw new TypeError("controller identity and task are required");
    this.database.transaction(() => {
      const timestamp = now();
      if (generation.jobId !== undefined) {
        const job = this.database.sqlite.query<{
          repository_id: string;
          pull_request_number: number;
          head_sha: string;
          base_sha: string;
          state: string;
        }, [string]>(
          "SELECT repository_id, pull_request_number, head_sha, base_sha, state FROM review_jobs WHERE id = ?",
        ).get(generation.jobId);
        if (!job || job.state !== "RUNNING" || job.repository_id !== generation.repositoryId || job.pull_request_number !== generation.pullRequestNumber || job.head_sha !== generation.headSha || job.base_sha !== generation.baseSha) {
          throw new Error(`Review job ${generation.jobId} is not running for this controller generation`);
        }
        const linked = this.database.sqlite.query<{ id: string; generation: number; state: string }, [string]>(
          "SELECT id, generation, state FROM review_sessions WHERE job_id = ?",
        ).get(generation.jobId);
        if (linked && ["SUCCEEDED", "FAILED", "CANCELLED"].includes(linked.state)) {
          this.database.sqlite.query("UPDATE review_sessions SET job_id = NULL WHERE id = ? AND state IN ('SUCCEEDED', 'FAILED', 'CANCELLED')").run(linked.id);
        }
        if (linked && !["SUCCEEDED", "FAILED", "CANCELLED"].includes(linked.state) && (linked.id !== sessionId || linked.generation !== generation.generation)) {
          throw new Error(`Review job ${generation.jobId} is already bound to another controller session`);
        }
      }
      const existing = this.database.sqlite.query<{ id: string; task_id: string | null; job_id: string | null }, [string, number, string, string, string, number]>(
        "SELECT id, task_id, job_id FROM review_sessions WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND base_sha = ? AND preset_id = ? AND generation = ?",
      ).get(generation.repositoryId, generation.pullRequestNumber, generation.headSha, generation.baseSha, generation.presetId, generation.generation);
      // The reservation path has already inserted this exact row. Re-admitting
      // the same session/task is intentionally a no-op, including after a
      // worktree collision retry; only identity mismatches are rejected.
      if (existing && (existing.id !== sessionId || existing.task_id !== taskId)) throw new Error("review generation is already bound to another controller identity");
      if (existing && generation.jobId !== undefined && existing.job_id !== generation.jobId) throw new Error("review generation is already bound to another review job");
      if (!existing) this.database.sqlite.query(
        "INSERT INTO review_sessions (id, repository_id, pull_request_number, head_sha, base_sha, preset_id, generation, task_id, job_id, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ADMITTED', ?, ?)",
      ).run(sessionId, generation.repositoryId, generation.pullRequestNumber, generation.headSha, generation.baseSha, generation.presetId, generation.generation, taskId, generation.jobId ?? null, timestamp, timestamp);
    });
  }

  /**
   * Resumes one durable lane state machine.  The transaction is the retry
   * permit: callers may only request a replacement after the prior attempt is
   * durably terminal and the exact session/job/head identity is still live.
   */
  resumeLaneAttempt(request: LaneResumeRequest): LaneResumeOutcome {
    return this.database.transaction(() => {
      if (!REVIEW_LANES.has(request.lane)) return { kind: "invalid", reason: "lane admission is limited to A1-A5" };
      if (!request.sessionId || !request.taskId || !request.protocolSessionNonce || !request.protocolLaneNonce || !/^[a-f0-9]{64}$/i.test(request.snapshotDigest)) {
        return { kind: "invalid", reason: "lane resume requires complete authority binding" };
      }
      const timestamp = now();
      let session = this.database.sqlite.query<{
        id: string; task_id: string | null; state: string; job_id: string | null;
        repository_id: string; pull_request_number: number; head_sha: string; base_sha: string; preset_id: string; generation: number;
      }, [string]>(
        "SELECT id, task_id, state, job_id, repository_id, pull_request_number, head_sha, base_sha, preset_id, generation FROM review_sessions WHERE id = ?",
      ).get(request.sessionId);
      if (!session) {
        if (request.attempt !== 1 || request.retryPermit !== undefined) return { kind: "invalid", reason: "retry requires an existing durable session" };
        const exactSession = this.database.sqlite.query<{ id: string }, [string, number, string, string, string, number]>(
          "SELECT id FROM review_sessions WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND base_sha = ? AND preset_id = ? AND generation = ?",
        ).get(request.repositoryId, request.pullRequestNumber, request.headSha, request.baseSha, request.presetId, request.generation);
        if (exactSession && exactSession.id !== request.sessionId) return { kind: "invalid", reason: "exact-head generation is already bound to another controller session" };
        if (request.jobId !== undefined) {
          const job = this.database.sqlite.query<{ state: string; repository_id: string; pull_request_number: number; head_sha: string; base_sha: string; lease_expires_at: string | null }, [string]>(
            "SELECT state, repository_id, pull_request_number, head_sha, base_sha, lease_expires_at FROM review_jobs WHERE id = ?",
          ).get(request.jobId);
          if (!job || job.state !== "RUNNING" || !job.lease_expires_at || job.lease_expires_at <= timestamp || job.repository_id !== request.repositoryId || job.pull_request_number !== request.pullRequestNumber || job.head_sha !== request.headSha || job.base_sha !== request.baseSha) {
            return { kind: "invalid", reason: "owning review job is not a live exact-head claim" };
          }
        }
        this.database.sqlite.query("INSERT INTO review_sessions (id, repository_id, pull_request_number, head_sha, base_sha, preset_id, generation, task_id, job_id, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ADMITTED', ?, ?)")
          .run(request.sessionId, request.repositoryId, request.pullRequestNumber, request.headSha, request.baseSha, request.presetId, request.generation, request.taskId, request.jobId ?? null, timestamp, timestamp);
        session = this.database.sqlite.query<{
          id: string; task_id: string | null; state: string; job_id: string | null;
          repository_id: string; pull_request_number: number; head_sha: string; base_sha: string; preset_id: string; generation: number;
        }, [string]>("SELECT id, task_id, state, job_id, repository_id, pull_request_number, head_sha, base_sha, preset_id, generation FROM review_sessions WHERE id = ?").get(request.sessionId);
      }
      if (!session || session.id !== request.sessionId || session.task_id !== request.taskId || session.repository_id !== request.repositoryId ||
        session.pull_request_number !== request.pullRequestNumber || session.head_sha !== request.headSha || session.base_sha !== request.baseSha ||
        session.preset_id !== request.presetId || session.generation !== request.generation) {
        return { kind: "invalid", reason: "session identity does not match the exact-head policy binding" };
      }
      if (session.state !== "ADMITTED" && session.state !== "SYNTHESIZING") return { kind: "invalid", reason: "review session is terminal" };
      if (session.job_id !== null && request.jobId === undefined) return { kind: "invalid", reason: "durable session requires its owning review job identity" };
      if (request.jobId !== undefined) {
        if (session.job_id !== request.jobId) return { kind: "invalid", reason: "session is not owned by the requested review job" };
        const job = this.database.sqlite.query<{ state: string; repository_id: string; pull_request_number: number; head_sha: string; base_sha: string; lease_expires_at: string | null }, [string]>(
          "SELECT state, repository_id, pull_request_number, head_sha, base_sha, lease_expires_at FROM review_jobs WHERE id = ?",
        ).get(request.jobId);
        if (!job || job.state !== "RUNNING" || !job.lease_expires_at || job.lease_expires_at <= timestamp || job.repository_id !== request.repositoryId || job.pull_request_number !== request.pullRequestNumber || job.head_sha !== request.headSha || job.base_sha !== request.baseSha) {
          return { kind: "invalid", reason: "owning review job lease is stale or foreign" };
        }
      }
      const latest = this.database.sqlite.query<{
        id: string; session_id: string; generation: number; lane: string; attempt: number; max_attempts: number; state: ReviewLaneState;
        snapshot_digest: string; lease_token: string | null; lease_expires_at: string | null; protocol_session_nonce: string; protocol_lane_nonce: string; terminal_json: string | null;
      }, [string, number, string]>(
        "SELECT id, session_id, generation, lane, attempt, max_attempts, state, snapshot_digest, lease_token, lease_expires_at, protocol_session_nonce, protocol_lane_nonce, terminal_json FROM review_lane_allocations WHERE session_id = ? AND generation = ? AND lane = ? ORDER BY attempt DESC LIMIT 1",
      ).get(session.id, request.generation, request.lane);
      if (!latest) {
        if (request.attempt !== 1 || request.retryPermit !== undefined) return { kind: "invalid", reason: "first lane admission must use attempt one without a retry permit" };
        return this.insertResumedAllocation(request, session.id, 1, request.maxAttempts, request.snapshotDigest, undefined, timestamp);
      }
      if (latest.snapshot_digest !== request.snapshotDigest) return { kind: "invalid", reason: "lane snapshot digest does not match the durable exact-head attempt" };
      const allocation: LaneAllocation = {
        id: latest.id, sessionId: latest.session_id, generation: latest.generation, lane: latest.lane,
        attempt: latest.attempt, maxAttempts: latest.max_attempts, state: latest.state,
        leaseToken: latest.lease_token ?? "", protocolSessionNonce: latest.protocol_session_nonce,
        protocolLaneNonce: latest.protocol_lane_nonce, snapshotDigest: latest.snapshot_digest,
      };
      if (latest.state === "SUCCEEDED") {
        if (!latest.terminal_json) return { kind: "invalid", reason: "successful lane has no durable completion artifact" };
        try {
          const artifact = JSON.parse(latest.terminal_json) as Record<string, unknown>;
          if (artifact === null || typeof artifact !== "object" || artifact.schemaVersion !== 1 || artifact.allocationId !== latest.id || artifact.generation !== String(latest.generation) || artifact.lane !== latest.lane || artifact.snapshotDigest !== latest.snapshot_digest || !["COMPLETE", "INCONCLUSIVE"].includes(artifact.status as string)) {
            return { kind: "invalid", reason: "successful lane artifact is foreign or malformed" };
          }
          return { kind: "adopted", allocation, artifact: artifact as unknown as import("../contracts/canonical.js").JsonValue };
        } catch {
          return { kind: "invalid", reason: "successful lane has malformed durable completion artifact" };
        }
      }
      if (latest.state === "ALLOCATED" || latest.state === "RUNNING") {
        if (latest.lease_expires_at !== null && latest.lease_expires_at > timestamp) return { kind: "owned", allocation };
        const recovery = { category: "stale_reaped", priorState: latest.state, priorAllocationId: latest.id, observedAt: timestamp } as const;
        const reaped = this.database.sqlite.query(
          "UPDATE review_lane_allocations SET state = 'FAILED', terminal_json = ?, error = ?, lease_token = NULL, lease_expires_at = NULL, updated_at = ?, finished_at = ? WHERE id = ? AND state IN ('ALLOCATED', 'RUNNING') AND (lease_expires_at IS NULL OR lease_expires_at <= ?)",
        ).run(canonicalizeJson(recovery), "Controller lane lease expired during durable resume", timestamp, timestamp, latest.id, timestamp);
        if (reaped.changes !== 1) return { kind: "owned", allocation };
        this.recordLaneEvent(latest.id, "stale_reaped", recovery);
        latest.state = "FAILED";
        latest.lease_token = null;
        latest.lease_expires_at = null;
      }
      if (latest.attempt >= latest.max_attempts) {
        this.recordLaneEvent(latest.id, "budget_exhausted", { attempt: latest.attempt, maxAttempts: latest.max_attempts });
        const detail = parseStoredJson(latest.terminal_json);
        return { kind: "exhausted", allocation: { ...allocation, state: "FAILED", leaseToken: "" }, ...(detail === undefined ? {} : { detail }) };
      }
      if (request.retryPermit === undefined) {
        this.recordLaneEvent(latest.id, "resume_invalid", { reason: "retry permit required", attempt: latest.attempt });
        return { kind: "invalid", reason: "host retry permit is required" };
      }
      if (request.retryPermit !== true) {
        const permit = request.retryPermit as LaneRetryPermit;
        if (permit.allocationId !== latest.id || permit.sessionId !== latest.session_id || permit.generation !== latest.generation || permit.lane !== latest.lane || permit.attempt !== latest.attempt || permit.snapshotDigest !== latest.snapshot_digest) {
          this.recordLaneEvent(latest.id, "resume_invalid", { reason: "retry permit identity mismatch" });
          return { kind: "invalid", reason: "retry permit does not bind the current exact-head lane attempt" };
        }
      }
      return this.insertResumedAllocation(request, session.id, latest.attempt + 1, latest.max_attempts, latest.snapshot_digest, latest.id, timestamp);
    });
  }

  private insertResumedAllocation(request: LaneResumeRequest, sessionId: string, attempt: number, maxAttempts: number, snapshotDigest: string, retryOf: string | undefined, timestamp: string): LaneResumeOutcome {
    const id = randomUUID();
    const leaseToken = randomUUID();
    const protocolSessionNonce = retryOf === undefined ? request.protocolSessionNonce : randomUUID();
    const protocolLaneNonce = retryOf === undefined ? request.protocolLaneNonce : randomUUID();
    this.database.sqlite.query("INSERT INTO review_lane_allocations (id, session_id, generation, lane, attempt, max_attempts, state, protocol_session_nonce, protocol_lane_nonce, snapshot_digest, lease_token, lease_expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'ALLOCATED', ?, ?, ?, ?, ?, ?, ?)")
      .run(id, sessionId, request.generation, request.lane, attempt, maxAttempts, protocolSessionNonce, protocolLaneNonce, snapshotDigest, leaseToken, leaseExpiry(request.leaseMs ?? DEFAULT_LEASE_MS), timestamp, timestamp);
    this.recordLaneEvent(id, "allocated", { attempt, maxAttempts, snapshotDigest, ...(retryOf === undefined ? {} : { retryOf, retryAdopted: true }) });
    return { kind: "admitted", allocation: { id, sessionId, generation: request.generation, lane: request.lane, attempt, maxAttempts, state: "ALLOCATED", leaseToken, protocolSessionNonce, protocolLaneNonce, snapshotDigest } };
  }

  /** Host-side approval for a retry discovered after a controller restart. */
  createLaneRetryPermit(request: LaneAllocationRequest): LaneRetryPermit | undefined {
    if (!REVIEW_LANES.has(request.lane) || !request.sessionId || !request.taskId || !/^[a-f0-9]{64}$/i.test(request.snapshotDigest)) return undefined;
    const session = this.database.sqlite.query<{ id: string; task_id: string | null; state: string; job_id: string | null; repository_id: string; pull_request_number: number; head_sha: string; base_sha: string; preset_id: string; generation: number }, [string]>(
      "SELECT id, task_id, state, job_id, repository_id, pull_request_number, head_sha, base_sha, preset_id, generation FROM review_sessions WHERE id = ?",
    ).get(request.sessionId);
    if (!session || session.task_id !== request.taskId || session.state !== "ADMITTED" && session.state !== "SYNTHESIZING" || session.repository_id !== request.repositoryId || session.pull_request_number !== request.pullRequestNumber || session.head_sha !== request.headSha || session.base_sha !== request.baseSha || session.preset_id !== request.presetId || session.generation !== request.generation) return undefined;
    const timestamp = now();
    if (request.jobId !== undefined) {
      if (session.job_id !== request.jobId) return undefined;
      const job = this.database.sqlite.query<{ state: string; lease_expires_at: string | null; repository_id: string; pull_request_number: number; head_sha: string; base_sha: string }, [string]>(
        "SELECT state, lease_expires_at, repository_id, pull_request_number, head_sha, base_sha FROM review_jobs WHERE id = ?",
      ).get(request.jobId);
      if (!job || job.state !== "RUNNING" || !job.lease_expires_at || job.lease_expires_at <= timestamp || job.repository_id !== request.repositoryId || job.pull_request_number !== request.pullRequestNumber || job.head_sha !== request.headSha || job.base_sha !== request.baseSha) return undefined;
    } else if (session.job_id !== null) return undefined;
    const latest = this.database.sqlite.query<{ id: string; session_id: string; generation: number; lane: string; attempt: number; max_attempts: number; state: string; snapshot_digest: string }, [string, number, string]>(
      "SELECT id, session_id, generation, lane, attempt, max_attempts, state, snapshot_digest FROM review_lane_allocations WHERE session_id = ? AND generation = ? AND lane = ? ORDER BY attempt DESC LIMIT 1",
    ).get(request.sessionId, request.generation, request.lane);
    if (!latest || (latest.state !== "FAILED" && latest.state !== "CANCELLED") || latest.attempt >= latest.max_attempts || latest.snapshot_digest !== request.snapshotDigest) return undefined;
    return { allocationId: latest.id, sessionId: latest.session_id, generation: latest.generation, lane: latest.lane, attempt: latest.attempt, snapshotDigest: latest.snapshot_digest };
  }

  /** Records the SDK-issued controller identity as audit data, never protocol authority. */
  recordControllerSdkInternalSession(sessionId: string, sdkInternalSessionId: string): void {
    if (!sdkInternalSessionId) throw new TypeError("controller SDK internal session identity is required");
    const result = this.database.sqlite.query(
      "UPDATE review_sessions SET sdk_internal_session_id = ?, updated_at = ? WHERE id = ? AND state = 'ADMITTED'",
    ).run(sdkInternalSessionId, now(), sessionId);
    if (result.changes !== 1) throw new Error(`Controller session ${sessionId} cannot record SDK internal session audit`);
  }

  /** Atomically creates one generation/session task binding and one lane attempt. */
  admitLaneAllocation(request: LaneAllocationRequest): LaneAllocation | null {
    return this.database.transaction(() => {
      if (!REVIEW_LANES.has(request.lane)) throw new TypeError("lane admission is limited to A1-A5");
      if (!request.protocolSessionNonce || !request.protocolLaneNonce || !/^[a-f0-9]{64}$/i.test(request.snapshotDigest)) {
        throw new TypeError("lane admission requires reserved protocol authority nonces and an immutable snapshot digest");
      }
      const timestamp = now();
      const existing = this.database.sqlite.query<{ id: string; task_id: string | null; state: string; job_id: string | null }, [string, number, string, string, string, number]>(
        "SELECT id, task_id, state, job_id FROM review_sessions WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND base_sha = ? AND preset_id = ? AND generation = ?",
      ).get(request.repositoryId, request.pullRequestNumber, request.headSha, request.baseSha, request.presetId, request.generation);
      const sessionId = existing?.id ?? request.sessionId;
      if (existing && existing.task_id !== request.taskId) throw new Error(`Review session ${sessionId} is already bound to another task`);
      if (existing && request.jobId !== undefined && existing.job_id !== request.jobId) throw new Error(`Review session ${sessionId} is already bound to another review job`);
      if (existing?.state === "CANCELLED") return null;
      if (!existing) {
        if (request.jobId !== undefined) {
          const job = this.database.sqlite.query<{ state: string; repository_id: string; pull_request_number: number; head_sha: string; base_sha: string }, [string]>(
            "SELECT state, repository_id, pull_request_number, head_sha, base_sha FROM review_jobs WHERE id = ?",
          ).get(request.jobId);
          if (!job || job.state !== "RUNNING" || job.repository_id !== request.repositoryId || job.pull_request_number !== request.pullRequestNumber || job.head_sha !== request.headSha || job.base_sha !== request.baseSha) return null;
        }
        this.database.sqlite.query("INSERT INTO review_sessions (id, repository_id, pull_request_number, head_sha, base_sha, preset_id, generation, task_id, job_id, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ADMITTED', ?, ?)")
          .run(sessionId, request.repositoryId, request.pullRequestNumber, request.headSha, request.baseSha, request.presetId, request.generation, request.taskId, request.jobId ?? null, timestamp, timestamp);
      }
      const present = this.database.sqlite.query<{ id: string }, [string, number, string, number]>(
        "SELECT id FROM review_lane_allocations WHERE session_id = ? AND generation = ? AND lane = ? AND attempt = ?",
      ).get(sessionId, request.generation, request.lane, request.attempt);
      if (present) return null;
      const id = randomUUID();
      const leaseToken = randomUUID();
      this.database.sqlite.query("INSERT INTO review_lane_allocations (id, session_id, generation, lane, attempt, max_attempts, state, protocol_session_nonce, protocol_lane_nonce, snapshot_digest, lease_token, lease_expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'ALLOCATED', ?, ?, ?, ?, ?, ?, ?)")
        .run(id, sessionId, request.generation, request.lane, request.attempt, request.maxAttempts, request.protocolSessionNonce, request.protocolLaneNonce, request.snapshotDigest, leaseToken, leaseExpiry(request.leaseMs ?? DEFAULT_LEASE_MS), timestamp, timestamp);
      this.recordLaneEvent(id, "allocated", { attempt: request.attempt, maxAttempts: request.maxAttempts, snapshotDigest: request.snapshotDigest });
      return { id, sessionId, generation: request.generation, lane: request.lane, attempt: request.attempt, maxAttempts: request.maxAttempts, state: "ALLOCATED", leaseToken, protocolSessionNonce: request.protocolSessionNonce, protocolLaneNonce: request.protocolLaneNonce, snapshotDigest: request.snapshotDigest };
    });
  }

  bindLaneProtocolNonces(allocationId: string, leaseToken: string, protocolSessionNonce: string, protocolLaneNonce: string): void {
    const result = this.database.sqlite.query("UPDATE review_lane_allocations SET protocol_session_nonce = ?, protocol_lane_nonce = ?, state = 'RUNNING', updated_at = ? WHERE id = ? AND lease_token = ? AND state = 'ALLOCATED' AND lease_expires_at > ? AND protocol_session_nonce = ? AND protocol_lane_nonce = ?")
      .run(protocolSessionNonce, protocolLaneNonce, now(), allocationId, leaseToken, now(), protocolSessionNonce, protocolLaneNonce);
    if (result.changes !== 1) throw new Error(`Lane allocation ${allocationId} cannot bind protocol authority nonces`);
    this.recordLaneEvent(allocationId, "protocol_nonces_bound", { protocolSessionNonce, protocolLaneNonce });
  }

  /** The first child identity frame atomically binds the SDK lifecycle pair. */
  bindLaneSdkIdentity(allocationId: string, leaseToken: string, sdkSessionId: string, sdkTaskId: string): void {
    if (!sdkSessionId || !sdkTaskId) throw new TypeError("SDK session and task identities are required");
    const result = this.database.sqlite.query(
      "UPDATE review_lane_allocations SET sdk_session_id = ?, sdk_task_id = ?, state = 'RUNNING', updated_at = ? WHERE id = ? AND lease_token = ? AND state = 'ALLOCATED' AND lease_expires_at > ? AND sdk_session_id IS NULL AND sdk_task_id IS NULL",
    ).run(sdkSessionId, sdkTaskId, now(), allocationId, leaseToken, now());
    if (result.changes !== 1) throw new Error(`Lane allocation ${allocationId} cannot bind SDK lifecycle identity`);
    this.recordLaneEvent(allocationId, "sdk_identity_bound", { sdkSessionId, sdkTaskId });
  }

  heartbeatLaneAllocation(allocationId: string, leaseToken: string, leaseMs = DEFAULT_LEASE_MS): void {
    const result = this.database.sqlite.query(
      "UPDATE review_lane_allocations SET lease_expires_at = ?, updated_at = ? WHERE id = ? AND lease_token = ? AND state IN ('ALLOCATED', 'RUNNING') AND lease_expires_at > ?",
    ).run(leaseExpiry(leaseMs), now(), allocationId, leaseToken, now());
    if (result.changes !== 1) throw new Error(`Lane allocation ${allocationId} heartbeat failed`);
  }

  /** Records a terminal child event; its identity is mandatory and must be the prebound identity. */
  recordLaneTerminal(allocationId: string, leaseToken: string, state: Extract<ReviewLaneState, "SUCCEEDED" | "FAILED" | "CANCELLED">, detail: JsonValue, error: string | undefined, protocolSessionNonce: string, protocolLaneNonce: string, sdkSessionId: string, sdkTaskId: string): void {
    const timestamp = now();
    if (!protocolSessionNonce || !protocolLaneNonce || !sdkSessionId || !sdkTaskId) throw new TypeError("protocol and SDK identities are required for terminal events");
    const query = this.database.sqlite.query("UPDATE review_lane_allocations SET state = ?, terminal_json = ?, error = ?, lease_token = NULL, lease_expires_at = NULL, updated_at = ?, finished_at = ? WHERE id = ? AND lease_token = ? AND state = 'RUNNING' AND lease_expires_at > ? AND protocol_session_nonce = ? AND protocol_lane_nonce = ? AND sdk_session_id = ? AND sdk_task_id = ?");
    const bounded = state === "SUCCEEDED" ? detail : boundedLaneDetail(detail);
    const result = query.run(state, canonicalizeJson(bounded), error === undefined ? null : boundedLaneError(error), timestamp, timestamp, allocationId, leaseToken, timestamp, protocolSessionNonce, protocolLaneNonce, sdkSessionId, sdkTaskId);
    if (result.changes !== 1) throw new Error(`Lane allocation ${allocationId} cannot transition to ${state}`);
    this.recordLaneEvent(allocationId, state.toLowerCase(), bounded);
  }

  /** A launcher failure consumes an unstarted reservation without accepting any child identity. */
  failLaneLaunch(allocationId: string, leaseToken: string, detail: JsonValue, error: string): void {
    const timestamp = now();
    const bounded = boundedLaneDetail(detail);
    const result = this.database.sqlite.query("UPDATE review_lane_allocations SET state = 'FAILED', terminal_json = ?, error = ?, lease_token = NULL, lease_expires_at = NULL, updated_at = ?, finished_at = ? WHERE id = ? AND lease_token = ? AND state = 'ALLOCATED' AND lease_expires_at > ?")
      .run(canonicalizeJson(bounded), boundedLaneError(error), timestamp, timestamp, allocationId, leaseToken, timestamp);
    if (result.changes !== 1) throw new Error(`Lane allocation ${allocationId} cannot record launch failure`);
    this.recordLaneEvent(allocationId, "launch_failed", bounded);
  }

  /** A bound child failed before it emitted its terminal artifact. */
  failBoundLane(allocationId: string, leaseToken: string, detail: JsonValue, error: string, protocolSessionNonce: string, protocolLaneNonce: string, sdkSessionId: string, sdkTaskId: string): void {
    const timestamp = now();
    if (!protocolSessionNonce || !protocolLaneNonce || !sdkSessionId || !sdkTaskId) throw new TypeError("protocol and SDK identities are required for bound failure");
    const bounded = boundedLaneDetail(detail);
    const result = this.database.sqlite.query(
      "UPDATE review_lane_allocations SET state = 'FAILED', terminal_json = ?, error = ?, lease_token = NULL, lease_expires_at = NULL, updated_at = ?, finished_at = ? WHERE id = ? AND lease_token = ? AND state = 'RUNNING' AND lease_expires_at > ? AND protocol_session_nonce = ? AND protocol_lane_nonce = ? AND sdk_session_id = ? AND sdk_task_id = ?",
    ).run(canonicalizeJson(bounded), boundedLaneError(error), timestamp, timestamp, allocationId, leaseToken, timestamp, protocolSessionNonce, protocolLaneNonce, sdkSessionId, sdkTaskId);
    if (result.changes !== 1) throw new Error(`Lane allocation ${allocationId} cannot record bound failure`);
    this.recordLaneEvent(allocationId, "bound_failed", bounded);
  }

  /** Consumes one failed attempt and allocates its next attempt only while its finite budget remains. */
  consumeLaneRetry(allocationId: string, nextLeaseMs = DEFAULT_LEASE_MS): LaneAllocation | null {
    return this.database.transaction(() => {
      const prior = this.database.sqlite.query<{ session_id: string; generation: number; lane: string; attempt: number; max_attempts: number; state: string; snapshot_digest: string }, [string]>(
        "SELECT session_id, generation, lane, attempt, max_attempts, state, snapshot_digest FROM review_lane_allocations WHERE id = ?",
      ).get(allocationId);
      if (!prior || prior.state !== "FAILED" || prior.attempt >= prior.max_attempts) return null;
      const nextAttempt = prior.attempt + 1;
      const existing = this.database.sqlite.query<{ id: string }, [string, number, string, number]>(
        "SELECT id FROM review_lane_allocations WHERE session_id = ? AND generation = ? AND lane = ? AND attempt = ?",
      ).get(prior.session_id, prior.generation, prior.lane, nextAttempt);
      if (existing) return null;
      const timestamp = now();
      const id = randomUUID();
      const leaseToken = randomUUID();
      const protocolSessionNonce = randomUUID();
      const protocolLaneNonce = randomUUID();
      this.database.sqlite.query("INSERT INTO review_lane_allocations (id, session_id, generation, lane, attempt, max_attempts, state, protocol_session_nonce, protocol_lane_nonce, snapshot_digest, lease_token, lease_expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'ALLOCATED', ?, ?, ?, ?, ?, ?, ?)")
        .run(id, prior.session_id, prior.generation, prior.lane, nextAttempt, prior.max_attempts, protocolSessionNonce, protocolLaneNonce, prior.snapshot_digest, leaseToken, leaseExpiry(nextLeaseMs), timestamp, timestamp);
      this.recordLaneEvent(id, "allocated", { attempt: nextAttempt, retryOf: allocationId });
      return { id, sessionId: prior.session_id, generation: prior.generation, lane: prior.lane, attempt: nextAttempt, maxAttempts: prior.max_attempts, state: "ALLOCATED", leaseToken, protocolSessionNonce, protocolLaneNonce, snapshotDigest: prior.snapshot_digest };
    });
  }

  allCurrentLanesSucceeded(sessionId: string, generation: number): boolean {
    const result = this.database.sqlite.query<{ lanes: number; incomplete: number }, [string, number]>(
      `SELECT COUNT(*) AS lanes,
        SUM(CASE WHEN current.state = 'SUCCEEDED' THEN 0 ELSE 1 END) AS incomplete
       FROM review_lane_allocations AS current
       WHERE current.session_id = ? AND current.generation = ?
         AND current.attempt = (SELECT MAX(newer.attempt) FROM review_lane_allocations AS newer WHERE newer.session_id = current.session_id AND newer.generation = current.generation AND newer.lane = current.lane)`,
    ).get(sessionId, generation);
    return result?.lanes === 5 && result?.incomplete === 0;
  }

  acceptSynthesis(sessionId: string, generation: number, synthesis: JsonValue): boolean {
    return this.database.transaction(() => {
      if (!this.allCurrentLanesSucceeded(sessionId, generation)) return false;
      const timestamp = now();
      return this.database.sqlite.query("UPDATE review_sessions SET state = 'SUCCEEDED', synthesis_json = ?, updated_at = ?, finished_at = ? WHERE id = ? AND generation = ? AND state IN ('ADMITTED', 'SYNTHESIZING')")
        .run(canonicalizeJson(synthesis), timestamp, timestamp, sessionId, generation).changes === 1;
    });
  }

  cancelReviewGeneration(generation: ReviewGeneration, reason: string): boolean {
    return this.database.transaction(() => {
      const session = generation.jobId === undefined
        ? this.database.sqlite.query<{ id: string }, [string, number, string, string, string, number]>(
          "SELECT id FROM review_sessions WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND base_sha = ? AND preset_id = ? AND generation = ?",
        ).get(generation.repositoryId, generation.pullRequestNumber, generation.headSha, generation.baseSha, generation.presetId, generation.generation)
        : this.database.sqlite.query<{ id: string }, [string, number, string]>(
          "SELECT id FROM review_sessions WHERE job_id = ? AND generation = ? AND preset_id = ?",
        ).get(generation.jobId, generation.generation, generation.presetId);
      if (!session) return false;
      const timestamp = now();
      this.database.sqlite.query("UPDATE review_lane_allocations SET state = 'CANCELLED', error = ?, lease_token = NULL, lease_expires_at = NULL, updated_at = ?, finished_at = ? WHERE session_id = ? AND generation = ? AND state IN ('ALLOCATED', 'RUNNING')")
        .run(reason, timestamp, timestamp, session.id, generation.generation);
      return this.database.sqlite.query("UPDATE review_sessions SET state = 'CANCELLED', cancellation_reason = ?, updated_at = ?, finished_at = ? WHERE id = ? AND state NOT IN ('SUCCEEDED', 'FAILED', 'CANCELLED')")
        .run(reason, timestamp, timestamp, session.id).changes === 1;
    });
  }

  /** Terminalizes a controller generation after all lanes have exhausted their
   * bounded, transient-only retry budget; synthesis must not be attempted. */
  failReviewGeneration(generation: ReviewGeneration, reason: string, detail?: JsonValue): boolean {
    return this.database.transaction(() => {
      const session = generation.jobId === undefined
        ? this.database.sqlite.query<{ id: string }, [string, number, string, string, string, number]>(
          "SELECT id FROM review_sessions WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND base_sha = ? AND preset_id = ? AND generation = ?",
        ).get(generation.repositoryId, generation.pullRequestNumber, generation.headSha, generation.baseSha, generation.presetId, generation.generation)
        : this.database.sqlite.query<{ id: string }, [string, number, string]>(
          "SELECT id FROM review_sessions WHERE job_id = ? AND generation = ? AND preset_id = ?",
        ).get(generation.jobId, generation.generation, generation.presetId);
      if (!session) return false;
      const timestamp = now();
      this.database.sqlite.query(
        "UPDATE review_sessions SET state = 'FAILED', cancellation_reason = COALESCE(cancellation_reason, ?), updated_at = ?, finished_at = CASE WHEN finished_at IS NULL THEN ? ELSE finished_at END WHERE id = ? AND state IN ('ADMITTED', 'SYNTHESIZING')",
      ).run(reason, timestamp, timestamp, session.id);
      this.appendAudit(generation.repositoryId, "review.generation.failed", session.id, { reason, ...(detail === undefined ? {} : { detail: boundedLaneDetail(detail) }) });
      return true;
    });
  }

  acceptReviewIngress(source: string, dedupeKey: string, payloadHash: string, sessionId?: string): boolean {
    return this.database.transaction(() => {
      const existing = this.database.sqlite.query<{ payload_hash: string }, [string, string]>(
        "SELECT payload_hash FROM review_ingress WHERE source = ? AND dedupe_key = ?",
      ).get(source, dedupeKey);
      if (existing) {
        if (existing.payload_hash !== payloadHash) throw new Error(`Review ingress ${source}:${dedupeKey} was replayed with a different payload hash`);
        return false;
      }
      this.database.sqlite.query("INSERT INTO review_ingress (id, source, dedupe_key, payload_hash, session_id, received_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(randomUUID(), source, dedupeKey, payloadHash, sessionId ?? null, now());
      return true;
    });
  }

  /** Atomically deduplicates ingress before admitting its durable controller work. */
  admitReviewIngress<T>(source: string, dedupeKey: string, payloadHash: string, admit: () => T, reopenTerminalDuplicate?: () => boolean): T | undefined {
    return this.database.transaction(() => {
      if (!this.acceptReviewIngress(source, dedupeKey, payloadHash)) {
        if (source !== "manual" || reopenTerminalDuplicate?.() !== true) return undefined;
        this.database.sqlite.query("UPDATE review_ingress SET payload_hash = ?, session_id = NULL, received_at = ? WHERE source = ? AND dedupe_key = ?")
          .run(payloadHash, now(), source, dedupeKey);
      }
      return admit();
    });
  }

  reviewControllerStatus(repositoryId?: string): readonly {
    readonly sessionId: string;
    readonly repositoryId: string;
    readonly pullRequestNumber: number;
    readonly headSha: string;
    readonly baseSha: string;
    readonly presetId: string;
    readonly generation: number;
    readonly state: string;
    readonly lanes: readonly { readonly lane: "A1" | "A2" | "A3" | "A4" | "A5"; readonly attempt: number; readonly maxAttempts: number; readonly state: string; readonly terminal: boolean; readonly diagnostic?: JsonValue }[];
  }[] {
    const sessions = this.database.sqlite.query<{
      id: string; repository_id: string; pull_request_number: number; head_sha: string; base_sha: string; preset_id: string; generation: number; state: string;
    }, [string | null, string | null]>(`SELECT id, repository_id, pull_request_number, head_sha, base_sha, preset_id, generation, state
      FROM review_sessions
      WHERE (? IS NULL OR repository_id = ?)
      ORDER BY updated_at DESC, id DESC
      LIMIT ${DASHBOARD_SESSION_LIMIT}`).all(repositoryId ?? null, repositoryId ?? null);
    const lanes = this.database.sqlite.query<{ lane: string; attempt: number; max_attempts: number; state: string; terminal_json: string | null; error: string | null }, [string]>(
      "SELECT lane, attempt, max_attempts, state, terminal_json, error FROM review_lane_allocations WHERE session_id = ? ORDER BY lane, attempt",
    );
    return sessions.map((session) => ({
      sessionId: session.id, repositoryId: session.repository_id, pullRequestNumber: session.pull_request_number,
      headSha: session.head_sha, baseSha: session.base_sha, presetId: session.preset_id,
      generation: session.generation, state: session.state,
      lanes: (["A1", "A2", "A3", "A4", "A5"] as const).map((lane) => {
        const attempts = lanes.all(session.id).filter((candidate) => candidate.lane === lane);
        const current = attempts.at(-1);
        return current === undefined
          ? { lane, attempt: 0, maxAttempts: 0, state: "PENDING", terminal: false }
          : (() => {
            const diagnostic = laneDiagnosticProjection(current.state, current.terminal_json, current.error);
            return { lane, attempt: current.attempt, maxAttempts: current.max_attempts, state: current.state, terminal: current.state === "SUCCEEDED" || current.state === "FAILED" || current.state === "CANCELLED", ...(diagnostic === undefined ? {} : { diagnostic }) };
          })();
      }),
    }));
  }

  cancelReviewSession(sessionId: string, reason: string): boolean {
    return this.database.transaction(() => {
      const session = this.database.sqlite.query<{ repository_id: string; pull_request_number: number; head_sha: string; base_sha: string; preset_id: string; generation: number; job_id: string | null }, [string]>(
        "SELECT repository_id, pull_request_number, head_sha, base_sha, preset_id, generation, job_id FROM review_sessions WHERE id = ?",
      ).get(sessionId);
      if (!session) return false;
      const committed = session.job_id === null
        ? this.database.sqlite.query<{ id: string }, [string, number, string, string]>("SELECT id FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND base_sha = ? AND state = 'RUNNING' AND publication_committed_at IS NOT NULL").get(session.repository_id, session.pull_request_number, session.head_sha, session.base_sha)
        : this.database.sqlite.query<{ id: string }, [string]>("SELECT id FROM review_jobs WHERE id = ? AND state = 'RUNNING' AND publication_committed_at IS NOT NULL").get(session.job_id);
      if (committed) return false;
      const cancelled = this.cancelReviewGeneration({
        ...(session.job_id === null ? {} : { jobId: session.job_id }),
        repositoryId: session.repository_id, pullRequestNumber: session.pull_request_number, headSha: session.head_sha,
        baseSha: session.base_sha, presetId: session.preset_id, generation: session.generation,
      }, reason);
      if (!cancelled) return false;
      if (session.job_id !== null) {
        this.database.sqlite.query(
          "UPDATE review_runs SET state = 'CANCELLED', finished_at = ?, error = ? WHERE state = 'RUNNING' AND job_id = ?",
        ).run(now(), reason, session.job_id);
        this.database.sqlite.query(
          "UPDATE review_jobs SET state = 'CANCELLED', finished_at = ?, error = ?, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE id = ? AND state IN ('QUEUED', 'RUNNING')",
        ).run(now(), reason, session.job_id);
      }
      return cancelled;
    });
  }

  private recordLaneEvent(allocationId: string, eventType: string, detail: JsonValue): void {
    this.database.sqlite.query("INSERT INTO review_lane_events (id, lane_allocation_id, event_type, detail_json, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(randomUUID(), allocationId, eventType, canonicalizeJson(detail), now());
  }

  reserveAction(repositoryId: string, pullRequestNumber: number, headSha: string, actionKey: string, detail?: JsonValue, leaseMs = DEFAULT_LEASE_MS, jobId?: string, evidenceEpoch?: string, descriptionIdentity?: PublicationDescriptionIdentityInput | PublicationDescriptionIdentityOptionalFields): ActionReservation | null {
    if (!actionKey) throw new TypeError("action reservation requires a non-empty action key");
    return this.database.transaction(() => {
      const timestamp = now();
      const claimToken = randomUUID();
      const normalizedIdentity = normalizedPublicationDescriptionIdentity(descriptionIdentity, { repositoryId, pullRequestNumber, headSha });
      const existing = this.database.sqlite.query<{
        state: "RESERVED" | "AMBIGUOUS" | "COMPLETED" | "RELEASED";
        observed_description_digest: string | null;
        projection_digest: string | null;
        description_snapshot_key: string | null;
      }, [string, number, string, string]>("SELECT state, observed_description_digest, projection_digest, description_snapshot_key FROM action_reservations WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND action_key = ?").get(repositoryId, pullRequestNumber, headSha, actionKey);
      if (existing && normalizedIdentity !== undefined) {
        const currentIdentity = existing.observed_description_digest === null && existing.projection_digest === null && existing.description_snapshot_key === null
          ? undefined
          : { observedDescriptionDigest: existing.observed_description_digest ?? "", projectionDigest: existing.projection_digest ?? "", descriptionSnapshotKey: existing.description_snapshot_key ?? "" };
        if (currentIdentity === undefined) throw new TypeError("legacy action reservation cannot be backfilled with description identity");
        if (currentIdentity.observedDescriptionDigest.toLowerCase() !== normalizedIdentity.observedDescriptionDigest || currentIdentity.projectionDigest.toLowerCase() !== normalizedIdentity.projectionDigest || currentIdentity.descriptionSnapshotKey !== normalizedIdentity.descriptionSnapshotKey) throw new TypeError("action reservation description identity conflicts with the durable row");
      }
      const result = this.database.sqlite.query("INSERT INTO action_reservations (id, repository_id, pull_request_number, head_sha, action_key, state, reserved_at, heartbeat_at, lease_expires_at, claim_token, detail_json, job_id, evidence_epoch, observed_description_digest, projection_digest, description_snapshot_key) VALUES (?, ?, ?, ?, ?, 'RESERVED', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(repository_id, pull_request_number, head_sha, action_key) DO UPDATE SET state = 'RESERVED', reserved_at = excluded.reserved_at, heartbeat_at = excluded.heartbeat_at, lease_expires_at = excluded.lease_expires_at, claim_token = excluded.claim_token, completed_at = NULL, detail_json = excluded.detail_json, job_id = excluded.job_id, evidence_epoch = excluded.evidence_epoch, observed_description_digest = action_reservations.observed_description_digest, projection_digest = action_reservations.projection_digest, description_snapshot_key = action_reservations.description_snapshot_key WHERE action_reservations.state = 'RELEASED'")
        .run(randomUUID(), repositoryId, pullRequestNumber, headSha, actionKey, timestamp, timestamp, leaseExpiry(leaseMs), claimToken, detail === undefined ? null : canonicalizeJson(detail), jobId ?? null, evidenceEpoch ?? null, normalizedIdentity?.observedDescriptionDigest ?? null, normalizedIdentity?.projectionDigest ?? null, normalizedIdentity?.descriptionSnapshotKey ?? null);
      return result.changes === 1 ? { claimToken } : null;
    });
  }

  actionReservationDetail(repositoryId: string, pullRequestNumber: number, headSha: string, actionKey: string): JsonValue | undefined {
    const row = this.database.sqlite.query<{ detail_json: string | null }, [string, number, string, string]>(
      "SELECT detail_json FROM action_reservations WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND action_key = ?",
    ).get(repositoryId, pullRequestNumber, headSha, actionKey);
    return row?.detail_json ? JSON.parse(row.detail_json) as JsonValue : undefined;
  }

  heartbeatActionReservation(repositoryId: string, pullRequestNumber: number, headSha: string, actionKey: string, claimToken: string, leaseMs = DEFAULT_LEASE_MS): void {
    const timestamp = now();
    const result = this.database.sqlite.query("UPDATE action_reservations SET heartbeat_at = ?, lease_expires_at = ? WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND action_key = ? AND claim_token = ? AND state = 'RESERVED' AND lease_expires_at > ?")
      .run(timestamp, leaseExpiry(leaseMs), repositoryId, pullRequestNumber, headSha, actionKey, claimToken, timestamp);
    if (result.changes !== 1) throw new Error(`Action reservation ${actionKey} cannot be heartbeated`);
  }

  completeActionReservation(repositoryId: string, pullRequestNumber: number, headSha: string, actionKey: string, claimToken: string): void {
    const timestamp = now();
    const result = this.database.sqlite.query("UPDATE action_reservations SET state = 'COMPLETED', completed_at = ?, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND action_key = ? AND claim_token = ? AND state = 'RESERVED' AND lease_expires_at > ?")
      .run(timestamp, repositoryId, pullRequestNumber, headSha, actionKey, claimToken, timestamp);
    if (result.changes !== 1) throw new Error(`Action reservation ${actionKey} cannot be completed`);
  }

  /** Releases a reservation only when the caller has proven no external mutation occurred. */
  releaseActionReservation(repositoryId: string, pullRequestNumber: number, headSha: string, actionKey: string, claimToken: string): void {
    const timestamp = now();
    const result = this.database.sqlite.query("UPDATE action_reservations SET state = 'RELEASED', heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND action_key = ? AND claim_token = ? AND state = 'RESERVED' AND lease_expires_at > ?")
      .run(repositoryId, pullRequestNumber, headSha, actionKey, claimToken, timestamp);
    if (result.changes !== 1) throw new Error(`Action reservation ${actionKey} cannot be released`);
  }
  releaseAmbiguousActionReservation(repositoryId: string, pullRequestNumber: number, headSha: string, actionKey: string): boolean {
    return this.database.sqlite.query("UPDATE action_reservations SET state = 'RELEASED', heartbeat_at = NULL, lease_expires_at = NULL WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND action_key = ? AND state = 'AMBIGUOUS'")
      .run(repositoryId, pullRequestNumber, headSha, actionKey).changes === 1;
  }
  /** Records that ambiguous reconciliation proved this action made no external mutation. */
  confirmAmbiguousActionAbsent(repositoryId: string, pullRequestNumber: number, headSha: string, actionKey: string): boolean {
    return this.database.sqlite.query("UPDATE action_reservations SET state = 'RELEASED', heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL, detail_json = ? WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND action_key = ? AND state = 'AMBIGUOUS'")
      .run(canonicalizeJson({ outcome: "CONFIRMED_ABSENT" }), repositoryId, pullRequestNumber, headSha, actionKey).changes === 1;
  }
  isActionConfirmedAbsent(repositoryId: string, pullRequestNumber: number, headSha: string, actionKey: string): boolean {
    const detail = this.actionReservationDetail(repositoryId, pullRequestNumber, headSha, actionKey);
    return detail !== null && !Array.isArray(detail) && typeof detail === "object"
      && (detail as Readonly<Record<string, JsonValue>>).outcome === "CONFIRMED_ABSENT";
  }
  actionReservationJobId(repositoryId: string, pullRequestNumber: number, headSha: string, actionKey: string): string | undefined {
    return this.database.sqlite.query<{ job_id: string | null }, [string, number, string, string]>(
      "SELECT job_id FROM action_reservations WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND action_key = ?",
    ).get(repositoryId, pullRequestNumber, headSha, actionKey)?.job_id ?? undefined;
  }
  actionReservationState(repositoryId: string, pullRequestNumber: number, headSha: string, actionKey: string): "RESERVED" | "AMBIGUOUS" | "COMPLETED" | "RELEASED" | undefined {
    return this.database.sqlite.query<{ state: "RESERVED" | "AMBIGUOUS" | "COMPLETED" | "RELEASED" }, [string, number, string, string]>(
      "SELECT state FROM action_reservations WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND action_key = ?",
    ).get(repositoryId, pullRequestNumber, headSha, actionKey)?.state;
  }
  isCancelledReviewJob(jobId: string): boolean {
    return this.database.sqlite.query<{ id: string }, [string]>("SELECT id FROM review_jobs WHERE id = ? AND state = 'CANCELLED'").get(jobId) !== null;
  }
  /** Re-arms a completed action after its external mutation has been safely reversed. */
  rearmActionReservation(repositoryId: string, pullRequestNumber: number, headSha: string, actionKey: string): boolean {
    return this.database.transaction(() => {
      const released = this.database.sqlite.query("UPDATE action_reservations SET state = 'RELEASED', heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND action_key = ? AND state = 'COMPLETED'")
        .run(repositoryId, pullRequestNumber, headSha, actionKey).changes === 1;
      if (released) return true;
      const row = this.database.sqlite.query<{ state: string }, [string, number, string, string]>(
        "SELECT state FROM action_reservations WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND action_key = ?",
      ).get(repositoryId, pullRequestNumber, headSha, actionKey);
      return row?.state === "RELEASED";
    });
  }

  markActionAmbiguous(repositoryId: string, pullRequestNumber: number, headSha: string, actionKey: string, claimToken: string, detail?: JsonValue): void {
    const timestamp = now();
    const prior = detail === undefined ? undefined : this.actionReservationDetail(repositoryId, pullRequestNumber, headSha, actionKey);
    const merged = detail === undefined ? undefined : { ...(prior !== undefined && prior !== null && !Array.isArray(prior) && typeof prior === "object" ? prior as Record<string, JsonValue> : {}), outcome: "AMBIGUOUS", detail };
    const result = this.database.sqlite.query("UPDATE action_reservations SET state = 'AMBIGUOUS', heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL, detail_json = COALESCE(?, detail_json) WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND action_key = ? AND claim_token = ? AND state = 'RESERVED' AND lease_expires_at > ?")
      .run(merged === undefined ? null : canonicalizeJson(merged), repositoryId, pullRequestNumber, headSha, actionKey, claimToken, timestamp);
    if (result.changes !== 1) throw new Error(`Action reservation ${actionKey} cannot transition to AMBIGUOUS`);
  }
  /** Returns unresolved external mutations for read-only reconciliation; it never reclaims them. */
  listAmbiguousActionReservations(): readonly AmbiguousActionReservation[] {
    const rows = this.database.sqlite.query<{
      repository_id: string;
      pull_request_number: number;
      head_sha: string;
      action_key: string;
      observed_description_digest: string | null;
      projection_digest: string | null;
      description_snapshot_key: string | null;
    }, []>("SELECT repository_id, pull_request_number, head_sha, action_key, observed_description_digest, projection_digest, description_snapshot_key FROM action_reservations WHERE state = 'AMBIGUOUS' ORDER BY reserved_at, id").all();
    return rows.map((row) => ({
      repositoryId: row.repository_id,
      pullRequestNumber: row.pull_request_number,
      headSha: row.head_sha,
      actionKey: row.action_key,
      ...(row.observed_description_digest === null ? {} : { observedDescriptionDigest: row.observed_description_digest.toLowerCase() }),
      ...(row.projection_digest === null ? {} : { projectionDigest: row.projection_digest.toLowerCase() }),
      ...(row.description_snapshot_key === null ? {} : { descriptionSnapshotKey: row.description_snapshot_key }),
    }));
  }

  /** Sealed action owners/dependents that require marker reconciliation. */
  listPublicationReconciliationActions(): readonly PublicationReconciliationAction[] {
    const rows = this.database.sqlite.query<{
      repository_id: string; pull_request_number: number; head_sha: string; action_key: string;
      state: "RESERVED" | "AMBIGUOUS" | "COMPLETED" | "RELEASED"; intent_state: PublicationIntentState | null;
      job_id: string | null; evidence_epoch: string | null; intent_base_sha: string | null;
      action_detail_json: string | null; intent_detail_json: string | null;
      intent_observed_description_digest: string | null; intent_projection_digest: string | null;
      intent_description_snapshot_key: string | null;
      observed_description_digest: string | null; projection_digest: string | null; description_snapshot_key: string | null;
    }, []>(`SELECT actions.repository_id, actions.pull_request_number, actions.head_sha, actions.action_key,
      actions.state, intents.state AS intent_state, actions.job_id, actions.evidence_epoch,
      intents.base_sha AS intent_base_sha, actions.detail_json AS action_detail_json,
      intents.detail_json AS intent_detail_json,
      intents.observed_description_digest AS intent_observed_description_digest,
      intents.projection_digest AS intent_projection_digest,
      intents.description_snapshot_key AS intent_description_snapshot_key,
      actions.observed_description_digest, actions.projection_digest, actions.description_snapshot_key
      FROM action_reservations AS actions
      LEFT JOIN review_publication_intents AS intents
        ON intents.repository_id = actions.repository_id
       AND intents.pull_request_number = actions.pull_request_number
       AND intents.head_sha = actions.head_sha
       AND intents.action_key = actions.action_key
       AND intents.updated_at = (SELECT MAX(latest.updated_at) FROM review_publication_intents AS latest WHERE latest.repository_id = actions.repository_id AND latest.pull_request_number = actions.pull_request_number AND latest.head_sha = actions.head_sha AND latest.action_key = actions.action_key AND latest.state IN ('RECONCILING', 'AMBIGUOUS'))
      WHERE actions.state IN ('RESERVED', 'AMBIGUOUS', 'COMPLETED', 'RELEASED')
        AND (actions.state IN ('AMBIGUOUS', 'RESERVED') OR intents.state IN ('RECONCILING', 'AMBIGUOUS'))
      ORDER BY actions.reserved_at, actions.id`).all();
    return rows.flatMap((row) => {
      const actionIdentityCurrent = publicationDescriptionIdentityIsCurrent({
        observedDescriptionDigest: row.observed_description_digest,
        projectionDigest: row.projection_digest,
        descriptionSnapshotKey: row.description_snapshot_key,
      });
      if (!actionIdentityCurrent) return [];
      const intentIdentityCurrent = row.intent_state === null ? undefined : publicationDescriptionIdentityIsCurrent({
        repositoryId: row.repository_id,
        pullRequestNumber: row.pull_request_number,
        headSha: row.head_sha,
        baseSha: row.intent_base_sha,
        observedDescriptionDigest: row.intent_observed_description_digest,
        projectionDigest: row.intent_projection_digest,
        descriptionSnapshotKey: row.intent_description_snapshot_key,
      });
      if (row.intent_state !== null && (!intentIdentityCurrent
        || row.intent_observed_description_digest !== row.observed_description_digest
        || row.intent_projection_digest !== row.projection_digest
        || row.intent_description_snapshot_key !== row.description_snapshot_key)) return [];
      if (isPublicationReconciliationQuarantined(row.action_detail_json) || isPublicationReconciliationQuarantined(row.intent_detail_json)) return [];
      return [{
        repositoryId: row.repository_id,
        pullRequestNumber: row.pull_request_number,
        headSha: row.head_sha,
        actionKey: row.action_key,
        state: row.state,
        ...(row.intent_state === null ? {} : { intentState: row.intent_state }),
        ...(row.job_id === null ? {} : { jobId: row.job_id }),
        ...(row.evidence_epoch === null ? {} : { evidenceEpoch: row.evidence_epoch }),
        ...(row.observed_description_digest === null ? {} : { observedDescriptionDigest: row.observed_description_digest.toLowerCase() }),
        ...(row.projection_digest === null ? {} : { projectionDigest: row.projection_digest.toLowerCase() }),
        ...(row.description_snapshot_key === null ? {} : { descriptionSnapshotKey: row.description_snapshot_key }),
      }];
    });
  }


  enqueueOutbox(topic: string, payload: JsonValue, availableAt = now()): string {
    const id = randomUUID();
    this.database.sqlite.query("INSERT INTO outbox (id, topic, payload_json, state, available_at, created_at) VALUES (?, ?, ?, 'PENDING', ?, ?)")
      .run(id, topic, canonicalizeJson(payload), availableAt, now());
    return id;
  }
  claimNextOutboxMessage(leaseMs = DEFAULT_LEASE_MS): OutboxMessage | null {
    return this.database.transaction(() => {
      const message = this.database.sqlite.query<{ id: string; topic: string; payload_json: string; attempts: number }, [string]>(
        "SELECT id, topic, payload_json, attempts FROM outbox WHERE state = 'PENDING' AND available_at <= ? ORDER BY available_at, id LIMIT 1",
      ).get(now());
      if (!message) return null;
      const timestamp = now();
      const claimToken = randomUUID();
      const result = this.database.sqlite.query("UPDATE outbox SET state = 'DISPATCHING', attempts = attempts + 1, heartbeat_at = ?, lease_expires_at = ?, claim_token = ? WHERE id = ? AND state = 'PENDING'")
        .run(timestamp, leaseExpiry(leaseMs), claimToken, message.id);
      if (result.changes !== 1) return null;
      return { id: message.id, topic: message.topic, payloadJson: message.payload_json, attempts: message.attempts + 1, claimToken };
    });
  }
  heartbeatOutboxMessage(id: string, claimToken: string, leaseMs = DEFAULT_LEASE_MS): void {
    const timestamp = now();
    const result = this.database.sqlite.query("UPDATE outbox SET heartbeat_at = ?, lease_expires_at = ? WHERE id = ? AND state = 'DISPATCHING' AND claim_token = ? AND lease_expires_at > ?")
      .run(timestamp, leaseExpiry(leaseMs), id, claimToken, timestamp);
    if (result.changes !== 1) throw new Error(`Outbox message ${id} cannot be heartbeated`);
  }

  markOutboxSent(id: string, claimToken: string): void {
    const timestamp = now();
    const result = this.database.sqlite.query("UPDATE outbox SET state = 'SENT', sent_at = ?, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE id = ? AND state = 'DISPATCHING' AND claim_token = ? AND lease_expires_at > ?")
      .run(timestamp, id, claimToken, timestamp);
    if (result.changes !== 1) throw new Error(`Outbox message ${id} cannot transition to SENT`);
  }
  hasOutboxTransportDelivery(outboxId: string, transportName: string): boolean {
    return this.database.sqlite.query<{ sent_at: string }, [string, string]>(
      "SELECT sent_at FROM outbox_deliveries WHERE outbox_id = ? AND transport_name = ?",
    ).get(outboxId, transportName) != null;
  }
  markOutboxTransportSent(outboxId: string, transportName: string): void {
    this.database.sqlite.query("INSERT INTO outbox_deliveries (outbox_id, transport_name, sent_at) VALUES (?, ?, ?) ON CONFLICT(outbox_id, transport_name) DO NOTHING")
      .run(outboxId, transportName, now());
  }
  failOutboxMessage(id: string, claimToken: string, error: string): void {
    const timestamp = now();
    const result = this.database.sqlite.query("UPDATE outbox SET state = 'FAILED', last_error = ?, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE id = ? AND state = 'DISPATCHING' AND claim_token = ? AND lease_expires_at > ?")
      .run(error, id, claimToken, timestamp);
    if (result.changes !== 1) throw new Error(`Outbox message ${id} cannot transition to FAILED`);
  }

  retryOutboxMessage(id: string, claimToken: string, error: string, availableAt: string): void {
    const timestamp = now();
    const result = this.database.sqlite.query("UPDATE outbox SET state = 'PENDING', last_error = ?, available_at = ?, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE id = ? AND state = 'DISPATCHING' AND claim_token = ? AND lease_expires_at > ?")
      .run(error, availableAt, id, claimToken, timestamp);
    if (result.changes !== 1) throw new Error(`Outbox message ${id} cannot be retried`);
  }

  appendAudit(repositoryId: string | null, eventType: string, subject: string, detail: JsonValue): void {
    this.database.sqlite.query("INSERT INTO audit_log (id, repository_id, event_type, subject, detail_json, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(randomUUID(), repositoryId, eventType, subject, canonicalizeJson(detail), now());
  }


  /** Reclaims all in-flight work after a process restart, including legacy NULL leases. */
  reconcileStartup(at = now()): StartupReconciliation {
    return this.reconcileLeases(at, true);
  }
  /** Reclaims only expired or legacy claims while workers remain active. */
  reconcileExpiredLeases(at = now()): StartupReconciliation {
    return this.reconcileLeases(at, false);
  }
  private reconcileLeases(at: string, recoverAll: boolean): StartupReconciliation {
    return this.database.transaction(() => {
      const leaseCondition = recoverAll ? "1 = 1" : "lease_expires_at IS NULL OR lease_expires_at <= ?";
      const leaseParameters = recoverAll ? [] : [at];
      const webhookLeaseCondition = recoverAll ? "1 = 1" : "claim_expires_at IS NULL OR claim_expires_at <= ?";
      const webhookLeaseParameters = recoverAll ? [] : [at];
      const jobError = "Worker lease expired during recovery";
      // Reconcile legacy duplicate live rows before the bulk RUNNING -> QUEUED
      // recovery update so the partial PR-liveness index cannot reject the
      // transaction. The newest live row remains the recovery winner.
      const superseded = this.database.sqlite.query<{ id: string }, [string]>(`SELECT stale.id
        FROM review_jobs AS stale
        WHERE stale.state = 'RUNNING' AND stale.publication_committed_at IS NULL AND (${leaseCondition})
          AND EXISTS (
            SELECT 1 FROM review_jobs AS newer
            WHERE newer.repository_id = stale.repository_id
              AND newer.pull_request_number = stale.pull_request_number
              AND newer.state IN ('QUEUED', 'RUNNING')
              AND newer.rowid > stale.rowid
          )`).all(...leaseParameters as [string]);
      for (const job of superseded) this.cancelLiveReviewJob(job.id, "superseded_live_job", "head_changed");
      this.database.sqlite.query(`UPDATE review_jobs SET state = 'FAILED', finished_at = ?, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL, error = ?, completion_code = 'publication_reconciliation' WHERE state = 'RUNNING' AND publication_committed_at IS NOT NULL AND (${leaseCondition})`)
        .run(at, "publication_reconciliation", ...leaseParameters);
      this.database.sqlite.query("UPDATE review_runs SET state = 'FAILED', finished_at = ?, error = ?, outcome_kind = 'publication_reconciliation', outcome_code = 'publication_reconciliation', phase = 'reconciliation' WHERE state = 'RUNNING' AND job_id IN (SELECT id FROM review_jobs WHERE publication_committed_at IS NOT NULL AND state = 'FAILED')")
        .run(at, "publication_reconciliation");
      this.database.sqlite.query(`UPDATE review_runs SET state = 'FAILED', finished_at = ?, error = ?, detail_json = ?, outcome_kind = 'retryable_lane_runtime_failure', outcome_code = 'runtime_recovery', phase = 'controller' WHERE state = 'RUNNING' AND job_id IN (SELECT id FROM review_jobs WHERE state = 'RUNNING' AND (${leaseCondition}))`)
        .run(at, jobError, canonicalizeJson({ phase: "controller", code: "runtime_recovery", reason: jobError }), ...leaseParameters);
      const recoveredReviewJobs = this.database.sqlite.query(`UPDATE review_jobs SET state = 'QUEUED', started_at = NULL, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL, error = 'runtime_recovery', completion_code = 'runtime_recovery' WHERE state = 'RUNNING' AND (${leaseCondition})`)
        .run(...leaseParameters).changes;
      const outboxError = "Dispatcher lease expired during recovery";
      const recoveredOutboxMessages = this.database.sqlite.query(`UPDATE outbox SET state = 'PENDING', last_error = ?, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE state = 'DISPATCHING' AND (${leaseCondition})`)
        .run(outboxError, ...leaseParameters).changes;
      const recoveredWebhookDeliveries = this.database.sqlite.query(`UPDATE webhook_deliveries
        SET state = 'RECORDED', claimed_at = NULL, claim_expires_at = NULL, claim_token = NULL
        WHERE state = 'CLAIMED' AND (${webhookLeaseCondition})`)
        .run(...webhookLeaseParameters).changes;
      const reservationCondition = recoverAll ? "state = 'RESERVED'" : `state = 'RESERVED' AND (${leaseCondition})`;
      const ambiguousActions = this.database.sqlite.query(`UPDATE action_reservations SET state = 'AMBIGUOUS', heartbeat_at = NULL, lease_expires_at = NULL WHERE ${reservationCondition}`)
        .run(...leaseParameters).changes;
      const laneCondition = recoverAll ? "1 = 1" : "lease_expires_at IS NULL OR lease_expires_at <= ?";
      const reapedLaneAllocations = this.database.sqlite.query(`UPDATE review_lane_allocations
        SET state = 'FAILED', terminal_json = ?, error = 'Controller lane lease expired during recovery',
          lease_token = NULL, lease_expires_at = NULL, updated_at = ?, finished_at = ?
        WHERE state IN ('ALLOCATED', 'RUNNING') AND (${laneCondition})`)
        .run(canonicalizeJson({ category: "stale_reaped", source: "startup_recovery", observedAt: at }), at, at, ...leaseParameters).changes;
      const sessionCondition = recoverAll ? "1 = 1" : `EXISTS (
        SELECT 1 FROM review_lane_allocations AS allocation
        WHERE allocation.session_id = review_sessions.id
          AND allocation.state = 'FAILED'
          AND allocation.finished_at = ?
          AND allocation.error = 'Controller lane lease expired during recovery'
      )`;
      const cancelledReviewSessions = this.database.sqlite.query(`UPDATE review_sessions
        SET state = 'CANCELLED', cancellation_reason = 'Controller session reaped during recovery',
          updated_at = ?, finished_at = ?
        WHERE state IN ('ADMITTED', 'SYNTHESIZING') AND (${sessionCondition})`)
        .run(...(recoverAll ? [at, at] : [at, at, at])).changes;
      this.database.sqlite.query(`UPDATE review_lane_allocations
        SET state = 'CANCELLED', error = 'Controller session lost its durable review-job ownership during recovery',
          lease_token = NULL, lease_expires_at = NULL, updated_at = ?, finished_at = ?
        WHERE state IN ('ALLOCATED', 'RUNNING')
          AND session_id IN (
            SELECT id FROM review_sessions
            WHERE state IN ('ADMITTED', 'SYNTHESIZING')
              AND job_id IS NOT NULL
              AND NOT EXISTS (SELECT 1 FROM review_jobs WHERE review_jobs.id = review_sessions.job_id AND review_jobs.state = 'RUNNING')
          )`).run(at, at);
      const cancelledUnownedSessions = this.database.sqlite.query(`UPDATE review_sessions
        SET state = 'CANCELLED', cancellation_reason = 'Controller session lost its durable review-job ownership during recovery',
          updated_at = ?, finished_at = ?
        WHERE state IN ('ADMITTED', 'SYNTHESIZING')
          AND job_id IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM review_jobs WHERE review_jobs.id = review_sessions.job_id AND review_jobs.state = 'RUNNING')`)
        .run(at, at).changes;
      return { recoveredReviewJobs, recoveredOutboxMessages, recoveredWebhookDeliveries, reapedLaneAllocations, cancelledReviewSessions: cancelledReviewSessions + cancelledUnownedSessions, ambiguousActions };
    });
  }

}
