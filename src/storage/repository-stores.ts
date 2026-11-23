import { randomUUID } from "node:crypto";
import { canonicalizeJson, type JsonValue } from "../contracts/canonical.js";
import { isGitHubPublicationLogin } from "../github-user/types.js";
import { ControllerWorktreeCustody } from "./controller-worktree-custody.js";
import { DEFAULT_LEASE_MS, leaseExpiry, now } from "./lease.js";
import {
  type AcceptedReviewTreePublicationAuthorityV1,
  type ActionReservation,
  assertPublicationPayloadV2,
  type LaneAllocation,
  type LaneAllocationRequest,
  type LaneResumeOutcome,
  type LaneResumeRequest,
  type LaneRetryPermit,
  type LegacyPublicationPublisherAttestationCandidateV1,
  type LegacyPublicationPublisherAttestationCandidateV2,
  type LegacyPublicationPublisherAttestationRequestV1,
  type LegacyPublicationPublisherAttestationRequestV2,
  type LegacyPublicationPublisherAttestationV1,
  type LegacyPublicationPublisherAttestationV2,
  type LegacyPublicationStaleCandidate,
  type LegacyPublicationStaleLocalClassification,
  type LegacyPublicationStaleMigrationOutcome,
  type LegacyPublicationStaleRemoteDecision,
  type LegacyRepositoryHostBindingRequestV1,
  type LegacyRepositoryHostBindingV1,
  makeDescriptionSnapshotKey,
  type OutboxMessage,
  PublicationIdentityConflictError,
  type PublicationIntentV2Identity,
  type PublicationReconciliationObservation,
  type PublicationReconciliationWorkItem,
  type PublicationReviewResult,
  type PublicationTarget,
  publicationActionKeyV2,
  publicationBodyDigestV2,
  publicationIdentityDigestV2,
  publicationMarkerV2,
  type ReviewGeneration,
  ReviewIngressPayloadConflictError,
  type ReviewLaneState,
  type StartupReconciliation,
} from "./repository-types.js";
import { confirmedReviewAnswersProjectedRequestSql, RepositoryWork } from "./repository-work.js";

const REVIEW_LANES = new Set(["A1", "A2", "A3", "A4", "A5"]);
const DASHBOARD_SESSION_LIMIT = 200;
const LANE_DIAGNOSTIC_BYTES = 8_192;

/**
 * Projected request epoch visible to a job-owned fence: the single
 * `review_requests` row for the action's exact head, cleared or not, read in the
 * fence statement itself. Presence at the transaction orders it; wall-clock
 * times are never compared.
 */
const projectedRequestEpochAtFenceSql = `(SELECT COALESCE(requests.request_epoch, requests.requested_at, requests.observed_at)
        FROM review_requests AS requests
        JOIN review_publication_intents AS intents ON intents.id = action_reservations.publication_intent_id
        WHERE requests.repository_id = intents.repository_id
          AND requests.pull_request_number = intents.pull_request_number
          AND intents.channel = 'review'
          AND lower(requests.head_sha) = lower(intents.head_sha))`;

/**
 * Rewrites an action detail while carrying the code-owned fence snapshot of the
 * projected request epoch forward. Any value on the supplied detail is dropped;
 * only the value already stored on the action row is retained.
 */
const actionDetailRetainingProjectedRequestEpochAtFenceSql = `json_patch(?, json_object(
          'projectedRequestEpochAtFence', CASE WHEN json_valid(detail_json) THEN
            json_extract(detail_json, '$.projectedRequestEpochAtFence') END))`;

function assertPublisherIdHost(userId: string, publisherHost: string): void {
  if (typeof userId !== "string" || !/^[1-9][0-9]*$/.test(userId) || userId.trim() !== userId)
    throw new TypeError("publisher user ID must be a canonical positive decimal string");
  try {
    const host = new URL(`https://${publisherHost}`);
    if (
      typeof publisherHost !== "string" ||
      publisherHost.length > 255 ||
      host.host !== publisherHost ||
      host.username !== "" ||
      host.password !== "" ||
      host.pathname !== "/" ||
      host.search !== "" ||
      host.hash !== "" ||
      host.hostname.endsWith(".") ||
      host.hostname === "api.github.com" ||
      (!host.hostname.startsWith("[") &&
        host.hostname.split(".").some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)))
    )
      throw new Error("invalid host");
  } catch {
    throw new TypeError("publisher requires a canonical HTTPS GitHub host");
  }
}

