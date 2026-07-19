import { Database } from "bun:sqlite";
import { SCHEMA_VERSION, migrations } from "./schema.js";

export class ParangDatabase {
  readonly sqlite: Database;
  private transactionDepth = 0;

  constructor(path: string) {
    this.sqlite = new Database(path, { create: true, strict: true });
    this.sqlite.exec("PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
    this.migrate();
  }

  private migrate(): void {
    this.sqlite.exec("CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);");
    const applied = this.sqlite.query<{ version: number }, []>("SELECT version FROM schema_migrations ORDER BY version").all();
    const appliedVersions = new Set(applied.map((row) => row.version));
    const expectedVersions = migrations.map((migration) => migration.version);
    if (expectedVersions.length !== SCHEMA_VERSION || expectedVersions.some((version, index) => version !== index + 1)) {
      throw new Error("Schema migrations must be contiguous and match SCHEMA_VERSION");
    }
    if (applied.some((row, index) => row.version !== index + 1 || row.version > SCHEMA_VERSION)) {
      throw new Error("Database schema version is unsupported or has missing migrations");
    }
    for (const migration of migrations) {
      if (appliedVersions.has(migration.version)) continue;
      this.transaction(() => {
        this.sqlite.exec(migration.sql);
        this.sqlite.query("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)")
          .run(migration.version, new Date().toISOString());
      });
    }
  }

  transaction<T>(operation: () => T): T {
    const savepoint = `parang_tx_${this.transactionDepth}`;
    const nested = this.transactionDepth > 0;
    this.sqlite.exec(nested ? `SAVEPOINT ${savepoint}` : "BEGIN IMMEDIATE");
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
