// `parang update`: preflight, hand-off to the runner, --status, --cancel and --rollback.
import { existsSync } from "node:fs";
import { mkdir, readFile, rm, stat, statfs, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { acquireNativeFileLock } from "../../runtime/native-child-process.js";
import { parangRevision } from "../../version.js";
import {
  type ActivationReceipt,
  readActivationReceipt,
  targetIntroducesReviewPolicy,
  verifyActivationBinding,
} from "./activation.js";
import { BACKUP_DATABASE, type BackupMeta, readBackup, readHead, readPublishedHeads } from "./backups.js";
import { readEnvFile } from "./env-file.js";
import { launcherNote } from "./launcher.js";
import {
  assertSameCutoverSchema,
  COMPUTE_CUTOVER_SCHEMA,
  isSupportedBootstrapSource,
  schemaVersion,
  vacuumInto,
  withDatabase,
} from "./live-db.js";
import { type RunnerDeps, recoverUpdate, runRollback, runUpdate } from "./runner.js";
import {
  describeSource,
  lookupRelease,
  manifestRepository,
  originUrl,
  prepareSourceTree,
  type Release,
  repositorySlug,
  type SourceInfo,
  sourceBunRange,
  sourceVersion,
  withoutCredentials,
} from "./source-tree.js";
import {
  assertCutoverAwareState,
  cancelPath,
  isTerminal,
  listStates,
  newUpdateId,
  readState,
  runnerUnit,
  type UpdateSettings,
  type UpdateState,
  updateDirectories,
  updateLockPath,
  writeState,
} from "./state.js";
import { realExec, runChecked, type ServiceManager, sleep, systemdServices, UpdateError } from "./system.js";

export interface UpdateOptions {
  readonly check?: boolean;
  readonly dryRun?: boolean;
  readonly now?: boolean;
  readonly to?: string;
  readonly envFile?: string;
  readonly waitTimeoutMs?: number;
  readonly yes?: boolean;
  readonly status?: boolean;
  readonly cancel?: boolean;
  readonly rollback?: boolean;
  readonly backup?: string;
  readonly foreground?: boolean;
  readonly sourceRootDir?: string;
  /** Approved review activation receipt for a target that introduces the v4 review policy. */
  readonly activationReceipt?: string;
  /** Internal: run the runner of this scheduled update. */
  readonly run?: string;
  /** The update id of --status and --cancel. */
  readonly id?: string;
}

export interface UpdateDeps extends Omit<RunnerDeps, "stateDir"> {
  readonly environment: NodeJS.ProcessEnv;
  /** The source tree this CLI runs from; a rollback's runner runs from it. */
  readonly codeRoot: string;
  readonly confirm: (question: string) => Promise<boolean>;
  /** Runs the runner attached to this terminal (--foreground) and returns its exit code. */
  readonly runAttached: (
    argv: readonly string[],
    options: { readonly cwd: string; readonly env: Readonly<Record<string, string>> },
  ) => Promise<number>;
  /** How long a scheduled runner may take to report that it started. */
  readonly handOffTimeoutMs?: number;
}

export function defaultUpdateDeps(log: (line: string) => void): UpdateDeps {
  const exec = realExec;
  return {
    exec,
    services: systemdServices(exec),
    environment: process.env,
    codeRoot: resolve(import.meta.dir, "..", "..", ".."),
    log,
    sleep,
    lock: (path) => acquireNativeFileLock(path, 0),
    confirm: async (question) => {
      if (!process.stdin.isTTY) throw new UpdateError("No terminal to confirm on; pass --yes");
      process.stderr.write(`${question} [y/N] `);
      for await (const line of console) return /^y(es)?$/i.test(line.trim());
      return false;
    },
    runAttached: async (argv, options) => {
      const child = Bun.spawn([...argv], {
        cwd: options.cwd,
        env: options.env as Record<string, string>,
        stdio: ["inherit", "inherit", "inherit"],
      });
      return child.exited;
    },
  };
}

const DEFAULT_WAIT_TIMEOUT_MS = 2 * 60 * 60 * 1000;

function secondsFromEnvironment(environment: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = environment[name];
  if (raw === undefined || raw === "") return fallback * 1000;
  if (!/^\d+(\.\d+)?$/.test(raw)) throw new UpdateError(`${name} must be a number of seconds`);
  return Math.round(Number(raw) * 1000);
}

/** What the environment file and the PARANG_UPDATE_* variables say about the deployment. */
interface Deployment {
  readonly envFile: string;
  readonly databasePath: string;
  readonly sourceRoot: string;
  readonly bun: string;
  readonly configPath: string;
  readonly agentDir: string | undefined;
  readonly stagerPath: string;
  readonly controlUnit: string;
  readonly workerUnit: string;
  readonly sourcesDir: string;
  readonly backupsDir: string;
  readonly stateDir: string;
}

async function readDeployment(deps: UpdateDeps, options: UpdateOptions): Promise<Deployment> {
  const environment = deps.environment;
  const home = environment.HOME ?? "";
  const directories = updateDirectories(environment);
  const envFile = options.envFile ?? environment.PARANG_ENV_FILE ?? join(home, ".config", "parang", "parang.env");
  const { values } = await readEnvFile(envFile);
  const databasePath = values.get("PARANG_DATABASE_PATH");
  if (!databasePath) throw new UpdateError(`${envFile} does not set PARANG_DATABASE_PATH`);
  return {
    envFile,
    databasePath,
    // The stager's own defaults.
    sourceRoot: values.get("PARANG_SOURCE_ROOT") || join(home, "coding", "parang"),
    bun: values.get("PARANG_BUN_SOURCE") || join(home, ".bun", "bin", "bun"),
    configPath: values.get("PARANG_CONFIG_PATH") || "/etc/parang/config.toml",
    agentDir: values.get("PARANG_GJC_AGENT_DIR") || undefined,
    stagerPath: environment.PARANG_UPDATE_STAGER || join(home, ".local", "bin", "parang-stage-runtime"),
    controlUnit: environment.PARANG_UPDATE_CONTROL_UNIT || "parang.service",
    workerUnit: environment.PARANG_UPDATE_WORKER_UNIT || "parang-review-worker.service",
    sourcesDir: options.sourceRootDir ?? directories.sourcesDir,
    backupsDir: directories.backupsDir,
    stateDir: directories.stateDir,
  };
}

function settingsOf(deps: UpdateDeps, deployment: Deployment, options: UpdateOptions): UpdateSettings {
  return {
    envFile: deployment.envFile,
    databasePath: deployment.databasePath,
    stagerPath: deployment.stagerPath,
    backupsDir: deployment.backupsDir,
    controlUnit: deployment.controlUnit,
    workerUnit: deployment.workerUnit,
    now: options.now === true,
    waitTimeoutMs: options.waitTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS,
    stableMs: secondsFromEnvironment(deps.environment, "PARANG_UPDATE_STABLE_SECONDS", 20),
    startTimeoutMs: secondsFromEnvironment(deps.environment, "PARANG_UPDATE_START_TIMEOUT_SECONDS", 600),
    pollMs: secondsFromEnvironment(deps.environment, "PARANG_UPDATE_POLL_SECONDS", 2),
    launcherPath: launcherPathOf(deps, deployment),
  };
}

/** The `parang` launcher: next to the stager in ~/.local/bin unless PARANG_UPDATE_LAUNCHER names another path. */
function launcherPathOf(deps: UpdateDeps, deployment: Deployment): string {
  return deps.environment.PARANG_UPDATE_LAUNCHER || join(dirname(deployment.stagerPath), "parang");
}

/** Refuses anything but the two user units: a system-unit deployment is upgraded by hand. */
async function checkUnits(services: ServiceManager, deployment: Deployment): Promise<string[]> {
  const lines: string[] = [];
  for (const unit of [deployment.controlUnit, deployment.workerUnit]) {
    const status = await services.status(unit);
    if (status.loadState !== "loaded") {
      if (await services.systemUnitLoaded(unit))
        throw new UpdateError(
          `${unit} is a system unit. parang update upgrades only the user-unit deployment (systemctl --user); upgrade a system-unit deployment by hand as docs/rollout-runbook.md describes`,
        );
      throw new UpdateError(
        `There is no user unit ${unit} (LoadState=${status.loadState || "unknown"}). parang update upgrades the user-unit deployment described under "User-service installation" in docs/rollout-runbook.md`,
      );
    }
    lines.push(`${unit}: ${status.activeState}${status.activeState === "active" ? "" : " (the update starts it)"}`);
  }
  return lines;
}

async function freeBytes(path: string): Promise<number> {
  let existing = path;
  while (!existsSync(existing)) existing = dirname(existing);
  const stats = await statfs(existing);
  return stats.bavail * stats.bsize;
}

async function databaseBytes(path: string): Promise<number> {
  let total = 0;
  for (const file of [path, `${path}-wal`]) if (existsSync(file)) total += (await stat(file)).size;
  return total;
}

interface MigrationDryRun {
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly durationMs: number;
  readonly integrity: string;
  readonly foreignKeyViolationsBefore: number;
  readonly foreignKeyViolations: number;
}

export interface Preflight {
  readonly current: SourceInfo & { readonly schemaVersion: number };
  readonly release: Release;
  readonly upToDate: boolean;
  readonly target?: SourceInfo & { readonly tag: string; readonly schemaVersion: number };
  readonly migration?: MigrationDryRun;
  readonly warnings: readonly string[];
  readonly checks: readonly string[];
  readonly activation?: ActivationReceipt;
}

async function currentSource(deployment: Deployment) {
  return {
    ...(await describeSource(deployment.sourceRoot)),
    schemaVersion: withDatabase(deployment.databasePath, schemaVersion),
  };
}

/**
 * Where releases come from: PARANG_UPDATE_REPOSITORY and PARANG_UPDATE_REMOTE when set (the remote
 * defaults to the origin of the running tree); otherwise the first GitHub URL of the origin of the
 * running tree, the origin of the tree this CLI runs from, and the `repository` of its package.json.
 * A 0.1.0 tree was often cloned from a local directory, while the tree `update` runs from was cloned
 * from GitHub.
 */
async function releaseRepository(deps: UpdateDeps, deployment: Deployment): Promise<{ remote: string; slug: string }> {
  const environment = deps.environment;
  const runningOrigin = await originUrl(deps.exec, deployment.sourceRoot);
  if (environment.PARANG_UPDATE_REPOSITORY || environment.PARANG_UPDATE_REMOTE) {
    const slug = environment.PARANG_UPDATE_REPOSITORY || repositorySlug(environment.PARANG_UPDATE_REMOTE ?? "");
    if (slug === undefined)
      throw new UpdateError(
        `PARANG_UPDATE_REMOTE (${withoutCredentials(environment.PARANG_UPDATE_REMOTE ?? "")}) is not a GitHub repository; set PARANG_UPDATE_REPOSITORY=owner/name`,
      );
    return {
      remote: environment.PARANG_UPDATE_REMOTE || runningOrigin || `https://github.com/${slug}.git`,
      slug,
    };
  }
  const candidates: [string, string | undefined][] = [
    [`the origin of ${deployment.sourceRoot}`, runningOrigin],
    [`the origin of ${deps.codeRoot}`, await originUrl(deps.exec, deps.codeRoot)],
    [`the repository in ${join(deps.codeRoot, "package.json")}`, await manifestRepository(deps.codeRoot)],
  ];
  for (const [, remote] of candidates) {
    const slug = remote === undefined ? undefined : repositorySlug(remote);
    if (remote !== undefined && slug !== undefined) return { remote, slug };
  }
  throw new UpdateError(
    `No GitHub repository to update from: ${candidates.map(([what, remote]) => `${what} (${remote === undefined ? "none" : withoutCredentials(remote)})`).join(", ")}; set PARANG_UPDATE_REPOSITORY=owner/name`,
  );
}

async function findRelease(deps: UpdateDeps, deployment: Deployment, tag?: string) {
  const { remote, slug } = await releaseRepository(deps, deployment);
  return { remote, slug, release: await lookupRelease(deps.exec, slug, tag) };
}

/**
 * Everything that can fail before anything stops: the environment file, the units, linger, gh,
 * the release, the target source tree, Bun, disk space, `config validate` and a migration of a
 * copy of the live database, both with the target code. Nothing here changes the deployment.
 */
async function preflight(
  deps: UpdateDeps,
  deployment: Deployment,
  options: UpdateOptions,
): Promise<Preflight & { readonly bunVersion?: string }> {
  const { exec, log } = deps;
  const checks: string[] = [`environment file ${deployment.envFile}`];
  checks.push(...(await checkUnits(deps.services, deployment)));
  // A rollback of this update reads it; refuse now if it cannot be read.
  await readPublishedHeads(deployment.backupsDir);
  if (!options.foreground) {
    if (!(await deps.services.lingerEnabled()))
      throw new UpdateError(
        "Linger is off for this user, so the update runner would stop at logout; run loginctl enable-linger, or use --foreground",
      );
    checks.push("linger: yes");
  }
  await runChecked(exec, ["gh", "auth", "status"], "gh auth status");
  checks.push("gh: authenticated");
  const current = await currentSource(deployment);
  if (current.schemaVersion < COMPUTE_CUTOVER_SCHEMA) {
    if (!isSupportedBootstrapSource(current))
      throw new UpdateError(
        "The only supported pre-cutover bootstrap sources are v0.4.0/schema 105 and v0.4.1/schema 105; start a fresh process: bun run /absolute/new-tree/src/cli/bin.ts update --env-file /absolute/parang.env --yes",
      );
    if (options.now)
      throw new UpdateError(
        "--now is unsupported across the compute cutover; the v0.4.0 or v0.4.1 bootstrap must drain cleanly",
      );
  }
  const { remote, slug, release } = await findRelease(deps, deployment, options.to);
  checks.push(`release ${release.tag} of ${slug}`);
  if (Bun.semver.order(release.version, current.version) <= 0) {
    if (options.to !== undefined)
      throw new UpdateError(
        `${release.tag} is not newer than the running ${current.version}; to go back, use parang update --rollback`,
      );
    return { current, release, upToDate: true, warnings: [], checks };
  }
  const targetRoot = await prepareSourceTree(exec, {
    sourcesDir: deployment.sourcesDir,
    tag: release.tag,
    remote,
    bun: deployment.bun,
    log,
  });
  const targetVersion = await sourceVersion(targetRoot);
  if (targetVersion !== release.version)
    throw new UpdateError(`${targetRoot} has version ${targetVersion}, but the release is ${release.tag}`);
  checks.push(`source tree ${targetRoot}`);
  const activation = await activationForTarget(deps, deployment, options, targetRoot, targetVersion);
  if (activation !== undefined) checks.push("activation receipt verified");
  const bunVersion = (await runChecked(exec, [deployment.bun, "--version"], `${deployment.bun} --version`)).trim();
  const range = await sourceBunRange(targetRoot);
  if (range !== undefined && !Bun.semver.satisfies(bunVersion, range))
    throw new UpdateError(`${release.tag} needs Bun ${range}, but ${deployment.bun} is ${bunVersion}`);
  checks.push(`bun ${bunVersion}${range === undefined ? "" : ` (${range})`}`);
  if (!existsSync(join(targetRoot, "systemd", "user", "parang-stage-runtime")))
    throw new UpdateError(`${targetRoot} has no systemd/user/parang-stage-runtime`);
  if (!existsSync(deployment.stagerPath)) throw new UpdateError(`The stager ${deployment.stagerPath} does not exist`);
  const needed = 2 * (await databaseBytes(deployment.databasePath)) + 256 * 1024 * 1024;
  const free = await freeBytes(deployment.backupsDir);
  if (free < needed)
    throw new UpdateError(
      `${deployment.backupsDir} has ${Math.floor(free / 2 ** 20)} MiB free; the copies need ${Math.ceil(needed / 2 ** 20)} MiB`,
    );
  checks.push(`disk: ${Math.floor(free / 2 ** 20)} MiB free`);
  // Desired Local capacity, not transient readiness or an admission hold, determines whether
  // local provisioning is required. The legacy bootstrap remains local-only.
  const needsLocalProvisioning =
    current.schemaVersion < COMPUTE_CUTOVER_SCHEMA ||
    withDatabase(deployment.databasePath, (database) => {
      const local = database
        .query<{ enabled: number; lane_limit: number }, []>(
          "SELECT enabled, lane_limit FROM compute_environments WHERE id = 'local' AND kind = 'local' AND removed_at IS NULL",
        )
        .get();
      if (!local) throw new UpdateError("The database has no Local compute environment");
      return local.enabled === 1 && local.lane_limit > 0;
    });
  if (needsLocalProvisioning && deployment.agentDir === undefined)
    throw new UpdateError(`${deployment.envFile} does not set PARANG_GJC_AGENT_DIR, which Local execution needs`);
  const run = (args: readonly string[], what: string, env: Record<string, string | undefined> = {}) =>
    runChecked(exec, [deployment.bun, "run", "src/cli/bin.ts", ...args, "--json"], what, {
      cwd: targetRoot,
      env: { ...deps.environment, ...env },
    });
  const validation = JSON.parse(
    await run(["config", "validate", deployment.configPath], `config validate with ${release.tag}`, {
      // Clear even a stale deployment/shell directory: only the controller configuration applies
      // while Local is disabled or has zero desired lanes. Remote presets are checked on executors.
      PARANG_GJC_AGENT_DIR: needsLocalProvisioning ? deployment.agentDir : "",
    }),
  ) as { data: { warnings: string[] } };
  checks.push(`config validate ${deployment.configPath} with ${release.tag}`);
  const migration = await migrateCopy(deployment, (copy) =>
    run(["db", "migrate-copy", copy], `the migration dry run with ${release.tag}`),
  );
  if (migration.toVersion < COMPUTE_CUTOVER_SCHEMA)
    throw new UpdateError("The target must support the compute-environment schema (106 or newer)");
  checks.push(
    `migration dry run: schema ${migration.fromVersion} -> ${migration.toVersion} in ${migration.durationMs} ms, integrity ${migration.integrity}, ${migration.foreignKeyViolations} foreign key violation(s)`,
  );
  return {
    current,
    release,
    upToDate: false,
    target: {
      ...(await describeSource(targetRoot)),
      tag: release.tag,
      schemaVersion: migration.toVersion,
    },
    migration,
    warnings: validation.data.warnings,
    checks,
    bunVersion,
    ...(activation === undefined ? {} : { activation }),
  };
}

async function activationForTarget(
  deps: UpdateDeps,
  deployment: Deployment,
  options: UpdateOptions,
  targetRoot: string,
  targetVersion: string,
): Promise<ActivationReceipt | undefined> {
  if (!targetIntroducesReviewPolicy(targetRoot, targetVersion)) return undefined;
  if (options.activationReceipt === undefined)
    throw new UpdateError(
      `The target ${targetRoot} introduces the v4 review policy; pass --activation-receipt <path> with the receipt printed by scripts/release/activation.ts before reserving the update`,
    );
  const receipt = await readActivationReceipt(options.activationReceipt);
  await verifyActivationBinding({ exec: deps.exec, targetRoot, bun: deployment.bun, receipt });
  return receipt;
}

async function migrateCopy(
  deployment: Deployment,
  migrate: (copy: string) => Promise<string>,
): Promise<MigrationDryRun> {
  const copy = join(deployment.backupsDir, `.dry-run-${process.pid}.sqlite`);
  await mkdir(deployment.backupsDir, { recursive: true, mode: 0o700 });
  try {
    await vacuumInto(deployment.databasePath, copy);
    const migration = (JSON.parse(await migrate(copy)) as { data: MigrationDryRun }).data;
    if (migration.integrity !== "ok")
      throw new UpdateError(`The migrated copy failed integrity_check: ${migration.integrity}`);
    if (migration.foreignKeyViolations > migration.foreignKeyViolationsBefore)
      throw new UpdateError(
        `The migration adds foreign key violations: ${migration.foreignKeyViolationsBefore} before, ${migration.foreignKeyViolations} after`,
      );
    return migration;
  } finally {
    await Promise.all(["", "-wal", "-shm"].map((suffix) => rm(`${copy}${suffix}`, { force: true })));
  }
}

/** A scheduled update this young may still be waiting for its runner to take the update lock. */
const STARTING_MS = 60_000;
const isStarting = (state: UpdateState): boolean =>
  state.phase === "scheduled" && Date.now() - Date.parse(state.createdAt) < STARTING_MS;

/** Takes the deployment's update lock and records who holds it; undefined while someone else does. */
async function tryUpdateLock(deps: UpdateDeps, stateDir: string, holder: string): Promise<(() => void) | undefined> {
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const path = updateLockPath(stateDir);
  let release: () => void;
  try {
    release = await deps.lock(path);
  } catch {
    return undefined;
  }
  await writeFile(path, `${holder}\n`);
  return release;
}

async function takeUpdateLock(deps: UpdateDeps, stateDir: string, holder: string, waitMs = 0): Promise<() => void> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const release = await tryUpdateLock(deps, stateDir, holder);
    if (release !== undefined) return release;
    if (Date.now() >= deadline) break;
    await deps.sleep(250);
  }
  const current = (await readFile(updateLockPath(stateDir), "utf8")).trim() || "unknown";
  throw new UpdateError(`Another update or rollback is running (${current}); follow it with parang update --status`);
}

