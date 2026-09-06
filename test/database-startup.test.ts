import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ParangDatabase } from "../src/storage/database.js";

async function until(check: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (check()) return;
    await Bun.sleep(10);
  }
  throw new Error("condition timed out");
}

test("reopening an established WAL database does not wait for another writer's transaction", async () => {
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
});
