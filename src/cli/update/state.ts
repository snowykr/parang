import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ActivationReceipt } from "./activation.js";
import { writeFileAtomic } from "./env-file.js";
import type { CancelledJob, PublishedHead, StoppedJob } from "./live-db.js";
import type { SourceInfo } from "./source-tree.js";
import { UpdateError } from "./system.js";

/**
 * Where an update or rollback stands. A phase is written before its work starts, so on a restart a
 * phase means "earlier phases are done, this one may be partly done".
 */
export type UpdatePhase =
  | "scheduled"
  /** Persisting the update admission hold (a temporary scalar zero only during bootstrap). */
  | "holding"
  | "draining"
  /** Stopping the worker (proved by the database flock), then the control plane. */
  | "stopping"
  | "backing_up"
  /** Pointing PARANG_SOURCE_ROOT at the target, reinstalling the stager, daemon-reload. */
  | "switching"
  | "starting"
  /** Both units are healthy; release only the update hold, preserving configured lanes. */
  | "restoring_concurrency"
  /** An update returning to its backup: stop, restore, start the previous version. */
  | "rolling_back"
  /** A `--rollback` restoring the backup's database, source root and stager. */
  | "restoring"
  | "done";

export type UpdateOutcome = "completed" | "cancelled" | "failed" | "rolled_back" | "rollback_failed";

/** Paths and settings fixed when the update is scheduled; the runner reads them from here. */
export interface UpdateSettings {
  readonly envFile: string;
  readonly databasePath: string;
  readonly stagerPath: string;
  readonly backupsDir: string;
  readonly controlUnit: string;
  readonly workerUnit: string;
  readonly now: boolean;
  readonly waitTimeoutMs: number;
  /** How long a started unit must stay up without a restart to count as healthy. */
  readonly stableMs: number;
  /** How long a started unit may take to come up (the control plane migrates in this time). */
  readonly startTimeoutMs: number;
  readonly pollMs: number;
  /** Where the `parang` launcher goes (~/.local/bin/parang); absent in a state written before it existed. */
  readonly launcherPath?: string;
}

export interface UpdateState {
  readonly format: 1;
  /** Required before any hold or service mutation; old initiating updaters do not write this. */
  readonly updaterProtocol: 2;
  readonly admissionHold?: "environment" | "legacy_bootstrap";
  readonly id: string;
  readonly kind: "update" | "rollback";
  readonly phase: UpdatePhase;
  readonly outcome?: UpdateOutcome;
  readonly error?: string | undefined;
  /** What the runner did to the `parang` launcher when it finished. */
  readonly launcher?: string;
  readonly settings: UpdateSettings;
  /** The tree the runner runs from: the target of an update, never the code being replaced. */
  readonly runnerRoot: string;
  readonly current: SourceInfo & { readonly schemaVersion: number };
  readonly target: SourceInfo & {
    readonly tag: string | null;
    readonly schemaVersion: number;
    /** The verified activation receipt when the target introduces the v4 review policy. */
    readonly activation?: ActivationReceipt;
  };
  /** Set once the target has been reached through a backup: the backup this update took, or the one a rollback restores. */
  readonly backupId?: string;
  /** Bootstrap-only recovery target, persisted before legacy zero. null: no target was saved. */
  readonly savedConcurrency?: number | null;
  readonly stoppedJobs?: readonly StoppedJob[];
  /** The stop timeout killed the worker. */
  readonly workerKilled?: boolean;
  /** The stop timeout killed the control plane. */
  readonly controlKilled?: boolean;
  readonly publishedHeads?: readonly PublishedHead[];
  readonly cancelledJobs?: readonly CancelledJob[];
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly history: readonly { readonly at: string; readonly phase: UpdatePhase; readonly note?: string }[];
}

export interface UpdateDirectories {
  readonly sourcesDir: string;
  readonly backupsDir: string;
  readonly stateDir: string;
}

/** Defaults under the user's home; PARANG_UPDATE_* variables override each one (used by the rehearsal and tests). */
export function updateDirectories(environment: NodeJS.ProcessEnv = process.env): UpdateDirectories {
  const home = environment.HOME ?? homedir();
  const data = join(home, ".local", "share", "parang");
  return {
    sourcesDir: environment.PARANG_UPDATE_SOURCES_DIR || join(data, "sources"),
    backupsDir: environment.PARANG_UPDATE_BACKUP_DIR || join(data, "backups"),
    stateDir: environment.PARANG_UPDATE_STATE_DIR || join(home, ".local", "state", "parang", "update"),
  };
}

export function newUpdateId(at = new Date()): string {
  return `${at
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z")}-${randomBytes(2).toString("hex")}`;
}

