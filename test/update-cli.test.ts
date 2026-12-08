// `parang update` through the CLI: the environment file, refusals, --check, --dry-run, and the
// bootstrap from a version without `update` with the real migration and `config validate`.
import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { runCli } from "../src/cli/commands.js";
import { runnerPath, runUpdateCommand, type UpdateDeps } from "../src/cli/update/command.js";
import { parseEnvFile, setSourceRoot } from "../src/cli/update/env-file.js";
import { LAUNCHER_SOURCE } from "../src/cli/update/launcher.js";
import { concurrencyTarget, schemaVersion, withDatabase } from "../src/cli/update/live-db.js";
import { withoutCredentials } from "../src/cli/update/source-tree.js";
import { readState } from "../src/cli/update/state.js";
import { realExec, systemdServices } from "../src/cli/update/system.js";
import { SCHEMA_VERSION } from "../src/storage/schema.js";
import {
  CONTROL,
  type Deployment,
  expectSettled,
  FAKE_BUN,
  makeDeployment,
  OLD_SCHEMA,
  WORKER,
} from "./fixtures/update-deployment.js";

const T = 60_000;

async function cli(argv: readonly string[], deps: Partial<UpdateDeps>) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const exit = await runCli(argv, {
    io: { writeStdout: (value) => stdout.push(value), writeStderr: (value) => stderr.push(value) },
    update: deps,
  });
  return { exit, stdout: stdout.join(""), stderr: stderr.join("") };
}

/** Nothing about the running deployment changed. */
function expectUntouched(d: Deployment): void {
  expect(d.services.sourceRoot()).toBe(d.oldRoot);
  expect(withDatabase(d.databasePath, schemaVersion)).toBe(OLD_SCHEMA);
  expect(withDatabase(d.databasePath, concurrencyTarget)).toBe(4);
  expect(d.services.events).toEqual([]);
  // No update was recorded (a refused update may leave only the empty lock file).
  expect((existsSync(d.stateDir) ? readdirSync(d.stateDir) : []).filter((name) => name !== "update.lock")).toEqual([]);
  expect(existsSync(d.backupsDir) ? readdirSync(d.backupsDir) : []).toEqual([]);
}

test(
  "update reads parang.env itself and reports its own errors (invariant 11)",
  async () => {
    const d = await makeDeployment();
    const previous = process.env.PARANG_DATABASE_PATH;
    delete process.env.PARANG_DATABASE_PATH;
    try {
      const check = await cli(["update", "--check", "--env-file", d.envFile], d.deps());
      expect(check).toMatchObject({ exit: 0, stderr: "" });
      expect(check.stdout).toContain("Running 0.4.0 (");
      expect(check.stdout).toContain(`from ${d.oldRoot}`);
      expect(check.stdout).toContain("Latest release v0.5.0 (2026-11-20T00:00:00Z): update available");
      const json = await cli(["update", "--check", "--json"], d.deps());
      expect(JSON.parse(json.stdout)).toMatchObject({
        ok: true,
        data: { mode: "check", current: { version: "0.4.0" }, latest: { tag: "v0.5.0" }, updateAvailable: true },
      });
      const missing = await cli(["update", "--check", "--env-file", join(d.root, "absent.env")], d.deps());
      expect(missing.exit).toBe(1);
      expect(missing.stderr).toContain(
        `FAILED: Cannot read the environment file ${join(d.root, "absent.env")}: ENOENT`,
      );
      writeFileSync(join(d.root, "partial.env"), "PARANG_SOURCE_ROOT=/x\n");
      expect((await cli(["update", "--dry-run", "--env-file", join(d.root, "partial.env")], d.deps())).stderr).toBe(
        `FAILED: ${join(d.root, "partial.env")} does not set PARANG_DATABASE_PATH\n`,
      );
      d.execOverride = async (argv) =>
        argv[0] === "gh" && argv[1] === "api"
          ? { exitCode: 1, stdout: "", stderr: "HTTP 401: Bad credentials" }
          : undefined;
      expect((await cli(["update", "--check"], d.deps())).stderr).toContain(
        "FAILED: gh api repos/acme/parang/releases/latest failed (exit 1): HTTP 401: Bad credentials",
      );
    } finally {
      if (previous !== undefined) process.env.PARANG_DATABASE_PATH = previous;
      d.cleanup();
    }
  },
  T,
);

