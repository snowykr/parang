import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCliControl, createLocalControlService, deploymentEnvironment } from "../src/cli/local-control.js";
import { ConfigError } from "../src/config/load.js";
import { ControlError } from "../src/control/protocol.js";
import { DatabaseSchemaError, ParangDatabase } from "../src/storage/database.js";
import { SCHEMA_VERSION } from "../src/storage/schema.js";

async function withDirectory<T>(run: (directory: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), "parang-local-control-"));
  try {
    return await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test("the host deployment is the units' environment file under this shell's variables", async () => {
  await withDirectory(async (directory) => {
    // Without a file the shell is the whole environment.
    expect(deploymentEnvironment({ HOME: directory, PARANG_DATABASE_PATH: "/db" })).toEqual({
      HOME: directory,
      PARANG_DATABASE_PATH: "/db",
    });
    // The default file is the user units' ~/.config/parang/parang.env.
    await Bun.write(
      join(directory, ".config", "parang", "parang.env"),
      "# comment\nPARANG_DATABASE_PATH=/home/db.sqlite\nexport PARANG_CONFIG_PATH='/home/config.toml'\nPARANG_GITHUB_USER_TOKEN=\"t\"\n",
    );
    expect(
      deploymentEnvironment({ HOME: directory, PARANG_CONFIG_PATH: "/shell.toml", PARANG_DATABASE_PATH: "" }),
    ).toEqual({
      HOME: directory,
      // An empty shell variable counts as unset; a set one wins over the file.
      PARANG_DATABASE_PATH: "/home/db.sqlite",
      PARANG_CONFIG_PATH: "/shell.toml",
      PARANG_GITHUB_USER_TOKEN: "t",
    });
    // PARANG_ENV_FILE names another file (a system-unit host's /etc/parang/parang.env), which must exist.
    const other = join(directory, "system.env");
    await Bun.write(other, "PARANG_DATABASE_PATH=/var/lib/parang/parang.sqlite\n");
    expect(deploymentEnvironment({ HOME: directory, PARANG_ENV_FILE: other }).PARANG_DATABASE_PATH).toBe(
      "/var/lib/parang/parang.sqlite",
    );
    expect(() => deploymentEnvironment({ PARANG_ENV_FILE: join(directory, "missing.env") })).toThrow(ConfigError);
  });
});

test("the CLI database is opened as it is, never created or migrated, and only at this code's schema", async () => {
  await withDirectory(async (directory) => {
    const missing = join(directory, "missing.sqlite");
    expect(() => ParangDatabase.openExisting(missing)).toThrow(DatabaseSchemaError);
    expect(existsSync(missing)).toBeFalse();

    const path = join(directory, "parang.sqlite");
    new ParangDatabase(path).close();
    const opened = ParangDatabase.openExisting(path);
    try {
      expect(opened.sqlite.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode).toBe("wal");
      expect(opened.sqlite.query<{ timeout: number }, []>("PRAGMA busy_timeout").get()?.timeout).toBe(5_000);
      expect(opened.sqlite.query<{ foreign_keys: number }, []>("PRAGMA foreign_keys").get()?.foreign_keys).toBe(1);
    } finally {
      opened.close();
    }

    // An older schema (the daemon of another version has not migrated it) is refused as it is.
    const older = new ParangDatabase(path);
    older.sqlite.run("DELETE FROM schema_migrations WHERE version = ?", [SCHEMA_VERSION]);
    older.close();
    expect(() => ParangDatabase.openExisting(path)).toThrow(
      `has schema version ${SCHEMA_VERSION - 1}; this Parang reads version ${SCHEMA_VERSION}`,
    );
    const unchanged = new Database(path, { readonly: true });
    try {
      expect(unchanged.query("SELECT max(version) AS version FROM schema_migrations").get()).toEqual({
        version: SCHEMA_VERSION - 1,
      });
    } finally {
      unchanged.close();
    }

    // Through the CLI's control service the refusal is UNAVAILABLE, with the reason.
    await Bun.write(join(directory, "config.json"), JSON.stringify({ providers: { github: {} } }));
    const service = createLocalControlService({
      shell: {
        HOME: directory,
        PARANG_DATABASE_PATH: path,
        PARANG_CONFIG_PATH: join(directory, "config.json"),
        PARANG_GITHUB_USER_TOKEN: "github-token",
      },
    });
    const refused = await service.execute("status", {}).catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(ControlError);
    expect(refused).toMatchObject({
      code: "UNAVAILABLE",
      message: expect.stringContaining("only the daemon migrates"),
    });
  });
});

test("the CLI controls a remote daemon only when --endpoint or PARANG_CONTROL_URL asks for one", async () => {
  await withDirectory(async (directory) => {
    const shell = { HOME: directory };
    const remoteFailure = async (service: ReturnType<typeof createCliControl>) =>
      await service.execute("status", {}).catch((error: unknown) => error);
    // Remote mode is the unchanged HTTPS client: it still needs its bearer token.
    for (const service of [
      createCliControl("https://127.0.0.1:1", shell),
      createCliControl(undefined, { ...shell, PARANG_CONTROL_URL: "https://127.0.0.1:1" }),
    ]) {
      const original = process.env.PARANG_CONTROL_TOKEN;
      delete process.env.PARANG_CONTROL_TOKEN;
      try {
        expect(await remoteFailure(service)).toMatchObject({ code: "UNAUTHORIZED" });
      } finally {
        if (original !== undefined) process.env.PARANG_CONTROL_TOKEN = original;
      }
    }
    // Otherwise the command runs on this host and needs its deployment, not a token.
    const local = await remoteFailure(createCliControl(undefined, shell));
    expect(local).toBeInstanceOf(ConfigError);
    expect((local as Error).message).toStartWith("PARANG_DATABASE_PATH must be set");
  });
});
