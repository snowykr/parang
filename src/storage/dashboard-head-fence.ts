import { createHash, randomUUID } from "node:crypto";
import { linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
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
  return { key, directory, path: join(directory, key) };
}

export function readDashboardHeadFence(
  database: ParangDatabase,
  repositoryId: string,
  pullRequestNumber: number,
): string | undefined {
  try {
    const target = location(database, repositoryId, pullRequestNumber);
    if (!target.path) return memoryFences.get(database)?.get(target.key);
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

export function writeDashboardHeadFence(
  database: ParangDatabase,
  repositoryId: string,
  pullRequestNumber: number,
): { nonce: string; previous: string | undefined } | undefined {
  let temporary: string | undefined;
  let displaced: string | undefined;
  try {
    const target = location(database, repositoryId, pullRequestNumber);
    const nonce = randomUUID();
    if (!target.path || !target.directory) {
      let fences = memoryFences.get(database);
      if (!fences) {
        fences = new Map();
        memoryFences.set(database, fences);
      }
      const previous = fences.get(target.key);
      fences.set(target.key, nonce);
      return { nonce, previous };
    }
    mkdirSync(target.directory, { recursive: true, mode: 0o700 });
    temporary = join(target.directory, `.${randomUUID()}`);
    writeFileSync(temporary, nonce, { flag: "wx", mode: 0o600 });
    // Carry a conflict only across the exact nonce displaced here. Do not
    // overwrite another process that installed a new token in the gap.
    let previous: string | undefined;
    const oldPath = `${temporary}.previous`;
    try {
      renameSync(target.path, oldPath);
      displaced = oldPath;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (displaced) previous = readFileSync(displaced, "utf8");
    linkSync(temporary, target.path);
    return { nonce, previous };
  } catch {
    return undefined;
  } finally {
    for (const path of [temporary, displaced]) {
      if (!path) continue;
      try {
        unlinkSync(path);
      } catch {
        // A failed write or rename may have left no temporary file.
      }
    }
  }
}
