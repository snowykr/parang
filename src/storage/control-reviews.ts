import type { ControlReviewJob, ControlReviewReader } from "../control/protocol.js";
import type { ParangDatabase } from "./database.js";
import type { JobState } from "./repository-types.js";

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
}

const reviewProjection = `SELECT jobs.id, jobs.repository_id, jobs.pull_request_number,
  repositories.owner, repositories.name, repositories.github_host,
  jobs.head_sha, jobs.base_sha, jobs.state, jobs.priority, jobs.requested_at,
  jobs.started_at, jobs.finished_at, jobs.completion_code, jobs.retry_not_before,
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
    AS publication_fenced
  FROM review_jobs AS jobs
  JOIN repositories ON repositories.id = jobs.repository_id`;

const safeCompletionCodes = new Set([
  "base_changed",
  "cancelled_by_chat",
  "cancelled_by_dashboard",
  "ci_not_authorized",
  "ci_running",
  "claim_cancelled",
  "completed_publication",
  "controller_lanes_exhausted",
  "controller_policy_changed",
  "description_changed",
  "gjc_formal_review_submitted",
  "head_changed",
  "legacy_custody_unknown",
  "legacy_publication_authority_unknown",
  "legacy_publication_unprovable",
  "operator_stopped",
  "orchestration_migration",
  "publication_absent",
  "publication_ambiguous",
  "publication_duplicate_active",
  "publication_not_observed",
  "publication_prepost_transient",
  "publication_reconciled",
  "publication_reconciliation",
  "publication_retry_exhausted",
  "remote_review_verified",
  "request_not_active",
  "review_config_changed",
  "review_owner_confirmation_required",
  "review_request_removed",
  "review_session_stale",
  "runtime_failure",
  "runtime_recovery",
  "self_review_unpublishable",
  "superseded_live_job",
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
    pullRequestUrl: `https://${row.github_host ?? "github.com"}/${row.owner}/${row.name}/pull/${row.pull_request_number}`,
    headSha: row.head_sha,
    baseSha: row.base_sha,
    state: row.state,
    priority: row.priority,
    requestedAt: row.requested_at,
    ...(row.started_at === null ? {} : { startedAt: row.started_at }),
    ...(row.finished_at === null ? {} : { finishedAt: row.finished_at }),
    ...(row.completion_code === null || !isSafeControlCompletionCode(row.completion_code)
      ? {}
      : { completionCode: row.completion_code }),
    ...(row.retry_not_before === null ? {} : { retryNotBefore: row.retry_not_before }),
    ...(row.publication_state === null ? {} : { publicationState: row.publication_state }),
    cancellable: cancellation !== null,
    cancellation,
  };
}

function queryTime(): string {
  return new Date().toISOString();
}

export function createControlReviewReader(database: ParangDatabase): ControlReviewReader {
  return {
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
      if (filter.state !== undefined) {
        predicates.push("jobs.state = ?");
        parameters.push(filter.state);
      }
      if (filter.pullRequestNumber !== undefined) {
        predicates.push("jobs.pull_request_number = ?");
        parameters.push(filter.pullRequestNumber);
      }
      parameters.push(Math.min(limit, 500), offset);

      const rows = database.sqlite
        .query<ControlReviewRow, (string | number)[]>(`${reviewProjection}
          ${predicates.length === 0 ? "" : `WHERE ${predicates.join(" AND ")}`}
          ORDER BY jobs.requested_at DESC, jobs.rowid DESC, jobs.id
          LIMIT ? OFFSET ?`)
        .all(...parameters);
      return rows.map(mapRow);
    },
    get(jobId) {
      const row = database.sqlite
        .query<ControlReviewRow, [string, string]>(`${reviewProjection} WHERE jobs.id = ?`)
        .get(queryTime(), jobId);
      return row === null ? undefined : mapRow(row);
    },
  };
}
