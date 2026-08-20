import { randomUUID } from "node:crypto";
import { canonicalizeJson, type JsonValue } from "../contracts/canonical.js";
import { DEFAULT_LEASE_MS, leaseExpiry, now } from "./lease.js";
import { RepositoryLifecycle } from "./repository-lifecycle.js";
import type { CiStatus, JobState, PendingCiObservation, ReviewIdentity, ReviewJob, Verdict } from "./repository-types.js";
import { requiresPassedCi } from "../config/types.js";
type JobRow = { id: string; repository_id: string; pull_request_number: number; head_sha: string; base_sha: string; review_config_id: string; state: JobState; requested_at: string };
const mapJob = (row: JobRow): ReviewJob => ({ id: row.id, repositoryId: row.repository_id, pullRequestNumber: row.pull_request_number, headSha: row.head_sha, baseSha: row.base_sha, reviewConfigId: row.review_config_id, state: row.state, requestedAt: row.requested_at });
const TERMINAL_ERROR_LIMIT = 2_000;
function terminalError(error: string): string {
  const sanitized = error.replace(/[\u0000-\u001F\u007F]/g, " ").trim().slice(0, TERMINAL_ERROR_LIMIT);
  return sanitized || "Unknown review execution failure";
}

export type ReviewHeartbeatOutcome = "renewed" | "revoked" | "expired";

export class RepositoryWork extends RepositoryLifecycle {
  queuedReviewDepth(): number {
    const row = this.database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM review_jobs WHERE state = 'QUEUED'").get();
    return row?.count ?? 0;
  }

