// The runner: drain, stop, back up, switch, start, restore concurrency, and roll back on failure.
// Every step is recorded in the state file before it starts, so `recoverUpdate` can finish or undo
// the work of a runner that was killed.
import { existsSync } from "node:fs";
import { chmod, copyFile, readFile, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parangRevision } from "../../version.js";
import { targetIntroducesReviewPolicy, verifyActivationBinding } from "./activation.js";
import {
  BACKUP_DATABASE,
  BACKUP_STAGER,
  type BackupMeta,
  createBackup,
  markBackupCompleted,
  markBackupRestored,
  pruneBackups,
  readBackup,
  readPublishedHeads,
  recordPublishedHeads,
  removeBackup,
  restoreDatabase,
  sha256File,
  writeHead,
} from "./backups.js";
import { readEnvFile, setSourceRoot } from "./env-file.js";
import { launcherNote } from "./launcher.js";
import {
  assertSameCutoverSchema,
  COMPUTE_CUTOVER_SCHEMA,
  cancelJobsOfHeads,
  classifyStoppedJobs,
  concurrencyTarget,
  holdBootstrapConcurrency,
  isSupportedBootstrapSource,
  liveRunningJobs,
  outstandingCompute,
  type PublishedHead,
  publishedHeadsSince,
  restoreBootstrapConcurrency,
  schemaVersion,
  setConcurrencyTarget,
  setUpdateAdmissionHold,
  vacuumInto,
  withDatabase,
} from "./live-db.js";
import { describeSource } from "./source-tree.js";
import {
  assertCutoverAwareState,
  cancelPath,
  heldConcurrencyPath,
  readHeldConcurrency,
  readState,
  type UpdateOutcome,
  type UpdatePhase,
  type UpdateState,
  writeState,
} from "./state.js";
import { type Exec, type ServiceManager, UpdateError } from "./system.js";

export interface RunnerDeps {
  readonly exec: Exec;
  readonly services: ServiceManager;
  readonly stateDir: string;
  /** Environment of the process that scheduled or runs this update; locates the target's Bun. */
  readonly environment?: NodeJS.ProcessEnv;
  readonly log: (line: string) => void;
  readonly sleep: (milliseconds: number) => Promise<void>;
  /** Takes an exclusive flock without waiting and returns its release; throws when it is held. */
  readonly lock: (path: string) => Promise<() => void>;
  /** Called between steps. Tests make it never return, which leaves the state as a killed runner would. */
  readonly checkpoint?: (step: string) => Promise<void>;
}

class CancelRequested extends Error {
  constructor() {
    super("Cancelled by parang update --cancel");
  }
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));

class Run {
  constructor(
    readonly deps: RunnerDeps,
    public state: UpdateState,
  ) {}

  get settings() {
    return this.state.settings;
  }

  async save(patch: Partial<UpdateState>): Promise<void> {
    this.state = { ...this.state, ...patch, updatedAt: new Date().toISOString() };
    await writeState(this.deps.stateDir, this.state);
  }

  async enter(phase: UpdatePhase, note?: string): Promise<void> {
    const at = new Date().toISOString();
    this.deps.log(`${phase}${note === undefined ? "" : `: ${note}`}`);
    await this.save({
      phase,
      history: [...this.state.history, { at, phase, ...(note === undefined ? {} : { note }) }],
    });
  }

  /** Records progress within the current phase, which `--status` shows as the last step. */
  async note(note: string): Promise<void> {
    this.deps.log(note);
    await this.save({
      history: [...this.state.history, { at: new Date().toISOString(), phase: this.state.phase, note }],
    });
  }

  step(name: string): Promise<void> {
    return this.deps.checkpoint?.(name) ?? Promise.resolve();
  }

