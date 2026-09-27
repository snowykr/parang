import { Database } from "bun:sqlite";
import type { Stats } from "node:fs";
import { chmod, mkdir, mkdtemp, open, rename, rm, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { assertLiveReviewSources } from "./database.js";
import { migrations } from "./schema.js";

function sqliteString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}
function identifier(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}
async function removeWalSidecars(path: string): Promise<void> {
  await Promise.all([rm(`${path}-wal`, { force: true }), rm(`${path}-shm`, { force: true })]);
}
async function requireRegularFile(path: string): Promise<void> {
  const metadata = await stat(path);
  if (!metadata.isFile()) throw new TypeError(`SQLite backup is not a regular file: ${path}`);
}

const omissionTable = "review_quality_backup_omissions";
const columns: Readonly<Record<string, readonly string[]>> = {
  review_quality_runs:
    "run_id mode status started_at deadline_at terminal_at purge_after purged_at retry_of snapshot_json snapshot_digest root_agent_id root_session_id basis_sequence basis_digest record_count record_bytes lineage_bytes repair_count current_attempt_id reason usage_json result_digest".split(
      " ",
    ),
  review_quality_records:
    "run_id sequence agent_id session_id tool_call_id task_depth kind payload_json native_lineage_json digest bytes quality_id quality_json".split(
      " ",
    ),
  review_quality_attempts:
    "run_id attempt_id revision_id kind state issued_at basis_sequence permit_json control_sequence final_sequence receipt_json errors_json".split(
      " ",
    ),
  review_quality_results:
    "run_id attempt_id sealed_at final_json native_completion_json body body_digest displayed_finding_ids_json source_candidate_ids_json digest".split(
      " ",
    ),
  review_quality_production_admissions:
    "quality_run_id job_id job_claim_token evidence_epoch snapshot_digest admission_digest admission_json admitted_at purged_at".split(
      " ",
    ),
  review_quality_publication_sources:
    "publication_intent_id quality_run_id seal_digest admission_digest body_digest target comment_reason viewer_login source_json created_at purged_at".split(
      " ",
    ),
  review_quality_backup_omissions: "kind identity omitted_at original_purged_at reason".split(" "),
  review_quality_secret_omissions:
    "run_id sequence agent_id session_id tool_call_id kind payload_digest omissions_json created_at".split(" "),
};
const triggers: Readonly<Record<string, readonly string[]>> = {
  review_quality_runs: ["review_quality_run_purpose_immutable"],
  review_quality_records: ["review_quality_records_immutable", "review_quality_records_retained"],
  review_quality_attempts: [],
  review_quality_results: ["review_quality_results_immutable", "review_quality_results_retained"],
  review_quality_production_admissions: [
    "review_quality_admission_initial_only",
    "review_quality_admission_immutable",
    "review_quality_admission_tombstone",
  ],
  review_quality_publication_sources: [
    "review_quality_publication_source_insert",
    "review_quality_publication_source_no_update",
    "review_quality_publication_source_no_delete",
  ],
  review_publication_intents: [
    "review_owner_cannot_create_publication_intent_v1",
    "review_publication_intents_quality_source_only",
    "review_publication_intents_v49_immutable",
  ],
  action_reservations: [
    "action_reservations_quality_no_issue_insert",
    "action_reservations_quality_no_issue_update",
    "action_reservations_v49_monotonic",
    "action_reservations_quality_require_source",
    "action_reservations_v83_quality_insert",
    "action_reservations_v83_quality_state",
  ],
  review_runs: [],
  review_jobs: [],
  review_quality_backup_omissions: [],
  review_quality_secret_omissions: [
    "review_quality_secret_omissions_initial",
    "review_quality_secret_omissions_immutable",
    "review_quality_secret_omissions_retained",
  ],
};
// These protections are suspended only inside the owned export clone, never in the source or restored result.
const suspendedTriggers = new Set([
  "review_quality_records_retained",
  "review_quality_results_retained",
  "review_quality_admission_immutable",
  "review_quality_publication_source_no_update",
  "review_publication_intents_v49_immutable",
  "review_quality_secret_omissions_retained",
]);
interface TriggerDefinition {
  name: string;
  tbl_name: string;
  sql: string;
}
function triggerDefinitions(database: Database): TriggerDefinition[] {
  return database
    .query<TriggerDefinition, []>("SELECT name, tbl_name, sql FROM sqlite_schema WHERE type = 'trigger' ORDER BY name")
    .all();
}
function normalizeSql(sql: string): string {
  return sql.trim().replace(/;$/, "");
}
function expectedTrigger(name: string): string {
  let definition: string | undefined;
  const pattern = new RegExp(`CREATE TRIGGER ${name}\\b[\\s\\S]*?\\bEND;`, "g");
  for (const migration of migrations) for (const match of migration.sql.matchAll(pattern)) definition = match[0];
  if (!definition) throw new Error(`Unsupported private backup trigger: ${name}`);
  return normalizeSql(definition);
}
function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return JSON.stringify([...left].sort()) === JSON.stringify([...right].sort());
}
function checkIntegrity(database: Database): void {
  const rows = database.query<{ integrity_check: string }, []>("PRAGMA integrity_check").all();
  if (rows.length !== 1 || rows[0]?.integrity_check !== "ok" || database.query("PRAGMA foreign_key_check").all().length)
    throw new Error("SQLite backup integrity or foreign-key check failed");
}
function checkTriggerRestoration(database: Database, before: readonly TriggerDefinition[]): void {
  if (JSON.stringify(triggerDefinitions(database)) !== JSON.stringify(before))
    throw new Error("SQLite backup trigger restoration failed");
}

