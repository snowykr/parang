import type { ControlReviewJob, ControlReviewReader } from "../control/protocol.js";
import type { ParangDatabase } from "./database.js";
import type { JobState, QueuedWaitReason } from "./repository-types.js";
import { readQueuedJobWaitReasons } from "./repository-work.js";

interface ControlReviewRow {
  readonly id: string;
  readonly repository_id: string;
  readonly pull_request_number: number;
  readonly owner: string;
  readonly name: string;
  readonly github_host: string | null;
  readonly head_sha: string;
  readonly base_sha: string;
  readonly state: JobState;
  readonly checkout_policy_blocked: number;
  readonly attempt_blocked: number;
  readonly priority: number;
  readonly requested_at: string;
  readonly started_at: string | null;
  readonly finished_at: string | null;
  readonly completion_code: string | null;
  readonly retry_not_before: string | null;
  readonly publication_state: string | null;
  readonly claim_token: string | null;
  readonly cancellation_attempt: number | null;
  readonly max_attempt: number;
  readonly has_running_run: number;
  readonly publication_fenced: number;
  readonly attempt_number: number | null;
  readonly attempt_state: Exclude<JobState, "QUEUED"> | null;
  readonly attempt_verdict: string | null;
  readonly publication_id: string | null;
  readonly publication_native_state: string | null;
  readonly publication_target: string | null;
  readonly publication_verdict: string | null;
}

/** Receipt identity follows the original physical run, never a mutable job completion code. */
export const publicCheckoutPolicyBlockedRunSql = (run: string): string => `(
  ${run}.state = 'CANCELLED' AND ${run}.outcome_kind = 'blocked'
  AND ${run}.outcome_code = 'checkout_policy_blocked' AND ${run}.phase = 'controller'
  AND ${run}.error IS NULL AND ${run}.verdict IS NULL AND ${run}.finished_at IS NOT NULL
  AND EXISTS (SELECT 1 FROM review_checkout_policy_blocks_v1 AS block_receipt
    WHERE block_receipt.run_id = ${run}.id AND block_receipt.job_id = ${run}.job_id
      AND block_receipt.evidence_epoch = ${run}.evidence_epoch
      AND block_receipt.request_epoch IS ${run}.request_epoch
      AND block_receipt.ci_fingerprint IS ${run}.ci_fingerprint
      AND block_receipt.reason_code = 'checkout_policy_blocked')
)`;

/** A current job is blocked only by its own latest exact-identity terminal attempt. */
export const publicCheckoutPolicyBlockedJobSql = (job: string): string => `(
  ${job}.state = 'CANCELLED' AND EXISTS (
    SELECT 1 FROM review_runs AS block_run
    JOIN review_checkout_policy_blocks_v1 AS job_block ON job_block.run_id = block_run.id
    WHERE block_run.job_id = ${job}.id AND ${publicCheckoutPolicyBlockedRunSql("block_run")}
      AND job_block.repository_id = ${job}.repository_id
      AND job_block.pull_request_number = ${job}.pull_request_number
      AND lower(job_block.head_sha) = lower(${job}.head_sha)
      AND lower(job_block.base_sha) = lower(${job}.base_sha)
      AND job_block.review_config_id = ${job}.review_config_id
      AND job_block.policy_digest = ${job}.policy_digest
      AND job_block.observed_description_digest = ${job}.observed_description_digest
      AND job_block.projection_digest = ${job}.projection_digest
      AND job_block.request_authority = ${job}.request_authority
      AND block_run.evidence_epoch = ${job}.evidence_epoch
      AND block_run.request_epoch IS ${job}.request_epoch
      AND block_run.ci_fingerprint IS ${job}.ci_fingerprint
      AND NOT EXISTS (SELECT 1 FROM review_runs AS successor_run
        WHERE successor_run.job_id = ${job}.id AND successor_run.attempt > block_run.attempt)
  )
)`;

