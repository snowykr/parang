import { ParangDatabase } from "../../storage/database.js";
import { checkDatabase, schemaVersion, withDatabase } from "./live-db.js";

/**
 * Migrates a copy of a deployment's database with this code, as the control plane would at its
 * first start. `parang update` runs it from the target source tree during preflight.
 */
export function migrateDatabaseCopy(path: string) {
  const before = withDatabase(path, (database) => ({
    fromVersion: schemaVersion(database),
    foreignKeyViolationsBefore: database.query("PRAGMA foreign_key_check").all().length,
  }));
  const started = performance.now();
  new ParangDatabase(path).close();
  const durationMs = Math.round(performance.now() - started);
  const after = checkDatabase(path);
  return {
    ...before,
    toVersion: withDatabase(path, schemaVersion),
    durationMs,
    integrity: after.integrity,
    foreignKeyViolations: after.foreignKeyViolations,
  };
}
