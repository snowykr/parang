import { randomUUID } from "node:crypto";
import { canonicalizeJson, type JsonValue } from "../contracts/canonical.js";
import { type PublishedQualityAuthority, buildQualityPublicationBody } from "../review/review-publication-authority.js";
import { DEFAULT_LEASE_MS, leaseExpiry, now } from "./lease.js";
import {
  type ActionReservation,
  assertPublicationPayloadV2,
  type LaneAllocation,
  type LaneAllocationRequest,
  type LaneResumeOutcome,
  type LaneResumeRequest,
  type LaneRetryPermit,
  type LegacyPublicationStaleCandidate,
  type LegacyPublicationStaleLocalClassification,
  type LegacyPublicationStaleMigrationOutcome,
  type LegacyPublicationStaleRemoteDecision,
  type OutboxMessage,
  type PublicationActionStateV2,
  type PublicationIntentV2Identity,
  type PublicationReadyWorkItem,
  type PublicationReconciliationObservation,
  type PublicationReconciliationWorkItem,
  type PublicationTarget,
  PublicationIdentityConflictError,
  publicationActionKeyV2,
  publicationBodyDigestV2,
  publicationIdentityDigestV2,
  publicationMarkerV2,
  type ReviewGeneration,
  type ReviewJob,
  type ReviewLaneState,
  type StartupReconciliation,
} from "./repository-types.js";
import { RepositoryWork } from "./repository-work.js";
import { ReviewQualityStore } from "./review-quality-store.js";
import { ControllerWorktreeCustody } from "./controller-worktree-custody.js";

const REVIEW_LANES = new Set(["A1", "A2", "A3", "A4", "A5"]);
const DASHBOARD_SESSION_LIMIT = 200;
const LANE_DIAGNOSTIC_BYTES = 8_192;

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
    if (
      parsed === null ||
      typeof parsed === "boolean" ||
      typeof parsed === "number" ||
      typeof parsed === "string" ||
      Array.isArray(parsed) ||
      typeof parsed === "object"
    )
      return parsed as JsonValue;
  } catch {
    // A malformed historical terminal payload must not prevent bounded status
    // or retry recovery from proceeding.
  }
  return undefined;
}

function laneDiagnosticProjection(
  state: string,
  terminalJson: string | null,
  error: string | null,
): JsonValue | undefined {
  if (state !== "FAILED") return undefined;
  const parsed = parseStoredJson(terminalJson);
  const source =
    parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  const projection: Record<string, JsonValue> = {};
  for (const key of ["category", "stopReason", "lastEventType", "rootError", "rootCause", "evidence"]) {
    const value = source?.[key];
    if (typeof value === "string" && value.length > 0)
      projection[key] = value.slice(
        0,
        key === "rootCause" || key === "evidence" ? 768 : key === "rootError" ? 512 : 128,
      );
  }
  if (typeof source?.retryable === "boolean") projection.retryable = source.retryable;
  if (typeof error === "string" && error.length > 0 && projection.error === undefined)
    projection.error = boundedLaneError(error);
  return Object.keys(projection).length === 0 ? undefined : boundedLaneDetail(projection);
}

export class Repositories extends RepositoryWork {
  readonly controllerWorktrees = new ControllerWorktreeCustody(this.database);

  /** Reserves a generation/session identity before touching the workspace filesystem.
   * A retry for the same running job reuses its existing non-terminal reservation;
   * it must not allocate another generation or bind a second session to the job.
   */
  reserveControllerGeneration(identity: Omit<ReviewGeneration, "generation"> & { readonly sessionId: string }): {
    readonly generation: number;
    readonly taskId: string;
    readonly sessionId: string;
  } {
    if (!identity.sessionId) throw new TypeError("controller session identity is required");
    return this.database.transaction(() => {
      const timestamp = now();
      if (identity.jobId !== undefined) {
        const job = this.database.sqlite
          .query<
            {
              repository_id: string;
              pull_request_number: number;
              head_sha: string;
              base_sha: string;
              state: string;
            },
            [string]
          >("SELECT repository_id, pull_request_number, head_sha, base_sha, state FROM review_jobs WHERE id = ?")
          .get(identity.jobId);
        if (
          !job ||
          job.state !== "RUNNING" ||
          job.repository_id !== identity.repositoryId ||
          job.pull_request_number !== identity.pullRequestNumber ||
          job.head_sha !== identity.headSha ||
          job.base_sha !== identity.baseSha
        ) {
          throw new Error(`Review job ${identity.jobId} is not running for this controller generation`);
        }
        // Terminal rows retain job_id for historical linkage. Release that
        // linkage before reserving a fresh generation; non-terminal rows are
        // authoritative and are returned below for idempotent retry.
        this.database.sqlite
          .query(
            "UPDATE review_sessions SET job_id = NULL WHERE job_id = ? AND state IN ('SUCCEEDED', 'FAILED', 'CANCELLED')",
          )
          .run(identity.jobId);
        const existing = this.database.sqlite
          .query<
            {
              id: string;
              generation: number;
              task_id: string | null;
              repository_id: string;
              pull_request_number: number;
              head_sha: string;
              base_sha: string;
              preset_id: string;
              state: string;
            },
            [string]
          >(
            "SELECT id, generation, task_id, repository_id, pull_request_number, head_sha, base_sha, preset_id, state FROM review_sessions WHERE job_id = ? AND state IN ('ADMITTED', 'SYNTHESIZING') ORDER BY generation DESC LIMIT 1",
          )
          .get(identity.jobId);
        if (existing) {
          if (
            existing.repository_id !== identity.repositoryId ||
            existing.pull_request_number !== identity.pullRequestNumber ||
            existing.head_sha !== identity.headSha ||
            existing.base_sha !== identity.baseSha ||
            existing.preset_id !== identity.presetId
          ) {
            throw new Error(`Review job ${identity.jobId} is already bound to another controller generation`);
          }
          if (existing.task_id === null)
            throw new Error(`Review job ${identity.jobId} has an admitted controller session without a task binding`);
          return { generation: existing.generation, taskId: existing.task_id, sessionId: existing.id };
        }
      }
      const row = this.database.sqlite
        .query<{ generation: number }, [string, number, string, string, string]>(
          "SELECT COALESCE(MAX(generation), 0) AS generation FROM review_sessions WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND base_sha = ? AND preset_id = ?",
        )
        .get(identity.repositoryId, identity.pullRequestNumber, identity.headSha, identity.baseSha, identity.presetId);
      const generation = (row?.generation ?? 0) + 1;
      const taskId = `${identity.jobId ?? identity.sessionId}:g${generation}`;
      this.database.sqlite
        .query(
          "INSERT INTO review_sessions (id, repository_id, pull_request_number, head_sha, base_sha, preset_id, generation, task_id, job_id, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ADMITTED', ?, ?)",
        )
        .run(
          identity.sessionId,
          identity.repositoryId,
          identity.pullRequestNumber,
          identity.headSha,
          identity.baseSha,
          identity.presetId,
          generation,
          taskId,
          identity.jobId ?? null,
          timestamp,
          timestamp,
        );
      return { generation, taskId, sessionId: identity.sessionId };
    });
  }

  /** Durable ownership evidence for safe controller worktree reclaim. */
  controllerWorktreeEvidence(
    repositoryId: string,
    pullRequestNumber: number,
    generation: number,
  ): {
    readonly sessions: readonly {
      readonly id: string;
      readonly state: string;
      readonly jobId: string | null;
      readonly finishedAt: string | null;
    }[];
    readonly liveJobIds: readonly string[];
  } {
    const sessions = this.database.sqlite
      .query<
        {
          id: string;
          state: string;
          job_id: string | null;
          finished_at: string | null;
        },
        [string, number, number]
      >(
        "SELECT id, state, job_id, finished_at FROM review_sessions WHERE repository_id = ? AND pull_request_number = ? AND generation = ? ORDER BY created_at, id",
      )
      .all(repositoryId, pullRequestNumber, generation)
      .map((session) => ({
        id: session.id,
        state: session.state,
        jobId: session.job_id,
        finishedAt: session.finished_at,
      }));
    const liveJobIds = sessions.flatMap((session) =>
      session.jobId === null
        ? []
        : this.database.sqlite
              .query<{ id: string }, [string, string]>(
                "SELECT id FROM review_jobs WHERE id = ? AND state = 'RUNNING' AND lease_expires_at > ?",
              )
              .get(session.jobId, now())?.id === undefined
          ? []
          : [session.jobId],
    );
    return { sessions, liveJobIds };
  }

  /** Durably cancels all non-terminal controller sessions for a closed pull request. */
  cancelControllerSessionsForPullRequest(
    repositoryId: string,
    pullRequestNumber: number,
    reason: string,
  ): readonly { readonly id: string; readonly jobId: string | null }[] {
    return this.database.transaction(() => {
      const sessions = this.database.sqlite
        .query<{ id: string; generation: number; job_id: string | null }, [string, number]>(
          "SELECT id, generation, job_id FROM review_sessions WHERE repository_id = ? AND pull_request_number = ? AND state IN ('ADMITTED', 'SYNTHESIZING')",
        )
        .all(repositoryId, pullRequestNumber);
      if (sessions.length === 0) return [];
      const timestamp = now();
      for (const session of sessions) {
        this.database.sqlite
          .query(
            "UPDATE review_lane_allocations SET state = 'CANCELLED', error = ?, lease_token = NULL, lease_expires_at = NULL, updated_at = ?, finished_at = ? WHERE session_id = ? AND generation = ? AND state IN ('ALLOCATED', 'RUNNING')",
          )
          .run(reason, timestamp, timestamp, session.id, session.generation);
        this.database.sqlite
          .query(
            "UPDATE review_sessions SET state = 'CANCELLED', cancellation_reason = ?, updated_at = ?, finished_at = ? WHERE id = ? AND state IN ('ADMITTED', 'SYNTHESIZING')",
          )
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
        const job = this.database.sqlite
          .query<
            {
              repository_id: string;
              pull_request_number: number;
              head_sha: string;
              base_sha: string;
              state: string;
            },
            [string]
          >("SELECT repository_id, pull_request_number, head_sha, base_sha, state FROM review_jobs WHERE id = ?")
          .get(generation.jobId);
        if (
          !job ||
          job.state !== "RUNNING" ||
          job.repository_id !== generation.repositoryId ||
          job.pull_request_number !== generation.pullRequestNumber ||
          job.head_sha !== generation.headSha ||
          job.base_sha !== generation.baseSha
        ) {
          throw new Error(`Review job ${generation.jobId} is not running for this controller generation`);
        }
        const linked = this.database.sqlite
          .query<{ id: string; generation: number; state: string }, [string]>(
            "SELECT id, generation, state FROM review_sessions WHERE job_id = ?",
          )
          .get(generation.jobId);
        if (linked && ["SUCCEEDED", "FAILED", "CANCELLED"].includes(linked.state)) {
          this.database.sqlite
            .query(
              "UPDATE review_sessions SET job_id = NULL WHERE id = ? AND state IN ('SUCCEEDED', 'FAILED', 'CANCELLED')",
            )
            .run(linked.id);
        }
        if (
          linked &&
          !["SUCCEEDED", "FAILED", "CANCELLED"].includes(linked.state) &&
          (linked.id !== sessionId || linked.generation !== generation.generation)
        ) {
          throw new Error(`Review job ${generation.jobId} is already bound to another controller session`);
        }
      }
      const existing = this.database.sqlite
        .query<
          { id: string; task_id: string | null; job_id: string | null },
          [string, number, string, string, string, number]
        >(
          "SELECT id, task_id, job_id FROM review_sessions WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND base_sha = ? AND preset_id = ? AND generation = ?",
        )
        .get(
          generation.repositoryId,
          generation.pullRequestNumber,
          generation.headSha,
          generation.baseSha,
          generation.presetId,
          generation.generation,
        );
      // The reservation path has already inserted this exact row. Re-admitting
      // the same session/task is intentionally a no-op, including after a
      // worktree collision retry; only identity mismatches are rejected.
      if (existing && (existing.id !== sessionId || existing.task_id !== taskId))
        throw new Error("review generation is already bound to another controller identity");
      if (existing && generation.jobId !== undefined && existing.job_id !== generation.jobId)
        throw new Error("review generation is already bound to another review job");
      if (!existing)
        this.database.sqlite
          .query(
            "INSERT INTO review_sessions (id, repository_id, pull_request_number, head_sha, base_sha, preset_id, generation, task_id, job_id, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ADMITTED', ?, ?)",
          )
          .run(
            sessionId,
            generation.repositoryId,
            generation.pullRequestNumber,
            generation.headSha,
            generation.baseSha,
            generation.presetId,
            generation.generation,
            taskId,
            generation.jobId ?? null,
            timestamp,
            timestamp,
          );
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
      if (
        !request.sessionId ||
        !request.taskId ||
        !request.protocolSessionNonce ||
        !request.protocolLaneNonce ||
        !/^[a-f0-9]{64}$/i.test(request.snapshotDigest)
      ) {
        return { kind: "invalid", reason: "lane resume requires complete authority binding" };
      }
      const timestamp = now();
      let session = this.database.sqlite
        .query<
          {
            id: string;
            task_id: string | null;
            state: string;
            job_id: string | null;
            repository_id: string;
            pull_request_number: number;
            head_sha: string;
            base_sha: string;
            preset_id: string;
            generation: number;
          },
          [string]
        >(
          "SELECT id, task_id, state, job_id, repository_id, pull_request_number, head_sha, base_sha, preset_id, generation FROM review_sessions WHERE id = ?",
        )
        .get(request.sessionId);
      if (!session) {
        if (request.attempt !== 1 || request.retryPermit !== undefined)
          return { kind: "invalid", reason: "retry requires an existing durable session" };
        const exactSession = this.database.sqlite
          .query<{ id: string }, [string, number, string, string, string, number]>(
            "SELECT id FROM review_sessions WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND base_sha = ? AND preset_id = ? AND generation = ?",
          )
          .get(
            request.repositoryId,
            request.pullRequestNumber,
            request.headSha,
            request.baseSha,
            request.presetId,
            request.generation,
          );
        if (exactSession && exactSession.id !== request.sessionId)
          return { kind: "invalid", reason: "exact-head generation is already bound to another controller session" };
        if (request.jobId !== undefined) {
          const job = this.database.sqlite
            .query<
              {
                state: string;
                repository_id: string;
                pull_request_number: number;
                head_sha: string;
                base_sha: string;
                lease_expires_at: string | null;
              },
              [string]
            >(
              "SELECT state, repository_id, pull_request_number, head_sha, base_sha, lease_expires_at FROM review_jobs WHERE id = ?",
            )
            .get(request.jobId);
          if (
            !job ||
            job.state !== "RUNNING" ||
            !job.lease_expires_at ||
            job.lease_expires_at <= timestamp ||
            job.repository_id !== request.repositoryId ||
            job.pull_request_number !== request.pullRequestNumber ||
            job.head_sha !== request.headSha ||
            job.base_sha !== request.baseSha
          ) {
            return { kind: "invalid", reason: "owning review job is not a live exact-head claim" };
          }
        }
        this.database.sqlite
          .query(
            "INSERT INTO review_sessions (id, repository_id, pull_request_number, head_sha, base_sha, preset_id, generation, task_id, job_id, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ADMITTED', ?, ?)",
          )
          .run(
            request.sessionId,
            request.repositoryId,
            request.pullRequestNumber,
            request.headSha,
            request.baseSha,
            request.presetId,
            request.generation,
            request.taskId,
            request.jobId ?? null,
            timestamp,
            timestamp,
          );
        session = this.database.sqlite
          .query<
            {
              id: string;
              task_id: string | null;
              state: string;
              job_id: string | null;
              repository_id: string;
              pull_request_number: number;
              head_sha: string;
              base_sha: string;
              preset_id: string;
              generation: number;
            },
            [string]
          >(
            "SELECT id, task_id, state, job_id, repository_id, pull_request_number, head_sha, base_sha, preset_id, generation FROM review_sessions WHERE id = ?",
          )
          .get(request.sessionId);
      }
      if (
        !session ||
        session.id !== request.sessionId ||
        session.task_id !== request.taskId ||
        session.repository_id !== request.repositoryId ||
        session.pull_request_number !== request.pullRequestNumber ||
        session.head_sha !== request.headSha ||
        session.base_sha !== request.baseSha ||
        session.preset_id !== request.presetId ||
        session.generation !== request.generation
      ) {
        return { kind: "invalid", reason: "session identity does not match the exact-head policy binding" };
      }
      if (session.state !== "ADMITTED" && session.state !== "SYNTHESIZING")
        return { kind: "invalid", reason: "review session is terminal" };
      if (session.job_id !== null && request.jobId === undefined)
        return { kind: "invalid", reason: "durable session requires its owning review job identity" };
      if (request.jobId !== undefined) {
        if (session.job_id !== request.jobId)
          return { kind: "invalid", reason: "session is not owned by the requested review job" };
        const job = this.database.sqlite
          .query<
            {
              state: string;
              repository_id: string;
              pull_request_number: number;
              head_sha: string;
              base_sha: string;
              lease_expires_at: string | null;
            },
            [string]
          >(
            "SELECT state, repository_id, pull_request_number, head_sha, base_sha, lease_expires_at FROM review_jobs WHERE id = ?",
          )
          .get(request.jobId);
        if (
          !job ||
          job.state !== "RUNNING" ||
          !job.lease_expires_at ||
          job.lease_expires_at <= timestamp ||
          job.repository_id !== request.repositoryId ||
          job.pull_request_number !== request.pullRequestNumber ||
          job.head_sha !== request.headSha ||
          job.base_sha !== request.baseSha
        ) {
          return { kind: "invalid", reason: "owning review job lease is stale or foreign" };
        }
      }
      const latest = this.database.sqlite
        .query<
          {
            id: string;
            session_id: string;
            generation: number;
            lane: string;
            attempt: number;
            max_attempts: number;
            state: ReviewLaneState;
            snapshot_digest: string;
            lease_token: string | null;
            lease_expires_at: string | null;
            protocol_session_nonce: string;
            protocol_lane_nonce: string;
            terminal_json: string | null;
          },
          [string, number, string]
        >(
          "SELECT id, session_id, generation, lane, attempt, max_attempts, state, snapshot_digest, lease_token, lease_expires_at, protocol_session_nonce, protocol_lane_nonce, terminal_json FROM review_lane_allocations WHERE session_id = ? AND generation = ? AND lane = ? ORDER BY attempt DESC LIMIT 1",
        )
        .get(session.id, request.generation, request.lane);
      if (!latest) {
        if (request.attempt !== 1 || request.retryPermit !== undefined)
          return { kind: "invalid", reason: "first lane admission must use attempt one without a retry permit" };
        return this.insertResumedAllocation(
          request,
          session.id,
          1,
          request.maxAttempts,
          request.snapshotDigest,
          undefined,
          timestamp,
        );
      }
      if (latest.snapshot_digest !== request.snapshotDigest)
        return { kind: "invalid", reason: "lane snapshot digest does not match the durable exact-head attempt" };
      const allocation: LaneAllocation = {
        id: latest.id,
        sessionId: latest.session_id,
        generation: latest.generation,
        lane: latest.lane,
        attempt: latest.attempt,
        maxAttempts: latest.max_attempts,
        state: latest.state,
        leaseToken: latest.lease_token ?? "",
        protocolSessionNonce: latest.protocol_session_nonce,
        protocolLaneNonce: latest.protocol_lane_nonce,
        snapshotDigest: latest.snapshot_digest,
      };
      if (latest.state === "SUCCEEDED") {
        if (!latest.terminal_json)
          return { kind: "invalid", reason: "successful lane has no durable completion artifact" };
        try {
          const artifact = JSON.parse(latest.terminal_json) as Record<string, unknown>;
          if (
            artifact === null ||
            typeof artifact !== "object" ||
            artifact.schemaVersion !== 1 ||
            artifact.allocationId !== latest.id ||
            artifact.generation !== String(latest.generation) ||
            artifact.lane !== latest.lane ||
            artifact.snapshotDigest !== latest.snapshot_digest ||
            !["COMPLETE", "INCONCLUSIVE"].includes(artifact.status as string)
          ) {
            return { kind: "invalid", reason: "successful lane artifact is foreign or malformed" };
          }
          return {
            kind: "adopted",
            allocation,
            artifact: artifact as unknown as import("../contracts/canonical.js").JsonValue,
          };
        } catch {
          return { kind: "invalid", reason: "successful lane has malformed durable completion artifact" };
        }
      }
      if (latest.state === "ALLOCATED" || latest.state === "RUNNING") {
        if (latest.lease_expires_at !== null && latest.lease_expires_at > timestamp)
          return { kind: "owned", allocation };
        const recovery = {
          category: "stale_reaped",
          priorState: latest.state,
          priorAllocationId: latest.id,
          observedAt: timestamp,
        } as const;
        const reaped = this.database.sqlite
          .query(
            "UPDATE review_lane_allocations SET state = 'FAILED', terminal_json = ?, error = ?, lease_token = NULL, lease_expires_at = NULL, updated_at = ?, finished_at = ? WHERE id = ? AND state IN ('ALLOCATED', 'RUNNING') AND (lease_expires_at IS NULL OR lease_expires_at <= ?)",
          )
          .run(
            canonicalizeJson(recovery),
            "Controller lane lease expired during durable resume",
            timestamp,
            timestamp,
            latest.id,
            timestamp,
          );
        if (reaped.changes !== 1) return { kind: "owned", allocation };
        this.recordLaneEvent(latest.id, "stale_reaped", recovery);
        latest.state = "FAILED";
        latest.lease_token = null;
        latest.lease_expires_at = null;
      }
      if (latest.attempt >= latest.max_attempts) {
        this.recordLaneEvent(latest.id, "budget_exhausted", {
          attempt: latest.attempt,
          maxAttempts: latest.max_attempts,
        });
        const detail = parseStoredJson(latest.terminal_json);
        return {
          kind: "exhausted",
          allocation: { ...allocation, state: "FAILED", leaseToken: "" },
          ...(detail === undefined ? {} : { detail }),
        };
      }
      if (request.retryPermit === undefined) {
        this.recordLaneEvent(latest.id, "resume_invalid", { reason: "retry permit required", attempt: latest.attempt });
        return { kind: "invalid", reason: "host retry permit is required" };
      }
      if (request.retryPermit !== true) {
        const permit = request.retryPermit as LaneRetryPermit;
        if (
          permit.allocationId !== latest.id ||
          permit.sessionId !== latest.session_id ||
          permit.generation !== latest.generation ||
          permit.lane !== latest.lane ||
          permit.attempt !== latest.attempt ||
          permit.snapshotDigest !== latest.snapshot_digest
        ) {
          this.recordLaneEvent(latest.id, "resume_invalid", { reason: "retry permit identity mismatch" });
          return { kind: "invalid", reason: "retry permit does not bind the current exact-head lane attempt" };
        }
      }
      return this.insertResumedAllocation(
        request,
        session.id,
        latest.attempt + 1,
        latest.max_attempts,
        latest.snapshot_digest,
        latest.id,
        timestamp,
      );
    });
  }