// NULL is not evidence of a shared legacy epoch; do not project those runs as current.
const reviewProjection = `SELECT jobs.id, jobs.repository_id, jobs.pull_request_number,
  repositories.owner, repositories.name, repositories.github_host,
  jobs.head_sha, jobs.base_sha, jobs.state, jobs.priority, jobs.requested_at,
  jobs.started_at, jobs.finished_at, jobs.completion_code, jobs.retry_not_before,
  ${publicCheckoutPolicyBlockedJobSql("jobs")} AS checkout_policy_blocked,
  CASE WHEN ${publicCheckoutPolicyBlockedRunSql("latest_run")} THEN 1 ELSE 0 END AS attempt_blocked,
  jobs.claim_token,
  (SELECT CASE
      WHEN actions.state = 'CONFIRMED' THEN 'COMPLETED'
      WHEN actions.state IN ('POST_FENCED','AMBIGUOUS') THEN 'AMBIGUOUS'
      WHEN actions.state = 'RECONCILING' THEN 'RECONCILING'
      WHEN actions.state = 'RELEASED' THEN 'RELEASED'
      WHEN actions.state = 'ABSENT' THEN NULL
      WHEN intents.state = 'DEFERRED' THEN 'DEFERRED'
      ELSE 'PENDING' END
    FROM action_reservations AS actions
    JOIN review_publication_intents AS intents
      ON intents.id = actions.publication_intent_id
      AND intents.identity_digest = actions.identity_digest
    WHERE actions.owner_job_id = jobs.id
      AND actions.owner_job_epoch IS jobs.evidence_epoch
    ORDER BY actions.updated_at DESC, actions.id DESC LIMIT 1) AS publication_state,
  (SELECT runs.attempt FROM review_runs AS runs
    WHERE runs.job_id = jobs.id AND runs.id = jobs.claim_token
      AND runs.state = 'RUNNING' AND jobs.state = 'RUNNING'
      AND runs.evidence_epoch = jobs.evidence_epoch
      AND runs.request_epoch IS jobs.request_epoch
      AND runs.ci_fingerprint IS jobs.ci_fingerprint
      AND jobs.lease_expires_at > ?) AS cancellation_attempt,
  (SELECT COALESCE(MAX(runs.attempt), 0)
    FROM review_runs AS runs WHERE runs.job_id = jobs.id) AS max_attempt,
  EXISTS (SELECT 1 FROM review_runs AS runs
    WHERE runs.job_id = jobs.id AND runs.state = 'RUNNING') AS has_running_run,
  EXISTS (SELECT 1 FROM action_reservations AS actions
    WHERE actions.owner_job_id = jobs.id
      AND actions.owner_job_epoch IS jobs.evidence_epoch
      AND actions.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED','ABSENT'))
    AS publication_fenced,
  latest_run.attempt AS attempt_number, latest_run.state AS attempt_state, latest_run.verdict AS attempt_verdict,
  publication.id AS publication_id, publication.state AS publication_native_state,
  publication.publication_target, intent.verdict AS publication_verdict
  FROM review_jobs AS jobs
  JOIN repositories ON repositories.id = jobs.repository_id
  LEFT JOIN review_runs AS latest_run ON latest_run.id = (
    SELECT runs.id FROM review_runs AS runs
    WHERE runs.job_id = jobs.id AND runs.evidence_epoch = jobs.evidence_epoch
    ORDER BY runs.attempt DESC, runs.id DESC LIMIT 1)
  LEFT JOIN action_reservations AS publication ON publication.id = (
    SELECT id FROM action_reservations WHERE owner_job_id = jobs.id
      AND owner_job_epoch IS jobs.evidence_epoch ORDER BY updated_at DESC, id DESC LIMIT 1)
  LEFT JOIN review_publication_intents AS intent ON intent.id = publication.publication_intent_id
    AND intent.identity_digest = publication.identity_digest`;

/** Completion codes a review job is ended or deferred with; `review show` reports only these. */
const safeCompletionCodes = new Set([
  "base_changed",
  "cancelled_by_chat",
  "cancelled_by_dashboard",
  "ci_not_authorized",
  "claim_cancelled",
  "checkout_policy_blocked",
  "completed_publication",
  "controller_lanes_exhausted",
  "controller_policy_changed",
  "description_changed",
  "github_identity_unavailable",
  "github_rate_limited",
  "github_unavailable",
  "gjc_formal_review_submitted",
  "head_changed",
  "legacy_custody_unknown",
  "legacy_publication_authority_unknown",
  "legacy_publication_unprovable",
  "operator_stopped",
  "orchestration_migration",
  "owner_confirmation_required",
  "publication_absent",
  "publication_ambiguous",
  "publication_authority_mismatch",
  "publication_confirmed",
  "publication_duplicate_active",
  "publication_marker_absent",
  "publication_not_observed",
  "publication_prepost_transient",
  "publication_reconciled",
  "publication_reconciliation",
  "publication_retry_exhausted",
  "pull_request_closed",
  "pull_request_draft",
  "remote_drained_without_result",
  "remote_not_started",
  "remote_prestart_retry_exhausted",
  "remote_review_verified",
  "remote_source_unreadable",
  "request_not_active",
  "review_config_changed",
  "review_owner_confirmation_required",
  "review_analysis_failed",
  "review_request_removed",
  "review_session_stale",
  "runtime_failure",
  "runtime_recovery",
  "superseded_evidence_epoch",
]);

