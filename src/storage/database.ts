import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  SCHEMA_VERSION,
  custodyIndexesSql,
  custodyTableSql,
  custodyTriggerSql,
  migrations,
  qualityActionGateSql,
  schemaConversionReceiptSql,
} from "./schema.js";

const publicationMarkerPattern = /<!-- parang:[A-Za-z0-9._:-]+ -->/g;
const transactionRetryWait = new Int32Array(new SharedArrayBuffer(4));
const qualityTables = [
  "review_quality_runs",
  "review_quality_records",
  "review_quality_attempts",
  "review_quality_results",
  "review_quality_production_admissions",
  "review_quality_publication_sources",
  "review_quality_secret_omissions",
];
const qualityTriggers: readonly [number, string][] = [
  ...[
    "review_quality_records_immutable",
    "review_quality_results_immutable",
    "review_quality_records_retained",
    "review_quality_results_retained",
  ].map((name): [number, string] => [78, name]),
  ...[
    "review_quality_run_purpose_immutable",
    "review_quality_admission_initial_only",
    "review_quality_admission_immutable",
    "review_quality_admission_tombstone",
  ].map((name): [number, string] => [79, name]),
  ...[
    "action_reservations_quality_no_issue_insert",
    "action_reservations_quality_no_issue_update",
    "action_reservations_v49_monotonic",
    "review_publication_intents_quality_source_only",
    "review_quality_publication_source_insert",
    "review_quality_publication_source_no_update",
    "review_quality_publication_source_no_delete",
    "action_reservations_quality_require_source",
    "review_publication_intents_v49_immutable",
  ].map((name): [number, string] => [80, name]),
  ...[
    "review_quality_secret_omissions_initial",
    "review_quality_secret_omissions_immutable",
    "review_quality_secret_omissions_retained",
  ].map((name): [number, string] => [81, name]),
];
const qualityIndexes = [
  "review_quality_runs_retention",
  "review_quality_production_admissions_job",
  "action_reservations_reconciliation",
  "action_reservations_owner",
];
const qualityTableDefinitions: readonly [number, string][] = [
  [78, "review_quality_records"],
  [78, "review_quality_attempts"],
  [78, "review_quality_results"],
  [79, "review_quality_production_admissions"],
  [80, "action_reservations"],
  [80, "review_quality_publication_sources"],
  [81, "review_quality_secret_omissions"],
];

function canonicalSql(sql: string): string {
  return sql.replaceAll('"', "").replace(/\s+/g, " ").trim().replace(/;$/, "");
}

function migrationTrigger(version: number, name: string): string {
  const sql = migrations[version - 1]!.sql;
  const start = sql.indexOf(`CREATE TRIGGER ${name} `);
  const end = sql.indexOf("END;", start);
  if (start < 0 || end < 0) throw new Error(`Missing expected migration trigger ${name}`);
  return sql.slice(start, end + 4);
}

function migrationIndex(version: number, name: string): string {
  const sql = migrations[version - 1]!.sql;
  const match = sql.match(new RegExp(`CREATE (?:UNIQUE )?INDEX (?:IF NOT EXISTS )?${name}\\s+[\\s\\S]*?;`));
  if (!match) throw new Error(`Missing expected migration index ${name}`);
  return match[0];
}

function migrationTable(version: number, name: string): string {
  const sql = migrations[version - 1]!.sql;
  const start = sql.indexOf(`CREATE TABLE ${name} (`);
  const end = sql.indexOf(";", start);
  if (start < 0 || end < 0) throw new Error(`Missing expected migration table ${name}`);
  return sql.slice(start, end + 1);
}

function isSqliteBusy(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  const { code, errcode, message } = error as { code?: unknown; errcode?: unknown; message?: unknown };
  return (
    (typeof code === "string" && /^SQLITE_(BUSY|LOCKED)(_|$)/.test(code)) ||
    (typeof errcode === "number" && ((errcode & 0xff) === 5 || (errcode & 0xff) === 6)) ||
    (typeof message === "string" && /\b(database|database table|database schema) is (locked|busy)\b/i.test(message))
  );
}