test(
  "a system-unit deployment, or one without the user units, is refused (invariant 12)",
  async () => {
    const d = await makeDeployment();
    try {
      d.services.systemUnits.add(CONTROL);
      const system = await cli(["update", "--yes"], d.deps());
      expect(system.exit).toBe(1);
      expect(system.stderr).toContain(
        "FAILED: parang.service is a system unit. parang update upgrades only the user-unit deployment",
      );
      d.services.systemUnits.clear();
      d.services.missingUnits.add(CONTROL);
      expect((await cli(["update", "--rollback", "--yes"], d.deps())).stderr).toContain(
        "FAILED: There is no user unit parang.service (LoadState=not-found)",
      );
      expectUntouched(d);
    } finally {
      d.cleanup();
    }
  },
  T,
);

test(
  "--dry-run runs the whole preflight and changes nothing in the deployment (invariants 3 and 10)",
  async () => {
    const d = await makeDeployment();
    try {
      // An inactive unit does not stop the update, which starts it; the preflight says so.
      d.services.units.get(WORKER)!.active = false;
      const dryRun = await cli(["update", "--dry-run"], d.deps());
      expect(dryRun.exit).toBe(0);
      expect(dryRun.stdout).toContain(`ok: ${WORKER}: inactive (the update starts it)`);
      expect(dryRun.stdout).toContain(`ok: ${CONTROL}: active`);
      d.services.units.get(WORKER)!.active = true;
      expect(dryRun.stdout).toContain(`ok: config validate ${d.configPath} with v0.5.0`);
      expect(dryRun.stdout).toContain(`ok: migration dry run: schema ${OLD_SCHEMA} -> ${SCHEMA_VERSION} in `);
      expect(dryRun.stdout).toContain("integrity ok, 0 foreign key violation(s)");
      expect(dryRun.stdout).toContain("ok: bun 1.4.2 (>=1.4.0)");
      expect(dryRun.stdout).toContain("Dry run passed: 0.4.0 -> v0.5.0; nothing was changed");
      // The target tree exists for the update; the running deployment and the live database are as they were.
      expect(existsSync(join(d.newRoot, "package.json"))).toBe(true);
      expectUntouched(d);
      const validate = d.execCalls.find((call) => call.argv[2] === "src/cli/bin.ts" && call.argv[3] === "config");
      expect(validate).toMatchObject({
        argv: [FAKE_BUN, "run", "src/cli/bin.ts", "config", "validate", d.configPath, "--json"],
        cwd: d.newRoot,
      });
      expect(validate?.env?.PARANG_GJC_AGENT_DIR).toBe(d.agentDir);
      expect(
        d.execCalls.some((call) => call.argv.join(" ") === `${FAKE_BUN} install --frozen-lockfile --ignore-scripts`),
      ).toBe(true);
      // A Bun older than the target's engines.bun is refused before anything stops.
      d.bunVersion = "1.3.9";
      expect((await cli(["update", "--yes"], d.deps())).stderr).toBe(
        `FAILED: v0.5.0 needs Bun >=1.4.0, but ${FAKE_BUN} is 1.3.9\n`,
      );
      expectUntouched(d);
    } finally {
      d.cleanup();
    }
  },
  T,
);

test(
  "post-cutover remote-only update validates controller config without local provisioning",
  async () => {
    for (const [enabled, lanes] of [
      [0, 4],
      [1, 0],
    ] as const) {
      const d = await makeDeployment({ postCutover: true });
      try {
        withDatabase(d.databasePath, (database) => {
          database
            .query("UPDATE compute_environments SET enabled = ?, lane_limit = ? WHERE id = 'local'")
            .run(enabled, lanes);
          database.exec(`INSERT INTO compute_environments
            (id,label,kind,enabled,lane_limit,priority,revision,connection_json,created_at,updated_at)
            VALUES ('remote','Remote','ssh',1,2,0,1,'{"host":"executor"}',datetime('now'),datetime('now'))`);
        });
        cloneThisCodeAsRelease(d);
        d.execOverride = async (argv, options) =>
          argv[0] === FAKE_BUN && argv[1] === "run" && argv[3] === "config"
            ? realExec([process.execPath, ...argv.slice(1)], options)
            : undefined;
        // Neither a directory from the caller's shell nor an unusable local preset is relevant.
        d.environment.PARANG_GJC_AGENT_DIR = join(d.root, "shell-agent");
        for (const agentDir of [undefined, d.agentDir]) {
          const env = readFileSync(d.envFile, "utf8").replace(/^PARANG_GJC_AGENT_DIR=.*\n/m, "");
          writeFileSync(d.envFile, `${env}${agentDir === undefined ? "" : `PARANG_GJC_AGENT_DIR=${agentDir}\n`}`);
          writeFileSync(join(d.agentDir, "models.yml"), "profiles: {}\n");
          const result = await cli(["update", "--dry-run"], d.deps());
          expect(result).toMatchObject({ exit: 0, stderr: "" });
          expect(result.stdout).toContain(`ok: config validate ${d.configPath} with v0.5.0`);
          expect(result.stdout).toContain("gjc.preset was not checked: PARANG_GJC_AGENT_DIR is not set");
          const validations = d.execCalls.filter((call) => call.argv[3] === "config");
          expect(validations.at(-1)?.env?.PARANG_GJC_AGENT_DIR).toBe("");
        }
        writeFileSync(d.configPath, "not valid TOML [");
        const invalid = await cli(["update", "--dry-run"], d.deps());
        expect(invalid.exit).toBe(1);
        expect(invalid.stderr).toContain("config validate with v0.5.0 failed");
        expect(d.services.events).toEqual([]);
        expect(d.services.sourceRoot()).toBe(d.oldRoot);
        expect(withDatabase(d.databasePath, schemaVersion)).toBe(SCHEMA_VERSION);
        expect(
          withDatabase(d.databasePath, (database) =>
            database.query("SELECT enabled,lane_limit FROM compute_environments WHERE id='local'").get(),
          ),
        ).toEqual({ enabled, lane_limit: lanes });
      } finally {
        d.cleanup();
      }
    }
  },
  T,
);