  recordCiSnapshot(repositoryId: string, pullRequestNumber: number, headSha: string, status: CiStatus, sourceUrl?: string): string {
    const id = randomUUID();
    this.database.sqlite.query("INSERT INTO ci_snapshots (id, repository_id, pull_request_number, head_sha, status, observed_at, source_url) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(id, repositoryId, pullRequestNumber, headSha, status, now(), sourceUrl ?? null);
    return id;
  }
  recordCiAndEnqueue(repositoryId: string, pullRequestNumber: number, headSha: string, status: CiStatus, sourceUrl?: string, identity?: ReviewIdentity, running = false, force = false): ReviewJob | null {
    return this.database.transaction(() => {
      const snapshotId = this.recordCiSnapshot(repositoryId, pullRequestNumber, headSha, status, sourceUrl);
      const repository = this.getEnabledRepository(repositoryId);
      if (!repository) return null;
      if (running) {
        const timestamp = now();
        this.database.sqlite.query("UPDATE review_runs SET state = 'FAILED', finished_at = ?, error = 'CI is running for this head' WHERE state = 'RUNNING' AND job_id IN (SELECT id FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND state = 'RUNNING')")
          .run(timestamp, repositoryId, pullRequestNumber, headSha);
        this.database.sqlite.query("UPDATE review_jobs SET state = 'CANCELLED', finished_at = ?, error = 'CI is running for this head', heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND state IN ('QUEUED', 'RUNNING')")
          .run(timestamp, repositoryId, pullRequestNumber, headSha);
        return null;
      }
      if (status !== "PASSED" && requiresPassedCi(repository)) {
        const timestamp = now();
        this.database.sqlite.query("UPDATE review_runs SET state = 'FAILED', finished_at = ?, error = 'CI is no longer passed for this head' WHERE state = 'RUNNING' AND job_id IN (SELECT id FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND state = 'RUNNING')")
          .run(timestamp, repositoryId, pullRequestNumber, headSha);
        this.database.sqlite.query("UPDATE review_jobs SET state = 'CANCELLED', finished_at = ?, error = 'CI is no longer passed for this head', heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND state IN ('QUEUED', 'RUNNING')")
          .run(timestamp, repositoryId, pullRequestNumber, headSha);
        return null;
      }
      if (!identity || !/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(identity.baseSha) ||
        !/^[0-9a-f]{64}$/i.test(identity.reviewConfigId)) {
        throw new TypeError("current base SHA and review policy identity are required");
      }
      return this.enqueueReviewForPassedHead(repositoryId, pullRequestNumber, headSha, identity, snapshotId, force);
    });
  }

  /** Returns each PR's latest exact-head observation that can still affect a review. */
  listPendingCiObservations(): readonly PendingCiObservation[] {
    const rows = this.database.sqlite.query<{
      repository_id: string;
      pull_request_number: number;
      head_sha: string;
    }, []>("SELECT current.repository_id, current.pull_request_number, current.head_sha FROM ci_snapshots AS current WHERE NOT EXISTS (SELECT 1 FROM ci_snapshots AS newer WHERE newer.repository_id = current.repository_id AND newer.pull_request_number = current.pull_request_number AND newer.rowid > current.rowid) AND (current.status IN ('PENDING', 'FAILED') OR (current.status = 'PASSED' AND EXISTS (SELECT 1 FROM review_jobs AS jobs WHERE jobs.repository_id = current.repository_id AND jobs.pull_request_number = current.pull_request_number AND jobs.head_sha = current.head_sha AND jobs.state IN ('QUEUED', 'RUNNING', 'COMPLETED')))) ORDER BY current.rowid").all();
    return rows.map((row) => ({
      repositoryId: row.repository_id,
      pullRequestNumber: row.pull_request_number,
      headSha: row.head_sha,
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
      const current = this.database.sqlite.query<{ id: string; head_sha: string; status: CiStatus }, [string, number]>(
        "SELECT id, head_sha, status FROM ci_snapshots WHERE repository_id = ? AND pull_request_number = ? ORDER BY rowid DESC LIMIT 1",
      ).get(repositoryId, pullRequestNumber);
      if (!current || current.head_sha !== headSha || (requiresPassedCi(repository) && current.status !== "PASSED")) return null;
      const completed = this.database.sqlite.query<JobRow, [string, number, string]>(
        "SELECT id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, requested_at FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND state = 'COMPLETED' ORDER BY finished_at DESC LIMIT 1",
      ).get(repositoryId, pullRequestNumber, headSha);
      if (!completed) return null;
      const requestedAt = now();
      const result = this.database.sqlite.query("UPDATE review_jobs SET state = 'QUEUED', requested_at = ?, started_at = NULL, finished_at = NULL, error = NULL, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL, ci_snapshot_id = ? WHERE id = ? AND state = 'COMPLETED'")
        .run(requestedAt, current.id, completed.id);
      return result.changes === 1 ? { ...mapJob(completed), state: "QUEUED", requestedAt } : null;
    });
  }
  enqueueReviewForPassedHead(repositoryId: string, pullRequestNumber: number, headSha: string, identity?: ReviewIdentity, snapshotId?: string, force = false): ReviewJob | null {
    if (!identity?.baseSha || !identity.reviewConfigId) throw new TypeError("current base SHA and review policy identity are required");
    return this.database.transaction(() => {
      const repository = this.getEnabledRepository(repositoryId);
      if (!repository) return null;
      const current = this.database.sqlite.query<{ id: string; head_sha: string; status: CiStatus }, [string, number]>(
        "SELECT id, head_sha, status FROM ci_snapshots WHERE repository_id = ? AND pull_request_number = ? ORDER BY rowid DESC LIMIT 1",
      ).get(repositoryId, pullRequestNumber);
      if (!current || current.head_sha !== headSha || (requiresPassedCi(repository) && current.status !== "PASSED")) return null;
      const existing = this.database.sqlite.query<JobRow, [string, number, string, string, string]>(
        "SELECT id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, requested_at FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? AND base_sha = ? AND review_config_id = ?",
      ).get(repositoryId, pullRequestNumber, headSha, identity.baseSha, identity.reviewConfigId);
      if (existing !== null && existing !== undefined && existing.state === "RUNNING") return mapJob(existing);
      if (existing?.state === "FAILED" && !force) return mapJob(existing);
      if (existing?.state === "COMPLETED") {
        const rerun = this.database.sqlite.query<{ found: number }, [string, number, string, string]>("SELECT EXISTS(SELECT 1 FROM ci_snapshots AS snapshots WHERE snapshots.repository_id = ?1 AND snapshots.pull_request_number = ?2 AND snapshots.head_sha = ?3 AND snapshots.status != 'PASSED' AND snapshots.rowid > (SELECT authorization.rowid FROM review_jobs AS jobs JOIN ci_snapshots AS authorization ON authorization.id = jobs.ci_snapshot_id WHERE jobs.id = ?4)) AS found")
          .get(repositoryId, pullRequestNumber, headSha, existing.id);
        if (rerun?.found !== 1 && !force) return mapJob(existing);
      }
      if (existing) {
        const requestedAt = now();
        this.database.sqlite.query("UPDATE review_jobs SET state = 'QUEUED', requested_at = ?, started_at = NULL, finished_at = NULL, error = NULL, heartbeat_at = NULL, lease_expires_at = NULL, claim_token = NULL, ci_snapshot_id = ? WHERE id = ?")
          .run(requestedAt, snapshotId ?? current.id, existing.id);
        return { ...mapJob(existing), state: "QUEUED", requestedAt };
      }
      this.database.sqlite.query("UPDATE review_jobs SET state = 'CANCELLED', finished_at = ?, error = 'Superseded by a newer review identity' WHERE repository_id = ? AND pull_request_number = ? AND state = 'QUEUED' AND (head_sha != ? OR base_sha != ? OR review_config_id != ?)")
        .run(now(), repositoryId, pullRequestNumber, headSha, identity.baseSha, identity.reviewConfigId);
      const job: ReviewJob = { id: randomUUID(), repositoryId, pullRequestNumber, headSha, baseSha: identity.baseSha, reviewConfigId: identity.reviewConfigId, state: "QUEUED", requestedAt: now() };
      this.database.sqlite.query("INSERT INTO review_jobs (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, ci_snapshot_id, state, requested_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(job.id, job.repositoryId, job.pullRequestNumber, job.headSha, job.baseSha, job.reviewConfigId, snapshotId ?? current.id, job.state, job.requestedAt);
      return job;
    });
  }

  claimNextReviewJob(leaseMs = DEFAULT_LEASE_MS): ReviewJob | null {
    return this.database.transaction(() => {
      const job = this.database.sqlite.query<JobRow, []>("SELECT review_jobs.id, review_jobs.repository_id, review_jobs.pull_request_number, review_jobs.head_sha, review_jobs.base_sha, review_jobs.review_config_id, review_jobs.state, review_jobs.requested_at FROM review_jobs JOIN repositories ON repositories.id = review_jobs.repository_id JOIN ci_snapshots AS authorization ON authorization.id = review_jobs.ci_snapshot_id WHERE review_jobs.state = 'QUEUED' AND repositories.enabled = 1 AND (repositories.review_config_id IS NULL OR review_jobs.review_config_id = repositories.review_config_id) AND (repositories.require_passed_ci = 0 OR authorization.status = 'PASSED') AND NOT EXISTS (SELECT 1 FROM ci_snapshots AS newer WHERE newer.repository_id = authorization.repository_id AND newer.pull_request_number = authorization.pull_request_number AND newer.rowid > authorization.rowid) ORDER BY review_jobs.requested_at, review_jobs.id LIMIT 1").get();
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