  private insertResumedAllocation(
    request: LaneResumeRequest,
    sessionId: string,
    attempt: number,
    maxAttempts: number,
    snapshotDigest: string,
    retryOf: string | undefined,
    timestamp: string,
  ): LaneResumeOutcome {
    const id = randomUUID();
    const leaseToken = randomUUID();
    const protocolSessionNonce = retryOf === undefined ? request.protocolSessionNonce : randomUUID();
    const protocolLaneNonce = retryOf === undefined ? request.protocolLaneNonce : randomUUID();
    this.database.sqlite
      .query(
        "INSERT INTO review_lane_allocations (id, session_id, generation, lane, attempt, max_attempts, state, protocol_session_nonce, protocol_lane_nonce, snapshot_digest, lease_token, lease_expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'ALLOCATED', ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        id,
        sessionId,
        request.generation,
        request.lane,
        attempt,
        maxAttempts,
        protocolSessionNonce,
        protocolLaneNonce,
        snapshotDigest,
        leaseToken,
        leaseExpiry(request.leaseMs ?? DEFAULT_LEASE_MS),
        timestamp,
        timestamp,
      );
    this.recordLaneEvent(id, "allocated", {
      attempt,
      maxAttempts,
      snapshotDigest,
      ...(retryOf === undefined ? {} : { retryOf, retryAdopted: true }),
    });
    return {
      kind: "admitted",
      allocation: {
        id,
        sessionId,
        generation: request.generation,
        lane: request.lane,
        attempt,
        maxAttempts,
        state: "ALLOCATED",
        leaseToken,
        protocolSessionNonce,
        protocolLaneNonce,
        snapshotDigest,
      },
    };
  }

  /** Host-side approval for a lane retry discovered during controller reconciliation. */
  createLaneRetryPermit(request: LaneAllocationRequest): LaneRetryPermit | undefined {
    if (
      !REVIEW_LANES.has(request.lane) ||
      !request.sessionId ||
      !request.taskId ||
      !/^[a-f0-9]{64}$/i.test(request.snapshotDigest)
    )
      return undefined;
    const session = this.database.sqlite
      .query<
        {
          id: string;
          task_id: string | null;
          state: string;
          job_id: string | null;
          repository_id: string;
          pull_request_number: number;
          head_sha: string;
          base_sha: string;
          preset_id: string;
          generation: number;
        },
        [string]
      >(
        "SELECT id, task_id, state, job_id, repository_id, pull_request_number, head_sha, base_sha, preset_id, generation FROM review_sessions WHERE id = ?",
      )
      .get(request.sessionId);
    if (
      !session ||
      session.task_id !== request.taskId ||
      (session.state !== "ADMITTED" && session.state !== "SYNTHESIZING") ||
      session.repository_id !== request.repositoryId ||
      session.pull_request_number !== request.pullRequestNumber ||
      session.head_sha !== request.headSha ||
      session.base_sha !== request.baseSha ||
      session.preset_id !== request.presetId ||
      session.generation !== request.generation
    )
      return undefined;
    const timestamp = now();
    if (request.jobId !== undefined) {
      if (session.job_id !== request.jobId) return undefined;
      const job = this.database.sqlite
        .query<
          {
            state: string;
            lease_expires_at: string | null;
            repository_id: string;
            pull_request_number: number;
            head_sha: string;
            base_sha: string;
          },
          [string]
        >(
          "SELECT state, lease_expires_at, repository_id, pull_request_number, head_sha, base_sha FROM review_jobs WHERE id = ?",
        )
        .get(request.jobId);
      if (
        !job ||
        job.state !== "RUNNING" ||
        !job.lease_expires_at ||
        job.lease_expires_at <= timestamp ||
        job.repository_id !== request.repositoryId ||
        job.pull_request_number !== request.pullRequestNumber ||
        job.head_sha !== request.headSha ||
        job.base_sha !== request.baseSha
      )
        return undefined;
    } else if (session.job_id !== null) return undefined;
    const latest = this.database.sqlite
      .query<
        {
          id: string;
          session_id: string;
          generation: number;
          lane: string;
          attempt: number;
          max_attempts: number;
          state: string;
          snapshot_digest: string;
        },
        [string, number, string]
      >(
        "SELECT id, session_id, generation, lane, attempt, max_attempts, state, snapshot_digest FROM review_lane_allocations WHERE session_id = ? AND generation = ? AND lane = ? ORDER BY attempt DESC LIMIT 1",
      )
      .get(request.sessionId, request.generation, request.lane);
    if (
      !latest ||
      (latest.state !== "FAILED" && latest.state !== "CANCELLED") ||
      latest.attempt >= latest.max_attempts ||
      latest.snapshot_digest !== request.snapshotDigest
    )
      return undefined;
    return {
      allocationId: latest.id,
      sessionId: latest.session_id,
      generation: latest.generation,
      lane: latest.lane,
      attempt: latest.attempt,
      snapshotDigest: latest.snapshot_digest,
    };
  }

  /** Records the SDK-issued controller identity as audit data, never protocol authority. */
  recordControllerSdkInternalSession(sessionId: string, sdkInternalSessionId: string): void {
    if (!sdkInternalSessionId) throw new TypeError("controller SDK internal session identity is required");
    const result = this.database.sqlite
      .query(
        "UPDATE review_sessions SET sdk_internal_session_id = ?, updated_at = ? WHERE id = ? AND state = 'ADMITTED'",
      )
      .run(sdkInternalSessionId, now(), sessionId);
    if (result.changes !== 1)
      throw new Error(`Controller session ${sessionId} cannot record SDK internal session audit`);
  }

  /** Atomically creates one generation/session task binding and one lane attempt. */
  admitLaneAllocation(request: LaneAllocationRequest): LaneAllocation | null {
    return this.database.transaction(() => {
      if (!REVIEW_LANES.has(request.lane)) throw new TypeError("lane admission is limited to A1-A5");
      if (
        !request.protocolSessionNonce ||
        !request.protocolLaneNonce ||
        !/^[a-f0-9]{64}$/i.test(request.snapshotDigest)
      ) {
        throw new TypeError(
          "lane admission requires reserved protocol authority nonces and an immutable snapshot digest",
        );
      }
      const timestamp = now();
      const existing = this.database.sqlite
        .query<
          { id: string; task_id: string | null; state: string; job_id: string | null },
          [string, number, string, string, string, number]
        >(
          "SELECT id, task_id, state, job_id FROM review_sessions WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND base_sha = ? AND preset_id = ? AND generation = ?",
        )
        .get(
          request.repositoryId,
          request.pullRequestNumber,
          request.headSha,
          request.baseSha,
          request.presetId,
          request.generation,
        );
      const sessionId = existing?.id ?? request.sessionId;
      if (existing && existing.task_id !== request.taskId)
        throw new Error(`Review session ${sessionId} is already bound to another task`);
      if (existing && request.jobId !== undefined && existing.job_id !== request.jobId)
        throw new Error(`Review session ${sessionId} is already bound to another review job`);
      if (existing?.state === "CANCELLED") return null;
      if (!existing) {
        if (request.jobId !== undefined) {
          const job = this.database.sqlite
            .query<
              { state: string; repository_id: string; pull_request_number: number; head_sha: string; base_sha: string },
              [string]
            >("SELECT state, repository_id, pull_request_number, head_sha, base_sha FROM review_jobs WHERE id = ?")
            .get(request.jobId);
          if (
            !job ||
            job.state !== "RUNNING" ||
            job.repository_id !== request.repositoryId ||
            job.pull_request_number !== request.pullRequestNumber ||
            job.head_sha !== request.headSha ||
            job.base_sha !== request.baseSha
          )
            return null;
        }
        this.database.sqlite
          .query(
            "INSERT INTO review_sessions (id, repository_id, pull_request_number, head_sha, base_sha, preset_id, generation, task_id, job_id, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'ADMITTED', ?, ?)",
          )
          .run(
            sessionId,
            request.repositoryId,
            request.pullRequestNumber,
            request.headSha,
            request.baseSha,
            request.presetId,
            request.generation,
            request.taskId,
            request.jobId ?? null,
            timestamp,
            timestamp,
          );
      }
      const present = this.database.sqlite
        .query<{ id: string }, [string, number, string, number]>(
          "SELECT id FROM review_lane_allocations WHERE session_id = ? AND generation = ? AND lane = ? AND attempt = ?",
        )
        .get(sessionId, request.generation, request.lane, request.attempt);
      if (present) return null;
      const id = randomUUID();
      const leaseToken = randomUUID();
      this.database.sqlite
        .query(
          "INSERT INTO review_lane_allocations (id, session_id, generation, lane, attempt, max_attempts, state, protocol_session_nonce, protocol_lane_nonce, snapshot_digest, lease_token, lease_expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'ALLOCATED', ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          id,
          sessionId,
          request.generation,
          request.lane,
          request.attempt,
          request.maxAttempts,
          request.protocolSessionNonce,
          request.protocolLaneNonce,
          request.snapshotDigest,
          leaseToken,
          leaseExpiry(request.leaseMs ?? DEFAULT_LEASE_MS),
          timestamp,
          timestamp,
        );
      this.recordLaneEvent(id, "allocated", {
        attempt: request.attempt,
        maxAttempts: request.maxAttempts,
        snapshotDigest: request.snapshotDigest,
      });
      return {
        id,
        sessionId,
        generation: request.generation,
        lane: request.lane,
        attempt: request.attempt,
        maxAttempts: request.maxAttempts,
        state: "ALLOCATED",
        leaseToken,
        protocolSessionNonce: request.protocolSessionNonce,
        protocolLaneNonce: request.protocolLaneNonce,
        snapshotDigest: request.snapshotDigest,
      };
    });
  }

  bindLaneProtocolNonces(
    allocationId: string,
    leaseToken: string,
    protocolSessionNonce: string,
    protocolLaneNonce: string,
  ): void {
    const result = this.database.sqlite
      .query(
        "UPDATE review_lane_allocations SET protocol_session_nonce = ?, protocol_lane_nonce = ?, state = 'RUNNING', updated_at = ? WHERE id = ? AND lease_token = ? AND state = 'ALLOCATED' AND lease_expires_at > ? AND protocol_session_nonce = ? AND protocol_lane_nonce = ?",
      )
      .run(
        protocolSessionNonce,
        protocolLaneNonce,
        now(),
        allocationId,
        leaseToken,
        now(),
        protocolSessionNonce,
        protocolLaneNonce,
      );
    if (result.changes !== 1) throw new Error(`Lane allocation ${allocationId} cannot bind protocol authority nonces`);
    this.recordLaneEvent(allocationId, "protocol_nonces_bound", { protocolSessionNonce, protocolLaneNonce });
  }

  /** The first child identity frame atomically binds the SDK lifecycle pair. */
  bindLaneSdkIdentity(allocationId: string, leaseToken: string, sdkSessionId: string, sdkTaskId: string): void {
    if (!sdkSessionId || !sdkTaskId) throw new TypeError("SDK session and task identities are required");
    const result = this.database.sqlite
      .query(
        "UPDATE review_lane_allocations SET sdk_session_id = ?, sdk_task_id = ?, state = 'RUNNING', updated_at = ? WHERE id = ? AND lease_token = ? AND state = 'ALLOCATED' AND lease_expires_at > ? AND sdk_session_id IS NULL AND sdk_task_id IS NULL",
      )
      .run(sdkSessionId, sdkTaskId, now(), allocationId, leaseToken, now());
    if (result.changes !== 1) throw new Error(`Lane allocation ${allocationId} cannot bind SDK lifecycle identity`);
    this.recordLaneEvent(allocationId, "sdk_identity_bound", { sdkSessionId, sdkTaskId });
  }