/** Validate live review actions on either a raw database or a certified private-payload-free export. */
export function assertLiveReviewSources(database: Database): void {
  // Before quality-source migration (and for unrelated SQLite databases), there is no quality authority to inspect.
  if (
    !database
      .query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'review_quality_publication_sources'")
      .get()
  )
    return;
  const hasOmissions = database
    .query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'review_quality_backup_omissions'")
    .get();
  const certifiedExport = hasOmissions
    ? `EXISTS (
        SELECT 1 FROM review_quality_publication_sources exported
        JOIN review_quality_runs sealed ON sealed.run_id = exported.quality_run_id
        JOIN review_quality_production_admissions retained ON retained.quality_run_id = sealed.run_id
        JOIN review_quality_backup_omissions source_omission
          ON source_omission.kind = 'publication_source' AND source_omission.identity = exported.publication_intent_id
        JOIN review_quality_backup_omissions intent_omission
          ON intent_omission.kind = 'publication_intent' AND intent_omission.identity = intent.id
        WHERE exported.publication_intent_id = intent.id
          AND exported.purged_at IS NOT NULL AND exported.source_json IS NULL
          AND intent.quality_purged_at IS NOT NULL AND intent.body = ''
          AND source_omission.reason = 'backup_export' AND source_omission.original_purged_at IS NULL
          AND source_omission.omitted_at = exported.purged_at
          AND intent_omission.reason = 'backup_export' AND intent_omission.original_purged_at IS NULL
          AND intent_omission.omitted_at = intent.quality_purged_at
          AND sealed.status = 'SEALED_NO_POST' AND sealed.result_digest = exported.seal_digest
          AND sealed.production_admission_digest = exported.admission_digest
          AND retained.admission_digest = exported.admission_digest
          AND retained.purged_at IS NOT NULL AND retained.admission_json IS NULL
          AND exported.body_digest = intent.body_digest
          AND (action.publication_target IS NULL OR action.publication_target = exported.target)
          AND action.identity_digest = intent.identity_digest AND action.action_key = intent.action_key
          AND action.repository_id = intent.repository_id
          AND action.pull_request_number = intent.pull_request_number AND action.head_sha = intent.head_sha
      )`
    : "0";
  const unsafe = database
    .query<{ id: string }, []>(`
      SELECT action.id FROM action_reservations action
      JOIN review_publication_intents intent ON intent.id = action.publication_intent_id
      LEFT JOIN review_quality_publication_sources source ON source.publication_intent_id = intent.id
        AND source.purged_at IS NULL
      LEFT JOIN review_quality_runs run ON run.run_id = source.quality_run_id
        AND run.status = 'SEALED_NO_POST' AND run.production_admission_digest = source.admission_digest
      LEFT JOIN review_quality_results result ON result.run_id = run.run_id
        AND result.digest = source.seal_digest
      LEFT JOIN review_quality_production_admissions admission ON admission.quality_run_id = run.run_id
        AND admission.admission_digest = source.admission_digest AND admission.purged_at IS NULL
      WHERE intent.channel = 'review'
        AND action.state IN ('PENDING','DEFERRED','RESERVED','POST_FENCED','AMBIGUOUS','RECONCILING')
        AND (source.publication_intent_id IS NULL OR run.run_id IS NULL OR result.run_id IS NULL
          OR admission.quality_run_id IS NULL OR source.body_digest <> intent.body_digest
          OR source.target IS NOT json_extract(admission.admission_json, '$.publicationTarget')
          OR source.viewer_login IS NOT json_extract(admission.admission_json, '$.admittedViewerLogin')
          OR source.comment_reason IS NOT json_extract(admission.admission_json, '$.commentReason'))
        AND NOT ${certifiedExport}
      LIMIT 1`)
    .get();
  if (unsafe) throw new Error(`Unsealed live review publication action prevents schema migration: ${unsafe.id}`);
}

