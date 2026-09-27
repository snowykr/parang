import { Database } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { chmod, link, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backupSqlite, restoreSqlite } from "../src/storage/backup.js";
import { ParangDatabase } from "../src/storage/database.js";
import { ReviewQualityStore } from "../src/storage/review-quality-store.js";
import { Repositories } from "../src/storage/repositories.js";
import type { ReviewAnalysisCompletion } from "../src/runtime/review-analysis-process.js";

const sentinel = `PRIVATE_QUALITY_EXPORT_SENTINEL_${"sensitive-analysis-".repeat(2_000)}`;
const hour = 3_600_000;
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "quality-backup-private-"));
  await chmod(directory, 0o700);
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const db = new ParangDatabase(join(directory, "source.sqlite"));
  cleanup.push(() => db.close());
  const at = Date.now() - 10_000;
  const started = at - 1_000;
  const deadline = started + hour;
  const purgeAfter = at + 30 * 24 * hour;
  const runId = randomUUID();
  const runningId = randomUUID();
  const d = "a".repeat(64);
  const head = "b".repeat(40);
  const base = "c".repeat(40);
  const intent = "intent-quality";
  const actionKey = `pub.v2:review:APPROVED:${d}`;
  db.transaction(() => {
    db.sqlite
      .query(`INSERT INTO repositories (id, provider, external_id, owner, name, default_branch, created_at, updated_at)
      VALUES ('repo', 'github', '901', 'fixture', 'repo', 'main', ?, ?)`)
      .run(new Date(at).toISOString(), new Date(at).toISOString());
    for (const id of [runId, runningId]) {
      db.sqlite
        .query(`INSERT INTO review_jobs (id, repository_id, pull_request_number, head_sha, base_sha,
        review_config_id, state, requested_at, error, completion_code) VALUES (?, 'repo', ?, ?, ?, 'config',
        'FAILED', ?, ?, 'publication_pending')`)
        .run(
          `job-${id}`,
          id === runId ? 1 : 2,
          head,
          base,
          new Date(started).toISOString(),
          id === runId ? sentinel : "unrelated later job diagnostic",
        );
      db.sqlite
        .query(`INSERT INTO review_runs (id, job_id, attempt, state, started_at, verdict, detail_json,
        error, outcome_kind, outcome_code, phase, evidence_epoch) VALUES (?, ?, 1, 'FAILED', ?, 'APPROVED',
        ?, ?, 'runtime_failure', 'native_failure', 'analysis', ?)`)
        .run(
          `claim-${id}`,
          `job-${id}`,
          new Date(started).toISOString(),
          JSON.stringify({ private: sentinel }),
          sentinel,
          d,
        );
      db.sqlite
        .query(`INSERT INTO review_quality_runs (run_id, mode, status, started_at, deadline_at, snapshot_json,
        snapshot_digest, root_agent_id, root_session_id, basis_digest, record_count, record_bytes, current_attempt_id,
        reason, usage_json, production_admission_digest) VALUES (?, 'improved', 'RUNNING', ?, ?, ?, ?, ?, ?, ?, 1, 2, 'attempt-1', ?, ?, ?)`)
        .run(
          id,
          started,
          deadline,
          JSON.stringify({ private: sentinel }),
          d,
          sentinel,
          sentinel,
          d,
          sentinel,
          JSON.stringify({ private: sentinel }),
          d,
        );
      db.sqlite
        .query(`INSERT INTO review_quality_production_admissions (quality_run_id, job_id, job_claim_token,
        evidence_epoch, snapshot_digest, admission_digest, admission_json, admitted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(
          id,
          `job-${id}`,
          `claim-${id}`,
          d,
          d,
          d,
          JSON.stringify({
            publicationTarget: "formal_review",
            admittedViewerLogin: "fixture-viewer",
            private: sentinel,
          }),
          started,
        );
      db.sqlite
        .query(`INSERT INTO review_quality_records (run_id, sequence, agent_id, session_id, tool_call_id,
        task_depth, kind, payload_json, native_lineage_json, digest, bytes, quality_id, quality_json)
        VALUES (?, 1, 'main', 'session', 'call', 0, 'final', ?, ?, ?, 2, NULL, ?)`)
        .run(
          id,
          JSON.stringify({ private: sentinel }),
          JSON.stringify({ private: sentinel }),
          d,
          JSON.stringify({ private: sentinel }),
        );
      db.sqlite
        .query(`INSERT INTO review_quality_attempts (run_id, attempt_id, revision_id, kind, state, issued_at,
        basis_sequence, permit_json, final_sequence, receipt_json, errors_json) VALUES (?, 'attempt-1', 'revision-1',
        'initial', 'provisional', ?, 0, ?, 1, ?, ?)`)
        .run(
          id,
          started,
          JSON.stringify({ private: sentinel }),
          JSON.stringify({ private: sentinel }),
          JSON.stringify({ private: sentinel }),
        );
    }
    db.sqlite
      .query(`INSERT INTO review_runs (id, job_id, attempt, state, started_at, detail_json, error)
      VALUES ('unrelated-newer-run', ?, 2, 'FAILED', ?, ?, 'keep unrelated error')`)
      .run(`job-${runningId}`, new Date(at).toISOString(), JSON.stringify({ unrelated: "keep unrelated run detail" }));
    db.sqlite
      .query(`INSERT INTO review_quality_results (run_id, attempt_id, sealed_at, final_json, native_completion_json,
      body, body_digest, displayed_finding_ids_json, source_candidate_ids_json, digest)
      VALUES (?, 'attempt-1', ?, ?, ?, ?, ?, '[]', '[]', ?)`)
      .run(runId, at, JSON.stringify({ private: sentinel }), JSON.stringify({ private: sentinel }), sentinel, d, d);
    db.sqlite
      .query(
        `UPDATE review_quality_runs SET status = 'SEALED_NO_POST', terminal_at = ?, purge_after = ?, result_digest = ? WHERE run_id = ?`,
      )
      .run(at, purgeAfter, d, runId);
    db.sqlite.query(`UPDATE review_quality_attempts SET state = 'sealed' WHERE run_id = ?`).run(runId);
    db.sqlite
      .query(`INSERT INTO review_publication_intents (id, identity_version, identity_digest, channel, repository_id,
      pull_request_number, head_sha, base_sha, verdict, evidence_epoch, review_config_id, policy_digest,
      observed_description_digest, projection_digest, description_snapshot_key, action_key, marker, body, body_digest,
      state, created_at, updated_at, detail_json, last_error)
      VALUES (?, 2, ?, 'review', 'repo', 1, ?, ?, 'APPROVED', ?, 'config', ?, ?, ?, 'description-key', ?, ?, ?, ?,
      'ACTIVE', ?, ?, ?, ?)`)
      .run(
        intent,
        d,
        head,
        base,
        d,
        d,
        d,
        d,
        actionKey,
        `<!-- parang:pub.v2:${d} -->`,
        sentinel,
        d,
        new Date(at).toISOString(),
        new Date(at).toISOString(),
        JSON.stringify({ private: sentinel }),
        sentinel,
      );
    db.sqlite
      .query(`INSERT INTO review_quality_publication_sources (publication_intent_id, quality_run_id, seal_digest,
      admission_digest, body_digest, target, viewer_login, source_json, created_at)
      VALUES (?, ?, ?, ?, ?, 'formal_review', 'fixture-viewer', ?, ?)`)
      .run(intent, runId, d, d, d, JSON.stringify({ private: sentinel }), new Date(at).toISOString());
    db.sqlite
      .query(`INSERT INTO action_reservations (id, publication_intent_id, identity_digest, repository_id,
      pull_request_number, head_sha, action_key, state, publication_target, claim_token, owner_job_epoch,
      owner_claim_token, post_fenced_at, reconciliation_token, detail_json, last_error, created_at, updated_at)
      VALUES ('action-quality', ?, ?, 'repo', 1, ?, ?, 'POST_FENCED', 'formal_review', 'publication-claim', ?,
      'native-owner-claim', ?, 'reconciliation-fence', ?, ?, ?, ?)`)
      .run(
        intent,
        d,
        head,
        actionKey,
        d,
        new Date(at).toISOString(),
        JSON.stringify({ private: sentinel }),
        sentinel,
        new Date(at).toISOString(),
        new Date(at).toISOString(),
      );
    db.sqlite.exec("CREATE TABLE unrelated_business_data (id TEXT PRIMARY KEY, value TEXT NOT NULL)");
    db.sqlite.query("INSERT INTO unrelated_business_data VALUES ('other', 'keep this unrelated row')").run();
  });
  return { db, directory, runId, runningId, at, started, deadline, purgeAfter, digest: d, intent };
}
function triggerRows(database: Database) {
  return database.query("SELECT name, tbl_name, sql FROM sqlite_schema WHERE type = 'trigger' ORDER BY name").all();
}
function sourceState(database: Database): { triggers: unknown[]; rows: Record<string, unknown[]> } {
  const tables = [
    "schema_migrations",
    "review_quality_runs",
    "review_quality_records",
    "review_quality_attempts",
    "review_quality_results",
    "review_quality_production_admissions",
    "review_quality_publication_sources",
    "review_publication_intents",
    "action_reservations",
    "review_runs",
    "review_jobs",
    "unrelated_business_data",
  ];
  return {
    triggers: triggerRows(database),
    rows: Object.fromEntries(
      tables.map((table) => [table, database.query(`SELECT * FROM ${table} ORDER BY rowid`).all()]),
    ),
  };
}
function assertSanitized(database: Database, f: Awaited<ReturnType<typeof fixture>>, earliest: number, latest: number) {
  for (const table of ["review_quality_records", "review_quality_attempts", "review_quality_results"])
    expect(database.query(`SELECT * FROM ${table}`).all()).toEqual([]);
  const rows = database
    .query<
      {
        run_id: string;
        status: string;
        started_at: number;
        deadline_at: number;
        terminal_at: number | null;
        purge_after: number | null;
        purged_at: number;
        snapshot_json: string | null;
        snapshot_digest: string;
        production_admission_digest: string;
        reason: string | null;
        usage_json: string | null;
      },
      []
    >("SELECT * FROM review_quality_runs ORDER BY run_id")
    .all();
  expect(rows).toHaveLength(2);
  for (const row of rows) {
    expect(row.started_at).toBe(f.started);
    expect(row.deadline_at).toBe(f.deadline);
    expect(row.purged_at).toBeGreaterThanOrEqual(earliest);
    expect(row.purged_at).toBeLessThanOrEqual(latest);
    expect(row.purged_at).toBeLessThan(f.purgeAfter);
    expect(row.snapshot_json).toBeNull();
    expect(row.snapshot_digest).toBe(f.digest);
    expect(row.production_admission_digest).toBe(f.digest);
    expect(row.reason).toBeNull();
    expect(row.usage_json).toBeNull();
    expect(row.status).toBe(row.run_id === f.runId ? "SEALED_NO_POST" : "RUNNING");
    expect(row.terminal_at).toBe(row.run_id === f.runId ? f.at : null);
    expect(row.purge_after).toBe(row.run_id === f.runId ? f.purgeAfter : null);
  }
  const admission = database
    .query<{ admission_json: string | null; job_claim_token: string; admission_digest: string }, [string]>(
      "SELECT * FROM review_quality_production_admissions WHERE quality_run_id = ?",
    )
    .get(f.runningId)!;
  expect(admission.admission_json).toBeNull();
  expect(admission.job_claim_token).toBe(`claim-${f.runningId}`);
  expect(admission.admission_digest).toBe(f.digest);
  expect(database.query("SELECT source_json FROM review_quality_publication_sources").get()).toEqual({
    source_json: null,
  });
  expect(
    database.query("SELECT body, body_digest, state, detail_json, last_error FROM review_publication_intents").get(),
  ).toEqual({ body: "", body_digest: f.digest, state: "ACTIVE", detail_json: null, last_error: null });
  expect(
    database
      .query(`SELECT state, publication_target, claim_token, owner_claim_token, reconciliation_token,
    detail_json, last_error FROM action_reservations`)
      .get(),
  ).toEqual({
    state: "POST_FENCED",
    publication_target: "formal_review",
    claim_token: "publication-claim",
    owner_claim_token: "native-owner-claim",
    reconciliation_token: "reconciliation-fence",
    detail_json: null,
    last_error: null,
  });
  expect(database.query("SELECT * FROM unrelated_business_data").all()).toEqual([
    { id: "other", value: "keep this unrelated row" },
  ]);
  for (const id of [f.runId, f.runningId]) {
    expect(
      database
        .query(`SELECT state, verdict, started_at, detail_json, error, outcome_kind, outcome_code,
      phase, evidence_epoch FROM review_runs WHERE id = ?`)
        .get(`claim-${id}`),
    ).toEqual({
      state: "FAILED",
      verdict: "APPROVED",
      started_at: new Date(f.started).toISOString(),
      detail_json: null,
      error: null,
      outcome_kind: "runtime_failure",
      outcome_code: "native_failure",
      phase: "analysis",
      evidence_epoch: f.digest,
    });
  }
  expect(database.query("SELECT error, completion_code FROM review_jobs WHERE id = ?").get(`job-${f.runId}`)).toEqual({
    error: null,
    completion_code: "publication_pending",
  });
  expect(database.query("SELECT error FROM review_jobs WHERE id = ?").get(`job-${f.runningId}`)).toEqual({
    error: "unrelated later job diagnostic",
  });
  expect(database.query("SELECT detail_json, error FROM review_runs WHERE id = 'unrelated-newer-run'").get()).toEqual({
    detail_json: JSON.stringify({ unrelated: "keep unrelated run detail" }),
    error: "keep unrelated error",
  });
  expect(
    database.query("SELECT DISTINCT reason, original_purged_at FROM review_quality_backup_omissions").all(),
  ).toEqual([{ reason: "backup_export", original_purged_at: null }]);
  expect(database.query("PRAGMA foreign_key_check").all()).toEqual([]);
  expect(database.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
}

test("backup excludes private payload bytes while retaining exact source state, tombstones and fences", async () => {
  const f = await fixture();
  const before = sourceState(f.db.sqlite);
  const target = join(f.directory, "default-backup.sqlite");
  const earliest = Date.now();
  await backupSqlite(f.db.sqlite, target);
  const latest = Date.now();
  expect(sourceState(f.db.sqlite)).toEqual(before);
  expect((await readFile(target)).includes(Buffer.from("PRIVATE_QUALITY_EXPORT_SENTINEL_"))).toBe(false);
  expect((await stat(target)).mode & 0o777).toBe(0o600);
  expect((await readdir(f.directory)).some((name) => name.startsWith(".parang-backup-"))).toBe(false);
  const copied = new Database(target, { readonly: true, strict: true });
  try {
    assertSanitized(copied, f, earliest, latest);
    expect(triggerRows(copied)).toEqual(before.triggers);
    expect(copied.query("SELECT * FROM schema_migrations ORDER BY rowid").all()).toEqual(
      before.rows.schema_migrations!,
    );
  } finally {
    copied.close();
  }
});

test("restore sanitizes an older raw backup without altering it or extending restored running budgets", async () => {
  const f = await fixture();
  const legacy = join(f.directory, "old-unsanitized.sqlite");
  f.db.sqlite.exec(`VACUUM INTO '${legacy.replace(/'/g, "''")}'`);
  const original = await readFile(legacy);
  const originalDatabase = new Database(legacy, { readonly: true, strict: true });
  try {
    expect(originalDatabase.query("SELECT body FROM review_quality_results WHERE run_id = ?").get(f.runId)).toEqual({
      body: sentinel,
    });
    expect(originalDatabase.query("SELECT error FROM review_runs WHERE id = ?").get(`claim-${f.runningId}`)).toEqual({
      error: sentinel,
    });
  } finally {
    originalDatabase.close();
  }
  const target = join(f.directory, "restored.sqlite");
  const earliest = Date.now();
  await restoreSqlite(legacy, target);
  const latest = Date.now();
  expect(await readFile(legacy)).toEqual(original);
  expect((await readFile(target)).includes(Buffer.from("PRIVATE_QUALITY_EXPORT_SENTINEL_"))).toBe(false);
  const restored = new ParangDatabase(target);
  try {
    assertSanitized(restored.sqlite, f, earliest, latest);
    const repositories = new Repositories(restored);
    const fenceBefore = restored.sqlite
      .query(
        "SELECT state, publication_target, claim_token, owner_claim_token, reconciliation_token, post_fenced_at FROM action_reservations WHERE id = 'action-quality'",
      )
      .get();
    const recoveryAt = new Date(Date.now() + 16 * 60_000).toISOString();
    expect(() => repositories.reconcileStartup(recoveryAt)).not.toThrow();
    expect(() => repositories.reconcileExpiredLeases(recoveryAt)).not.toThrow();
    expect(repositories.claimReadyPublicationWork(10)).toEqual([]);
    expect(repositories.claimPublicationReconciliationWork(10)).toEqual([]);
    expect(
      restored.sqlite
        .query(
          "SELECT state, publication_target, claim_token, owner_claim_token, reconciliation_token, post_fenced_at FROM action_reservations WHERE id = 'action-quality'",
        )
        .get(),
    ).toEqual(fenceBefore);
    const store = new ReviewQualityStore(restored, () => latest);
    expect(() => store.bindRoot(f.runningId, { agentId: "new-main", sessionId: "new-session" })).toThrow("expired");
    expect(() => store.issueAttempt(f.runningId, "initial")).toThrow("expired");
    const unavailable: unknown = {};
    expect(() =>
      store.seal(f.runningId, "attempt-1", unavailable as ReviewAnalysisCompletion, () => {
        throw new Error("Omitted data must never reach verification");
      }),
    ).toThrow("expired");
    expect(store.readPublicationAuthority(f.runId, f.digest)).toBeNull();
    expect(() =>
      restored.sqlite
        .query(`INSERT INTO review_quality_production_admissions
      (quality_run_id, job_id, job_claim_token, evidence_epoch, snapshot_digest, admission_digest, admission_json, admitted_at)
      VALUES (?, ?, ?, ?, ?, ?, '{}', ?)`)
        .run(f.runningId, `job-${f.runningId}`, `claim-${f.runningId}`, f.digest, f.digest, f.digest, latest),
    ).toThrow();
    expect(() => restored.sqlite.query("UPDATE action_reservations SET state = 'RESERVED'").run()).toThrow();
    expect(() =>
      restored.sqlite
        .query("UPDATE review_quality_runs SET production_admission_digest = NULL WHERE run_id = ?")
        .run(f.runningId),
    ).toThrow("immutable");
    expect(() =>
      restored.sqlite
        .query("DELETE FROM review_quality_production_admissions WHERE quality_run_id = ?")
        .run(f.runningId),
    ).toThrow("tombstones");
  } finally {
    restored.close();
  }
});

