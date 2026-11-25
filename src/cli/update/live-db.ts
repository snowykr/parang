// Raw SQLite access to a deployment's database. `ParangDatabase` migrates on open, so nothing here
// uses it: these statements read and write only tables and columns that exist from schema 77 on
// (the first schema that accepts concurrency 0), so they work on the database of the version being
// replaced and of the version replacing it.
import { Database } from "bun:sqlite";
import { rm } from "node:fs/promises";
import { UpdateError } from "./system.js";

export function openDatabase(path: string): Database {
  let database: Database;
  try {
    database = new Database(path, { readwrite: true, create: false, strict: true });
  } catch (error) {
    throw new UpdateError(
      `Cannot open the database ${path}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  database.exec("PRAGMA busy_timeout = 10000");
  return database;
}

export function withDatabase<T>(path: string, operation: (database: Database) => T): T {
  const database = openDatabase(path);
  try {
    return operation(database);
  } finally {
    database.close();
  }
}

export function schemaVersion(database: Database): number {
  return (
    database.query<{ version: number | null }, []>("SELECT MAX(version) AS version FROM schema_migrations").get()
      ?.version ?? 0
  );
}

/** The saved dashboard concurrency target; null when none is saved (the code's default applies). */
export function concurrencyTarget(database: Database): number | null {
  return (
    database
      .query<{ max_concurrent_reviews: number }, []>(
        "SELECT max_concurrent_reviews FROM dashboard_settings WHERE id = 1",
      )
      .get()?.max_concurrent_reviews ?? null
  );
}

/** Writes the target the worker reads on every turn; null removes the saved row again. */
export function setConcurrencyTarget(database: Database, target: number | null): void {
  if (target === null) {
    database.query("DELETE FROM dashboard_settings WHERE id = 1").run();
    return;
  }
  database
    .query(
      `INSERT INTO dashboard_settings (id, max_concurrent_reviews, updated_at) VALUES (1, ?, ?)
       ON CONFLICT(id) DO UPDATE SET max_concurrent_reviews = excluded.max_concurrent_reviews, updated_at = excluded.updated_at`,
    )
    .run(target, new Date().toISOString());
}

export interface RunningJob {
  readonly id: string;
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  readonly headSha: string;
  readonly requestAuthority: string;
  readonly leaseExpiresAt: string;
}

/**
 * RUNNING jobs whose lease is live at `at`. A row whose lease has expired belongs to no live
 * worker (lease reconciliation fails it), so it never holds up the drain.
 */
export function liveRunningJobs(database: Database, at: string): RunningJob[] {
  return database
    .query<RunningJob, [string]>(
      `SELECT id, repository_id AS repositoryId, pull_request_number AS pullRequestNumber, head_sha AS headSha,
         request_authority AS requestAuthority, lease_expires_at AS leaseExpiresAt
       FROM review_jobs WHERE state = 'RUNNING' AND lease_expires_at > ? ORDER BY started_at, id`,
    )
    .all(at);
}

export type StopOutcome =
  /** Back in the queue as the same job; the next worker runs it. */
  | "requeued"
  /** Its review POST is fenced: publication reconciliation settles it, nothing reruns it. */
  | "fenced_post_reconciliation"
  /** Cancelled by the stop as claim_cancelled; it needs Retry. */
  | "cancelled_needs_retry"
  /** Failed during the stop: the stop's SIGTERM killed what the review ran (the 0.1.0 worker does this); it needs Retry. */
  | "failed_during_stop"
  /** Still RUNNING: the stop timeout killed the worker; when the lease expires it fails as runtime_recovery. */
  | "killed_runtime_recovery"
  /** It ended on its own during the stop. */
  | "finished";

export interface StoppedJob extends RunningJob {
  readonly outcome: StopOutcome;
  readonly state: string;
  readonly completionCode: string | null;
}

/** What stopping the worker did to the jobs that were running, read from the database after the stop. */
export function classifyStoppedJobs(database: Database, before: readonly RunningJob[]): StoppedJob[] {
  return before.map((job) => {
    const row = database
      .query<{ state: string; completion_code: string | null; fenced: number }, [string]>(
        `SELECT state, completion_code, EXISTS (SELECT 1 FROM action_reservations AS actions
           WHERE actions.owner_job_id = review_jobs.id AND actions.owner_job_epoch IS review_jobs.evidence_epoch
             AND actions.state IN ('POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED','ABSENT')) AS fenced
         FROM review_jobs WHERE id = ?`,
      )
      .get(job.id);
    const state = row?.state ?? "MISSING";
    const completionCode = row?.completion_code ?? null;
    const outcome: StopOutcome =
      state === "QUEUED"
        ? "requeued"
        : row?.fenced === 1 && state !== "COMPLETED"
          ? "fenced_post_reconciliation"
          : state === "RUNNING"
            ? "killed_runtime_recovery"
            : state === "CANCELLED" && completionCode === "claim_cancelled"
              ? "cancelled_needs_retry"
              : state === "FAILED"
                ? "failed_during_stop"
                : "finished";
    return { ...job, outcome, state, completionCode };
  });
}

function sqliteString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** A transactionally consistent copy, including what is still in the WAL; works while the services run. */
export async function vacuumInto(source: string, destination: string): Promise<void> {
  await rm(destination, { force: true });
  withDatabase(source, (database) => database.exec(`VACUUM INTO ${sqliteString(destination)}`));
}

export interface DatabaseCheck {
  readonly integrity: string;
  readonly foreignKeyViolations: number;
}

export function checkDatabase(path: string): DatabaseCheck {
  return withDatabase(path, (database) => ({
    integrity: database
      .query<{ integrity_check: string }, []>("PRAGMA integrity_check")
      .all()
      .map((row) => row.integrity_check)
      .join("; "),
    foreignKeyViolations: database.query("PRAGMA foreign_key_check").all().length,
  }));
}

/** A pull request head with a review POST that is, or may be, on GitHub. */
export interface PublishedHead {
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  readonly headSha: string;
  readonly publishedAt: string;
  readonly state: string;
}

/**
 * Heads whose review POST was fenced or confirmed after `since`. CONFIRMED is a posted review; a
 * fenced, ambiguous or reconciling POST may be on GitHub too, so it counts as well. Heads an earlier
 * rollback cancelled jobs of count too: that rollback already forgot their publication.
 */
export function publishedHeadsSince(database: Database, since: string): PublishedHead[] {
  return database
    .query<PublishedHead, [string, string, string]>(
      `SELECT repositoryId, pullRequestNumber, headSha, MAX(publishedAt) AS publishedAt, MIN(state) AS state FROM (
         SELECT repository_id AS repositoryId, pull_request_number AS pullRequestNumber, lower(head_sha) AS headSha,
           COALESCE(confirmed_at, post_fenced_at) AS publishedAt, state
         FROM action_reservations
         WHERE state IN ('POST_FENCED','AMBIGUOUS','RECONCILING','CONFIRMED') AND (confirmed_at > ? OR post_fenced_at > ?)
         UNION ALL
         SELECT repository_id, pull_request_number, lower(head_sha), finished_at, 'CANCELLED_BY_ROLLBACK'
         FROM review_jobs WHERE completion_code = ?
       )
       GROUP BY repositoryId, pullRequestNumber, headSha
       ORDER BY repositoryId, pullRequestNumber, headSha`,
    )
    .all(since, since, ROLLBACK_CANCEL_CODE);
}

/** Completion code of a job that a rollback cancelled because its head was published after the backup. */
export const ROLLBACK_CANCEL_CODE = "published_before_rollback";

export interface CancelledJob {
  readonly id: string;
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  readonly headSha: string;
  readonly requestAuthority: string;
  readonly previousState: string;
}

/**
 * Cancels every QUEUED or RUNNING job of the given heads, manual or automatic. The restored database
 * does not know that these heads were reviewed on GitHub, so running them would post a second review.
 * A job a worker stop cancelled as claim_cancelled is re-coded too: the 0.1.0 worker replays those
 * at its next start.
 */
export function cancelJobsOfHeads(database: Database, heads: readonly PublishedHead[]): CancelledJob[] {
  const at = new Date().toISOString();
  const cancelled: CancelledJob[] = [];
  database.transaction(() => {
    for (const head of heads) {
      const jobs = database
        .query<CancelledJob, [string, number, string]>(
          `SELECT id, repository_id AS repositoryId, pull_request_number AS pullRequestNumber, head_sha AS headSha,
             request_authority AS requestAuthority, state AS previousState
           FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND lower(head_sha) = ?
             AND (state IN ('QUEUED', 'RUNNING') OR (state = 'CANCELLED' AND completion_code = 'claim_cancelled'))
           ORDER BY requested_at, id`,
        )
        .all(head.repositoryId, head.pullRequestNumber, head.headSha);
      for (const job of jobs) {
        database
          .query(
            `UPDATE review_jobs SET state = 'CANCELLED', finished_at = ?, error = ?, completion_code = ?,
               heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE id = ?`,
          )
          .run(at, ROLLBACK_CANCEL_CODE, ROLLBACK_CANCEL_CODE, job.id);
        database
          .query(
            `UPDATE review_runs SET state = 'CANCELLED', finished_at = ?, error = ?, outcome_kind = 'operator_stopped',
               outcome_code = ?, phase = 'operator' WHERE job_id = ? AND state = 'RUNNING'`,
          )
          .run(at, ROLLBACK_CANCEL_CODE, ROLLBACK_CANCEL_CODE, job.id);
        cancelled.push(job);
      }
    }
  })();
  return cancelled;
}