export class ParangDatabase {
  readonly sqlite: Database;
  private transactionDepth = 0;

  constructor(path: string) {
    const created = path !== ":memory:" && !existsSync(path);
    this.sqlite = new Database(path, { create: true, strict: true });
    this.sqlite.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    const journalMode = this.sqlite.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode;
    if (created || journalMode?.toLowerCase() !== "wal") this.sqlite.exec("PRAGMA journal_mode = WAL;");
    this.migrate();
  }

  private migrate(): void {
    this.sqlite.exec(
      "CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);",
    );
    const applied = this.sqlite
      .query<{ version: number }, []>("SELECT version FROM schema_migrations ORDER BY version")
      .all();
    const appliedVersions = new Set(applied.map((row) => row.version));
    const expectedVersions = migrations.map((migration) => migration.version);
    if (
      expectedVersions.length !== SCHEMA_VERSION ||
      expectedVersions.some((version, index) => version !== index + 1)
    ) {
      throw new Error("Schema migrations must be contiguous and match SCHEMA_VERSION");
    }
    if (applied.some((row, index) => row.version !== index + 1 || row.version > SCHEMA_VERSION)) {
      throw new Error("Database schema version is unsupported or has missing migrations");
    }
    if (applied.length >= 81) this.assertLineage(applied.length);
    for (const migration of migrations) {
      if (appliedVersions.has(migration.version)) continue;
      if (migration.version === 82) {
        this.assertQualityTopology(false);
        this.assertSqliteIntegrity();
        this.assertLiveReviewSources();
        this.transaction(() => {
          this.assertQualityTopology(false);
          this.assertSqliteIntegrity();
          this.assertLiveReviewSources();
          this.sqlite.exec(migration.sql);
          this.sqlite
            .query("INSERT INTO schema_migrations (version, applied_at) VALUES (82, ?)")
            .run(new Date().toISOString());
          this.sqlite.exec(migrations[82]!.sql);
          this.insertConversionReceipt("quality_first", 81);
          this.assertLiveReviewSources();
          this.assertSqliteIntegrity();
          this.sqlite
            .query("INSERT INTO schema_migrations (version, applied_at) VALUES (83, ?)")
            .run(new Date().toISOString());
        });
        break;
      }
      if (
        migration.version === 83 &&
        appliedVersions.has(82) &&
        !this.hasObject("table", "schema_quality_lineage_v82")
      ) {
        this.migrateCustodyLineage();
        continue;
      }
      if (migration.version === 83) {
        this.assertSqliteIntegrity();
        this.assertLiveReviewSources();
      }
      const rewritesSchema = migration.version === 72 || migration.version === 80;
      if (rewritesSchema) this.sqlite.exec("PRAGMA foreign_keys = OFF; PRAGMA legacy_alter_table = ON");
      try {
        this.transaction(() => {
          if (migration.version === 83) {
            this.assertQualityTopology(true);
            this.assertLiveReviewSources();
          }
          this.sqlite.exec(migration.sql);
          if (migration.version === 49) this.sealLegacyPublicationForensics();
          if (migration.version === 83) {
            this.insertConversionReceipt("quality_first", 82);
            this.assertLiveReviewSources();
            this.assertSqliteIntegrity();
          }
          this.sqlite
            .query("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)")
            .run(migration.version, new Date().toISOString());
        });
      } finally {
        if (rewritesSchema) this.sqlite.exec("PRAGMA legacy_alter_table = OFF; PRAGMA foreign_keys = ON");
      }
    }
  }

  private hasObject(type: string, name: string): boolean {
    return this.sqlite.query("SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?").get(type, name) !== null;
  }

  private objectSql(type: string, name: string): string | undefined {
    return this.sqlite
      .query<{ sql: string }, [string, string]>("SELECT sql FROM sqlite_master WHERE type = ? AND name = ?")
      .get(type, name)?.sql;
  }