  async finish(outcome: UpdateOutcome, error?: string): Promise<UpdateState> {
    // The launcher runs whichever version the environment file names. An update to an
    // approval-required (0.6.0+) target installs or refreshes it only on successful completion;
    // refusals, failures, cancellations and rollbacks leave it untouched, including recovery.
    const writeLauncher =
      this.state.kind === "rollback" ||
      outcome === "completed" ||
      !targetIntroducesReviewPolicy(this.state.target.version);
    const launcher =
      !writeLauncher || this.settings.launcherPath === undefined
        ? undefined
        : await launcherNote(this.settings.launcherPath);
    if (launcher !== undefined) this.deps.log(launcher);
    this.deps.log(`${outcome}${error === undefined ? "" : `: ${error}`}`);
    await this.save({
      phase: "done",
      outcome,
      ...(error === undefined ? {} : { error }),
      ...(launcher === undefined ? {} : { launcher }),
    });
    await rm(cancelPath(this.deps.stateDir, this.state.id), { force: true });
    // A target saved during the hold after concurrency was restored, before the outcome above ended the hold.
    const held = heldConcurrencyPath(this.deps.stateDir, this.state.id);
    if (existsSync(held)) {
      const value = readHeldConcurrency(this.deps.stateDir, this.state.id)!;
      const legacy = withDatabase(this.settings.databasePath, (database) => {
        if (schemaVersion(database) >= COMPUTE_CUTOVER_SCHEMA) return false;
        setConcurrencyTarget(database, value);
        return true;
      });
      await rm(held, { force: true });
      if (legacy) {
        this.deps.log(`legacy concurrency restored to ${value}, saved during bootstrap`);
        if (value !== this.state.savedConcurrency) await this.save({ savedConcurrency: value });
      } else this.deps.log("discarded obsolete scalar target; configure lanes in Settings or parang env");
    }
    return this.state;
  }
}

/** Save recovery intent before mutating the live database. */
async function holdConcurrency(run: Run): Promise<void> {
  const schema = withDatabase(run.settings.databasePath, schemaVersion);
  if (schema >= COMPUTE_CUTOVER_SCHEMA) {
    await run.save({ admissionHold: "environment" });
    await run.step("hold:saved");
    withDatabase(run.settings.databasePath, (database) => setUpdateAdmissionHold(database, true));
  } else {
    if (run.state.savedConcurrency === undefined)
      await run.save({
        admissionHold: "legacy_bootstrap",
        savedConcurrency: withDatabase(run.settings.databasePath, concurrencyTarget),
      });
    await run.step("hold:saved");
    withDatabase(run.settings.databasePath, (database) =>
      holdBootstrapConcurrency(database, run.state.savedConcurrency ?? null),
    );
  }
  await run.step("hold:zero");
}

/** The old daemon can change the sidecar until its stop completes. Snapshot only after quiescence. */
async function reconcileBootstrapConcurrency(run: Run): Promise<void> {
  if (withDatabase(run.settings.databasePath, schemaVersion) >= COMPUTE_CUTOVER_SCHEMA) return;
  const saved = (await readState(run.deps.stateDir, run.state.id)).savedConcurrency;
  if (saved === undefined) throw new UpdateError("The bootstrap concurrency snapshot is missing");
  await run.save({ savedConcurrency: saved });
  await run.step("bootstrap:saved");
  withDatabase(run.settings.databasePath, (database) => holdBootstrapConcurrency(database, saved));
  await rm(heldConcurrencyPath(run.deps.stateDir, run.state.id), { force: true });
  await run.step("bootstrap:reconciled");
}

async function restoreConcurrency(run: Run): Promise<void> {
  // Inspect the actual schema on every recovery. A bootstrap's saved scalar must never be
  // written after migration, even if it died before recording the new hold contract.
  if (withDatabase(run.settings.databasePath, schemaVersion) >= COMPUTE_CUTOVER_SCHEMA) {
    withDatabase(run.settings.databasePath, (database) => setUpdateAdmissionHold(database, false));
    run.deps.log("update admission hold released; configured lanes and other holds preserved");
    return;
  }
  // The still-running legacy daemon may have saved another target during bootstrap.
  const held = (await readState(run.deps.stateDir, run.state.id)).savedConcurrency;
  if (held !== undefined && held !== run.state.savedConcurrency) await run.save({ savedConcurrency: held });
  const saved = run.state.savedConcurrency;
  if (saved === undefined) return;
  withDatabase(run.settings.databasePath, (database) => restoreBootstrapConcurrency(database, saved));
  run.deps.log(`concurrency restored to ${saved ?? "the default (none saved)"}`);
}

function checkCancel(run: Run): void {
  if (existsSync(cancelPath(run.deps.stateDir, run.state.id))) throw new CancelRequested();
}