export const statePath = (stateDir: string, id: string): string => join(stateDir, `${id}.json`);
/**
 * One lock for every update and rollback of the deployment: a command holds it from reading the
 * unfinished updates until it has written its own, and a runner (or a recovery) for its lifetime.
 */
export const updateLockPath = (stateDir: string): string => join(stateDir, "update.lock");
/** A cancel request: accepted while the update is scheduled, holding or draining; the stop phase no longer honours it. */
export const cancelPath = (stateDir: string, id: string): string => join(stateDir, `${id}.cancel`);
export const runnerUnit = (id: string): string => `parang-update-${id}.service`;
/**
 * A scalar target written by the still-running schema-105 daemon during bootstrap. New releases
 * never write this sidecar; the updater snapshots its final value after stopping the daemon,
 * before migration, or restores it when aborting before migration.
 */
export const heldConcurrencyPath = (stateDir: string, id: string): string => join(stateDir, `${id}.concurrency`);

export const isTerminal = (state: UpdateState): boolean => state.outcome !== undefined;

export function assertCutoverAwareState(state: UpdateState): void {
  if (state.updaterProtocol !== 2)
    throw new UpdateError(
      "Legacy updater state is unsupported. Start a fresh process from the installed cutover-aware tree: bun run /absolute/new-tree/src/cli/bin.ts update --env-file /absolute/parang.env --yes. Recover any legacy update with its original release before bootstrapping",
    );
}

export async function writeState(stateDir: string, state: UpdateState): Promise<void> {
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  await writeFileAtomic(statePath(stateDir, state.id), `${JSON.stringify(state, null, 2)}\n`, 0o600);
}

export async function readState(stateDir: string, id: string): Promise<UpdateState> {
  const path = statePath(stateDir, id);
  if (!existsSync(path)) throw new UpdateError(`No update ${id} in ${stateDir}`);
  return withHeldConcurrency(stateDir, JSON.parse(await readFile(path, "utf8")) as UpdateState);
}

export function readHeldConcurrency(stateDir: string, id: string): number | undefined {
  const path = heldConcurrencyPath(stateDir, id);
  if (!existsSync(path)) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new UpdateError(`Invalid legacy concurrency sidecar: ${path}`);
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw new UpdateError(`Invalid legacy concurrency sidecar: ${path}`);
  return value;
}

/** An unfinished update's saved target is the one the operator saved during the hold, if any. */
function withHeldConcurrency(stateDir: string, state: UpdateState): UpdateState {
  if (state.outcome !== undefined || state.savedConcurrency === undefined) return state;
  const saved = readHeldConcurrency(stateDir, state.id);
  return saved === undefined ? state : { ...state, savedConcurrency: saved };
}

/** All updates and rollbacks, newest first (ids sort by their start time). */
export async function listStates(stateDir: string): Promise<UpdateState[]> {
  if (!existsSync(stateDir)) return [];
  const ids = (await readdir(stateDir))
    .filter((name) => name.endsWith(".json"))
    .map((name) => name.slice(0, -".json".length))
    .sort()
    .reverse();
  return Promise.all(ids.map((id) => readState(stateDir, id)));
}

/** Unfinished updater details; actual post-cutover admission authority lives in SQLite. */
export interface UpdateHold {
  readonly id: string;
  readonly kind: "update" | "rollback";
  readonly phase: UpdatePhase;
  readonly savedConcurrency: number | null;
  readonly target: string;
  readonly since: string;
}

/** The newest update or rollback (ids sort by their start time), read synchronously for the daemon. */
function newestState(stateDir: string): UpdateState | undefined {
  if (!existsSync(stateDir)) return undefined;
  const newest = readdirSync(stateDir)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .at(-1);
  return newest === undefined
    ? undefined
    : withHeldConcurrency(stateDir, JSON.parse(readFileSync(join(stateDir, newest), "utf8")) as UpdateState);
}

function holdOf(state: UpdateState | undefined): UpdateHold | undefined {
  if (
    state === undefined ||
    state.outcome !== undefined ||
    (state.savedConcurrency === undefined && state.admissionHold === undefined)
  )
    return undefined;
  return {
    id: state.id,
    kind: state.kind,
    phase: state.phase,
    savedConcurrency: state.savedConcurrency ?? null,
    target: state.target.tag ?? state.target.version,
    since: state.history.find((entry) => entry.phase === "holding")?.at ?? state.createdAt,
  };
}

/**
 * The daemon's view of an unfinished update that has saved the concurrency target, from the newest
 * state file. It reads the same file the runner writes, so nothing extra needs cleaning up after a
 * crash: the hold shows until a runner or `parang update --status` finishes that update.
 */
export function readUpdateHold(stateDir: string): UpdateHold | undefined {
  return holdOf(newestState(stateDir));
}
