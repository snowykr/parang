import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";

/**
 * Opt-in, bounded observations of review source preparation (#382).
 *
 * Every instrumented path takes an optional {@link SourceObservation}; without
 * one it does no extra filesystem work, timing or allocation beyond a single
 * `undefined` check. Labels are fixed unions only: never a path, repository,
 * attempt ID, SHA, credential or raw Git output.
 */

/** Which preparation owns the work. Parallel roles are never summed together. */
export type SourceRole = "local" | "controller_evidence" | "ssh_resident";

/** Timed phases. Integrators may time the outer phases with {@link observeSourcePhase}. */
export type SourcePhase =
  /** Queue, admission or resource-permit wait before preparation starts. */
  | "admission_wait"
  /** Controller repository cache flock before fetch. */
  | "lock_wait"
  /** Resident source cache root lock before the seed copy (bounded wait). */
  | "seed_lock_wait"
  /** Copy of cached objects into the attempt repository, under the lock. */
  | "seed"
  /** One PR metadata/API call (not Git transfer). */
  | "metadata"
  /** One Git fetch command (negotiation and payload together). */
  | "fetch"
  /** Exact-object and graph verification. */
  | "verify"
  /** Pack compaction actually run. */
  | "gc"
  /** Resident source cache root lock before write-back (no wait). */
  | "writeback_lock_wait"
  /** Copy of attempt objects into a cache staging generation and swap-in, under the lock. */
  | "writeback"
  /** Cache pruning and eviction. */
  | "evict"
  /** Controller repository cache flock before evidence retention. */
  | "retain_lock_wait"
  /** Evidence snapshot creation, linking and pinning, under the lock. */
  | "retain"
  /** Object linking into a checkout. */
  | "link"
  | "checkout"
  | "session_setup"
  | "cleanup"
  | "reclaim"
  /** Whole preparation entry point, from call to return or throw. */
  | "prepare";

/** `bypassed`: an optional cache step was skipped (busy lock); the preparation itself continued. */
export type SourceOutcome = "ok" | "bypassed" | "error" | "aborted";

/** Counted decisions. Each is a distinct event: a seed hit is not a skipped fetch. */
export type SourceEvent =
  /** No usable cache entry existed. */
  | "cache_cold"
  /** Controller cache was created from scratch. */
  | "cache_created"
  /** A cached seed was copied into the attempt. */
  | "seed_hit"
  /** Seed skipped: the cache lock was busy for the bounded wait. */
  | "bypass_busy"
  /** Seed dropped because the disk cannot hold it again. */
  | "bypass_space"
  /** Seed found corrupt after a failed fetch/verify and reset. */
  | "bypass_corrupt"
  /** Seed copy failed and was reset before fetching. */
  | "seed_failed"
  /** An exact object was already present, so no Git transfer ran for it. */
  | "fetch_skipped_present"
  /** A Git transfer was requested by exact object ID. */
  | "fetch_exact"
  /** The exact fetch was refused or failed and a ref fallback ran. */
  | "fetch_ref_fallback"
  | "fetch_failed"
  /** Pack compaction was considered but skipped for lack of space. */
  | "gc_skipped_space"
  | "writeback_published"
  | "writeback_busy"
  | "writeback_skipped_space"
  | "writeback_skipped_oversize"
  | "writeback_failed"
  | "evicted_stale"
  | "evicted_lru"
  | "evicted_invalid"
  | "staging_removed"
  /** Controller cache kept after a fetch failure because it is still a repository. */
  | "cache_kept"
  | "cache_discarded"
  /** Controller cache removal skipped because active evidence pins it. */
  | "cache_pinned"
  /** Controller cache held by an earlier unresolved native writer. */
  | "cache_held";

/**
 * Object movement. Bytes are logical file sizes: a hard link or reflink is not
 * a physical write, and only `stream` copies every byte. `fetched` is the
 * on-disk object store growth across Git fetch commands, not wire bytes.
 */
export type SourceTransferKind = "hardlink" | "reflink" | "stream" | "fetched";

export interface SourceObserver {
  phase(role: SourceRole, phase: SourcePhase, outcome: SourceOutcome, durationMs: number): void;
  event(role: SourceRole, event: SourceEvent, count?: number): void;
  transfer(role: SourceRole, kind: SourceTransferKind, files: number, bytes: number): void;
}

/** The handle passed down instrumented calls. */
export interface SourceObservation {
  readonly observer: SourceObserver;
  readonly role: SourceRole;
}