function runnerDeps(deps: UpdateDeps, stateDir: string): RunnerDeps {
  return { ...deps, stateDir };
}

/**
 * Recovers `state` if nothing runs it: no runner or command holds the update lock, and it is not a
 * runner that is still starting. Returns undefined while it runs.
 */
async function recoverIfOrphaned(
  deps: UpdateDeps,
  stateDir: string,
  state: UpdateState,
): Promise<UpdateState | undefined> {
  if (isTerminal(state)) return state;
  assertCutoverAwareState(state);
  if (isStarting(state)) return undefined;
  const release = await tryUpdateLock(deps, stateDir, `recovery of ${state.id} (pid ${process.pid})`);
  if (release === undefined) return undefined;
  try {
    const orphan = await readState(stateDir, state.id);
    if (isTerminal(orphan)) return orphan;
    deps.log(
      `Recovering ${orphan.kind} ${orphan.id}, whose runner stopped during ${orphan.phase}; this can take minutes. If it is interrupted, run parang update --status again to resume it.`,
    );
    return await recoverUpdate(runnerDeps(deps, stateDir), orphan);
  } finally {
    release();
  }
}

/**
 * With the update lock held, every unfinished update is orphaned (its runner would hold the lock)
 * unless it is still starting. An orphan is recovered first: it may hold concurrency at 0, which
 * must not be saved as the target.
 */