test("backup refuses an unsealed live action before creating omission provenance", async () => {
  const f = await fixture();
  const trigger = f.db.sqlite
    .query<{ sql: string }, []>(
      "SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = 'review_quality_results_immutable'",
    )
    .get()!.sql;
  f.db.sqlite.exec("DROP TRIGGER review_quality_results_immutable");
  f.db.sqlite.query("UPDATE review_quality_results SET digest = ? WHERE run_id = ?").run("e".repeat(64), f.runId);
  f.db.sqlite.exec(trigger);
  const before = sourceState(f.db.sqlite);
  const target = join(f.directory, "unsafe-backup.sqlite");
  await expect(backupSqlite(f.db.sqlite, target)).rejects.toThrow("Unsealed live review publication action");
  expect(sourceState(f.db.sqlite)).toEqual(before);
  expect(await Bun.file(target).exists()).toBeFalse();
});

test("re-export preserves the first omission provenance and original retention times", async () => {
  const f = await fixture();
  const first = join(f.directory, "first.sqlite");
  const second = join(f.directory, "second.sqlite");
  await backupSqlite(f.db.sqlite, first);
  const initial = new Database(first, { readonly: true });
  let omissions: unknown[];
  let runs: unknown[];
  try {
    omissions = initial.query("SELECT * FROM review_quality_backup_omissions ORDER BY kind, identity").all();
    runs = initial.query("SELECT * FROM review_quality_runs ORDER BY run_id").all();
  } finally {
    initial.close();
  }
  await restoreSqlite(first, second);
  const again = new Database(second, { readonly: true });
  try {
    expect(again.query("SELECT * FROM review_quality_backup_omissions ORDER BY kind, identity").all()).toEqual(
      omissions,
    );
    expect(again.query("SELECT * FROM review_quality_runs ORDER BY run_id").all()).toEqual(runs);
  } finally {
    again.close();
  }
});