test(
  "update still requires local provisioning for enabled Local capacity and the legacy cutover",
  async () => {
    for (const postCutover of [false, true]) {
      const d = await makeDeployment({ postCutover });
      try {
        cloneThisCodeAsRelease(d);
        d.execOverride = async (argv, options) =>
          argv[0] === FAKE_BUN && argv[1] === "run" && argv[3] === "config"
            ? realExec([process.execPath, ...argv.slice(1)], options)
            : undefined;
        if (postCutover) {
          // Holds and absent readiness do not change desired Local capacity.
          withDatabase(d.databasePath, (database) => database.exec("UPDATE compute_admission_holds SET held = 1"));
        }
        const env = readFileSync(d.envFile, "utf8");
        writeFileSync(d.envFile, env.replace(/^PARANG_GJC_AGENT_DIR=.*\n/m, ""));
        const missing = await cli(["update", "--dry-run"], d.deps());
        expect(missing.exit).toBe(1);
        expect(missing.stderr).toContain("does not set PARANG_GJC_AGENT_DIR");
        writeFileSync(d.envFile, env);
        writeFileSync(join(d.agentDir, "models.yml"), "profiles: {}\n");
        const invalid = await cli(["update", "--dry-run"], d.deps());
        expect(invalid.exit).toBe(1);
        expect(invalid.stderr).toContain("config validate with v0.5.0 failed");
        expect(d.execCalls.filter((call) => call.argv[3] === "config").at(-1)?.env?.PARANG_GJC_AGENT_DIR).toBe(
          d.agentDir,
        );
        expect(d.services.events).toEqual([]);
        expect(withDatabase(d.databasePath, schemaVersion)).toBe(d.initialSchema);
      } finally {
        d.cleanup();
      }
    }
  },
  T,
);

test(
  "the release must be newer; an update with linger off needs --foreground; usage errors",
  async () => {
    const d = await makeDeployment({ versions: ["0.4.0", "0.5.0"], current: "0.5.0", postCutover: true });
    try {
      d.services.schemas.set(d.oldRoot, SCHEMA_VERSION);
      const current = await cli(["update", "--yes"], d.deps());
      expect(current.stdout).toContain("Up to date: 0.5.0 is the latest release (v0.5.0)");
      // Nothing to update, but `parang update` still installs the launcher of the deployed version.
      const launcher = join(d.home, ".local", "bin", "parang");
      expect(current.stdout).toContain(`launcher ${launcher} written: parang runs the deployed version`);
      expect(readFileSync(launcher, "utf8")).toBe(readFileSync(LAUNCHER_SOURCE, "utf8"));
      expect((await cli(["update", "--yes"], d.deps())).stdout).toContain(`launcher ${launcher} is current`);
      expect((await cli(["update", "--to", "v0.4.0", "--yes"], d.deps())).stderr).toBe(
        "FAILED: v0.4.0 is not newer than the running 0.5.0; to go back, use parang update --rollback\n",
      );
      d.services.linger = false;
      expect((await cli(["update", "--yes"], d.deps())).stderr).toContain("Linger is off for this user");
      expect((await cli(["update", "--status", "--check"], d.deps())).stderr).toBe(
        "USAGE: update takes one of --check, --status\n",
      );
      expect((await cli(["update", "some-id"], d.deps())).stderr).toBe(
        "USAGE: An update id is accepted only with --status or --cancel\n",
      );
      expect((await cli(["update", "--to", "latest"], d.deps())).stderr).toBe(
        "USAGE: --to must be a release tag such as v0.2.0\n",
      );
      expect((await cli(["update", "--wait-timeout", "5"], d.deps())).stderr).toBe(
        "USAGE: --wait-timeout must be a duration such as 90s, 30m or 2h\n",
      );
      expect((await cli(["update", "--status"], d.deps())).stdout).toBe("No update has run.\n");
      expect((await cli(["update", "--cancel"], d.deps())).stderr).toBe(
        "FAILED: There is no unfinished update to cancel\n",
      );
      expect((await cli(["update", "--rollback", "--yes", "--foreground"], d.deps())).stderr).toContain(
        "FAILED: There is no backup to roll back to by default: no recorded update made the running deployment",
      );
      // Internal commands stay out of the top-level help.
      const help = await cli(["--help"], d.deps());
      expect(help.stdout).toContain("update [--check");
      expect(help.stdout).not.toContain("migrate-copy");
    } finally {
      d.cleanup();
    }
  },
  T,
);