function verifiedPublicationReview(
  review: PublicationReviewResult | undefined,
  headSha: string,
  target: PublicationTarget,
  verdict: string,
): PublicationReviewResult {
  if (
    !review ||
    !Number.isSafeInteger(review.reviewId) ||
    review.reviewId <= 0 ||
    typeof review.reviewHeadSha !== "string" ||
    review.reviewHeadSha.toLowerCase() !== headSha.toLowerCase() ||
    review.reviewState !== (target === "pr_comment" ? "COMMENTED" : verdict) ||
    typeof review.submittedAt !== "string" ||
    !Number.isFinite(Date.parse(review.submittedAt))
  )
    throw new TypeError("Publication result does not match its sealed native review");
  return {
    reviewId: review.reviewId,
    reviewHeadSha: review.reviewHeadSha.toLowerCase(),
    reviewState: review.reviewState,
    submittedAt: review.submittedAt,
  };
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

  /** Explicit operator-attested binding of a legacy NULL host; daemon start also binds one on its own. */
  bindLegacyRepositoryHostV1(input: LegacyRepositoryHostBindingRequestV1): LegacyRepositoryHostBindingV1 {
    const boundedText = (value: unknown, limit: number): value is string =>
      typeof value === "string" &&
      value.length > 0 &&
      value.trim() === value &&
      Buffer.byteLength(value) <= limit &&
      !/[\u0000-\u001f\u007f]/.test(value);
    if (
      input.fromHost !== null ||
      !boundedText(input.repositoryId, 256) ||
      !boundedText(input.expectedIdentity?.id, 256) ||
      input.expectedIdentity?.provider !== "github" ||
      !boundedText(input.expectedIdentity?.externalId, 256) ||
      !boundedText(input.requestReceiptId, 256) ||
      !boundedText(input.operator, 256) ||
      !boundedText(input.reason, 2_000)
    )
      throw new TypeError(
        "Legacy host binding requires an exact NULL binding, repository identity, receipt, operator and bounded reason",
      );
    let host: URL;
    try {
      if (!boundedText(input.toHost, 255)) throw new Error("invalid host");
      host = new URL(`https://${input.toHost}`);
      if (
        host.host !== input.toHost ||
        host.username !== "" ||
        host.password !== "" ||
        host.pathname !== "/" ||
        host.search !== "" ||
        host.hash !== "" ||
        host.hostname.endsWith(".") ||
        host.hostname === "api.github.com" ||
        (!host.hostname.startsWith("[") &&
          host.hostname.split(".").some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)))
      )
        throw new Error("invalid host");
    } catch {
      throw new TypeError(
        "Legacy host binding requires a canonical HTTPS GitHub host without a URL, path or credentials",
      );
    }
    return this.database.transaction(() => {
      const current = this.database.sqlite
        .query<
          {
            id: string;
            provider: string;
            external_id: string;
            github_host: string | null;
            review_config_id: string | null;
            comment_on_self_review: number;
            policy_digest: string | null;
          },
          [string]
        >(`SELECT id, provider, external_id, github_host, review_config_id,
        comment_on_self_review, policy_digest FROM repositories WHERE id = ?`)
        .get(input.repositoryId);
      if (!current) throw new Error("Legacy host binding repository does not exist");
      if (
        current.id !== input.expectedIdentity.id ||
        current.provider !== input.expectedIdentity.provider ||
        current.external_id !== input.expectedIdentity.externalId
      )
        throw new Error("Legacy host binding repository identity mismatch");
      const receipt = this.database.sqlite
        .query<
          {
            request_receipt_id: string;
            repository_id: string;
            provider: "github";
            external_id: string;
            from_host: null;
            to_host: string;
            operator: string;
            reason: string;
            created_at: string;
          },
          [string]
        >("SELECT * FROM legacy_repository_host_bindings_v1 WHERE request_receipt_id = ?")
        .get(input.requestReceiptId);
      if (receipt) {
        if (
          receipt.repository_id !== input.repositoryId ||
          receipt.provider !== input.expectedIdentity.provider ||
          receipt.external_id !== input.expectedIdentity.externalId ||
          receipt.to_host !== input.toHost ||
          receipt.operator !== input.operator ||
          receipt.reason !== input.reason ||
          current.github_host !== receipt.to_host
        )
          throw new Error("Legacy host binding receipt conflicts with the request or current host");
        return {
          schemaVersion: 1,
          repositoryId: receipt.repository_id,
          expectedIdentity: { id: receipt.repository_id, provider: receipt.provider, externalId: receipt.external_id },
          fromHost: receipt.from_host,
          toHost: receipt.to_host,
          operator: receipt.operator,
          reason: receipt.reason,
          requestReceiptId: receipt.request_receipt_id,
          createdAt: receipt.created_at,
        };
      }
      if (current.github_host !== null) throw new Error("Legacy host binding repository is already bound");
      if (
        this.database.sqlite
          .query<{ id: string }, [string]>(`SELECT id FROM action_reservations
        WHERE repository_id = ? AND state IN ('POST_FENCED','AMBIGUOUS','RECONCILING') LIMIT 1`)
          .get(input.repositoryId)
      ) {
        // Establish only the operator-attested host needed for recovery. Policy
        // reconciliation would cancel the live owner of the unresolved POST.
        const bound = this.database.sqlite
          .query("UPDATE repositories SET github_host = ? WHERE id = ? AND github_host IS NULL")
          .run(input.toHost, current.id).changes;
        if (bound !== 1) throw new Error("Legacy host binding repository changed concurrently");
      } else {
        if (
          !this.reconcileRepositoryPolicy(
            current.id,
            current.review_config_id,
            current.comment_on_self_review === 1,
            current.policy_digest ?? undefined,
            input.toHost,
          )
        )
          throw new Error("Legacy host binding policy reconciliation failed");
        // Fenced owners cannot be cancelled. Roll back the host and all cancellations
        // rather than leave any old-host execution authority alive after the upgrade.
        if (
          this.database.sqlite
            .query<{ id: string }, [string]>(`SELECT id FROM review_jobs
        WHERE repository_id = ? AND state IN ('QUEUED','RUNNING') LIMIT 1`)
            .get(input.repositoryId)
        )
          throw new Error("Legacy host binding cannot safely stop existing review work");
      }
      const createdAt = now();
      this.database.sqlite
        .query(`INSERT INTO legacy_repository_host_bindings_v1
        (request_receipt_id, repository_id, provider, external_id, from_host, to_host, operator, reason, created_at)
        VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?)`)
        .run(
          input.requestReceiptId,
          current.id,
          current.provider,
          current.external_id,
          input.toHost,
          input.operator,
          input.reason,
          createdAt,
        );
      return {
        schemaVersion: 1,
        repositoryId: current.id,
        expectedIdentity: {
          id: current.id,
          provider: input.expectedIdentity.provider,
          externalId: current.external_id,
        },
        fromHost: null,
        toHost: input.toHost,
        operator: input.operator,
        reason: input.reason,
        requestReceiptId: input.requestReceiptId,
        createdAt,
      };
    });
  }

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
        if (existing.payload_hash !== payloadHash) throw new ReviewIngressPayloadConflictError(source, dedupeKey);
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
      // A manual key identifies a target/head, not an immutable delivery. Its
      // authenticated payload can change between explicit requests. Decide
      // retry eligibility before applying delivery-style payload validation;
      // Ineligible requests are duplicates only when the payload matches.
      const manualReceipt =
        source === "manual" &&
        this.database.sqlite
          .query<{ payload_hash: string }, [string, string]>(
            "SELECT payload_hash FROM review_ingress WHERE source = ? AND dedupe_key = ?",
          )
          .get(source, dedupeKey);
      if (manualReceipt) {
        if (reopenTerminalDuplicate?.() !== true) {
          if (manualReceipt.payload_hash !== payloadHash)
            throw new ReviewIngressPayloadConflictError(source, dedupeKey);
          return undefined;
        }
        this.database.sqlite
          .query(
            "UPDATE review_ingress SET payload_hash = ?, session_id = NULL, received_at = ? WHERE source = ? AND dedupe_key = ?",
          )
          .run(payloadHash, now(), source, dedupeKey);
      } else if (!this.acceptReviewIngress(source, dedupeKey, payloadHash)) return undefined;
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

  retireSupersededNativePublicationsV2(input: {
    readonly jobId: string;
    readonly jobEpoch: string;
    readonly jobClaimToken: string;
  }): number {
    return this.database.transaction(() => {
      const timestamp = now();
      // Epoch admission invalidates the old run before this boundary. Never infer
      // supersession from age, or from a different job's otherwise similar payload.
      const superseded = this.database.sqlite
        .query<
          { intent_id: string; action_id: string },
          [string, string, string, string]
        >(`SELECT i.id AS intent_id, a.id AS action_id
        FROM review_jobs j JOIN repositories r ON r.id = j.repository_id
        JOIN review_runs current ON current.id = j.claim_token AND current.job_id = j.id
          AND current.evidence_epoch = j.evidence_epoch AND current.state = 'RUNNING'
        JOIN action_reservations a ON a.owner_job_id = j.id
        JOIN review_publication_intents i ON i.id = a.publication_intent_id
        JOIN review_runs old ON old.id = a.owner_claim_token AND old.job_id = j.id
          AND old.evidence_epoch = a.owner_job_epoch
        WHERE j.id = ? AND j.evidence_epoch = ? AND j.claim_token = ?
          AND j.state = 'RUNNING' AND j.lease_expires_at > ? AND r.enabled = 1
          AND (r.review_config_id IS NULL OR r.review_config_id = j.review_config_id)
          AND (r.policy_digest IS NULL OR r.policy_digest = j.policy_digest)
          AND old.state IN ('FAILED','CANCELLED','COMPLETED') AND old.id <> j.claim_token
          AND a.owner_job_epoch <> j.evidence_epoch AND a.owner_job_epoch = i.evidence_epoch
          AND i.repository_id = j.repository_id AND i.pull_request_number = j.pull_request_number
          AND i.head_sha = j.head_sha AND i.base_sha = j.base_sha
          AND a.repository_id = i.repository_id AND a.pull_request_number = i.pull_request_number
          AND a.head_sha = i.head_sha AND a.identity_digest = i.identity_digest AND a.action_key = i.action_key
          AND i.identity_version = 2 AND i.channel = 'review' AND i.source_tree_id IS NULL
          AND length(i.source_snapshot_digest) = 64 AND i.source_snapshot_digest NOT GLOB '*[^0-9a-f]*'
          AND length(i.accepted_synthesis_digest) = 64 AND i.accepted_synthesis_digest NOT GLOB '*[^0-9a-f]*'
          AND NOT EXISTS (SELECT 1 FROM review_publication_source_provenance_v1 p WHERE p.publication_intent_id = i.id)
          AND NOT EXISTS (SELECT 1 FROM review_independent_publication_provenance_v1 p WHERE p.publication_intent_id = i.id)
          AND i.state IN ('PENDING','DEFERRED','ACTIVE') AND a.state IN ('PENDING','DEFERRED','RESERVED')
          AND a.publication_protocol IS NULL AND a.publication_target IS NULL
          AND a.post_fenced_at IS NULL AND a.confirmed_at IS NULL AND a.absent_at IS NULL`)
        .all(input.jobId, input.jobEpoch, input.jobClaimToken, timestamp);
      for (const row of superseded) {
        const reason = "superseded_evidence_epoch";
        const action = this.database.sqlite
          .query(`UPDATE action_reservations SET state = 'RELEASED', released_at = ?, updated_at = ?,
            claim_token = NULL, heartbeat_at = NULL, lease_expires_at = NULL, last_error = ? WHERE id = ?`)
          .run(timestamp, timestamp, reason, row.action_id);
        const intent = this.database.sqlite
          .query(`UPDATE review_publication_intents SET state = 'RELEASED', released_at = ?, updated_at = ?,
            retry_not_before = NULL, last_error = ? WHERE id = ?`)
          .run(timestamp, timestamp, reason, row.intent_id);
        if (action.changes !== 1 || intent.changes !== 1)
          throw new Error("superseded native publication retirement conflict");
      }
      return superseded.length;
    });
  }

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
  } | null {
    if (input.channel !== "review" || input.descriptionSnapshotKey !== makeDescriptionSnapshotKey(input)) return null;
    const rows = this.database.sqlite
      .query<
        {
          verdict: PublicationIntentV2Identity["verdict"];
          body: string;
          body_digest: string;
          marker: string;
          action_key: string;
          identity_digest: string;
          source_snapshot_digest: string;
          accepted_synthesis_digest: string;
        },
        (string | number | null)[]
      >(`SELECT i.verdict, i.body, i.body_digest, i.marker, i.action_key,
        i.identity_digest, i.source_snapshot_digest, i.accepted_synthesis_digest
      FROM review_jobs j JOIN repositories r ON r.id = j.repository_id
      JOIN review_publication_intents i ON i.repository_id = j.repository_id
        AND i.pull_request_number = j.pull_request_number AND i.head_sha = j.head_sha AND i.base_sha = j.base_sha
        AND i.evidence_epoch = j.evidence_epoch AND i.request_epoch IS j.request_epoch
        AND i.ci_fingerprint IS j.ci_fingerprint AND i.review_config_id = j.review_config_id
        AND i.policy_digest = j.policy_digest AND i.observed_description_digest = j.observed_description_digest
        AND i.projection_digest = j.projection_digest
      JOIN action_reservations a ON a.publication_intent_id = i.id
      WHERE j.id = ? AND j.claim_token = ? AND j.state = 'RUNNING' AND j.lease_expires_at > ?
        AND j.repository_id = ? AND j.pull_request_number = ? AND j.head_sha = ? AND j.base_sha = ?
        AND j.evidence_epoch = ? AND j.request_epoch IS ? AND j.ci_fingerprint IS ?
        AND j.review_config_id = ? AND j.policy_digest = ?
        AND j.observed_description_digest = ? AND j.projection_digest = ? AND i.description_snapshot_key = ?
        AND r.enabled = 1 AND (r.review_config_id IS NULL OR r.review_config_id = j.review_config_id)
        AND (r.policy_digest IS NULL OR r.policy_digest = j.policy_digest)
        AND i.identity_version = 2 AND i.channel = 'review' AND i.source_tree_id IS NULL
        AND i.state IN ('PENDING','DEFERRED','RELEASED') AND a.state IN ('PENDING','DEFERRED','RELEASED')
        AND a.identity_digest = i.identity_digest AND a.action_key = i.action_key
        AND a.owner_job_id = j.id AND a.owner_job_epoch = j.evidence_epoch
        AND a.owner_claim_token IS NOT NULL AND a.publication_protocol IS NULL
        AND a.publication_target IS NULL AND a.post_fenced_at IS NULL AND a.confirmed_at IS NULL AND a.absent_at IS NULL
        AND (a.owner_claim_token = j.claim_token OR NOT EXISTS (
          SELECT 1 FROM review_jobs old WHERE old.id = a.owner_job_id AND old.claim_token = a.owner_claim_token
            AND old.state = 'RUNNING' AND old.lease_expires_at > ?))`)
      .all(
        input.jobId,
        input.jobClaimToken,
        now(),
        input.repositoryId,
        input.pullRequestNumber,
        input.headSha,
        input.baseSha,
        input.evidenceEpoch,
        input.requestEpoch ?? null,
        input.ciFingerprint ?? null,
        input.reviewConfigId,
        input.policyDigest,
        input.observedDescriptionDigest,
        input.projectionDigest,
        input.descriptionSnapshotKey,
        now(),
      );
    if (rows.length === 0) return null;
    if (rows.length !== 1) throw new PublicationIdentityConflictError();
    const row = rows[0]!;
    const identity = { ...input, verdict: row.verdict };
    assertPublicationPayloadV2(identity, row.action_key, row.marker, row.body, row.body_digest);
    if (
      row.identity_digest !== publicationIdentityDigestV2(identity) ||
      !/^[0-9a-f]{64}$/.test(row.source_snapshot_digest) ||
      !/^[0-9a-f]{64}$/.test(row.accepted_synthesis_digest)
    )
      throw new PublicationIdentityConflictError();
    return {
      verdict: row.verdict,
      body: row.body,
      sourceSnapshotDigest: row.source_snapshot_digest,
      acceptedSynthesisDigest: row.accepted_synthesis_digest,
    };
  }

  materializePublicationIntentV2(
    input: PublicationIntentV2Identity & {
      readonly body: string;
      readonly publisherLogin?: string;
      readonly publisherHost: string;
      readonly publisherUserId: string;
      readonly sourceTreeId?: string;
      readonly sourceSnapshotDigest?: string;
      readonly acceptedSynthesisDigest?: string;
      readonly sourceAuthority?: AcceptedReviewTreePublicationAuthorityV1;
      readonly nativeAuthority?: {
        readonly jobId: string;
        readonly jobClaimToken: string;
        readonly sourceSnapshotDigest: string;
        readonly acceptedSynthesisDigest: string;
        readonly bodyDigest: string;
      };
    },
  ): { readonly intentId: string; readonly actionId: string; readonly identityDigest: string; readonly body?: string } {
    assertPublisherIdHost(input.publisherUserId, input.publisherHost);
    if (
      input.publisherLogin !== undefined &&
      (input.publisherLogin.length === 0 ||
        input.publisherLogin.length > 256 ||
        input.publisherLogin.trim() !== input.publisherLogin)
    )
      throw new TypeError("publisher login must be a non-empty GitHub identity");
    if (
      input.publisherHost !== undefined &&
      (input.publisherHost.length === 0 ||
        input.publisherHost.length > 255 ||
        input.publisherHost.trim() !== input.publisherHost)
    )
      throw new TypeError("publisher host must be a canonical host name");
    const identityDigest = publicationIdentityDigestV2(input);
    const actionKey = publicationActionKeyV2(input);
    const marker = publicationMarkerV2(input);
    const bodyDigest = publicationBodyDigestV2(input.body);
    assertPublicationPayloadV2(input, actionKey, marker, input.body, bodyDigest);
    return this.database.transaction(() => {
      const publisherRepository = this.database.sqlite
        .query<{ provider: string; github_host: string | null }, [string]>(
          "SELECT provider, github_host FROM repositories WHERE id = ?",
        )
        .get(input.repositoryId);
      if (publisherRepository?.provider !== "github" || publisherRepository.github_host !== input.publisherHost)
        throw new PublicationIdentityConflictError();
      if (input.nativeAuthority !== undefined) {
        const authority = input.nativeAuthority;
        if (
          input.channel !== "review" ||
          input.sourceTreeId !== undefined ||
          input.sourceAuthority !== undefined ||
          !authority.jobId ||
          !authority.jobClaimToken ||
          !/^[0-9a-f]{64}$/.test(authority.sourceSnapshotDigest) ||
          !/^[0-9a-f]{64}$/.test(authority.acceptedSynthesisDigest) ||
          authority.bodyDigest !== bodyDigest ||
          (input.sourceSnapshotDigest !== undefined && input.sourceSnapshotDigest !== authority.sourceSnapshotDigest) ||
          (input.acceptedSynthesisDigest !== undefined &&
            input.acceptedSynthesisDigest !== authority.acceptedSynthesisDigest)
        )
          throw new TypeError("native publication requires complete exact source authority");
        const owner = this.database.sqlite
          .query<
            { id: string },
            [
              string,
              string,
              string,
              string,
              number,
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
          >(`SELECT jobs.id FROM review_jobs jobs
          JOIN repositories ON repositories.id = jobs.repository_id
          WHERE jobs.id = ? AND jobs.claim_token = ? AND jobs.state = 'RUNNING' AND jobs.lease_expires_at > ?
            AND jobs.repository_id = ? AND jobs.pull_request_number = ? AND jobs.head_sha = ? AND jobs.base_sha = ?
            AND jobs.evidence_epoch = ? AND jobs.request_epoch IS ? AND jobs.ci_fingerprint IS ?
            AND jobs.review_config_id = ? AND jobs.policy_digest = ?
            AND jobs.observed_description_digest = ? AND jobs.projection_digest = ?
            AND repositories.enabled = 1
            AND (repositories.review_config_id IS NULL OR repositories.review_config_id = jobs.review_config_id)
            AND (repositories.policy_digest IS NULL OR repositories.policy_digest = jobs.policy_digest)`)
          .get(
            authority.jobId,
            authority.jobClaimToken,
            now(),
            input.repositoryId,
            input.pullRequestNumber,
            input.headSha,
            input.baseSha,
            input.evidenceEpoch,
            input.requestEpoch ?? null,
            input.ciFingerprint ?? null,
            input.reviewConfigId,
            input.policyDigest,
            input.observedDescriptionDigest,
            input.projectionDigest,
          );
        if (owner == null || input.descriptionSnapshotKey !== makeDescriptionSnapshotKey(input))
          throw new Error("native publication requires exact live job authority");
        input = {
          ...input,
          sourceSnapshotDigest: authority.sourceSnapshotDigest,
          acceptedSynthesisDigest: authority.acceptedSynthesisDigest,
        };
      }
      const reusable = this.database.sqlite
        .query<
          {
            intent_id: string;
            action_id: string;
            intent_state: string;
            action_state: string;
            body: string;
            publisher_user_id: string | null;
            publisher_login: string | null;
            publisher_host: string | null;
            pre_post_login: string | null;
            pre_post_host: string | null;
          },
          [string, string, string, string, string, number]
        >(`SELECT intent.id AS intent_id, action.id AS action_id, intent.state AS intent_state,
            action.state AS action_state, intent.body, intent.publisher_user_id, intent.publisher_login,
            intent.publisher_host, pre_post.publisher_login AS pre_post_login,
            pre_post.publisher_host AS pre_post_host
          FROM review_publication_intents intent
          JOIN action_reservations action ON action.publication_intent_id = intent.id
          JOIN review_independent_publication_provenance_v1 provenance ON provenance.publication_intent_id = intent.id
          LEFT JOIN publication_pre_post_publishers_v1 pre_post
            ON pre_post.intent_id = intent.id AND pre_post.action_id = action.id
          WHERE intent.channel = 'review' AND intent.action_key = ? AND intent.identity_digest = ?
            AND intent.source_tree_id = ? AND intent.source_snapshot_digest = ?
            AND intent.accepted_synthesis_digest = ?
            AND provenance.source_tree_id = intent.source_tree_id
            AND provenance.source_snapshot_digest = intent.source_snapshot_digest
            AND provenance.accepted_synthesis_digest = intent.accepted_synthesis_digest
            AND provenance.publication_identity_digest = intent.identity_digest
            AND action.identity_digest = intent.identity_digest AND action.action_key = intent.action_key
            AND action.publication_target IS NULL AND action.publication_protocol IS NULL
            AND action.post_fenced_at IS NULL
            AND intent.state IN ('PENDING','DEFERRED','ACTIVE','RELEASED')
            AND action.state IN ('PENDING','DEFERRED','RESERVED','RELEASED') AND ? = 0`)
        .get(
          actionKey,
          identityDigest,
          input.sourceTreeId ?? "",
          input.sourceSnapshotDigest ?? "",
          input.acceptedSynthesisDigest ?? "",
          input.nativeAuthority === undefined ? 0 : 1,
        );
      const provenance = [input.sourceTreeId, input.sourceSnapshotDigest, input.acceptedSynthesisDigest];
      const provenanceCount = provenance.filter((value) => value !== undefined).length;
      if (input.nativeAuthority === undefined && provenanceCount !== 0 && provenanceCount !== provenance.length) {
        throw new TypeError("publication tree provenance must be all present or all absent");
      }
      if (
        (input.channel === "review" && input.nativeAuthority === undefined && provenanceCount !== provenance.length) ||
        (input.channel === "ci_failure" &&
          (provenanceCount !== 0 || input.sourceAuthority !== undefined || input.nativeAuthority !== undefined))
      ) {
        throw new TypeError("publication channel requires exact native provenance or no native provenance");
      }
      if (provenanceCount === provenance.length) {
        const sourceTreeId = input.sourceTreeId as string;
        const sourceSnapshotDigest = input.sourceSnapshotDigest as string;
        const acceptedSynthesisDigest = input.acceptedSynthesisDigest as string;
        if (!/^[0-9a-f]{64}$/.test(sourceSnapshotDigest) || !/^[0-9a-f]{64}$/.test(acceptedSynthesisDigest)) {
          throw new TypeError("publication tree provenance digests must be lowercase SHA-256 digests");
        }
        if (
          input.sourceAuthority === undefined ||
          input.sourceAuthority.treeId !== sourceTreeId ||
          input.sourceAuthority.acceptedSynthesisDigest !== acceptedSynthesisDigest
        ) {
          throw new Error("native publication requires exact accepted adjudication authority");
        }
        const independent = this.database.sqlite
          .query<{ state: string }, [string]>("SELECT state FROM review_independent_trees_v1 WHERE tree_id = ?")
          .get(sourceTreeId);
        if (independent?.state === "PUBLICATION_READY") {
          const tree = this.database.sqlite
            .query<
              { authority_digest: string; snapshot_digest: string; publication_intent_id: string | null },
              [string]
            >("SELECT authority_digest, snapshot_digest, publication_intent_id FROM review_agent_trees_v2 WHERE id = ?")
            .get(sourceTreeId);
          if (tree === null || tree === undefined) throw new Error("independent publication tree is unavailable");
          const existingBinding = this.database.sqlite
            .query<{ id: string }, [string, string]>(
              "SELECT id FROM review_tree_publication_intents_v2 WHERE tree_id = ? AND action_key = ?",
            )
            .get(sourceTreeId, actionKey);
          const publicationId = existingBinding?.id ?? randomUUID();
          const descriptionIdentityJson = canonicalizeJson({
            observedDescriptionDigest: input.observedDescriptionDigest,
            projectionDigest: input.projectionDigest,
            descriptionSnapshotKey: input.descriptionSnapshotKey,
          });
          if (existingBinding === null || existingBinding === undefined)
            this.database.sqlite
              .query(`INSERT INTO review_tree_publication_intents_v2
                (id, tree_id, authority_digest, snapshot_digest, accepted_synthesis_digest, evidence_epoch, request_epoch, ci_fingerprint, description_identity_json, action_key, state, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?)`)
              .run(
                publicationId,
                sourceTreeId,
                tree.authority_digest,
                tree.snapshot_digest,
                acceptedSynthesisDigest,
                input.evidenceEpoch,
                input.requestEpoch ?? null,
                input.ciFingerprint ?? null,
                descriptionIdentityJson,
                actionKey,
                now(),
                now(),
              );
        }
        const source = this.database.sqlite
          .query<
            {
              tree_id: string;
              repository_id: string;
              pull_request_number: number;
              head_sha: string;
              base_sha: string;
              review_config_id: string;
              policy_digest: string | null;
              tree_authority_digest: string;
              tree_snapshot_digest: string;
              tree_accepted_synthesis_digest: string | null;
              tree_publication_intent_id: string | null;
              tree_state: string;
              binding_id: string;
              binding_authority_digest: string;
              binding_snapshot_digest: string;
              binding_accepted_synthesis_digest: string;
              binding_evidence_epoch: string;
              binding_request_epoch: string | null;
              binding_ci_fingerprint: string | null;
              binding_description_identity_json: string | null;
              binding_state: string;
            },
            [string, string]
          >(`SELECT trees.id AS tree_id, trees.repository_id, trees.pull_request_number,
          trees.head_sha, trees.base_sha, trees.review_config_id, trees.policy_digest,
          trees.authority_digest AS tree_authority_digest, trees.snapshot_digest AS tree_snapshot_digest,
          trees.accepted_synthesis_digest AS tree_accepted_synthesis_digest,
          trees.publication_intent_id AS tree_publication_intent_id, trees.state AS tree_state,
          bindings.id AS binding_id, bindings.authority_digest AS binding_authority_digest,
          bindings.snapshot_digest AS binding_snapshot_digest,
          bindings.accepted_synthesis_digest AS binding_accepted_synthesis_digest,
          bindings.evidence_epoch AS binding_evidence_epoch, bindings.request_epoch AS binding_request_epoch,
          bindings.ci_fingerprint AS binding_ci_fingerprint,
          bindings.description_identity_json AS binding_description_identity_json,
          bindings.state AS binding_state
        FROM review_agent_trees_v2 AS trees
        JOIN review_tree_publication_intents_v2 AS bindings ON bindings.tree_id = trees.id
        WHERE trees.id = ? AND bindings.action_key = ?`)
          .get(sourceTreeId, actionKey);
        const descriptionIdentityJson = canonicalizeJson({
          observedDescriptionDigest: input.observedDescriptionDigest,
          projectionDigest: input.projectionDigest,
          descriptionSnapshotKey: input.descriptionSnapshotKey,
        });
        const bindingIsCurrent =
          source !== null &&
          source !== undefined &&
          source.binding_evidence_epoch === input.evidenceEpoch &&
          source.binding_request_epoch === (input.requestEpoch ?? null) &&
          source.binding_ci_fingerprint === (input.ciFingerprint ?? null) &&
          source.binding_description_identity_json === descriptionIdentityJson;
        const fresh =
          ((independent !== null && independent !== undefined && source?.tree_state === "ADMITTED") ||
            source?.tree_state === "FINALIZING") &&
          source?.binding_state === "PENDING" &&
          bindingIsCurrent;
        // A FINALIZING tree has already sealed accepted synthesis and its
        // original publication binding. A materially new request/evidence
        // epoch may reuse that immutable semantic authority without rewriting
        // the historical binding's validation metadata.
        const immutableReuse =
          (source?.tree_state === "COMPLETED" && source.binding_state === "COMPLETED") ||
          (source?.tree_state === "FINALIZING" && source.binding_state === "PENDING" && !bindingIsCurrent);
        if (
          source === null ||
          source === undefined ||
          (!fresh && !immutableReuse) ||
          source.repository_id !== input.repositoryId ||
          source.pull_request_number !== input.pullRequestNumber ||
          source.head_sha !== input.headSha ||
          source.base_sha !== input.baseSha ||
          source.review_config_id !== input.reviewConfigId ||
          source.policy_digest !== input.policyDigest ||
          source.tree_authority_digest !== source.binding_authority_digest ||
          source.tree_snapshot_digest !== sourceSnapshotDigest ||
          source.binding_snapshot_digest !== sourceSnapshotDigest ||
          ((independent === null || independent === undefined) &&
            source.tree_accepted_synthesis_digest !== acceptedSynthesisDigest) ||
          source.binding_accepted_synthesis_digest !== acceptedSynthesisDigest ||
          ((independent === null || independent === undefined) &&
            source.tree_publication_intent_id !== source.binding_id)
        ) {
          throw new Error("publication tree provenance does not match its native binding");
        }
        const publicationVerdict =
          independent === null || independent === undefined
            ? this.readAcceptedReviewTreePublicationAuthorityV1(sourceTreeId).verdict
            : input.sourceAuthority.verdict;
        if (input.channel !== "review" || input.verdict !== publicationVerdict) {
          throw new Error("native review tree provenance requires its accepted review verdict");
        }
      }
      if (reusable !== null && reusable !== undefined) {
        const intentReleased = reusable.intent_state === "RELEASED";
        const actionReleased = reusable.action_state === "RELEASED";
        if (intentReleased !== actionReleased) throw new PublicationIdentityConflictError();
        if (intentReleased) {
          const timestamp = now();
          const intentRearmed = this.database.sqlite
            .query(
              "UPDATE review_publication_intents SET state = 'PENDING', released_at = NULL, updated_at = ? WHERE id = ? AND state = 'RELEASED'",
            )
            .run(timestamp, reusable.intent_id);
          const actionRearmed = this.database.sqlite
            .query(
              "UPDATE action_reservations SET state = 'PENDING', released_at = NULL, updated_at = ? WHERE id = ? AND state = 'RELEASED' AND publication_target IS NULL AND post_fenced_at IS NULL",
            )
            .run(timestamp, reusable.action_id);
          if (intentRearmed.changes !== 1 || actionRearmed.changes !== 1) throw new PublicationIdentityConflictError();
        }
        const intentLoginExists = reusable.publisher_login !== null;
        const intentHostExists = reusable.publisher_host !== null;
        if (intentLoginExists !== intentHostExists) throw new PublicationIdentityConflictError();
        const missingHistoricalPublisher =
          !intentLoginExists &&
          !intentHostExists &&
          reusable.pre_post_login === null &&
          reusable.pre_post_host === null;
        if (reusable.publisher_user_id === null && missingHistoricalPublisher) {
          const canonicalLogin = input.publisherLogin?.toLowerCase();
          if (!canonicalLogin || !isGitHubPublicationLogin(canonicalLogin))
            throw new PublicationIdentityConflictError();
          this.database.sqlite
            .query(`INSERT INTO publication_pre_post_publishers_v1
            (receipt_id, intent_id, action_id, repository_id, identity_digest, action_key, body_digest,
              marker, publisher_login, publisher_host, reason, evidence, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'runtime_pre_post_binding',
              'authenticated_publisher_exact_unfenced_intent', ?)`)
            .run(
              randomUUID(),
              reusable.intent_id,
              reusable.action_id,
              input.repositoryId,
              identityDigest,
              actionKey,
              publicationBodyDigestV2(reusable.body),
              marker,
              canonicalLogin,
              input.publisherHost,
              now(),
            );
        } else {
          if (reusable.pre_post_host !== null && reusable.pre_post_host !== input.publisherHost)
            throw new PublicationIdentityConflictError();
          const hostMatches = intentHostExists
            ? reusable.publisher_host === input.publisherHost
            : reusable.pre_post_host === input.publisherHost;
          if (!hostMatches) throw new PublicationIdentityConflictError();
        }
        if (reusable.publisher_user_id === null) {
          if (!missingHistoricalPublisher) {
            const loginMatches = intentLoginExists
              ? reusable.publisher_login === (input.publisherLogin ?? null)
              : reusable.pre_post_login === input.publisherLogin?.toLowerCase();
            if (
              !loginMatches ||
              (reusable.pre_post_login !== null && reusable.pre_post_login !== input.publisherLogin?.toLowerCase())
            )
              throw new PublicationIdentityConflictError();
          }
          const sealed = this.database.sqlite
            .query(
              "UPDATE review_publication_intents SET publisher_user_id = ? WHERE id = ? AND publisher_user_id IS NULL",
            )
            .run(input.publisherUserId, reusable.intent_id);
          if (sealed.changes !== 1) throw new PublicationIdentityConflictError();
        } else if (reusable.publisher_user_id !== input.publisherUserId) {
          throw new PublicationIdentityConflictError();
        }
        return { intentId: reusable.intent_id, actionId: reusable.action_id, identityDigest, body: reusable.body };
      }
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
            publisher_login: string | null;
            publisher_host: string | null;
            publisher_user_id: string | null;
            body_digest: string;
            source_tree_id: string | null;
            source_snapshot_digest: string | null;
            accepted_synthesis_digest: string | null;
          },
          [string]
        >(
          "SELECT id, request_epoch, ci_fingerprint, review_config_id, policy_digest, observed_description_digest, projection_digest, description_snapshot_key, publisher_login, publisher_host, publisher_user_id, body_digest, source_tree_id, source_snapshot_digest, accepted_synthesis_digest FROM review_publication_intents WHERE identity_digest = ?",
        )
        .get(identityDigest);
      const intentId = existing?.id ?? randomUUID();
      let sealedReleasedPublisher = false;
      if (
        existing &&
        (existing.request_epoch !== (input.requestEpoch ?? null) ||
          existing.ci_fingerprint !== (input.ciFingerprint ?? null) ||
          existing.review_config_id !== input.reviewConfigId ||
          existing.policy_digest !== input.policyDigest ||
          existing.observed_description_digest !== input.observedDescriptionDigest ||
          existing.projection_digest !== input.projectionDigest ||
          existing.description_snapshot_key !== input.descriptionSnapshotKey ||
          existing.body_digest !== bodyDigest ||
          existing.source_tree_id !== (input.sourceTreeId ?? null) ||
          existing.source_snapshot_digest !== (input.sourceSnapshotDigest ?? null) ||
          existing.accepted_synthesis_digest !== (input.acceptedSynthesisDigest ?? null))
      )
        throw new PublicationIdentityConflictError();
      if (
        existing &&
        (existing.publisher_user_id !== input.publisherUserId ||
          existing.publisher_login !== (input.publisherLogin ?? null) ||
          existing.publisher_host !== (input.publisherHost ?? null))
      ) {
        const canonicalPublisherLogin = input.publisherLogin?.toLowerCase();
        // This is evidence of the current authenticated publisher before the first
        // fence, never a claim about who published a historical external object.
        const row = this.database.sqlite
          .query<any, [string]>(`SELECT i.*, a.id AS action_id, a.state AS action_state,
            a.publication_target, a.publication_protocol, a.post_fenced_at,
            a.confirmed_at AS action_confirmed_at, a.absent_at AS action_absent_at,
            a.released_at AS action_released_at, a.owner_job_id, a.owner_job_epoch, a.owner_claim_token,
            r.provider, r.github_host
          FROM review_publication_intents i
          JOIN action_reservations a ON a.publication_intent_id = i.id AND a.identity_digest = i.identity_digest
            AND a.action_key = i.action_key AND a.repository_id = i.repository_id
            AND a.pull_request_number = i.pull_request_number AND a.head_sha = i.head_sha
          JOIN repositories r ON r.id = i.repository_id WHERE i.id = ?`)
          .get(intentId);
        const prior = this.database.sqlite
          .query<any, [string]>("SELECT * FROM publication_pre_post_publishers_v1 WHERE intent_id = ?")
          .get(intentId);
        const receiptFields = {
          intent_id: intentId,
          action_id: row?.action_id,
          repository_id: input.repositoryId,
          identity_digest: identityDigest,
          action_key: actionKey,
          body_digest: bodyDigest,
          marker,
          publisher_login: canonicalPublisherLogin,
          publisher_host: input.publisherHost,
          reason: "runtime_pre_post_binding",
          evidence: "authenticated_publisher_exact_unfenced_intent",
        };
        const stablePublisherId = existing.publisher_user_id !== null;
        if (
          prior &&
          Object.entries(receiptFields).some(
            ([key, value]) => !(stablePublisherId && key === "publisher_login") && prior[key] !== value,
          )
        )
          throw new PublicationIdentityConflictError();
        let canonicalHost = false;
        try {
          const host = new URL(`https://${input.publisherHost}`);
          canonicalHost =
            host.host === input.publisherHost &&
            host.username === "" &&
            host.password === "" &&
            host.pathname === "/" &&
            host.search === "" &&
            host.hash === "" &&
            !host.hostname.endsWith(".") &&
            host.hostname !== "api.github.com" &&
            (host.hostname.startsWith("[") ||
              host.hostname.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)));
        } catch {}
        const publisherIdentityMatches = stablePublisherId
          ? existing.publisher_user_id === input.publisherUserId &&
            (existing.publisher_host === input.publisherHost ||
              (existing.publisher_login === null &&
                existing.publisher_host === null &&
                prior?.publisher_host === input.publisherHost))
          : (existing.publisher_login === null && existing.publisher_host === null) ||
            (existing.publisher_login === (input.publisherLogin ?? null) &&
              existing.publisher_host === input.publisherHost);
        const ownerTransferEligible =
          input.nativeAuthority !== undefined &&
          row?.owner_job_id === input.nativeAuthority.jobId &&
          row.owner_job_epoch === input.evidenceEpoch &&
          ["PENDING", "DEFERRED", "RELEASED"].includes(row.action_state);
        const publisherSealStateEligible =
          ((row?.state === "PENDING" || row?.state === "DEFERRED" || row?.state === "ACTIVE") &&
            (row?.action_state === "PENDING" || row?.action_state === "DEFERRED" || row?.action_state === "RESERVED") &&
            row?.released_at === null &&
            row?.action_released_at === null) ||
          (row?.state === "RELEASED" &&
            row?.action_state === "RELEASED" &&
            row?.released_at !== null &&
            row?.action_released_at !== null &&
            (input.sourceTreeId !== undefined || input.nativeAuthority !== undefined));
        if (
          !row ||
          !publisherIdentityMatches ||
          (!stablePublisherId && existing.publisher_host === null && !canonicalPublisherLogin) ||
          (canonicalPublisherLogin !== undefined && !isGitHubPublicationLogin(canonicalPublisherLogin)) ||
          !canonicalHost ||
          row.provider !== "github" ||
          row.github_host !== input.publisherHost ||
          row.identity_version !== 2 ||
          row.repository_id !== input.repositoryId ||
          row.channel !== input.channel ||
          row.pull_request_number !== input.pullRequestNumber ||
          row.head_sha !== input.headSha ||
          row.base_sha !== input.baseSha ||
          row.verdict !== input.verdict ||
          row.evidence_epoch !== input.evidenceEpoch ||
          row.action_key !== actionKey ||
          row.marker !== marker ||
          row.body !== input.body ||
          row.body_digest !== bodyDigest ||
          (!stablePublisherId &&
            (!publisherSealStateEligible ||
              row.publication_target !== null ||
              row.publication_protocol !== null ||
              row.post_fenced_at !== null ||
              row.confirmed_at !== null ||
              row.absent_at !== null ||
              row.action_confirmed_at !== null ||
              row.action_absent_at !== null)) ||
          (input.nativeAuthority !== undefined &&
            (row.owner_job_id !== input.nativeAuthority.jobId ||
              row.owner_job_epoch !== input.evidenceEpoch ||
              (row.owner_claim_token !== input.nativeAuthority.jobClaimToken && !ownerTransferEligible)))
        )
          throw new PublicationIdentityConflictError();
        if (!stablePublisherId && existing.publisher_login === null && existing.publisher_host === null && !prior)
          this.database.sqlite
            .query(`INSERT INTO publication_pre_post_publishers_v1
            (receipt_id, intent_id, action_id, repository_id, identity_digest, action_key, body_digest,
              marker, publisher_login, publisher_host, reason, evidence, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(
              randomUUID(),
              intentId,
              row.action_id,
              input.repositoryId,
              identityDigest,
              actionKey,
              bodyDigest,
              marker,
              canonicalPublisherLogin!,
              input.publisherHost,
              receiptFields.reason,
              receiptFields.evidence,
              now(),
            );
        if (!stablePublisherId) {
          this.database.sqlite
            .query(`UPDATE review_publication_intents SET publisher_user_id = ? WHERE id = ?`)
            .run(input.publisherUserId, intentId);
          sealedReleasedPublisher = row.state === "RELEASED";
        }
      }
      if (!existing)
        this.database.sqlite
          .query(`INSERT INTO review_publication_intents (id, identity_version, identity_digest, channel, repository_id, pull_request_number, head_sha, base_sha, verdict, evidence_epoch, request_epoch, ci_fingerprint, review_config_id, policy_digest, observed_description_digest, projection_digest, description_snapshot_key, publisher_login, publisher_host, publisher_user_id, action_key, marker, body, body_digest, source_tree_id, source_snapshot_digest, accepted_synthesis_digest, state, created_at, updated_at)
        VALUES (?, 2, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?)`)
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
            input.publisherLogin ?? null,
            input.publisherHost ?? null,
            input.publisherUserId,
            actionKey,
            marker,
            input.body,
            bodyDigest,
            input.sourceTreeId ?? null,
            input.sourceSnapshotDigest ?? null,
            input.acceptedSynthesisDigest ?? null,
            now(),
            now(),
          );
      const action = this.database.sqlite
        .query<
          { id: string; state: string; publication_target: string | null; post_fenced_at: string | null },
          [string]
        >(
          "SELECT id, state, publication_target, post_fenced_at FROM action_reservations WHERE publication_intent_id = ?",
        )
        .get(intentId);
      const actionId = action?.id ?? randomUUID();
      if (input.nativeAuthority !== undefined && action) {
        const owner = this.database.sqlite
          .query<
            { owner_job_id: string | null; owner_job_epoch: string | null; owner_claim_token: string | null },
            [string]
          >("SELECT owner_job_id, owner_job_epoch, owner_claim_token FROM action_reservations WHERE id = ?")
          .get(actionId);
        if (
          owner?.owner_job_id !== input.nativeAuthority.jobId ||
          owner?.owner_job_epoch !== input.evidenceEpoch ||
          owner?.owner_claim_token !== input.nativeAuthority.jobClaimToken
        ) {
          const timestamp = now();
          const transferred = this.database.sqlite
            .query(`UPDATE action_reservations SET owner_claim_token = ?,
              state = CASE WHEN state = 'RELEASED' THEN 'PENDING' ELSE state END,
              released_at = NULL, updated_at = ?
              WHERE id = ? AND owner_job_id = ? AND owner_job_epoch = ? AND owner_claim_token IS ?
                AND state IN ('PENDING','DEFERRED','RELEASED')
                AND publication_target IS NULL AND post_fenced_at IS NULL AND confirmed_at IS NULL AND absent_at IS NULL
                AND EXISTS (SELECT 1 FROM review_publication_intents i WHERE i.id = publication_intent_id
                  AND i.state IN ('PENDING','DEFERRED','RELEASED'))
                AND NOT EXISTS (SELECT 1 FROM review_jobs old WHERE old.id = owner_job_id
                  AND old.claim_token = owner_claim_token AND old.state = 'RUNNING' AND old.lease_expires_at > ?)`)
            .run(
              input.nativeAuthority.jobClaimToken,
              timestamp,
              actionId,
              input.nativeAuthority.jobId,
              input.evidenceEpoch,
              owner?.owner_claim_token ?? null,
              timestamp,
            );
          if (transferred.changes !== 1) throw new PublicationIdentityConflictError();
          if (action.state === "RELEASED") {
            const rearmed = this.database.sqlite
              .query(
                "UPDATE review_publication_intents SET state = 'PENDING', released_at = NULL, updated_at = ? WHERE id = ? AND state = 'RELEASED'",
              )
              .run(timestamp, intentId);
            if (rearmed.changes !== 1) throw new PublicationIdentityConflictError();
            action.state = "PENDING";
          }
        }
      }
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
      if (!action && input.nativeAuthority !== undefined)
        this.database.sqlite
          .query(
            `UPDATE action_reservations SET owner_job_id = ?, owner_job_epoch = ?, owner_claim_token = ? WHERE id = ?`,
          )
          .run(input.nativeAuthority.jobId, input.evidenceEpoch, input.nativeAuthority.jobClaimToken, actionId);
      if (
        action?.state === "RELEASED" &&
        action.publication_target === null &&
        action.post_fenced_at === null &&
        (input.sourceTreeId !== undefined || input.nativeAuthority !== undefined)
      ) {
        const exactBinding =
          input.nativeAuthority !== undefined
            ? { id: intentId }
            : this.database.sqlite
                .query<{ id: string }, [string, string, string]>(`SELECT binding.id FROM review_agent_trees_v2 tree
          JOIN review_tree_publication_intents_v2 binding ON binding.id = tree.publication_intent_id AND binding.tree_id = tree.id
          WHERE tree.id = ? AND tree.state = 'FINALIZING' AND binding.state = 'PENDING' AND binding.action_key = ?
            AND binding.evidence_epoch = ?`)
                .get(input.sourceTreeId!, actionKey, input.evidenceEpoch);
        if (exactBinding == null) throw new PublicationIdentityConflictError();
        const timestamp = now();
        const rearmedAction = this.database.sqlite
          .query(
            "UPDATE action_reservations SET state = 'PENDING', released_at = NULL, updated_at = ? WHERE id = ? AND state = 'RELEASED' AND publication_target IS NULL AND post_fenced_at IS NULL",
          )
          .run(timestamp, action.id);
        const rearmedIntent = this.database.sqlite
          .query(
            "UPDATE review_publication_intents SET state = 'PENDING', released_at = NULL, updated_at = ? WHERE id = ? AND state = 'RELEASED'",
          )
          .run(timestamp, intentId);
        if (rearmedAction.changes !== 1 || rearmedIntent.changes !== 1)
          throw new Error("unfenced publication action rearm CAS failed");
      }
      if (sealedReleasedPublisher) {
        const rearmed = this.database.sqlite
          .query<{ state: string; action_state: string }, [string]>(`SELECT i.state, a.state AS action_state
            FROM review_publication_intents i JOIN action_reservations a ON a.publication_intent_id = i.id
            WHERE i.id = ?`)
          .get(intentId);
        if (rearmed?.state !== "PENDING" || rearmed.action_state !== "PENDING")
          throw new PublicationIdentityConflictError();
      }
      if (input.sourceAuthority !== undefined) {
        this.insertReviewPublicationSourceProvenanceV1({
          schema: "parang.review-publication-source-provenance.v1",
          publicationIntentId: intentId,
          publicationIdentityDigest: identityDigest,
          sourceTreeId: input.sourceTreeId!,
          sourceSnapshotDigest: input.sourceSnapshotDigest!,
          engineBindingDigest: input.sourceAuthority.engineBindingDigest,
          rawEvidenceDigest: input.sourceAuthority.rawEvidenceDigest,
          receiptLedgerDigest: input.sourceAuthority.receiptLedgerDigest,
          validatedFindingsDigest: input.sourceAuthority.validatedFindingsDigest,
          acceptedAdjudicationDigest: input.sourceAuthority.acceptedAdjudicationDigest,
          finalEvidenceDigest: input.sourceAuthority.finalEvidenceDigest,
          acceptedSynthesisDigest: input.sourceAuthority.acceptedSynthesisDigest,
        });
        const tree = this.database.sqlite
          .query<
            {
              state: string;
              authority_digest: string;
              snapshot_digest: string;
              accepted_synthesis_digest: string | null;
              publication_intent_id: string | null;
              binding_evidence_epoch: string | null;
              binding_request_epoch: string | null;
              binding_ci_fingerprint: string | null;
              binding_description_identity_json: string | null;
              binding_action_key: string | null;
              binding_state: string | null;
            },
            [string]
          >(
            `SELECT tree.state, tree.authority_digest, tree.snapshot_digest, tree.accepted_synthesis_digest, tree.publication_intent_id,
            binding.evidence_epoch AS binding_evidence_epoch, binding.request_epoch AS binding_request_epoch,
            binding.ci_fingerprint AS binding_ci_fingerprint, binding.description_identity_json AS binding_description_identity_json,
            binding.action_key AS binding_action_key, binding.state AS binding_state
          FROM review_agent_trees_v2 tree LEFT JOIN review_tree_publication_intents_v2 binding ON binding.id = tree.publication_intent_id
          WHERE tree.id = ?`,
          )
          .get(input.sourceTreeId!);
        const descriptionIdentityJson = canonicalizeJson({
          observedDescriptionDigest: input.observedDescriptionDigest,
          projectionDigest: input.projectionDigest,
          descriptionSnapshotKey: input.descriptionSnapshotKey,
        });
        const bindingIsCurrent =
          tree?.binding_evidence_epoch === input.evidenceEpoch &&
          tree.binding_request_epoch === (input.requestEpoch ?? null) &&
          tree.binding_ci_fingerprint === (input.ciFingerprint ?? null) &&
          tree.binding_description_identity_json === descriptionIdentityJson &&
          tree.binding_action_key === actionKey;
        if (
          (tree?.state === "FINALIZING" || tree?.state === "COMPLETED") &&
          tree.accepted_synthesis_digest === input.acceptedSynthesisDigest &&
          !bindingIsCurrent
        ) {
          if (
            tree.binding_state === "PENDING" &&
            tree.binding_action_key !== null &&
            !tree.binding_action_key.startsWith("tree-seal:v2:")
          ) {
            const unfenced = this.database.sqlite
              .query<
                { binding_id: string; publication_id: string; action_id: string },
                [string, string]
              >(`SELECT binding.id AS binding_id, publication.id AS publication_id, action.id AS action_id
              FROM review_tree_publication_intents_v2 binding
              JOIN review_publication_intents publication ON publication.source_tree_id = binding.tree_id AND publication.action_key = binding.action_key
              JOIN action_reservations action ON action.publication_intent_id = publication.id
              WHERE binding.id = ? AND binding.tree_id = ? AND binding.state = 'PENDING'
                AND publication.state IN ('PENDING','DEFERRED')
                AND action.state IN ('PENDING','DEFERRED') AND action.publication_target IS NULL
                AND action.post_fenced_at IS NULL AND action.confirmed_at IS NULL AND action.absent_at IS NULL`)
              .get(tree.publication_intent_id!, input.sourceTreeId!);
            if (unfenced == null) throw new PublicationIdentityConflictError();
            const timestamp = now();
            const releasedBinding = this.database.sqlite
              .query(
                "UPDATE review_tree_publication_intents_v2 SET state = 'RELEASED', updated_at = ? WHERE id = ? AND tree_id = ? AND state = 'PENDING'",
              )
              .run(timestamp, unfenced.binding_id, input.sourceTreeId!);
            const releasedAction = this.database.sqlite
              .query(
                "UPDATE action_reservations SET state = 'RELEASED', released_at = ?, updated_at = ?, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE id = ? AND state IN ('PENDING','DEFERRED') AND publication_target IS NULL AND post_fenced_at IS NULL",
              )
              .run(timestamp, timestamp, unfenced.action_id);
            const releasedPublication = this.database.sqlite
              .query(
                "UPDATE review_publication_intents SET state = 'RELEASED', released_at = ?, updated_at = ? WHERE id = ? AND state IN ('PENDING','DEFERRED')",
              )
              .run(timestamp, timestamp, unfenced.publication_id);
            if (releasedBinding.changes !== 1 || releasedAction.changes !== 1 || releasedPublication.changes !== 1)
              throw new Error("unfenced publication binding recovery CAS failed");
          }
          const unresolvedBinding =
            tree.binding_action_key === null
              ? undefined
              : this.database.sqlite
                  .query<{ id: string }, [string, string]>(`SELECT action.id FROM action_reservations action
            JOIN review_publication_intents publication ON publication.id = action.publication_intent_id
            WHERE publication.source_tree_id = ? AND publication.action_key = ?
              AND action.state NOT IN ('RELEASED','ABSENT') LIMIT 1`)
                  .get(input.sourceTreeId!, tree.binding_action_key);
          if (unresolvedBinding != null) throw new PublicationIdentityConflictError();
          const bindingId = `reuse:${intentId}`;
          this.database.sqlite
            .query(`INSERT INTO review_tree_publication_intents_v2
            (id, tree_id, authority_digest, snapshot_digest, accepted_synthesis_digest, evidence_epoch, request_epoch, ci_fingerprint, description_identity_json, action_key, state, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?)
            ON CONFLICT(id) DO NOTHING`)
            .run(
              bindingId,
              input.sourceTreeId!,
              tree.authority_digest,
              tree.snapshot_digest,
              input.acceptedSynthesisDigest!,
              input.evidenceEpoch,
              input.requestEpoch ?? null,
              input.ciFingerprint ?? null,
              descriptionIdentityJson,
              actionKey,
              now(),
              now(),
            );
          const rebound = this.database.sqlite
            .query(
              "UPDATE review_agent_trees_v2 SET publication_intent_id = ?, updated_at = ? WHERE id = ? AND state IN ('FINALIZING','COMPLETED') AND publication_intent_id IS ?",
            )
            .run(bindingId, now(), input.sourceTreeId!, tree.publication_intent_id);
          if (
            rebound.changes !== 1 &&
            this.database.sqlite
              .query<{ publication_intent_id: string | null }, [string]>(
                "SELECT publication_intent_id FROM review_agent_trees_v2 WHERE id = ?",
              )
              .get(input.sourceTreeId!)?.publication_intent_id !== bindingId
          ) {
            throw new Error("review tree publication reuse binding CAS failed");
          }
        }
      }
      return { intentId, actionId, identityDigest };
    });
  }

  private publicationSourceProvenanceCurrentV1(intentId: string): boolean {
    const independent = this.database.sqlite
      .query<{ current: number }, [string]>(`SELECT CASE WHEN
        provenance.publication_identity_digest = intent.identity_digest
        AND provenance.source_tree_id = intent.source_tree_id
        AND provenance.source_snapshot_digest = intent.source_snapshot_digest
        AND provenance.accepted_synthesis_digest = intent.accepted_synthesis_digest
        AND provenance.engine_binding_digest = tree.engine_digest
        AND provenance.raw_evidence_digest = json_extract(artifact.canonical_json, '$.rawEvidenceDigest')
        AND provenance.receipt_ledger_digest = json_extract(artifact.canonical_json, '$.receiptLedgerDigest')
        AND provenance.validated_findings_digest = json_extract(artifact.canonical_json, '$.laneSetDigest')
        AND provenance.accepted_adjudication_digest = json_extract(artifact.canonical_json, '$.summaryDigest')
        AND provenance.final_evidence_digest = json_extract(artifact.canonical_json, '$.finalEvidenceDigest')
        AND artifact.artifact_digest = provenance.accepted_synthesis_digest
        AND binding.evidence_epoch = intent.evidence_epoch
        AND binding.request_epoch IS intent.request_epoch
        AND binding.ci_fingerprint IS intent.ci_fingerprint
        AND binding.action_key = intent.action_key
        AND json_extract(binding.description_identity_json, '$.observedDescriptionDigest') = intent.observed_description_digest
        AND json_extract(binding.description_identity_json, '$.projectionDigest') = intent.projection_digest
        AND json_extract(binding.description_identity_json, '$.descriptionSnapshotKey') = intent.description_snapshot_key
        AND independent_tree.state IN ('PUBLICATION_READY','PUBLISHED') AND binding.state IN ('PENDING','COMPLETED')
        THEN 1 ELSE 0 END AS current
        FROM review_publication_intents intent
        JOIN review_independent_publication_provenance_v1 provenance ON provenance.publication_intent_id = intent.id
        JOIN review_independent_trees_v1 independent_tree ON independent_tree.tree_id = provenance.source_tree_id
        JOIN review_agent_trees_v2 tree ON tree.id = independent_tree.tree_id
        JOIN review_wrapup_artifacts_v1 artifact ON artifact.tree_id = tree.id AND artifact.phase = 'NORMALIZE'
        JOIN review_tree_publication_intents_v2 binding ON binding.tree_id = tree.id AND binding.action_key = intent.action_key
        WHERE intent.id = ?`)
      .get(intentId);
    if (independent?.current === 1) return true;
    const row = this.database.sqlite
      .query<{ current: number }, [string]>(`SELECT CASE
      WHEN intent.source_tree_id IS NULL THEN CASE WHEN provenance.publication_intent_id IS NULL AND (
        (intent.channel = 'ci_failure' AND intent.source_snapshot_digest IS NULL AND intent.accepted_synthesis_digest IS NULL)
        OR (intent.channel = 'review'
          AND length(intent.source_snapshot_digest) = 64 AND intent.source_snapshot_digest NOT GLOB '*[^0-9a-f]*'
          AND length(intent.accepted_synthesis_digest) = 64 AND intent.accepted_synthesis_digest NOT GLOB '*[^0-9a-f]*')
      ) THEN 1 ELSE 0 END
      WHEN provenance.publication_intent_id IS NOT NULL
        AND provenance.publication_identity_digest = intent.identity_digest
        AND provenance.source_tree_id = intent.source_tree_id
        AND provenance.source_snapshot_digest = intent.source_snapshot_digest
        AND provenance.accepted_synthesis_digest = intent.accepted_synthesis_digest
        AND provenance.engine_binding_digest = state.engine_binding_digest
        AND provenance.raw_evidence_digest = state.raw_evidence_digest
        AND provenance.receipt_ledger_digest = state.receipt_ledger_digest
        AND provenance.validated_findings_digest = state.validated_findings_digest
        AND provenance.accepted_adjudication_digest = final.accepted_adjudication_digest
        AND provenance.final_evidence_digest = final.final_evidence_digest
        AND synthesis.state = 'ACCEPTED' AND synthesis.accepted_digest = provenance.accepted_synthesis_digest
        AND tree.id = provenance.source_tree_id
        AND tree.publication_intent_id = binding.id
        AND tree.authority_digest = binding.authority_digest
        AND tree.snapshot_digest = binding.snapshot_digest
        AND tree.accepted_synthesis_digest = binding.accepted_synthesis_digest
        AND binding.evidence_epoch = intent.evidence_epoch
        AND binding.request_epoch IS intent.request_epoch
        AND binding.ci_fingerprint IS intent.ci_fingerprint
        AND binding.action_key = intent.action_key
        AND json_extract(binding.description_identity_json, '$.observedDescriptionDigest') = intent.observed_description_digest
        AND json_extract(binding.description_identity_json, '$.projectionDigest') = intent.projection_digest
        AND json_extract(binding.description_identity_json, '$.descriptionSnapshotKey') = intent.description_snapshot_key
        AND tree.state IN ('FINALIZING','COMPLETED') AND binding.state IN ('PENDING','COMPLETED')
      THEN 1 ELSE 0 END AS current
      FROM review_publication_intents AS intent
      LEFT JOIN review_publication_source_provenance_v1 AS provenance ON provenance.publication_intent_id = intent.id
      LEFT JOIN review_tree_adjudication_states_v1 AS state ON state.tree_id = intent.source_tree_id
      LEFT JOIN review_adjudication_final_v1 AS final ON final.tree_id = intent.source_tree_id
      LEFT JOIN review_synthesis_attempts_v2 AS synthesis ON synthesis.tree_id = intent.source_tree_id AND synthesis.state = 'ACCEPTED'
      LEFT JOIN review_agent_trees_v2 AS tree ON tree.id = intent.source_tree_id
      LEFT JOIN review_tree_publication_intents_v2 AS binding ON binding.tree_id = tree.id AND binding.id = tree.publication_intent_id
      WHERE intent.id = ?`)
      .get(intentId);
    return row?.current === 1;
  }

  reservePublicationIntentV2(
    intentId: string,
    actionId: string,
    owner?: { readonly jobId: string; readonly jobEpoch: string; readonly jobClaimToken: string },
    leaseMs = DEFAULT_LEASE_MS,
  ): ActionReservation | null {
    return this.database.transaction(() => {
      if (!this.publicationSourceProvenanceCurrentV1(intentId)) return null;
      if (owner !== undefined && (!owner.jobId || !owner.jobEpoch || !owner.jobClaimToken)) return null;
      const source = this.database.sqlite
        .query<{ channel: string; source_tree_id: string | null }, [string]>(
          "SELECT channel, source_tree_id FROM review_publication_intents WHERE id = ?",
        )
        .get(intentId);
      if (source?.channel === "review" && owner === undefined) return null;
      const timestamp = now();
      if (source?.channel === "review" && source.source_tree_id === null && owner !== undefined) {
        this.database.sqlite
          .query(`UPDATE action_reservations SET owner_claim_token = ?
            WHERE id = ? AND publication_intent_id = ? AND state IN ('PENDING','DEFERRED','RELEASED')
              AND publication_target IS NULL AND owner_job_id = ? AND owner_job_epoch = ?
              AND owner_claim_token IS NOT ?
              AND EXISTS (SELECT 1 FROM review_jobs job JOIN review_runs run
                ON run.id = ? AND run.job_id = job.id AND run.evidence_epoch = ?
                WHERE job.id = ? AND job.evidence_epoch = ? AND job.claim_token = ?
                  AND job.state = 'RUNNING' AND run.state = 'RUNNING' AND job.lease_expires_at > ?)`)
          .run(
            owner.jobClaimToken,
            actionId,
            intentId,
            owner.jobId,
            owner.jobEpoch,
            owner.jobClaimToken,
            owner.jobClaimToken,
            owner.jobEpoch,
            owner.jobId,
            owner.jobEpoch,
            owner.jobClaimToken,
            timestamp,
          );
      }
      const token = randomUUID();
      const updated = this.database.sqlite
        .query(`UPDATE action_reservations SET state = 'RESERVED', claim_token = ?, reserved_at = ?, heartbeat_at = ?, lease_expires_at = ?, owner_job_id = ?, owner_job_epoch = ?, owner_claim_token = ?, updated_at = ?
        WHERE id = ? AND publication_intent_id = ? AND publication_target IS NULL AND state IN ('PENDING','DEFERRED')
          AND EXISTS (SELECT 1 FROM review_publication_intents AS intents JOIN repositories ON repositories.id = intents.repository_id
            WHERE intents.id = ? AND intents.state IN ('PENDING','DEFERRED')
              AND (repositories.review_config_id IS NULL OR intents.review_config_id = repositories.review_config_id)
              AND (repositories.policy_digest IS NULL OR intents.policy_digest = repositories.policy_digest)
              AND (intents.channel <> 'review' OR intents.source_tree_id IS NOT NULL OR (
                action_reservations.owner_job_id = ? AND action_reservations.owner_job_epoch = ?
                AND action_reservations.owner_claim_token = ?)))
          AND (? IS NULL OR EXISTS (
            SELECT 1 FROM review_jobs AS jobs JOIN review_publication_intents AS intents ON intents.id = ?
            WHERE jobs.id = ? AND jobs.evidence_epoch = ? AND jobs.claim_token = ? AND jobs.evidence_epoch = intents.evidence_epoch
              AND jobs.repository_id = intents.repository_id AND jobs.pull_request_number = intents.pull_request_number
              AND jobs.head_sha = intents.head_sha AND jobs.base_sha = intents.base_sha
              AND jobs.review_config_id = intents.review_config_id AND jobs.policy_digest = intents.policy_digest
              AND (intents.channel <> 'review' OR intents.source_tree_id IS NOT NULL OR (
                jobs.request_epoch IS intents.request_epoch AND jobs.ci_fingerprint IS intents.ci_fingerprint
                AND jobs.observed_description_digest = intents.observed_description_digest
                AND jobs.projection_digest = intents.projection_digest))
              AND jobs.state = 'RUNNING' AND jobs.claim_token IS NOT NULL AND jobs.lease_expires_at > ?
          ))`)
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
          owner?.jobId ?? null,
          owner?.jobEpoch ?? null,
          owner?.jobClaimToken ?? null,
          owner?.jobId ?? null,
          intentId,
          owner?.jobId ?? null,
          owner?.jobEpoch ?? null,
          owner?.jobClaimToken ?? null,
          timestamp,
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

  /**
   * A confirmed job-owned review also answers the request projection its own
   * POST fence observed: an admitted attempt keeps its original request epoch
   * while a same-head re-request moves the projection. A request projected
   * only after that fence is a later re-request and stays open.
   */
  private settleRequestProjectionAnsweredAtFence(actionId: string, intentId: string, timestamp: string): void {
    this.database.sqlite
      .query(`UPDATE review_requests SET cleared_at = ?, cleared_reason = 'review_submitted'
      WHERE cleared_at IS NULL AND EXISTS (
        SELECT 1 FROM action_reservations AS confirmed
        JOIN review_publication_intents AS intents ON intents.id = confirmed.publication_intent_id
        WHERE confirmed.id = ? AND intents.id = ? AND confirmed.state = 'CONFIRMED' AND intents.state = 'CONFIRMED'
          AND intents.channel = 'review'
          AND intents.repository_id = review_requests.repository_id
          AND intents.pull_request_number = review_requests.pull_request_number
          AND lower(intents.head_sha) = lower(review_requests.head_sha)
          AND CASE WHEN json_valid(confirmed.detail_json) THEN
            json_extract(confirmed.detail_json, '$.projectedRequestEpochAtFence') =
              COALESCE(review_requests.request_epoch, review_requests.requested_at, review_requests.observed_at)
          END
      )`)
      .run(timestamp, actionId, intentId);
  }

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
  }): boolean {
    assertPublisherIdHost(input.publisherUserId, input.publisherHost);
    const timestamp = now();
    return this.database.transaction(() => {
      if (!this.publicationSourceProvenanceCurrentV1(input.intentId)) return false;
      const fenceDetail = canonicalizeJson({
        event: "post-fenced",
        actionId: input.actionId,
        target: input.target,
      });
      return (
        this.database.sqlite
          .query(`UPDATE action_reservations SET state = 'POST_FENCED', publication_target = ?, publication_protocol = 'github_review_v1', post_fenced_at = ?, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL,
        detail_json = json_patch(?, json_object('projectedRequestEpochAtFence',
          CASE WHEN action_reservations.owner_job_id IS NOT NULL THEN ${projectedRequestEpochAtFenceSql} END)), updated_at = ?
      WHERE id = ? AND publication_intent_id = ? AND identity_digest = ? AND action_key = ? AND state = 'RESERVED' AND publication_target IS NULL AND claim_token = ? AND lease_expires_at > ?
        AND EXISTS (
          SELECT 1 FROM review_publication_intents AS intents JOIN repositories ON repositories.id = intents.repository_id
          WHERE intents.id = ? AND intents.identity_digest = ? AND intents.action_key = ? AND intents.body_digest = ?
            AND intents.publisher_user_id = ? AND repositories.github_host = ?
            AND (intents.publisher_host = repositories.github_host OR (
              intents.publisher_login IS NULL AND intents.publisher_host IS NULL AND EXISTS (
                SELECT 1 FROM publication_pre_post_publishers_v1 b
                WHERE b.intent_id = intents.id AND b.action_id = action_reservations.id
                  AND b.repository_id = intents.repository_id AND b.identity_digest = intents.identity_digest
                  AND b.action_key = intents.action_key AND b.body_digest = intents.body_digest AND b.marker = intents.marker
                  AND b.publisher_host = repositories.github_host)))
            AND repositories.provider = 'github'
            AND intents.state = 'ACTIVE' AND repositories.enabled = 1
            AND (intents.channel <> 'review' OR NOT EXISTS (
              -- A same-head review POST that is already fenced or being
              -- reconciled owns the review channel until it settles.
              SELECT 1 FROM action_reservations AS unresolved
              JOIN review_publication_intents AS unresolved_intents
                ON unresolved_intents.id = unresolved.publication_intent_id
              WHERE unresolved.id <> action_reservations.id
                AND unresolved.repository_id = intents.repository_id
                AND unresolved.pull_request_number = intents.pull_request_number
                AND lower(unresolved.head_sha) = lower(intents.head_sha)
                AND unresolved.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING')
                AND unresolved_intents.channel = 'review'
            ))
            AND (repositories.review_config_id IS NULL OR intents.review_config_id = repositories.review_config_id)
            AND (repositories.policy_digest IS NULL OR intents.policy_digest = repositories.policy_digest)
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
                    AND (repositories.review_config_id IS NULL OR ci.review_config_id IS NULL OR ci.review_config_id = repositories.review_config_id)
                    AND (repositories.policy_digest IS NULL OR ci.policy_digest IS NULL OR ci.policy_digest = repositories.policy_digest)
                    AND NOT EXISTS (SELECT 1 FROM ci_snapshots AS newer
                      WHERE newer.repository_id = ci.repository_id AND newer.pull_request_number = ci.pull_request_number AND newer.rowid > ci.rowid
                        AND (repositories.review_config_id IS NULL OR newer.review_config_id IS NULL OR newer.review_config_id = repositories.review_config_id)
                        AND (repositories.policy_digest IS NULL OR newer.policy_digest IS NULL OR newer.policy_digest = repositories.policy_digest))
                ))
              OR EXISTS (
                SELECT 1 FROM review_jobs AS jobs
                WHERE jobs.id = action_reservations.owner_job_id
                  AND jobs.evidence_epoch = action_reservations.owner_job_epoch
                  AND jobs.claim_token = action_reservations.owner_claim_token
                  AND jobs.evidence_epoch = intents.evidence_epoch
                  AND jobs.repository_id = intents.repository_id AND jobs.pull_request_number = intents.pull_request_number
                  AND jobs.head_sha = intents.head_sha AND jobs.base_sha = intents.base_sha
                  AND jobs.review_config_id = intents.review_config_id AND jobs.policy_digest = intents.policy_digest
                  AND (intents.channel <> 'review' OR intents.source_tree_id IS NOT NULL OR (
                    jobs.request_epoch IS intents.request_epoch AND jobs.ci_fingerprint IS intents.ci_fingerprint))
                  AND jobs.observed_description_digest = intents.observed_description_digest
                  AND jobs.projection_digest = intents.projection_digest
                  AND jobs.state = 'RUNNING' AND jobs.claim_token IS NOT NULL AND jobs.lease_expires_at > ?
                  AND (jobs.request_authority = 'manual' OR (
                    -- A predecessor can reconcile while the successor awaits
                    -- its last GitHub read. Recheck exact completion atomically.
                    intents.channel <> 'review' OR (
                      NOT EXISTS (
                        SELECT 1 FROM completed_review_snapshots AS completed
                        WHERE completed.rowid = (
                          SELECT MAX(latest.rowid) FROM completed_review_snapshots AS latest
                          WHERE latest.repository_id = intents.repository_id
                            AND latest.pull_request_number = intents.pull_request_number
                        ) AND lower(completed.head_sha) = lower(intents.head_sha)
                          AND completed.status = 'RESOLVED'
                          AND (jobs.request_epoch IS NULL OR completed.request_epoch = jobs.request_epoch)
                          AND julianday(completed.submitted_at) IS NOT NULL
                          AND (completed.review_state IN ('APPROVED','CHANGES_REQUESTED')
                            OR (completed.review_state = 'COMMENTED' AND completed.verified_comment_review = 1))
                      )
                      -- A durable confirmation of the predecessor can serve this
                      -- same-head projected request after the owner row and CI
                      -- moved on; it must still deny the automatic successor.
                      AND NOT ${confirmedReviewAnswersProjectedRequestSql}
                    )
                  ))
                  AND (jobs.request_authority = 'manual' OR (
                    EXISTS (
                      SELECT 1 FROM ci_snapshots AS ci
                      WHERE ci.repository_id = intents.repository_id AND ci.pull_request_number = intents.pull_request_number
                        AND ci.head_sha = intents.head_sha AND ci.running = 0
                        AND (repositories.require_passed_ci = 0 OR ci.status = 'PASSED')
                        AND (intents.ci_fingerprint IS NULL OR ci.authorization_fingerprint = intents.ci_fingerprint)
                        AND (repositories.review_config_id IS NULL OR ci.review_config_id IS NULL OR ci.review_config_id = repositories.review_config_id)
                        AND (repositories.policy_digest IS NULL OR ci.policy_digest IS NULL OR ci.policy_digest = repositories.policy_digest)
                        AND NOT EXISTS (SELECT 1 FROM ci_snapshots AS newer
                          WHERE newer.repository_id = ci.repository_id AND newer.pull_request_number = ci.pull_request_number AND newer.rowid > ci.rowid
                            AND (repositories.review_config_id IS NULL OR newer.review_config_id IS NULL OR newer.review_config_id = repositories.review_config_id)
                            AND (repositories.policy_digest IS NULL OR newer.policy_digest IS NULL OR newer.policy_digest = repositories.policy_digest))
                    )
                    -- Job-owned exact-head publication does not depend on an
                    -- active request epoch; it must only not fence across an
                    -- independently active different head.
                    AND NOT EXISTS (
                      SELECT 1 FROM review_requests AS requests
                      WHERE requests.repository_id = intents.repository_id AND requests.pull_request_number = intents.pull_request_number
                        AND requests.cleared_at IS NULL
                        AND lower(requests.head_sha) <> lower(intents.head_sha)
                    )
                  ))
              )
            )
        )`)
          .run(
            input.target,
            timestamp,
            fenceDetail,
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
            input.publisherUserId,
            input.publisherHost,
            timestamp,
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
    const replacement =
      detail === undefined
        ? null
        : canonicalizeJson(
            detail !== null && typeof detail === "object" && !Array.isArray(detail) ? detail : { detail },
          );
    return (
      this.database.sqlite
        .query(
          `UPDATE action_reservations SET state = 'AMBIGUOUS', claim_token = NULL, heartbeat_at = NULL, lease_expires_at = NULL, detail_json = COALESCE(${actionDetailRetainingProjectedRequestEpochAtFenceSql}, detail_json), updated_at = ? WHERE id = ? AND publication_intent_id = ? AND state = 'POST_FENCED' AND publication_target = ?`,
        )
        .run(replacement, timestamp, actionId, intentId, target).changes === 1
    );
  }

  /** Completes only the exact sealed action; no job/global state is authority. */
  confirmPublicationPostV2(input: {
    readonly intentId: string;
    readonly actionId: string;
    readonly identityDigest: string;
    readonly publicationTarget: PublicationTarget;
    readonly review: PublicationReviewResult;
  }): boolean {
    const timestamp = now();
    const confirmationDetail = canonicalizeJson({
      event: "post-confirmed",
      actionId: input.actionId,
      target: input.publicationTarget,
    });
    return this.database.transaction(() => {
      if (!this.publicationSourceProvenanceCurrentV1(input.intentId)) return false;
      const changed = this.database.sqlite
        .query(`UPDATE action_reservations SET state = 'CONFIRMED', confirmed_at = ?, updated_at = ?, detail_json = ${actionDetailRetainingProjectedRequestEpochAtFenceSql}
        WHERE id = ? AND publication_intent_id = ? AND identity_digest = ? AND state = 'POST_FENCED' AND publication_target = ? AND publication_protocol = 'github_review_v1'`)
        .run(
          timestamp,
          timestamp,
          confirmationDetail,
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
      if (intentChanged !== 1) return false;
      const proof = this.database.sqlite
        .query<
          {
            owner_job_id: string | null;
            owner_claim_token: string | null;
            owner_job_epoch: string | null;
            verdict: "APPROVED" | "CHANGES_REQUESTED";
            head_sha: string;
            request_epoch: string | null;
            repository_id: string;
            pull_request_number: number;
            source_tree_id: string | null;
            channel: string;
          },
          [string, string]
        >(`SELECT action.owner_job_id, action.owner_claim_token, action.owner_job_epoch, publication.verdict, publication.head_sha, publication.request_epoch, publication.repository_id, publication.pull_request_number, publication.source_tree_id, publication.channel
        FROM action_reservations action JOIN review_publication_intents publication ON publication.id = action.publication_intent_id
        WHERE action.id = ? AND publication.id = ? AND action.state = 'CONFIRMED' AND publication.state = 'CONFIRMED'
          AND action.identity_digest = publication.identity_digest AND action.action_key = publication.action_key`)
        .get(input.actionId, input.intentId);
      if (proof == null) throw new Error("confirmed publication lost its exact owner proof");
      const review = verifiedPublicationReview(input.review, proof.head_sha, input.publicationTarget, proof.verdict);
      const confirmedDetail = canonicalizeJson({
        event: "post-confirmed",
        actionId: input.actionId,
        target: input.publicationTarget,
        ...review,
      });
      this.database.sqlite
        .query(
          `UPDATE action_reservations SET detail_json = ${actionDetailRetainingProjectedRequestEpochAtFenceSql} WHERE id = ?`,
        )
        .run(confirmedDetail, input.actionId);
      if (proof.source_tree_id !== null) {
        const tree = this.readReviewAgentTreeV2(proof.source_tree_id);
        const independentBinding = this.database.sqlite
          .query<{ id: string }, [string, string]>(`SELECT binding.id FROM review_tree_publication_intents_v2 binding
            JOIN review_publication_intents publication ON publication.action_key = binding.action_key
            WHERE binding.tree_id = ? AND publication.id = ?`)
          .get(proof.source_tree_id, input.intentId)?.id;
        const bindingId = tree?.publicationIntentId ?? independentBinding;
        if (!tree || bindingId === undefined || !this.completeReviewAgentTreeV2(tree.id, bindingId))
          throw new Error("confirmed publication did not complete its exact native binding");
      }
      if (proof.owner_job_id === null || proof.owner_job_epoch === null || proof.owner_claim_token === null) {
        if (
          proof.owner_job_id !== null ||
          proof.owner_job_epoch !== null ||
          proof.owner_claim_token !== null ||
          proof.source_tree_id !== null ||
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
        ...review,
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
      if (proof.channel === "review") {
        this.recordCompletedReviewSnapshot({
          repositoryId: proof.repository_id,
          pullRequestNumber: proof.pull_request_number,
          headSha: proof.head_sha,
          ...(proof.request_epoch === null ? {} : { requestEpoch: proof.request_epoch }),
          answeredHeadSha: proof.head_sha,
          status: "RESOLVED",
          reviewState: review.reviewState,
          verifiedCommentReview: review.reviewState === "COMMENTED",
          submittedAt: review.submittedAt,
        });
        this.settleRequestProjectionAnsweredAtFence(input.actionId, input.intentId, timestamp);
      }
      return true;
    });
  }

  /** Read-only, redacted inspection of exact unresolved fences with missing original provenance.
   * Stable oldest-first order; callers must revalidate through attestation before acting. */
  listLegacyPublicationPublisherAttestationCandidatesV1(
    limit = 100,
  ): readonly LegacyPublicationPublisherAttestationCandidateV1[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200)
      throw new TypeError("legacy publisher inspection limit must be an integer from 1 to 200");
    return this.database.sqlite
      .query<LegacyPublicationPublisherAttestationCandidateV1, [number]>(`SELECT
      i.id AS intentId, a.id AS actionId, i.repository_id AS repositoryId,
      i.pull_request_number AS pullRequestNumber, i.head_sha AS headSha, i.verdict,
      i.identity_digest AS identityDigest, i.action_key AS actionKey, i.body_digest AS bodyDigest,
      a.publication_target AS publicationTarget, a.publication_protocol AS publicationProtocol,
      r.github_host AS repositoryHost, i.publisher_login AS publisherLogin, i.publisher_host AS publisherHost,
      a.state AS actionState, p.request_receipt_id AS publisherAttestationReceiptId
      FROM review_publication_intents i
      JOIN action_reservations a ON a.publication_intent_id = i.id AND a.identity_digest = i.identity_digest
        AND a.action_key = i.action_key AND a.repository_id = i.repository_id
        AND a.pull_request_number = i.pull_request_number AND a.head_sha = i.head_sha
      JOIN repositories r ON r.id = i.repository_id
      LEFT JOIN legacy_publication_publishers_v1 p ON p.intent_id = i.id AND p.action_id = a.id
        AND p.repository_id = i.repository_id AND p.identity_digest = i.identity_digest
        AND p.action_key = i.action_key AND p.body_digest = i.body_digest AND p.marker = i.marker
        AND p.publication_target = a.publication_target AND p.publication_protocol = a.publication_protocol
      WHERE i.state = 'ACTIVE' AND a.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING')
        AND i.publisher_login IS NULL AND i.publisher_host IS NULL
        AND r.provider = 'github' AND r.github_host IS NOT NULL AND r.github_host <> ''
        AND a.post_fenced_at IS NOT NULL AND a.publication_target IN ('formal_review','pr_comment')
        AND a.publication_protocol = 'github_review_v1'
        AND i.confirmed_at IS NULL AND i.absent_at IS NULL AND i.released_at IS NULL
        AND a.confirmed_at IS NULL AND a.absent_at IS NULL AND a.released_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM publication_pre_post_publishers_v1 b
          WHERE b.intent_id = i.id AND b.action_id = a.id AND b.repository_id = i.repository_id
            AND b.identity_digest = i.identity_digest AND b.action_key = i.action_key
            AND b.body_digest = i.body_digest AND b.marker = i.marker
            AND b.publisher_host = r.github_host)
      ORDER BY i.created_at, a.id LIMIT ?`)
      .all(limit);
  }

  /** Adds operator evidence only; the original fence and publisher provenance remain untouched. */
  attestLegacyPublicationPublisherV1(
    input: LegacyPublicationPublisherAttestationRequestV1,
  ): LegacyPublicationPublisherAttestationV1 {
    const boundedText = (value: unknown, limit: number): value is string =>
      typeof value === "string" &&
      value.length > 0 &&
      value.trim() === value &&
      Buffer.byteLength(value) <= limit &&
      !/[\u0000-\u001f\u007f]/.test(value);
    if (
      !boundedText(input.intentId, 256) ||
      !boundedText(input.actionId, 256) ||
      !boundedText(input.actionKey, 256) ||
      !/^[0-9a-f]{64}$/.test(input.identityDigest) ||
      !/^[0-9a-f]{64}$/.test(input.bodyDigest) ||
      !boundedText(input.requestReceiptId, 256) ||
      !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(input.requestReceiptId) ||
      !boundedText(input.operator, 256) ||
      !boundedText(input.reason, 2_000) ||
      !boundedText(input.evidenceReference, 2_000) ||
      !boundedText(input.publisherLogin, 256) ||
      input.publisherLogin !== input.publisherLogin.toLowerCase() ||
      !isGitHubPublicationLogin(input.publisherLogin) ||
      input.publicationProtocol !== "github_review_v1" ||
      (input.publicationTarget !== "formal_review" && input.publicationTarget !== "pr_comment")
    )
      throw new TypeError(
        "Legacy publisher attestation requires exact digests, canonical login and bounded audit evidence",
      );
    try {
      if (!boundedText(input.publisherHost, 255)) throw new Error("invalid host");
      const host = new URL(`https://${input.publisherHost}`);
      if (
        host.host !== input.publisherHost ||
        host.username !== "" ||
        host.password !== "" ||
        host.pathname !== "/" ||
        host.search !== "" ||
        host.hash !== "" ||
        host.hostname.endsWith(".") ||
        host.hostname === "api.github.com" ||
        (!host.hostname.startsWith("[") &&
          host.hostname.split(".").some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)))
      )
        throw new Error("invalid host");
    } catch {
      throw new TypeError("Legacy publisher attestation requires a canonical HTTPS GitHub host");
    }
    return this.database.transaction(() => {
      const row = this.database.sqlite
        .query<any, [string, string]>(`SELECT i.*,
        a.state AS action_state, a.publication_target, a.publication_protocol, a.post_fenced_at,
        a.confirmed_at AS action_confirmed_at, a.absent_at AS action_absent_at,
        a.released_at AS action_released_at, r.github_host, r.provider
        FROM review_publication_intents i
        JOIN action_reservations a ON a.publication_intent_id = i.id AND a.identity_digest = i.identity_digest
          AND a.action_key = i.action_key AND a.repository_id = i.repository_id
          AND a.pull_request_number = i.pull_request_number AND a.head_sha = i.head_sha
        JOIN repositories r ON r.id = i.repository_id
        WHERE i.id = ? AND a.id = ?`)
        .get(input.intentId, input.actionId);
      if (
        !row ||
        row.identity_digest !== input.identityDigest ||
        row.action_key !== input.actionKey ||
        row.body_digest !== input.bodyDigest ||
        row.publication_target !== input.publicationTarget ||
        row.publication_protocol !== input.publicationProtocol ||
        row.post_fenced_at === null ||
        row.provider !== "github" ||
        row.github_host !== input.publisherHost ||
        row.publisher_login !== null ||
        row.publisher_host !== null
      )
        throw new Error("Legacy publisher attestation does not match the exact publication fence and NULL provenance");
      const identity: PublicationIntentV2Identity = {
        channel: row.channel,
        repositoryId: row.repository_id,
        pullRequestNumber: row.pull_request_number,
        headSha: row.head_sha,
        baseSha: row.base_sha,
        verdict: row.verdict,
        evidenceEpoch: row.evidence_epoch,
        reviewConfigId: row.review_config_id,
        policyDigest: row.policy_digest,
        observedDescriptionDigest: row.observed_description_digest,
        projectionDigest: row.projection_digest,
        descriptionSnapshotKey: row.description_snapshot_key,
      };
      assertPublicationPayloadV2(identity, row.action_key, row.marker, row.body, row.body_digest);
      if (publicationIdentityDigestV2(identity) !== input.identityDigest)
        throw new Error("Legacy publisher attestation identity digest mismatch");
      const prePostBinding = this.database.sqlite
        .query<
          { receipt_id: string },
          [string, string, string, string, string, string, string, string]
        >(`SELECT receipt_id
          FROM publication_pre_post_publishers_v1
          WHERE intent_id = ? AND action_id = ? AND repository_id = ? AND identity_digest = ?
            AND action_key = ? AND body_digest = ? AND marker = ? AND publisher_host = ?`)
        .get(
          input.intentId,
          input.actionId,
          row.repository_id,
          input.identityDigest,
          input.actionKey,
          input.bodyDigest,
          row.marker,
          input.publisherHost,
        );
      if (prePostBinding !== null && prePostBinding !== undefined)
        throw new Error("Legacy publisher identity is already bound by exact pre-POST runtime provenance");
      const previous = this.database.sqlite
        .query<any, [string, string, string]>(
          "SELECT * FROM legacy_publication_publishers_v1 WHERE request_receipt_id = ? OR intent_id = ? OR action_id = ?",
        )
        .all(input.requestReceiptId, input.intentId, input.actionId);
      const fields = {
        request_receipt_id: input.requestReceiptId,
        intent_id: input.intentId,
        action_id: input.actionId,
        repository_id: row.repository_id,
        identity_digest: input.identityDigest,
        action_key: input.actionKey,
        body_digest: input.bodyDigest,
        marker: row.marker,
        publication_target: input.publicationTarget,
        publication_protocol: input.publicationProtocol,
        publisher_login: input.publisherLogin,
        publisher_host: input.publisherHost,
        operator: input.operator,
        reason: input.reason,
        evidence_reference: input.evidenceReference,
      };
      if (previous.length > 0) {
        const receipt = previous[0];
        if (previous.length !== 1 || Object.entries(fields).some(([key, value]) => receipt[key] !== value))
          throw new Error("Legacy publisher attestation receipt conflicts with prior provenance");
        return { ...input, repositoryId: row.repository_id, marker: row.marker, createdAt: receipt.created_at };
      }
      if (
        row.state !== "ACTIVE" ||
        !["POST_FENCED", "AMBIGUOUS", "RECONCILING"].includes(row.action_state) ||
        row.confirmed_at !== null ||
        row.absent_at !== null ||
        row.released_at !== null ||
        row.action_confirmed_at !== null ||
        row.action_absent_at !== null ||
        row.action_released_at !== null
      )
        throw new Error("Legacy publisher attestation requires an unresolved fenced publication");
      const createdAt = now();
      this.database.sqlite
        .query(`INSERT INTO legacy_publication_publishers_v1
        (request_receipt_id, intent_id, action_id, repository_id, identity_digest, action_key, body_digest,
          marker, publication_target, publication_protocol, publisher_login, publisher_host, operator,
          reason, evidence_reference, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(
          input.requestReceiptId,
          input.intentId,
          input.actionId,
          row.repository_id,
          input.identityDigest,
          input.actionKey,
          input.bodyDigest,
          row.marker,
          input.publicationTarget,
          input.publicationProtocol,
          input.publisherLogin,
          input.publisherHost,
          input.operator,
          input.reason,
          input.evidenceReference,
          createdAt,
        );
      return { ...input, repositoryId: row.repository_id, marker: row.marker, createdAt };
    });
  }

  listLegacyPublicationPublisherAttestationCandidatesV2(
    limit = 100,
    afterActionId?: string,
  ): readonly LegacyPublicationPublisherAttestationCandidateV2[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200)
      throw new TypeError("legacy publisher inspection limit must be an integer from 1 to 200");
    return this.database.sqlite
      .query<LegacyPublicationPublisherAttestationCandidateV2, [string | null, string | null, number]>(`SELECT
      i.id AS intentId, a.id AS actionId, i.repository_id AS repositoryId,
      i.pull_request_number AS pullRequestNumber, i.head_sha AS headSha, i.verdict,
      i.identity_digest AS identityDigest, i.action_key AS actionKey, i.body_digest AS bodyDigest,
      i.marker, a.publication_target AS publicationTarget, a.publication_protocol AS publicationProtocol,
      a.post_fenced_at AS postFencedAt, r.github_host AS repositoryHost,
      COALESCE(i.publisher_login, p.publisher_login, b.publisher_login) AS publisherLogin,
      COALESCE(i.publisher_host, p.publisher_host, b.publisher_host) AS publisherHost, a.state AS actionState,
      p.request_receipt_id AS legacyReceiptId, b.receipt_id AS prePostReceiptId,
      v.request_receipt_id AS publisherAttestationReceiptId
      FROM review_publication_intents i
      JOIN action_reservations a ON a.publication_intent_id = i.id AND a.identity_digest = i.identity_digest
        AND a.action_key = i.action_key AND a.repository_id = i.repository_id
        AND a.pull_request_number = i.pull_request_number AND a.head_sha = i.head_sha
      JOIN repositories r ON r.id = i.repository_id
      LEFT JOIN legacy_publication_publishers_v1 p ON p.intent_id = i.id OR p.action_id = a.id
      LEFT JOIN publication_pre_post_publishers_v1 b ON b.intent_id = i.id OR b.action_id = a.id
      LEFT JOIN legacy_publication_publishers_v2 v ON v.intent_id = i.id AND v.action_id = a.id
      WHERE i.identity_version = 2 AND i.publisher_user_id IS NULL AND i.state = 'ACTIVE'
        AND a.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING')
        AND r.provider = 'github' AND r.github_host IS NOT NULL
        AND a.post_fenced_at IS NOT NULL AND a.publication_target IN ('formal_review','pr_comment')
        AND a.publication_protocol = 'github_review_v1'
        AND i.confirmed_at IS NULL AND i.absent_at IS NULL AND i.released_at IS NULL
        AND a.confirmed_at IS NULL AND a.absent_at IS NULL AND a.released_at IS NULL
        AND (? IS NULL OR a.id > ? COLLATE BINARY)
      ORDER BY a.id COLLATE BINARY LIMIT ?`)
      .all(afterActionId ?? null, afterActionId ?? null, limit);
  }

  /** A v2 receipt maps retained evidence to an account ID; it never changes the fence. */
  attestLegacyPublicationPublisherV2(
    input: LegacyPublicationPublisherAttestationRequestV2,
  ): LegacyPublicationPublisherAttestationV2 {
    assertPublisherIdHost(input.publisherUserId, input.publisherHost);
    const bounded = (value: unknown, limit: number): value is string =>
      typeof value === "string" &&
      value.length > 0 &&
      value.trim() === value &&
      Buffer.byteLength(value) <= limit &&
      !/[\u0000-\u001f\u007f]/.test(value);
    if (
      !bounded(input.intentId, 256) ||
      !bounded(input.actionId, 256) ||
      !bounded(input.actionKey, 256) ||
      !/^[0-9a-f]{64}$/.test(input.identityDigest) ||
      !/^[0-9a-f]{64}$/.test(input.bodyDigest) ||
      !bounded(input.marker, 256) ||
      !bounded(input.postFencedAt, 256) ||
      !Number.isFinite(Date.parse(input.postFencedAt)) ||
      !bounded(input.requestReceiptId, 256) ||
      !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(input.requestReceiptId) ||
      !bounded(input.publisherLogin, 256) ||
      !isGitHubPublicationLogin(input.publisherLogin) ||
      !bounded(input.operator, 256) ||
      !bounded(input.reason, 2_000) ||
      !bounded(input.evidenceReference, 2_000) ||
      (input.legacyReceiptId != null && !bounded(input.legacyReceiptId, 256)) ||
      (input.prePostReceiptId != null && !bounded(input.prePostReceiptId, 256)) ||
      input.publicationProtocol !== "github_review_v1" ||
      (input.publicationTarget !== "formal_review" && input.publicationTarget !== "pr_comment")
    )
      throw new TypeError("Publisher ID attestation requires exact fence and bounded audit evidence");
    return this.database.transaction(() => {
      const row = this.database.sqlite
        .query<any, [string, string]>(`SELECT i.*,
        a.state AS action_state, a.publication_target, a.publication_protocol, a.post_fenced_at,
        a.confirmed_at AS action_confirmed_at, a.absent_at AS action_absent_at, a.released_at AS action_released_at,
        r.github_host, r.provider FROM review_publication_intents i
        JOIN action_reservations a ON a.publication_intent_id = i.id AND a.identity_digest = i.identity_digest
          AND a.action_key = i.action_key AND a.repository_id = i.repository_id
          AND a.pull_request_number = i.pull_request_number AND a.head_sha = i.head_sha
        JOIN repositories r ON r.id = i.repository_id WHERE i.id = ? AND a.id = ?`)
        .get(input.intentId, input.actionId);
      if (
        !row ||
        row.publisher_user_id !== null ||
        row.identity_digest !== input.identityDigest ||
        row.action_key !== input.actionKey ||
        row.body_digest !== input.bodyDigest ||
        row.marker !== input.marker ||
        row.publication_target !== input.publicationTarget ||
        row.publication_protocol !== input.publicationProtocol ||
        row.post_fenced_at !== input.postFencedAt ||
        row.github_host !== input.publisherHost ||
        row.provider !== "github" ||
        (row.publisher_host !== null && row.publisher_host !== input.publisherHost) ||
        (row.publisher_login !== null && row.publisher_login !== input.publisherLogin) ||
        row.state !== "ACTIVE" ||
        !["POST_FENCED", "AMBIGUOUS", "RECONCILING"].includes(row.action_state) ||
        row.confirmed_at !== null ||
        row.absent_at !== null ||
        row.released_at !== null ||
        row.action_confirmed_at !== null ||
        row.action_absent_at !== null ||
        row.action_released_at !== null
      )
        throw new Error("Publisher ID attestation requires an exact unresolved fenced publication");
      const identity: PublicationIntentV2Identity = {
        channel: row.channel,
        repositoryId: row.repository_id,
        pullRequestNumber: row.pull_request_number,
        headSha: row.head_sha,
        baseSha: row.base_sha,
        verdict: row.verdict,
        evidenceEpoch: row.evidence_epoch,
        reviewConfigId: row.review_config_id,
        policyDigest: row.policy_digest,
        observedDescriptionDigest: row.observed_description_digest,
        projectionDigest: row.projection_digest,
        descriptionSnapshotKey: row.description_snapshot_key,
      };
      assertPublicationPayloadV2(identity, row.action_key, row.marker, row.body, row.body_digest);
      if (publicationIdentityDigestV2(identity) !== input.identityDigest)
        throw new Error("Publisher ID attestation identity digest mismatch");
      const fields = {
        request_receipt_id: input.requestReceiptId,
        intent_id: input.intentId,
        action_id: input.actionId,
        repository_id: row.repository_id,
        identity_digest: input.identityDigest,
        action_key: input.actionKey,
        body_digest: input.bodyDigest,
        marker: input.marker,
        publication_target: input.publicationTarget,
        publication_protocol: input.publicationProtocol,
        post_fenced_at: input.postFencedAt,
        publisher_user_id: input.publisherUserId,
        publisher_host: input.publisherHost,
        publisher_login: input.publisherLogin,
        legacy_receipt_id: input.legacyReceiptId ?? null,
        pre_post_receipt_id: input.prePostReceiptId ?? null,
        operator: input.operator,
        reason: input.reason,
        evidence_reference: input.evidenceReference,
      };
      for (const [table, receiptColumn, expected] of [
        ["legacy_publication_publishers_v1", "request_receipt_id", input.legacyReceiptId ?? null],
        ["publication_pre_post_publishers_v1", "receipt_id", input.prePostReceiptId ?? null],
      ] as const) {
        const evidence = this.database.sqlite
          .query<any, [string, string]>(`SELECT * FROM ${table} WHERE intent_id = ? OR action_id = ?`)
          .all(input.intentId, input.actionId);
        if (
          evidence.length !== (expected === null ? 0 : 1) ||
          evidence.some(
            (receipt) =>
              receipt[receiptColumn] !== expected ||
              [
                "intent_id",
                "action_id",
                "repository_id",
                "identity_digest",
                "action_key",
                "body_digest",
                "marker",
                "publisher_login",
                "publisher_host",
              ].some((key) => receipt[key] !== fields[key as keyof typeof fields]) ||
              (table === "legacy_publication_publishers_v1" &&
                (receipt.publication_target !== input.publicationTarget ||
                  receipt.publication_protocol !== input.publicationProtocol)),
          )
        )
          throw new Error("Publisher ID attestation conflicts with retained v1 evidence");
      }
      const previous = this.database.sqlite
        .query<any, [string, string, string]>(
          "SELECT * FROM legacy_publication_publishers_v2 WHERE request_receipt_id = ? OR intent_id = ? OR action_id = ?",
        )
        .all(input.requestReceiptId, input.intentId, input.actionId);
      if (previous.length > 0) {
        if (previous.length !== 1 || Object.entries(fields).some(([key, value]) => previous[0][key] !== value))
          throw new Error("Publisher ID attestation conflicts with prior provenance");
        return { ...input, repositoryId: row.repository_id, createdAt: previous[0].created_at };
      }
      const createdAt = now();
      this.database.sqlite
        .query(`INSERT INTO legacy_publication_publishers_v2
        (request_receipt_id, intent_id, action_id, repository_id, identity_digest, action_key, body_digest,
          marker, publication_target, publication_protocol, post_fenced_at, publisher_user_id, publisher_host, publisher_login,
          legacy_receipt_id, pre_post_receipt_id, operator, reason, evidence_reference, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(...Object.values(fields), createdAt);
      return { ...input, repositoryId: row.repository_id, createdAt };
    });
  }

  claimPublicationReconciliationWork(limit: number): readonly PublicationReconciliationWorkItem[] {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new TypeError("reconciliation limit must be positive");
    const reconciliationQuiescentAt = new Date(Date.now() - 900_000).toISOString();
    return this.database.transaction(() =>
      this.database.sqlite
        .query<
          any,
          [string, string, number]
        >(`SELECT a.id AS action_id, a.publication_intent_id AS intent_id, a.identity_digest, a.publication_target, a.publication_protocol, a.owner_job_id, a.owner_job_epoch,
      i.channel, i.repository_id, i.pull_request_number, i.head_sha, i.base_sha, i.verdict, i.action_key, i.marker, i.body, i.body_digest, i.evidence_epoch, i.request_epoch, i.ci_fingerprint, i.review_config_id, i.policy_digest, i.description_snapshot_key, i.observed_description_digest, i.projection_digest,
      CASE WHEN i.publisher_login IS NULL AND i.publisher_host IS NULL THEN COALESCE(v.publisher_login, p.publisher_login, b.publisher_login) ELSE i.publisher_login END AS publisher_login,
      CASE WHEN i.publisher_login IS NULL AND i.publisher_host IS NULL THEN COALESCE(v.publisher_host, p.publisher_host, b.publisher_host) ELSE i.publisher_host END AS publisher_host,
      CASE WHEN i.publisher_user_id IS NOT NULL AND EXISTS (SELECT 1 FROM repositories r
        WHERE r.id = i.repository_id AND r.provider = 'github' AND r.github_host = COALESCE(i.publisher_host, b.publisher_host))
        AND a.post_fenced_at IS NOT NULL AND a.publication_protocol = 'github_review_v1'
        AND a.repository_id = i.repository_id AND a.pull_request_number = i.pull_request_number AND a.head_sha = i.head_sha
        AND i.state = 'ACTIVE' AND i.confirmed_at IS NULL AND i.absent_at IS NULL AND i.released_at IS NULL
        AND a.confirmed_at IS NULL AND a.absent_at IS NULL AND a.released_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM legacy_publication_publishers_v2 x WHERE x.intent_id = i.id OR x.action_id = a.id)
        AND NOT EXISTS (SELECT 1 FROM legacy_publication_publishers_v1 x WHERE (x.intent_id = i.id OR x.action_id = a.id)
          AND (x.intent_id <> i.id OR x.action_id <> a.id OR x.repository_id <> i.repository_id
            OR x.identity_digest <> i.identity_digest OR x.action_key <> i.action_key OR x.body_digest <> i.body_digest
            OR x.marker <> i.marker OR x.publication_target <> a.publication_target OR x.publication_protocol <> a.publication_protocol
            OR x.publisher_host IS NOT COALESCE(i.publisher_host, b.publisher_host)
            OR x.publisher_login IS NOT COALESCE(i.publisher_login, b.publisher_login)))
        AND NOT EXISTS (SELECT 1 FROM publication_pre_post_publishers_v1 x WHERE (x.intent_id = i.id OR x.action_id = a.id)
          AND (x.intent_id <> i.id OR x.action_id <> a.id OR x.repository_id <> i.repository_id
            OR x.identity_digest <> i.identity_digest OR x.action_key <> i.action_key OR x.body_digest <> i.body_digest
            OR x.marker <> i.marker OR x.publisher_host IS NOT COALESCE(i.publisher_host, b.publisher_host)
            OR x.publisher_login IS NOT COALESCE(i.publisher_login, b.publisher_login)))
        THEN i.publisher_user_id ELSE v.publisher_user_id END AS publisher_user_id,
      COALESCE(v.request_receipt_id, p.request_receipt_id) AS publisher_attestation_receipt_id,
      i.source_tree_id, i.source_snapshot_digest, i.accepted_synthesis_digest
      FROM action_reservations a JOIN review_publication_intents i ON i.id = a.publication_intent_id AND i.identity_digest = a.identity_digest AND i.action_key = a.action_key
      LEFT JOIN legacy_publication_publishers_v2 v ON i.publisher_user_id IS NULL
        AND v.intent_id = i.id AND v.action_id = a.id AND v.repository_id = i.repository_id
        AND v.identity_digest = i.identity_digest AND v.action_key = i.action_key
        AND v.body_digest = i.body_digest AND v.marker = i.marker
        AND v.publication_target = a.publication_target AND v.publication_protocol = a.publication_protocol
        AND v.post_fenced_at = a.post_fenced_at
        AND a.repository_id = i.repository_id AND a.pull_request_number = i.pull_request_number AND a.head_sha = i.head_sha
        AND i.state = 'ACTIVE' AND i.confirmed_at IS NULL AND i.absent_at IS NULL AND i.released_at IS NULL
        AND a.confirmed_at IS NULL AND a.absent_at IS NULL AND a.released_at IS NULL
        AND (i.publisher_host IS NULL OR i.publisher_host = v.publisher_host)
        AND (i.publisher_login IS NULL OR i.publisher_login = v.publisher_login)
        AND EXISTS (SELECT 1 FROM repositories r WHERE r.id = i.repository_id AND r.provider = 'github' AND r.github_host = v.publisher_host)
        AND NOT EXISTS (SELECT 1 FROM legacy_publication_publishers_v1 x WHERE (x.intent_id = i.id OR x.action_id = a.id)
          AND (x.request_receipt_id IS NOT v.legacy_receipt_id OR x.intent_id <> i.id OR x.action_id <> a.id
            OR x.repository_id <> i.repository_id OR x.identity_digest <> i.identity_digest OR x.action_key <> i.action_key
            OR x.body_digest <> i.body_digest OR x.marker <> i.marker OR x.publication_target <> a.publication_target
            OR x.publication_protocol <> a.publication_protocol OR x.publisher_host <> v.publisher_host OR x.publisher_login <> v.publisher_login))
        AND (v.legacy_receipt_id IS NULL OR EXISTS (SELECT 1 FROM legacy_publication_publishers_v1 x
          WHERE x.request_receipt_id = v.legacy_receipt_id AND x.intent_id = i.id AND x.action_id = a.id))
        AND NOT EXISTS (SELECT 1 FROM publication_pre_post_publishers_v1 x WHERE (x.intent_id = i.id OR x.action_id = a.id)
          AND (x.receipt_id IS NOT v.pre_post_receipt_id OR x.intent_id <> i.id OR x.action_id <> a.id
            OR x.repository_id <> i.repository_id OR x.identity_digest <> i.identity_digest OR x.action_key <> i.action_key
            OR x.body_digest <> i.body_digest OR x.marker <> i.marker OR x.publisher_host <> v.publisher_host OR x.publisher_login <> v.publisher_login))
        AND (v.pre_post_receipt_id IS NULL OR EXISTS (SELECT 1 FROM publication_pre_post_publishers_v1 x
          WHERE x.receipt_id = v.pre_post_receipt_id AND x.intent_id = i.id AND x.action_id = a.id))
      LEFT JOIN legacy_publication_publishers_v1 p ON i.publisher_login IS NULL AND i.publisher_host IS NULL
        AND p.intent_id = i.id AND p.action_id = a.id AND p.identity_digest = i.identity_digest
        AND p.repository_id = i.repository_id AND p.action_key = i.action_key AND p.body_digest = i.body_digest
        AND p.marker = i.marker AND p.publication_target = a.publication_target AND p.publication_protocol = a.publication_protocol
      LEFT JOIN publication_pre_post_publishers_v1 b ON i.publisher_login IS NULL AND i.publisher_host IS NULL
        AND b.intent_id = i.id AND b.action_id = a.id AND b.repository_id = i.repository_id
        AND b.identity_digest = i.identity_digest AND b.action_key = i.action_key
        AND b.body_digest = i.body_digest AND b.marker = i.marker
        AND a.repository_id = i.repository_id AND a.pull_request_number = i.pull_request_number AND a.head_sha = i.head_sha
        AND a.publication_protocol = 'github_review_v1' AND a.post_fenced_at IS NOT NULL
        AND a.publication_target IN ('formal_review','pr_comment')
        AND b.reason = 'runtime_pre_post_binding' AND b.evidence = 'authenticated_publisher_exact_unfenced_intent'
        AND EXISTS (SELECT 1 FROM repositories r WHERE r.id = b.repository_id
          AND r.provider = 'github' AND r.github_host = b.publisher_host)
      WHERE ((a.state = 'AMBIGUOUS' AND (json_extract(a.detail_json, '$.absenceObservedAt') IS NULL OR a.updated_at <= ?)) OR (a.state = 'RECONCILING' AND a.reconciliation_lease_expires_at <= ?))
        AND a.publication_target IS NOT NULL ORDER BY a.updated_at, a.id LIMIT ?`)
        .all(reconciliationQuiescentAt, now(), Math.min(limit, 500))
        .flatMap((row: any) => {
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
              ...(row.publication_protocol === "github_review_v1"
                ? { publicationProtocol: "github_review_v1" as const }
                : {}),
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
              ...(row.publisher_login === null ? {} : { publisherLogin: row.publisher_login }),
              ...(row.publisher_host === null ? {} : { publisherHost: row.publisher_host }),
              ...(row.publisher_user_id === null ? {} : { publisherUserId: row.publisher_user_id }),
              ...(row.publisher_attestation_receipt_id === null
                ? {}
                : {
                    publisherAttestationReceiptId: row.publisher_attestation_receipt_id,
                  }),
              ...(row.request_epoch === null ? {} : { requestEpoch: row.request_epoch }),
              ...(row.ci_fingerprint === null ? {} : { ciFingerprint: row.ci_fingerprint }),
              ...(row.owner_job_id === null ? {} : { ownerJobId: row.owner_job_id }),
              ...(row.owner_job_epoch === null ? {} : { ownerJobEpoch: row.owner_job_epoch }),
              ...(row.source_tree_id === null ? {} : { sourceTreeId: row.source_tree_id }),
              ...(row.source_snapshot_digest === null ? {} : { sourceSnapshotDigest: row.source_snapshot_digest }),
              ...(row.accepted_synthesis_digest === null
                ? {}
                : { acceptedSynthesisDigest: row.accepted_synthesis_digest }),
            } as PublicationReconciliationWorkItem,
          ];
        }),
    );
  }

  applyPublicationReconciliationObservation(
    input: Pick<
      PublicationReconciliationWorkItem,
      "reconciliationToken" | "actionId" | "intentId" | "identityDigest" | "publicationTarget"
    > & { readonly observation: PublicationReconciliationObservation; readonly review?: PublicationReviewResult },
  ): "confirmed" | "absent" | "inconclusive" | "conflict" {
    return this.database.transaction(() => {
      if (input.observation !== "INCONCLUSIVE") {
        const protocol = this.database.sqlite
          .query<{ publication_protocol: string | null }, [string, string, string, string, string]>(
            "SELECT publication_protocol FROM action_reservations WHERE id = ? AND publication_intent_id = ? AND identity_digest = ? AND publication_target = ? AND state = 'RECONCILING' AND reconciliation_token = ?",
          )
          .get(
            input.actionId,
            input.intentId,
            input.identityDigest,
            input.publicationTarget,
            input.reconciliationToken,
          );
        if (protocol?.publication_protocol !== "github_review_v1") return "conflict";
      }
      if (!this.publicationSourceProvenanceCurrentV1(input.intentId)) return "conflict";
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
          const absenceDetail = canonicalizeJson({
            phase: "reconciliation",
            code: "publication_absence_unconfirmed",
            absenceObservedAt: timestamp,
          });
          const deferred = this.database.sqlite
            .query(
              `UPDATE action_reservations SET state = 'AMBIGUOUS', reconciliation_token = NULL, reconciliation_lease_expires_at = NULL, detail_json = ${actionDetailRetainingProjectedRequestEpochAtFenceSql}, updated_at = ? WHERE id = ? AND publication_intent_id = ? AND identity_digest = ? AND publication_target = ? AND state = 'RECONCILING' AND reconciliation_token = ?`,
            )
            .run(
              absenceDetail,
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
              source_tree_id: string | null;
              accepted_synthesis_digest: string | null;
              tree_intent_id: string | null;
              tree_state: string | null;
              independent_state: string | null;
              channel: string;
              head_sha: string;
              request_epoch: string | null;
              verdict: string;
              repository_id: string;
              pull_request_number: number;
            },
            [string, string, string, string]
          >(
            `SELECT actions.owner_job_id, actions.owner_job_epoch, actions.owner_claim_token, intents.source_tree_id, intents.accepted_synthesis_digest, intents.channel, intents.head_sha, intents.request_epoch, intents.verdict, intents.repository_id, intents.pull_request_number, tree_intents.id AS tree_intent_id, trees.state AS tree_state, independent.state AS independent_state
            FROM action_reservations AS actions
            JOIN review_publication_intents AS intents ON intents.id = actions.publication_intent_id
            LEFT JOIN review_agent_trees_v2 AS trees ON trees.id = intents.source_tree_id
            LEFT JOIN review_independent_trees_v1 AS independent ON independent.tree_id = trees.id
            LEFT JOIN review_tree_publication_intents_v2 AS tree_intents ON tree_intents.tree_id = trees.id AND tree_intents.authority_digest = trees.authority_digest
              AND tree_intents.snapshot_digest = intents.source_snapshot_digest
              AND tree_intents.accepted_synthesis_digest = intents.accepted_synthesis_digest
              AND tree_intents.evidence_epoch = intents.evidence_epoch
              AND tree_intents.request_epoch IS intents.request_epoch
              AND tree_intents.ci_fingerprint IS intents.ci_fingerprint
              AND json_extract(tree_intents.description_identity_json, '$.observedDescriptionDigest') = intents.observed_description_digest
              AND json_extract(tree_intents.description_identity_json, '$.projectionDigest') = intents.projection_digest
              AND json_extract(tree_intents.description_identity_json, '$.descriptionSnapshotKey') = intents.description_snapshot_key
              AND tree_intents.action_key = intents.action_key
            WHERE actions.id = ? AND actions.publication_intent_id = ? AND actions.identity_digest = ? AND actions.publication_target = ?`,
          )
          .get(input.actionId, input.intentId, input.identityDigest, input.publicationTarget);
        if (!authority) throw new Error("publication reconciliation action authority disappeared");
        const review =
          state === "CONFIRMED"
            ? verifiedPublicationReview(input.review, authority.head_sha, input.publicationTarget, authority.verdict)
            : undefined;
        if (review) {
          const reconciledDetail = canonicalizeJson({
            phase: "publication",
            code: "publication_reconciled",
            ...review,
          });
          this.database.sqlite
            .query(
              `UPDATE action_reservations SET detail_json = ${actionDetailRetainingProjectedRequestEpochAtFenceSql} WHERE id = ?`,
            )
            .run(reconciledDetail, input.actionId);
        }
        if (
          (authority.source_tree_id !== null || authority.channel === "review") &&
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
        if (authority.source_tree_id !== null) {
          if (authority.accepted_synthesis_digest === null || authority.tree_intent_id === null)
            throw new Error("native publication reconciliation lacks synthesis authority");
          const treeState = state === "CONFIRMED" ? "COMPLETED" : "FAILED";
          if (state === "CONFIRMED") {
            const binding = this.database.sqlite
              .query(
                "UPDATE review_tree_publication_intents_v2 SET state = 'COMPLETED', updated_at = ? WHERE id = ? AND tree_id = ? AND state = 'PENDING'",
              )
              .run(timestamp, authority.tree_intent_id, authority.source_tree_id);
            if (binding.changes !== 1) throw new Error("native publication reconciliation binding conflict");
          } else {
            const binding = this.database.sqlite
              .query(
                "UPDATE review_tree_publication_intents_v2 SET state = 'RELEASED', updated_at = ? WHERE id = ? AND tree_id = ? AND state = 'PENDING'",
              )
              .run(timestamp, authority.tree_intent_id, authority.source_tree_id);
            if (binding.changes !== 1) throw new Error("native publication reconciliation release conflict");
          }
          if (authority.tree_state === "FINALIZING") {
            const tree = this.database.sqlite
              .query(
                "UPDATE review_agent_trees_v2 SET state = ?, failure_code = ?, lease_token = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ? AND state = 'FINALIZING' AND publication_intent_id = ? AND accepted_synthesis_digest = ?",
              )
              .run(
                treeState,
                state === "CONFIRMED" ? null : "publication_not_observed",
                timestamp,
                authority.source_tree_id,
                authority.tree_intent_id,
                authority.accepted_synthesis_digest,
              );
            if (tree.changes !== 1) throw new Error("native publication reconciliation tree conflict");
            const adjudication = this.database.sqlite
              .query(
                "UPDATE review_tree_adjudication_states_v1 SET state = ?, lease_token = NULL, lease_expires_at = NULL, updated_at = ? WHERE tree_id = ? AND state = 'FINALIZING' AND accepted_adjudication_digest IS NOT NULL AND final_evidence_digest IS NOT NULL",
              )
              .run(treeState, timestamp, authority.source_tree_id);
            if (adjudication.changes !== 1) throw new Error("native publication reconciliation adjudication conflict");
          } else if (authority.independent_state === "PUBLICATION_READY") {
            const independent = this.database.sqlite
              .query(
                "UPDATE review_independent_trees_v1 SET state = ?, updated_at = ? WHERE tree_id = ? AND state = 'PUBLICATION_READY'",
              )
              .run(state === "CONFIRMED" ? "PUBLISHED" : "FAILED", timestamp, authority.source_tree_id);
            if (independent.changes !== 1) throw new Error("independent publication reconciliation tree conflict");
          } else if (authority.tree_state !== "COMPLETED" && authority.independent_state !== "PUBLISHED")
            throw new Error("native publication reconciliation tree is not terminal semantic authority");
        }
        if (
          (authority.source_tree_id !== null || authority.channel === "review") &&
          authority.owner_job_id !== null &&
          authority.owner_job_epoch !== null
        ) {
          if (authority.owner_claim_token === null)
            throw new Error("native publication reconciliation owner run is absent");
          // The sealed run remains authoritative after re-admission replaces the
          // mutable job epoch. Settle that run without touching its successor.
          if (state === "CONFIRMED") {
            this.database.sqlite
              .query(
                "UPDATE review_jobs SET state = 'COMPLETED', finished_at = ?, error = NULL, completion_code = 'completed_publication', retry_not_before = NULL, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE id = ? AND evidence_epoch = ? AND state IN ('RUNNING','FAILED','CANCELLED') AND (state <> 'RUNNING' OR claim_token = ?)",
              )
              .run(timestamp, authority.owner_job_id, authority.owner_job_epoch, authority.owner_claim_token).changes;
            const run = this.database.sqlite
              .query(
                "UPDATE review_runs SET state = 'COMPLETED', finished_at = ?, error = NULL, detail_json = ?, verdict = ?, outcome_kind = 'completed_publication', outcome_code = 'publication_reconciled', phase = 'publication' WHERE id = ? AND job_id = ? AND evidence_epoch = ? AND state IN ('RUNNING','FAILED','CANCELLED')",
              )
              .run(
                timestamp,
                canonicalizeJson({ phase: "publication", code: "publication_reconciled", ...review }),
                authority.verdict,
                authority.owner_claim_token,
                authority.owner_job_id,
                authority.owner_job_epoch,
              ).changes;
            if (run !== 1) throw new Error("publication reconciliation did not complete its exact owner tuple");
          } else {
            this.database.sqlite
              .query(
                "UPDATE review_jobs SET state = 'FAILED', finished_at = ?, error = 'publication_not_observed', completion_code = 'publication_absent', retry_not_before = NULL, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE id = ? AND evidence_epoch = ? AND state IN ('RUNNING','FAILED','CANCELLED') AND (state <> 'RUNNING' OR claim_token = ?)",
              )
              .run(timestamp, authority.owner_job_id, authority.owner_job_epoch, authority.owner_claim_token).changes;
            const run = this.database.sqlite
              .query(
                "UPDATE review_runs SET state = 'FAILED', finished_at = ?, error = 'publication_not_observed', outcome_kind = 'terminal_non_publication', outcome_code = 'publication_absent', phase = 'publication' WHERE id = ? AND job_id = ? AND evidence_epoch = ? AND state IN ('RUNNING','FAILED','CANCELLED')",
              )
              .run(timestamp, authority.owner_claim_token, authority.owner_job_id, authority.owner_job_epoch).changes;
            if (run !== 1) throw new Error("publication absence did not terminalize its exact owner tuple");
          }
        }
        if (review && authority.channel === "review") {
          this.recordCompletedReviewSnapshot({
            repositoryId: authority.repository_id,
            pullRequestNumber: authority.pull_request_number,
            headSha: authority.head_sha,
            ...(authority.request_epoch === null ? {} : { requestEpoch: authority.request_epoch }),
            answeredHeadSha: authority.head_sha,
            status: "RESOLVED",
            reviewState: review.reviewState,
            verifiedCommentReview: review.reviewState === "COMMENTED",
            submittedAt: review.submittedAt,
          });
          this.settleRequestProjectionAnsweredAtFence(input.actionId, input.intentId, timestamp);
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
    return this.database.transaction(() => {
      if (recoverAll)
        this.database.sqlite
          .query(
            "UPDATE review_runs SET state = 'FAILED', finished_at = COALESCE(finished_at, ?), error = COALESCE(error, 'process_restarted'), outcome_kind = COALESCE(outcome_kind, 'retryable_lane_runtime_failure'), outcome_code = COALESCE(outcome_code, 'process_restarted'), phase = COALESCE(phase, 'reconciliation') WHERE state = 'RUNNING'",
          )
          .run(at);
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
          `UPDATE review_runs SET state = 'FAILED', finished_at = ?, error = ?, detail_json = ?, outcome_kind = 'retryable_lane_runtime_failure', outcome_code = 'runtime_recovery', phase = 'controller' WHERE state = 'RUNNING' AND job_id IN (SELECT id FROM review_jobs WHERE state = 'RUNNING' AND (${leaseCondition}) AND NOT EXISTS (SELECT 1 FROM review_tree_job_owners_v1 owners JOIN review_agent_trees_v2 trees ON trees.id = owners.tree_id WHERE owners.job_id = review_jobs.id AND owners.claim_token = review_jobs.claim_token AND trees.state IN ('RUNNING','SYNTHESIS_READY','SYNTHESIZING','FINALIZING')))`,
        )
        .run(
          at,
          jobError,
          canonicalizeJson({ phase: "controller", code: "runtime_recovery", reason: jobError }),
          ...leaseParameters,
        );
      const recoveredReviewJobs = this.database.sqlite
        .query(`UPDATE review_jobs SET state = 'FAILED', finished_at = ?, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL, error = 'runtime_recovery', completion_code = 'runtime_recovery' WHERE state = 'RUNNING' AND (${leaseCondition}) AND NOT EXISTS (
        SELECT 1 FROM review_tree_job_owners_v1 owners JOIN review_agent_trees_v2 trees ON trees.id = owners.tree_id
        WHERE owners.job_id = review_jobs.id AND owners.claim_token = review_jobs.claim_token AND (
          (trees.state NOT IN ('COMPLETED','FAILED','CANCELLED') AND EXISTS (SELECT 1 FROM review_tree_launch_materials_v1 material WHERE material.tree_id = trees.id))
          OR
          (trees.state IN ('RUNNING','ADJUDICATION_READY','ADJUDICATING','ADJUDICATED','SYNTHESIS_READY','SYNTHESIZING') AND trees.lease_expires_at > ?)
          OR trees.state = 'FINALIZING'
        ))`)
        .run(at, ...leaseParameters, at).changes;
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
      const reservationCondition = recoverAll ? "state = 'RESERVED'" : `state = 'RESERVED' AND (${leaseCondition})`;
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
          `UPDATE action_reservations SET state = 'AMBIGUOUS', updated_at = ? WHERE state = 'POST_FENCED' AND post_fenced_at <= ?`,
        )
        .run(at, postFenceQuiescentAt);
      const reconciliationCondition = recoverAll
        ? "state = 'RECONCILING'"
        : "state = 'RECONCILING' AND (reconciliation_lease_expires_at IS NULL OR reconciliation_lease_expires_at <= ?)";
      this.database.sqlite
        .query(
          `UPDATE action_reservations SET state = 'AMBIGUOUS', reconciliation_token = NULL, reconciliation_lease_expires_at = NULL, updated_at = ? WHERE ${reconciliationCondition}`,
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