test("unknown private columns or altered/missing triggers fail closed without replacing destination", async () => {
  for (const change of ["column", "trigger", "missing"] as const) {
    const f = await fixture();
    if (change === "column") f.db.sqlite.exec("ALTER TABLE review_quality_runs ADD COLUMN new_private_payload TEXT");
    else if (change === "trigger") {
      f.db.sqlite.exec(`DROP TRIGGER review_quality_records_retained;
        CREATE TRIGGER review_quality_records_retained BEFORE DELETE ON review_quality_records BEGIN SELECT 1; END;`);
    } else f.db.sqlite.exec("DROP TRIGGER review_quality_records_retained");
    const target = join(f.directory, `existing-${change}.sqlite`);
    const existing = Buffer.from("preserve the existing destination exactly");
    await writeFile(target, existing, { mode: 0o600 });
    const source = sourceState(f.db.sqlite);
    await expect(backupSqlite(f.db.sqlite, target)).rejects.toThrow("Unsupported private quality backup");
    expect(await readFile(target)).toEqual(existing);
    expect(sourceState(f.db.sqlite)).toEqual(source);
    expect((await readdir(f.directory)).some((name) => name.startsWith(".parang-backup-"))).toBe(false);
  }
});

test("foreign key failure and malformed restore preserve destination and clean all private staging", async () => {
  const f = await fixture();
  f.db.sqlite.exec("PRAGMA foreign_keys = OFF");
  f.db.sqlite.query("UPDATE review_runs SET job_id = 'missing-owner' WHERE id = 'unrelated-newer-run'").run();
  f.db.sqlite.exec("PRAGMA foreign_keys = ON");
  const target = join(f.directory, "unchanged.sqlite");
  await writeFile(target, "unchanged", { mode: 0o600 });
  await expect(backupSqlite(f.db.sqlite, target)).rejects.toThrow("foreign-key");
  expect(await readFile(target, "utf8")).toBe("unchanged");
  const malformed = join(f.directory, "not-a-database.sqlite");
  await writeFile(malformed, "invalid SQLite", { mode: 0o600 });
  await expect(restoreSqlite(malformed, target)).rejects.toThrow();
  expect(await readFile(target, "utf8")).toBe("unchanged");
  expect((await readdir(f.directory)).some((name) => name.startsWith(".parang-backup-"))).toBe(false);
});

test("generic SQLite backups retain unrelated schema/data and source aliases cannot be overwritten", async () => {
  const directory = await mkdtemp(join(tmpdir(), "generic-private-backup-"));
  cleanup.push(() => rm(directory, { recursive: true, force: true }));
  const source = join(directory, "source.sqlite");
  const database = new Database(source);
  cleanup.push(() => database.close());
  database.exec(
    "CREATE TABLE data (id INTEGER PRIMARY KEY, body TEXT); INSERT INTO data VALUES (1, 'retain generic data')",
  );
  const target = join(directory, "backup.sqlite");
  await backupSqlite(database, target);
  const copied = new Database(target, { readonly: true });
  try {
    expect(copied.query("SELECT * FROM data").all()).toEqual([{ id: 1, body: "retain generic data" }]);
  } finally {
    copied.close();
  }
  await expect(backupSqlite(database, source)).rejects.toThrow("must differ");
  const hardlink = join(directory, "same-source.sqlite");
  await link(source, hardlink);
  await expect(backupSqlite(database, hardlink)).rejects.toThrow("must differ");
  await expect(restoreSqlite(source, hardlink)).rejects.toThrow("must differ");
  expect(database.query("SELECT body FROM data").get()).toEqual({ body: "retain generic data" });
});