test("update --help says what --rollback, --to and --now do", async () => {
  const help = (await cli(["update", "--help"], {})).stdout.replace(/\s+/g, " ");
  expect(help).toContain(
    "--rollback restores the backup that made the running deployment, one step back along its history (or --backup <id>)",
  );
  expect(help).toContain("--to selects a specific newer release");
  expect(help).toContain("schema 105");
  expect(help).toContain("src/cli/bin.ts");
  expect(help).toContain("--now");
  expect(help).toContain("cutover");
  expect(help).toContain("--cancel is accepted while the update is scheduled, holding or draining");
  expect(help).toContain("Queued, running and claim_cancelled reviews of heads published since the backup");
  expect(help).not.toContain("A failure after the stop rolls back");
  expect(help).not.toContain("newest backup");
  expect(help).not.toContain("requeues them");
  const review = (await cli(["review", "request", "--help"], {})).stdout;
  expect(review).toContain("Inspect returned jobs with review show.");
  expect(review).not.toContain("Deferred webhook outcomes");
});

test("update help explains launcher installation for updates and rollbacks", async () => {
  for (const argv of [
    ["help", "update"],
    ["update", "--help"],
  ]) {
    const result = await cli(argv, {});
    expect(result).toMatchObject({ exit: 0, stderr: "" });
    const help = result.stdout.replace(/\s+/g, " ");
    expect(help).toContain("Both update and --rollback install or refresh the parang launcher");
    expect(help).toContain(
      "next to the stager (normally ~/.local/bin/parang; PARANG_UPDATE_LAUNCHER overrides the path)",
    );
    expect(help).toContain(
      "reads PARANG_SOURCE_ROOT and PARANG_BUN_SOURCE at each run from the file selected by PARANG_ENV_FILE (default ~/.config/parang/parang.env)",
    );
    expect(help).toContain("following the deployed version named there through updates and rollbacks");
    expect(help).toContain(
      "For a custom update --env-file <path>, set PARANG_ENV_FILE to the same path when running the launcher",
    );
    expect(help).toContain("--env-file alone does not configure it");
    expect(help).toContain("An existing file that is not Parang's launcher is left unchanged");
  }
});

/** sources/v0.5.0 as the operator clones it for the bootstrap: this checkout's code, tagged. */
function cloneThisCodeAsRelease(d: Deployment): void {
  const root = d.newRoot;
  mkdirSync(root, { recursive: true });
  for (const entry of ["src", "systemd", "package.json", "bun.lock", "tsconfig.json", "biome.json", ".gitignore"])
    cpSync(resolve(entry), join(root, entry), { recursive: true });
  symlinkSync(resolve("node_modules"), join(root, "node_modules"));
  // The fixture's release is v0.5.0 whatever version this checkout is at; preflight requires them to match.
  const manifest = join(root, "package.json");
  writeFileSync(manifest, readFileSync(manifest, "utf8").replace(/"version": "[^"]*"/, '"version": "0.5.0"'));
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=Parang Test", "-c", "user.email=test@example.com", ...args], {
      cwd: root,
      stdio: "ignore",
    });
  git("init", "--quiet");
  git("add", ".");
  git("commit", "--quiet", "-m", "Release 0.5.0");
  git("tag", "-a", "v0.5.0", "-m", "v0.5.0");
}