async function settleUnfinished(deps: UpdateDeps, stateDir: string): Promise<UpdateState[]> {
  const recovered: UpdateState[] = [];
  for (const state of (await listStates(stateDir)).filter((candidate) => !isTerminal(candidate))) {
    assertCutoverAwareState(state);
    if (isStarting(state))
      throw new UpdateError(
        `${state.kind === "update" ? "Update" : "Rollback"} ${state.id} is starting; follow it with parang update --status`,
      );
    recovered.push(await recoverUpdate(runnerDeps(deps, stateDir), state));
  }
  return recovered;
}

async function confirmOrRefuse(deps: UpdateDeps, options: UpdateOptions, question: string): Promise<void> {
  if (options.yes) return;
  if (!(await deps.confirm(question))) throw new UpdateError("Not confirmed; nothing was changed");
}

/** The operator's PATH for the runner, without the entries `bun run` adds (node_modules/.bin, /tmp/bun-node-*). */
export function runnerPath(path: string | undefined): string {
  const entries = (path ?? "")
    .split(":")
    .filter((entry) => entry !== "" && !entry.endsWith("/node_modules/.bin") && !/\/bun-node-[^/]*$/.test(entry));
  return entries.length > 0 ? entries.join(":") : "/usr/local/bin:/usr/bin:/bin";
}