  private assertQualityTopology(marker: boolean, custody = false): void {
    if (
      this.hasObject("table", "controller_worktree_custody_v1") !== custody ||
      qualityTables.some((name) => !this.hasObject("table", name)) ||
      qualityTriggers.some(
        ([version, name]) =>
          canonicalSql(this.objectSql("trigger", name) ?? "") !== canonicalSql(migrationTrigger(version, name)),
      ) ||
      qualityIndexes.some(
        (name) =>
          canonicalSql(this.objectSql("index", name) ?? "") !==
          canonicalSql(
            migrationIndex(
              name.startsWith("review_quality_runs") ? 78 : name.startsWith("review_quality_production") ? 79 : 80,
              name,
            ),
          ),
      ) ||
      qualityTableDefinitions.some(
        ([version, name]) =>
          canonicalSql(this.objectSql("table", name) ?? "") !== canonicalSql(migrationTable(version, name)),
      ) ||
      !this.objectSql("table", "review_quality_runs")?.includes("production_admission_digest TEXT") ||
      !this.objectSql("table", "review_quality_runs")?.includes("CHECK (mode IN ('baseline', 'improved'))") ||
      !this.objectSql("table", "review_publication_intents")?.includes("UNIQUE(id, identity_digest, action_key)") ||
      !this.objectSql("table", "review_publication_intents")?.includes(
        "CHECK (action_key = 'pub.v2:' || channel || ':' || verdict || ':' || identity_digest)",
      ) ||
      !this.objectSql("table", "review_publication_intents")?.includes("quality_purged_at INTEGER") ||
      !this.objectSql("table", "action_reservations")?.includes("'comment_review'")
    ) {
      throw new Error("Unsupported quality schema topology");
    }
    if (marker) {
      const row = this.sqlite
        .query<{ lineage: string }, []>("SELECT lineage FROM schema_quality_lineage_v82 WHERE id = 1")
        .get();
      if (
        row?.lineage !== "quality_78_81" ||
        !this.objectSql("table", "schema_quality_lineage_v82")?.includes(
          "lineage TEXT NOT NULL CHECK (lineage = 'quality_78_81')",
        ) ||
        canonicalSql(this.objectSql("trigger", "schema_quality_lineage_v82_no_update") ?? "") !==
          canonicalSql(migrationTrigger(82, "schema_quality_lineage_v82_no_update")) ||
        canonicalSql(this.objectSql("trigger", "schema_quality_lineage_v82_no_delete") ?? "") !==
          canonicalSql(migrationTrigger(82, "schema_quality_lineage_v82_no_delete")) ||
        this.sqlite.query<{ count: number }, []>("SELECT count(*) AS count FROM schema_quality_lineage_v82").get()
          ?.count !== 1
      ) {
        throw new Error("Unsupported quality lineage marker");
      }
    } else if (this.hasObject("table", "schema_quality_lineage_v82")) {
      throw new Error("Unexpected quality lineage marker before migration 82");
    }
  }

  private assertCustodyTopology(): void {
    if (
      qualityTables.some((name) => this.hasObject("table", name)) ||
      qualityTriggers.some(
        ([, name]) =>
          !["action_reservations_v49_monotonic", "review_publication_intents_v49_immutable"].includes(name) &&
          this.hasObject("trigger", name),
      ) ||
      this.hasObject("table", "schema_quality_lineage_v82") ||
      this.objectSql("table", "review_publication_intents")?.includes("quality_purged_at INTEGER") ||
      this.objectSql("table", "action_reservations")?.includes("'comment_review'")
    ) {
      throw new Error("Unsupported mixed custody/quality schema topology");
    }
    this.assertCustodyShape();
  }