/** All post-cutover attempts must terminate; neither --now nor lease expiry proves remote drain. */
async function drain(run: Run): Promise<void> {
  const deadline = Date.now() + run.settings.waitTimeoutMs;
  let reported = -1;
  for (;;) {
    checkCancel(run);
    const running = withDatabase(run.settings.databasePath, (database) => {
      if (schemaVersion(database) >= COMPUTE_CUTOVER_SCHEMA) return outstandingCompute(database);
      return run.settings.now ? [] : liveRunningJobs(database, new Date().toISOString()).map((job) => job.id);
    });
    if (running.length === 0) return;
    if (running.length !== reported) {
      await run.note(`waiting for ${running.length} running review(s): ${running.join(", ")}`);
      reported = running.length;
    }
    if (Date.now() >= deadline)
      throw new UpdateError(
        `Reviews were still running after ${Math.round(run.settings.waitTimeoutMs / 1000)}s: ${running.join(", ")}; reconcile unresolved executions, retry later, or raise --wait-timeout`,
      );
    await run.deps.sleep(run.settings.pollMs);
  }
}

/** Proves the worker and every process it started are gone: they hold the database flock for their lifetime. */
async function proveWorkerGone(run: Run): Promise<void> {
  let release: () => void;
  try {
    release = await run.deps.lock(run.settings.databasePath);
  } catch {
    throw new UpdateError(
      `${run.settings.workerUnit} is stopped but a process still holds the database lock on ${run.settings.databasePath}`,
    );
  }
  release();
}

/**
 * Whether a process holds an exclusive flock on the database file, read from /proc/locks so that the
 * probe never takes the lock itself: a worker starting at that moment would fail its own
 * zero-timeout acquisition.
 */
async function workerHoldsLock(run: Run): Promise<boolean> {
  const inode = String((await stat(run.settings.databasePath)).ino);
  return (await readFile("/proc/locks", "utf8")).split("\n").some((line) => {
    const fields = line.trim().split(/\s+/);
    return fields[1] === "FLOCK" && fields[3] === "WRITE" && fields[5]?.split(":")[2] === inode;
  });
}

/**
 * The deployment the update was planned for must still be the one running: another update may have
 * run between the preflight and this runner. Returns why not, or undefined.
 */
async function deploymentChanged(run: Run): Promise<string | undefined> {
  const { current } = run.state;
  const sourceRoot =
    (await readEnvFile(run.settings.envFile)).values.get("PARANG_SOURCE_ROOT") ||
    join(process.env.HOME ?? "", "coding", "parang");
  const revision = parangRevision(sourceRoot);
  const schema = withDatabase(run.settings.databasePath, schemaVersion);
  if (sourceRoot === current.sourceRoot && revision === current.revision && schema === current.schemaVersion)
    return undefined;
  return `The deployment changed since this ${run.state.kind} was scheduled: it runs ${sourceRoot} (${revision?.slice(0, 12) ?? "unknown revision"}, schema ${schema}), not ${current.sourceRoot} (${current.revision.slice(0, 12)}, schema ${current.schemaVersion}). Nothing was changed; run parang update again`;
}

function assertSupportedRun(state: UpdateState): void {
  assertCutoverAwareState(state);
  if (state.kind === "rollback") {
    if (state.current.schemaVersion < COMPUTE_CUTOVER_SCHEMA)
      throw new UpdateError("The cutover-aware updater supports --rollback only within schema 106 or newer");
    assertSameCutoverSchema(state.current.schemaVersion, state.target.schemaVersion);
    return;
  }
  if (state.current.schemaVersion < COMPUTE_CUTOVER_SCHEMA) {
    if (!isSupportedBootstrapSource(state.current) || state.target.schemaVersion < COMPUTE_CUTOVER_SCHEMA)
      throw new UpdateError(
        "The only supported pre-cutover bootstrap sources are v0.4.0/schema 105 and v0.4.1/schema 105 to schema 106 or newer, initiated by a fresh cutover-aware CLI process",
      );
    if (state.settings.now)
      throw new UpdateError(
        "--now is unsupported across the compute cutover; the v0.4.0 or v0.4.1 bootstrap must drain cleanly",
      );
  } else if (state.target.schemaVersion < COMPUTE_CUTOVER_SCHEMA) {
    assertSameCutoverSchema(state.current.schemaVersion, state.target.schemaVersion);
  }
}