/** Starts the runner from `state.runnerRoot`: a transient user unit, or attached with --foreground. */
async function launch(
  deps: UpdateDeps,
  deployment: Deployment,
  state: UpdateState,
  foreground: boolean,
): Promise<UpdateState> {
  const argv = [deployment.bun, "run", "src/cli/bin.ts", "update", "--run", state.id];
  const env = { PATH: runnerPath(deps.environment.PATH), PARANG_UPDATE_STATE_DIR: deployment.stateDir };
  if (foreground) {
    const exitCode = await deps.runAttached(argv, {
      cwd: state.runnerRoot,
      env: { ...deps.environment, ...env } as Record<string, string>,
    });
    const ended = await readState(deployment.stateDir, state.id);
    if (isTerminal(ended)) return ended;
    // The runner exited before it finished: finish its work now, while nothing else holds the lock.
    const release = await takeUpdateLock(deps, deployment.stateDir, `recovery of ${state.id} (pid ${process.pid})`);
    try {
      const orphan = await readState(deployment.stateDir, state.id);
      if (isTerminal(orphan)) return orphan;
      const recovered = await recoverUpdate(runnerDeps(deps, deployment.stateDir), orphan);
      return {
        ...recovered,
        error: `The runner exited with code ${exitCode}; ${recovered.error ?? recovered.outcome}`,
      };
    } finally {
      release();
    }
  }
  try {
    await deps.services.runDetached(runnerUnit(state.id), argv, { cwd: state.runnerRoot, env });
  } catch (error) {
    // No runner exists; the update must not count as starting.
    const reason = error instanceof Error ? error.message : String(error);
    await writeState(deployment.stateDir, {
      ...state,
      phase: "done",
      outcome: "failed",
      error: reason,
      updatedAt: new Date().toISOString(),
    });
    throw new UpdateError(`${reason}. Nothing was changed`);
  }
  const deadline = Date.now() + (deps.handOffTimeoutMs ?? 30_000);
  for (;;) {
    const current = await readState(deployment.stateDir, state.id);
    if (current.phase !== "scheduled") return current;
    if (Date.now() >= deadline) {
      const release = await tryUpdateLock(deps, deployment.stateDir, `recovery of ${state.id} (pid ${process.pid})`);
      if (release === undefined) return current;
      try {
        const latest = await readState(deployment.stateDir, state.id);
        if (latest.phase !== "scheduled") return latest;
        await recoverUpdate(runnerDeps(deps, deployment.stateDir), latest);
      } finally {
        release();
      }
      throw new UpdateError(
        `The runner did not start; see journalctl --user -u ${runnerUnit(state.id)}. Nothing was changed`,
      );
    }
    await deps.sleep(250);
  }
}

