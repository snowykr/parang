import { randomUUID } from "node:crypto";
import { canonicalizeJson, type JsonValue } from "../contracts/canonical.js";
import { DEFAULT_LEASE_MS, leaseExpiry, now } from "./lease.js";
import { RepositoryLifecycle } from "./repository-lifecycle.js";
import type { CiStatus, CompletedReviewObservation, CompletedReviewSnapshot, CompletedReviewState, DashboardStatus, DismissMergedReviewOutcome, JobState, PendingCiObservation, RetryableFailedJob, RetryReviewOutcome, ReviewIdentity, ReviewJob, ReviewRequestProjection, Verdict } from "./repository-types.js";
import { isLegacyControllerGenerationBudgetError } from "./repository-types.js";
import { requiresPassedCi } from "../config/types.js";
type JobRow = { id: string; repository_id: string; pull_request_number: number; head_sha: string; base_sha: string; review_config_id: string; state: JobState; priority: number; requested_at: string };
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
  publication_committed_at: string | null;
};
const mapJob = (row: JobRow): ReviewJob => ({ id: row.id, repositoryId: row.repository_id, pullRequestNumber: row.pull_request_number, headSha: row.head_sha, baseSha: row.base_sha, reviewConfigId: row.review_config_id, state: row.state, priority: row.priority, requestedAt: row.requested_at });
const TERMINAL_ERROR_LIMIT = 2_000;
const DASHBOARD_JOB_LIMIT = 200;
const DASHBOARD_STOPPED_JOB_LIMIT = 50;
export const MERGED_REVIEW_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000;
export const MERGED_WITHOUT_FIX_TAG = "MERGED WITHOUT FIX" as const;
export const DASHBOARD_STOP_REASONS = ["cancelled_by_dashboard", "cancelled_by_chat"] as const;
export const MAX_DASHBOARD_CONCURRENCY = 32;
/** Maximum number of queued/running jobs inspected during one request reconciliation turn. */
export const REVIEW_REQUEST_RECONCILIATION_LIMIT = 200;
export type DiscoveryHealthComponent = "completed_reviews" | "open_prs" | "ci";

function validGitHubLogin(login: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(login);
}
function terminalError(error: string): string {
  const sanitized = error.replace(/[\u0000-\u001F\u007F]/g, " ").trim().slice(0, TERMINAL_ERROR_LIMIT);
  return sanitized || "Unknown review execution failure";
}

export type ReviewHeartbeatOutcome = "renewed" | "revoked" | "expired";
type DashboardCancellationOutcome = "cancelled" | "not_found" | "terminal";
export interface DashboardCancellationResult {
  readonly outcome: DashboardCancellationOutcome;
  readonly jobId?: string;
  readonly sessionId?: string;
}

