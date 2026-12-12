import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ParangDatabase } from "./database.js";

// In-memory databases are private to their connection. File-backed databases use
// a disposable sibling directory shared by independently opened connections.
const memoryFences = new WeakMap<ParangDatabase, Map<string, string>>();

function location(database: ParangDatabase, repositoryId: string, pullRequestNumber: number) {
  const key = createHash("sha256")
    .update(JSON.stringify([repositoryId, pullRequestNumber]))
    .digest("hex");
  const main = database.sqlite
    .query<{ file: string }, []>("PRAGMA database_list")
    .all()
    .find((row) => row.file);
  if (!main) return { key };
  const directory = join(
    dirname(main.file),
    `.${createHash("sha256").update(main.file).digest("hex")}.dashboard-heads`,
  );
  return { key, directory, path: join(directory, key), databasePath: main.file };
}

// A separate connection is essential: the caller may hold a WAL snapshot that
// predates both a replacement confirmation and the marker cleanup.
function currentConfirmation(
  databasePath: string,
  repositoryId: string,
  pullRequestNumber: number,
  existing?: Database | null,
): string | null {
  if (existing === null) throw new Error("Unable to open fresh dashboard confirmation reader");
  const connection = existing ?? new Database(databasePath, { readonly: true, strict: true });
  try {
    return (
      connection
        .query<{ confirmation_id: string | null }, [string, number]>(
          "SELECT confirmation_id FROM dashboard_current_heads WHERE repository_id = ? AND pull_request_number = ?",
        )
        .get(repositoryId, pullRequestNumber)?.confirmation_id ?? null
    );
  } finally {
    if (!existing) connection.close();
  }
}

// Reuse one connection for a projection, but never hold a read transaction:
// every confirmation check must see a fresh committed SQLite snapshot.
export function withDashboardHeadFenceReader<T>(database: ParangDatabase, read: (reader: Database | null) => T): T {
  let reader: Database | null = null;
  try {
    const path = location(database, "", 0).databasePath;
    if (path) reader = new Database(path, { readonly: true, strict: true });
  } catch {
    // A missing reader makes file-backed confirmation checks fail closed.
  }
  try {
    return read(reader);
  } finally {
    reader?.close();
  }
}

function pruneMarkers(target: ReturnType<typeof location>, repositoryId: string, pullRequestNumber: number): void {
  if (!target.directory || !target.databasePath) return;
  try {
    // List first: an ID in this list must already have been committed before
    // the fresh read below. Confirmation IDs are never reused.
    const prefix = `${target.key}.`;
    const names = readdirSync(target.directory).filter(
      (name) => name.startsWith(prefix) && /^[a-f0-9]{32}$/.test(name.slice(prefix.length)),
    );
    if (!names.length) return;
    const current = currentConfirmation(target.databasePath, repositoryId, pullRequestNumber);
    for (const name of names) {
      if (name.slice(prefix.length) !== current) {
        try {
          unlinkSync(join(target.directory, name));
        } catch {
          // Another connection may already have removed it.
        }
      }
    }
  } catch {
    // Failure to establish a fresh view or remove a marker must fail closed.
  }
}

// A WAL reader can see the prior confirmation while another writer is
// committing its replacement. A marker for that immutable ID cannot retire
// the replacement, even when the replacement commits before the file write.
export function revokeDashboardConfirmation(
  database: ParangDatabase,
  repositoryId: string,
  pullRequestNumber: number,
  confirmationId: string,
): boolean {
  if (!/^[a-f0-9]{32}$/.test(confirmationId)) return false;
  try {
    const target = location(database, repositoryId, pullRequestNumber);
    if (target.path && target.databasePath) {
      // Never create a marker for an uncommitted confirmation: cleaners only
      // retain the ID visible on a fresh connection.
      if (currentConfirmation(target.databasePath, repositoryId, pullRequestNumber) !== confirmationId) return false;
      try {
        writeFileSync(`${target.path}.${confirmationId}`, "", { flag: "wx", mode: 0o600 });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      pruneMarkers(target, repositoryId, pullRequestNumber);
    } else memoryFences.get(database)?.set(confirmationId, "revoked");
    return true;
  } catch {
    return false;
  }
}

export function readDashboardHeadFence(
  database: ParangDatabase,
  repositoryId: string,
  pullRequestNumber: number,
  confirmationId?: string,
  freshReader?: Database | null,
): string | undefined {
  try {
    const target = location(database, repositoryId, pullRequestNumber);
    if (confirmationId !== undefined) {
      if (!/^[a-f0-9]{32}$/.test(confirmationId)) return undefined;
      if (
        target.path
          ? statSync(`${target.path}.${confirmationId}`, { throwIfNoEntry: false })
          : memoryFences.get(database)?.has(confirmationId)
      )
        return undefined;
    }
    if (!target.path) return memoryFences.get(database)?.get(target.key);
    if (
      confirmationId !== undefined &&
      (!target.databasePath ||
        currentConfirmation(target.databasePath, repositoryId, pullRequestNumber, freshReader) !== confirmationId)
    )
      return undefined;
    const value = readFileSync(target.path, "utf8");
    return /^[0-9a-f-]{36}$/.test(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

// Replacing a nonce needs free space for a new file. Removing a stale
// token does not, and is safe even if a concurrent read just replaced it:
// the only possible effect is to withhold that confirmation from Overview.
export function discardDashboardHeadFence(
  database: ParangDatabase,
  repositoryId: string,
  pullRequestNumber: number,
): boolean {
  try {
    const target = location(database, repositoryId, pullRequestNumber);
    if (target.path) unlinkSync(target.path);
    else memoryFences.get(database)?.delete(target.key);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

// SQLite orders successful captures. Only a failed capture invalidates this
// epoch. Never move the current token aside or reinstall a token once removed.
export function writeDashboardHeadFence(
  database: ParangDatabase,
  repositoryId: string,
  pullRequestNumber: number,
): string | undefined {
  let temporary: string | undefined;
  try {
    const target = location(database, repositoryId, pullRequestNumber);
    pruneMarkers(target, repositoryId, pullRequestNumber);
    const current = readDashboardHeadFence(database, repositoryId, pullRequestNumber);
    if (current) return current;
    const nonce = randomUUID();
    if (!target.path || !target.directory) {
      let fences = memoryFences.get(database);
      if (!fences) {
        fences = new Map();
        memoryFences.set(database, fences);
      }
      fences.set(target.key, nonce);
      return nonce;
    }
    mkdirSync(target.directory, { recursive: true, mode: 0o700 });
    temporary = join(target.directory, `.${randomUUID()}`);
    writeFileSync(temporary, nonce, { flag: "wx", mode: 0o600 });
    linkSync(temporary, target.path);
    return nonce;
  } catch {
    return undefined;
  } finally {
    if (temporary) {
      try {
        unlinkSync(temporary);
      } catch {
        // A failed write or rename may have left no temporary file.
      }
    }
  }
}
