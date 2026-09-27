import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ParangDatabase } from "../src/storage/database.js";
import {
  custodyIndexesSql,
  custodyTableSql,
  custodyTriggerSql,
  migrations,
  SCHEMA_VERSION,
} from "../src/storage/schema.js";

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
      legacy
        .query("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)")
        .run(migration.version, timestamp);
    }
    legacy
      .query(
        "INSERT INTO repositories (id, provider, external_id, owner, name, default_branch, enabled, require_passed_ci, created_at, updated_at) VALUES (?, 'github', ?, 'acme', 'v37', 'main', 1, 1, ?, ?)",
      )
      .run(repositoryId, "acme/v37", timestamp, timestamp);
    const insertJob = (id: string, state: "QUEUED" | "RUNNING", requestedAt: string, jobBaseSha: string): void => {
      legacy
        .query(
          "INSERT INTO review_jobs (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, requested_at, started_at, claim_token, heartbeat_at, lease_expires_at) VALUES (?, ?, 7, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .run(
          id,
          repositoryId,
          headSha,
          jobBaseSha,
          reviewConfigId,
          state,
          requestedAt,
          state === "RUNNING" ? requestedAt : null,
          state === "RUNNING" ? `${id}-claim` : null,
          state === "RUNNING" ? requestedAt : null,
          state === "RUNNING" ? "2999-01-01T00:00:00.000Z" : null,
        );
    };
    insertJob("live-old", "RUNNING", "2026-08-21T00:00:00.000Z", baseSha);
    insertJob("live-new", "QUEUED", "2026-08-21T00:01:00.000Z", "c".repeat(40));
    legacy
      .query(
        "INSERT INTO review_runs (id, job_id, attempt, state, started_at) VALUES ('old-run', 'live-old', 1, 'RUNNING', ?)",
      )
      .run(timestamp);
    legacy
      .query(
        "INSERT INTO review_sessions (id, repository_id, pull_request_number, head_sha, base_sha, preset_id, generation, task_id, job_id, state, created_at, updated_at) VALUES ('old-session', ?, 7, ?, ?, ?, 1, 'old-task', 'live-old', 'SYNTHESIZING', ?, ?)",
      )
      .run(repositoryId, headSha, baseSha, reviewConfigId, timestamp, timestamp);
    legacy
      .query(
        "INSERT INTO review_lane_allocations (id, session_id, generation, lane, attempt, max_attempts, state, created_at, updated_at, protocol_session_nonce, protocol_lane_nonce, snapshot_digest) VALUES ('old-lane', 'old-session', 1, 'A1', 1, 2, 'RUNNING', ?, ?, 'old-session-nonce', 'old-lane-nonce', ?)",
      )
      .run(timestamp, timestamp, "d".repeat(64));
    legacy.close();

    const migrated = new ParangDatabase(path);
    const oldJob = migrated.sqlite
      .query<
        { state: string; error: string | null; completion_code: string | null; claim_token: string | null },
        [string]
      >("SELECT state, error, completion_code, claim_token FROM review_jobs WHERE id = ?")
      .get("live-old");
    expect(oldJob).toEqual({
      state: "CANCELLED",
      error: "superseded_live_job",
      completion_code: "head_changed",
      claim_token: null,
    });
    expect(
      migrated.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_runs WHERE id = ?").get("old-run"),
    ).toEqual({ state: "CANCELLED" });
    expect(
      migrated.sqlite
        .query<{ state: string; cancellation_reason: string | null }, [string]>(
          "SELECT state, cancellation_reason FROM review_sessions WHERE id = ?",
        )
        .get("old-session"),
    ).toEqual({ state: "CANCELLED", cancellation_reason: "superseded_live_job" });
    expect(
      migrated.sqlite
        .query<{ state: string; error: string | null }, [string]>(
          "SELECT state, error FROM review_lane_allocations WHERE id = ?",
        )
        .get("old-lane"),
    ).toEqual({ state: "CANCELLED", error: "superseded_live_job" });
    expect(
      migrated.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get("live-new"),
    ).toEqual({ state: "CANCELLED" });
    expect(
      migrated.sqlite
        .query<{ event_type: string; detail_json: string }, [string]>(
          "SELECT event_type, detail_json FROM audit_log WHERE subject = ?",
        )
        .get("live-old"),
    ).toMatchObject({ event_type: "review.live_constraint" });

    migrated.sqlite
      .query(
        "INSERT INTO review_jobs (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, requested_at, finished_at) VALUES ('terminal-old', ?, 7, ?, ?, ?, 'FAILED', ?, ?)",
      )
      .run(repositoryId, headSha, "d".repeat(40), reviewConfigId, timestamp, timestamp);
    expect(
      migrated.sqlite
        .query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?")
        .get("terminal-old"),
    ).toEqual({ state: "FAILED" });
    expect(() =>
      migrated.sqlite
        .query(
          "INSERT INTO review_jobs (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, requested_at) VALUES ('live-rejected', ?, 7, ?, ?, ?, 'QUEUED', ?)",
        )
        .run(repositoryId, headSha, "e".repeat(40), reviewConfigId, timestamp),
    ).not.toThrow();
    expect(
      migrated.sqlite
        .query<{ name: string }, []>(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'review_jobs_one_live_per_pull_request'",
        )
        .get(),
    ).toEqual({ name: "review_jobs_one_live_per_pull_request" });
    migrated.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

