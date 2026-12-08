import { Database } from "bun:sqlite";
import { expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ParangDatabase } from "../src/storage/database.js";
import { SCHEMA_VERSION } from "../src/storage/schema.js";

// Fresh schemas commit many migrations to disk; CI filesystem latency is not
// the behavior under test. Lock and reopening latency assertions remain strict.
const fileDatabaseTestTimeoutMs = 15_000;

async function until(check: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (check()) return;
    await Bun.sleep(10);
  }
  throw new Error("condition timed out");
}

test(
  "cached PRAGMA and RETURNING get results leave no pending writer or transaction",
  () => {
    const directory = mkdtempSync(join(tmpdir(), "parang-database-cursors-"));
    const path = join(directory, "state.sqlite");
    const database = new ParangDatabase(path);
    const other = new Database(path, { strict: true });
    try {
      other.exec("PRAGMA busy_timeout = 0; CREATE TABLE cursor_probe (value INTEGER)");
      const assertOtherCanWrite = (): void => {
        expect(database.sqlite.inTransaction).toBeFalse();
        expect(other.query("INSERT INTO cursor_probe VALUES (0)").run().changes).toBe(1);
      };
      assertOtherCanWrite();
      // Keep cached statements alive: GC/connection close must not be necessary.
      const journal = database.sqlite.query("PRAGMA journal_mode");
      const timeout = database.sqlite.query("PRAGMA busy_timeout");
      expect(journal.get()).toEqual({ journal_mode: "wal" });
      assertOtherCanWrite();
      expect(timeout.get()).toEqual({ timeout: 5000 });
      assertOtherCanWrite();
      const returning = database.sqlite.query<{ value: number }, []>(
        "INSERT INTO cursor_probe VALUES (1), (2) RETURNING value",
      );
      expect(returning.get()).toEqual({ value: 1 });
      assertOtherCanWrite();
      expect(database.transaction(() => database.transaction(() => returning.get()))).toEqual({ value: 1 });
      assertOtherCanWrite();
      const failure = new Error("rollback with a consumed RETURNING result");
      expect(() =>
        database.transaction(() => {
          returning.get();
          throw failure;
        }),
      ).toThrow(failure);
      assertOtherCanWrite();
      expect(other.query("SELECT value FROM cursor_probe WHERE value > 0 ORDER BY value").all()).toEqual([
        { value: 1 },
        { value: 1 },
        { value: 2 },
        { value: 2 },
      ]);
      expect(journal.all()).toEqual([{ journal_mode: "wal" }]);
      journal.finalize();
      expect(timeout.all()).toEqual([{ timeout: 5000 }]);
      timeout.finalize();
      returning.finalize();
      assertOtherCanWrite();
    } finally {
      other.close();
      database.close();
      rmSync(directory, { recursive: true, force: true });
    }
  },
  fileDatabaseTestTimeoutMs,
);

test(
  "a busy top-level BEGIN retries acquisition without replaying the transaction",
  async () => {
    const directory = mkdtempSync(join(tmpdir(), "parang-database-retry-"));
    const path = join(directory, "state.sqlite");
    const readyPath = join(directory, "writer-ready");
    const releasePath = join(directory, "writer-release");
    const database = new ParangDatabase(path);
    database.sqlite.exec("CREATE TABLE retry_probe (value INTEGER); PRAGMA busy_timeout = 10");
    const writer = Bun.spawn(
      [
        process.execPath,
        "-e",
        `import { Database } from "bun:sqlite";
      import { existsSync, writeFileSync } from "node:fs";
      const database = new Database(process.env.PARANG_TEST_DATABASE_PATH);
      database.exec("BEGIN IMMEDIATE");
      writeFileSync(process.env.PARANG_TEST_READY_PATH, "ready");
      while (!existsSync(process.env.PARANG_TEST_RELEASE_PATH)) await Bun.sleep(5);
      await Bun.sleep(50);
      database.exec("COMMIT");
      database.close();`,
      ],
      {
        env: {
          ...process.env,
          PARANG_TEST_DATABASE_PATH: path,
          PARANG_TEST_READY_PATH: readyPath,
          PARANG_TEST_RELEASE_PATH: releasePath,
        },
        stdout: "ignore",
        stderr: "inherit",
      },
    );
    const exec = database.sqlite.exec.bind(database.sqlite);
    let beginAttempts = 0;
    const execSpy = spyOn(database.sqlite, "exec").mockImplementation((sql) => {
      if (sql === "BEGIN IMMEDIATE") beginAttempts += 1;
      try {
        return exec(sql);
      } catch (error) {
        if (sql === "BEGIN IMMEDIATE") writeFileSync(releasePath, "release");
        throw error;
      }
    });
    try {
      await until(() => existsSync(readyPath));
      let calls = 0;
      expect(
        database.transaction(() => {
          calls += 1;
          database.sqlite.exec("INSERT INTO retry_probe VALUES (1)");
          database.transaction(() => database.sqlite.exec("INSERT INTO retry_probe VALUES (2)"));
          return "committed";
        }),
      ).toBe("committed");
      expect(beginAttempts).toBeGreaterThan(1);
      expect(calls).toBe(1);
      expect(database.sqlite.query("SELECT value FROM retry_probe ORDER BY value").all()).toEqual([
        { value: 1 },
        { value: 2 },
      ]);
      expect(database.sqlite.query("PRAGMA busy_timeout").get()).toEqual({ timeout: 10 });
      expect(await writer.exited).toBe(0);
    } finally {
      execSpy.mockRestore();
      database.close();
      writer.kill();
      await writer.exited;
      rmSync(directory, { recursive: true, force: true });
    }
  },
  fileDatabaseTestTimeoutMs,
);