for (const version of ["0.4.0", "0.4.1"])
  test(
    `bootstrap: real migration from v${version}/schema105 through a hand-cloned v0.5.0 target`,
    async () => {
      const d = await makeDeployment({ versions: [version, "0.5.0"] });
      try {
        cloneThisCodeAsRelease(d);
        // The target's own code runs `config validate` and the migration of the copy, with the real Bun.
        d.execOverride = async (argv, options) =>
          argv[0] === FAKE_BUN && argv[1] === "run"
            ? realExec([process.execPath, ...argv.slice(1)], options)
            : undefined;
        const result = await cli(["update", "--to", "v0.5.0", "--yes", "--foreground", "--env-file", d.envFile], {
          ...d.deps(),
          // The runner the CLI starts attached; it runs from the target tree like `bun run src/cli/bin.ts update --run <id>`.
          runAttached: async (argv, options) => {
            expect(argv).toEqual([FAKE_BUN, "run", "src/cli/bin.ts", "update", "--run", argv.at(-1)!]);
            expect(options.cwd).toBe(d.newRoot);
            const update = await runUpdateCommand({ run: argv.at(-1)! }, d.deps());
            expect(update).toMatchObject({ state: { current: { version, schemaVersion: 105 }, outcome: "completed" } });
            return 0;
          },
        });
        expect(result.stderr).toBe("");
        expect(result.exit).toBe(0);
        expect(result.stdout).toContain(": completed");
        expect(result.stdout).toContain(`schema ${OLD_SCHEMA}`);
        expect(
          d.execCalls
            .filter((call) => call.argv[1] === "run")
            .map((call) => [call.argv.slice(3, 5).join(" "), call.cwd]),
        ).toEqual([
          ["config validate", d.newRoot],
          ["db migrate-copy", d.newRoot],
        ]);
        expectSettled(d, "new");
      } finally {
        d.cleanup();
      }
    },
    T,
  );

test(
  "the documented v0.4.1 bootstrap entrypoint runs in a fresh cutover-aware CLI process",
  async () => {
    const d = await makeDeployment();
    try {
      cloneThisCodeAsRelease(d);
      const preload = join(d.root, "bootstrap-preload.ts");
      const receipt = join(d.root, "bootstrap-receipt.json");
      // Only deployment I/O is faked. The new release's actual bin.ts, argument parsing,
      // initiator protocol and runner execute in a separate process, never the old launcher.
      writeFileSync(
        preload,
        `
      import { mock } from 'bun:test';
      import { writeFileSync } from 'node:fs';
      import { makeDeployment } from ${JSON.stringify(resolve("test/fixtures/update-deployment.ts"))};
      import { schemaVersion, withDatabase } from ${JSON.stringify(join(d.newRoot, "src/cli/update/live-db.ts"))};
      const commandPath = ${JSON.stringify(join(d.newRoot, "src/cli/update/command.ts"))};
      const command = await import(commandPath);
      const deployment = await makeDeployment({ versions: ['0.4.1', '0.5.0'] });
      process.on('exit', () => deployment.cleanup());
      mock.module(commandPath, () => ({ ...command, defaultUpdateDeps: (log) => deployment.deps({
        codeRoot: ${JSON.stringify(d.newRoot)}, log,
        runAttached: async (argv) => {
          const result = await command.runUpdateCommand({ run: argv.at(-1) }, deployment.deps({ log }));
          writeFileSync(${JSON.stringify(receipt)}, JSON.stringify({
            state: result.state,
            schema: withDatabase(deployment.databasePath, schemaVersion),
            holds: withDatabase(deployment.databasePath, db => db.query('SELECT reason,held FROM compute_admission_holds ORDER BY reason').all()),
            lanes: withDatabase(deployment.databasePath, db => db.query("SELECT lane_limit FROM compute_environments WHERE id = 'local'").get()),
          }));
          return 0;
        },
      }) }));
    `,
      );
      const output = execFileSync(
        process.execPath,
        ["--preload", preload, join(d.newRoot, "src/cli/bin.ts"), "update", "--yes", "--foreground", "--json"],
        {
          encoding: "utf8",
          env: { ...process.env, PARANG_ENV_FILE: d.envFile },
          timeout: 60_000,
        },
      );
      expect(JSON.parse(output)).toMatchObject({
        ok: true,
        data: { state: { updaterProtocol: 2, outcome: "completed" } },
      });
      expect(JSON.parse(readFileSync(receipt, "utf8"))).toMatchObject({
        state: { updaterProtocol: 2, current: { version: "0.4.1", schemaVersion: 105 }, outcome: "completed" },
        schema: SCHEMA_VERSION,
        lanes: { lane_limit: 0 },
        holds: [
          { reason: "local_confirmation", held: 1 },
          { reason: "operator_pause", held: 0 },
          { reason: "update", held: 0 },
        ],
      });
    } finally {
      d.cleanup();
    }
  },
  T,
);

