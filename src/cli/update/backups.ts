import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, copyFile, mkdir, open, readdir, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { writeFileAtomic } from "./env-file.js";
import { checkDatabase, type PublishedHead, schemaVersion, vacuumInto, withDatabase } from "./live-db.js";
import type { SourceInfo } from "./source-tree.js";
import { UpdateError } from "./system.js";

export const BACKUP_DATABASE = "parang.sqlite";
export const BACKUP_STAGER = "parang-stage-runtime";
export const BACKUP_ENV_FILE = "parang.env";
const META = "meta.json";
export const KEEP_BACKUPS = 3;

/** What a backup restores: the version that ran when it was taken, and that version's database. */
export interface BackupMeta {
  readonly format: 1;
  readonly id: string;
  /** Taken while both units were stopped. Anything published after this is unknown to the copy. */
  readonly createdAt: string;
  readonly databasePath: string;
  readonly envFile: string;
  readonly stagerPath: string;
  readonly previous: SourceInfo & { readonly schemaVersion: number; readonly stagerSha256: string };
  /** The concurrency target before the update held it at 0 (null: none saved). The copy itself holds 0. */
  readonly savedConcurrency: number | null;
  readonly target: SourceInfo & { readonly tag: string | null; readonly schemaVersion: number };
  /** Set when the update that took the backup completed. Only such a backup is a rollback target. */
  readonly completedAt?: string;
  /** When a rollback last restored this backup. */
  readonly restoredAt?: string;
  /**
   * The backup whose update made the deployment this backup was taken from (null: none on record).
   * After a rollback restores this backup, that is the update the running deployment came from.
   */
  readonly parent: string | null;
}

export async function sha256File(path: string): Promise<string> {
  return createHash("sha256")
    .update(await readFile(path))
    .digest("hex");
}