/** A scheduled v4 target keeps its receipt and approved checkout before anything stops; legacy and rollback skip. */
async function checkScheduledActivation(run: Run): Promise<void> {
  if (run.state.kind !== "update") return;
  const { target } = run.state;
  if (target.activation !== undefined) {
    await verifyScheduledActivation(run);
    return;
  }
  if (!targetIntroducesReviewPolicy(target.version)) return;
  throw new UpdateError(
    `The scheduled target ${target.sourceRoot} introduces the v4 review policy, but the reservation has no activation receipt; nothing was changed. Reschedule with --activation-receipt <path>`,
  );
}

/** Before anything changes: a cancel request, a changed deployment or a failed check ends the runner at once. */
async function startChecks(run: Run): Promise<UpdateState | undefined> {
  if (existsSync(cancelPath(run.deps.stateDir, run.state.id)))
    return run.finish("cancelled", new CancelRequested().message);
  let changed: string | undefined;
  try {
    changed = await deploymentChanged(run);
  } catch (error) {
    return run.finish("failed", message(error));
  }
  if (changed !== undefined) return run.finish("failed", changed);
  try {
    await checkScheduledActivation(run);
  } catch (error) {
    return run.finish("failed", message(error));
  }
  return undefined;
}

async function stopBoth(run: Run): Promise<void> {
  await run.deps.services.stop(run.settings.workerUnit);
  await proveWorkerGone(run);
  await run.note(`${run.settings.workerUnit} stopped; stopping ${run.settings.controlUnit}`);
  await run.step("stop:worker");
  await run.deps.services.stop(run.settings.controlUnit);
  await run.step("stop:control");
}

/** Stops the worker, then the control plane, and records what the stop did to running reviews. */
async function stopServices(run: Run): Promise<void> {
  checkCancel(run);
  const before = withDatabase(run.settings.databasePath, (database) =>
    liveRunningJobs(database, new Date().toISOString()),
  );
  await run.deps.services.stop(run.settings.workerUnit);
  const workerKilled = (await run.deps.services.status(run.settings.workerUnit)).result === "timeout";
  await proveWorkerGone(run);
  const stoppedJobs = withDatabase(run.settings.databasePath, (database) => classifyStoppedJobs(database, before));
  await run.save({ stoppedJobs, workerKilled });
  for (const job of stoppedJobs) run.deps.log(`stopped review ${job.id}: ${job.outcome} (${job.state})`);
  await run.note(
    `${run.settings.workerUnit} ${workerKilled ? "was killed by its stop timeout" : "stopped"}; stopping ${run.settings.controlUnit}`,
  );
  await run.step("stop:worker");
  await run.deps.services.stop(run.settings.controlUnit);
  await run.save({ controlKilled: (await run.deps.services.status(run.settings.controlUnit)).result === "timeout" });
  await run.step("stop:control");
}

/**
 * Starts a unit and waits until it is active and `ready`, then until it has stayed so, without a
 * restart, for the stability window. A crash-looping unit is intermittently active, so a single
 * `is-active` sample proves nothing.
 */
async function startUnit(run: Run, unit: string, ready: () => Promise<boolean>, readiness: string): Promise<void> {
  const { services, sleep } = run.deps;
  await services.start(unit);
  const started = await services.status(unit);
  const deadline = Date.now() + run.settings.startTimeoutMs;
  for (;;) {
    const status = await services.status(unit);
    if (status.activeState === "failed" || status.restarts !== started.restarts)
      throw new UpdateError(
        `${unit} failed after its start (ActiveState=${status.activeState}, restarts=${status.restarts}); see journalctl --user -u ${unit}`,
      );
    if (status.activeState === "active" && (await ready())) break;
    if (Date.now() >= deadline)
      throw new UpdateError(
        `${unit} was not ready within ${Math.round(run.settings.startTimeoutMs / 1000)}s: ${readiness} (ActiveState=${status.activeState}); see journalctl --user -u ${unit}`,
      );
    await sleep(run.settings.pollMs);
  }
  const stableUntil = Date.now() + run.settings.stableMs;
  for (;;) {
    const status = await services.status(unit);
    if (status.activeState !== "active" || status.restarts !== started.restarts || !(await ready()))
      throw new UpdateError(
        `${unit} did not stay up (ActiveState=${status.activeState}, restarts=${status.restarts}); see journalctl --user -u ${unit}`,
      );
    const remaining = stableUntil - Date.now();
    if (remaining <= 0) return;
    await sleep(Math.min(run.settings.pollMs, remaining));
  }
}