test("busy transaction bodies roll back once and are never retried", () => {
  const database = new ParangDatabase(":memory:");
  database.sqlite.exec("CREATE TABLE retry_probe (value INTEGER)");
  const failure = Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
  let calls = 0;
  const execSpy = spyOn(database.sqlite, "exec");
  try {
    expect(() =>
      database.transaction(() => {
        calls += 1;
        database.sqlite.exec("INSERT INTO retry_probe VALUES (1)");
        throw failure;
      }),
    ).toThrow(failure);
    expect(calls).toBe(1);
    expect(execSpy.mock.calls.filter(([sql]) => sql === "BEGIN IMMEDIATE")).toHaveLength(1);
    expect(execSpy.mock.calls.filter(([sql]) => sql === "ROLLBACK")).toHaveLength(1);
    expect(database.sqlite.query("SELECT * FROM retry_probe").all()).toEqual([]);
    database.transaction(() => database.sqlite.exec("INSERT INTO retry_probe VALUES (2)"));
    expect(database.sqlite.query("SELECT value FROM retry_probe").all()).toEqual([{ value: 2 }]);
  } finally {
    execSpy.mockRestore();
    database.close();
  }
});

test.each([
  { emptyWal: false, synchronized: true },
  { emptyWal: true, synchronized: true },
  { emptyWal: false, synchronized: false },
])(
  "concurrent fresh initialization preserves provenance and applies each migration once (empty WAL=$emptyWal, barriers=$synchronized)",
  async ({ emptyWal, synchronized }) => {
    const directory = mkdtempSync(join(tmpdir(), "parang-database-concurrent-startup-"));
    const path = join(directory, "state.sqlite");
    if (emptyWal) {
      const empty = new Database(path);
      empty.exec("PRAGMA journal_mode = WAL");
      empty.close();
    }
    const children = Array.from({ length: synchronized ? 2 : 4 }, (_, index) =>
      Bun.spawn(
        [
          process.execPath,
          "-e",
          `import { existsSync, writeFileSync } from "node:fs";
           import { ParangDatabase } from ${JSON.stringify(new URL("../src/storage/database.ts", import.meta.url).href)};
           const transaction = ParangDatabase.prototype.transaction;
           let calls = 0;
           ParangDatabase.prototype.transaction = function (operation) {
             calls++;
             if (${synchronized} && calls <= 2) {
               writeFileSync(process.env.PARANG_TEST_BARRIER + "-ready-${index}-" + calls, "ready");
               const deadline = Date.now() + 10_000;
               while (!existsSync(process.env.PARANG_TEST_BARRIER + "-release-" + calls)) {
                 if (Date.now() >= deadline) throw new Error("startup barrier timed out");
                 Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
               }
             }
             return transaction.call(this, operation);
           };
           const database = new ParangDatabase(process.env.PARANG_TEST_DATABASE_PATH);
           database.close();`,
        ],
        {
          env: { ...process.env, PARANG_TEST_DATABASE_PATH: path, PARANG_TEST_BARRIER: join(directory, "barrier") },
          stdout: "pipe",
          stderr: "pipe",
        },
      ),
    );
    try {
      // Force both the absent-history initialization race and a stale migration
      // list: neither process can start migration 1 until both have read history.
      for (const phase of synchronized ? [1, 2] : []) {
        await until(() => [0, 1].every((index) => existsSync(join(directory, `barrier-ready-${index}-${phase}`))));
        writeFileSync(join(directory, `barrier-release-${phase}`), "release");
      }
      for (const child of children) {
        const stderr = await new Response(child.stderr).text();
        expect({ exitCode: await child.exited, stderr }).toEqual({ exitCode: 0, stderr: "" });
      }
      const database = new ParangDatabase(path);
      try {
        expect(
          database.sqlite.query("SELECT count(*) AS count, max(version) AS version FROM schema_migrations").get(),
        ).toEqual({ count: SCHEMA_VERSION, version: SCHEMA_VERSION });
        expect(database.sqlite.query("SELECT lane_limit FROM compute_environments WHERE id = 'local'").get()).toEqual({
          lane_limit: 3,
        });
        expect(
          database.sqlite.query("SELECT held FROM compute_admission_holds WHERE reason = 'local_confirmation'").get(),
        ).toEqual({ held: 0 });
        expect(
          database.sqlite.query("SELECT name FROM sqlite_master WHERE name = 'fresh_install_provenance'").get(),
        ).toBeNull();
        expect(database.sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
      } finally {
        database.close();
      }
    } finally {
      for (const child of children) child.kill();
      await Promise.all(children.map((child) => child.exited));
      rmSync(directory, { recursive: true, force: true });
    }
  },
  fileDatabaseTestTimeoutMs,
);

test.each(["user_version", "unrelated_table"])(
  "initialization without migration history does not infer fresh provenance from %s",
  (evidence) => {
    const directory = mkdtempSync(join(tmpdir(), "parang-database-existing-startup-"));
    const path = join(directory, "state.sqlite");
    const existing = new Database(path);
    existing.exec(evidence === "user_version" ? "PRAGMA user_version = 1" : "CREATE TABLE unrelated (value INTEGER)");
    existing.close();
    let database: ParangDatabase | undefined;
    try {
      database = new ParangDatabase(path);
      expect(database.sqlite.query("SELECT lane_limit FROM compute_environments WHERE id = 'local'").get()).toEqual({
        lane_limit: 0,
      });
      expect(
        database.sqlite.query("SELECT held FROM compute_admission_holds WHERE reason = 'local_confirmation'").get(),
      ).toEqual({ held: 1 });
      expect(
        database.sqlite.query("SELECT name FROM sqlite_master WHERE name = 'fresh_install_provenance'").get(),
      ).toBeNull();
    } finally {
      database?.close();
      rmSync(directory, { recursive: true, force: true });
    }
  },
  fileDatabaseTestTimeoutMs,
);

test(
  "reopening an established WAL database does not wait for another writer's transaction",
  async () => {
    const directory = mkdtempSync(join(tmpdir(), "parang-database-startup-"));
    const path = join(directory, "state.sqlite");
    const readyPath = join(directory, "writer-ready");
    const first = new ParangDatabase(path);
    first.close();
    const writer = Bun.spawn(
      [
        process.execPath,
        "-e",
        `import { Database } from "bun:sqlite";
       import { writeFileSync } from "node:fs";
       const database = new Database(process.env.PARANG_TEST_DATABASE_PATH);
       database.exec("BEGIN IMMEDIATE");
       writeFileSync(process.env.PARANG_TEST_READY_PATH, "ready");
       await Bun.sleep(10_000);`,
      ],
      {
        env: {
          ...process.env,
          PARANG_TEST_DATABASE_PATH: path,
          PARANG_TEST_READY_PATH: readyPath,
        },
        stdout: "ignore",
        stderr: "inherit",
      },
    );
    let reopened: ParangDatabase | undefined;
    try {
      await until(() => existsSync(readyPath));
      const startedAt = Date.now();
      reopened = new ParangDatabase(path);
      expect(Date.now() - startedAt).toBeLessThan(1_000);
    } finally {
      reopened?.close();
      writer.kill();
      await writer.exited;
      rmSync(directory, { recursive: true, force: true });
    }
  },
  fileDatabaseTestTimeoutMs,
);
