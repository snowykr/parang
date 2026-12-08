// A user-unit deployment in a temporary directory for `parang update` tests: the environment file, a
// schema-105 database (or a confirmed environment-based deployment), the stager, source trees cloned from a local "GitHub" repository with release
// tags, and fakes for systemd, gh and bun. Git is real.
import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UpdateDeps } from "../../src/cli/update/command.js";
import { parseEnvFile } from "../../src/cli/update/env-file.js";
import { concurrencyTarget, schemaVersion, setConcurrencyTarget, withDatabase } from "../../src/cli/update/live-db.js";
import { migrateDatabaseCopy } from "../../src/cli/update/migrate-copy.js";
import { readUpdateHold } from "../../src/cli/update/state.js";
import {
  type Exec,
  type ExecOptions,
  type ExecResult,
  realExec,
  type ServiceManager,
  type UnitStatus,
} from "../../src/cli/update/system.js";
import { acquireNativeFileLock } from "../../src/runtime/native-child-process.js";
import { ParangDatabase } from "../../src/storage/database.js";
import { migrations, SCHEMA_VERSION } from "../../src/storage/schema.js";

export const OLD_SCHEMA = 105;
export const CONTROL = "parang.service";
export const WORKER = "parang-review-worker.service";
export const FAKE_BUN = "/fake/bin/bun";
export function deploymentCapacity(database: Database): number | null {
  return schemaVersion(database) < 106
    ? concurrencyTarget(database)
    : database
        .query<{ lane_limit: number }, []>("SELECT lane_limit FROM compute_environments WHERE id = 'local'")
        .get()!.lane_limit;
}

export function setDeploymentCapacity(database: Database, value: number | null): void {
  if (schemaVersion(database) < 106) setConcurrencyTarget(database, value);
  else
    database
      .query("UPDATE compute_environments SET lane_limit = ?, revision = revision + 1 WHERE id = 'local'")
      .run(value ?? 3);
}

