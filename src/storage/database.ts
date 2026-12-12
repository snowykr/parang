import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { COMPUTE_ENVIRONMENT_SCHEMA_VERSION, migrations, SCHEMA_VERSION } from "./schema.js";

const publicationMarkerPattern = /<!-- parang:[A-Za-z0-9._:-]+ -->/g;
const sqliteRetryWait = new Int32Array(new SharedArrayBuffer(4));

function isSqliteBusy(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  const { code, errcode, message } = error as { code?: unknown; errcode?: unknown; message?: unknown };
  return (
    (typeof code === "string" && /^SQLITE_(BUSY|LOCKED)(_|$)/.test(code)) ||
    (typeof errcode === "number" && ((errcode & 0xff) === 5 || (errcode & 0xff) === 6)) ||
    (typeof message === "string" && /\b(database|database table|database schema) is (locked|busy)\b/i.test(message))
  );
}

/** The database is missing, or its schema is not the one this code reads and writes. */
export class DatabaseSchemaError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DatabaseSchemaError";
  }
}

export class ParangDatabase {
  readonly sqlite: Database;
  private transactionDepth = 0;
  private dashboardConfirmationReader: Database | null | undefined;

  /**
   * Opens the deployment's database as the daemon and the review worker share
   * it, for a process that runs beside them (the CLI on the host): the same
   * pragmas and transactions, but it never creates the file, changes its
   * journal mode or migrates. A schema other than this code's is refused.
   */
  static openExisting(path: string): ParangDatabase {
    let sqlite: Database;
    try {
      sqlite = new Database(path, { readwrite: true, create: false, strict: true });
    } catch (error) {
      throw new DatabaseSchemaError(
        `Cannot open the Parang database ${path}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    try {
      sqlite.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
      const table = sqlite
        .query<{ name: string }, []>(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'",
        )
        .get();
      const applied =
        table === null
          ? []
          : sqlite.query<{ version: number }, []>("SELECT version FROM schema_migrations ORDER BY version").all();
      const current = applied.length === SCHEMA_VERSION && applied.every((row, index) => row.version === index + 1);
      if (!current) {
        const version = applied.at(-1)?.version ?? 0;
        throw new DatabaseSchemaError(
          `The database ${path} has schema version ${version}; this Parang reads version ${SCHEMA_VERSION}. ` +
            "Run the parang of the deployed version; only the daemon migrates the database.",
        );
      }
    } catch (error) {
      sqlite.close();
      throw error;
    }
    return new ParangDatabase(path, sqlite);
  }

  constructor(path: string, existing?: Database) {
    if (existing !== undefined) {
      this.sqlite = existing;
      return;
    }
    this.sqlite = new Database(path, { create: true, strict: true });
    this.sqlite.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    const journalMode = this.sqlite.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode;
    if (journalMode?.toLowerCase() !== "wal") this.execWithBusyRetry("PRAGMA journal_mode = WAL");
    this.migrate();
  }

  private migrate(): void {
    // Established databases must open without competing for the writer lock.
    if (
      this.sqlite.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'").get() ===
      null
    ) {
      this.transaction(() => {
        // Inspect and record emptiness under the same write lock, before any
        // incremental migration can commit. Another opener may have initialized
        // the database while we waited; only the first empty initialization is fresh.
        const fresh =
          this.sqlite
            .query<{ count: number }, []>("SELECT count(*) AS count FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'")
            .get()!.count === 0 &&
          this.sqlite.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version === 0;
        this.sqlite.exec(
          "CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);",
        );
        if (fresh) {
          this.sqlite.exec(
            `CREATE TABLE fresh_install_provenance (version INTEGER PRIMARY KEY CHECK (version = ${COMPUTE_ENVIRONMENT_SCHEMA_VERSION}));
             INSERT INTO fresh_install_provenance VALUES (${COMPUTE_ENVIRONMENT_SCHEMA_VERSION});`,
          );
        }
      });
    }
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
    for (const migration of migrations) {
      if (appliedVersions.has(migration.version)) continue;
      const rewritesSchema = migration.version === 72 || migration.version === 108;
      if (rewritesSchema) this.sqlite.exec("PRAGMA foreign_keys = OFF; PRAGMA legacy_alter_table = ON");
      try {
        this.transaction(() => {
          // A concurrent opener may have committed this migration since our read.
          if (
            this.sqlite.query("SELECT version FROM schema_migrations WHERE version = ?").get(migration.version) !== null
          )
            return;
          this.sqlite.exec(migration.sql);
          if (migration.version === 108 && this.sqlite.query("PRAGMA foreign_key_check").all().length !== 0)
            throw new Error("Remote checkout block migration violated foreign key integrity");
          if (migration.version === 49) this.sealLegacyPublicationForensics();
          if (
            migration.version === COMPUTE_ENVIRONMENT_SCHEMA_VERSION &&
            this.sqlite
              .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'fresh_install_provenance'")
              .get() !== null
          ) {
            const fresh = this.sqlite
              .query("SELECT version FROM fresh_install_provenance WHERE version = ?")
              .get(COMPUTE_ENVIRONMENT_SCHEMA_VERSION);
            if (fresh !== null) {
              this.sqlite.exec(
                "UPDATE compute_environments SET lane_limit = 3 WHERE id = 'local'; " +
                  "UPDATE compute_admission_holds SET held = 0 WHERE reason = 'local_confirmation';",
              );
            }
            // Defaults, provenance consumption and version 106 commit together.
            this.sqlite.exec("DROP TABLE fresh_install_provenance;");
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

  // Retry only lock acquisition, never a transaction body or migration.
  private execWithBusyRetry(sql: string): void {
    let failure: unknown;
    try {
      this.sqlite.exec(sql);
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
        Atomics.wait(sqliteRetryWait, 0, 0, Math.min(remaining, delay * (0.5 + Math.random() * 0.5)));
        const retryTimeout = Math.floor(deadline - performance.now());
        if (retryTimeout <= 0) throw failure;
        this.sqlite.exec(`PRAGMA busy_timeout = ${Math.min(busyTimeout, retryTimeout)}`);
        try {
          this.sqlite.exec(sql);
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

  /** A display-cache miss must not abort a webhook's authority transaction. */
  tryWithoutBusyWait<T>(operation: () => T): T | undefined {
    try {
      return this.withoutBusyWait(operation);
    } catch (error) {
      if (!isSqliteBusy(error)) throw error;
      return undefined;
    }
  }

  /** Run a synchronous optional write without waiting for another SQLite writer. */
  withoutBusyWait<T>(operation: () => T): T {
    const timeout = this.sqlite.query<{ timeout: number }, []>("PRAGMA busy_timeout").get()!.timeout;
    this.sqlite.exec("PRAGMA busy_timeout = 0");
    try {
      return operation();
    } finally {
      this.sqlite.exec(`PRAGMA busy_timeout = ${timeout}`);
    }
  }

  transaction<T>(operation: () => T): T {
    const savepoint = `parang_tx_${this.transactionDepth}`;
    const nested = this.transactionDepth > 0;
    if (nested) this.sqlite.exec(`SAVEPOINT ${savepoint}`);
    else this.execWithBusyRetry("BEGIN IMMEDIATE");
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

  /** Read through an independent autocommit connection, never the owner's WAL snapshot. */
  currentDashboardConfirmation(path: string, repositoryId: string, pullRequestNumber: number): string | null {
    if (this.dashboardConfirmationReader === undefined) {
      // A failed open disables this optional cache until the owner is reopened.
      this.dashboardConfirmationReader = null;
      this.dashboardConfirmationReader = new Database(path, { readonly: true, strict: true });
    }
    const reader = this.dashboardConfirmationReader;
    if (!reader) throw new Error("Dashboard confirmation reader unavailable");
    return (
      reader
        .query<{ confirmation_id: string | null }, [string, number]>(
          `SELECT confirmation_id FROM dashboard_current_heads
           WHERE repository_id = ? AND pull_request_number = ?
             AND confirmed_at IS NOT NULL AND committed_generation = generation`,
        )
        .get(repositoryId, pullRequestNumber)?.confirmation_id ?? null
    );
  }

  close(): void {
    try {
      this.dashboardConfirmationReader?.close();
    } finally {
      this.sqlite.close();
    }
  }
}