  private assertCustodyShape(): void {
    const expected = [
      ["table", "controller_worktree_custody_v1", custodyTableSql],
      ["index", "controller_worktree_custody_v1_job", custodyIndexesSql.split(";\n")[0]!],
      ["index", "controller_worktree_custody_v1_reaping", custodyIndexesSql.split(";\n")[1]!],
      ["trigger", "controller_worktree_custody_v1_reclaimed_immutable", custodyTriggerSql],
    ];
    const indexes = this.sqlite
      .query<{ name: string; origin: string }, []>("PRAGMA index_list(controller_worktree_custody_v1)")
      .all();
    if (
      expected.some(([type, name, sql]) => canonicalSql(this.objectSql(type!, name!) ?? "") !== canonicalSql(sql!)) ||
      indexes.filter(({ origin }) => origin === "u").length !== 1 ||
      indexes.filter(({ origin }) => origin === "pk").length !== 1 ||
      indexes
        .filter(({ origin }) => origin === "c")
        .map(({ name }) => name)
        .sort()
        .join(",") !== ["controller_worktree_custody_v1_job", "controller_worktree_custody_v1_reaping"].sort().join(",")
    ) {
      throw new Error("Unsupported custody schema topology");
    }
  }

  private assertLineage(version: number): void {
    if (version === 81 || (version >= 82 && this.hasObject("table", "schema_quality_lineage_v82"))) {
      this.assertQualityTopology(version >= 82, version >= 83);
      if (version >= 83) {
        this.assertCustodyShape();
        this.assertConversionReceipt();
        this.assertLiveReviewSources();
      }
    } else if (version === 82) {
      this.assertCustodyTopology();
    } else {
      throw new Error("Unsupported schema lineage");
    }
  }

  private assertSqliteIntegrity(): void {
    if (
      this.sqlite.query("PRAGMA foreign_key_check").all().length !== 0 ||
      this.sqlite
        .query<{ integrity_check: string }, []>("PRAGMA integrity_check")
        .all()
        .some(({ integrity_check }) => integrity_check !== "ok")
    ) {
      throw new Error("Schema migration failed SQLite foreign-key or integrity checks");
    }
  }

  private assertLiveReviewSources(): void {
    assertLiveReviewSources(this.sqlite);
  }

  private insertConversionReceipt(origin: "quality_first" | "custody_first", sourceVersion: 81 | 82): void {
    this.sqlite
      .query("INSERT INTO schema_conversion_origin_v83 (id, origin, source_version, converted_at) VALUES (1, ?, ?, ?)")
      .run(origin, sourceVersion, new Date().toISOString());
  }

  private assertConversionReceipt(): void {
    const row = this.sqlite
      .query<{ origin: string; source_version: number; converted_at: string }, []>(
        "SELECT origin, source_version, converted_at FROM schema_conversion_origin_v83 WHERE id = 1",
      )
      .get();
    const qualityHistory = this.sqlite
      .query<{ applied_at: string }, []>("SELECT applied_at FROM schema_migrations WHERE version = 82")
      .get();
    if (
      !row ||
      !qualityHistory ||
      (row.origin === "quality_first"
        ? ![81, 82].includes(row.source_version)
        : row.origin === "custody_first"
          ? row.source_version !== 82
          : true) ||
      !row.converted_at ||
      canonicalSql(this.objectSql("table", "schema_conversion_origin_v83") ?? "") !==
        canonicalSql(schemaConversionReceiptSql.slice(0, schemaConversionReceiptSql.indexOf(";"))) ||
      ["schema_conversion_origin_v83_no_update", "schema_conversion_origin_v83_no_delete"].some(
        (name) => canonicalSql(this.objectSql("trigger", name) ?? "") !== canonicalSql(migrationTrigger(83, name)),
      ) ||
      ["action_reservations_v83_quality_insert", "action_reservations_v83_quality_state"].some(
        (name) => canonicalSql(this.objectSql("trigger", name) ?? "") !== canonicalSql(migrationTrigger(83, name)),
      ) ||
      this.sqlite.query<{ count: number }, []>("SELECT count(*) AS count FROM schema_conversion_origin_v83").get()
        ?.count !== 1
    ) {
      throw new Error("Unsupported schema conversion origin receipt");
    }
  }

