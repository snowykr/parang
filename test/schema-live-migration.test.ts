import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ParangDatabase } from "../src/storage/database.js";
import { migrations } from "../src/storage/schema.js";

const repositoryId = "v37-repo";
const headSha = "a".repeat(40);
const baseSha = "b".repeat(40);
const reviewConfigId = "c".repeat(64);
const timestamp = "2026-08-21T00:00:00.000Z";

 test("v37 reconciles duplicate live jobs with linked controller state before indexing PR liveness", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-v37-live-migration-"));
  const path = join(root, "parang.sqlite");
  try {
    const legacy = new Database(path, { create: true, strict: true });
    legacy.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);");
    for (const migration of migrations.filter((candidate) => candidate.version < 37)) {
      legacy.exec(migration.sql);
      legacy.query("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)").run(migration.version, timestamp);
    }
    legacy.query("INSERT INTO repositories (id, provider, external_id, owner, name, default_branch, enabled, require_passed_ci, created_at, updated_at) VALUES (?, 'github', ?, 'acme', 'v37', 'main', 1, 1, ?, ?)")
      .run(repositoryId, "acme/v37", timestamp, timestamp);
    const insertJob = (id: string, state: "QUEUED" | "RUNNING", requestedAt: string, jobBaseSha: string): void => {
      legacy.query("INSERT INTO review_jobs (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, requested_at, started_at, claim_token, heartbeat_at, lease_expires_at) VALUES (?, ?, 7, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(id, repositoryId, headSha, jobBaseSha, reviewConfigId, state, requestedAt, state === "RUNNING" ? requestedAt : null, state === "RUNNING" ? `${id}-claim` : null, state === "RUNNING" ? requestedAt : null, state === "RUNNING" ? "2999-01-01T00:00:00.000Z" : null);
    };
    insertJob("live-old", "RUNNING", "2026-08-21T00:00:00.000Z", baseSha);
    insertJob("live-new", "QUEUED", "2026-08-21T00:01:00.000Z", "c".repeat(40));
    legacy.query("INSERT INTO review_runs (id, job_id, attempt, state, started_at) VALUES ('old-run', 'live-old', 1, 'RUNNING', ?)").run(timestamp);
    legacy.query("INSERT INTO review_sessions (id, repository_id, pull_request_number, head_sha, base_sha, preset_id, generation, task_id, job_id, state, created_at, updated_at) VALUES ('old-session', ?, 7, ?, ?, ?, 1, 'old-task', 'live-old', 'SYNTHESIZING', ?, ?)")
      .run(repositoryId, headSha, baseSha, reviewConfigId, timestamp, timestamp);
    legacy.query("INSERT INTO review_lane_allocations (id, session_id, generation, lane, attempt, max_attempts, state, created_at, updated_at, protocol_session_nonce, protocol_lane_nonce, snapshot_digest) VALUES ('old-lane', 'old-session', 1, 'A1', 1, 2, 'RUNNING', ?, ?, 'old-session-nonce', 'old-lane-nonce', ?)")
      .run(timestamp, timestamp, "d".repeat(64));
    legacy.close();

    const migrated = new ParangDatabase(path);
    const oldJob = migrated.sqlite.query<{ state: string; error: string | null; completion_code: string | null; claim_token: string | null }, [string]>("SELECT state, error, completion_code, claim_token FROM review_jobs WHERE id = ?").get("live-old");
    expect(oldJob).toEqual({ state: "CANCELLED", error: "superseded_live_job", completion_code: "head_changed", claim_token: null });
    expect(migrated.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_runs WHERE id = ?").get("old-run")).toEqual({ state: "CANCELLED" });
    expect(migrated.sqlite.query<{ state: string; cancellation_reason: string | null }, [string]>("SELECT state, cancellation_reason FROM review_sessions WHERE id = ?").get("old-session")).toEqual({ state: "CANCELLED", cancellation_reason: "superseded_live_job" });
    expect(migrated.sqlite.query<{ state: string; error: string | null }, [string]>("SELECT state, error FROM review_lane_allocations WHERE id = ?").get("old-lane")).toEqual({ state: "CANCELLED", error: "superseded_live_job" });
    expect(migrated.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get("live-new")).toEqual({ state: "CANCELLED" });
    expect(migrated.sqlite.query<{ event_type: string; detail_json: string }, [string]>("SELECT event_type, detail_json FROM audit_log WHERE subject = ?").get("live-old")).toMatchObject({ event_type: "review.live_constraint" });

    migrated.sqlite.query("INSERT INTO review_jobs (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, requested_at, finished_at) VALUES ('terminal-old', ?, 7, ?, ?, ?, 'FAILED', ?, ?)")
      .run(repositoryId, headSha, "d".repeat(40), reviewConfigId, timestamp, timestamp);
    expect(migrated.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get("terminal-old")).toEqual({ state: "FAILED" });
    expect(() => migrated.sqlite.query("INSERT INTO review_jobs (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, requested_at) VALUES ('live-rejected', ?, 7, ?, ?, ?, 'QUEUED', ?)").run(repositoryId, headSha, "e".repeat(40), reviewConfigId, timestamp)).not.toThrow();
    expect(migrated.sqlite.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'review_jobs_one_live_per_pull_request'").get()).toEqual({ name: "review_jobs_one_live_per_pull_request" });
    migrated.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