export const sourceRoles: readonly SourceRole[] = ["local", "controller_evidence", "ssh_resident"];
export const sourcePhases: readonly SourcePhase[] = [
  "admission_wait",
  "lock_wait",
  "seed_lock_wait",
  "seed",
  "metadata",
  "fetch",
  "verify",
  "gc",
  "writeback_lock_wait",
  "writeback",
  "evict",
  "retain_lock_wait",
  "retain",
  "link",
  "checkout",
  "session_setup",
  "cleanup",
  "reclaim",
  "prepare",
];
export const sourceOutcomes: readonly SourceOutcome[] = ["ok", "bypassed", "error", "aborted"];
export const sourceEvents: readonly SourceEvent[] = [
  "cache_cold",
  "cache_created",
  "seed_hit",
  "bypass_busy",
  "bypass_space",
  "bypass_corrupt",
  "seed_failed",
  "fetch_skipped_present",
  "fetch_exact",
  "fetch_ref_fallback",
  "fetch_failed",
  "gc_skipped_space",
  "writeback_published",
  "writeback_busy",
  "writeback_skipped_space",
  "writeback_skipped_oversize",
  "writeback_failed",
  "evicted_stale",
  "evicted_lru",
  "evicted_invalid",
  "staging_removed",
  "cache_kept",
  "cache_discarded",
  "cache_pinned",
  "cache_held",
];
export const sourceTransferKinds: readonly SourceTransferKind[] = ["hardlink", "reflink", "stream", "fetched"];

/** Cancellation and deadlines are not failures of the measured work. */
export function sourceOutcomeOf(error: unknown, signal?: AbortSignal): SourceOutcome {
  if (signal?.aborted) return "aborted";
  return error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError") ? "aborted" : "error";
}

/** Monotonic start mark; `undefined` without an observation so the default path does no work. */
export function sourcePhaseStart(observation: SourceObservation | undefined): number | undefined {
  return observation === undefined ? undefined : performance.now();
}

export function sourcePhaseEnd(
  observation: SourceObservation | undefined,
  phase: SourcePhase,
  outcome: SourceOutcome,
  start: number | undefined,
): void {
  if (observation === undefined || start === undefined) return;
  observation.observer.phase(observation.role, phase, outcome, performance.now() - start);
}

/** Times one phase. Without an observation it only awaits `action`. */
export async function observeSourcePhase<T>(
  observation: SourceObservation | undefined,
  phase: SourcePhase,
  action: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (observation === undefined) return action();
  const start = performance.now();
  try {
    const value = await action();
    observation.observer.phase(observation.role, phase, "ok", performance.now() - start);
    return value;
  } catch (error) {
    observation.observer.phase(observation.role, phase, sourceOutcomeOf(error, signal), performance.now() - start);
    throw error;
  }
}

export function observeSourceEvent(observation: SourceObservation | undefined, event: SourceEvent, count = 1): void {
  observation?.observer.event(observation.role, event, count);
}

export function observeSourceTransfer(
  observation: SourceObservation | undefined,
  kind: SourceTransferKind,
  files: number,
  bytes: number,
): void {
  observation?.observer.transfer(observation.role, kind, files, bytes);
}

export interface ObjectStoreFootprint {
  readonly files: number;
  readonly bytes: number;
}

/** Pack and loose object file sizes of a bare repository. Called only when observing. */
export async function objectStoreFootprint(gitDir: string): Promise<ObjectStoreFootprint> {
  let files = 0;
  let bytes = 0;
  const objects = join(gitDir, "objects");
  const entries = await readdir(objects, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory() || !(entry.name === "pack" || /^[a-f0-9]{2}$/.test(entry.name))) continue;
    const directory = join(objects, entry.name);
    for (const file of await readdir(directory, { withFileTypes: true }).catch(() => [])) {
      if (!file.isFile() || file.name.startsWith("tmp_")) continue;
      const size = await lstat(join(directory, file.name)).then(
        (metadata) => metadata.size,
        () => undefined,
      );
      if (size === undefined) continue;
      files += 1;
      bytes += size;
    }
  }
  return { files, bytes };
}

/** Records object store growth across a fetch as a `fetched` transfer. */
export async function observeFetchedObjects<T>(
  observation: SourceObservation | undefined,
  gitDir: string,
  action: () => Promise<T>,
): Promise<T> {
  if (observation === undefined) return action();
  const before = await objectStoreFootprint(gitDir);
  try {
    return await action();
  } finally {
    const after = await objectStoreFootprint(gitDir);
    observation.observer.transfer(
      observation.role,
      "fetched",
      Math.max(0, after.files - before.files),
      Math.max(0, after.bytes - before.bytes),
    );
  }
}

/** Fixed millisecond histogram bounds; the last bucket is +Inf. */
export const sourcePhaseBucketsMs: readonly number[] = [
  1, 5, 10, 25, 50, 100, 250, 500, 1_000, 2_500, 5_000, 10_000, 30_000, 60_000, 120_000, 300_000, 600_000,
];

export interface SourcePhaseSnapshot {
  readonly role: SourceRole;
  readonly phase: SourcePhase;
  readonly outcome: SourceOutcome;
  readonly count: number;
  readonly sumMs: number;
  readonly minMs: number;
  readonly maxMs: number;
  /** Non-cumulative counts per {@link sourcePhaseBucketsMs} bound, plus a trailing +Inf bucket. */
  readonly buckets: readonly number[];
  /** Raw durations in arrival order, up to `maxSamplesPerSeries`. */
  readonly samplesMs: readonly number[];
  readonly droppedSamples: number;
}