for (const target of [undefined, 1, 32, 64]) {
  test(`v77 preserves v76 dashboard target ${target ?? "absence"} and live review state`, async () => {
    const root = await mkdtemp(join(tmpdir(), "parang-v77-dashboard-migration-"));
    const path = join(root, "parang.sqlite");
    try {
      const legacy = new Database(path, { create: true, strict: true });
      let settingsBefore: unknown[];
      let jobsBefore: unknown[];
      let runsBefore: unknown[];
      let migrationsBefore: unknown[];
      try {
        // Build the historical fixture atomically instead of fsyncing every
        // statement in all 76 migrations; the actual v77 upgrade runs on reopen.
        legacy.exec("PRAGMA journal_mode = WAL; BEGIN IMMEDIATE;");
        legacy.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);");
        for (const migration of migrations.filter((candidate) => candidate.version <= 76)) {
          if (migration.version === 72) legacy.exec("PRAGMA legacy_alter_table = ON");
          legacy.exec(migration.sql);
          if (migration.version === 72) legacy.exec("PRAGMA legacy_alter_table = OFF");
          legacy
            .query("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)")
            .run(migration.version, timestamp);
        }
        if (target !== undefined) {
          legacy
            .query("INSERT INTO dashboard_settings (id, max_concurrent_reviews, updated_at) VALUES (1, ?, ?)")
            .run(target, timestamp);
        }
        legacy
          .query(
            "INSERT INTO repositories (id, provider, external_id, owner, name, default_branch, enabled, require_passed_ci, created_at, updated_at) VALUES ('v77-repo', 'github', 'acme/v77', 'acme', 'v77', 'main', 1, 1, ?, ?)",
          )
          .run(timestamp, timestamp);
        for (const [index, state] of ["QUEUED", "RUNNING"].entries()) {
          const running = state === "RUNNING";
          legacy
            .query(
              "INSERT INTO review_jobs (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, priority, requested_at, started_at, claim_token, heartbeat_at, lease_expires_at, observed_description_digest, projection_digest, evidence_epoch) VALUES (?, 'v77-repo', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .run(
              `v77-${state}`,
              index + 7,
              headSha,
              baseSha,
              reviewConfigId,
              state,
              running ? 0 : 100,
              timestamp,
              running ? timestamp : null,
              running ? "v77-running-claim" : null,
              running ? timestamp : null,
              running ? "2999-01-01T00:00:00.000Z" : null,
              "d".repeat(64),
              "e".repeat(64),
              "f".repeat(64),
            );
        }
        legacy
          .query(
            "INSERT INTO review_runs (id, job_id, attempt, state, started_at, evidence_epoch) VALUES ('v77-running-claim', 'v77-RUNNING', 1, 'RUNNING', ?, ?)",
          )
          .run(timestamp, "f".repeat(64));
        settingsBefore = legacy.query("SELECT * FROM dashboard_settings").all();
        jobsBefore = legacy.query("SELECT * FROM review_jobs ORDER BY id").all();
        runsBefore = legacy.query("SELECT * FROM review_runs ORDER BY id").all();
        migrationsBefore = legacy.query("SELECT * FROM schema_migrations ORDER BY version").all();
        expect(() => legacy.exec("INSERT OR REPLACE INTO dashboard_settings VALUES (1, 0, 'invalid')")).toThrow();
        legacy.exec("COMMIT");
      } finally {
        legacy.close();
      }

      const migrated = new ParangDatabase(path);
      try {
        expect(migrated.sqlite.query("SELECT * FROM dashboard_settings").all()).toEqual(settingsBefore);
        expect(migrated.sqlite.query("SELECT * FROM review_jobs ORDER BY id").all()).toEqual(jobsBefore);
        expect(migrated.sqlite.query("SELECT * FROM review_runs ORDER BY id").all()).toEqual(runsBefore);
        expect(
          migrated.sqlite.query("SELECT * FROM schema_migrations WHERE version <= 76 ORDER BY version").all(),
        ).toEqual(migrationsBefore);
        expect(migrated.sqlite.query("SELECT MAX(version) AS version FROM schema_migrations").get()).toEqual({
          version: SCHEMA_VERSION,
        });
        migrated.sqlite
          .query(
            "INSERT INTO dashboard_settings (id, max_concurrent_reviews, updated_at) VALUES (1, 0, ?) ON CONFLICT(id) DO UPDATE SET max_concurrent_reviews = 0",
          )
          .run(timestamp);
        expect(migrated.sqlite.query("SELECT * FROM dashboard_settings").all()).toEqual([
          { id: 1, max_concurrent_reviews: 0, updated_at: timestamp },
        ]);
        expect(() => migrated.sqlite.exec("UPDATE dashboard_settings SET max_concurrent_reviews = -1")).toThrow();
        expect(() => migrated.sqlite.exec("UPDATE dashboard_settings SET id = 2")).toThrow();
        expect(migrated.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
      } finally {
        migrated.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
}

async function withLineageDatabase(
  name: string,
  lineage: "quality" | "custody",
  operation: (path: string, original: Database) => void,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), `parang-${name}-`));
  const path = join(root, "parang.sqlite");
  try {
    const original = new Database(path, { create: true, strict: true });
    try {
      original.exec("PRAGMA foreign_keys = OFF; BEGIN IMMEDIATE;");
      original.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
      for (const migration of migrations.filter(({ version }) => version <= (lineage === "quality" ? 81 : 77))) {
        if (migration.version === 72 || migration.version === 80) original.exec("PRAGMA legacy_alter_table = ON");
        original.exec(migration.sql);
        if (migration.version === 72 || migration.version === 80) original.exec("PRAGMA legacy_alter_table = OFF");
        original.query("INSERT INTO schema_migrations VALUES (?, ?)").run(migration.version, timestamp);
      }
      if (lineage === "custody") {
        // The final shape from origin/main 78-82, including its recorded history.
        original.exec(`${custodyTableSql}\n${custodyIndexesSql}\n${custodyTriggerSql}`);
        for (let version = 78; version <= 82; version++) {
          original.query("INSERT INTO schema_migrations VALUES (?, ?)").run(version, timestamp);
        }
      }
      original
        .query(
          "INSERT INTO repositories (id, provider, external_id, owner, name, default_branch, enabled, require_passed_ci, created_at, updated_at) VALUES (?, 'github', 'acme/lineage', 'acme', 'lineage', 'main', 1, 1, ?, ?)",
        )
        .run(repositoryId, timestamp, timestamp);
      original
        .query(
          "INSERT INTO review_jobs (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, requested_at) VALUES ('lineage-job', ?, 13, ?, ?, ?, 'FAILED', ?)",
        )
        .run(repositoryId, headSha, baseSha, reviewConfigId, timestamp);
      if (lineage === "custody") {
        original
          .query(
            "INSERT INTO controller_worktree_custody_v1 (workspace_root, checkout_name, job_id, repository_id, pull_request_number, head_sha, base_sha, state, created_at, updated_at, marker_digest, claim_token) VALUES ('/tmp/lineage', 'checkout', 'lineage-job', ?, 13, ?, ?, 'RECLAIMED', ?, ?, 'marker', 'claim')",
          )
          .run(repositoryId, headSha, baseSha, timestamp, timestamp);
      } else {
        original
          .query(
            "INSERT INTO review_quality_runs (run_id, mode, status, started_at, deadline_at, snapshot_digest, basis_digest) VALUES ('quality-history', 'baseline', 'RUNNING', 1000, 3601000, ?, ?)",
          )
          .run(reviewConfigId, reviewConfigId);
      }
      original.exec("COMMIT");
      original.exec("PRAGMA foreign_keys = ON");
      operation(path, original);
    } finally {
      original.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

for (const lineage of ["quality", "custody"] as const) {
  test(`${lineage} populated history converges to 83 without losing custody or quality gates`, async () => {
    await withLineageDatabase(`${lineage}-83`, lineage, (path, original) => {
      const before = original.query("SELECT * FROM schema_migrations ORDER BY version").all();
      const jobs = original.query("SELECT * FROM review_jobs").all();
      const repositories = original.query("SELECT * FROM repositories").all();
      const custody = lineage === "custody" ? original.query("SELECT * FROM controller_worktree_custody_v1").all() : [];
      const migrated = new ParangDatabase(path);
      try {
        expect(
          migrated.sqlite
            .query("SELECT * FROM schema_migrations WHERE version <= ? ORDER BY version")
            .all(lineage === "quality" ? 81 : 82),
        ).toEqual(before);
        expect(migrated.sqlite.query("SELECT MAX(version) AS version FROM schema_migrations").get()).toEqual({
          version: 83,
        });
        expect(migrated.sqlite.query("SELECT * FROM repositories").all()).toEqual(repositories);
        expect(migrated.sqlite.query("SELECT * FROM review_jobs").all()).toEqual(jobs);
        expect(migrated.sqlite.query("SELECT * FROM controller_worktree_custody_v1").all()).toEqual(custody);
        expect(migrated.sqlite.query("SELECT id, lineage FROM schema_quality_lineage_v82").all()).toEqual([
          { id: 1, lineage: "quality_78_81" },
        ]);
        expect(migrated.sqlite.query("SELECT origin, source_version FROM schema_conversion_origin_v83").all()).toEqual([
          {
            origin: lineage === "quality" ? "quality_first" : "custody_first",
            source_version: lineage === "quality" ? 81 : 82,
          },
        ]);
        expect(() =>
          migrated.sqlite.exec("UPDATE schema_conversion_origin_v83 SET origin = 'quality_first'"),
        ).toThrow();
        expect(() => migrated.sqlite.exec("DELETE FROM schema_conversion_origin_v83")).toThrow();
        expect(() => migrated.sqlite.exec("UPDATE schema_quality_lineage_v82 SET created_at = 'changed'")).toThrow();
        if (lineage === "quality") {
          migrated.sqlite
            .query(
              "INSERT INTO controller_worktree_custody_v1 (workspace_root, checkout_name, job_id, repository_id, pull_request_number, head_sha, base_sha, state, created_at, updated_at) VALUES ('/tmp/lineage', 'checkout', 'lineage-job', ?, 13, ?, ?, 'RECLAIMED', ?, ?)",
            )
            .run(repositoryId, headSha, baseSha, timestamp, timestamp);
        }
        expect(() =>
          migrated.sqlite.exec(
            "UPDATE controller_worktree_custody_v1 SET state = 'RESERVED' WHERE state = 'RECLAIMED'",
          ),
        ).toThrow();
        expect(
          migrated.sqlite
            .query("SELECT name FROM sqlite_master WHERE name = 'action_reservations_quality_require_source'")
            .get(),
        ).toEqual({ name: "action_reservations_quality_require_source" });
        if (lineage === "quality")
          expect(migrated.sqlite.query("SELECT run_id FROM review_quality_runs").all()).toEqual([
            { run_id: "quality-history" },
          ]);
        expect(migrated.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
        expect(migrated.sqlite.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
      } finally {
        migrated.close();
      }
      const reopened = new ParangDatabase(path);
      reopened.close();
    });
  });
}

test("version 82 with a mixed topology is rejected before writing migration 83", async () => {
  await withLineageDatabase("mixed-82", "custody", (path, original) => {
    original.exec("CREATE TABLE review_quality_runs (run_id TEXT PRIMARY KEY)");
    const before = original.query("SELECT * FROM schema_migrations ORDER BY version").all();
    expect(() => new ParangDatabase(path)).toThrow("Unsupported mixed custody/quality schema topology");
    expect(original.query("SELECT * FROM schema_migrations ORDER BY version").all()).toEqual(before);
    expect(original.query("SELECT * FROM controller_worktree_custody_v1").all()).toHaveLength(1);
  });
});

test("version 82 with an unknown custody shape is rejected without changing history", async () => {
  await withLineageDatabase("unknown-82", "custody", (path, original) => {
    original.exec("DROP TRIGGER controller_worktree_custody_v1_reclaimed_immutable");
    const before = original.query("SELECT * FROM schema_migrations ORDER BY version").all();
    expect(() => new ParangDatabase(path)).toThrow("Unsupported custody schema topology");
    expect(original.query("SELECT * FROM schema_migrations ORDER BY version").all()).toEqual(before);
    expect(original.query("SELECT * FROM controller_worktree_custody_v1").all()).toHaveLength(1);
  });
});

test("version 81 without its sealed publication gate is rejected before lineage migration", async () => {
  await withLineageDatabase("quality-gate-missing", "quality", (path, original) => {
    original.exec("DROP TRIGGER action_reservations_quality_require_source");
    const before = original.query("SELECT * FROM schema_migrations ORDER BY version").all();
    expect(() => new ParangDatabase(path)).toThrow("Unsupported quality schema topology");
    expect(original.query("SELECT * FROM schema_migrations ORDER BY version").all()).toEqual(before);
    expect(original.query("SELECT name FROM sqlite_master WHERE name = 'schema_quality_lineage_v82'").get()).toBeNull();
  });
});

function insertUnsealedAction(database: Database, state: "PENDING" | "POST_FENCED"): void {
  const digest = "d".repeat(64);
  const actionKey = `pub.v2:review:APPROVED:${digest}`;
  database
    .query(`INSERT INTO review_agent_trees_v2
    (id, authority_digest, repository_id, pull_request_number, head_sha, base_sha, preset_id,
     review_config_id, snapshot_digest, state, created_at, updated_at)
    VALUES ('legacy-tree', ?, ?, 13, ?, ?, 'legacy-preset', ?, ?, 'ADMITTED', ?, ?)`)
    .run(digest, repositoryId, headSha, baseSha, reviewConfigId, digest, timestamp, timestamp);
  database
    .query(`INSERT INTO review_publication_intents
    (id, identity_version, identity_digest, channel, repository_id, pull_request_number, head_sha, base_sha,
     verdict, evidence_epoch, review_config_id, policy_digest, observed_description_digest, projection_digest,
     description_snapshot_key, action_key, marker, body, body_digest, source_tree_id,
     source_snapshot_digest, accepted_synthesis_digest, state, created_at, updated_at)
    VALUES ('unsealed-intent', 2, ?, 'review', ?, 13, ?, ?, 'APPROVED', ?, ?, ?, ?, ?,
      'description-key', ?, ?, 'Unsealed review', ?, 'legacy-tree', ?, ?, 'ACTIVE', ?, ?)`)
    .run(
      digest,
      repositoryId,
      headSha,
      baseSha,
      digest,
      reviewConfigId,
      digest,
      digest,
      digest,
      actionKey,
      `<!-- parang:pub.v2:${digest} -->`,
      digest,
      digest,
      digest,
      timestamp,
      timestamp,
    );
  database
    .query(`INSERT INTO action_reservations
    (id, publication_intent_id, identity_digest, repository_id, pull_request_number, head_sha,
     action_key, state, publication_target, created_at, updated_at)
    VALUES ('unsealed-action', 'unsealed-intent', ?, ?, 13, ?, ?, ?, ?, ?, ?)`)
    .run(
      digest,
      repositoryId,
      headSha,
      actionKey,
      state,
      state === "POST_FENCED" ? "formal_review" : null,
      timestamp,
      timestamp,
    );
}

test("quality81 rejects tree-backed review publication before lineage conversion", async () => {
  await withLineageDatabase("quality-tree-rejection", "quality", (_path, original) => {
    expect(() => insertUnsealedAction(original, "PENDING")).toThrow("Tree publication authority is obsolete");
    expect(original.query("SELECT id FROM review_publication_intents WHERE id = 'unsealed-intent'").get()).toBeNull();
    expect(original.query("SELECT id FROM action_reservations WHERE id = 'unsealed-action'").get()).toBeNull();
  });
});

test("custody82 refuses inherited unsealed live publication without changing history", async () => {
  await withLineageDatabase("custody-unsealed", "custody", (path, original) => {
    insertUnsealedAction(original, "PENDING");
    const before = original.query("SELECT * FROM schema_migrations ORDER BY version").all();
    expect(() => new ParangDatabase(path)).toThrow("Unsealed live review publication action");
    expect(original.query("SELECT * FROM schema_migrations ORDER BY version").all()).toEqual(before);
    expect(original.query("SELECT state FROM action_reservations WHERE id = 'unsealed-action'").get()).toEqual({
      state: "PENDING",
    });
  });
});

for (const lineage of ["quality", "custody"] as const) {
  test(`${lineage} version83 denies source-less review action insertion and advancement`, async () => {
    await withLineageDatabase(`${lineage}-action-gates`, lineage, (path) => {
      const migrated = new ParangDatabase(path);
      try {
        const digest = "e".repeat(64);
        const actionKey = `pub.v2:review:APPROVED:${digest}`;
        migrated.sqlite
          .query(`INSERT INTO review_publication_intents
          (id, identity_version, identity_digest, channel, repository_id, pull_request_number, head_sha,
           base_sha, verdict, evidence_epoch, review_config_id, policy_digest, observed_description_digest,
           projection_digest, description_snapshot_key, action_key, marker, body, body_digest, state, created_at, updated_at)
          VALUES ('unsealed-v83', 2, ?, 'review', ?, 13, ?, ?, 'APPROVED', ?, ?, ?, ?, ?,
            'description-key', ?, ?, 'Review text', ?, 'ACTIVE', ?, ?)`)
          .run(
            digest,
            repositoryId,
            headSha,
            baseSha,
            digest,
            reviewConfigId,
            digest,
            digest,
            digest,
            actionKey,
            `<!-- parang:pub.v2:${digest} -->`,
            digest,
            timestamp,
            timestamp,
          );
        const insert = migrated.sqlite.query(`INSERT INTO action_reservations
          (id, publication_intent_id, identity_digest, repository_id, pull_request_number,
           head_sha, action_key, state, publication_target, created_at, updated_at)
          VALUES ('unsealed-v83-action', 'unsealed-v83', ?, ?, 13, ?, ?, ?, ?, ?, ?)`);
        for (const state of ["RESERVED", "POST_FENCED", "AMBIGUOUS", "RECONCILING", "CONFIRMED", "ABSENT"]) {
          const target = state === "RESERVED" ? null : "formal_review";
          expect(() =>
            insert.run(digest, repositoryId, headSha, actionKey, state, target, timestamp, timestamp),
          ).toThrow("Publication requires sealed quality source");
        }
        insert.run(digest, repositoryId, headSha, actionKey, "PENDING", null, timestamp, timestamp);
        for (const state of ["RESERVED", "POST_FENCED", "AMBIGUOUS", "RECONCILING", "CONFIRMED", "ABSENT"]) {
          const target = state === "RESERVED" ? null : "formal_review";
          expect(() =>
            migrated.sqlite
              .query(
                "UPDATE action_reservations SET state = ?, publication_target = ? WHERE id = 'unsealed-v83-action'",
              )
              .run(state, target),
          ).toThrow("Publication requires sealed quality source");
          expect(
            migrated.sqlite
              .query("SELECT state, publication_target FROM action_reservations WHERE id = 'unsealed-v83-action'")
              .get(),
          ).toEqual({ state: "PENDING", publication_target: null });
        }
        expect(() =>
          migrated.sqlite.exec(
            "UPDATE action_reservations SET state = 'AMBIGUOUS', publication_target = 'formal_review' WHERE id = 'unsealed-v83-action'; UPDATE action_reservations SET state = 'CONFIRMED' WHERE id = 'unsealed-v83-action'",
          ),
        ).toThrow("Publication requires sealed quality source");
      } finally {
        migrated.close();
      }
    });
  });
}

for (const lineage of ["quality", "custody"] as const) {
  test(`${lineage} rejects broken foreign keys before migration`, async () => {
    await withLineageDatabase(`${lineage}-broken-fk`, lineage, (path, original) => {
      original.exec("PRAGMA foreign_keys = OFF");
      original.exec(
        "INSERT INTO review_runs (id, job_id, attempt, state, started_at) VALUES ('orphan-run', 'absent-job', 1, 'FAILED', '2026-08-21')",
      );
      const before = original.query("SELECT * FROM schema_migrations ORDER BY version").all();
      expect(() => new ParangDatabase(path)).toThrow("foreign-key or integrity checks");
      expect(original.query("SELECT * FROM schema_migrations ORDER BY version").all()).toEqual(before);
    });
  });
}

test("quality 81 rolls back both migration markers when version 83 fails", async () => {
  await withLineageDatabase("atomic-83", "quality", (path, original) => {
    original.exec("CREATE TABLE schema_conversion_origin_v83 (unexpected TEXT)");
    const before = original.query("SELECT * FROM schema_migrations ORDER BY version").all();
    expect(() => new ParangDatabase(path)).toThrow();
    expect(original.query("SELECT * FROM schema_migrations ORDER BY version").all()).toEqual(before);
    expect(original.query("SELECT name FROM sqlite_master WHERE name = 'schema_quality_lineage_v82'").get()).toBeNull();
  });
});

test("quality 81 rejects inert same-name authority gate and missing authority index", async () => {
  await withLineageDatabase("inert-gate", "quality", (path, original) => {
    original.exec(
      "DROP TRIGGER review_quality_secret_omissions_initial; CREATE TRIGGER review_quality_secret_omissions_initial BEFORE INSERT ON review_quality_secret_omissions BEGIN SELECT 1; END",
    );
    expect(() => new ParangDatabase(path)).toThrow("Unsupported quality schema topology");
  });
  await withLineageDatabase("missing-index", "quality", (path, original) => {
    original.exec("DROP INDEX review_quality_production_admissions_job");
    expect(() => new ParangDatabase(path)).toThrow("Unsupported quality schema topology");
  });
});

test("quality 81 refuses failed SQLite integrity preflight without stamping version 82", async () => {
  await withLineageDatabase("broken-integrity", "quality", (path, original) => {
    original.exec("PRAGMA ignore_check_constraints = ON");
    original.exec("UPDATE review_quality_runs SET mode = 'invalid' WHERE run_id = 'quality-history'");
    original.exec("PRAGMA ignore_check_constraints = OFF");
    const before = original.query("SELECT * FROM schema_migrations ORDER BY version").all();
    expect(() => new ParangDatabase(path)).toThrow("foreign-key or integrity checks");
    expect(original.query("SELECT * FROM schema_migrations ORDER BY version").all()).toEqual(before);
  });
});

test("version83 refuses reopening with inert advanced-action gate", async () => {
  await withLineageDatabase("inert-v83-action-gate", "custody", (path) => {
    const migrated = new ParangDatabase(path);
    migrated.sqlite.exec(`DROP TRIGGER action_reservations_v83_quality_state;
      CREATE TRIGGER action_reservations_v83_quality_state BEFORE UPDATE OF state ON action_reservations
      BEGIN SELECT 1; END`);
    migrated.close();
    expect(() => new ParangDatabase(path)).toThrow("Unsupported schema conversion origin receipt");
  });
});

test("fresh schema installs both lineages at version 83", () => {
  const database = new ParangDatabase(":memory:");
  try {
    expect(database.sqlite.query("SELECT MAX(version) AS version FROM schema_migrations").get()).toEqual({
      version: 83,
    });
    expect(database.sqlite.query("SELECT lineage FROM schema_quality_lineage_v82").get()).toEqual({
      lineage: "quality_78_81",
    });
    expect(
      database.sqlite
        .query("SELECT name FROM sqlite_master WHERE name = 'controller_worktree_custody_v1_reclaimed_immutable'")
        .get(),
    ).toEqual({ name: "controller_worktree_custody_v1_reclaimed_immutable" });
    expect(database.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
  } finally {
    database.close();
  }
});