/** Control plane first (it migrates) until it stays up at `schema`, then the worker until it stays up holding the lock. */
async function startServices(run: Run, schema: number): Promise<void> {
  const { controlUnit, workerUnit, databasePath } = run.settings;
  await startUnit(
    run,
    controlUnit,
    async () => withDatabase(databasePath, schemaVersion) === schema,
    `the database schema is not ${schema}`,
  );
  await run.note(`${controlUnit} is up at schema ${schema}; starting ${workerUnit}`);
  await run.step("start:control");
  if (schema >= COMPUTE_CUTOVER_SCHEMA)
    withDatabase(databasePath, (database) => setUpdateAdmissionHold(database, true));
  await startUnit(run, workerUnit, () => workerHoldsLock(run), "the worker does not hold the database lock");
  await run.step("start:worker");
}

async function installStager(source: string, destination: string): Promise<void> {
  const temporary = join(dirname(destination), `.parang-stage-runtime.${process.pid}.tmp`);
  await copyFile(source, temporary);
  await chmod(temporary, 0o755);
  await rename(temporary, destination);
}

/**
 * Returns to before the update: nothing has changed yet except that the services may be stopped.
 * Starts them again and restores the concurrency target.
 */
async function abort(run: Run, error: unknown): Promise<UpdateState> {
  const outcome = error instanceof CancelRequested ? "cancelled" : "failed";
  let reason = message(error);
  try {
    await startServices(run, run.state.current.schemaVersion);
  } catch (startError) {
    reason = `${reason}; starting ${run.state.current.version} again also failed: ${message(startError)}`;
  }
  await restoreConcurrency(run);
  if (run.state.kind === "update" && run.state.backupId !== undefined)
    await removeBackup(run.settings.backupsDir, run.state.backupId);
  return run.finish(outcome, reason);
}

/**
 * Puts the version and database of `backup` back: stop both units and prove it, collect the heads
 * published since the backup, restore the database, cancel the queued and running jobs of those
 * heads, point PARANG_SOURCE_ROOT back, restore the stager, start both units at the backup's
 * schema, and only then restore the concurrency target. Safe to run again from the start.
 */
async function restoreBackup(run: Run, backup: BackupMeta): Promise<void> {
  const { settings } = run;
  const backupSchema = withDatabase(join(settings.backupsDir, backup.id, BACKUP_DATABASE), schemaVersion);
  if (backupSchema !== backup.previous.schemaVersion)
    throw new UpdateError("The backup database schema does not match its recorded metadata");
  assertSameCutoverSchema(withDatabase(settings.databasePath, schemaVersion), backupSchema);
  // Read before anything stops: an unreadable file must refuse while the deployment still runs.
  const recorded = (await readPublishedHeads(settings.backupsDir)).heads;
  await stopBoth(run);
  if (run.state.publishedHeads === undefined) {
    const heads = headsPublishedSince(run, backup.createdAt, recorded);
    // Kept outside the state file and the backups, before the database that knows them is replaced.
    await recordPublishedHeads(settings.backupsDir, heads, run.state.id);
    await run.save({ publishedHeads: heads });
  }
  for (const head of run.state.publishedHeads ?? [])
    run.deps.log(
      `published after the backup: ${head.repositoryId}#${head.pullRequestNumber} ${head.headSha} (${head.state})`,
    );
  await run.step("restore:heads");
  const directory = join(settings.backupsDir, backup.id);
  if (run.state.kind === "rollback") {
    // The database being replaced, for the operator; taken once, before the first restore.
    const copy = join(directory, `pre-rollback-${run.state.id}.sqlite`);
    if (!existsSync(copy)) {
      await vacuumInto(settings.databasePath, `${copy}.partial`);
      await chmod(`${copy}.partial`, 0o600);
      await rename(`${copy}.partial`, copy);
    }
  }
  await restoreDatabase(join(directory, BACKUP_DATABASE), settings.databasePath);
  await run.step("restore:database");
  const cancelledJobs = withDatabase(settings.databasePath, (database) =>
    cancelJobsOfHeads(database, run.state.publishedHeads ?? []),
  );
  await run.save({ cancelledJobs: [...(run.state.cancelledJobs ?? []), ...cancelledJobs] });
  for (const job of cancelledJobs)
    run.deps.log(
      `cancelled ${job.previousState} ${job.requestAuthority} job ${job.id}: its head was already published`,
    );
  await run.step("restore:cancel");
  await setSourceRoot(settings.envFile, backup.previous.sourceRoot);
  await run.step("restore:env");
  await installStager(join(directory, BACKUP_STAGER), settings.stagerPath);
  await run.step("restore:stager");
  await run.deps.services.daemonReload();
  await run.step("restore:reload");
  await startServices(run, backup.previous.schemaVersion);
}