export interface SourceObservationSnapshot {
  readonly bucketsMs: readonly number[];
  readonly phases: readonly SourcePhaseSnapshot[];
  readonly events: readonly { readonly role: SourceRole; readonly event: SourceEvent; readonly count: number }[];
  readonly transfers: readonly {
    readonly role: SourceRole;
    readonly kind: SourceTransferKind;
    readonly operations: number;
    readonly files: number;
    readonly bytes: number;
  }[];
}

export interface SourceObservationCollector extends SourceObserver {
  snapshot(): SourceObservationSnapshot;
  reset(): void;
  /** A handle for one role, to pass to instrumented calls. */
  observation(role: SourceRole): SourceObservation;
}

interface PhaseSeries {
  count: number;
  sumMs: number;
  minMs: number;
  maxMs: number;
  readonly buckets: number[];
  readonly samplesMs: number[];
  droppedSamples: number;
}

function member<T extends string>(allowed: readonly T[], value: T, kind: string): void {
  if (!allowed.includes(value)) throw new TypeError(`Unknown source observation ${kind}`);
}

function nonNegative(value: number, kind: string): void {
  if (!Number.isFinite(value) || value < 0) throw new TypeError(`Invalid source observation ${kind}`);
}

/**
 * In-memory aggregation for one benchmark run. Series are keyed only by the
 * fixed unions above, so the number of series is bounded regardless of load;
 * raw samples per series are capped.
 */
export function createSourceObservationCollector(options?: {
  readonly maxSamplesPerSeries?: number;
}): SourceObservationCollector {
  const maxSamples = options?.maxSamplesPerSeries ?? 4096;
  if (!Number.isSafeInteger(maxSamples) || maxSamples < 0) throw new TypeError("Invalid source sample bound");
  let phases = new Map<string, PhaseSeries>();
  let events = new Map<string, number>();
  let transfers = new Map<string, { operations: number; files: number; bytes: number }>();
  const collector: SourceObservationCollector = {
    phase(role, phase, outcome, durationMs) {
      member(sourceRoles, role, "role");
      member(sourcePhases, phase, "phase");
      member(sourceOutcomes, outcome, "outcome");
      nonNegative(durationMs, "duration");
      const key = `${role}\u0000${phase}\u0000${outcome}`;
      let series = phases.get(key);
      if (series === undefined) {
        series = {
          count: 0,
          sumMs: 0,
          minMs: Number.POSITIVE_INFINITY,
          maxMs: 0,
          buckets: new Array<number>(sourcePhaseBucketsMs.length + 1).fill(0),
          samplesMs: [],
          droppedSamples: 0,
        };
        phases.set(key, series);
      }
      series.count += 1;
      series.sumMs += durationMs;
      series.minMs = Math.min(series.minMs, durationMs);
      series.maxMs = Math.max(series.maxMs, durationMs);
      const bound = sourcePhaseBucketsMs.findIndex((limit) => durationMs <= limit);
      const bucket = bound === -1 ? sourcePhaseBucketsMs.length : bound;
      series.buckets[bucket] = (series.buckets[bucket] ?? 0) + 1;
      if (series.samplesMs.length < maxSamples) series.samplesMs.push(durationMs);
      else series.droppedSamples += 1;
    },
    event(role, event, count = 1) {
      member(sourceRoles, role, "role");
      member(sourceEvents, event, "event");
      nonNegative(count, "count");
      const key = `${role}\u0000${event}`;
      events.set(key, (events.get(key) ?? 0) + count);
    },
    transfer(role, kind, files, bytes) {
      member(sourceRoles, role, "role");
      member(sourceTransferKinds, kind, "transfer");
      nonNegative(files, "files");
      nonNegative(bytes, "bytes");
      const key = `${role}\u0000${kind}`;
      const total = transfers.get(key) ?? { operations: 0, files: 0, bytes: 0 };
      total.operations += 1;
      total.files += files;
      total.bytes += bytes;
      transfers.set(key, total);
    },
    snapshot() {
      const split = (key: string) => key.split("\u0000");
      return {
        bucketsMs: [...sourcePhaseBucketsMs],
        phases: [...phases]
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([key, series]) => {
            const [role, phase, outcome] = split(key) as [SourceRole, SourcePhase, SourceOutcome];
            return {
              role,
              phase,
              outcome,
              count: series.count,
              sumMs: series.sumMs,
              minMs: series.minMs,
              maxMs: series.maxMs,
              buckets: [...series.buckets],
              samplesMs: [...series.samplesMs],
              droppedSamples: series.droppedSamples,
            };
          }),
        events: [...events]
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([key, count]) => {
            const [role, event] = split(key) as [SourceRole, SourceEvent];
            return { role, event, count };
          }),
        transfers: [...transfers]
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([key, total]) => {
            const [role, kind] = split(key) as [SourceRole, SourceTransferKind];
            return { role, kind, ...total };
          }),
      };
    },
    reset() {
      phases = new Map();
      events = new Map();
      transfers = new Map();
    },
    observation(role) {
      member(sourceRoles, role, "role");
      return { observer: collector, role };
    },
  };
  return collector;
}