export function isSafeControlCompletionCode(value: string): boolean {
  return safeCompletionCodes.has(value);
}

function mapRow(row: ControlReviewRow): ControlReviewJob {
  let cancellation: ControlReviewJob["cancellation"] = null;
  if (row.publication_fenced === 0) {
    if (
      row.cancellation_attempt !== null &&
      Number.isSafeInteger(row.cancellation_attempt) &&
      row.cancellation_attempt > 0
    ) {
      cancellation = { kind: "execution", attempt: row.cancellation_attempt };
    } else if (
      row.state === "QUEUED" &&
      row.claim_token === null &&
      row.has_running_run === 0 &&
      row.requested_at.trim().length > 0 &&
      Number.isSafeInteger(row.max_attempt) &&
      row.max_attempt >= 0
    ) {
      cancellation = { kind: "queued", queuedAt: row.requested_at, afterAttempt: row.max_attempt };
    }
  }

  return {
    id: row.id,
    repositoryId: row.repository_id,
    pullRequestNumber: row.pull_request_number,
    pullRequestUrl:
      row.github_host === null
        ? null
        : `https://${row.github_host}/${row.owner}/${row.name}/pull/${row.pull_request_number}`,
    headSha: row.head_sha,
    baseSha: row.base_sha,
    state: row.checkout_policy_blocked === 1 ? "BLOCKED" : row.state,
    priority: row.priority,
    requestedAt: row.requested_at,
    ...(row.started_at === null ? {} : { startedAt: row.started_at }),
    ...(row.finished_at === null ? {} : { finishedAt: row.finished_at }),
    ...(row.checkout_policy_blocked === 1
      ? { completionCode: "checkout_policy_blocked" }
      : row.completion_code === null || !isSafeControlCompletionCode(row.completion_code)
        ? {}
        : { completionCode: row.completion_code }),
    ...(row.retry_not_before === null ? {} : { retryNotBefore: row.retry_not_before }),
    ...(row.publication_state === null ? {} : { publicationState: row.publication_state }),
    cancellable: cancellation !== null,
    cancellation,
    ...(row.attempt_number === null || row.attempt_state === null
      ? {}
      : {
          latestAttempt: {
            number: row.attempt_number,
            state: row.attempt_blocked === 1 ? "BLOCKED" : row.attempt_state,
            verdict: row.attempt_blocked === 1 ? null : row.attempt_verdict,
          },
        }),
    ...(row.publication_id === null || row.publication_native_state === null || row.publication_verdict === null
      ? {}
      : {
          publication: {
            id: row.publication_id,
            state: row.publication_native_state,
            target: row.publication_target,
            verdict: row.publication_verdict,
          },
        }),
  };
}

/** A CLI row with the Overview card's wait reason for a queued job, when it has one. */
type ControlReviewJobWithWait = ControlReviewJob & { readonly waitReason?: QueuedWaitReason };

/** Reasons are read once per call for all queued rows, never per row. */
function mapRows(database: ParangDatabase, rows: readonly ControlReviewRow[]): ControlReviewJobWithWait[] {
  const reasons = readQueuedJobWaitReasons(
    database,
    rows.flatMap((row) =>
      row.state === "QUEUED" && row.checkout_policy_blocked !== 1
        ? [{ id: row.id, repositoryId: row.repository_id }]
        : [],
    ),
  );
  return rows.map((row): ControlReviewJobWithWait => {
    const job = mapRow(row);
    const waitReason = reasons.get(row.id);
    return waitReason === undefined ? job : { ...job, waitReason };
  });
}

function queryTime(): string {
  return new Date().toISOString();
}