/** The fixture's v0.5.0 cloned by hand from GitHub, as the bootstrap does: its origin is the GitHub URL. */
function handCloneRelease(d: Deployment, root: string): void {
  execFileSync("git", ["-c", "advice.detachedHead=false", "clone", "--quiet", "--branch", "v0.5.0", d.remote, root], {
    stdio: "ignore",
  });
  execFileSync("git", ["-C", root, "remote", "set-url", "origin", GITHUB_URL], { stdio: "ignore" });
}
const GITHUB_URL = "https://github.com/acme/parang.git";

test(
  "production layout: a dirty 0.4.0 tree whose origin is a local directory: bootstrap, reject rollback, remain current",
  async () => {
    const d = await makeDeployment();
    try {
      delete d.environment.PARANG_UPDATE_REPOSITORY;
      // The running tree was cloned from a local directory and has local changes.
      expect(execFileSync("git", ["-C", d.oldRoot, "remote", "get-url", "origin"], { encoding: "utf8" }).trim()).toBe(
        d.remote,
      );
      writeFileSync(join(d.oldRoot, "package.json"), `${readFileSync(join(d.oldRoot, "package.json"), "utf8")}\n`);
      writeFileSync(join(d.oldRoot, "local-notes.txt"), "edited on the server\n");
      handCloneRelease(d, d.newRoot);
      const deps: UpdateDeps = {
        ...d.deps(),
        runAttached: async (argv) => {
          await runUpdateCommand({ run: argv.at(-1)! }, d.deps()).catch(() => {});
          return 0;
        },
      };
      const check = await cli(["update", "--check"], deps);
      expect(check).toMatchObject({ exit: 0, stderr: "" });
      expect(check.stdout).toContain("Latest release v0.5.0 (2026-11-20T00:00:00Z): update available");
      const dryRun = await cli(["update", "--dry-run", "--to", "v0.5.0"], deps);
      expect(dryRun).toMatchObject({ exit: 0, stderr: "" });
      expect(dryRun.stdout).toContain("ok: release v0.5.0 of acme/parang");
      expect(dryRun.stdout).toContain("Dry run passed: 0.4.0 -> v0.5.0; nothing was changed");
      const run = await cli(["update", "--yes", "--foreground"], deps);
      expect(run.stderr).toBe("");
      expect(run.exit).toBe(0);
      expect(run.stdout).toContain(": completed");
      expectSettled(d, "new");
      const rollback = await cli(["update", "--rollback", "--yes", "--foreground"], deps);
      expect(rollback.exit).toBe(1);
      expect(rollback.stderr).toContain("Rollback across the compute-environment schema cutover");
      const again = await cli(["update", "--yes", "--foreground"], deps);
      expect(again.exit).toBe(0);
      expect(again.stdout).toContain("Up to date");
      expectSettled(d, "new");
      const releases = d.execCalls.filter((call) => call.argv[0] === "gh" && call.argv[1] === "api");
      expect(releases.length).toBeGreaterThan(0);
      for (const call of releases) expect(call.argv[2]).toStartWith("repos/acme/parang/releases/");
      // The hand-cloned tree is used as it is; nothing was cloned.
      expect(d.execCalls.some((call) => call.argv[0] === "git" && call.argv.includes("clone"))).toBe(false);
    } finally {
      d.cleanup();
    }
  },
  T,
);