/**
 * Heads not to run again: those the current database knows were published after `since` (or an
 * earlier rollback cancelled jobs of), and every head an earlier rollback collected. That rollback
 * replaced the database that knew them, so each publication the current database has forgotten is
 * in the published-heads file.
 */
function headsPublishedSince(run: Run, since: string, recorded: readonly PublishedHead[]): PublishedHead[] {
  const heads = new Map<string, PublishedHead>();
  const add = (head: PublishedHead): void => {
    const key = `${head.repositoryId}:${head.pullRequestNumber}:${head.headSha}`;
    if (!heads.has(key)) heads.set(key, head);
  };
  for (const head of withDatabase(run.settings.databasePath, (database) => publishedHeadsSince(database, since)))
    add(head);
  for (const head of recorded) add(head);
  return [...heads.values()].sort((left, right) =>
    `${left.repositoryId}:${left.pullRequestNumber}:${left.headSha}`.localeCompare(
      `${right.repositoryId}:${right.pullRequestNumber}:${right.headSha}`,
    ),
  );
}

/** After the breaking migration only a proven target deployment can be repaired forward. */
async function repairForward(run: Run, reason: string): Promise<UpdateState> {
  try {
    const { current, target, backupId } = run.state;
    const backup = await readBackup(run.settings.backupsDir, backupId!);
    const sourceRoot = (await readEnvFile(run.settings.envFile)).values.get("PARANG_SOURCE_ROOT");
    const actualSchema = withDatabase(run.settings.databasePath, schemaVersion);
    const actualSource = await describeSource(target.sourceRoot);
    const clean = await run.deps.exec(["git", "-C", target.sourceRoot, "diff", "--quiet", "HEAD", "--"]);
    const sameSource = (left: UpdateState["current"], right: UpdateState["current"]): boolean =>
      left.sourceRoot === right.sourceRoot &&
      left.version === right.version &&
      left.revision === right.revision &&
      left.schemaVersion === right.schemaVersion;
    if (
      run.state.kind !== "update" ||
      run.state.phase !== "starting" ||
      !isSupportedBootstrapSource(current) ||
      actualSchema !== target.schemaVersion ||
      actualSchema < COMPUTE_CUTOVER_SCHEMA ||
      sourceRoot !== target.sourceRoot ||
      clean.exitCode !== 0 ||
      !sameSource({ ...actualSource, schemaVersion: actualSchema }, target) ||
      backup.id !== backupId ||
      !sameSource(backup.previous, current) ||
      !sameSource(backup.target, target) ||
      backup.target.tag !== target.tag ||
      (await sha256File(run.settings.stagerPath)) !==
        (await sha256File(join(target.sourceRoot, "systemd", "user", "parang-stage-runtime"))) ||
      (await sha256File(join(run.settings.backupsDir, backup.id, BACKUP_STAGER))) !== backup.previous.stagerSha256 ||
      withDatabase(join(run.settings.backupsDir, backup.id, BACKUP_DATABASE), schemaVersion) !== current.schemaVersion
    )
      throw new UpdateError(
        "The target schema, release identity, backup and update state do not prove a safe repair-forward deployment",
      );
  } catch (error) {
    await run.save({
      error: `${reason}; repair forward blocked: ${message(error)}. Admission remains held; restore the recorded target identity and retry parang update --status`,
    });
    return run.state;
  }
  try {
    withDatabase(run.settings.databasePath, (database) => setUpdateAdmissionHold(database, true));
    await run.note("repairing forward at the migrated target schema; admission remains held");
    await startServices(run, run.state.target.schemaVersion);
  } catch (error) {
    await run.save({
      error: `${reason}; repair forward failed: ${message(error)}. Admission remains held; retry parang update --status`,
    });
    return run.state;
  }
  await run.save({ error: undefined });
  return complete(run);
}