/** Default exports deliberately omit private review payloads, not merely payloads whose TTL has elapsed. */
function sanitizePrivateQuality(database: Database): readonly TriggerDefinition[] {
  const tables = new Set(
    database
      .query<{ name: string }, []>("SELECT name FROM sqlite_schema WHERE type = 'table'")
      .all()
      .map((row) => row.name),
  );
  const before = triggerDefinitions(database);
  const qualityTables = [...tables].filter((table) => table.startsWith("review_quality_"));
  if (!qualityTables.length) return before;
  const core = ["review_quality_runs", "review_quality_records", "review_quality_attempts", "review_quality_results"];
  const admissions = tables.has("review_quality_production_admissions");
  const publications = tables.has("review_quality_publication_sources");
  if (
    core.some((table) => !tables.has(table)) ||
    qualityTables.some((table) => !columns[table]) ||
    (publications && !admissions)
  )
    throw new Error("Unsupported private quality backup schema");
  const affected = [
    ...qualityTables,
    ...(publications ? ["review_publication_intents", "action_reservations"] : []),
    ...(admissions ? ["review_runs", "review_jobs"] : []),
  ];
  for (const table of qualityTables) {
    const actual = database
      .query<{ name: string }, []>(`PRAGMA table_xinfo(${identifier(table)})`)
      .all()
      .map((row) => row.name);
    const expected = [
      ...columns[table]!,
      ...(table === "review_quality_runs" && admissions ? ["production_admission_digest"] : []),
    ];
    if (!sameStrings(actual, expected)) throw new Error(`Unsupported private quality backup columns: ${table}`);
  }
  for (const table of affected) {
    const actual = before.filter((trigger) => trigger.tbl_name === table);
    const expected = table === "review_quality_runs" && !admissions ? [] : triggers[table]!;
    if (
      !tables.has(table) ||
      !sameStrings(
        actual.map((trigger) => trigger.name),
        expected,
      ) ||
      actual.some((trigger) => normalizeSql(trigger.sql) !== expectedTrigger(trigger.name))
    )
      throw new Error(`Unsupported private quality backup triggers: ${table}`);
  }
  const at = Date.now();
  const suspended = before.filter(
    (trigger) => affected.includes(trigger.tbl_name) && suspendedTriggers.has(trigger.name),
  );
  database.exec("PRAGMA foreign_keys = ON; PRAGMA secure_delete = ON; BEGIN IMMEDIATE");
  try {
    for (const trigger of suspended) database.exec(`DROP TRIGGER ${identifier(trigger.name)}`);
    database.exec(`CREATE TABLE IF NOT EXISTS ${omissionTable} (
      kind TEXT NOT NULL CHECK (kind IN ('run','admission','publication_source','publication_intent')),
      identity TEXT NOT NULL, omitted_at INTEGER NOT NULL, original_purged_at INTEGER,
      reason TEXT NOT NULL CHECK (reason = 'backup_export'), PRIMARY KEY (kind, identity)
    )`);
    const omission = (kind: string, table: string, key: string, purged: string, where = "") => {
      database
        .query(`INSERT OR IGNORE INTO ${omissionTable} (kind, identity, omitted_at, original_purged_at, reason)
        SELECT ?, ${key}, ?, ${purged}, 'backup_export' FROM ${table} ${where}`)
        .run(kind, at);
    };
    omission("run", "review_quality_runs", "run_id", "purged_at");
    if (admissions) omission("admission", "review_quality_production_admissions", "quality_run_id", "purged_at");
    if (publications) {
      omission("publication_source", "review_quality_publication_sources", "publication_intent_id", "purged_at");
      omission(
        "publication_intent",
        "review_publication_intents",
        "id",
        "quality_purged_at",
        "WHERE id IN (SELECT publication_intent_id FROM review_quality_publication_sources)",
      );
      database
        .query(`UPDATE review_publication_intents SET body = '', detail_json = NULL, last_error = NULL,
        quality_purged_at = COALESCE(quality_purged_at, ?) WHERE id IN
        (SELECT publication_intent_id FROM review_quality_publication_sources)`)
        .run(at);
      database.exec(`UPDATE action_reservations SET detail_json = NULL, last_error = NULL WHERE publication_intent_id IN
        (SELECT publication_intent_id FROM review_quality_publication_sources)`);
      database
        .query(
          "UPDATE review_quality_publication_sources SET source_json = NULL, purged_at = ? WHERE purged_at IS NULL",
        )
        .run(at);
    }
    if (admissions) {
      database.exec(`UPDATE review_runs SET detail_json = NULL, error = NULL WHERE EXISTS (
        SELECT 1 FROM review_quality_production_admissions admission
        WHERE admission.job_claim_token = review_runs.id AND admission.job_id = review_runs.job_id);
        UPDATE review_jobs SET error = NULL WHERE EXISTS (
          SELECT 1 FROM review_quality_production_admissions admission JOIN review_runs run
            ON run.id = admission.job_claim_token AND run.job_id = admission.job_id
          WHERE admission.job_id = review_jobs.id AND NOT EXISTS (
            SELECT 1 FROM review_runs later WHERE later.job_id = run.job_id AND later.attempt > run.attempt));`);
      database
        .query(
          "UPDATE review_quality_production_admissions SET admission_json = NULL, purged_at = ? WHERE purged_at IS NULL",
        )
        .run(at);
    }
    database
      .query(`UPDATE review_quality_runs SET snapshot_json = NULL, root_agent_id = NULL, root_session_id = NULL,
      current_attempt_id = NULL, reason = NULL, usage_json = NULL, purged_at = COALESCE(purged_at, ?)`)
      .run(at);
    database.exec(
      "DELETE FROM review_quality_results; DELETE FROM review_quality_attempts; DELETE FROM review_quality_records",
    );
    if (tables.has("review_quality_secret_omissions")) database.exec("DELETE FROM review_quality_secret_omissions");
    for (const trigger of suspended) database.exec(trigger.sql);
    checkTriggerRestoration(database, before);
    checkIntegrity(database);
    database.exec("COMMIT");
    return before;
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}
async function emptyPrivateFile(path: string): Promise<void> {
  const file = await open(path, "wx", 0o600);
  try {
    await file.chmod(0o600);
  } finally {
    await file.close();
  }
}
async function validateAndSync(path: string, expectedTriggers: readonly TriggerDefinition[]): Promise<void> {
  const database = new Database(path, { readonly: true, strict: true });
  try {
    checkIntegrity(database);
    checkTriggerRestoration(database, expectedTriggers);
  } finally {
    database.close();
  }
  const file = await open(path, "r");
  try {
    await file.sync();
  } finally {
    await file.close();
  }
}
async function requireDifferentDestination(database: Database, target: string): Promise<void> {
  const source = database
    .query<{ file: string }, []>("PRAGMA database_list")
    .all()
    .find((row) => row.file)?.file;
  if (!source) return;
  if (resolve(source) === target) throw new TypeError("SQLite source and destination must differ");
  let destination: Stats;
  try {
    destination = await stat(target);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const original = await stat(source);
  if (original.dev === destination.dev && original.ino === destination.ino)
    throw new TypeError("SQLite source and destination must differ");
}
async function sanitizedCopy(database: Database, target: string): Promise<void> {
  await requireDifferentDestination(database, target);
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  const staging = await mkdtemp(join(dirname(target), ".parang-backup-"));
  try {
    await chmod(staging, 0o700);
    const clonePath = join(staging, "private-clone.sqlite");
    const output = join(staging, "sanitized.sqlite");
    await emptyPrivateFile(clonePath);
    database.exec(`VACUUM INTO ${sqliteString(clonePath)}`);
    const clone = new Database(clonePath, { strict: true });
    let expectedTriggers: readonly TriggerDefinition[];
    try {
      clone.exec("PRAGMA journal_mode = DELETE");
      assertLiveReviewSources(clone);
      expectedTriggers = sanitizePrivateQuality(clone);
      assertLiveReviewSources(clone);
      await emptyPrivateFile(output);
      // A second compaction prevents deleted payload bytes surviving in output freelists or WAL.
      clone.exec(`VACUUM INTO ${sqliteString(output)}`);
    } finally {
      clone.close();
    }
    await validateAndSync(output, expectedTriggers);
    await rename(output, target);
    await removeWalSidecars(target);
    const directory = await open(dirname(target), "r");
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

/** Consistent default backup; private quality payloads are omitted with explicit backup_export provenance. */
export async function backupSqlite(database: Database, destination: string): Promise<void> {
  await sanitizedCopy(database, resolve(destination));
}

/** Restore also sanitizes older raw backups. The destination must not be open elsewhere. */
export async function restoreSqlite(backup: string, destination: string): Promise<void> {
  const source = resolve(backup);
  const target = resolve(destination);
  if (source === target) throw new TypeError("SQLite backup and restore destination must differ");
  await requireRegularFile(source);
  const database = new Database(source, { readonly: true, strict: true });
  try {
    await sanitizedCopy(database, target);
  } finally {
    database.close();
  }
}