export type UpdateResult =
  | {
      readonly mode: "check";
      readonly current: SourceInfo;
      readonly latest: Release;
      readonly updateAvailable: boolean;
    }
  | { readonly mode: "dry-run"; readonly preflight: Preflight }
  | { readonly mode: "up-to-date"; readonly preflight: Preflight; readonly launcher: string }
  | { readonly mode: "recovered"; readonly recovered: readonly UpdateState[] }
  | {
      readonly mode: "scheduled" | "foreground" | "run" | "status" | "cancel";
      readonly state: UpdateState | null;
      readonly running?: boolean;
    }
  | { readonly mode: "rollback"; readonly state: UpdateState; readonly backup: BackupMeta };

export async function runUpdateCommand(options: UpdateOptions, deps: UpdateDeps): Promise<UpdateResult> {
  const stateDir = updateDirectories(deps.environment).stateDir;
  if (options.run !== undefined)
    return { mode: "run", state: requireCompleted(await runScheduled(deps, stateDir, options.run)) };
  if (options.status) return status(deps, stateDir, options.id);
  if (options.cancel) return { mode: "cancel", state: await cancel(deps, stateDir, options.id) };
  const deployment = await readDeployment(deps, options);
  if (options.check) {
    const current = await describeSource(deployment.sourceRoot);
    const { release } = await findRelease(deps, deployment);
    return {
      mode: "check",
      current,
      latest: release,
      updateAvailable: Bun.semver.order(release.version, current.version) > 0,
    };
  }
  if (options.dryRun) return { mode: "dry-run", preflight: await preflight(deps, deployment, options) };
  // From reading the unfinished updates until this one's state is written, no other command or
  // runner may start: the preflight, the prompt and the saved concurrency must stay true.
  const release = await takeUpdateLock(deps, stateDir, `a parang update command (pid ${process.pid})`);
  let prepared: UpdateResult | { readonly state: UpdateState; readonly backup?: BackupMeta };
  try {
    const recovered = await settleUnfinished(deps, stateDir);
    prepared =
      recovered.length > 0
        ? { mode: "recovered", recovered }
        : options.rollback
          ? await prepareRollback(deps, deployment, options)
          : await prepareUpdate(deps, deployment, options);
  } finally {
    release();
  }
  if ("mode" in prepared) return prepared;
  const launched = await launch(deps, deployment, prepared.state, options.foreground === true);
  // A scheduled runner may already have ended, failed or cancelled at its start checks.
  if (options.foreground || isTerminal(launched)) requireCompleted(launched);
  if (prepared.backup !== undefined) return { mode: "rollback", state: launched, backup: prepared.backup };
  return { mode: options.foreground ? "foreground" : "scheduled", state: launched };
}