const git = (args: readonly string[], cwd?: string): string =>
  execFileSync("git", ["-c", "user.name=Parang Test", "-c", "user.email=test@example.com", ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

let template: string | undefined;
/** A v0.4.0 database (schema 105), in WAL mode, built once and copied. */
export function schema105Database(path: string): void {
  if (template === undefined) {
    const directory = mkdtempSync(join(tmpdir(), "parang-update-template-"));
    template = join(directory, "parang.sqlite");
    const legacy = new Database(template, { create: true, strict: true });
    legacy.exec("PRAGMA journal_mode = WAL");
    legacy.exec(
      "BEGIN IMMEDIATE; CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)",
    );
    const at = "2026-11-01T00:00:00.000Z";
    for (const migration of migrations.filter((candidate) => candidate.version <= OLD_SCHEMA)) {
      if (migration.version === 72) legacy.exec("PRAGMA legacy_alter_table = ON");
      legacy.exec(migration.sql);
      if (migration.version === 72) legacy.exec("PRAGMA legacy_alter_table = OFF");
      legacy.query("INSERT INTO schema_migrations VALUES (?, ?)").run(migration.version, at);
    }
    legacy
      .query(`INSERT INTO repositories (id, provider, external_id, owner, name, default_branch, enabled,
        review_config_id, created_at, updated_at) VALUES ('repo-1', 'github', 'acme/widget', 'acme', 'widget', 'main', 1, ?, ?, ?)`)
      .run("c".repeat(64), at, at);
    legacy.exec("COMMIT");
    legacy.close();
  }
  copyFileSync(template, path);
}

/** Inserts a job of pull request `pr` (default 7) at `head` into a schema-105 (or later) database. */
export function insertJob(
  path: string,
  job: {
    id: string;
    head: string;
    /** Pull request number; at most one QUEUED or RUNNING job per pull request. */
    pr?: number;
    state: "QUEUED" | "RUNNING" | "COMPLETED" | "CANCELLED";
    completionCode?: string;
    leaseExpiresAt?: string;
    authority?: "manual" | "assignment";
  },
): void {
  withDatabase(path, (database) =>
    database
      .query(`INSERT INTO review_jobs (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state,
        requested_at, started_at, lease_expires_at, claim_token, request_authority, completion_code)
        VALUES (?, 'repo-1', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        job.id,
        job.pr ?? 7,
        job.head,
        "b".repeat(40),
        createHash("sha256").update(job.id).digest("hex"),
        job.state,
        "2026-11-01T00:00:00.000Z",
        job.state === "RUNNING" ? "2026-11-01T00:00:01.000Z" : null,
        job.leaseExpiresAt ?? null,
        job.state === "RUNNING" ? `claim-${job.id}` : null,
        job.authority ?? "assignment",
        job.completionCode ?? null,
      ),
  );
}

function stagerText(version: string): string {
  return `#!/bin/sh\n# parang-stage-runtime of ${version}\n`;
}

/** The "GitHub" repository: one commit per release, each tagged. */
function makeRemote(root: string, versions: readonly string[]): string {
  const work = join(root, "remote-work");
  mkdirSync(join(work, "systemd", "user"), { recursive: true });
  git(["init", "--quiet", "--initial-branch=main", work]);
  for (const version of versions) {
    writeFileSync(
      join(work, "package.json"),
      `${JSON.stringify({ name: "parang", version, engines: { bun: ">=1.4.0" } }, null, 2)}\n`,
    );
    writeFileSync(join(work, "systemd", "user", "parang-stage-runtime"), stagerText(version), { mode: 0o755 });
    git(["add", "."], work);
    git(["commit", "--quiet", "-m", `Release ${version}`], work);
    git(["tag", "-a", `v${version}`, "-m", `v${version}`], work);
  }
  const bare = join(root, "remote.git");
  git(["clone", "--quiet", "--bare", work, bare]);
  return bare;
}

export interface FakeUnit {
  active: boolean;
  failed: boolean;
  restarts: number;
  result: string;
  /** PARANG_SOURCE_ROOT when the unit started (what its stager staged). */
  sourceRoot?: string;
  releaseLock?: (() => void) | undefined;
}

/**
 * systemd as the units behave: a start stages PARANG_SOURCE_ROOT from the environment file; the
 * control plane of the old tree refuses a newer schema and the new one migrates; the worker holds
 * the database flock while it runs.
 */
export class FakeServices implements ServiceManager {
  readonly units = new Map<string, FakeUnit>();
  readonly events: string[] = [];
  /** Breaches of invariant 1: the env pointer changed while a unit was up. */
  readonly violations: string[] = [];
  readonly detached: { unit: string; argv: readonly string[]; cwd: string; env: Readonly<Record<string, string>> }[] =
    [];
  readonly systemUnits = new Set<string>();
  readonly missingUnits = new Set<string>();
  linger = true;
  /** Schema of each source tree's code. */
  readonly schemas = new Map<string, number>();
  /** A start of `unit` from `sourceRoot` fails when this returns true. */
  failStart: (unit: string, sourceRoot: string) => boolean = () => false;
  /** What a worker stop does to running jobs (the worker's own SIGTERM handling). */
  onWorkerStop: () => void = () => {};
  /** The old control plane can finish a concurrency edit while its stop is in progress. */
  onControlStop: () => void = () => {};
  workerStopResult = "success";
  controlStopResult = "success";
  /** The worker leaves a process holding the database lock behind. */
  leakWorkerLock = false;
  onDetached: (unit: string, argv: readonly string[]) => void = () => {};
  /** Database concurrency target and schema each time a unit started. */
  readonly starts: {
    unit: string;
    sourceRoot: string;
    concurrency: number | null;
    schema: number;
    admissionHeld: boolean;
  }[] = [];

  constructor(private readonly deployment: { envFile: string; databasePath: string; stagerPath: string }) {
    for (const unit of [CONTROL, WORKER])
      this.units.set(unit, { active: true, failed: false, restarts: 0, result: "success" });
  }

  sourceRoot(): string {
    return parseEnvFile(readFileSync(this.deployment.envFile, "utf8")).get("PARANG_SOURCE_ROOT")!;
  }

  /** Called once the units are "running" at setup: the worker takes its lock. */
  async boot(): Promise<void> {
    const sourceRoot = this.sourceRoot();
    for (const unit of this.units.values()) unit.sourceRoot = sourceRoot;
    this.units.get(WORKER)!.releaseLock = await acquireNativeFileLock(this.deployment.databasePath, 0);
  }

  async status(unit: string): Promise<UnitStatus> {
    const state = this.units.get(unit)!;
    return {
      loadState: this.missingUnits.has(unit) || this.systemUnits.has(unit) ? "not-found" : "loaded",
      activeState: state.active ? "active" : state.failed ? "failed" : "inactive",
      restarts: state.restarts,
      result: state.result,
      mainPid: state.active ? 4242 : 0,
    };
  }

  async systemUnitLoaded(unit: string): Promise<boolean> {
    return this.systemUnits.has(unit);
  }

  async start(unit: string): Promise<void> {
    const state = this.units.get(unit)!;
    if (state.active) return;
    const sourceRoot = this.sourceRoot();
    const code = this.schemas.get(sourceRoot)!;
    const schema = withDatabase(this.deployment.databasePath, schemaVersion);
    this.starts.push({
      unit,
      sourceRoot,
      concurrency: withDatabase(this.deployment.databasePath, deploymentCapacity),
      schema,
      admissionHeld: withDatabase(this.deployment.databasePath, (database) =>
        schemaVersion(database) < 106
          ? concurrencyTarget(database) === 0
          : database.query("SELECT 1 FROM compute_admission_holds WHERE held = 1").get() !== null,
      ),
    });
    this.events.push(`start ${unit} ${sourceRoot}`);
    state.sourceRoot = sourceRoot;
    state.result = "success";
    // A failing service exits at once and systemd reports it failed (Restart= is left out here).
    const fail = (): void => {
      state.active = false;
      state.failed = true;
    };
    if (this.failStart(unit, sourceRoot) || schema > code) return fail();
    if (unit === CONTROL) {
      if (schema < code) new ParangDatabase(this.deployment.databasePath).close();
    } else {
      if (schema !== code) return fail();
      state.releaseLock = await acquireNativeFileLock(this.deployment.databasePath, 0);
    }
    state.active = true;
    state.failed = false;
  }

  async stop(unit: string): Promise<void> {
    const state = this.units.get(unit)!;
    this.events.push(`stop ${unit}`);
    if (state.active && state.sourceRoot !== this.sourceRoot())
      this.violations.push(`${unit} was up while PARANG_SOURCE_ROOT changed to ${this.sourceRoot()}`);
    if (unit === WORKER && state.active) {
      this.onWorkerStop();
      state.result = this.workerStopResult;
      if (!this.leakWorkerLock) state.releaseLock?.();
    }
    if (unit === CONTROL && state.active) {
      this.onControlStop();
      state.result = this.controlStopResult;
    }
    if (!this.leakWorkerLock || unit !== WORKER) state.releaseLock = undefined;
    state.active = false;
    state.failed = false;
  }

  async daemonReload(): Promise<void> {
    this.events.push("daemon-reload");
  }

  async lingerEnabled(): Promise<boolean> {
    return this.linger;
  }

  async runDetached(
    unit: string,
    argv: readonly string[],
    options: { readonly cwd: string; readonly env: Readonly<Record<string, string>> },
  ): Promise<void> {
    this.detached.push({ unit, argv, cwd: options.cwd, env: options.env });
    this.onDetached(unit, argv);
  }
}

export interface Deployment {
  readonly initialSchema: number;
  readonly root: string;
  readonly home: string;
  readonly envFile: string;
  readonly databasePath: string;
  readonly stagerPath: string;
  readonly sourcesDir: string;
  readonly backupsDir: string;
  readonly stateDir: string;
  readonly configPath: string;
  readonly agentDir: string;
  readonly remote: string;
  readonly oldRoot: string;
  readonly newRoot: string;
  readonly services: FakeServices;
  readonly execCalls: { argv: readonly string[]; cwd?: string; env?: Readonly<Record<string, string | undefined>> }[];
  /** The latest release gh reports. */
  latest: string;
  bunVersion: string;
  /** Answers an exec call before the defaults (git runs for real, gh and bun are fakes). */
  execOverride?: (argv: readonly string[], options: ExecOptions) => Promise<ExecResult | undefined>;
  readonly environment: NodeJS.ProcessEnv;
  readonly locks: Map<string, () => void>;
  deps(overrides?: Partial<UpdateDeps>): UpdateDeps;
  cleanup(): void;
}

const ok = (stdout: string): ExecResult => ({ exitCode: 0, stdout, stderr: "" });

export async function makeDeployment(
  options: { versions?: readonly string[]; current?: string; concurrency?: number | null; postCutover?: boolean } = {},
): Promise<Deployment> {
  const root = mkdtempSync(join(tmpdir(), "parang-update-"));
  const home = join(root, "home");
  const versions = options.versions ?? ["0.4.0", "0.5.0"];
  const current = options.current ?? versions[0]!;
  const remote = makeRemote(root, versions);
  const sourcesDir = join(home, ".local", "share", "parang", "sources");
  const oldRoot = join(sourcesDir, `local-${current}`);
  mkdirSync(sourcesDir, { recursive: true });
  git(["-c", "advice.detachedHead=false", "clone", "--quiet", "--branch", `v${current}`, remote, oldRoot]);
  const newRoot = join(sourcesDir, `v${versions.at(-1)}`);
  const dataDir = join(home, "data");
  mkdirSync(dataDir, { recursive: true });
  const databasePath = join(dataDir, "parang.sqlite");
  schema105Database(databasePath);
  const concurrency = options.concurrency === undefined ? 4 : options.concurrency;
  withDatabase(databasePath, (database) => setConcurrencyTarget(database, concurrency));
  if (options.postCutover) {
    new ParangDatabase(databasePath).close();
    withDatabase(databasePath, (database) => {
      setDeploymentCapacity(database, concurrency);
      database.exec("UPDATE compute_admission_holds SET held = 0");
    });
  }
  const initialSchema = options.postCutover ? SCHEMA_VERSION : OLD_SCHEMA;
  const configDir = join(home, ".config", "parang");
  mkdirSync(configDir, { recursive: true });
  const envFile = join(configDir, "parang.env");
  const agentDir = join(home, "gjc-agent");
  const configPath = join(configDir, "config.toml");
  writeFileSync(configPath, '[providers.github]\n[gjc]\npreset = "team-review"\n');
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(
    join(agentDir, "models.yml"),
    "profiles:\n  team-review:\n    required_providers: [openai-codex]\n    model_mapping:\n      default: openai-codex/gpt-6-luna:low\n",
  );
  writeFileSync(
    envFile,
    [
      "# Parang user units",
      `PARANG_DATABASE_PATH=${databasePath}`,
      `PARANG_SOURCE_ROOT=${oldRoot}`,
      `PARANG_BUN_SOURCE=${FAKE_BUN}`,
      `PARANG_CONFIG_PATH=${configPath}`,
      `PARANG_GJC_AGENT_DIR=${agentDir}`,
      "PARANG_GITHUB_USER_TOKEN=secret-token",
      "",
    ].join("\n"),
    { mode: 0o600 },
  );
  const stagerPath = join(home, ".local", "bin", "parang-stage-runtime");
  mkdirSync(join(home, ".local", "bin"), { recursive: true });
  copyFileSync(join(oldRoot, "systemd", "user", "parang-stage-runtime"), stagerPath);
  const backupsDir = join(home, ".local", "share", "parang", "backups");
  const stateDir = join(home, ".local", "state", "parang", "update");
  const services = new FakeServices({ envFile, databasePath, stagerPath });
  services.schemas.set(oldRoot, initialSchema);
  services.schemas.set(newRoot, SCHEMA_VERSION);
  await services.boot();
  const environment: NodeJS.ProcessEnv = {
    HOME: home,
    PATH: process.env.PATH,
    PARANG_UPDATE_STABLE_SECONDS: "0",
    PARANG_UPDATE_START_TIMEOUT_SECONDS: "5",
    PARANG_UPDATE_POLL_SECONDS: "0.001",
    PARANG_UPDATE_REPOSITORY: "acme/parang",
  };
  const execCalls: Deployment["execCalls"] = [];
  const locks = new Map<string, () => void>();
  const deployment: Deployment = {
    initialSchema,
    root,
    home,
    envFile,
    databasePath,
    stagerPath,
    sourcesDir,
    backupsDir,
    stateDir,
    configPath,
    agentDir,
    remote,
    oldRoot,
    newRoot,
    services,
    execCalls,
    latest: `v${versions.at(-1)}`,
    bunVersion: "1.4.2",
    environment,
    locks,
    deps(overrides = {}) {
      const exec: Exec = async (argv, execOptions = {}) => {
        execCalls.push({
          argv,
          ...(execOptions.cwd === undefined ? {} : { cwd: execOptions.cwd }),
          ...(execOptions.env === undefined ? {} : { env: execOptions.env }),
        });
        const answered = await deployment.execOverride?.(argv, execOptions);
        if (answered !== undefined) return answered;
        const [program, ...args] = argv;
        if (program === "git") return realExec(argv, execOptions);
        if (program === "gh") {
          if (args[0] === "auth") return ok("Logged in\n");
          const path = args[1]!;
          const tag = path.endsWith("/latest") ? deployment.latest : path.split("/").at(-1)!;
          if (!versions.includes(tag.slice(1))) return { exitCode: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" };
          return ok(
            JSON.stringify({
              tag_name: tag,
              html_url: `https://github.com/acme/parang/releases/tag/${tag}`,
              published_at: "2026-11-20T00:00:00Z",
            }),
          );
        }
        if (program === FAKE_BUN) {
          if (args[0] === "--version") return ok(`${deployment.bunVersion}\n`);
          if (args[0] === "install") return ok("");
          if (args[0] === "run" && args[2] === "config")
            return ok(JSON.stringify({ ok: true, data: { valid: true, warnings: [] } }));
          if (args[0] === "run" && args[2] === "db")
            return ok(JSON.stringify({ ok: true, data: migrateDatabaseCopy(args[4]!) }));
        }
        throw new Error(`unexpected exec ${argv.join(" ")}`);
      };
      return {
        exec,
        services,
        environment,
        codeRoot: deployment.newRoot,
        log: () => {},
        sleep: (milliseconds) => new Promise((resolve) => setTimeout(resolve, Math.min(milliseconds, 5))),
        lock: async (path) => {
          const release = await acquireNativeFileLock(path, 0);
          locks.set(path, release);
          return release;
        },
        confirm: async () => true,
        runAttached: async () => {
          throw new Error("runAttached is not faked");
        },
        handOffTimeoutMs: 5_000,
        ...overrides,
      };
    },
    cleanup() {
      for (const unit of services.units.values()) unit.releaseLock?.();
      for (const release of locks.values()) {
        try {
          release();
        } catch {}
      }
      rmSync(root, { recursive: true, force: true });
    },
  };
  return deployment;
}

/**
 * The deployment ended fully on one version: env pointer, stager bytes, schema, both units up from
 * that tree, the saved concurrency target restored, and no update holding it.
 */
export function expectSettled(deployment: Deployment, version: "old" | "new", concurrency: number | null = 4): void {
  const expectFn = expect;
  const root = version === "old" ? deployment.oldRoot : deployment.newRoot;
  const services = deployment.services;
  expectFn(services.sourceRoot()).toBe(root);
  expectFn(readFileSync(deployment.stagerPath, "utf8")).toBe(
    readFileSync(join(root, "systemd", "user", "parang-stage-runtime"), "utf8"),
  );
  expectFn(withDatabase(deployment.databasePath, schemaVersion)).toBe(
    version === "old" ? deployment.initialSchema : SCHEMA_VERSION,
  );
  for (const unit of [CONTROL, WORKER]) {
    expectFn(services.units.get(unit)!.active).toBe(true);
    expectFn(services.units.get(unit)!.sourceRoot).toBe(root);
  }
  if (version === "old" || deployment.initialSchema >= 106) {
    expectFn(withDatabase(deployment.databasePath, deploymentCapacity)).toBe(
      concurrency === null && deployment.initialSchema >= 106 ? 3 : concurrency,
    );
  } else {
    expectFn(
      withDatabase(deployment.databasePath, (database) =>
        database.query("SELECT held FROM compute_admission_holds WHERE reason = 'local_confirmation'").get(),
      ),
    ).toEqual({ held: 1 });
  }
  if (withDatabase(deployment.databasePath, schemaVersion) >= 106)
    expectFn(
      withDatabase(deployment.databasePath, (database) =>
        database.query("SELECT held FROM compute_admission_holds WHERE reason = 'update'").get(),
      ),
    ).toEqual({ held: 0 });
  expectFn(readUpdateHold(deployment.stateDir)).toBe(undefined);
  expectFn(services.violations).toEqual([]);
  expectFn(existsSync(`${deployment.databasePath}.restore-${process.pid}`)).toBe(false);
}