/** Automatic rollback of an update whose backup, switch or start failed. */
async function rollBack(run: Run, reason: string): Promise<UpdateState> {
  try {
    const backup = await readBackup(run.settings.backupsDir, run.state.backupId!);
    assertSameCutoverSchema(withDatabase(run.settings.databasePath, schemaVersion), backup.previous.schemaVersion);
  } catch (error) {
    if (run.state.phase === "starting" && run.state.current.schemaVersion < COMPUTE_CUTOVER_SCHEMA)
      return repairForward(run, reason);
    // Keep admission held: remote/accepted attempts and a migrated database cannot be undone.
    return run.finish(
      "rollback_failed",
      `${reason}; ${message(error)}. Repair forward with the cutover-aware release; admission remains held`,
    );
  }
  if (run.state.phase !== "rolling_back") {
    await run.enter("rolling_back", reason);
    await run.save({ error: reason });
  }
  try {
    await restoreBackup(run, await readBackup(run.settings.backupsDir, run.state.backupId!));
  } catch (error) {
    await restoreConcurrency(run);
    // Whatever runs now came from this update's attempt: a plain --rollback returns to its backup.
    await writeHead(run.settings.backupsDir, run.state.backupId!);
    return run.finish("rollback_failed", `${reason}; the rollback failed too: ${message(error)}`);
  }
  await restoreConcurrency(run);
  // The backup holds the version and database running again now; it is no rollback target.
  await removeBackup(run.settings.backupsDir, run.state.backupId!);
  return run.finish("rolled_back", reason);
}

/** Runs a scheduled update to its end. */
export async function runUpdate(deps: RunnerDeps, initial: UpdateState): Promise<UpdateState> {
  assertSupportedRun(initial);
  const run = new Run(deps, initial);
  const { settings } = run;
  const ended = await startChecks(run);
  if (ended !== undefined) return ended;
  try {
    await run.enter("holding");
    await holdConcurrency(run);
    await run.enter("draining");
    await drain(run);
    await run.step("drained");
    await run.enter("stopping");
    await stopServices(run);
    await reconcileBootstrapConcurrency(run);
  } catch (error) {
    return abort(run, error);
  }
  try {
    await run.enter("backing_up");
    const backup = await createBackup(settings.backupsDir, {
      id: run.state.id,
      databasePath: settings.databasePath,
      envFile: settings.envFile,
      stagerPath: settings.stagerPath,
      previous: run.state.current,
      savedConcurrency: run.state.savedConcurrency ?? null,
      target: run.state.target,
    });
    await run.step("backup:written");
    await run.save({ backupId: backup.id });
    await run.step("backup");
    try {
      await verifyScheduledActivation(run);
    } catch (error) {
      return rollBack(run, message(error));
    }
    await run.enter("switching");
    await setSourceRoot(settings.envFile, run.state.target.sourceRoot);
    await run.step("switch:env");
    await installStager(
      join(run.state.target.sourceRoot, "systemd", "user", "parang-stage-runtime"),
      settings.stagerPath,
    );
    await run.step("switch:stager");
    await deps.services.daemonReload();
    await run.step("switch:reload");
    await run.enter("starting");
    await startServices(run, run.state.target.schemaVersion);
  } catch (error) {
    if (run.state.backupId === undefined) {
      await removeBackup(settings.backupsDir, run.state.id);
      return abort(run, error);
    }
    return rollBack(run, message(error));
  }
  return complete(run);
}

async function verifyScheduledActivation(run: Run): Promise<void> {
  const activation = run.state.target.activation;
  if (activation === undefined) return;
  const environment = run.deps.environment ?? process.env;
  const { values } = await readEnvFile(run.settings.envFile);
  const bun = values.get("PARANG_BUN_SOURCE") || join(environment.HOME ?? "", ".bun", "bin", "bun");
  await verifyActivationBinding({
    exec: run.deps.exec,
    targetRoot: run.state.target.sourceRoot,
    bun,
    receipt: activation,
  });
}