async function prepareUpdate(
  deps: UpdateDeps,
  deployment: Deployment,
  options: UpdateOptions,
): Promise<UpdateResult | { readonly state: UpdateState }> {
  const checked = await preflight(deps, deployment, options);
  if (checked.upToDate || checked.target === undefined)
    // Nothing to update, but the launcher is installed (or reported) all the same.
    return {
      mode: "up-to-date",
      preflight: checked,
      launcher: await launcherNote(launcherPathOf(deps, deployment)),
    };
  for (const line of checked.checks) deps.log(`ok: ${line}`);
  for (const warning of checked.warnings) deps.log(`warning: ${warning}`);
  await confirmOrRefuse(
    deps,
    options,
    `Update ${checked.current.version} (${checked.current.revision.slice(0, 12)}, schema ${checked.current.schemaVersion}) to ${checked.target.tag} (schema ${checked.target.schemaVersion})${options.now ? " now, interrupting running reviews" : " once running reviews finish"}?`,
  );
  if (checked.activation !== undefined)
    await verifyActivationBinding({
      exec: deps.exec,
      targetRoot: checked.target.sourceRoot,
      bun: deployment.bun,
      receipt: checked.activation,
    });
  const target =
    checked.activation === undefined ? checked.target : { ...checked.target, activation: checked.activation };
  const at = new Date();
  const id = newUpdateId(at);
  const state: UpdateState = {
    format: 1,
    updaterProtocol: 2,
    id,
    kind: "update",
    phase: "scheduled",
    settings: settingsOf(deps, deployment, options),
    runnerRoot: checked.target.sourceRoot,
    current: checked.current,
    target,
    createdAt: at.toISOString(),
    updatedAt: at.toISOString(),
    history: [{ at: at.toISOString(), phase: "scheduled" }],
  };
  await writeState(deployment.stateDir, state);
  return { state };
}