  private migrateCustodyLineage(): void {
    this.assertCustodyTopology();
    this.assertSqliteIntegrity();
    this.assertCustodyLiveReviewActions();
    this.sqlite.exec("PRAGMA foreign_keys = OFF; PRAGMA legacy_alter_table = ON");
    try {
      this.transaction(() => {
        this.assertCustodyTopology();
        this.assertSqliteIntegrity();
        this.assertCustodyLiveReviewActions();
        for (const migration of migrations.filter(({ version }) => version >= 78 && version <= 81)) {
          this.sqlite.exec(migration.sql);
        }
        this.sqlite.exec(migrations[81]!.sql);
        this.sqlite.exec(schemaConversionReceiptSql);
        this.sqlite.exec(qualityActionGateSql);
        this.insertConversionReceipt("custody_first", 82);
        this.assertLiveReviewSources();
        this.assertSqliteIntegrity();
        this.sqlite
          .query("INSERT INTO schema_migrations (version, applied_at) VALUES (83, ?)")
          .run(new Date().toISOString());
      });
    } finally {
      this.sqlite.exec("PRAGMA legacy_alter_table = OFF; PRAGMA foreign_keys = ON");
    }
  }

  private assertCustodyLiveReviewActions(): void {
    // The old custody lineage has no quality-source table: no live review action can be converted safely.
    const unsafe = this.sqlite
      .query<{ id: string }, []>(`SELECT action.id FROM action_reservations action
      JOIN review_publication_intents intent ON intent.id = action.publication_intent_id
      WHERE intent.channel = 'review' AND action.state IN
        ('PENDING','DEFERRED','RESERVED','POST_FENCED','AMBIGUOUS','RECONCILING') LIMIT 1`)
      .get();
    if (unsafe) throw new Error(`Unsealed live review publication action prevents schema migration: ${unsafe.id}`);
  }

  private sealLegacyPublicationForensics(): void {
    const rows = this.sqlite
      .query<
        {
          id: string;
          legacy_action_id: string | null;
          legacy_intent_id: string | null;
          legacy_job_id: string | null;
          job_snapshot_json: string | null;
          action_snapshot_json: string | null;
          intent_snapshot_json: string | null;
          classification: string;
        },
        []
      >(
        "SELECT id, legacy_action_id, legacy_intent_id, legacy_job_id, job_snapshot_json, action_snapshot_json, intent_snapshot_json, classification FROM legacy_publication_forensics_v49",
      )
      .all();
    for (const row of rows) {
      let action: Record<string, unknown> | undefined;
      let intent: Record<string, unknown> | undefined;
      let job: Record<string, unknown> | undefined;
      try {
        job = row.job_snapshot_json === null ? undefined : JSON.parse(row.job_snapshot_json);
        action = row.action_snapshot_json === null ? undefined : JSON.parse(row.action_snapshot_json);
        intent = row.intent_snapshot_json === null ? undefined : JSON.parse(row.intent_snapshot_json);
      } catch {
        // Malformed legacy evidence stays unprovable.
      }
      const body = typeof intent?.body === "string" ? intent.body : undefined;
      const markers = body?.match(publicationMarkerPattern) ?? [];
      const bodyDigest = body === undefined ? null : createHash("sha256").update(body).digest("hex");
      const markerDigest = markers.length === 1 ? createHash("sha256").update(markers[0]!).digest("hex") : null;
      const detail = action?.detail;
      const proof =
        detail !== null && typeof detail === "object" && !Array.isArray(detail)
          ? (detail as Record<string, unknown>)
          : undefined;
      const target =
        proof?.publicationTarget === "formal_review" || proof?.publicationTarget === "pr_comment"
          ? proof.publicationTarget
          : proof?.target === "formal_review" || proof?.target === "pr_comment"
            ? proof.target
            : null;
      let classification = row.classification;
      const exactEvidence =
        job?.id === row.legacy_job_id &&
        action?.id === row.legacy_action_id &&
        intent?.id === row.legacy_intent_id &&
        action?.job_id === row.legacy_job_id &&
        intent?.job_id === row.legacy_job_id &&
        action?.action_key === intent?.action_key &&
        action?.evidence_epoch === intent?.evidence_epoch &&
        action?.evidence_epoch === job?.evidence_epoch &&
        action?.repository_id === intent?.repository_id &&
        action?.pull_request_number === intent?.pull_request_number &&
        action?.repository_id === job?.repository_id &&
        action?.pull_request_number === job?.pull_request_number &&
        action?.head_sha === intent?.head_sha &&
        action?.head_sha === job?.head_sha &&
        intent?.base_sha === job?.base_sha &&
        intent?.review_config_id === job?.review_config_id &&
        intent?.policy_digest === job?.policy_digest &&
        markerDigest !== null &&
        proof?.markerDigest === markerDigest &&
        proof?.verdict === intent?.verdict &&
        target !== null;
      if (action?.state === "AMBIGUOUS" && exactEvidence) classification = "LEGACY_READ_ONLY_RECONCILING";
      else if (classification !== "LEGACY_PRE_FENCE_RETIRED") classification = "LEGACY_PUBLICATION_UNPROVABLE";
      this.sqlite
        .query(
          "UPDATE legacy_publication_forensics_v49 SET body_digest = ?, marker_digest = ?, publication_target = ?, classification = ? WHERE id = ?",
        )
        .run(bodyDigest, markerDigest, target, classification, row.id);
    }
  }