export function createControlReviewReader(database: ParangDatabase): ControlReviewReader {
  return {
    repository(host, owner, name) {
      return database.sqlite
        .query<{ id: string; owner: string; name: string }, [string, string, string]>(`
        SELECT id, owner, name FROM repositories
        WHERE github_host = ?
          AND owner = ? COLLATE NOCASE AND name = ? COLLATE NOCASE
        ORDER BY id LIMIT 1
      `)
        .get(host, owner, name);
    },
    observedHead(repositoryId, pullRequestNumber) {
      const observations = database.sqlite
        .query<
          { sha: string; observedAt: string; source: "request_observation" | "ci_observation" | "accepted_job" },
          [string, number, string, number, string, number]
        >(`
        WITH request AS (
          SELECT head_sha AS sha, observed_at AS observedAt, 'request_observation' AS source FROM review_requests
          WHERE repository_id = ? AND pull_request_number = ? ORDER BY observed_at DESC, rowid DESC LIMIT 1
        ), ci AS (
          SELECT head_sha AS sha, observed_at AS observedAt, 'ci_observation' AS source FROM ci_snapshots
          WHERE repository_id = ? AND pull_request_number = ? ORDER BY observed_at DESC, rowid DESC LIMIT 1
        ), accepted AS (
          SELECT head_sha AS sha, requested_at AS observedAt, 'accepted_job' AS source FROM review_jobs
          WHERE repository_id = ? AND pull_request_number = ? ORDER BY requested_at DESC, rowid DESC LIMIT 1
        )
        SELECT * FROM request UNION ALL SELECT * FROM ci UNION ALL
        SELECT * FROM accepted WHERE NOT EXISTS (SELECT 1 FROM request) AND NOT EXISTS (SELECT 1 FROM ci)
      `)
        .all(repositoryId, pullRequestNumber, repositoryId, pullRequestNumber, repositoryId, pullRequestNumber);
      const first = observations[0];
      const second = observations[1];
      if (first === undefined) return null;
      if (second === undefined || first.observedAt > second.observedAt) return first;
      if (second.observedAt > first.observedAt) return second;
      if (first.sha.toLowerCase() === second.sha.toLowerCase()) return first;
      return { sha: null, observedAt: first.observedAt, source: "ambiguous" };
    },
    list(filter) {
      const limit = filter.limit ?? 200;
      const offset = filter.offset ?? 0;
      if (!Number.isSafeInteger(limit) || limit < 1)
        throw new TypeError("Review list limit must be a positive integer");
      if (!Number.isSafeInteger(offset) || offset < 0)
        throw new TypeError("Review list offset must be a nonnegative integer");

      const predicates: string[] = [];
      const parameters: (string | number)[] = [queryTime()];
      if (filter.repositoryId !== undefined) {
        predicates.push("jobs.repository_id = ?");
        parameters.push(filter.repositoryId);
      }
      if (filter.state === "BLOCKED") predicates.push(publicCheckoutPolicyBlockedJobSql("jobs"));
      else if (filter.state !== undefined) {
        predicates.push("jobs.state = ?");
        parameters.push(filter.state);
        if (filter.state === "CANCELLED") predicates.push(`NOT ${publicCheckoutPolicyBlockedJobSql("jobs")}`);
      }
      if (filter.pullRequestNumber !== undefined) {
        predicates.push("jobs.pull_request_number = ?");
        parameters.push(filter.pullRequestNumber);
      }
      if (filter.headSha !== undefined) {
        predicates.push("jobs.head_sha = ? COLLATE NOCASE");
        parameters.push(filter.headSha);
      }
      parameters.push(Math.min(limit, 500), offset);

      const rows = database.sqlite
        .query<ControlReviewRow, (string | number)[]>(`${reviewProjection}
          ${predicates.length === 0 ? "" : `WHERE ${predicates.join(" AND ")}`}
          ORDER BY jobs.requested_at DESC, jobs.rowid DESC, jobs.id
          LIMIT ? OFFSET ?`)
        .all(...parameters);
      return mapRows(database, rows);
    },
    get(jobId) {
      const row = database.sqlite
        .query<ControlReviewRow, [string, string]>(`${reviewProjection} WHERE jobs.id = ?`)
        .get(queryTime(), jobId);
      return row === null ? undefined : mapRows(database, [row])[0];
    },
  };
}