/**
 * The backup a rollback restores: `--backup <id>`, or the one whose update made the running
 * deployment, which is one step back along its own history.
 */
async function rollbackTarget(backupsDir: string, id: string | undefined): Promise<BackupMeta> {
  if (id !== undefined) return readBackup(backupsDir, id);
  const head = await readHead(backupsDir);
  if (head === null)
    throw new UpdateError(
      "There is no backup to roll back to by default: no recorded update made the running deployment; pass --backup <id> to choose one",
    );
  if (!existsSync(join(backupsDir, head, "meta.json")))
    throw new UpdateError(
      `Backup ${head}, whose update made the running deployment, was removed; pass --backup <id> to choose another`,
    );
  return readBackup(backupsDir, head);
}

async function prepareRollback(
  deps: UpdateDeps,
  deployment: Deployment,
  options: UpdateOptions,
): Promise<{ readonly state: UpdateState; readonly backup: BackupMeta }> {
  await checkUnits(deps.services, deployment);
  if (!options.foreground && !(await deps.services.lingerEnabled()))
    throw new UpdateError(
      "Linger is off for this user, so the rollback runner would stop at logout; run loginctl enable-linger, or use --foreground",
    );
  await readPublishedHeads(deployment.backupsDir);
  const backup = await rollbackTarget(deployment.backupsDir, options.backup);
  if (!existsSync(join(backup.previous.sourceRoot, "package.json")))
    throw new UpdateError(`The source tree of backup ${backup.id}, ${backup.previous.sourceRoot}, no longer exists`);
  const revision = parangRevision(backup.previous.sourceRoot);
  if (revision !== backup.previous.revision)
    throw new UpdateError(
      `The source tree of backup ${backup.id}, ${backup.previous.sourceRoot}, is at ${revision?.slice(0, 12) ?? "an unknown revision"}, not at the recorded ${backup.previous.revision.slice(0, 12)}; check out ${backup.previous.revision} there first`,
    );
  const current = await currentSource(deployment);
  assertSameCutoverSchema(current.schemaVersion, backup.previous.schemaVersion);
  const backupSchema = withDatabase(join(deployment.backupsDir, backup.id, BACKUP_DATABASE), schemaVersion);
  assertSameCutoverSchema(current.schemaVersion, backupSchema);
  if (backupSchema !== backup.previous.schemaVersion)
    throw new UpdateError("The backup database schema does not match its recorded metadata");
  if (current.schemaVersion < COMPUTE_CUTOVER_SCHEMA)
    throw new UpdateError("The cutover-aware updater supports --rollback only within schema 106 or newer");
  await confirmOrRefuse(
    deps,
    options,
    `Roll back ${current.version} (schema ${current.schemaVersion}) to ${backup.previous.version} (${backup.previous.revision.slice(0, 12)}, schema ${backup.previous.schemaVersion}) and the database of ${backup.createdAt}? Everything recorded since then is replaced.`,
  );
  const at = new Date();
  const state: UpdateState = {
    format: 1,
    updaterProtocol: 2,
    id: newUpdateId(at),
    kind: "rollback",
    phase: "scheduled",
    settings: settingsOf(deps, deployment, options),
    runnerRoot: deps.codeRoot,
    current,
    target: { ...backup.previous, tag: null },
    backupId: backup.id,
    createdAt: at.toISOString(),
    updatedAt: at.toISOString(),
    history: [{ at: at.toISOString(), phase: "scheduled" }],
  };
  await writeState(deployment.stateDir, state);
  return { state, backup };
}