export class RepositoryWork extends RepositoryLifecycle {
  /** Returns a bounded, exact-head view of active jobs for request reconciliation. */
  listActiveReviewJobs(repositoryId: string, limit = REVIEW_REQUEST_RECONCILIATION_LIMIT): readonly ReviewJob[] {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new TypeError("active review job limit must be a positive safe integer");
    const boundedLimit = Math.min(limit, REVIEW_REQUEST_RECONCILIATION_LIMIT);
    const rows = this.database.sqlite.query<JobRow, [string, number]>(
      `SELECT id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, priority, requested_at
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
    const timestamp = now();
    this.database.sqlite.query(`INSERT INTO review_requests (repository_id, pull_request_number, head_sha, requested_at, source, observed_at, cleared_at, cleared_reason)
      VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)
      ON CONFLICT(repository_id, pull_request_number) DO UPDATE SET head_sha = excluded.head_sha,
        requested_at = COALESCE(excluded.requested_at, review_requests.requested_at), source = excluded.source,
        observed_at = CASE WHEN excluded.source = 'webhook' OR excluded.head_sha <> review_requests.head_sha OR (excluded.requested_at IS NOT NULL AND excluded.requested_at <> review_requests.requested_at) THEN excluded.observed_at ELSE review_requests.observed_at END,
        cleared_at = NULL, cleared_reason = NULL`)
      .run(request.repositoryId, request.pullRequestNumber, request.headSha, request.requestedAt ?? null, request.source, timestamp);
  }

  /** Clears visibility only after verified positive removal/closure evidence. */
  clearReviewRequest(repositoryId: string, pullRequestNumber: number, reason: string, headSha?: string): void {
    if (!Number.isSafeInteger(pullRequestNumber) || pullRequestNumber < 1) throw new TypeError("review request pull request number must be a positive safe integer");
    if (headSha !== undefined && !/^[0-9a-f]{40}$/i.test(headSha)) throw new TypeError("review request head SHA must be a 40-character Git commit ID");
    const boundedReason = terminalError(reason);
    this.database.sqlite.query("UPDATE review_requests SET cleared_at = ?, cleared_reason = ? WHERE repository_id = ? AND pull_request_number = ? AND cleared_at IS NULL AND (? IS NULL OR head_sha = ?)")
      .run(now(), boundedReason, repositoryId, pullRequestNumber, headSha ?? null, headSha ?? null);
  }

  listOpenReviewRequests(repositoryId?: string): readonly ReviewRequestProjection[] {
    const rows = repositoryId === undefined
      ? this.database.sqlite.query<{ repository_id: string; pull_request_number: number; head_sha: string; requested_at: string | null; source: "webhook" | "poll"; observed_at: string }, []>("SELECT repository_id, pull_request_number, head_sha, requested_at, source, observed_at FROM review_requests WHERE cleared_at IS NULL ORDER BY observed_at DESC, repository_id, pull_request_number").all()
      : this.database.sqlite.query<{ repository_id: string; pull_request_number: number; head_sha: string; requested_at: string | null; source: "webhook" | "poll"; observed_at: string }, [string]>("SELECT repository_id, pull_request_number, head_sha, requested_at, source, observed_at FROM review_requests WHERE repository_id = ? AND cleared_at IS NULL ORDER BY observed_at DESC, pull_request_number").all(repositoryId);
    return rows.map((row) => ({ repositoryId: row.repository_id, pullRequestNumber: row.pull_request_number, headSha: row.head_sha, ...(row.requested_at === null ? {} : { requestedAt: row.requested_at }), source: row.source, observedAt: row.observed_at }));
  }

  /** Current request rows whose exact-head CI/job lifecycle needs refresh. */
  listReviewRequestsNeedingCi(repositoryId: string, limit = DASHBOARD_JOB_LIMIT): readonly ReviewRequestProjection[] {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new TypeError("review request CI bootstrap limit must be a positive safe integer");
    const boundedLimit = Math.min(limit, DASHBOARD_JOB_LIMIT);
    const rows = this.database.sqlite.query<{
      repository_id: string; pull_request_number: number; head_sha: string; requested_at: string | null; source: "webhook" | "poll"; observed_at: string;
    }, [string, number]>(`SELECT requests.repository_id, requests.pull_request_number, requests.head_sha, requests.requested_at, requests.source, requests.observed_at
      FROM review_requests AS requests
      WHERE requests.repository_id = ? AND requests.cleared_at IS NULL
        -- A failed job is an explicit retry boundary until a newer verified
        -- request epoch arrives. A newer request must be allowed to re-enter
        -- CI admission even when the old exact-head job remains FAILED.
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
                COALESCE(requests.requested_at, requests.observed_at) > failed.requested_at
                OR requests.observed_at > COALESCE(failed.finished_at, failed.requested_at)
              )
          )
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
      source: row.source,
      observedAt: row.observed_at,
    }));
  }

  setDashboardConcurrency(target: number): { readonly limit: number; readonly active: number; readonly queued: number } {
    this.setDashboardConcurrencyTarget(target);
    return this.dashboardConcurrency(target);
  }

  /**
   * A deliberately bounded, read-only dashboard projection. It excludes claim
   * tokens and controller internals so status cannot expose execution authority.
   */
  dashboardStatus(defaultConcurrency = 3): DashboardStatus {
    if (!Number.isSafeInteger(defaultConcurrency) || defaultConcurrency < 1) throw new TypeError("default dashboard concurrency must be a positive safe integer");
    const target = this.getDashboardConcurrencyTarget() ?? defaultConcurrency;
    const rows = this.database.sqlite.query<DashboardJobRow, []>(`SELECT review_jobs.id, review_jobs.repository_id, review_jobs.pull_request_number, repositories.owner, repositories.name, repositories.github_host, review_jobs.head_sha, review_jobs.base_sha, review_jobs.state, review_jobs.priority, review_jobs.requested_at, review_jobs.started_at, review_jobs.finished_at, review_jobs.error, review_jobs.publication_committed_at
      FROM review_jobs JOIN repositories ON repositories.id = review_jobs.repository_id
      WHERE review_jobs.state IN ('RUNNING', 'QUEUED')
      ORDER BY CASE review_jobs.state WHEN 'RUNNING' THEN 0 WHEN 'QUEUED' THEN 1 ELSE 2 END, review_jobs.priority DESC, review_jobs.requested_at, review_jobs.rowid, review_jobs.id
      LIMIT ${DASHBOARD_JOB_LIMIT}`).all();
    const inactive = this.database.sqlite.query<DashboardJobRow, []>(`SELECT review_jobs.id, review_jobs.repository_id, review_jobs.pull_request_number, repositories.owner, repositories.name, repositories.github_host, review_jobs.head_sha, review_jobs.base_sha, review_jobs.state, review_jobs.priority, review_jobs.requested_at, review_jobs.started_at, review_jobs.finished_at, review_jobs.error, review_jobs.publication_committed_at
      FROM review_jobs JOIN repositories ON repositories.id = review_jobs.repository_id
      WHERE (review_jobs.state = 'FAILED' OR (review_jobs.state = 'CANCELLED' AND review_jobs.error IN ('cancelled_by_dashboard', 'cancelled_by_chat')))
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
      LIMIT ${DASHBOARD_STOPPED_JOB_LIMIT}`).all();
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
      cancellable,
      ...(row.state === "FAILED" && row.publication_committed_at === null ? { retryable: true } : {}),
    });
    const rawJobs = rows.map((row) => mapDashboardJob(row, true));
    const exactRequestedInactive = this.database.sqlite.query<DashboardJobRow, []>(`SELECT review_jobs.id, review_jobs.repository_id, review_jobs.pull_request_number, repositories.owner, repositories.name, repositories.github_host, review_jobs.head_sha, review_jobs.base_sha, review_jobs.state, review_jobs.priority, review_jobs.requested_at, review_jobs.started_at, review_jobs.finished_at, review_jobs.error, review_jobs.publication_committed_at
      FROM review_jobs JOIN repositories ON repositories.id = review_jobs.repository_id
      JOIN review_requests ON review_requests.repository_id = review_jobs.repository_id AND review_requests.pull_request_number = review_jobs.pull_request_number AND review_requests.head_sha = review_jobs.head_sha
      WHERE review_requests.cleared_at IS NULL AND (review_jobs.state = 'FAILED' OR (review_jobs.state = 'CANCELLED' AND review_jobs.error IN ('cancelled_by_dashboard', 'cancelled_by_chat')))
      ORDER BY review_jobs.finished_at DESC, review_jobs.rowid DESC, review_jobs.id
      LIMIT ${DASHBOARD_STOPPED_JOB_LIMIT}`).all();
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
    const mergedCutoff = new Date(Date.now() - MERGED_REVIEW_RETENTION_MS).toISOString();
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
    }, [string]>(`SELECT current.repository_id, current.pull_request_number, repositories.owner, repositories.name, repositories.github_host, current.head_sha, current.status, current.review_state, current.submitted_at
      FROM completed_review_snapshots AS current
      JOIN repositories ON repositories.id = current.repository_id
      WHERE (current.status = 'RESOLVED' OR (current.status = 'MERGED' AND current.observed_at >= ?))
      AND current.review_state IS NOT NULL AND current.submitted_at IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM completed_review_snapshots AS newer
        WHERE newer.repository_id = current.repository_id AND newer.pull_request_number = current.pull_request_number
          AND newer.rowid > current.rowid
      )
      AND NOT EXISTS (
        SELECT 1 FROM review_jobs AS pending
        WHERE pending.repository_id = current.repository_id AND pending.pull_request_number = current.pull_request_number AND pending.state IN ('RUNNING', 'QUEUED')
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
      LIMIT ${DASHBOARD_JOB_LIMIT}`).all(mergedCutoff).map((row) => ({
      repositoryId: row.repository_id,
      pullRequestNumber: row.pull_request_number,
      pullRequestUrl: `https://${row.github_host ?? "github.com"}/${row.owner}/${row.name}/pull/${row.pull_request_number}`,
      headSha: row.head_sha,
      reviewState: row.review_state,
      submittedAt: row.submitted_at,
      ...(row.status === "MERGED" ? { tag: MERGED_WITHOUT_FIX_TAG } : {}),
    }));

    // A current request owns one dashboard identity. Select exact-head evidence
    // once, then suppress every stale/duplicate feed for that PR.
    const requestedRows = this.database.sqlite.query<{
      repository_id: string; pull_request_number: number; head_sha: string; requested_at: string | null; source: "webhook" | "poll"; owner: string; name: string; github_host: string | null;
    }, []>(`SELECT requests.repository_id, requests.pull_request_number, requests.head_sha, requests.requested_at, requests.source,
      repositories.owner, repositories.name, repositories.github_host
      FROM review_requests AS requests JOIN repositories ON repositories.id = requests.repository_id
      WHERE requests.cleared_at IS NULL ORDER BY requests.observed_at DESC, requests.repository_id, requests.pull_request_number
      LIMIT ${DASHBOARD_JOB_LIMIT}`).all();
    const requestByKey = new Map(requestedRows.map((row) => [`${row.repository_id}:${row.pull_request_number}`, row]));
    type Candidate = { readonly rank: number; readonly headSha: string; readonly kind: "job" | "waiting" | "completed"; readonly id: string };
    const candidateByKey = new Map<string, Candidate>();
    const consider = (key: string, candidate: Candidate): void => {
      const existing = candidateByKey.get(key);
      if (existing === undefined || candidate.rank < existing.rank) candidateByKey.set(key, candidate);
    };
    for (const job of rawJobs) {
      const request = requestByKey.get(`${job.repositoryId}:${job.pullRequestNumber}`);
      if (request && job.headSha?.toLowerCase() === request.head_sha.toLowerCase()) consider(`${job.repositoryId}:${job.pullRequestNumber}`, { rank: job.state === "RUNNING" ? 1 : 2, headSha: job.headSha, kind: "job", id: job.id });
    }
    for (const job of rawInactive) {
      const request = requestByKey.get(`${job.repositoryId}:${job.pullRequestNumber}`);
      if (request && job.headSha?.toLowerCase() === request.head_sha.toLowerCase()) consider(`${job.repositoryId}:${job.pullRequestNumber}`, { rank: 4, headSha: job.headSha, kind: "job", id: job.id });
    }
    for (const waiting of rawWaitingForCi) {
      const request = requestByKey.get(`${waiting.repositoryId}:${waiting.pullRequestNumber}`);
      if (request && waiting.headSha.toLowerCase() === request.head_sha.toLowerCase()) consider(`${waiting.repositoryId}:${waiting.pullRequestNumber}`, { rank: 3, headSha: waiting.headSha, kind: "waiting", id: `waiting:${waiting.repositoryId}:${waiting.pullRequestNumber}:${waiting.headSha}` });
    }
    for (const completed of rawCompletedReviews) {
      const request = requestByKey.get(`${completed.repositoryId}:${completed.pullRequestNumber}`);
      const requestIsNewer = request?.requested_at !== null && request?.requested_at !== undefined && Date.parse(request.requested_at) > Date.parse(completed.submittedAt);
      if (request && !requestIsNewer && completed.headSha.toLowerCase() === request.head_sha.toLowerCase()) consider(`${completed.repositoryId}:${completed.pullRequestNumber}`, { rank: 5, headSha: completed.headSha, kind: "completed", id: `completed:${completed.repositoryId}:${completed.pullRequestNumber}:${completed.headSha}` });
    }
    const keep = (kind: Candidate["kind"], id: string, repositoryId: string, pullRequestNumber: number): boolean => {
      const request = requestByKey.get(`${repositoryId}:${pullRequestNumber}`);
      if (!request) return true;
      const candidate = candidateByKey.get(`${repositoryId}:${pullRequestNumber}`);
      return candidate?.kind === kind && candidate.id === id;
    };
    const jobs = rawJobs.concat(rawInactive).filter((job) => keep("job", job.id, job.repositoryId, job.pullRequestNumber));
    const waitingForCi = rawWaitingForCi.filter((waiting) => keep("waiting", `waiting:${waiting.repositoryId}:${waiting.pullRequestNumber}:${waiting.headSha}`, waiting.repositoryId, waiting.pullRequestNumber));
    const completedReviews = rawCompletedReviews.filter((completed) => keep("completed", `completed:${completed.repositoryId}:${completed.pullRequestNumber}:${completed.headSha}`, completed.repositoryId, completed.pullRequestNumber));
    const requested = requestedRows.filter((row) => !candidateByKey.has(`${row.repository_id}:${row.pull_request_number}`)).map((row): import("./repository-types.js").DashboardRequestedReview => ({
      repositoryId: row.repository_id,
      pullRequestNumber: row.pull_request_number,
      pullRequestUrl: `https://${row.github_host ?? "github.com"}/${row.owner}/${row.name}/pull/${row.pull_request_number}`,
      headSha: row.head_sha,
      ...(row.requested_at === null ? {} : { requestedAt: row.requested_at }),
      source: row.source,
    }));
    return { jobs, waitingForCi, completedReviews, requested, queueDepth: this.queuedReviewDepth(), concurrency: { target, active } };
  }

  /** Read-only authority for the dashboard retry control. */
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
      publication_committed_at: string | null;
    }, [string]>("SELECT id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, priority, error, publication_committed_at FROM review_jobs WHERE id = ? AND state = 'FAILED'").get(jobId);
    if (row === null || row === undefined) return undefined;
    return {
      id: row.id,
      repositoryId: row.repository_id,
      pullRequestNumber: row.pull_request_number,
      headSha: row.head_sha,
      baseSha: row.base_sha,
      reviewConfigId: row.review_config_id,
      priority: row.priority,
      ...(row.error === null ? {} : { error: row.error }),
      publicationCommittedAt: row.publication_committed_at !== null,
    };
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
      publication_committed_at: string | null;
    }, [number]>("SELECT id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, priority, error, publication_committed_at FROM review_jobs WHERE state = 'FAILED' AND publication_committed_at IS NULL AND error LIKE '%bounded controller generation restart budget%' ORDER BY finished_at, rowid LIMIT ?").all(limit);
    return rows.filter((row) => isLegacyControllerGenerationBudgetError(row.error ?? undefined)).map((row) => ({
      id: row.id,
      repositoryId: row.repository_id,
      pullRequestNumber: row.pull_request_number,
      headSha: row.head_sha,
      baseSha: row.base_sha,
      reviewConfigId: row.review_config_id,
      priority: row.priority,
      ...(row.error === null ? {} : { error: row.error }),
      publicationCommittedAt: row.publication_committed_at !== null,
    }));
  }

  /** Requeues only a currently failed, uncommitted job; claims remain queue-owned. */
  retryFailedReviewJob(jobId: string, ciSnapshotId: string, priority: number, baseSha?: string): RetryReviewOutcome {
    if (!Number.isSafeInteger(priority) || priority < -100 || priority > 100) throw new TypeError("review priority must be an integer between -100 and 100");
    return this.database.transaction(() => {
      const current = this.database.sqlite.query<{ state: JobState; publication_committed_at: string | null }, [string]>("SELECT state, publication_committed_at FROM review_jobs WHERE id = ?").get(jobId);
      if (current === null || current === undefined) return "not_found";
      if (current.state !== "FAILED") return "terminal";
      if (current.publication_committed_at !== null) return "blocked_publication_committed";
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
      if (current.publication_committed_at === null) return "conflict";
      const timestamp = now();
      const updated = this.database.sqlite.query("UPDATE review_jobs SET state = 'COMPLETED', finished_at = ?, error = NULL, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE id = ? AND state = 'FAILED' AND publication_committed_at IS NOT NULL")
        .run(timestamp, jobId);
      if (updated.changes !== 1) return "not_found";
      this.database.sqlite.query("UPDATE review_runs SET state = 'COMPLETED', finished_at = ?, error = NULL WHERE job_id = ? AND state = 'FAILED'").run(timestamp, jobId);
      const detail = canonicalizeJson({ headSha: current.head_sha, jobId, publicationCommitted: true });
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
    return this.database.transaction(() => {
      const existing = this.database.sqlite.query<{
        state: JobState;
      }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(jobId);
      if (!existing) return { outcome: "not_found" };
      if (existing.state !== "QUEUED" && existing.state !== "RUNNING") return { outcome: "terminal" };
      const timestamp = now();
      const updated = this.database.sqlite.query("UPDATE review_jobs SET state = 'CANCELLED', finished_at = ?, error = ?, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE id = ? AND state IN ('QUEUED', 'RUNNING') AND publication_committed_at IS NULL")
        .run(timestamp, cancellation, jobId);
      if (updated.changes !== 1) return { outcome: "terminal" };
      this.database.sqlite.query("UPDATE review_runs SET state = 'CANCELLED', finished_at = ?, error = ? WHERE job_id = ? AND state = 'RUNNING'")
        .run(timestamp, cancellation, jobId);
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

  recordCiSnapshot(repositoryId: string, pullRequestNumber: number, headSha: string, status: CiStatus, sourceUrl?: string, running = false): string {
    const id = randomUUID();
    this.database.sqlite.query("INSERT INTO ci_snapshots (id, repository_id, pull_request_number, head_sha, status, observed_at, source_url, running) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(id, repositoryId, pullRequestNumber, headSha, status, now(), sourceUrl ?? null, running ? 1 : 0);
    return id;
  }
  recordCompletedReviewSnapshot(snapshot: CompletedReviewObservation | CompletedReviewSnapshot): string {
    if (!Number.isSafeInteger(snapshot.pullRequestNumber) || snapshot.pullRequestNumber < 1) throw new TypeError("completed review pull request number must be a positive safe integer");
    if (!/^[0-9a-f]{40}$/i.test(snapshot.headSha)) throw new TypeError("completed review head SHA must be a 40-character Git commit ID");
    if (snapshot.status === "RESOLVED" && snapshot.reviewState === undefined) throw new TypeError("resolved completed review requires a review state");
    if (snapshot.status === "MERGED" && (snapshot.reviewState !== "CHANGES_REQUESTED" || snapshot.submittedAt === undefined)) throw new TypeError("merged completed review requires CHANGES_REQUESTED review state and submitted time");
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
        WHERE current.observed_at >= ? AND NOT EXISTS (
          SELECT 1 FROM completed_review_snapshots AS newer
          WHERE newer.repository_id = current.repository_id AND newer.pull_request_number = current.pull_request_number
            AND newer.rowid > current.rowid
        ) ORDER BY current.rowid DESC`).all(new Date(Date.now() - maxAgeMs).toISOString())
      : this.database.sqlite.query<{
        repository_id: string; pull_request_number: number; head_sha: string; status: "RESOLVED" | "STALE" | "MERGED"; review_state: CompletedReviewState | null; stale_reason: string | null; submitted_at: string | null; observed_at: string;
      }, []>(`SELECT current.repository_id, current.pull_request_number, current.head_sha, current.status, current.review_state, current.stale_reason, current.submitted_at, current.observed_at
        FROM completed_review_snapshots AS current
        WHERE NOT EXISTS (
          SELECT 1 FROM completed_review_snapshots AS newer
          WHERE newer.repository_id = current.repository_id AND newer.pull_request_number = current.pull_request_number
            AND newer.rowid > current.rowid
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
      "SELECT repository_id, pull_request_number, head_sha FROM review_jobs WHERE repository_id = ? AND (state = 'COMPLETED' OR state = 'FAILED' OR (state = 'CANCELLED' AND error IN ('cancelled_by_dashboard', 'cancelled_by_chat'))) ORDER BY finished_at DESC, rowid DESC LIMIT 100",
    ).all(repositoryId).map((row) => ({ repositoryId: row.repository_id, pullRequestNumber: row.pull_request_number, headSha: row.head_sha }));
  }
  recordCiAndEnqueue(repositoryId: string, pullRequestNumber: number, headSha: string, status: CiStatus, sourceUrl?: string, identity?: ReviewIdentity, running = false, force = false, priority = 0): ReviewJob | null {
    return this.database.transaction(() => {
      const snapshotId = this.recordCiSnapshot(repositoryId, pullRequestNumber, headSha, status, sourceUrl, running);
      const repository = this.getEnabledRepository(repositoryId);
      if (!repository) return null;
      if (running) {
        const timestamp = now();
        this.database.sqlite.query("UPDATE review_runs SET state = 'FAILED', finished_at = ?, error = 'CI is running for this head' WHERE state = 'RUNNING' AND job_id IN (SELECT id FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND state = 'RUNNING' AND publication_committed_at IS NULL)")
          .run(timestamp, repositoryId, pullRequestNumber, headSha);
        this.database.sqlite.query("UPDATE review_jobs SET state = 'CANCELLED', finished_at = ?, error = 'CI is running for this head', heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND state IN ('QUEUED', 'RUNNING') AND publication_committed_at IS NULL")
          .run(timestamp, repositoryId, pullRequestNumber, headSha);
        return null;
      }
      if (status !== "PASSED" && requiresPassedCi(repository)) {
        const timestamp = now();
        this.database.sqlite.query("UPDATE review_runs SET state = 'FAILED', finished_at = ?, error = 'CI is no longer passed for this head' WHERE state = 'RUNNING' AND job_id IN (SELECT id FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND state = 'RUNNING' AND publication_committed_at IS NULL)")
          .run(timestamp, repositoryId, pullRequestNumber, headSha);
        this.database.sqlite.query("UPDATE review_jobs SET state = 'CANCELLED', finished_at = ?, error = 'CI is no longer passed for this head', heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND state IN ('QUEUED', 'RUNNING') AND publication_committed_at IS NULL")
          .run(timestamp, repositoryId, pullRequestNumber, headSha);
        return null;
      }
      if (!identity || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(identity.baseSha) ||
        !/^[0-9a-f]{64}$/i.test(identity.reviewConfigId)) {
        throw new TypeError("current base SHA and review policy identity are required");
      }
      return this.enqueueReviewForPassedHead(repositoryId, pullRequestNumber, headSha, identity, snapshotId, force, priority);
    });
  }

  /** Returns each PR's latest exact-head observation that can still affect a review. */
  listPendingCiObservations(): readonly PendingCiObservation[] {
    const rows = this.database.sqlite.query<{
      repository_id: string;
      pull_request_number: number;
      head_sha: string;
      review_request_at: string | null;
    }, []>("SELECT current.repository_id, current.pull_request_number, current.head_sha, CASE WHEN requests.requested_at IS NULL THEN requests.observed_at ELSE requests.requested_at END AS review_request_at FROM ci_snapshots AS current LEFT JOIN review_requests AS requests ON requests.repository_id = current.repository_id AND requests.pull_request_number = current.pull_request_number AND requests.head_sha = current.head_sha AND requests.cleared_at IS NULL WHERE NOT EXISTS (SELECT 1 FROM ci_snapshots AS newer WHERE newer.repository_id = current.repository_id AND newer.pull_request_number = current.pull_request_number AND newer.rowid > current.rowid) AND (current.status IN ('PENDING', 'FAILED') OR (current.status = 'PASSED' AND EXISTS (SELECT 1 FROM review_jobs AS jobs WHERE jobs.repository_id = current.repository_id AND jobs.pull_request_number = current.pull_request_number AND jobs.head_sha = current.head_sha AND jobs.state IN ('QUEUED', 'RUNNING', 'COMPLETED')))) ORDER BY current.rowid").all();
    return rows.map((row) => ({
      repositoryId: row.repository_id,
      pullRequestNumber: row.pull_request_number,
      headSha: row.head_sha,
      ...(row.review_request_at === null ? {} : { reviewRequestAt: row.review_request_at }),
    }));
  }
  getCompletedReviewDetail(repositoryId: string, pullRequestNumber: number, headSha: string): JsonValue | undefined {
    const row = this.database.sqlite.query<{ detail_json: string }, [string, number, string]>(
      "SELECT runs.detail_json FROM review_runs AS runs JOIN review_jobs AS jobs ON jobs.id = runs.job_id WHERE jobs.repository_id = ? AND jobs.pull_request_number = ? AND jobs.head_sha = ? AND runs.state = 'COMPLETED' AND runs.detail_json IS NOT NULL ORDER BY runs.attempt DESC LIMIT 1",
    ).get(repositoryId, pullRequestNumber, headSha);
    return row === null || row === undefined ? undefined : JSON.parse(row.detail_json) as JsonValue;
  }
  getReviewIdentity(repositoryId: string, pullRequestNumber: number, headSha: string): ReviewIdentity | undefined {
    const row = this.database.sqlite.query<{ base_sha: string; review_config_id: string }, [string, number, string]>(
      "SELECT base_sha, review_config_id FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? ORDER BY requested_at DESC LIMIT 1",
    ).get(repositoryId, pullRequestNumber, headSha);
    return row === null || row === undefined ? undefined : { baseSha: row.base_sha, reviewConfigId: row.review_config_id };
  }
  /** Explicitly re-evaluates a completed review after a policy-relevant review event. */
  requeueCompletedReviewForExactHead(repositoryId: string, pullRequestNumber: number, headSha: string): ReviewJob | null {
    return this.database.transaction(() => {
      const repository = this.getEnabledRepository(repositoryId);
      if (!repository) return null;
      const current = this.database.sqlite.query<{ id: string; head_sha: string; status: CiStatus; running: number }, [string, number]>(
        "SELECT id, head_sha, status, running FROM ci_snapshots WHERE repository_id = ? AND pull_request_number = ? ORDER BY rowid DESC LIMIT 1",
      ).get(repositoryId, pullRequestNumber);
      if (!current || current.head_sha !== headSha || current.running === 1 || (requiresPassedCi(repository) && current.status !== "PASSED")) return null;
      const completed = this.database.sqlite.query<JobRow, [string, number, string]>(
        "SELECT id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, priority, requested_at FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND state = 'COMPLETED' ORDER BY finished_at DESC LIMIT 1",
      ).get(repositoryId, pullRequestNumber, headSha);
      if (!completed) return null;
      const requestedAt = now();
      const result = this.database.sqlite.query("UPDATE review_jobs SET state = 'QUEUED', requested_at = ?, started_at = NULL, finished_at = NULL, error = NULL, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL, ci_snapshot_id = ? WHERE id = ? AND state = 'COMPLETED'")
        .run(requestedAt, current.id, completed.id);
      return result.changes === 1 ? { ...mapJob(completed), state: "QUEUED", requestedAt } : null;
    });
  }
  enqueueReviewForPassedHead(repositoryId: string, pullRequestNumber: number, headSha: string, identity?: ReviewIdentity, snapshotId?: string, force = false, priority = 0): ReviewJob | null {
    if (!identity?.baseSha || !identity.reviewConfigId) throw new TypeError("current base SHA and review policy identity are required");
    if (!Number.isSafeInteger(priority) || priority < -100 || priority > 100) throw new TypeError("review priority must be an integer between -100 and 100");
    return this.database.transaction(() => {
      const repository = this.getEnabledRepository(repositoryId);
      if (!repository) return null;
      const current = this.database.sqlite.query<{ id: string; head_sha: string; status: CiStatus; running: number }, [string, number]>(
        "SELECT id, head_sha, status, running FROM ci_snapshots WHERE repository_id = ? AND pull_request_number = ? ORDER BY rowid DESC LIMIT 1",
      ).get(repositoryId, pullRequestNumber);
      if (!current || current.head_sha !== headSha || current.running === 1 || (requiresPassedCi(repository) && current.status !== "PASSED")) return null;
      const existing = this.database.sqlite.query<JobRow, [string, number, string, string, string]>(
        "SELECT id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, priority, requested_at FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND base_sha = ? AND review_config_id = ?",
      ).get(repositoryId, pullRequestNumber, headSha, identity.baseSha, identity.reviewConfigId);
      if (existing !== null && existing !== undefined && existing.state === "RUNNING") return mapJob(existing);
      if (existing?.state === "FAILED" && !force) return mapJob(existing);
      if (existing?.state === "CANCELLED") {
        const cancellation = this.database.sqlite.query<{ error: string | null }, [string]>("SELECT error FROM review_jobs WHERE id = ?").get(existing.id)?.error;
        if (cancellation === "cancelled_by_dashboard" || cancellation === "cancelled_by_chat") return mapJob(existing);
      }
      if (existing?.state === "COMPLETED") {
        const rerun = this.database.sqlite.query<{ found: number }, [string, number, string, string]>("SELECT EXISTS(SELECT 1 FROM ci_snapshots AS snapshots WHERE snapshots.repository_id = ?1 AND snapshots.pull_request_number = ?2 AND snapshots.head_sha = ?3 AND snapshots.status != 'PASSED' AND snapshots.rowid > (SELECT authorization.rowid FROM review_jobs AS jobs JOIN ci_snapshots AS authorization ON authorization.id = jobs.ci_snapshot_id WHERE jobs.id = ?4)) AS found")
          .get(repositoryId, pullRequestNumber, headSha, existing.id);
        if (rerun?.found !== 1 && !force) return mapJob(existing);
      }
      if (existing) {
        const requestedAt = now();
        this.database.sqlite.query("UPDATE review_jobs SET state = 'QUEUED', priority = ?, requested_at = ?, started_at = NULL, finished_at = NULL, error = NULL, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL, publication_committed_at = NULL, ci_snapshot_id = ? WHERE id = ?")
          .run(priority, requestedAt, snapshotId ?? current.id, existing.id);
        return { ...mapJob(existing), state: "QUEUED", priority, requestedAt };
      }
      this.database.sqlite.query("UPDATE review_jobs SET state = 'CANCELLED', finished_at = ?, error = 'Superseded by a newer review identity' WHERE repository_id = ? AND pull_request_number = ? AND state = 'QUEUED' AND (head_sha != ? OR base_sha != ? OR review_config_id != ?)")
        .run(now(), repositoryId, pullRequestNumber, headSha, identity.baseSha, identity.reviewConfigId);
      const job: ReviewJob = { id: randomUUID(), repositoryId, pullRequestNumber, headSha, baseSha: identity.baseSha, reviewConfigId: identity.reviewConfigId, state: "QUEUED", priority, requestedAt: now() };
      this.database.sqlite.query("INSERT INTO review_jobs (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, ci_snapshot_id, state, priority, requested_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(job.id, job.repositoryId, job.pullRequestNumber, job.headSha, job.baseSha, job.reviewConfigId, snapshotId ?? current.id, job.state, job.priority, job.requestedAt);
      return job;
    });
  }

  claimNextReviewJob(leaseMs = DEFAULT_LEASE_MS): ReviewJob | null {
    return this.database.transaction(() => {
      const durableTarget = this.getDashboardConcurrencyTarget();
      if (durableTarget !== undefined) {
        const active = this.database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM review_jobs WHERE state = 'RUNNING'").get()?.count ?? 0;
        if (active >= durableTarget) return null;
      }
      const job = this.database.sqlite.query<JobRow, []>("SELECT review_jobs.id, review_jobs.repository_id, review_jobs.pull_request_number, review_jobs.head_sha, review_jobs.base_sha, review_jobs.review_config_id, review_jobs.state, review_jobs.priority, review_jobs.requested_at FROM review_jobs JOIN repositories ON repositories.id = review_jobs.repository_id JOIN ci_snapshots AS authorization ON authorization.id = review_jobs.ci_snapshot_id WHERE review_jobs.state = 'QUEUED' AND repositories.enabled = 1 AND (repositories.review_config_id IS NULL OR review_jobs.review_config_id = repositories.review_config_id) AND authorization.running = 0 AND (repositories.require_passed_ci = 0 OR authorization.status = 'PASSED') AND NOT EXISTS (SELECT 1 FROM ci_snapshots AS newer WHERE newer.repository_id = authorization.repository_id AND newer.pull_request_number = authorization.pull_request_number AND newer.rowid > authorization.rowid) ORDER BY review_jobs.priority DESC, review_jobs.requested_at, review_jobs.rowid, review_jobs.id LIMIT 1").get();
      if (!job) return null;
      const startedAt = now();
      const claimToken = randomUUID();
      const result = this.database.sqlite.query("UPDATE review_jobs SET state = 'RUNNING', started_at = ?, heartbeat_at = ?, lease_expires_at = ?, claim_token = ? WHERE id = ? AND state = 'QUEUED'")
        .run(startedAt, startedAt, leaseExpiry(leaseMs), claimToken, job.id);
      if (result.changes !== 1) return null;
      this.database.sqlite.query("INSERT INTO review_runs (id, job_id, attempt, state, started_at) VALUES (?, ?, ?, 'RUNNING', ?)")
        .run(claimToken, job.id, this.nextAttempt(job.id), startedAt);
      return { ...mapJob(job), state: "RUNNING", claimToken };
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


  completeReviewJob(jobId: string, claimToken: string, verdict: Verdict, detail: JsonValue): void {
    this.finishReviewJob(jobId, claimToken, "COMPLETED", verdict, canonicalizeJson(detail), null);
  }

  cancelReviewJob(jobId: string, claimToken: string, reason: string): void {
    this.finishReviewJob(jobId, claimToken, "CANCELLED", null, null, terminalError(reason));
  }

  failReviewJob(jobId: string, claimToken: string, error: string): void {
    this.finishReviewJob(jobId, claimToken, "FAILED", null, null, error);
  }
  /** Requeues a failed execution while attempts remain; otherwise records terminal failure. */
  retryReviewJob(jobId: string, claimToken: string, error: string, maxAttempts = 3): boolean {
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
        const updated = this.database.sqlite.query("UPDATE review_jobs SET state = 'FAILED', finished_at = ?, error = ?, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE id = ? AND state = 'RUNNING' AND claim_token = ? AND lease_expires_at > ?")
          .run(timestamp, failure, jobId, claimToken, timestamp);
        if (updated.changes !== 1) throw new Error(`Review job ${jobId} cannot transition to FAILED`);
        this.database.sqlite.query("UPDATE review_runs SET state = 'FAILED', finished_at = ?, error = ? WHERE id = ? AND job_id = ? AND state = 'RUNNING'")
          .run(timestamp, failure, claimToken, jobId);
        const payload = { repositoryId: job.repository_id, pullRequestNumber: job.pull_request_number, headSha: job.head_sha, attempt: run.attempt, error: failure };
        this.database.sqlite.query("INSERT INTO audit_log (id, repository_id, event_type, subject, detail_json, created_at, reconciliation_key) VALUES (?, ?, 'review.failed', ?, ?, ?, ?) ON CONFLICT DO NOTHING")
          .run(randomUUID(), job.repository_id, `${job.pull_request_number}:${job.head_sha}`, canonicalizeJson(payload), timestamp, `review.failed:${jobId}:${run.attempt}`);
        this.database.sqlite.query("INSERT INTO outbox (id, topic, payload_json, state, available_at, created_at) VALUES (?, 'review.failed', ?, 'PENDING', ?, ?)")
          .run(randomUUID(), canonicalizeJson(payload), timestamp, timestamp);
        return false;
      }
      const committed = this.hasCommittedPublication(jobId);
      if (committed) {
        const updated = this.database.sqlite.query("UPDATE review_jobs SET state = 'FAILED', finished_at = ?, error = ?, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE id = ? AND state = 'RUNNING' AND claim_token = ? AND lease_expires_at > ?")
          .run(timestamp, failure, jobId, claimToken, timestamp);
        if (updated.changes !== 1) throw new Error(`Review job ${jobId} cannot retain committed publication failure`);
        this.database.sqlite.query("UPDATE review_runs SET state = 'FAILED', finished_at = ?, error = ? WHERE id = ? AND job_id = ? AND state = 'RUNNING'")
          .run(timestamp, failure, claimToken, jobId);
        return false;
      }
      const updated = this.database.sqlite.query("UPDATE review_jobs SET state = 'QUEUED', started_at = NULL, finished_at = NULL, error = ?, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE id = ? AND state = 'RUNNING' AND claim_token = ? AND lease_expires_at > ?")
        .run(failure, jobId, claimToken, timestamp);
      if (updated.changes !== 1) throw new Error(`Review job ${jobId} cannot be retried`);
      this.database.sqlite.query("UPDATE review_runs SET state = 'FAILED', finished_at = ?, error = ? WHERE id = ? AND job_id = ? AND state = 'RUNNING'")
        .run(timestamp, failure, claimToken, jobId);
      return true;
    });
  }

  protected finishReviewJob(jobId: string, claimToken: string, state: "COMPLETED" | "FAILED" | "CANCELLED", verdict: Verdict | null, detailJson: string | null, error: string | null): void {
    this.database.transaction(() => {
      const timestamp = now();
      const updated = this.database.sqlite.query("UPDATE review_jobs SET state = ?, finished_at = ?, error = ?, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE id = ? AND state = 'RUNNING' AND claim_token = ? AND lease_expires_at > ?")
        .run(state, timestamp, error, jobId, claimToken, timestamp);
      if (updated.changes !== 1) throw new Error(`Review job ${jobId} cannot transition to ${state}`);
      const run = this.database.sqlite.query<{ id: string }, [string, string]>("SELECT id FROM review_runs WHERE id = ? AND job_id = ? AND state = 'RUNNING'").get(claimToken, jobId);
      if (!run) throw new Error(`Review job ${jobId} has no running attempt`);
      this.database.sqlite.query("UPDATE review_runs SET state = ?, finished_at = ?, verdict = ?, detail_json = ?, error = ? WHERE id = ?")
        .run(state, timestamp, verdict, detailJson, error, run.id);
    });
  }
  protected nextAttempt(jobId: string): number {
    const row = this.database.sqlite.query<{ next_attempt: number }, [string]>("SELECT COALESCE(MAX(attempt), 0) + 1 AS next_attempt FROM review_runs WHERE job_id = ?").get(jobId);
    return row?.next_attempt ?? 1;
  }
}