  heartbeatLaneAllocation(allocationId: string, leaseToken: string, leaseMs = DEFAULT_LEASE_MS): void {
    const result = this.database.sqlite
      .query(
        "UPDATE review_lane_allocations SET lease_expires_at = ?, updated_at = ? WHERE id = ? AND lease_token = ? AND state IN ('ALLOCATED', 'RUNNING') AND lease_expires_at > ?",
      )
      .run(leaseExpiry(leaseMs), now(), allocationId, leaseToken, now());
    if (result.changes !== 1) throw new Error(`Lane allocation ${allocationId} heartbeat failed`);
  }

  /** Records a terminal child event; its identity is mandatory and must be the prebound identity. */
  recordLaneTerminal(
    allocationId: string,
    leaseToken: string,
    state: Extract<ReviewLaneState, "SUCCEEDED" | "FAILED" | "CANCELLED">,
    detail: JsonValue,
    error: string | undefined,
    protocolSessionNonce: string,
    protocolLaneNonce: string,
    sdkSessionId: string,
    sdkTaskId: string,
  ): void {
    const timestamp = now();
    if (!protocolSessionNonce || !protocolLaneNonce || !sdkSessionId || !sdkTaskId)
      throw new TypeError("protocol and SDK identities are required for terminal events");
    const query = this.database.sqlite.query(
      "UPDATE review_lane_allocations SET state = ?, terminal_json = ?, error = ?, lease_token = NULL, lease_expires_at = NULL, updated_at = ?, finished_at = ? WHERE id = ? AND lease_token = ? AND state = 'RUNNING' AND lease_expires_at > ? AND protocol_session_nonce = ? AND protocol_lane_nonce = ? AND sdk_session_id = ? AND sdk_task_id = ?",
    );
    const bounded = state === "SUCCEEDED" ? detail : boundedLaneDetail(detail);
    const result = query.run(
      state,
      canonicalizeJson(bounded),
      error === undefined ? null : boundedLaneError(error),
      timestamp,
      timestamp,
      allocationId,
      leaseToken,
      timestamp,
      protocolSessionNonce,
      protocolLaneNonce,
      sdkSessionId,
      sdkTaskId,
    );
    if (result.changes !== 1) throw new Error(`Lane allocation ${allocationId} cannot transition to ${state}`);
    this.recordLaneEvent(allocationId, state.toLowerCase(), bounded);
  }

  /** A launcher failure consumes an unstarted reservation without accepting any child identity. */
  failLaneLaunch(allocationId: string, leaseToken: string, detail: JsonValue, error: string): void {
    const timestamp = now();
    const bounded = boundedLaneDetail(detail);
    const result = this.database.sqlite
      .query(
        "UPDATE review_lane_allocations SET state = 'FAILED', terminal_json = ?, error = ?, lease_token = NULL, lease_expires_at = NULL, updated_at = ?, finished_at = ? WHERE id = ? AND lease_token = ? AND state = 'ALLOCATED' AND lease_expires_at > ?",
      )
      .run(
        canonicalizeJson(bounded),
        boundedLaneError(error),
        timestamp,
        timestamp,
        allocationId,
        leaseToken,
        timestamp,
      );
    if (result.changes !== 1) throw new Error(`Lane allocation ${allocationId} cannot record launch failure`);
    this.recordLaneEvent(allocationId, "launch_failed", bounded);
  }

  /** A bound child failed before it emitted its terminal artifact. */
  failBoundLane(
    allocationId: string,
    leaseToken: string,
    detail: JsonValue,
    error: string,
    protocolSessionNonce: string,
    protocolLaneNonce: string,
    sdkSessionId: string,
    sdkTaskId: string,
  ): void {
    const timestamp = now();
    if (!protocolSessionNonce || !protocolLaneNonce || !sdkSessionId || !sdkTaskId)
      throw new TypeError("protocol and SDK identities are required for bound failure");
    const bounded = boundedLaneDetail(detail);
    const result = this.database.sqlite
      .query(
        "UPDATE review_lane_allocations SET state = 'FAILED', terminal_json = ?, error = ?, lease_token = NULL, lease_expires_at = NULL, updated_at = ?, finished_at = ? WHERE id = ? AND lease_token = ? AND state = 'RUNNING' AND lease_expires_at > ? AND protocol_session_nonce = ? AND protocol_lane_nonce = ? AND sdk_session_id = ? AND sdk_task_id = ?",
      )
      .run(
        canonicalizeJson(bounded),
        boundedLaneError(error),
        timestamp,
        timestamp,
        allocationId,
        leaseToken,
        timestamp,
        protocolSessionNonce,
        protocolLaneNonce,
        sdkSessionId,
        sdkTaskId,
      );
    if (result.changes !== 1) throw new Error(`Lane allocation ${allocationId} cannot record bound failure`);
    this.recordLaneEvent(allocationId, "bound_failed", bounded);
  }

  /** Consumes one failed attempt and allocates its next attempt only while its finite budget remains. */
  consumeLaneRetry(allocationId: string, nextLeaseMs = DEFAULT_LEASE_MS): LaneAllocation | null {
    return this.database.transaction(() => {
      const prior = this.database.sqlite
        .query<
          {
            session_id: string;
            generation: number;
            lane: string;
            attempt: number;
            max_attempts: number;
            state: string;
            snapshot_digest: string;
          },
          [string]
        >(
          "SELECT session_id, generation, lane, attempt, max_attempts, state, snapshot_digest FROM review_lane_allocations WHERE id = ?",
        )
        .get(allocationId);
      if (!prior || prior.state !== "FAILED" || prior.attempt >= prior.max_attempts) return null;
      const nextAttempt = prior.attempt + 1;
      const existing = this.database.sqlite
        .query<{ id: string }, [string, number, string, number]>(
          "SELECT id FROM review_lane_allocations WHERE session_id = ? AND generation = ? AND lane = ? AND attempt = ?",
        )
        .get(prior.session_id, prior.generation, prior.lane, nextAttempt);
      if (existing) return null;
      const timestamp = now();
      const id = randomUUID();
      const leaseToken = randomUUID();
      const protocolSessionNonce = randomUUID();
      const protocolLaneNonce = randomUUID();
      this.database.sqlite
        .query(
          "INSERT INTO review_lane_allocations (id, session_id, generation, lane, attempt, max_attempts, state, protocol_session_nonce, protocol_lane_nonce, snapshot_digest, lease_token, lease_expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'ALLOCATED', ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          id,
          prior.session_id,
          prior.generation,
          prior.lane,
          nextAttempt,
          prior.max_attempts,
          protocolSessionNonce,
          protocolLaneNonce,
          prior.snapshot_digest,
          leaseToken,
          leaseExpiry(nextLeaseMs),
          timestamp,
          timestamp,
        );
      this.recordLaneEvent(id, "allocated", { attempt: nextAttempt, retryOf: allocationId });
      return {
        id,
        sessionId: prior.session_id,
        generation: prior.generation,
        lane: prior.lane,
        attempt: nextAttempt,
        maxAttempts: prior.max_attempts,
        state: "ALLOCATED",
        leaseToken,
        protocolSessionNonce,
        protocolLaneNonce,
        snapshotDigest: prior.snapshot_digest,
      };
    });
  }

  allCurrentLanesSucceeded(sessionId: string, generation: number): boolean {
    const result = this.database.sqlite
      .query<{ lanes: number; incomplete: number }, [string, number]>(
        `SELECT COUNT(*) AS lanes,
        SUM(CASE WHEN current.state = 'SUCCEEDED' THEN 0 ELSE 1 END) AS incomplete
       FROM review_lane_allocations AS current
       WHERE current.session_id = ? AND current.generation = ?
         AND current.attempt = (SELECT MAX(newer.attempt) FROM review_lane_allocations AS newer WHERE newer.session_id = current.session_id AND newer.generation = current.generation AND newer.lane = current.lane)`,
      )
      .get(sessionId, generation);
    return result?.lanes === 5 && result?.incomplete === 0;
  }

  acceptSynthesis(sessionId: string, generation: number, synthesis: JsonValue): boolean {
    return this.database.transaction(() => {
      if (!this.allCurrentLanesSucceeded(sessionId, generation)) return false;
      const timestamp = now();
      return (
        this.database.sqlite
          .query(
            "UPDATE review_sessions SET state = 'SUCCEEDED', synthesis_json = ?, updated_at = ?, finished_at = ? WHERE id = ? AND generation = ? AND state IN ('ADMITTED', 'SYNTHESIZING')",
          )
          .run(canonicalizeJson(synthesis), timestamp, timestamp, sessionId, generation).changes === 1
      );
    });
  }

  cancelReviewGeneration(generation: ReviewGeneration, reason: string): boolean {
    return this.database.transaction(() => {
      const session =
        generation.jobId === undefined
          ? this.database.sqlite
              .query<{ id: string }, [string, number, string, string, string, number]>(
                "SELECT id FROM review_sessions WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND base_sha = ? AND preset_id = ? AND generation = ?",
              )
              .get(
                generation.repositoryId,
                generation.pullRequestNumber,
                generation.headSha,
                generation.baseSha,
                generation.presetId,
                generation.generation,
              )
          : this.database.sqlite
              .query<{ id: string }, [string, number, string]>(
                "SELECT id FROM review_sessions WHERE job_id = ? AND generation = ? AND preset_id = ?",
              )
              .get(generation.jobId, generation.generation, generation.presetId);
      if (!session) return false;
      const timestamp = now();
      this.database.sqlite
        .query(
          "UPDATE review_lane_allocations SET state = 'CANCELLED', error = ?, lease_token = NULL, lease_expires_at = NULL, updated_at = ?, finished_at = ? WHERE session_id = ? AND generation = ? AND state IN ('ALLOCATED', 'RUNNING')",
        )
        .run(reason, timestamp, timestamp, session.id, generation.generation);
      return (
        this.database.sqlite
          .query(
            "UPDATE review_sessions SET state = 'CANCELLED', cancellation_reason = ?, updated_at = ?, finished_at = ? WHERE id = ? AND state NOT IN ('SUCCEEDED', 'FAILED', 'CANCELLED')",
          )
          .run(reason, timestamp, timestamp, session.id).changes === 1
      );
    });
  }

  /** Terminalizes a controller generation after all lanes have exhausted their
   * bounded, transient-only retry budget; synthesis must not be attempted. */
  failReviewGeneration(generation: ReviewGeneration, reason: string, detail?: JsonValue): boolean {
    return this.database.transaction(() => {
      const session =
        generation.jobId === undefined
          ? this.database.sqlite
              .query<{ id: string }, [string, number, string, string, string, number]>(
                "SELECT id FROM review_sessions WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND base_sha = ? AND preset_id = ? AND generation = ?",
              )
              .get(
                generation.repositoryId,
                generation.pullRequestNumber,
                generation.headSha,
                generation.baseSha,
                generation.presetId,
                generation.generation,
              )
          : this.database.sqlite
              .query<{ id: string }, [string, number, string]>(
                "SELECT id FROM review_sessions WHERE job_id = ? AND generation = ? AND preset_id = ?",
              )
              .get(generation.jobId, generation.generation, generation.presetId);
      if (!session) return false;
      const timestamp = now();
      this.database.sqlite
        .query(
          "UPDATE review_sessions SET state = 'FAILED', cancellation_reason = COALESCE(cancellation_reason, ?), updated_at = ?, finished_at = CASE WHEN finished_at IS NULL THEN ? ELSE finished_at END WHERE id = ? AND state IN ('ADMITTED', 'SYNTHESIZING')",
        )
        .run(reason, timestamp, timestamp, session.id);
      this.appendAudit(generation.repositoryId, "review.generation.failed", session.id, {
        reason,
        ...(detail === undefined ? {} : { detail: boundedLaneDetail(detail) }),
      });
      return true;
    });
  }

  acceptReviewIngress(source: string, dedupeKey: string, payloadHash: string, sessionId?: string): boolean {
    return this.database.transaction(() => {
      const existing = this.database.sqlite
        .query<{ payload_hash: string }, [string, string]>(
          "SELECT payload_hash FROM review_ingress WHERE source = ? AND dedupe_key = ?",
        )
        .get(source, dedupeKey);
      if (existing) {
        if (existing.payload_hash !== payloadHash)
          throw new Error(`Review ingress ${source}:${dedupeKey} was replayed with a different payload hash`);
        return false;
      }
      this.database.sqlite
        .query(
          "INSERT INTO review_ingress (id, source, dedupe_key, payload_hash, session_id, received_at) VALUES (?, ?, ?, ?, ?, ?)",
        )
        .run(randomUUID(), source, dedupeKey, payloadHash, sessionId ?? null, now());
      return true;
    });
  }