/** The runner, and a --foreground command, fail unless the update or rollback completed. */
function requireCompleted(state: UpdateState): UpdateState {
  if (state.outcome === "completed") return state;
  throw new UpdateError(
    `${state.kind === "update" ? "Update" : "Rollback"} ${state.id} ${state.outcome === undefined ? `has not ended (${state.phase})` : `ended ${state.outcome}`}${state.error === undefined ? "" : `: ${state.error}`}. See parang update --status ${state.id}`,
  );
}

async function runScheduled(deps: UpdateDeps, stateDir: string, id: string): Promise<UpdateState> {
  const state = await readState(stateDir, id);
  if (isTerminal(state)) return state;
  assertCutoverAwareState(state);
  if (state.kind === "rollback")
    assertSameCutoverSchema(withDatabase(state.settings.databasePath, schemaVersion), state.target.schemaVersion);
  // A command or a --status recovery may hold the lock for a moment (the command until just before it starts this runner).
  const release = await takeUpdateLock(deps, stateDir, `${state.kind} ${id} (runner pid ${process.pid})`, 10_000);
  try {
    const current = await readState(stateDir, id);
    const runner = runnerDeps(deps, stateDir);
    if (current.phase !== "scheduled") return await recoverUpdate(runner, current);
    return await (current.kind === "update" ? runUpdate(runner, current) : runRollback(runner, current));
  } finally {
    release();
  }
}

async function newestUnfinished(stateDir: string): Promise<UpdateState | undefined> {
  return (await listStates(stateDir)).find((state) => !isTerminal(state));
}

async function status(deps: UpdateDeps, stateDir: string, id?: string): Promise<UpdateResult> {
  const state =
    id === undefined
      ? ((await newestUnfinished(stateDir)) ?? (await listStates(stateDir))[0])
      : await readState(stateDir, id);
  if (state === undefined) return { mode: "status", state: null };
  const recovered = await recoverIfOrphaned(deps, stateDir, state);
  return recovered === undefined ? { mode: "status", state, running: true } : { mode: "status", state: recovered };
}

const CANCELLABLE = new Set(["scheduled", "holding", "draining"]);

async function cancel(deps: UpdateDeps, stateDir: string, id?: string): Promise<UpdateState> {
  const state = id === undefined ? await newestUnfinished(stateDir) : await readState(stateDir, id);
  if (state === undefined) throw new UpdateError("There is no unfinished update to cancel");
  if (isTerminal(state)) throw new UpdateError(`${state.kind} ${state.id} already ended: ${state.outcome}`);
  assertCutoverAwareState(state);
  // The request comes first, so that a runner that died before it ends cancelled when it is recovered.
  if (CANCELLABLE.has(state.phase)) await writeFile(cancelPath(stateDir, state.id), "");
  const recovered = await recoverIfOrphaned(deps, stateDir, state);
  if (recovered !== undefined) return recovered;
  if (!CANCELLABLE.has(state.phase))
    throw new UpdateError(
      `${state.kind} ${state.id} is past the drain (${state.phase}) and can no longer be cancelled: it ends on the new version or rolls back. Follow it with parang update --status`,
    );
  for (;;) {
    const current = await readState(stateDir, state.id);
    if (isTerminal(current) || !CANCELLABLE.has(current.phase)) return current;
    // A runner killed before it saw the request: its recovery ends the update cancelled.
    const recovered = await recoverIfOrphaned(deps, stateDir, current);
    if (recovered !== undefined) return recovered;
    await deps.sleep(250);
  }
}
