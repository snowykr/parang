import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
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
  /** Saving the concurrency target, then writing 0. */
  | "holding"
  | "draining"
  /** Stopping the worker (proved by the database flock), then the control plane. */
  | "stopping"
  | "backing_up"
  /** Pointing PARANG_SOURCE_ROOT at the target, reinstalling the stager, daemon-reload. */
  | "switching"
  | "starting"
  /** Both units are healthy at the target schema; only the concurrency target is left. */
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
  readonly id: string;
  readonly kind: "update" | "rollback";
  readonly phase: UpdatePhase;
  readonly outcome?: UpdateOutcome;
  readonly error?: string;
  /** What the runner did to the `parang` launcher when it finished. */
  readonly launcher?: string;
  readonly settings: UpdateSettings;
  /** The tree the runner runs from: the target of an update, never the code being replaced. */
  readonly runnerRoot: string;
  readonly current: SourceInfo & { readonly schemaVersion: number };
  readonly target: SourceInfo & { readonly tag: string | null; readonly schemaVersion: number };
  /** Set once the target has been reached through a backup: the backup this update took, or the one a rollback restores. */
  readonly backupId?: string;
  /** Present once persisted, before 0 is written. null: no target was saved. */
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
 * A concurrency target the operator saved during the hold (saveHeldConcurrency). Only the control
 * plane writes it, so the runner, which rewrites the state file from memory, never loses it.
 */
export const heldConcurrencyPath = (stateDir: string, id: string): string => join(stateDir, `${id}.concurrency`);

export const isTerminal = (state: UpdateState): boolean => state.outcome !== undefined;

export async function writeState(stateDir: string, state: UpdateState): Promise<void> {
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  await writeFileAtomic(statePath(stateDir, state.id), `${JSON.stringify(state, null, 2)}\n`, 0o600);
}

export async function readState(stateDir: string, id: string): Promise<UpdateState> {
  const path = statePath(stateDir, id);
  if (!existsSync(path)) throw new UpdateError(`No update ${id} in ${stateDir}`);
  return withHeldConcurrency(stateDir, JSON.parse(await readFile(path, "utf8")) as UpdateState);
}

/** An unfinished update's saved target is the one the operator saved during the hold, if any. */
function withHeldConcurrency(stateDir: string, state: UpdateState): UpdateState {
  const path = heldConcurrencyPath(stateDir, state.id);
  if (state.outcome !== undefined || state.savedConcurrency === undefined || !existsSync(path)) return state;
  return { ...state, savedConcurrency: JSON.parse(readFileSync(path, "utf8")) as number };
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

/** What the dashboard shows while an update holds concurrency at 0. */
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
  if (state === undefined || state.outcome !== undefined || state.savedConcurrency === undefined) return undefined;
  return {
    id: state.id,
    kind: state.kind,
    phase: state.phase,
    savedConcurrency: state.savedConcurrency,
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

/**
 * A concurrency target written while an update holds concurrency at 0 (the dashboard or `runtime
 * concurrency set`): it replaces the target the update saved, which the runner restores when it
 * ends, and the live target stays 0. Returns the hold it changed, or undefined when no update holds
 * concurrency and the caller writes the live target.
 */
export function saveHeldConcurrency(stateDir: string, value: number): UpdateHold | undefined {
  const hold = holdOf(newestState(stateDir));
  if (hold === undefined) return undefined;
  const path = heldConcurrencyPath(stateDir, hold.id);
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${value}\n`, { mode: 0o600 });
  renameSync(temporary, path);
  return { ...hold, savedConcurrency: value };
}