  /** Atomically deduplicates ingress before admitting its durable controller work. */
  admitReviewIngress<T>(
    source: string,
    dedupeKey: string,
    payloadHash: string,
    admit: () => T,
    reopenTerminalDuplicate?: () => boolean,
  ): T | undefined {
    return this.database.transaction(() => {
      if (!this.acceptReviewIngress(source, dedupeKey, payloadHash)) {
        if (source !== "manual" || reopenTerminalDuplicate?.() !== true) return undefined;
        this.database.sqlite
          .query(
            "UPDATE review_ingress SET payload_hash = ?, session_id = NULL, received_at = ? WHERE source = ? AND dedupe_key = ?",
          )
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
    readonly lanes: readonly {
      readonly lane: "A1" | "A2" | "A3" | "A4" | "A5";
      readonly attempt: number;
      readonly maxAttempts: number;
      readonly state: string;
      readonly terminal: boolean;
      readonly diagnostic?: JsonValue;
    }[];
  }[] {
    const sessions = this.database.sqlite
      .query<
        {
          id: string;
          repository_id: string;
          pull_request_number: number;
          head_sha: string;
          base_sha: string;
          preset_id: string;
          generation: number;
          state: string;
        },
        [string | null, string | null]
      >(`SELECT id, repository_id, pull_request_number, head_sha, base_sha, preset_id, generation, state
      FROM review_sessions
      WHERE (? IS NULL OR repository_id = ?)
      ORDER BY updated_at DESC, id DESC
      LIMIT ${DASHBOARD_SESSION_LIMIT}`)
      .all(repositoryId ?? null, repositoryId ?? null);
    const lanes = this.database.sqlite.query<
      {
        lane: string;
        attempt: number;
        max_attempts: number;
        state: string;
        terminal_json: string | null;
        error: string | null;
      },
      [string]
    >(
      "SELECT lane, attempt, max_attempts, state, terminal_json, error FROM review_lane_allocations WHERE session_id = ? ORDER BY lane, attempt",
    );
    return sessions.map((session) => ({
      sessionId: session.id,
      repositoryId: session.repository_id,
      pullRequestNumber: session.pull_request_number,
      headSha: session.head_sha,
      baseSha: session.base_sha,
      presetId: session.preset_id,
      generation: session.generation,
      state: session.state,
      lanes: (["A1", "A2", "A3", "A4", "A5"] as const).map((lane) => {
        const attempts = lanes.all(session.id).filter((candidate) => candidate.lane === lane);
        const current = attempts.at(-1);
        return current === undefined
          ? { lane, attempt: 0, maxAttempts: 0, state: "PENDING", terminal: false }
          : (() => {
              const diagnostic = laneDiagnosticProjection(current.state, current.terminal_json, current.error);
              return {
                lane,
                attempt: current.attempt,
                maxAttempts: current.max_attempts,
                state: current.state,
                terminal: current.state === "SUCCEEDED" || current.state === "FAILED" || current.state === "CANCELLED",
                ...(diagnostic === undefined ? {} : { diagnostic }),
              };
            })();
      }),
    }));
  }

  cancelReviewSession(sessionId: string, reason: string): boolean {
    return this.database.transaction(() => {
      const session = this.database.sqlite
        .query<
          {
            repository_id: string;
            pull_request_number: number;
            head_sha: string;
            base_sha: string;
            preset_id: string;
            generation: number;
            job_id: string | null;
          },
          [string]
        >(
          "SELECT repository_id, pull_request_number, head_sha, base_sha, preset_id, generation, job_id FROM review_sessions WHERE id = ?",
        )
        .get(sessionId);
      if (!session) return false;
      const committed =
        session.job_id === null
          ? this.database.sqlite
              .query<
                { id: string },
                [string, number, string, string]
              >(`SELECT actions.id FROM action_reservations AS actions
            JOIN review_jobs AS jobs ON jobs.id = actions.owner_job_id
            WHERE actions.repository_id = ? AND actions.pull_request_number = ? AND actions.head_sha = ?
              AND jobs.base_sha = ? AND actions.owner_job_epoch = jobs.evidence_epoch
              AND actions.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED','ABSENT')`)
              .get(session.repository_id, session.pull_request_number, session.head_sha, session.base_sha)
          : this.database.sqlite
              .query<{ id: string }, [string]>(`SELECT actions.id FROM action_reservations AS actions
            JOIN review_jobs AS jobs ON jobs.id = actions.owner_job_id
            WHERE actions.owner_job_id = ? AND actions.owner_job_epoch = jobs.evidence_epoch
              AND actions.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED','ABSENT')`)
              .get(session.job_id);
      if (committed) return false;
      const cancelled = this.cancelReviewGeneration(
        {
          ...(session.job_id === null ? {} : { jobId: session.job_id }),
          repositoryId: session.repository_id,
          pullRequestNumber: session.pull_request_number,
          headSha: session.head_sha,
          baseSha: session.base_sha,
          presetId: session.preset_id,
          generation: session.generation,
        },
        reason,
      );
      if (!cancelled) return false;
      if (session.job_id !== null) {
        this.database.sqlite
          .query(
            "UPDATE review_runs SET state = 'CANCELLED', finished_at = ?, error = ? WHERE state = 'RUNNING' AND job_id = ?",
          )
          .run(now(), reason, session.job_id);
        this.database.sqlite
          .query(
            "UPDATE review_jobs SET state = 'CANCELLED', finished_at = ?, error = ?, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE id = ? AND state IN ('QUEUED', 'RUNNING')",
          )
          .run(now(), reason, session.job_id);
      }
      return cancelled;
    });
  }

  private recordLaneEvent(allocationId: string, eventType: string, detail: JsonValue): void {
    this.database.sqlite
      .query(
        "INSERT INTO review_lane_events (id, lane_allocation_id, event_type, detail_json, created_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(randomUUID(), allocationId, eventType, canonicalizeJson(detail), now());
  }

  listLegacyPublicationStaleCandidates(limit = 25): readonly LegacyPublicationStaleCandidate[] {
    if (!Number.isSafeInteger(limit) || limit < 1)
      throw new TypeError("legacy publication migration limit must be a positive safe integer");
    const timestamp = now();
    const rows = this.database.sqlite
      .query<any, [string, number]>(`SELECT id, legacy_job_id, action_snapshot_json, intent_snapshot_json,
        publication_committed_at, body_digest, marker_digest, publication_target, classification
      FROM legacy_publication_forensics_v49
      WHERE classification = 'LEGACY_READ_ONLY_RECONCILING' AND reconciled_at IS NULL
        AND (reconciliation_token IS NULL OR reconciliation_lease_expires_at <= ?)
      ORDER BY created_at, id LIMIT ?`)
      .all(timestamp, Math.min(limit, 500));
    return rows.flatMap((row: any) => {
      const action = parseStoredJson(row.action_snapshot_json);
      const intent = parseStoredJson(row.intent_snapshot_json);
      if (!action || !intent || Array.isArray(action) || Array.isArray(intent)) return [];
      const a = action as Record<string, JsonValue>;
      const i = intent as Record<string, JsonValue>;
      if (
        typeof row.legacy_job_id !== "string" ||
        typeof i.repository_id !== "string" ||
        typeof i.pull_request_number !== "number" ||
        typeof i.head_sha !== "string" ||
        typeof i.base_sha !== "string" ||
        typeof i.review_config_id !== "string" ||
        typeof i.evidence_epoch !== "string" ||
        typeof i.action_key !== "string" ||
        (i.verdict !== "APPROVED" && i.verdict !== "CHANGES_REQUESTED") ||
        typeof i.body !== "string" ||
        (row.publication_target !== "formal_review" && row.publication_target !== "pr_comment")
      )
        return [];
      const reconciliationToken = randomUUID();
      const claimed = this.database.sqlite
        .query(`UPDATE legacy_publication_forensics_v49
          SET reconciliation_token = ?, reconciliation_lease_expires_at = ?
          WHERE id = ? AND reconciled_at IS NULL
            AND (reconciliation_token IS NULL OR reconciliation_lease_expires_at <= ?)`)
        .run(reconciliationToken, leaseExpiry(DEFAULT_LEASE_MS), row.id, timestamp).changes;
      if (claimed !== 1) return [];
      const historicalDetail: JsonValue = {
        forensicId: row.id,
        classification: row.classification,
        bodyDigest: row.body_digest,
        markerDigest: row.marker_digest,
        publicationTarget: row.publication_target,
        reconciliationToken,
      };
      return [
        {
          jobId: row.legacy_job_id,
          repositoryId: i.repository_id,
          pullRequestNumber: i.pull_request_number,
          headSha: i.head_sha,
          baseSha: i.base_sha,
          reviewConfigId: i.review_config_id,
          priority: 0,
          requestedAt: "1970-01-01T00:00:00.000Z",
          error: "Formal review publication became stale" as const,
          ...(row.publication_committed_at === null ? {} : { publicationCommittedAt: row.publication_committed_at }),
          evidenceEpoch: i.evidence_epoch,
          ...(typeof i.request_epoch === "string" ? { requestEpoch: i.request_epoch } : {}),
          ...(typeof i.ci_fingerprint === "string" ? { ciFingerprint: i.ci_fingerprint } : {}),
          ...(typeof i.policy_digest === "string" ? { policyDigest: i.policy_digest } : {}),
          historicalDetail,
          publicationTarget: row.publication_target,
          actions: [
            {
              actionKey: i.action_key,
              state: a.state === "AMBIGUOUS" ? "AMBIGUOUS" : "RESERVED",
              jobId: row.legacy_job_id,
              evidenceEpoch: i.evidence_epoch,
              ...(a.detail === undefined ? {} : { detail: a.detail }),
            },
          ],
          intents: [
            {
              id: typeof i.id === "string" ? i.id : row.id,
              actionKey: i.action_key,
              state: "AMBIGUOUS",
              evidenceEpoch: i.evidence_epoch,
              baseSha: i.base_sha,
              reviewConfigId: i.review_config_id,
              ...(typeof i.policy_digest === "string" ? { policyDigest: i.policy_digest } : {}),
              ...(typeof i.request_epoch === "string" ? { requestEpoch: i.request_epoch } : {}),
              ...(typeof i.ci_fingerprint === "string" ? { ciFingerprint: i.ci_fingerprint } : {}),
              verdict: i.verdict,
              body: i.body,
              jobId: row.legacy_job_id,
            },
          ],
        },
      ];
    });
  }

  classifyLegacyPublicationStaleCandidate(
    candidate: LegacyPublicationStaleCandidate,
  ): LegacyPublicationStaleLocalClassification {
    const intent = candidate.intents.length === 1 ? candidate.intents[0] : undefined;
    const detail = candidate.historicalDetail;
    if (intent && detail && typeof detail === "object" && !Array.isArray(detail)) {
      const proof = detail as Record<string, JsonValue>;
      if (
        typeof proof.bodyDigest === "string" &&
        typeof proof.markerDigest === "string" &&
        (proof.publicationTarget === "formal_review" || proof.publicationTarget === "pr_comment")
      )
        return {
          kind: "reconciling",
          actionKey: intent.actionKey,
          verdict: intent.verdict,
          body: intent.body,
          evidenceEpoch: intent.evidenceEpoch,
          publicationTarget: proof.publicationTarget,
          detail,
        };
    }
    return {
      kind: "unprovable",
      code: "legacy_publication_unprovable",
      detail: { phase: "reconciliation", code: "legacy_publication_unprovable" },
    };
  }

  applyLegacyPublicationStaleDecision(
    jobId: string,
    decision: LegacyPublicationStaleLocalClassification | LegacyPublicationStaleRemoteDecision,
  ): LegacyPublicationStaleMigrationOutcome {
    const detail =
      "detail" in decision && decision.detail && typeof decision.detail === "object" && !Array.isArray(decision.detail)
        ? (decision.detail as Record<string, JsonValue>)
        : undefined;
    const reconciliationToken = detail?.reconciliationToken;
    if (typeof reconciliationToken !== "string") return "live_conflict";
    return this.database.transaction(() => {
      if (decision.kind === "defer") {
        const released = this.database.sqlite
          .query(`UPDATE legacy_publication_forensics_v49 SET reconciliation_token = NULL,
            reconciliation_lease_expires_at = NULL WHERE legacy_job_id = ? AND reconciled_at IS NULL
            AND classification = 'LEGACY_READ_ONLY_RECONCILING' AND reconciliation_token = ?`)
          .run(jobId, reconciliationToken).changes;
        return released === 1 ? "deferred" : "already_applied";
      }
      const timestamp = now();
      const classification =
        decision.kind === "publication_observed" ? "LEGACY_VERIFIED_CONFIRMED" : "LEGACY_PUBLICATION_UNPROVABLE";
      const changed = this.database.sqlite
        .query(`UPDATE legacy_publication_forensics_v49 SET reconciled_at = ?, reconciliation_token = NULL,
          reconciliation_lease_expires_at = NULL, classification = ? WHERE legacy_job_id = ? AND reconciled_at IS NULL
          AND classification = 'LEGACY_READ_ONLY_RECONCILING' AND reconciliation_token = ?`)
        .run(timestamp, classification, jobId, reconciliationToken).changes;
      if (changed === 0) return "already_applied";
      if (decision.kind === "publication_observed") {
        this.database.sqlite
          .query(`UPDATE review_jobs SET state = 'COMPLETED', finished_at = ?, error = NULL,
          completion_code = 'publication_reconciled' WHERE id = ? AND state IN ('FAILED','CANCELLED')`)
          .run(timestamp, jobId);
        return "resolved";
      }
      this.database.sqlite
        .query(`UPDATE review_jobs SET state = 'FAILED', finished_at = ?,
        error = 'legacy_publication_unprovable', completion_code = 'legacy_publication_unprovable'
        WHERE id = ? AND state IN ('FAILED','CANCELLED')`)
        .run(timestamp, jobId);
      return "terminal";
    });
  }

  getQualityReviewStore(): ReviewQualityStore {
    return new ReviewQualityStore(this.database);
  }

  getQualityReviewClaim(job: ReviewJob): { readonly startedAt: number } {
    if (
      !job.claimToken ||
      !job.evidenceEpoch ||
      !job.policyDigest ||
      !job.observedDescriptionDigest ||
      !job.projectionDigest
    )
      throw new Error("Quality review requires a complete live job claim");
    const claim = this.database.sqlite
      .query<
        {
          started_at: string;
          job_started_at: string;
        },
        [
          string,
          string,
          string,
          string,
          number,
          string,
          string,
          string,
          string,
          string | null,
          string | null,
          string,
          string,
          string,
          string,
        ]
      >(`
      SELECT runs.started_at, jobs.started_at AS job_started_at FROM review_jobs jobs
      JOIN review_runs runs ON runs.id = jobs.claim_token AND runs.job_id = jobs.id
      WHERE jobs.id = ? AND jobs.claim_token = ? AND jobs.evidence_epoch = ?
        AND jobs.repository_id = ? AND jobs.pull_request_number = ? AND jobs.head_sha = ? AND jobs.base_sha = ?
        AND jobs.review_config_id = ? AND jobs.policy_digest = ? AND jobs.request_epoch IS ? AND jobs.ci_fingerprint IS ?
        AND jobs.observed_description_digest = ? AND jobs.projection_digest = ? AND jobs.request_authority = ?
        AND jobs.state = 'RUNNING' AND jobs.lease_expires_at > ?
        AND runs.state = 'RUNNING' AND runs.finished_at IS NULL AND runs.evidence_epoch = jobs.evidence_epoch
        AND runs.request_epoch IS jobs.request_epoch AND runs.ci_fingerprint IS jobs.ci_fingerprint
    `)
      .get(
        job.id,
        job.claimToken,
        job.evidenceEpoch,
        job.repositoryId,
        job.pullRequestNumber,
        job.headSha,
        job.baseSha,
        job.reviewConfigId,
        job.policyDigest,
        job.requestEpoch ?? null,
        job.ciFingerprint ?? null,
        job.observedDescriptionDigest,
        job.projectionDigest,
        job.requestAuthority ?? "assignment",
        now(),
      );
    const startedAt = claim === null ? NaN : Date.parse(claim.started_at);
    if (
      !claim ||
      !Number.isSafeInteger(startedAt) ||
      startedAt < 0 ||
      startedAt > Date.now() ||
      Date.parse(claim.job_started_at) !== startedAt
    )
      throw new Error("Quality review job/run claim is no longer current");
    return { startedAt };
  }

  getQualityPublicationState(
    runId: string,
    sealDigest: string,
  ): {
    readonly state: PublicationActionStateV2;
    readonly intentId: string;
    readonly actionId: string;
  } | null {
    const row = this.database.sqlite
      .query<
        {
          state: PublicationActionStateV2;
          intent_id: string;
          action_id: string;
        },
        [string, string]
      >(`SELECT action.state, intent.id AS intent_id, action.id AS action_id
      FROM review_quality_publication_sources source
      JOIN review_publication_intents intent ON intent.id = source.publication_intent_id
      JOIN action_reservations action ON action.publication_intent_id = intent.id
        AND action.identity_digest = intent.identity_digest AND action.action_key = intent.action_key
      WHERE source.quality_run_id = ? AND source.seal_digest = ? AND source.purged_at IS NULL
        AND intent.channel = 'review' AND intent.quality_purged_at IS NULL`)
      .get(runId, sealDigest);
    if (!row || !this.publicationSourceCurrentV2(row.intent_id)) return null;
    return { state: row.state, intentId: row.intent_id, actionId: row.action_id };
  }

  materializePublicationIntentV2(
    input: PublicationIntentV2Identity & {
      readonly body: string;
      readonly sourceQualityRunId?: string;
      readonly sourceSealDigest?: string;
      readonly sourceAuthority?: PublishedQualityAuthority;
    },
  ): { readonly intentId: string; readonly actionId: string; readonly identityDigest: string; readonly body?: string } {
    const identityDigest = publicationIdentityDigestV2(input);
    const actionKey = publicationActionKeyV2(input);
    const marker = publicationMarkerV2(input);
    const bodyDigest = publicationBodyDigestV2(input.body);
    assertPublicationPayloadV2(input, actionKey, marker, input.body, bodyDigest);
    return this.database.transaction(() => {
      let authority: PublishedQualityAuthority | null = null;
      if (input.channel === "review") {
        if (!input.sourceQualityRunId || !input.sourceSealDigest || !input.sourceAuthority)
          throw new PublicationIdentityConflictError();
        const retained = this.database.sqlite
          .query<{ run_id: string }, [string, number]>(
            "SELECT run_id FROM review_quality_runs WHERE run_id = ? AND status = 'SEALED_NO_POST' AND purged_at IS NULL AND purge_after > ?",
          )
          .get(input.sourceQualityRunId, Date.now());
        if (!retained) throw new PublicationIdentityConflictError();
        authority = new ReviewQualityStore(this.database).readPublicationAuthority(
          input.sourceQualityRunId,
          input.sourceSealDigest,
        );
        if (
          authority === null ||
          canonicalizeJson(authority as unknown as JsonValue) !==
            canonicalizeJson(input.sourceAuthority as unknown as JsonValue) ||
          !this.qualityPublicationInputMatchesV2(input, authority)
        )
          throw new PublicationIdentityConflictError();
      } else if (
        input.sourceQualityRunId !== undefined ||
        input.sourceSealDigest !== undefined ||
        input.sourceAuthority !== undefined
      ) {
        throw new PublicationIdentityConflictError();
      }
      const sourceJson = authority === null ? null : canonicalizeJson(authority as unknown as JsonValue);
      const existing = this.database.sqlite
        .query<
          {
            id: string;
            request_epoch: string | null;
            ci_fingerprint: string | null;
            review_config_id: string;
            policy_digest: string;
            observed_description_digest: string;
            projection_digest: string;
            description_snapshot_key: string;
            body: string;
            body_digest: string;
            action_key: string;
            marker: string;
            source_json: string | null;
          },
          [string]
        >(
          `SELECT intent.id, intent.request_epoch, intent.ci_fingerprint, intent.review_config_id, intent.policy_digest,
          intent.observed_description_digest, intent.projection_digest, intent.description_snapshot_key, intent.body,
          intent.body_digest, intent.action_key, intent.marker, source.source_json FROM review_publication_intents intent
          LEFT JOIN review_quality_publication_sources source ON source.publication_intent_id = intent.id WHERE intent.identity_digest = ?`,
        )
        .get(identityDigest);
      const intentId = existing?.id ?? randomUUID();
      if (
        existing &&
        (existing.request_epoch !== (input.requestEpoch ?? null) ||
          existing.ci_fingerprint !== (input.ciFingerprint ?? null) ||
          existing.review_config_id !== input.reviewConfigId ||
          existing.policy_digest !== input.policyDigest ||
          existing.observed_description_digest !== input.observedDescriptionDigest ||
          existing.projection_digest !== input.projectionDigest ||
          existing.description_snapshot_key !== input.descriptionSnapshotKey ||
          existing.body !== input.body ||
          existing.body_digest !== bodyDigest ||
          existing.action_key !== actionKey ||
          existing.marker !== marker ||
          existing.source_json !== sourceJson ||
          !this.publicationSourceCurrentV2(intentId))
      )
        throw new PublicationIdentityConflictError();
      if (!existing) {
        this.database.sqlite
          .query(`INSERT INTO review_publication_intents (id, identity_version, identity_digest, channel, repository_id, pull_request_number, head_sha, base_sha, verdict, evidence_epoch, request_epoch, ci_fingerprint, review_config_id, policy_digest, observed_description_digest, projection_digest, description_snapshot_key, action_key, marker, body, body_digest, state, created_at, updated_at)
        VALUES (?, 2, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?)`)
          .run(
            intentId,
            identityDigest,
            input.channel,
            input.repositoryId,
            input.pullRequestNumber,
            input.headSha,
            input.baseSha,
            input.verdict,
            input.evidenceEpoch,
            input.requestEpoch ?? null,
            input.ciFingerprint ?? null,
            input.reviewConfigId,
            input.policyDigest,
            input.observedDescriptionDigest,
            input.projectionDigest,
            input.descriptionSnapshotKey,
            actionKey,
            marker,
            input.body,
            bodyDigest,
            now(),
            now(),
          );
        if (authority !== null)
          this.database.sqlite
            .query(`INSERT INTO review_quality_publication_sources
              (publication_intent_id, quality_run_id, seal_digest, admission_digest, body_digest, target, comment_reason, viewer_login, source_json, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(
              intentId,
              authority.qualityRunId,
              authority.sealDigest,
              authority.admissionDigest,
              bodyDigest,
              authority.publicationTarget,
              authority.commentReason ?? null,
              authority.viewerLogin,
              sourceJson,
              now(),
            );
      }
      const action = this.database.sqlite
        .query<
          {
            id: string;
            identity_digest: string;
            repository_id: string;
            pull_request_number: number;
            head_sha: string;
            action_key: string;
          },
          [string]
        >(
          "SELECT id, identity_digest, repository_id, pull_request_number, head_sha, action_key FROM action_reservations WHERE publication_intent_id = ?",
        )
        .get(intentId);
      if (
        action &&
        (action.identity_digest !== identityDigest ||
          action.repository_id !== input.repositoryId ||
          action.pull_request_number !== input.pullRequestNumber ||
          action.head_sha !== input.headSha ||
          action.action_key !== actionKey)
      )
        throw new PublicationIdentityConflictError();
      if (existing && !action) throw new PublicationIdentityConflictError();
      const actionId = action?.id ?? randomUUID();
      if (!action)
        this.database.sqlite
          .query(`INSERT INTO action_reservations (id, publication_intent_id, identity_digest, repository_id, pull_request_number, head_sha, action_key, state, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?)`)
          .run(
            actionId,
            intentId,
            identityDigest,
            input.repositoryId,
            input.pullRequestNumber,
            input.headSha,
            actionKey,
            now(),
            now(),
          );
      return { intentId, actionId, identityDigest, body: input.body };
    });
  }

  private qualityPublicationInputMatchesV2(
    input: PublicationIntentV2Identity & { readonly body: string },
    authority: PublishedQualityAuthority,
  ): boolean {
    const identity = authority.identity;
    return (
      input.channel === "review" &&
      identity.channel === "review" &&
      input.repositoryId === identity.repositoryId &&
      input.pullRequestNumber === identity.pullRequestNumber &&
      input.headSha === identity.headSha &&
      input.baseSha === identity.baseSha &&
      input.verdict === identity.verdict &&
      input.evidenceEpoch === identity.evidenceEpoch &&
      input.requestEpoch === identity.requestEpoch &&
      input.ciFingerprint === identity.ciFingerprint &&
      input.reviewConfigId === identity.reviewConfigId &&
      input.policyDigest === identity.policyDigest &&
      input.observedDescriptionDigest === identity.observedDescriptionDigest &&
      input.projectionDigest === identity.projectionDigest &&
      input.descriptionSnapshotKey === identity.descriptionSnapshotKey &&
      input.body === buildQualityPublicationBody(authority)
    );
  }

  /** The stored production seal is authority, not the original analysis claim's current state. */
  private publicationSourceCurrentV2(
    intentId: string,
    expected?: {
      readonly target?: PublicationTarget;
      readonly owner?: { readonly jobId: string; readonly jobEpoch: string; readonly jobClaimToken: string };
      readonly requireOwner?: boolean;
    },
  ): boolean {
    const row = this.database.sqlite
      .query<
        {
          channel: "review" | "ci_failure";
          repository_id: string;
          pull_request_number: number;
          head_sha: string;
          base_sha: string;
          verdict: "APPROVED" | "CHANGES_REQUESTED";
          evidence_epoch: string;
          request_epoch: string | null;
          ci_fingerprint: string | null;
          review_config_id: string;
          policy_digest: string;
          observed_description_digest: string;
          projection_digest: string;
          description_snapshot_key: string;
          body: string;
          body_digest: string;
          identity_digest: string;
          action_key: string;
          marker: string;
          quality_run_id: string | null;
          seal_digest: string | null;
          admission_digest: string | null;
          source_body_digest: string | null;
          target: string | null;
          comment_reason: string | null;
          viewer_login: string | null;
          source_json: string | null;
          owner_job_id: string | null;
          owner_job_epoch: string | null;
          owner_claim_token: string | null;
          publication_target: string | null;
        },
        [string, number]
      >(`SELECT intent.*, source.quality_run_id, source.seal_digest, source.admission_digest,
        source.body_digest AS source_body_digest, source.target, source.comment_reason, source.viewer_login,
        source.source_json, action.owner_job_id, action.owner_job_epoch, action.owner_claim_token, action.publication_target
        FROM review_publication_intents intent
        LEFT JOIN review_quality_publication_sources source ON source.publication_intent_id = intent.id
        LEFT JOIN review_quality_runs quality ON quality.run_id = source.quality_run_id
        LEFT JOIN action_reservations action ON action.publication_intent_id = intent.id
        WHERE intent.id = ? AND intent.source_tree_id IS NULL AND intent.source_snapshot_digest IS NULL
          AND intent.accepted_synthesis_digest IS NULL AND intent.quality_purged_at IS NULL
          AND (intent.channel = 'ci_failure' OR (source.source_json IS NOT NULL AND source.purged_at IS NULL
            AND quality.purged_at IS NULL AND quality.status = 'SEALED_NO_POST' AND quality.purge_after > ?))`)
      .get(intentId, Date.now());
    if (!row) return false;
    const input = {
      channel: row.channel,
      repositoryId: row.repository_id,
      pullRequestNumber: row.pull_request_number,
      headSha: row.head_sha,
      baseSha: row.base_sha,
      verdict: row.verdict,
      evidenceEpoch: row.evidence_epoch,
      ...(row.request_epoch === null ? {} : { requestEpoch: row.request_epoch }),
      ...(row.ci_fingerprint === null ? {} : { ciFingerprint: row.ci_fingerprint }),
      reviewConfigId: row.review_config_id,
      policyDigest: row.policy_digest,
      observedDescriptionDigest: row.observed_description_digest,
      projectionDigest: row.projection_digest,
      descriptionSnapshotKey: row.description_snapshot_key,
      body: row.body,
    };
    try {
      assertPublicationPayloadV2(input, row.action_key, row.marker, row.body, row.body_digest);
      if (publicationIdentityDigestV2(input) !== row.identity_digest) return false;
      if (row.channel === "ci_failure") return row.quality_run_id === null && row.publication_target !== "pr_comment";
      if (row.quality_run_id === null || row.seal_digest === null) return false;
      const authority = new ReviewQualityStore(this.database).readPublicationAuthority(
        row.quality_run_id,
        row.seal_digest,
      );
      if (
        authority === null ||
        !this.qualityPublicationInputMatchesV2(input, authority) ||
        row.source_json !== canonicalizeJson(authority as unknown as JsonValue) ||
        row.admission_digest !== authority.admissionDigest ||
        row.source_body_digest !== row.body_digest ||
        row.target !== authority.publicationTarget ||
        row.comment_reason !== (authority.commentReason ?? null) ||
        row.viewer_login !== authority.viewerLogin ||
        (expected?.target !== undefined && expected.target !== authority.publicationTarget) ||
        (row.publication_target !== null && row.publication_target !== authority.publicationTarget)
      )
        return false;
      if (expected?.requireOwner && expected.owner === undefined) return false;
      if (
        expected?.owner !== undefined &&
        (expected.owner.jobId !== authority.owner.jobId ||
          expected.owner.jobEpoch !== authority.owner.jobEpoch ||
          expected.owner.jobClaimToken !== authority.owner.jobClaimToken)
      )
        return false;
      if (
        (row.owner_job_id !== null || row.owner_job_epoch !== null || row.owner_claim_token !== null) &&
        (row.owner_job_id !== authority.owner.jobId ||
          row.owner_job_epoch !== authority.owner.jobEpoch ||
          row.owner_claim_token !== authority.owner.jobClaimToken)
      )
        return false;
      if (row.publication_target !== null && row.owner_job_id === null) return false;
      return true;
    } catch {
      return false;
    }
  }

  /** Only the original terminal publication-pending execution may publish without its analysis lease. */
  private publicationOwnerPendingV2(
    intentId: string,
    owner: { readonly jobId: string; readonly jobEpoch: string; readonly jobClaimToken: string },
  ): boolean {
    return (
      this.database.sqlite
        .query<{ id: string }, [string, string, string, string]>(`
      SELECT jobs.id FROM review_publication_intents intent
      JOIN review_quality_publication_sources source ON source.publication_intent_id = intent.id
      JOIN review_quality_production_admissions admission ON admission.quality_run_id = source.quality_run_id
        AND admission.admission_digest = source.admission_digest AND admission.purged_at IS NULL
      JOIN review_jobs jobs ON jobs.id = admission.job_id
      JOIN review_runs runs ON runs.id = admission.job_claim_token AND runs.job_id = jobs.id
      WHERE intent.id = ? AND intent.channel = 'review' AND jobs.id = ? AND jobs.evidence_epoch = ? AND runs.id = ?
        AND jobs.state = 'FAILED' AND jobs.completion_code = 'publication_pending' AND jobs.claim_token IS NULL
        AND runs.state = 'FAILED' AND runs.outcome_kind = 'publication_reconciliation'
        AND runs.outcome_code = 'publication_pending' AND runs.phase = 'publication' AND runs.finished_at IS NOT NULL
        AND runs.evidence_epoch = jobs.evidence_epoch AND runs.request_epoch IS jobs.request_epoch
        AND runs.ci_fingerprint IS jobs.ci_fingerprint AND admission.evidence_epoch = jobs.evidence_epoch
        AND jobs.evidence_epoch = intent.evidence_epoch AND jobs.request_epoch IS intent.request_epoch
        AND jobs.ci_fingerprint IS intent.ci_fingerprint AND jobs.repository_id = intent.repository_id
        AND jobs.pull_request_number = intent.pull_request_number AND jobs.head_sha = intent.head_sha
        AND jobs.base_sha = intent.base_sha AND jobs.review_config_id = intent.review_config_id
        AND jobs.policy_digest = intent.policy_digest AND jobs.observed_description_digest = intent.observed_description_digest
        AND jobs.projection_digest = intent.projection_digest
        AND jobs.request_authority = json_extract(admission.admission_json, '$.requestAuthority')
        AND NOT EXISTS (SELECT 1 FROM review_runs newer WHERE newer.job_id = jobs.id AND newer.attempt > runs.attempt)
    `)
        .get(intentId, owner.jobId, owner.jobEpoch, owner.jobClaimToken) != null
    );
  }

  /** Select existing publication work; reservePublicationIntentV2 is the atomic lease acquisition. */
  claimReadyPublicationWork(limit: number): readonly PublicationReadyWorkItem[] {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new TypeError("publication work limit must be positive");
    return this.database.transaction(() => {
      const rows = this.database.sqlite
        .query<
          {
            intent_id: string;
            action_id: string;
            quality_run_id: string;
            seal_digest: string;
          },
          [string, number, number]
        >(`SELECT intent.id AS intent_id, action.id AS action_id, source.quality_run_id, source.seal_digest
        FROM review_publication_intents intent
        JOIN action_reservations action ON action.publication_intent_id = intent.id
          AND action.identity_digest = intent.identity_digest AND action.action_key = intent.action_key
        JOIN review_quality_publication_sources source ON source.publication_intent_id = intent.id
        JOIN review_quality_runs quality ON quality.run_id = source.quality_run_id
        JOIN review_quality_production_admissions admission ON admission.quality_run_id = quality.run_id
        JOIN review_jobs jobs ON jobs.id = admission.job_id
        WHERE intent.channel = 'review' AND intent.state IN ('PENDING','DEFERRED')
          AND action.state IN ('PENDING','DEFERRED') AND action.publication_target IS NULL AND action.post_fenced_at IS NULL
          AND (intent.retry_not_before IS NULL OR intent.retry_not_before <= ?)
          AND intent.quality_purged_at IS NULL AND source.source_json IS NOT NULL AND source.purged_at IS NULL
          AND quality.status = 'SEALED_NO_POST' AND quality.purged_at IS NULL AND quality.purge_after > ?
          AND jobs.state = 'FAILED' AND jobs.completion_code = 'publication_pending' AND jobs.claim_token IS NULL
        ORDER BY intent.created_at, intent.id LIMIT ?`)
        .all(now(), Date.now(), Math.min(limit, 500));
      return rows.flatMap((row) => {
        if (!this.publicationSourceCurrentV2(row.intent_id)) return [];
        const sourceAuthority = new ReviewQualityStore(this.database).readPublicationAuthority(
          row.quality_run_id,
          row.seal_digest,
        );
        if (!sourceAuthority || !this.publicationOwnerPendingV2(row.intent_id, sourceAuthority.owner)) return [];
        return [{ intentId: row.intent_id, actionId: row.action_id, sourceAuthority }];
      });
    });
  }

  /** Erase expired private publication bodies, retaining immutable action and seal tombstones. */
  purgeQualityPublicationArtifacts(): number {
    const at = Date.now();
    return this.database.transaction(() => {
      const rows = this.database.sqlite
        .query<{ publication_intent_id: string }, [number]>(`
        SELECT source.publication_intent_id FROM review_quality_publication_sources source
        JOIN review_quality_runs quality ON quality.run_id = source.quality_run_id
        JOIN review_publication_intents intent ON intent.id = source.publication_intent_id
        WHERE quality.status <> 'RUNNING' AND quality.purge_after <= ? AND source.purged_at IS NULL
          AND intent.channel = 'review' AND intent.quality_purged_at IS NULL
          AND intent.source_tree_id IS NULL AND intent.source_snapshot_digest IS NULL AND intent.accepted_synthesis_digest IS NULL
      `)
        .all(at);
      for (const row of rows) {
        const intent = this.database.sqlite
          .query(
            "UPDATE review_publication_intents SET body = '', quality_purged_at = ? WHERE id = ? AND quality_purged_at IS NULL",
          )
          .run(at, row.publication_intent_id).changes;
        const source = this.database.sqlite
          .query(
            "UPDATE review_quality_publication_sources SET source_json = NULL, purged_at = ? WHERE publication_intent_id = ? AND purged_at IS NULL",
          )
          .run(at, row.publication_intent_id).changes;
        if (intent !== 1 || source !== 1) throw new Error("Quality publication retention CAS failed");
      }
      return rows.length;
    });
  }

  reservePublicationIntentV2(
    intentId: string,
    actionId: string,
    owner?: { readonly jobId: string; readonly jobEpoch: string; readonly jobClaimToken: string },
    leaseMs = DEFAULT_LEASE_MS,
  ): ActionReservation | null {
    return this.database.transaction(() => {
      if (!this.publicationSourceCurrentV2(intentId, { ...(owner === undefined ? {} : { owner }), requireOwner: true }))
        return null;
      const pendingOwner = owner !== undefined && this.publicationOwnerPendingV2(intentId, owner);
      const token = randomUUID();
      const timestamp = now();
      const updated = this.database.sqlite
        .query(`UPDATE action_reservations SET state = 'RESERVED', claim_token = ?, reserved_at = ?, heartbeat_at = ?, lease_expires_at = ?, owner_job_id = ?, owner_job_epoch = ?, owner_claim_token = ?, updated_at = ?
        WHERE id = ? AND publication_intent_id = ? AND publication_target IS NULL AND state IN ('PENDING','DEFERRED')
          AND EXISTS (SELECT 1 FROM review_publication_intents AS intents WHERE intents.id = ? AND intents.state IN ('PENDING','DEFERRED')
            AND intents.identity_digest = action_reservations.identity_digest AND intents.action_key = action_reservations.action_key
            AND (intents.retry_not_before IS NULL OR intents.retry_not_before <= ?))
          AND (? IS NULL OR EXISTS (
            SELECT 1 FROM review_jobs AS jobs JOIN review_publication_intents AS intents ON intents.id = ?
            WHERE jobs.id = ? AND jobs.evidence_epoch = ? AND jobs.claim_token = ? AND jobs.evidence_epoch = intents.evidence_epoch
              AND jobs.repository_id = intents.repository_id AND jobs.pull_request_number = intents.pull_request_number
              AND jobs.head_sha = intents.head_sha AND jobs.base_sha = intents.base_sha
              AND jobs.review_config_id = intents.review_config_id AND jobs.policy_digest = intents.policy_digest
              AND jobs.state = 'RUNNING' AND jobs.claim_token IS NOT NULL AND jobs.lease_expires_at > ?
          ) OR ? = 1)`)
        .run(
          token,
          timestamp,
          timestamp,
          leaseExpiry(leaseMs),
          owner?.jobId ?? null,
          owner?.jobEpoch ?? null,
          owner?.jobClaimToken ?? null,
          timestamp,
          actionId,
          intentId,
          intentId,
          timestamp,
          owner?.jobId ?? null,
          intentId,
          owner?.jobId ?? null,
          owner?.jobEpoch ?? null,
          owner?.jobClaimToken ?? null,
          timestamp,
          pendingOwner ? 1 : 0,
        );
      if (updated.changes !== 1) return null;
      this.database.sqlite
        .query(
          "UPDATE review_publication_intents SET state = 'ACTIVE', updated_at = ? WHERE id = ? AND state IN ('PENDING','DEFERRED')",
        )
        .run(timestamp, intentId);
      return { claimToken: token };
    });
  }

  publicationActionIsActiveV2(intentId: string, actionId: string): boolean {
    if (!this.publicationSourceCurrentV2(intentId)) return false;
    const row = this.database.sqlite
      .query<{ state: string }, [string, string]>(
        "SELECT state FROM action_reservations WHERE id = ? AND publication_intent_id = ?",
      )
      .get(actionId, intentId);
    return (
      row !== null &&
      row !== undefined &&
      new Set(["RESERVED", "POST_FENCED", "AMBIGUOUS", "RECONCILING", "CONFIRMED"]).has(row.state)
    );
  }

  fencePublicationV2(input: {
    readonly intentId: string;
    readonly actionId: string;
    readonly identityDigest: string;
    readonly actionKey: string;
    readonly bodyDigest: string;
    readonly claimToken: string;
    readonly target: PublicationTarget;
  }): boolean {
    const timestamp = now();
    return this.database.transaction(() => {
      if (!this.publicationSourceCurrentV2(input.intentId, { target: input.target })) return false;
      const owner = this.database.sqlite
        .query<
          {
            owner_job_id: string | null;
            owner_job_epoch: string | null;
            owner_claim_token: string | null;
          },
          [string, string]
        >(
          "SELECT owner_job_id, owner_job_epoch, owner_claim_token FROM action_reservations WHERE id = ? AND publication_intent_id = ?",
        )
        .get(input.actionId, input.intentId);
      const pendingOwner =
        owner?.owner_job_id != null &&
        owner.owner_job_epoch !== null &&
        owner.owner_claim_token !== null &&
        this.publicationOwnerPendingV2(input.intentId, {
          jobId: owner.owner_job_id,
          jobEpoch: owner.owner_job_epoch,
          jobClaimToken: owner.owner_claim_token,
        });
      return (
        this.database.sqlite
          .query(`UPDATE action_reservations SET state = 'POST_FENCED', publication_target = ?, post_fenced_at = ?, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL, detail_json = ?, updated_at = ?
      WHERE id = ? AND publication_intent_id = ? AND identity_digest = ? AND action_key = ? AND state = 'RESERVED' AND publication_target IS NULL AND claim_token = ? AND lease_expires_at > ?
        AND EXISTS (
          SELECT 1 FROM review_publication_intents AS intents JOIN repositories ON repositories.id = intents.repository_id
          WHERE intents.id = ? AND intents.identity_digest = ? AND intents.action_key = ? AND intents.body_digest = ?
            AND intents.state = 'ACTIVE' AND repositories.enabled = 1
            AND repositories.review_config_id = intents.review_config_id
            AND repositories.policy_digest = intents.policy_digest
            AND EXISTS (
              SELECT 1 FROM review_description_snapshots AS descriptions
              WHERE descriptions.repository_id = intents.repository_id AND descriptions.pull_request_number = intents.pull_request_number
                AND descriptions.head_sha = intents.head_sha AND descriptions.base_sha = intents.base_sha
                AND descriptions.observed_description_digest = intents.observed_description_digest
                AND descriptions.projection_digest = intents.projection_digest
                AND intents.description_snapshot_key = intents.repository_id || ':' || intents.pull_request_number || ':' || intents.head_sha || ':' || intents.base_sha || ':' || intents.observed_description_digest
                AND NOT EXISTS (
                  SELECT 1 FROM review_description_snapshots AS newer_descriptions
                  WHERE newer_descriptions.repository_id = descriptions.repository_id
                    AND newer_descriptions.pull_request_number = descriptions.pull_request_number
                    AND newer_descriptions.head_sha = descriptions.head_sha
                    AND (newer_descriptions.observed_at > descriptions.observed_at
                      OR (newer_descriptions.observed_at = descriptions.observed_at AND newer_descriptions.rowid > descriptions.rowid))
                )
            )
            AND (
              (action_reservations.owner_job_id IS NULL AND intents.channel = 'ci_failure' AND intents.ci_fingerprint IS NOT NULL
                AND intents.request_epoch IS NOT NULL
                AND repositories.review_config_id = intents.review_config_id
                AND repositories.policy_digest = intents.policy_digest
                AND EXISTS (
                  SELECT 1 FROM review_requests AS requests
                  WHERE requests.repository_id = intents.repository_id AND requests.pull_request_number = intents.pull_request_number
                    AND requests.head_sha = intents.head_sha AND requests.cleared_at IS NULL
                    AND COALESCE(requests.request_epoch, requests.requested_at, requests.observed_at) = intents.request_epoch
                )
                AND EXISTS (
                  SELECT 1 FROM ci_snapshots AS ci
                  WHERE ci.repository_id = intents.repository_id AND ci.pull_request_number = intents.pull_request_number
                    AND ci.head_sha = intents.head_sha AND ci.running = 0 AND ci.status = 'FAILED'
                    AND ci.authorization_fingerprint = intents.ci_fingerprint
                    AND NOT EXISTS (SELECT 1 FROM ci_snapshots AS newer WHERE newer.repository_id = ci.repository_id AND newer.pull_request_number = ci.pull_request_number AND newer.rowid > ci.rowid)
                ))
              OR EXISTS (
                SELECT 1 FROM review_jobs AS jobs
                WHERE jobs.id = action_reservations.owner_job_id
                  AND jobs.evidence_epoch = action_reservations.owner_job_epoch
                  AND jobs.evidence_epoch = intents.evidence_epoch
                  AND jobs.repository_id = intents.repository_id AND jobs.pull_request_number = intents.pull_request_number
                  AND jobs.head_sha = intents.head_sha AND jobs.base_sha = intents.base_sha
                  AND jobs.review_config_id = intents.review_config_id AND jobs.policy_digest = intents.policy_digest
                  AND jobs.request_epoch IS intents.request_epoch AND jobs.ci_fingerprint IS intents.ci_fingerprint
                  AND jobs.observed_description_digest = intents.observed_description_digest
                  AND jobs.projection_digest = intents.projection_digest
                  AND ((jobs.state = 'RUNNING' AND jobs.claim_token = action_reservations.owner_claim_token
                    AND jobs.claim_token IS NOT NULL AND jobs.lease_expires_at > ?) OR ? = 1)
                  AND (jobs.request_authority = 'manual' OR (
                    EXISTS (
                      SELECT 1 FROM ci_snapshots AS ci
                      WHERE ci.repository_id = intents.repository_id AND ci.pull_request_number = intents.pull_request_number
                        AND ci.head_sha = intents.head_sha AND ci.running = 0
                        AND (repositories.require_passed_ci = 0 OR ci.status = 'PASSED')
                        AND (intents.ci_fingerprint IS NULL OR ci.authorization_fingerprint = intents.ci_fingerprint)
                        AND NOT EXISTS (SELECT 1 FROM ci_snapshots AS newer WHERE newer.repository_id = ci.repository_id AND newer.pull_request_number = ci.pull_request_number AND newer.rowid > ci.rowid)
                    )
                    AND EXISTS (
                      SELECT 1 FROM review_requests AS requests
                      WHERE requests.repository_id = intents.repository_id AND requests.pull_request_number = intents.pull_request_number
                        AND requests.head_sha = intents.head_sha AND requests.cleared_at IS NULL
                        AND COALESCE(requests.request_epoch, requests.requested_at, requests.observed_at) = intents.request_epoch
                    )
                  ))
              )
            )
        )`)
          .run(
            input.target,
            timestamp,
            canonicalizeJson({ event: "post-fenced", actionId: input.actionId, target: input.target }),
            timestamp,
            input.actionId,
            input.intentId,
            input.identityDigest,
            input.actionKey,
            input.claimToken,
            timestamp,
            input.intentId,
            input.identityDigest,
            input.actionKey,
            input.bodyDigest,
            timestamp,
            pendingOwner ? 1 : 0,
          ).changes === 1
      );
    });
  }

  deferPublicationReservationV2(
    intentId: string,
    actionId: string,
    claimToken: string,
    retryNotBefore: string,
    error: string,
  ): boolean {
    const timestamp = now();
    return this.database.transaction(() => {
      if (!this.publicationSourceCurrentV2(intentId)) return false;
      const changed = this.database.sqlite
        .query(
          "UPDATE action_reservations SET state = 'DEFERRED', claim_token = NULL, heartbeat_at = NULL, lease_expires_at = NULL, last_error = ?, updated_at = ? WHERE id = ? AND publication_intent_id = ? AND state = 'RESERVED' AND publication_target IS NULL AND claim_token = ?",
        )
        .run(error, timestamp, actionId, intentId, claimToken).changes;
      if (changed !== 1) return false;
      this.database.sqlite
        .query(
          "UPDATE review_publication_intents SET state = 'DEFERRED', retry_count = retry_count + 1, retry_not_before = ?, last_error = ?, updated_at = ? WHERE id = ? AND state = 'ACTIVE'",
        )
        .run(retryNotBefore, error, timestamp, intentId);
      return true;
    });
  }

  releasePublicationReservationV2(intentId: string, actionId: string, claimToken: string): boolean {
    const timestamp = now();
    return this.database.transaction(() => {
      if (!this.publicationSourceCurrentV2(intentId)) return false;
      const changed = this.database.sqlite
        .query(
          "UPDATE action_reservations SET state = 'RELEASED', released_at = ?, claim_token = NULL, heartbeat_at = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ? AND publication_intent_id = ? AND state = 'RESERVED' AND publication_target IS NULL AND claim_token = ?",
        )
        .run(timestamp, timestamp, actionId, intentId, claimToken).changes;
      if (changed !== 1) return false;
      this.database.sqlite
        .query(
          "UPDATE review_publication_intents SET state = 'RELEASED', released_at = ?, updated_at = ? WHERE id = ? AND state = 'ACTIVE'",
        )
        .run(timestamp, timestamp, intentId);
      return true;
    });
  }

  markPublicationPostAmbiguousV2(
    intentId: string,
    actionId: string,
    target: PublicationTarget,
    detail?: JsonValue,
  ): boolean {
    const timestamp = now();
    return this.database.transaction(() => {
      if (!this.publicationSourceCurrentV2(intentId, { target })) return false;
      return (
        this.database.sqlite
          .query(
            "UPDATE action_reservations SET state = 'AMBIGUOUS', claim_token = NULL, heartbeat_at = NULL, lease_expires_at = NULL, detail_json = COALESCE(?, detail_json), updated_at = ? WHERE id = ? AND publication_intent_id = ? AND state = 'POST_FENCED' AND publication_target = ?",
          )
          .run(detail === undefined ? null : canonicalizeJson(detail), timestamp, actionId, intentId, target)
          .changes === 1
      );
    });
  }

  /** Completes only the exact sealed action; no job/global state is authority. */
  confirmPublicationPostV2(input: {
    readonly intentId: string;
    readonly actionId: string;
    readonly identityDigest: string;
    readonly publicationTarget: PublicationTarget;
  }): boolean {
    const timestamp = now();
    return this.database.transaction(() => {
      if (!this.publicationSourceCurrentV2(input.intentId, { target: input.publicationTarget })) return false;
      const changed = this.database.sqlite
        .query(`UPDATE action_reservations SET state = 'CONFIRMED', confirmed_at = ?, updated_at = ?, detail_json = ?
        WHERE id = ? AND publication_intent_id = ? AND identity_digest = ? AND state = 'POST_FENCED' AND publication_target = ?`)
        .run(
          timestamp,
          timestamp,
          canonicalizeJson({ event: "post-confirmed", actionId: input.actionId, target: input.publicationTarget }),
          input.actionId,
          input.intentId,
          input.identityDigest,
          input.publicationTarget,
        ).changes;
      if (changed !== 1) return false;
      const intentChanged = this.database.sqlite
        .query(
          "UPDATE review_publication_intents SET state = 'CONFIRMED', confirmed_at = ?, updated_at = ? WHERE id = ? AND identity_digest = ? AND state = 'ACTIVE'",
        )
        .run(timestamp, timestamp, input.intentId, input.identityDigest).changes;
      if (intentChanged !== 1) throw new Error("confirmed publication intent conflict");
      const proof = this.database.sqlite
        .query<
          {
            owner_job_id: string | null;
            owner_claim_token: string | null;
            owner_job_epoch: string | null;
            verdict: "APPROVED" | "CHANGES_REQUESTED";
            channel: "review" | "ci_failure";
          },
          [string, string]
        >(`SELECT action.owner_job_id, action.owner_claim_token, action.owner_job_epoch, publication.verdict, publication.channel
        FROM action_reservations action JOIN review_publication_intents publication ON publication.id = action.publication_intent_id
        WHERE action.id = ? AND publication.id = ? AND action.state = 'CONFIRMED' AND publication.state = 'CONFIRMED'
          AND action.identity_digest = publication.identity_digest AND action.action_key = publication.action_key`)
        .get(input.actionId, input.intentId);
      if (proof == null) throw new Error("confirmed publication lost its exact owner proof");
      if (proof.owner_job_id === null || proof.owner_job_epoch === null || proof.owner_claim_token === null) {
        if (
          proof.owner_job_id !== null ||
          proof.owner_job_epoch !== null ||
          proof.owner_claim_token !== null ||
          proof.channel === "review"
        )
          throw new Error("confirmed publication has a partial owner tuple");
        return true;
      }
      const detail = canonicalizeJson({
        phase: "publication",
        code: "publication_confirmed",
        actionId: input.actionId,
        intentId: input.intentId,
      });
      const jobCompleted = this.database.sqlite
        .query(`UPDATE review_jobs SET state = 'COMPLETED', finished_at = ?, error = NULL, completion_code = 'completed_publication', heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL
        WHERE id = ? AND evidence_epoch = ? AND state IN ('RUNNING','FAILED','CANCELLED') AND (state <> 'RUNNING' OR claim_token = ?)`)
        .run(timestamp, proof.owner_job_id, proof.owner_job_epoch, proof.owner_claim_token).changes;
      if (jobCompleted !== 1) throw new Error("confirmed publication did not complete its exact owner job");
      const runCompleted = this.database.sqlite
        .query(`UPDATE review_runs SET state = 'COMPLETED', finished_at = ?, verdict = ?, detail_json = ?, error = NULL,
        outcome_kind = 'completed_publication', outcome_code = 'publication_confirmed', phase = 'publication'
        WHERE id = ? AND job_id = ? AND evidence_epoch = ? AND state IN ('RUNNING','FAILED','CANCELLED')`)
        .run(
          timestamp,
          proof.verdict,
          detail,
          proof.owner_claim_token,
          proof.owner_job_id,
          proof.owner_job_epoch,
        ).changes;
      if (runCompleted !== 1) throw new Error("confirmed publication did not complete its exact owner run");
      return true;
    });
  }

  claimPublicationReconciliationWork(limit: number): readonly PublicationReconciliationWorkItem[] {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new TypeError("reconciliation limit must be positive");
    const reconciliationQuiescentAt = new Date(Date.now() - 900_000).toISOString();
    return this.database.transaction(() =>
      this.database.sqlite
        .query<
          any,
          [string, string, number, number]
        >(`SELECT a.id AS action_id, a.publication_intent_id AS intent_id, a.identity_digest, a.publication_target, a.owner_job_id, a.owner_job_epoch,
      i.channel, i.repository_id, i.pull_request_number, i.head_sha, i.base_sha, i.verdict, i.action_key, i.marker, i.body, i.body_digest, i.evidence_epoch, i.request_epoch, i.ci_fingerprint, i.review_config_id, i.policy_digest, i.description_snapshot_key, i.observed_description_digest, i.projection_digest, source.quality_run_id, source.seal_digest, source.viewer_login
      FROM action_reservations a JOIN review_publication_intents i ON i.id = a.publication_intent_id AND i.identity_digest = a.identity_digest AND i.action_key = a.action_key
      LEFT JOIN review_quality_publication_sources source ON source.publication_intent_id = i.id
      LEFT JOIN review_quality_runs quality ON quality.run_id = source.quality_run_id
      WHERE ((a.state = 'AMBIGUOUS' AND (json_extract(a.detail_json, '$.absenceObservedAt') IS NULL OR a.updated_at <= ?)) OR (a.state = 'RECONCILING' AND a.reconciliation_lease_expires_at <= ?))
        AND a.publication_target IN ('formal_review','comment_review')
        AND i.quality_purged_at IS NULL
        AND (i.channel = 'ci_failure' OR (source.source_json IS NOT NULL AND source.purged_at IS NULL
          AND quality.status = 'SEALED_NO_POST' AND quality.purged_at IS NULL AND quality.purge_after > ?))
        ORDER BY a.updated_at, a.id LIMIT ?`)
        .all(reconciliationQuiescentAt, now(), Date.now(), Math.min(limit, 500))
        .flatMap((row: any) => {
          if (!this.publicationSourceCurrentV2(row.intent_id, { target: row.publication_target })) return [];
          const token = randomUUID();
          const timestamp = now();
          const claimed =
            this.database.sqlite
              .query(
                "UPDATE action_reservations SET state = 'RECONCILING', reconciliation_token = ?, reconciliation_lease_expires_at = ?, updated_at = ? WHERE id = ? AND publication_intent_id = ? AND identity_digest = ? AND publication_target = ? AND (state = 'AMBIGUOUS' OR (state = 'RECONCILING' AND reconciliation_lease_expires_at <= ?))",
              )
              .run(
                token,
                leaseExpiry(DEFAULT_LEASE_MS),
                timestamp,
                row.action_id,
                row.intent_id,
                row.identity_digest,
                row.publication_target,
                timestamp,
              ).changes === 1;
          if (!claimed) return [];
          return [
            {
              reconciliationToken: token,
              actionId: row.action_id,
              intentId: row.intent_id,
              actionState: "RECONCILING",
              publicationTarget: row.publication_target,
              identityDigest: row.identity_digest,
              channel: row.channel,
              repositoryId: row.repository_id,
              pullRequestNumber: row.pull_request_number,
              headSha: row.head_sha,
              baseSha: row.base_sha,
              verdict: row.verdict,
              actionKey: row.action_key,
              marker: row.marker,
              body: row.body,
              bodyDigest: row.body_digest,
              evidenceEpoch: row.evidence_epoch,
              reviewConfigId: row.review_config_id,
              policyDigest: row.policy_digest,
              descriptionSnapshotKey: row.description_snapshot_key,
              observedDescriptionDigest: row.observed_description_digest,
              projectionDigest: row.projection_digest,
              ...(row.request_epoch === null ? {} : { requestEpoch: row.request_epoch }),
              ...(row.ci_fingerprint === null ? {} : { ciFingerprint: row.ci_fingerprint }),
              ...(row.owner_job_id === null ? {} : { ownerJobId: row.owner_job_id }),
              ...(row.owner_job_epoch === null ? {} : { ownerJobEpoch: row.owner_job_epoch }),
              ...(row.quality_run_id === null ? {} : { sourceQualityRunId: row.quality_run_id }),
              ...(row.seal_digest === null ? {} : { sourceSealDigest: row.seal_digest }),
              ...(row.viewer_login === null ? {} : { admittedViewerLogin: row.viewer_login }),
            } as PublicationReconciliationWorkItem,
          ];
        }),
    );
  }

  applyPublicationReconciliationObservation(
    input: Pick<
      PublicationReconciliationWorkItem,
      "reconciliationToken" | "actionId" | "intentId" | "identityDigest" | "publicationTarget"
    > & { readonly observation: PublicationReconciliationObservation },
  ): "confirmed" | "absent" | "inconclusive" | "conflict" {
    return this.database.transaction(() => {
      if (!this.publicationSourceCurrentV2(input.intentId, { target: input.publicationTarget })) return "conflict";
      const timestamp = now();
      if (input.observation === "NOT_OBSERVED") {
        const current = this.database.sqlite
          .query<{ detail_json: string | null }, [string, string, string]>(
            "SELECT detail_json FROM action_reservations WHERE id = ? AND publication_intent_id = ? AND reconciliation_token = ? AND state = 'RECONCILING'",
          )
          .get(input.actionId, input.intentId, input.reconciliationToken);
        if (current == null) return "conflict";
        const detail = parseStoredJson(current.detail_json);
        if (
          detail === undefined ||
          Array.isArray(detail) ||
          detail === null ||
          typeof detail !== "object" ||
          !("absenceObservedAt" in detail)
        ) {
          const deferred = this.database.sqlite
            .query(
              "UPDATE action_reservations SET state = 'AMBIGUOUS', reconciliation_token = NULL, reconciliation_lease_expires_at = NULL, detail_json = ?, updated_at = ? WHERE id = ? AND publication_intent_id = ? AND identity_digest = ? AND publication_target = ? AND state = 'RECONCILING' AND reconciliation_token = ?",
            )
            .run(
              canonicalizeJson({
                phase: "reconciliation",
                code: "publication_absence_unconfirmed",
                absenceObservedAt: timestamp,
              }),
              timestamp,
              input.actionId,
              input.intentId,
              input.identityDigest,
              input.publicationTarget,
              input.reconciliationToken,
            );
          return deferred.changes === 1 ? "inconclusive" : "conflict";
        }
      }
      const state =
        input.observation === "MATCH" ? "CONFIRMED" : input.observation === "NOT_OBSERVED" ? "ABSENT" : "AMBIGUOUS";
      const result = this.database.sqlite
        .query(`UPDATE action_reservations SET state = ?, reconciliation_token = NULL, reconciliation_lease_expires_at = NULL, confirmed_at = CASE WHEN ? = 'CONFIRMED' THEN ? ELSE confirmed_at END, absent_at = CASE WHEN ? = 'ABSENT' THEN ? ELSE absent_at END, updated_at = ?
        WHERE id = ? AND publication_intent_id = ? AND identity_digest = ? AND publication_target = ? AND state = 'RECONCILING' AND reconciliation_token = ?`)
        .run(
          state,
          state,
          timestamp,
          state,
          timestamp,
          timestamp,
          input.actionId,
          input.intentId,
          input.identityDigest,
          input.publicationTarget,
          input.reconciliationToken,
        );
      if (result.changes !== 1) return "conflict";
      if (state === "CONFIRMED" || state === "ABSENT") {
        const authority = this.database.sqlite
          .query<
            {
              owner_job_id: string | null;
              owner_job_epoch: string | null;
              owner_claim_token: string | null;
              channel: "review" | "ci_failure";
              verdict: "APPROVED" | "CHANGES_REQUESTED";
            },
            [string, string, string, string]
          >(
            `SELECT actions.owner_job_id, actions.owner_job_epoch, actions.owner_claim_token, intents.channel, intents.verdict
            FROM action_reservations AS actions
            JOIN review_publication_intents AS intents ON intents.id = actions.publication_intent_id
              AND intents.identity_digest = actions.identity_digest AND intents.action_key = actions.action_key
            WHERE actions.id = ? AND actions.publication_intent_id = ? AND actions.identity_digest = ? AND actions.publication_target = ?`,
          )
          .get(input.actionId, input.intentId, input.identityDigest, input.publicationTarget);
        if (!authority) throw new Error("publication reconciliation action authority disappeared");
        if (
          authority.channel === "review" &&
          (authority.owner_job_id === null ||
            authority.owner_job_epoch === null ||
            authority.owner_claim_token === null)
        )
          throw new Error("native publication reconciliation lacks exact owner authority");
        const intent = this.database.sqlite
          .query(
            "UPDATE review_publication_intents SET state = ?, confirmed_at = CASE WHEN ? = 'CONFIRMED' THEN ? ELSE confirmed_at END, absent_at = CASE WHEN ? = 'ABSENT' THEN ? ELSE absent_at END, updated_at = ? WHERE id = ? AND identity_digest = ? AND state = 'ACTIVE'",
          )
          .run(state, state, timestamp, state, timestamp, timestamp, input.intentId, input.identityDigest);
        if (intent.changes !== 1) throw new Error("publication reconciliation intent conflict");
        if (authority.channel === "review" && authority.owner_job_id !== null && authority.owner_job_epoch !== null) {
          if (authority.owner_claim_token === null)
            throw new Error("native publication reconciliation owner run is absent");
          if (state === "CONFIRMED") {
            const job = this.database.sqlite
              .query(
                "UPDATE review_jobs SET state = 'COMPLETED', finished_at = ?, error = NULL, completion_code = 'completed_publication', retry_not_before = NULL, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE id = ? AND evidence_epoch = ? AND state IN ('RUNNING','FAILED','CANCELLED') AND (state <> 'RUNNING' OR claim_token = ?)",
              )
              .run(timestamp, authority.owner_job_id, authority.owner_job_epoch, authority.owner_claim_token).changes;
            const run = this.database.sqlite
              .query(
                "UPDATE review_runs SET state = 'COMPLETED', finished_at = ?, verdict = ?, error = NULL, outcome_kind = 'completed_publication', outcome_code = 'publication_reconciled', phase = 'publication' WHERE id = ? AND job_id = ? AND evidence_epoch = ? AND state IN ('RUNNING','FAILED','CANCELLED')",
              )
              .run(
                timestamp,
                authority.verdict,
                authority.owner_claim_token,
                authority.owner_job_id,
                authority.owner_job_epoch,
              ).changes;
            if (job !== 1 || run !== 1)
              throw new Error("publication reconciliation did not complete its exact owner tuple");
          } else {
            const job = this.database.sqlite
              .query(
                "UPDATE review_jobs SET state = 'FAILED', finished_at = ?, error = 'publication_not_observed', completion_code = 'publication_absent', retry_not_before = NULL, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE id = ? AND evidence_epoch = ? AND state IN ('RUNNING','FAILED','CANCELLED') AND (state <> 'RUNNING' OR claim_token = ?)",
              )
              .run(timestamp, authority.owner_job_id, authority.owner_job_epoch, authority.owner_claim_token).changes;
            const run = this.database.sqlite
              .query(
                "UPDATE review_runs SET state = 'FAILED', finished_at = ?, error = 'publication_not_observed', outcome_kind = 'terminal_non_publication', outcome_code = 'publication_absent', phase = 'publication' WHERE id = ? AND job_id = ? AND evidence_epoch = ? AND state IN ('RUNNING','FAILED','CANCELLED')",
              )
              .run(timestamp, authority.owner_claim_token, authority.owner_job_id, authority.owner_job_epoch).changes;
            if (job !== 1 || run !== 1)
              throw new Error("publication absence did not terminalize its exact owner tuple");
          }
        }
      }
      return input.observation === "MATCH"
        ? "confirmed"
        : input.observation === "NOT_OBSERVED"
          ? "absent"
          : "inconclusive";
    });
  }

  enqueueOutbox(topic: string, payload: JsonValue, availableAt = now()): string {
    const id = randomUUID();
    this.database.sqlite
      .query(
        "INSERT INTO outbox (id, topic, payload_json, state, available_at, created_at) VALUES (?, ?, ?, 'PENDING', ?, ?)",
      )
      .run(id, topic, canonicalizeJson(payload), availableAt, now());
    return id;
  }
  claimNextOutboxMessage(leaseMs = DEFAULT_LEASE_MS): OutboxMessage | null {
    return this.database.transaction(() => {
      const message = this.database.sqlite
        .query<{ id: string; topic: string; payload_json: string; attempts: number }, [string]>(
          "SELECT id, topic, payload_json, attempts FROM outbox WHERE state = 'PENDING' AND available_at <= ? ORDER BY available_at, id LIMIT 1",
        )
        .get(now());
      if (!message) return null;
      const timestamp = now();
      const claimToken = randomUUID();
      const result = this.database.sqlite
        .query(
          "UPDATE outbox SET state = 'DISPATCHING', attempts = attempts + 1, heartbeat_at = ?, lease_expires_at = ?, claim_token = ? WHERE id = ? AND state = 'PENDING'",
        )
        .run(timestamp, leaseExpiry(leaseMs), claimToken, message.id);
      if (result.changes !== 1) return null;
      return {
        id: message.id,
        topic: message.topic,
        payloadJson: message.payload_json,
        attempts: message.attempts + 1,
        claimToken,
      };
    });
  }
  heartbeatOutboxMessage(id: string, claimToken: string, leaseMs = DEFAULT_LEASE_MS): void {
    const timestamp = now();
    const result = this.database.sqlite
      .query(
        "UPDATE outbox SET heartbeat_at = ?, lease_expires_at = ? WHERE id = ? AND state = 'DISPATCHING' AND claim_token = ? AND lease_expires_at > ?",
      )
      .run(timestamp, leaseExpiry(leaseMs), id, claimToken, timestamp);
    if (result.changes !== 1) throw new Error(`Outbox message ${id} cannot be heartbeated`);
  }

  markOutboxSent(id: string, claimToken: string): void {
    const timestamp = now();
    const result = this.database.sqlite
      .query(
        "UPDATE outbox SET state = 'SENT', sent_at = ?, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE id = ? AND state = 'DISPATCHING' AND claim_token = ? AND lease_expires_at > ?",
      )
      .run(timestamp, id, claimToken, timestamp);
    if (result.changes !== 1) throw new Error(`Outbox message ${id} cannot transition to SENT`);
  }
  hasOutboxTransportDelivery(outboxId: string, transportName: string): boolean {
    return (
      this.database.sqlite
        .query<{ sent_at: string }, [string, string]>(
          "SELECT sent_at FROM outbox_deliveries WHERE outbox_id = ? AND transport_name = ?",
        )
        .get(outboxId, transportName) != null
    );
  }
  markOutboxTransportSent(outboxId: string, transportName: string): void {
    this.database.sqlite
      .query(
        "INSERT INTO outbox_deliveries (outbox_id, transport_name, sent_at) VALUES (?, ?, ?) ON CONFLICT(outbox_id, transport_name) DO NOTHING",
      )
      .run(outboxId, transportName, now());
  }
  failOutboxMessage(id: string, claimToken: string, error: string): void {
    const timestamp = now();
    const result = this.database.sqlite
      .query(
        "UPDATE outbox SET state = 'FAILED', last_error = ?, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE id = ? AND state = 'DISPATCHING' AND claim_token = ? AND lease_expires_at > ?",
      )
      .run(error, id, claimToken, timestamp);
    if (result.changes !== 1) throw new Error(`Outbox message ${id} cannot transition to FAILED`);
  }

  retryOutboxMessage(id: string, claimToken: string, error: string, availableAt: string): void {
    const timestamp = now();
    const result = this.database.sqlite
      .query(
        "UPDATE outbox SET state = 'PENDING', last_error = ?, available_at = ?, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE id = ? AND state = 'DISPATCHING' AND claim_token = ? AND lease_expires_at > ?",
      )
      .run(error, availableAt, id, claimToken, timestamp);
    if (result.changes !== 1) throw new Error(`Outbox message ${id} cannot be retried`);
  }

  appendAudit(repositoryId: string | null, eventType: string, subject: string, detail: JsonValue): void {
    this.database.sqlite
      .query(
        "INSERT INTO audit_log (id, repository_id, event_type, subject, detail_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(randomUUID(), repositoryId, eventType, subject, canonicalizeJson(detail), now());
  }

  /** Recover the seal-to-intent crash window without minting another analysis claim. */
  retireQualityPublicationWork(runId: string, sealDigest: string, reason: string): boolean {
    return this.database.transaction(() => {
      const source = this.getQualityPublicationState(runId, sealDigest);
      if (!source || !["PENDING", "DEFERRED"].includes(source.state)) return false;
      const timestamp = now();
      const changed = this.database.sqlite
        .query(`UPDATE action_reservations SET state = 'RELEASED', released_at = ?, updated_at = ?, last_error = ?
        WHERE id = ? AND state IN ('PENDING','DEFERRED') AND publication_target IS NULL AND post_fenced_at IS NULL`)
        .run(timestamp, timestamp, reason.slice(0, 256), source.actionId).changes;
      if (!changed) return false;
      const intent = this.database.sqlite
        .query(`UPDATE review_publication_intents SET state = 'RELEASED', released_at = ?, updated_at = ?, last_error = ?
        WHERE id = ? AND state IN ('PENDING','DEFERRED')`)
        .run(timestamp, timestamp, reason.slice(0, 256), source.intentId).changes;
      if (intent !== 1) throw new Error("Stale quality publication retirement lost its intent");
      return true;
    });
  }

  /** Recover the seal-to-intent crash window without minting another analysis claim. */
  recoverQualityPublicationWork(at = now()): number {
    const atMs = Date.parse(at);
    if (!Number.isSafeInteger(atMs)) throw new TypeError("Invalid publication recovery time");
    return this.database.transaction(() => {
      const rows = this.database.sqlite
        .query<
          {
            run_id: string;
            digest: string;
            job_id: string;
            job_claim_token: string;
            evidence_epoch: string;
            job_state: string;
          },
          [number, string]
        >(`SELECT quality.run_id, result.digest, admission.job_id, admission.job_claim_token,
        admission.evidence_epoch, jobs.state AS job_state
        FROM review_quality_runs quality JOIN review_quality_results result ON result.run_id = quality.run_id
        JOIN review_quality_production_admissions admission ON admission.quality_run_id = quality.run_id
        JOIN review_jobs jobs ON jobs.id = admission.job_id JOIN review_runs runs ON runs.id = admission.job_claim_token AND runs.job_id = jobs.id
        WHERE quality.status = 'SEALED_NO_POST' AND quality.purged_at IS NULL AND quality.purge_after > ?
          AND admission.purged_at IS NULL AND admission.evidence_epoch = jobs.evidence_epoch
          AND runs.evidence_epoch = jobs.evidence_epoch AND runs.request_epoch IS jobs.request_epoch AND runs.ci_fingerprint IS jobs.ci_fingerprint
          AND NOT EXISTS (SELECT 1 FROM review_runs newer WHERE newer.job_id = jobs.id AND newer.attempt > runs.attempt)
          AND NOT EXISTS (SELECT 1 FROM action_reservations action WHERE action.owner_job_id = jobs.id AND action.owner_job_epoch = jobs.evidence_epoch
            AND action.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED','ABSENT','RELEASED'))
          AND ((jobs.state = 'RUNNING' AND runs.state = 'RUNNING' AND jobs.claim_token = runs.id AND (jobs.lease_expires_at IS NULL OR jobs.lease_expires_at <= ?))
            OR (jobs.state = 'FAILED' AND jobs.claim_token IS NULL AND jobs.completion_code = 'publication_pending'
              AND runs.state = 'FAILED' AND runs.outcome_kind = 'publication_reconciliation' AND runs.outcome_code = 'publication_pending'
              AND NOT EXISTS (SELECT 1 FROM review_quality_publication_sources source WHERE source.quality_run_id = quality.run_id)
              AND NOT EXISTS (SELECT 1 FROM review_publication_intents intent WHERE intent.channel = 'review'
                AND intent.repository_id = jobs.repository_id AND intent.pull_request_number = jobs.pull_request_number
                AND intent.head_sha = jobs.head_sha AND intent.base_sha = jobs.base_sha AND intent.evidence_epoch = jobs.evidence_epoch
                AND intent.verdict = json_extract(result.final_json, '$.verdict'))))
        ORDER BY quality.started_at, quality.run_id LIMIT 100`)
        .all(atMs, at);
      let recovered = 0;
      const store = new ReviewQualityStore(this.database);
      for (const row of rows) {
        const authority = store.readPublicationAuthority(row.run_id, row.digest);
        if (!authority) continue;
        const action = this.materializePublicationIntentV2({
          ...authority.identity,
          body: buildQualityPublicationBody(authority),
          sourceQualityRunId: row.run_id,
          sourceSealDigest: row.digest,
          sourceAuthority: authority,
        });
        const state = this.database.sqlite
          .query<{ state: string }, [string]>("SELECT state FROM action_reservations WHERE id = ?")
          .get(action.actionId);
        if (!state || !["PENDING", "DEFERRED", "RESERVED"].includes(state.state)) continue;
        if (row.job_state !== "RUNNING") continue;
        const detail = canonicalizeJson({
          phase: "publication",
          code: "publication_pending",
          qualityRunId: row.run_id,
          sealDigest: row.digest,
        });
        const run = this.database.sqlite
          .query(`UPDATE review_runs SET state = 'FAILED', finished_at = COALESCE(finished_at, ?),
          error = 'publication_pending', detail_json = ?, outcome_kind = 'publication_reconciliation', outcome_code = 'publication_pending', phase = 'publication'
          WHERE id = ? AND job_id = ? AND evidence_epoch = ? AND state = 'RUNNING'`)
          .run(at, detail, row.job_claim_token, row.job_id, row.evidence_epoch).changes;
        const job = this.database.sqlite
          .query(`UPDATE review_jobs SET state = 'FAILED', finished_at = ?, error = 'publication_pending',
          completion_code = 'publication_pending', heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL
          WHERE id = ? AND claim_token = ? AND evidence_epoch = ? AND state = 'RUNNING'`)
          .run(at, row.job_id, row.job_claim_token, row.evidence_epoch).changes;
        if (run !== 1 || job !== 1) throw new Error("Publication crash recovery lost its original owner");
        recovered++;
      }
      return recovered;
    });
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
    const postFenceQuiescentAt = new Date(Date.parse(at) - 900_000).toISOString();
    // Bounded seal recovery may leave additional owners for the next tick. Keep both
    // their job and original run intact instead of reclassifying unprocessed seals.
    const recoverableQualityJobs = `SELECT jobs.id FROM review_jobs jobs
      JOIN review_runs runs ON runs.id = jobs.claim_token AND runs.job_id = jobs.id
      JOIN review_quality_production_admissions admission ON admission.job_id = jobs.id AND admission.job_claim_token = runs.id
      JOIN review_quality_runs quality ON quality.run_id = admission.quality_run_id
      JOIN review_quality_results result ON result.run_id = quality.run_id
      WHERE jobs.state = 'RUNNING' AND runs.state = 'RUNNING'
        AND quality.status = 'SEALED_NO_POST' AND quality.purged_at IS NULL AND quality.purge_after > ?
        AND admission.purged_at IS NULL AND admission.evidence_epoch = jobs.evidence_epoch
        AND runs.evidence_epoch = jobs.evidence_epoch AND runs.request_epoch IS jobs.request_epoch
        AND runs.ci_fingerprint IS jobs.ci_fingerprint
        AND NOT EXISTS (SELECT 1 FROM review_runs newer WHERE newer.job_id = jobs.id AND newer.attempt > runs.attempt)
        AND NOT EXISTS (SELECT 1 FROM action_reservations action WHERE action.owner_job_id = jobs.id
          AND action.owner_job_epoch = jobs.evidence_epoch
          AND action.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED','ABSENT','RELEASED'))`;
    const atMs = Date.parse(at);
    return this.database.transaction(() => {
      this.recoverQualityPublicationWork(at);
      if (recoverAll)
        this.database.sqlite
          .query(
            `UPDATE review_runs SET state = 'FAILED', finished_at = COALESCE(finished_at, ?), error = COALESCE(error, 'process_restarted'), outcome_kind = COALESCE(outcome_kind, 'retryable_lane_runtime_failure'), outcome_code = COALESCE(outcome_code, 'process_restarted'), phase = COALESCE(phase, 'reconciliation') WHERE state = 'RUNNING' AND job_id NOT IN (${recoverableQualityJobs})`,
          )
          .run(at, atMs);
      const leaseCondition = recoverAll ? "1 = 1" : "lease_expires_at IS NULL OR lease_expires_at <= ?";
      const leaseParameters = recoverAll ? [] : [at];
      const webhookLeaseCondition = recoverAll ? "1 = 1" : "claim_expires_at IS NULL OR claim_expires_at <= ?";
      const webhookLeaseParameters = recoverAll ? [] : [at];
      const jobError = "Worker lease expired during recovery";
      this.database.sqlite
        .query(
          `UPDATE review_runs SET
             state = CASE (SELECT job.state FROM review_jobs job WHERE job.id = review_runs.job_id)
               WHEN 'COMPLETED' THEN 'COMPLETED' WHEN 'CANCELLED' THEN 'CANCELLED' ELSE 'FAILED' END,
             finished_at = COALESCE(finished_at, (SELECT job.finished_at FROM review_jobs job WHERE job.id = review_runs.job_id), ?),
             error = COALESCE(error, (SELECT job.error FROM review_jobs job WHERE job.id = review_runs.job_id), 'orphan_run_terminalized'),
             outcome_kind = COALESCE(outcome_kind, CASE (SELECT job.state FROM review_jobs job WHERE job.id = review_runs.job_id)
               WHEN 'COMPLETED' THEN 'completed_publication' WHEN 'CANCELLED' THEN 'claim_cancelled' ELSE 'retryable_lane_runtime_failure' END),
             outcome_code = COALESCE(outcome_code, (SELECT job.completion_code FROM review_jobs job WHERE job.id = review_runs.job_id), 'orphan_run_terminalized'),
             phase = COALESCE(phase, 'reconciliation')
           WHERE state = 'RUNNING' AND EXISTS (
             SELECT 1 FROM review_jobs job WHERE job.id = review_runs.job_id AND job.state IN ('COMPLETED','FAILED','CANCELLED')
           )`,
        )
        .run(at);
      // Retire superseded expired owners before terminalizing abandoned work.
      const superseded = this.database.sqlite
        .query<{ id: string }, [string]>(`SELECT stale.id
        FROM review_jobs AS stale
        WHERE stale.state = 'RUNNING' AND NOT EXISTS (
          SELECT 1 FROM action_reservations AS actions WHERE actions.owner_job_id = stale.id
            AND actions.owner_job_epoch = stale.evidence_epoch
            AND actions.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED','ABSENT')
        ) AND (${leaseCondition})
          AND EXISTS (
            SELECT 1 FROM review_jobs AS newer
            WHERE newer.repository_id = stale.repository_id
              AND newer.pull_request_number = stale.pull_request_number
              AND newer.state IN ('QUEUED', 'RUNNING')
              AND newer.rowid > stale.rowid
          )`)
        .all(...(leaseParameters as [string]));
      for (const job of superseded) this.cancelLiveReviewJob(job.id, "superseded_live_job", "head_changed");
      this.database.sqlite
        .query(`UPDATE review_jobs SET state = 'FAILED', finished_at = ?, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL, error = ?, completion_code = 'publication_reconciliation' WHERE state = 'RUNNING' AND EXISTS (
        SELECT 1 FROM action_reservations AS actions WHERE actions.owner_job_id = review_jobs.id
          AND actions.owner_job_epoch = review_jobs.evidence_epoch AND actions.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED','ABSENT')
      ) AND (${leaseCondition})`)
        .run(at, "publication_reconciliation", ...leaseParameters);
      this.database.sqlite
        .query(
          "UPDATE review_runs SET state = 'FAILED', finished_at = ?, error = ?, outcome_kind = 'publication_reconciliation', outcome_code = 'publication_reconciliation', phase = 'reconciliation' WHERE state = 'RUNNING' AND job_id IN (SELECT id FROM review_jobs WHERE state = 'FAILED' AND completion_code = 'publication_reconciliation')",
        )
        .run(at, "publication_reconciliation");
      this.database.sqlite
        .query(
          `UPDATE review_runs SET state = 'FAILED', finished_at = ?, error = ?, detail_json = ?, outcome_kind = 'retryable_lane_runtime_failure', outcome_code = 'runtime_recovery', phase = 'controller' WHERE state = 'RUNNING' AND job_id NOT IN (${recoverableQualityJobs}) AND job_id IN (SELECT id FROM review_jobs WHERE state = 'RUNNING' AND (${leaseCondition}) AND NOT EXISTS (SELECT 1 FROM review_tree_job_owners_v1 owners JOIN review_agent_trees_v2 trees ON trees.id = owners.tree_id WHERE owners.job_id = review_jobs.id AND owners.claim_token = review_jobs.claim_token AND trees.state IN ('RUNNING','SYNTHESIS_READY','SYNTHESIZING','FINALIZING')))`,
        )
        .run(
          at,
          jobError,
          canonicalizeJson({ phase: "controller", code: "runtime_recovery", reason: jobError }),
          atMs,
          ...leaseParameters,
        );
      const recoveredReviewJobs = this.database.sqlite
        .query(`UPDATE review_jobs SET state = 'FAILED', finished_at = ?, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL, error = 'runtime_recovery', completion_code = 'runtime_recovery' WHERE state = 'RUNNING' AND id NOT IN (${recoverableQualityJobs}) AND (${leaseCondition}) AND NOT EXISTS (
        SELECT 1 FROM review_tree_job_owners_v1 owners JOIN review_agent_trees_v2 trees ON trees.id = owners.tree_id
        WHERE owners.job_id = review_jobs.id AND owners.claim_token = review_jobs.claim_token AND (
          (trees.state NOT IN ('COMPLETED','FAILED','CANCELLED') AND EXISTS (SELECT 1 FROM review_tree_launch_materials_v1 material WHERE material.tree_id = trees.id))
          OR
          (trees.state IN ('RUNNING','ADJUDICATION_READY','ADJUDICATING','ADJUDICATED','SYNTHESIS_READY','SYNTHESIZING') AND trees.lease_expires_at > ?)
          OR trees.state = 'FINALIZING'
        ))`)
        .run(at, atMs, ...leaseParameters, at).changes;
      const outboxError = "Dispatcher lease expired during recovery";
      const recoveredOutboxMessages = this.database.sqlite
        .query(
          `UPDATE outbox SET state = 'PENDING', last_error = ?, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE state = 'DISPATCHING' AND (${leaseCondition})`,
        )
        .run(outboxError, ...leaseParameters).changes;
      const recoveredWebhookDeliveries = this.database.sqlite
        .query(`UPDATE webhook_deliveries
        SET state = 'RECORDED', claimed_at = NULL, claim_expires_at = NULL, claim_token = NULL
        WHERE state = 'CLAIMED' AND (${webhookLeaseCondition})`)
        .run(...webhookLeaseParameters).changes;
      // A sanitized backup retains the exact action fence but has erased its
      // quality source. No lease transition may re-authorize that action.
      const sourceNotPurged = `NOT EXISTS (SELECT 1 FROM review_quality_publication_sources source
        WHERE source.publication_intent_id = action_reservations.publication_intent_id AND source.purged_at IS NOT NULL)`;
      const reservationCondition = `state = 'RESERVED' AND (${sourceNotPurged})${recoverAll ? "" : ` AND (${leaseCondition})`}`;
      const deferredIntentIds = this.database.sqlite
        .query<{ publication_intent_id: string }, [string]>(
          `SELECT publication_intent_id FROM action_reservations WHERE ${reservationCondition}`,
        )
        .all(...(leaseParameters as [string]));
      const ambiguousActions = this.database.sqlite
        .query(
          `UPDATE action_reservations SET state = 'DEFERRED', heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL, updated_at = ? WHERE ${reservationCondition}`,
        )
        .run(at, ...leaseParameters).changes;
      for (const row of deferredIntentIds)
        this.database.sqlite
          .query(
            "UPDATE review_publication_intents SET state = 'DEFERRED', updated_at = ?, last_error = 'reservation_recovered' WHERE id = ? AND state = 'ACTIVE'",
          )
          .run(at, row.publication_intent_id);
      this.database.sqlite
        .query(
          `UPDATE action_reservations SET state = 'AMBIGUOUS', updated_at = ? WHERE state = 'POST_FENCED' AND post_fenced_at <= ? AND (${sourceNotPurged})`,
        )
        .run(at, postFenceQuiescentAt);
      const reconciliationCondition = recoverAll
        ? "state = 'RECONCILING'"
        : "state = 'RECONCILING' AND (reconciliation_lease_expires_at IS NULL OR reconciliation_lease_expires_at <= ?)";
      this.database.sqlite
        .query(
          `UPDATE action_reservations SET state = 'AMBIGUOUS', reconciliation_token = NULL, reconciliation_lease_expires_at = NULL, updated_at = ? WHERE ${reconciliationCondition} AND (${sourceNotPurged})`,
        )
        .run(at, ...leaseParameters);
      const laneCondition = recoverAll ? "1 = 1" : "lease_expires_at IS NULL OR lease_expires_at <= ?";
      const reapedLaneAllocations = this.database.sqlite
        .query(`UPDATE review_lane_allocations
        SET state = 'FAILED', terminal_json = ?, error = 'Controller lane lease expired during recovery',
          lease_token = NULL, lease_expires_at = NULL, updated_at = ?, finished_at = ?
        WHERE state IN ('ALLOCATED', 'RUNNING') AND (${laneCondition})`)
        .run(
          canonicalizeJson({ category: "stale_reaped", source: "startup_recovery", observedAt: at }),
          at,
          at,
          ...leaseParameters,
        ).changes;
      const sessionCondition = recoverAll
        ? "1 = 1"
        : `EXISTS (
        SELECT 1 FROM review_lane_allocations AS allocation
        WHERE allocation.session_id = review_sessions.id
          AND allocation.state = 'FAILED'
          AND allocation.finished_at = ?
          AND allocation.error = 'Controller lane lease expired during recovery'
      )`;
      const cancelledReviewSessions = this.database.sqlite
        .query(`UPDATE review_sessions
        SET state = 'CANCELLED', cancellation_reason = 'Controller session reaped during recovery',
          updated_at = ?, finished_at = ?
        WHERE state IN ('ADMITTED', 'SYNTHESIZING') AND (${sessionCondition})`)
        .run(...(recoverAll ? [at, at] : [at, at, at])).changes;
      this.database.sqlite
        .query(`UPDATE review_lane_allocations
        SET state = 'CANCELLED', error = 'Controller session lost its durable review-job ownership during recovery',
          lease_token = NULL, lease_expires_at = NULL, updated_at = ?, finished_at = ?
        WHERE state IN ('ALLOCATED', 'RUNNING')
          AND session_id IN (
            SELECT id FROM review_sessions
            WHERE state IN ('ADMITTED', 'SYNTHESIZING')
              AND job_id IS NOT NULL
              AND NOT EXISTS (SELECT 1 FROM review_jobs WHERE review_jobs.id = review_sessions.job_id AND review_jobs.state = 'RUNNING')
          )`)
        .run(at, at);
      const cancelledUnownedSessions = this.database.sqlite
        .query(`UPDATE review_sessions
        SET state = 'CANCELLED', cancellation_reason = 'Controller session lost its durable review-job ownership during recovery',
          updated_at = ?, finished_at = ?
        WHERE state IN ('ADMITTED', 'SYNTHESIZING')
          AND job_id IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM review_jobs WHERE review_jobs.id = review_sessions.job_id AND review_jobs.state = 'RUNNING')`)
        .run(at, at).changes;
      return {
        recoveredReviewJobs,
        recoveredOutboxMessages,
        recoveredWebhookDeliveries,
        reapedLaneAllocations,
        cancelledReviewSessions: cancelledReviewSessions + cancelledUnownedSessions,
        ambiguousActions,
      };
    });
  }

  /** Bounded custody projection for dashboard and daemon safe-mode decisions. */
  nativeTreeCustodyStatusV2(): {
    readonly stranded: number;
    readonly claimed: number;
    readonly bound: number;
    readonly terminal: number;
  } {
    return this.database.transaction(() => {
      const stranded =
        this.database.sqlite
          .query<{ count: number }, [string]>(`SELECT COUNT(*) AS count FROM review_tree_launch_materials_v1 material
        LEFT JOIN review_tree_worker_exit_receipts_v1 receipt ON receipt.tree_id = material.tree_id AND receipt.launch_id = material.launch_id
        LEFT JOIN review_agent_trees_v2 tree ON tree.id = material.tree_id
        WHERE receipt.tree_id IS NULL AND (tree.lease_expires_at IS NULL OR tree.lease_expires_at <= ?)`)
          .get(now())?.count ?? 0;
      const states = this.database.sqlite
        .query<{ state: "CLAIMED" | "BOUND" | "TERMINAL"; count: number }, []>(
          "SELECT state, COUNT(*) AS count FROM review_tree_repair_work_v2 GROUP BY state",
        )
        .all();
      const count = (state: "CLAIMED" | "BOUND" | "TERMINAL"): number =>
        states.find((row) => row.state === state)?.count ?? 0;
      return { stranded, claimed: count("CLAIMED"), bound: count("BOUND"), terminal: count("TERMINAL") };
    });
  }
}
