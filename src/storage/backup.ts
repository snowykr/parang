import { Database } from "bun:sqlite";
import { mkdir, open, rename, rm, stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";

function sqliteString(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}
async function removeWalSidecars(path: string): Promise<void> {
  await Promise.all([rm(`${path}-wal`, { force: true }), rm(`${path}-shm`, { force: true })]);
}

async function requireRegularFile(path: string): Promise<void> {
  const metadata = await stat(path);
  if (!metadata.isFile()) throw new TypeError(`SQLite backup is not a regular file: ${path}`);
}
async function validateAndSync(path: string): Promise<void> {
  const database = new Database(path, { readonly: true, strict: true });
  try {
    const integrity = database.query<{ integrity_check: string }, []>("PRAGMA integrity_check").get();
    if (integrity?.integrity_check !== "ok") throw new Error(`SQLite backup integrity check failed: ${path}`);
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

async function replaceAtomically(temporary: string, target: string): Promise<void> {
  try {
    await validateAndSync(temporary);
    await rename(temporary, target);
    await removeWalSidecars(target);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

/** Creates a transactionally consistent SQLite backup without copying WAL sidecar files. */
export async function backupSqlite(database: Database, destination: string): Promise<void> {
  const target = resolve(destination);
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  const temporary = `${target}.backup-${process.pid}-${crypto.randomUUID()}`;
  try {
    database.exec(`VACUUM INTO ${sqliteString(temporary)}`);
    await replaceAtomically(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

/** Restores a SQLite backup atomically after validating it can be opened by SQLite. The destination must not be open elsewhere. */
export async function restoreSqlite(backup: string, destination: string): Promise<void> {
  const source = resolve(backup);
  const target = resolve(destination);
  if (source === target) throw new TypeError("SQLite backup and restore destination must differ");
  await requireRegularFile(source);
  await mkdir(dirname(target), { recursive: true, mode: 0o700 });
  const temporary = `${target}.restore-${process.pid}-${crypto.randomUUID()}`;
  const database = new Database(source, { readonly: true, strict: true });
  try {
    database.exec(`VACUUM INTO ${sqliteString(temporary)}`);
  } finally {
    database.close();
  }
  await replaceAtomically(temporary, target);
}