async function complete(run: Run): Promise<UpdateState> {
  if (run.state.phase !== "restoring_concurrency") await run.enter("restoring_concurrency");
  await run.step("restoring:hold");
  await restoreConcurrency(run);
  await run.step("concurrency");
  const { backupsDir } = run.settings;
  const backup = await readBackup(backupsDir, run.state.backupId!);
  if (run.state.kind === "update") {
    await markBackupCompleted(backupsDir, backup.id);
    await writeHead(backupsDir, backup.id);
    for (const id of await pruneBackups(backupsDir)) run.deps.log(`removed old backup ${id}`);
  } else {
    await markBackupRestored(backupsDir, backup.id);
    await writeHead(backupsDir, backup.parent);
  }
  return run.finish("completed");
}

async function checkRollbackBoundary(state: UpdateState): Promise<void> {
  const backup = await readBackup(state.settings.backupsDir, state.backupId!);
  const backupSchema = withDatabase(join(state.settings.backupsDir, backup.id, BACKUP_DATABASE), schemaVersion);
  const liveSchema = withDatabase(state.settings.databasePath, schemaVersion);
  assertSameCutoverSchema(liveSchema, backupSchema);
  if (backupSchema !== state.target.schemaVersion || backupSchema !== backup.previous.schemaVersion)
    throw new UpdateError("The rollback target schema does not match its backup database and metadata");
}

/** Runs a scheduled `--rollback` to its end. */
export async function runRollback(deps: RunnerDeps, initial: UpdateState): Promise<UpdateState> {
  assertSupportedRun(initial);
  assertSameCutoverSchema(withDatabase(initial.settings.databasePath, schemaVersion), initial.target.schemaVersion);
  await checkRollbackBoundary(initial);
  const run = new Run(deps, initial);
  const ended = await startChecks(run);
  if (ended !== undefined) return ended;
  try {
    await run.enter("holding");
    await holdConcurrency(run);
    await run.enter("draining");
    await drain(run);
    await run.step("drained");
    await run.enter("stopping");
    await stopServices(run);
  } catch (error) {
    return abort(run, error);
  }
  return finishRollback(run);
}

async function finishRollback(run: Run): Promise<UpdateState> {
  if (run.state.phase !== "restoring") await run.enter("restoring");
  try {
    await restoreBackup(run, await readBackup(run.settings.backupsDir, run.state.backupId!));
  } catch (error) {
    await restoreConcurrency(run);
    return run.finish("rollback_failed", message(error));
  }
  return complete(run);
}

/**
 * Finishes an update or rollback whose runner died, per the phase it reached: before the stop the
 * services run the old version and only the concurrency target needs restoring; after the switch the
 * backup is restored; once both units are healthy at the target only concurrency is left.
 */
export async function recoverUpdate(deps: RunnerDeps, initial: UpdateState): Promise<UpdateState> {
  assertSupportedRun(initial);
  if (initial.kind === "rollback") {
    assertSameCutoverSchema(withDatabase(initial.settings.databasePath, schemaVersion), initial.target.schemaVersion);
    await checkRollbackBoundary(initial);
  }
  const run = new Run(deps, initial);
  const stopped = `The runner stopped during ${run.state.phase}`;
  deps.log(`recovering ${run.state.kind} ${run.state.id}: ${stopped}`);
  // A cancel request the runner did not get to: the update ends cancelled, as it would have.
  const cancelled = existsSync(cancelPath(deps.stateDir, run.state.id));
  switch (run.state.phase) {
    case "scheduled":
      return cancelled
        ? run.finish("cancelled", new CancelRequested().message)
        : run.finish("failed", "The runner never started");
    case "holding":
    case "draining":
    case "stopping":
      return abort(run, cancelled ? new CancelRequested() : new UpdateError(stopped));
    case "backing_up":
      // The backup may be complete (meta.json written) without its id saved: it is never a rollback target.
      await removeBackup(run.settings.backupsDir, run.state.id);
      return abort(run, new UpdateError(stopped));
    case "switching":
    case "starting":
    case "rolling_back":
      return rollBack(run, run.state.phase === "rolling_back" ? (run.state.error ?? stopped) : stopped);
    case "restoring":
      return finishRollback(run);
    case "restoring_concurrency":
      return complete(run);
    case "done":
      return run.state;
  }
}