async function syncFile(path: string): Promise<void> {
  const handle = await open(path, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * Takes the real backup, with both units stopped: a VACUUM INTO copy of the database checked with
 * integrity_check, the stager and the environment file. meta.json is written last, so a directory
 * without it is an interrupted backup and is never listed.
 */
export async function createBackup(
  backupsDir: string,
  meta: Omit<BackupMeta, "format" | "createdAt" | "previous" | "parent"> & {
    readonly previous: SourceInfo & { readonly schemaVersion: number };
  },
): Promise<BackupMeta> {
  const directory = join(backupsDir, meta.id);
  await rm(directory, { recursive: true, force: true });
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const database = join(directory, BACKUP_DATABASE);
  const partial = `${database}.partial`;
  await vacuumInto(meta.databasePath, partial);
  const check = checkDatabase(partial);
  if (check.integrity !== "ok") throw new UpdateError(`The backup failed integrity_check: ${check.integrity}`);
  await syncFile(partial);
  await chmod(partial, 0o600);
  await rename(partial, database);
  // The schema of the copy itself, not of the preflight: that is what a rollback must start.
  const backupSchema = withDatabase(database, schemaVersion);
  await copyFile(meta.stagerPath, join(directory, BACKUP_STAGER));
  await copyFile(meta.envFile, join(directory, BACKUP_ENV_FILE));
  const complete: BackupMeta = {
    format: 1,
    ...meta,
    parent: await readHead(backupsDir),
    createdAt: new Date().toISOString(),
    previous: { ...meta.previous, schemaVersion: backupSchema, stagerSha256: await sha256File(meta.stagerPath) },
  };
  await writeFileAtomic(join(directory, META), `${JSON.stringify(complete, null, 2)}\n`, 0o600);
  return complete;
}

/** Backups of completed updates, newest first: the ones a rollback can return to. */
export async function listBackups(backupsDir: string): Promise<BackupMeta[]> {
  return (await listAllBackups(backupsDir)).filter((meta) => meta.completedAt !== undefined);
}

async function markBackup(backupsDir: string, id: string, field: "completedAt" | "restoredAt"): Promise<void> {
  const meta = await readBackup(backupsDir, id);
  // An update completes once; a backup can be restored again.
  if (field === "completedAt" && meta.completedAt !== undefined) return;
  await writeFileAtomic(
    join(backupsDir, id, META),
    `${JSON.stringify({ ...meta, [field]: new Date().toISOString() }, null, 2)}\n`,
    0o600,
  );
}

/** Records that the update that took this backup completed. */
export const markBackupCompleted = (backupsDir: string, id: string): Promise<void> =>
  markBackup(backupsDir, id, "completedAt");

/** Records that a completed rollback restored this backup. */
export const markBackupRestored = (backupsDir: string, id: string): Promise<void> =>
  markBackup(backupsDir, id, "restoredAt");

const HEAD = "head.json";
const PUBLISHED_HEADS = "published-heads.jsonl";

/**
 * The backup whose update made the running deployment: set when an update completes, and to the
 * restored backup's `parent` when a rollback completes. A plain `--rollback` restores it, which is
 * one step back along the deployment's own history, never into a timeline a rollback discarded.
 */
export async function readHead(backupsDir: string): Promise<string | null> {
  const path = join(backupsDir, HEAD);
  if (!existsSync(path)) return null;
  return (JSON.parse(await readFile(path, "utf8")) as { backup: string | null }).backup;
}

export async function writeHead(backupsDir: string, backup: string | null): Promise<void> {
  await mkdir(backupsDir, { recursive: true, mode: 0o700 });
  await writeFileAtomic(join(backupsDir, HEAD), `${JSON.stringify({ backup, at: new Date().toISOString() })}\n`, 0o600);
}

/**
 * Appends heads a rollback collected before replacing the database that knew they were published.
 * The file is append-only and never pruned: GitHub has one history, so a head published once must
 * never be run again by any restored database.
 */
export async function recordPublishedHeads(
  backupsDir: string,
  heads: readonly PublishedHead[],
  rollbackId: string,
): Promise<void> {
  const recorded = await readPublishedHeads(backupsDir);
  const known = new Set(recorded.heads.map(headKey));
  const fresh = heads.filter((head) => !known.has(headKey(head)));
  if (fresh.length === 0 && recorded.intactBytes === recorded.bytes) return;
  await mkdir(backupsDir, { recursive: true, mode: 0o700 });
  const collectedAt = new Date().toISOString();
  const lines = `${recorded.endsWithNewline ? "" : "\n"}${fresh.map((head) => `${JSON.stringify({ ...head, collectedAt, rollbackId })}\n`).join("")}`;
  const handle = await open(join(backupsDir, PUBLISHED_HEADS), "a", 0o600);
  try {
    // A torn last line is cut off: its rollback died before it replaced the database, so whoever
    // runs next collects those heads again.
    if (recorded.intactBytes < recorded.bytes) await handle.truncate(recorded.intactBytes);
    await handle.appendFile(lines);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

const headKey = (head: PublishedHead): string => `${head.repositoryId}:${head.pullRequestNumber}:${head.headSha}`;

/**
 * The heads earlier rollbacks collected. A last line that does not parse is a torn append and is
 * left out; any other line that does not parse makes this refuse, naming the file and the line.
 */
export async function readPublishedHeads(backupsDir: string): Promise<{
  readonly heads: PublishedHead[];
  readonly bytes: number;
  readonly intactBytes: number;
  readonly endsWithNewline: boolean;
}> {
  const path = join(backupsDir, PUBLISHED_HEADS);
  if (!existsSync(path)) return { heads: [], bytes: 0, intactBytes: 0, endsWithNewline: true };
  const text = await readFile(path, "utf8");
  const bytes = Buffer.byteLength(text);
  const lines = text.split("\n");
  const heads: PublishedHead[] = [];
  let intactBytes = 0;
  for (const [index, line] of lines.entries()) {
    const last = index === lines.length - 1;
    if (line.trim() === "") {
      if (!last) intactBytes += Buffer.byteLength(line) + 1;
      continue;
    }
    let head: PublishedHead;
    try {
      head = JSON.parse(line) as PublishedHead;
    } catch {
      if (last) break;
      throw new UpdateError(
        `${path} line ${index + 1} is not a JSON record; repair or remove that line (it lists heads already published on GitHub)`,
      );
    }
    const { repositoryId, pullRequestNumber, headSha, publishedAt, state } = head;
    heads.push({ repositoryId, pullRequestNumber, headSha, publishedAt, state });
    intactBytes += Buffer.byteLength(line) + (last ? 0 : 1);
  }
  return { heads, bytes, intactBytes, endsWithNewline: intactBytes === 0 || text.slice(0, intactBytes).endsWith("\n") };
}

/** Removes the backup of an update that did not complete: what it holds is what runs again. */
export async function removeBackup(backupsDir: string, id: string): Promise<void> {
  await rm(join(backupsDir, id), { recursive: true, force: true });
}

async function listAllBackups(backupsDir: string): Promise<BackupMeta[]> {
  if (!existsSync(backupsDir)) return [];
  const metas: BackupMeta[] = [];
  for (const entry of await readdir(backupsDir)) {
    const path = join(backupsDir, entry, META);
    if (!existsSync(path)) continue;
    metas.push(JSON.parse(await readFile(path, "utf8")) as BackupMeta);
  }
  return metas.sort((left, right) => right.createdAt.localeCompare(left.createdAt));
}

export async function readBackup(backupsDir: string, id: string): Promise<BackupMeta> {
  const path = join(backupsDir, id, META);
  if (!existsSync(path)) throw new UpdateError(`No complete backup ${id} in ${backupsDir}`);
  return JSON.parse(await readFile(path, "utf8")) as BackupMeta;
}

/** Keeps the backups of the newest `keep` completed updates. */
/**
 * Keeps the steps a plain `--rollback` takes back first, the head and its `parent` chain (at most
 * `keep` of them, so a long straight history still ages out), then the newest other backups of
 * completed updates up to `keep` in all.
 */
export async function pruneBackups(backupsDir: string, keep = KEEP_BACKUPS): Promise<string[]> {
  const backups = await listBackups(backupsDir);
  const byId = new Map(backups.map((meta) => [meta.id, meta]));
  const kept = new Set<string>();
  for (
    let id = await readHead(backupsDir);
    id !== null && byId.has(id) && !kept.has(id) && kept.size < keep;
    id = byId.get(id)!.parent
  )
    kept.add(id);
  for (const meta of backups) if (kept.size < keep) kept.add(meta.id);
  const removed: string[] = [];
  for (const meta of backups) {
    if (kept.has(meta.id)) continue;
    await rm(join(backupsDir, meta.id), { recursive: true, force: true });
    removed.push(meta.id);
  }
  return removed;
}

/**
 * Replaces the database file with a copy of `source`. Both units must be stopped. The database is
 * checkpointed first so that no WAL of the replaced file survives next to the restored one.
 */
export async function restoreDatabase(source: string, databasePath: string): Promise<void> {
  const partial = `${databasePath}.restore-${process.pid}`;
  await vacuumInto(source, partial);
  const check = checkDatabase(partial);
  if (check.integrity !== "ok") throw new UpdateError(`The restored copy failed integrity_check: ${check.integrity}`);
  await syncFile(partial);
  await chmod(partial, 0o600);
  withDatabase(databasePath, (database) => database.exec("PRAGMA wal_checkpoint(TRUNCATE)"));
  await rename(partial, databasePath);
  await Promise.all([rm(`${databasePath}-wal`, { force: true }), rm(`${databasePath}-shm`, { force: true })]);
}