test(
  "without a hand clone, the release is cloned from the GitHub origin of the CLI's own tree, or its package.json repository",
  async () => {
    for (const source of ["origin", "package.json", "nothing"] as const) {
      const d = await makeDeployment();
      try {
        delete d.environment.PARANG_UPDATE_REPOSITORY;
        const cliRoot = join(d.root, "cli");
        if (source === "origin") handCloneRelease(d, cliRoot);
        if (source === "package.json") {
          mkdirSync(cliRoot);
          writeFileSync(
            join(cliRoot, "package.json"),
            JSON.stringify({ name: "parang", version: "0.5.0", repository: { type: "git", url: GITHUB_URL } }),
          );
        }
        const clones: string[] = [];
        d.execOverride = async (argv, options) => {
          if (argv[0] !== "git" || !argv.includes("clone")) return undefined;
          clones.push(argv.at(-2)!);
          // The fixture's "GitHub" is a local repository.
          return realExec(
            argv.map((arg) => (arg === GITHUB_URL ? d.remote : arg)),
            options,
          );
        };
        const dryRun = await cli(["update", "--dry-run"], d.deps({ codeRoot: cliRoot }));
        if (source === "nothing") {
          expect(dryRun.exit).toBe(1);
          expect(dryRun.stderr).toBe(
            `FAILED: No GitHub repository to update from: the origin of ${d.oldRoot} (${d.remote}), the origin of ${cliRoot} (none), the repository in ${join(cliRoot, "package.json")} (none); set PARANG_UPDATE_REPOSITORY=owner/name\n`,
          );
          expect(clones).toEqual([]);
          continue;
        }
        expect(dryRun).toMatchObject({ exit: 0, stderr: "" });
        expect(dryRun.stdout).toContain("ok: release v0.5.0 of acme/parang");
        expect(clones).toEqual([GITHUB_URL]);
        expect(existsSync(join(d.newRoot, "package.json"))).toBe(true);
      } finally {
        d.cleanup();
      }
    }
  },
  T,
);

test(
  "relative --env-file and --source-root-dir are saved as absolute paths for the runner, which runs elsewhere",
  async () => {
    const d = await makeDeployment();
    try {
      const result = await cli(
        [
          "update",
          "--yes",
          "--foreground",
          "--env-file",
          relative(process.cwd(), d.envFile),
          "--source-root-dir",
          relative(process.cwd(), d.sourcesDir),
        ],
        {
          ...d.deps(),
          runAttached: async (argv) => {
            const state = await readState(d.stateDir, argv.at(-1)!);
            expect(state.settings.envFile).toBe(d.envFile);
            expect(state.target.sourceRoot).toBe(d.newRoot);
            await runUpdateCommand({ run: argv.at(-1)! }, d.deps());
            return 0;
          },
        },
      );
      expect(result.stderr).toBe("");
      expect(result.exit).toBe(0);
      expectSettled(d, "new");
    } finally {
      d.cleanup();
    }
  },
  T,
);

test(
  "update reports the real cause of any error: a database file that is not SQLite, a release tag that is not vX.Y.Z",
  async () => {
    const d = await makeDeployment();
    try {
      const notDatabase = join(d.root, "not-a-db.sqlite");
      writeFileSync(notDatabase, "not sqlite\n".repeat(200));
      writeFileSync(
        d.envFile,
        readFileSync(d.envFile, "utf8").replace(/^PARANG_DATABASE_PATH=.*$/m, `PARANG_DATABASE_PATH=${notDatabase}`),
      );
      const broken = await cli(["update", "--dry-run"], d.deps());
      expect(broken.exit).toBe(1);
      expect(broken.stderr).toBe("FAILED: file is not a database\n");
    } finally {
      d.cleanup();
    }
    const e = await makeDeployment();
    try {
      e.execOverride = async (argv) =>
        argv[0] === "gh" && argv[1] === "api"
          ? { exitCode: 0, stdout: JSON.stringify({ tag_name: "nightly-2026" }), stderr: "" }
          : undefined;
      for (const mode of ["--check", "--dry-run"])
        expect((await cli(["update", mode], e.deps())).stderr).toBe(
          "FAILED: The release tag nightly-2026 of acme/parang is not a vX.Y.Z release tag\n",
        );
    } finally {
      e.cleanup();
    }
  },
  T,
);