  private beginImmediate(): void {
    let failure: unknown;
    try {
      this.sqlite.exec("BEGIN IMMEDIATE");
      return;
    } catch (error) {
      if (!isSqliteBusy(error)) throw error;
      failure = error;
    }

    // Bound additional waiting after SQLite's normal busy timeout, not the body.
    const deadline = performance.now() + 1_000;
    const busyTimeout = this.sqlite.query<{ timeout: number }, []>("PRAGMA busy_timeout").get()!.timeout;
    let delay = 10;
    try {
      while (true) {
        const remaining = deadline - performance.now();
        if (remaining <= 0) throw failure;
        Atomics.wait(transactionRetryWait, 0, 0, Math.min(remaining, delay * (0.5 + Math.random() * 0.5)));
        const retryTimeout = Math.floor(deadline - performance.now());
        if (retryTimeout <= 0) throw failure;
        this.sqlite.exec(`PRAGMA busy_timeout = ${Math.min(busyTimeout, retryTimeout)}`);
        try {
          this.sqlite.exec("BEGIN IMMEDIATE");
          return;
        } catch (error) {
          if (!isSqliteBusy(error)) throw error;
          failure = error;
        }
        delay = Math.min(delay * 2, 100);
      }
    } finally {
      this.sqlite.exec(`PRAGMA busy_timeout = ${busyTimeout}`);
    }
  }

  transaction<T>(operation: () => T): T {
    const savepoint = `parang_tx_${this.transactionDepth}`;
    const nested = this.transactionDepth > 0;
    if (nested) this.sqlite.exec(`SAVEPOINT ${savepoint}`);
    else this.beginImmediate();
    this.transactionDepth += 1;
    try {
      const result = operation();
      if (result !== null && typeof result === "object" && typeof (result as { then?: unknown }).then === "function") {
        throw new TypeError("Database transactions must not return thenables");
      }
      this.sqlite.exec(nested ? `RELEASE SAVEPOINT ${savepoint}` : "COMMIT");
      return result;
    } catch (error) {
      try {
        if (nested) {
          this.sqlite.exec(`ROLLBACK TO SAVEPOINT ${savepoint}; RELEASE SAVEPOINT ${savepoint}`);
        } else {
          this.sqlite.exec("ROLLBACK");
        }
      } catch {
        // Preserve the operation or commit failure that initiated rollback.
      }
      throw error;
    } finally {
      this.transactionDepth -= 1;
    }
  }

  close(): void {
    this.sqlite.close();
  }
}