test("the PARANG_SOURCE_ROOT line the switch writes reads back as written; the files keep mode 0600", async () => {
  const directory = mkdtempSync(join(tmpdir(), "parang-env-"));
  try {
    const env = join(directory, "parang.env");
    writeFileSync(env, "# c\nPARANG_SOURCE_ROOT=/old\nPARANG_GITHUB_USER_TOKEN=secret\n", { mode: 0o600 });
    for (const root of ["/new root/$x", '/a "quoted" \\ `tree`', "/plain/v0.5.0"]) {
      await setSourceRoot(env, root);
      expect(parseEnvFile(readFileSync(env, "utf8")).get("PARANG_SOURCE_ROOT")).toBe(root);
      expect(parseEnvFile(readFileSync(env, "utf8")).get("PARANG_GITHUB_USER_TOKEN")).toBe("secret");
    }
    expect(statSync(env).mode & 0o777).toBe(0o600);
    expect(statSync(`${env}.bak`).mode & 0o777).toBe(0o600);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test(
  "credentials in the remote URL never reach the log or an error",
  async () => {
    const d = await makeDeployment();
    try {
      const remote = "https://operator:ghp_SECRETTOKEN@github.com/acme/parang.git";
      d.environment.PARANG_UPDATE_REMOTE = remote;
      // git repeats the URL it was given in its own error.
      d.execOverride = async (argv) =>
        argv[0] === "git" && argv.includes("clone")
          ? { exitCode: 128, stdout: "", stderr: `fatal: unable to access '${remote}/': Could not resolve host` }
          : undefined;
      const logged: string[] = [];
      const result = await cli(["update", "--dry-run"], { ...d.deps(), log: (line) => logged.push(line) });
      expect(result.exit).toBe(1);
      expect(result.stderr).toContain("fatal: unable to access 'https://github.com/acme/parang.git/'");
      expect(logged.join("\n")).toContain("from https://github.com/acme/parang.git into");
      expect(`${result.stdout}${result.stderr}${logged.join("\n")}`).not.toContain("SECRETTOKEN");
      expect(withoutCredentials("ssh://git@github.com/a/b and https://x:y@h/p")).toBe(
        "ssh://github.com/a/b and https://h/p",
      );
      // A password with an unencoded @ is removed up to the last @ of the authority.
      expect(withoutCredentials("fatal: 'https://user:p@ss-SECRET@host/acme/parang.git/' and https://h")).toBe(
        "fatal: 'https://host/acme/parang.git/' and https://h",
      );
    } finally {
      d.cleanup();
    }
  },
  T,
);

test("the runner's PATH drops what `bun run` added to it", () => {
  expect(
    runnerPath(
      "/home/u/sources/v0.5.0/node_modules/.bin:/tmp/bun-node-1a2b3c:/home/u/.bun/bin:/usr/local/bin:/usr/bin:/bin",
    ),
  ).toBe("/home/u/.bun/bin:/usr/local/bin:/usr/bin:/bin");
  expect(runnerPath(undefined)).toBe("/usr/local/bin:/usr/bin:/bin");
});

test("systemctl and systemd-run calls wait out a user manager that is briefly unreachable, not other failures", async () => {
  const calls: string[] = [];
  let unreachable = 2;
  const services = systemdServices(
    async (argv) => {
      calls.push(argv.slice(0, 3).join(" "));
      if (unreachable > 0) {
        unreachable -= 1;
        return { exitCode: 1, stdout: "", stderr: "Failed to connect to bus: No such file or directory" };
      }
      if (argv[2] === "stop")
        return { exitCode: 5, stdout: "", stderr: "Failed to stop x.service: Unit x.service not loaded." };
      if (argv[2] === "show")
        return { exitCode: 0, stdout: "LoadState=loaded\nActiveState=active\nNRestarts=0\n", stderr: "" };
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    async () => {},
  );
  await services.start("parang.service");
  expect(calls).toEqual(["systemctl --user start", "systemctl --user start", "systemctl --user start"]);
  // A show that answers without any unit state is the manager re-executing too.
  calls.length = 0;
  unreachable = 0;
  let empty = 1;
  const show = systemdServices(
    async (argv) => {
      calls.push(argv[2]!);
      if (empty-- > 0) return { exitCode: 0, stdout: "", stderr: "" };
      return { exitCode: 0, stdout: "LoadState=loaded\nActiveState=active\n", stderr: "" };
    },
    async () => {},
  );
  expect((await show.status("parang.service")).activeState).toBe("active");
  expect(calls).toEqual(["show", "show"]);
  // An ordinary failure is reported at once.
  calls.length = 0;
  await expect(services.stop("x.service")).rejects.toThrow("Unit x.service not loaded");
  expect(calls).toEqual(["systemctl --user stop"]);
  unreachable = 1;
  calls.length = 0;
  await services.runDetached("parang-update-x.service", ["bun"], { cwd: "/", env: {} });
  expect(calls).toEqual(["systemd-run --user --unit", "systemd-run --user --unit"]);
  // A reset connection may have reached the manager: systemd-run is not repeated.
  calls.length = 0;
  const reset = systemdServices(
    async (argv) => {
      calls.push(argv[0]!);
      return { exitCode: 1, stdout: "", stderr: "Failed to start transient service unit: Connection reset by peer" };
    },
    async () => {},
  );
  await expect(reset.runDetached("parang-update-x.service", ["bun"], { cwd: "/", env: {} })).rejects.toThrow(
    "Connection reset by peer",
  );
  expect(calls).toEqual(["systemd-run"]);
});
