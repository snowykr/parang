import { randomUUID } from "node:crypto";
import { link, lstat, mkdir, readdir, readFile, rename, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { acquireNativeFileLock } from "./native-child-process.js";
import {
  ensureReviewObjectRoot,
  isReviewObjectDrainUnresolved,
  linkReviewObjectFiles,
  type ReviewObjectGraph,
  runReviewObjectGit,
  validateReviewObjectId,
  validateReviewTransferId,
  verifyReviewObjectGraph,
} from "./review-object-transfer.js";
import {
  observeFetchedObjects,
  observeSourceEvent,
  observeSourcePhase,
  observeSourceTransfer,
  type SourceObservation,
  type SourcePhase,
  sourceOutcomeOf,
  sourcePhaseEnd,
  sourcePhaseStart,
} from "./source-observations.js";

/** The workspace-root child that holds one bare object cache per repository. */
export const repositoryCacheDirectoryName = ".repository-cache";

/** A concurrent cold fetch of a large repository holds the lock for about a minute. */
const lockTimeoutMs = 5 * 60_000;

/** Every fetch keeps its own pack; past this many the cache is collected into one. */
const defaultPackLimit = 30;

/**
 * A file inside every cache parang builds. Only a marked cache is used or
 * evicted, so nothing else under the cache directory is ever removed by age.
 */
export const repositoryCacheMarkerName = "parang-repository-cache";
const repositoryCacheMarkerText = "parang repository object cache v1\n";

async function isMarkedCache(cache: string): Promise<boolean> {
  const marker = await lstat(join(cache, repositoryCacheMarkerName)).catch(() => undefined);
  return marker?.isFile() === true;
}

/** A cache unused for this long is evicted by the stale workspace cleanup. */
export const repositoryCacheRetentionMs = 14 * 24 * 60 * 60_000;

/** Runs git against the bare repository at `gitDir` and returns its stdout, or throws. */
export type RepositoryCacheGit = (gitDir: string, ...args: string[]) => Promise<string>;

export type ControllerSourcePreparationStage =
  | "populate_lock_wait"
  | "populate_lock_acquired"
  | "fetch"
  | "verify_cache"
  | "retain_lock_wait"
  | "retain_lock_acquired"
  | "verify_pin";

interface RepositoryPreparation {
  readonly signal?: AbortSignal;
  readonly preparationDeadlineMs?: number;
  readonly onPreparationStage?: (stage: ControllerSourcePreparationStage) => void;
  /** Opt-in phase observations; the caller times the whole preparation. */
  readonly observation?: SourceObservation;
}

function assertPreparationCurrent(input: RepositoryPreparation): void {
  input.signal?.throwIfAborted();
  if (input.preparationDeadlineMs !== undefined && Date.now() >= input.preparationDeadlineMs)
    throw new DOMException("controller_preparation_timeout", "TimeoutError");
}

function preparationStage(input: RepositoryPreparation, stage: ControllerSourcePreparationStage): void {
  assertPreparationCurrent(input);
  input.onPreparationStage?.(stage);
  assertPreparationCurrent(input);
}

function preparationLockTimeout(input: RepositoryPreparation): number {
  return input.preparationDeadlineMs === undefined
    ? lockTimeoutMs
    : Math.max(0, input.preparationDeadlineMs - Date.now());
}

/** Times the flock wait of a preparation; a hold by an earlier unresolved writer is counted separately. */
async function observedPreparationLock(
  input: RepositoryPreparation,
  phase: SourcePhase,
  lock: string,
): Promise<(unresolvedDrain?: boolean) => void> {
  const start = sourcePhaseStart(input.observation);
  let release: (unresolvedDrain?: boolean) => void;
  try {
    release = await lockCache(lock, preparationLockTimeout(input), input.signal);
  } catch (error) {
    sourcePhaseEnd(input.observation, phase, sourceOutcomeOf(error, input.signal), start);
    if (isRepositoryCacheHeld(error)) observeSourceEvent(input.observation, "cache_held");
    throw error;
  }
  try {
    sourcePhaseEnd(input.observation, phase, "ok", start);
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/**
 * Hard-links the cache's packs and loose objects into a checkout's object
 * directory. Git never rewrites an object file in place, so the checkout is
 * self-contained (no alternates) and survives the cache being removed.
 */
async function linkObjects(source: string, target: string, observation?: SourceObservation): Promise<void> {
  let files = 0;
  let bytes = 0;
  try {
    await linkObjectDirectories(
      source,
      target,
      (size) => {
        files += 1;
        bytes += size;
      },
      observation !== undefined,
    );
  } finally {
    // A hard link shares the inode: logical bytes only, no data written.
    observeSourceTransfer(observation, "hardlink", files, bytes);
  }
}

async function linkObjectDirectories(
  source: string,
  target: string,
  linked: (size: number) => void,
  measure: boolean,
): Promise<void> {
  for (const directory of await readdir(source, { withFileTypes: true })) {
    if (!directory.isDirectory() || !(directory.name === "pack" || /^[0-9a-f]{2}$/.test(directory.name))) continue;
    const from = join(source, directory.name);
    const to = join(target, directory.name);
    await mkdir(to, { recursive: true });
    const files = (await readdir(from, { withFileTypes: true })).filter(
      (file) => file.isFile() && !file.name.startsWith("tmp_"),
    );
    await Promise.all(
      files.map(async (file) => {
        try {
          await link(join(from, file.name), join(to, file.name));
        } catch (error) {
          if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
          return;
        }
        // Measurement never changes the outcome of the link itself.
        if (measure) {
          const metadata = await lstat(join(to, file.name)).catch(() => undefined);
          if (metadata !== undefined) linked(metadata.size);
        }
      }),
    );
  }
}

/**
 * The cache and its lock file. The lock file stays in place for the life of
 * the workspace (a flock on an unlinked file would not exclude a newcomer);
 * its mtime records the cache's last successful use.
 */
async function cachePaths(input: {
  readonly workspaceRoot: string;
  readonly host: string;
  readonly repository: Readonly<{ readonly owner: string; readonly name: string }>;
}): Promise<{ readonly cache: string; readonly lock: string }> {
  const segments = [input.host, input.repository.owner, input.repository.name];
  if (segments.some((segment) => !/^[A-Za-z0-9._:-]{1,200}$/.test(segment) || segment === "." || segment === ".."))
    throw new TypeError("repository cache path is unsafe");
  await ensureReviewObjectRoot(input.workspaceRoot);
  // Preserve the caller's workspace spelling (for example /var on macOS)
  // while checking every controller-owned child before traversing it.
  let directory = input.workspaceRoot;
  for (const segment of [repositoryCacheDirectoryName, input.host, input.repository.owner]) {
    directory = join(directory, segment);
    await ensureReviewObjectRoot(directory);
  }
  return {
    cache: join(directory, `${input.repository.name}.git`),
    lock: join(directory, `${input.repository.name}.lock`),
  };
}

/**
 * A later attempt found the repository cache held by an unresolved native
 * writer it does not own. The holder keeps the flock and its own terminal
 * unresolved-drain outcome; every other attempt must not inherit that outcome
 * as its own failure.
 */
export class RepositoryCacheHeldError extends Error {
  readonly code = "controller_repository_cache_held";
  override readonly name = "RepositoryCacheHeldError";
}

export function isRepositoryCacheHeld(error: unknown): error is RepositoryCacheHeldError {
  return error instanceof RepositoryCacheHeldError;
}

// Share quarantine with this worker's active and future waiters for the same cache.
// Healthy entries are removed as soon as their last user finishes.
const cacheLocks = new Map<string, { readonly quarantine: AbortController; users: number }>();

// Close-on-exec: a review session another review spawns meanwhile must not
// inherit the lock and hold it for its whole run.
async function lockCache(lock: string, timeoutMs: number, signal?: AbortSignal, create = true) {
  signal?.throwIfAborted();
  cacheLocks.get(lock)?.quarantine.signal.throwIfAborted();
  const metadata = await lstat(lock).catch((error: unknown) => {
    if (isMissing(error)) return undefined;
    throw error;
  });
  if (
    metadata !== undefined &&
    (!metadata.isFile() ||
      metadata.isSymbolicLink() ||
      metadata.nlink !== 1 ||
      (process.getuid !== undefined && metadata.uid !== process.getuid()))
  )
    throw new Error("Repository cache lock is unsafe");
  let entry = cacheLocks.get(lock);
  if (entry === undefined) {
    entry = { quarantine: new AbortController(), users: 0 };
    cacheLocks.set(lock, entry);
  }
  const { quarantine } = entry;
  quarantine.signal.throwIfAborted();
  entry.users += 1;
  const current = entry;
  const leave = () => {
    if (--current.users === 0 && !quarantine.signal.aborted) cacheLocks.delete(lock);
  };
  try {
    const release = await acquireNativeFileLock(lock, timeoutMs, {
      closeOnExec: true,
      create,
      signal: signal === undefined ? quarantine.signal : AbortSignal.any([quarantine.signal, signal]),
    });
    return (unresolvedDrain = false): void => {
      try {
        if (unresolvedDrain) {
          // Keep the native flock until process exit: losing cancellation authority
          // is not proof that a writer can no longer touch this cache. Only this
          // owner keeps the unresolved-drain outcome; later users see a hold.
          quarantine.abort(
            new RepositoryCacheHeldError(
              "Repository cache is held by an unresolved native writer from an earlier attempt; verify writers have stopped before restarting the review worker",
            ),
          );
        } else release();
      } finally {
        leave();
      }
    };
  } catch (error) {
    leave();
    // Prefer this attempt's cancellation when both signals have aborted.
    signal?.throwIfAborted();
    quarantine.signal.throwIfAborted();
    throw error;
  }
}

/** Removes the repository's cache under its lock, so the next review rebuilds it. */
export async function discardRepositoryCache(input: {
  readonly workspaceRoot: string;
  readonly host: string;
  readonly repository: Readonly<{ readonly owner: string; readonly name: string }>;
  readonly signal?: AbortSignal;
  readonly observation?: SourceObservation;
}): Promise<void> {
  const { cache, lock } = await cachePaths(input);
  const release = await lockCache(lock, lockTimeoutMs, input.signal);
  try {
    if (await hasRepositoryEvidencePins(input.workspaceRoot, cache))
      observeSourceEvent(input.observation, "cache_pinned");
    else {
      await rm(cache, { recursive: true, force: true });
      observeSourceEvent(input.observation, "cache_discarded");
    }
  } finally {
    release();
  }
}

/**
 * Evicts every marked cache whose last successful use (its lock file's mtime)
 * is older than the retention. An entry that is not a marked directory, or
 * has no lock file, is left alone; a cache whose lock is held is in use.
 */
export function evictInactiveRepositoryCaches(
  workspaceRoot: string,
  now: number,
  retentionMs: number = repositoryCacheRetentionMs,
  observation?: SourceObservation,
): Promise<number> {
  return observeSourcePhase(observation, "evict", async () => {
    const evicted = await evictInactiveCaches(workspaceRoot, now, retentionMs);
    observeSourceEvent(observation, "evicted_stale", evicted);
    return evicted;
  });
}

async function evictInactiveCaches(workspaceRoot: string, now: number, retentionMs: number): Promise<number> {
  const root = join(workspaceRoot, repositoryCacheDirectoryName);
  const directories = async (path: string) =>
    (
      await readdir(path, { withFileTypes: true }).catch((error: unknown) => {
        if (isMissing(error)) return [];
        throw error;
      })
    ).filter((entry) => entry.isDirectory());
  const inactive = async (lock: string) => {
    const metadata = await lstat(lock).catch(() => undefined);
    return metadata?.isFile() === true && metadata.mtimeMs <= now - retentionMs;
  };
  let evicted = 0;
  for (const host of await directories(root))
    for (const owner of await directories(join(root, host.name))) {
      const directory = join(root, host.name, owner.name);
      for (const entry of await directories(directory)) {
        if (!entry.name.endsWith(".git")) continue;
        const cache = join(directory, entry.name);
        const lock = join(directory, `${entry.name.slice(0, -".git".length)}.lock`);
        if (!(await isMarkedCache(cache)) || !(await inactive(lock))) continue;
        const release = await lockCache(lock, 0, undefined, false).catch(() => undefined);
        if (release === undefined) continue;
        try {
          // A review may have used it between the first look and the lock.
          if (!(await inactive(lock)) || (await hasRepositoryEvidencePins(workspaceRoot, cache))) continue;
          await rm(cache, { recursive: true, force: true });
          evicted += 1;
        } finally {
          release();
        }
      }
    }
  return evicted;
}

const evidencePinsDirectoryName = "parang-evidence-pins";
const cacheGenerationName = "parang-cache-generation";
export const repositoryEvidenceDirectoryName = ".review-evidence";

/**
 * Called only while holding the same lock used by fetch, discard and eviction.
 * A pin is always written after its evidence directory exists, so a pin
 * without that directory is left over from a rollback that could not get this lock.
 */
async function hasRepositoryEvidencePins(workspaceRoot: string, cache: string): Promise<boolean> {
  try {
    const directory = join(cache, evidencePinsDirectoryName);
    const metadata = await lstat(directory);
    // Unknown entries fail closed: never delete a generation with possible custody.
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) return true;
    for (const attemptId of await readdir(directory)) {
      const evidence = await lstat(join(workspaceRoot, repositoryEvidenceDirectoryName, attemptId)).catch(
        (error: unknown) => {
          if (isMissing(error)) return undefined;
          throw error;
        },
      );
      if (evidence !== undefined) return true;
    }
    return false;
  } catch (error) {
    // A cache replaced by a regular file cannot contain an active pin.
    if (isMissing(error) || (error instanceof Error && "code" in error && error.code === "ENOTDIR")) return false;
    throw error;
  }
}

export interface RetainedRepositoryEvidence {
  readonly attemptId: string;
  readonly generationId: string;
  readonly gitDir: string;
  readonly graph: ReviewObjectGraph;
}

interface RepositoryEvidenceLocation {
  readonly workspaceRoot: string;
  readonly host: string;
  readonly repository: Readonly<{ readonly owner: string; readonly name: string }>;
  readonly attemptId: string;
  readonly signal?: AbortSignal;
}

/**
 * Retain an immutable bare snapshot under controller custody. Both attempt refs
 * and the hard-linked object files survive gc; the snapshot also
 * survives loss of the entire cache. Fetch first, then retain before dispatch.
 */
export async function retainRepositoryEvidence(
  input: RepositoryEvidenceLocation &
    RepositoryPreparation & {
      readonly headSha: string;
      readonly baseSha: string;
      readonly git?: (gitDir: string, args: readonly string[], signal?: AbortSignal) => Promise<string>;
    },
): Promise<RetainedRepositoryEvidence> {
  validateReviewTransferId(input.attemptId);
  validateReviewObjectId(input.headSha);
  validateReviewObjectId(input.baseSha);
  if (input.headSha.length !== input.baseSha.length) throw new TypeError("Mixed Git object formats are forbidden");
  const { cache, lock } = await cachePaths(input);
  preparationStage(input, "retain_lock_wait");
  let release: ((unresolvedDrain?: boolean) => void) | undefined = await observedPreparationLock(
    input,
    "retain_lock_wait",
    lock,
  );
  // The `retain` phase covers the work under the lock, until it is released for graph verification.
  let retainStart = sourcePhaseStart(input.observation);
  const runGit = (gitDir: string, args: readonly string[], signal?: AbortSignal): Promise<string> =>
    input.git === undefined ? runReviewObjectGit(gitDir, ...args) : input.git(gitDir, args, signal);
  const git: RepositoryCacheGit = async (gitDir, ...args) => {
    assertPreparationCurrent(input);
    const output = await runGit(gitDir, args, input.signal);
    assertPreparationCurrent(input);
    return output;
  };
  let staging: string | undefined;
  let generationId: string | undefined;
  let pinned = false;
  let unresolvedDrain = false;
  try {
    preparationStage(input, "retain_lock_acquired");
    if (!(await isMarkedCache(cache))) throw new Error("Repository cache has no parang marker");
    preparationStage(input, "verify_pin");
    const generationPath = join(cache, cacheGenerationName);
    try {
      generationId = (await readFile(generationPath, "utf8")).trim();
    } catch (error) {
      if (!isMissing(error)) throw error;
      generationId = randomUUID();
      await writeFile(generationPath, `${generationId}\n`, { flag: "wx", mode: 0o600 });
    }
    validateReviewTransferId(generationId);
    const evidenceRoot = await ensureReviewObjectRoot(
      join(await ensureReviewObjectRoot(input.workspaceRoot), repositoryEvidenceDirectoryName),
    );
    const gitDir = join(evidenceRoot, input.attemptId);
    // Reserve a stable identity. An existing attempt must never be overwritten.
    assertPreparationCurrent(input);
    await mkdir(gitDir, { mode: 0o700 });
    staging = gitDir;
    await git(
      gitDir,
      "init",
      "--bare",
      "--quiet",
      `--object-format=${input.headSha.length === 64 ? "sha256" : "sha1"}`,
      gitDir,
    );
    // Validate cache isolation before modifying refs. The lock prevents GC while linking.
    await linkReviewObjectFiles(cache, gitDir, git, input.signal, "link", undefined, input.observation);
    const pins = await ensureReviewObjectRoot(join(cache, evidencePinsDirectoryName));
    const pin = join(pins, input.attemptId);
    await writeFile(pin, `${generationId}\n`, { flag: "wx", mode: 0o600 });
    pinned = true;
    await git(cache, "update-ref", `refs/parang/attempts/${input.attemptId}/head`, input.headSha);
    await git(cache, "update-ref", `refs/parang/attempts/${input.attemptId}/base`, input.baseSha);
    await git(gitDir, "update-ref", "refs/parang/head", input.headSha);
    await git(gitDir, "update-ref", "refs/parang/base", input.baseSha);
    // The pinned cache generation and the linked snapshot are now stable.
    // Full graph verification must not hold up another cache preparation.
    release();
    release = undefined;
    sourcePhaseEnd(input.observation, "retain", "ok", retainStart);
    retainStart = undefined;
    const graph = await verifyReviewObjectGraph({ ...input, gitDir, git });
    assertPreparationCurrent(input);
    const evidence = { attemptId: input.attemptId, generationId, gitDir, graph };
    await writeFile(
      join(gitDir, "parang-evidence.json"),
      JSON.stringify({
        ...evidence,
        host: input.host,
        repository: input.repository,
      }),
      { flag: "wx", mode: 0o600 },
    );
    staging = undefined;
    return evidence;
  } catch (error) {
    sourcePhaseEnd(input.observation, "retain", sourceOutcomeOf(error, input.signal), retainStart);
    unresolvedDrain = isReviewObjectDrainUnresolved(error);
    if (unresolvedDrain) throw error;
    try {
      if (staging !== undefined) await rm(staging, { recursive: true, force: true });
      // Roll back only our generation, under the lock and after the command
      // has drained. The cache may have been replaced while verification ran.
      // A busy cache is not waited for: our pin no longer holds it without the
      // directory removed above, and our refs go when the cache does.
      if (pinned && release === undefined) release = await lockCache(lock, 0).catch(() => undefined);
      if (pinned && release !== undefined) {
        const currentGeneration = await readFile(join(cache, cacheGenerationName), "utf8").catch((failure: unknown) => {
          if (isMissing(failure) || (failure instanceof Error && "code" in failure && failure.code === "ENOTDIR"))
            return undefined;
          throw failure;
        });
        if (currentGeneration?.trim() === generationId) {
          await runGit(cache, ["update-ref", "-d", `refs/parang/attempts/${input.attemptId}/head`]);
          await runGit(cache, ["update-ref", "-d", `refs/parang/attempts/${input.attemptId}/base`]);
          await rm(join(cache, evidencePinsDirectoryName, input.attemptId), { force: true });
        }
      }
    } catch (cleanupError) {
      unresolvedDrain = isReviewObjectDrainUnresolved(cleanupError);
      throw cleanupError;
    }
    throw error;
  } finally {
    release?.(unresolvedDrain);
  }
}

/** Release only after validation/sealing or terminal attempt settlement. */
export async function releaseRepositoryEvidence(
  input: RepositoryEvidenceLocation & {
    readonly generationId: string;
  },
): Promise<void> {
  validateReviewTransferId(input.attemptId);
  validateReviewTransferId(input.generationId);
  const { cache, lock } = await cachePaths(input);
  const release = await lockCache(lock, lockTimeoutMs, input.signal);
  try {
    const root = await ensureReviewObjectRoot(
      join(await ensureReviewObjectRoot(input.workspaceRoot), repositoryEvidenceDirectoryName),
    );
    const gitDir = join(root, input.attemptId);
    const metadata = await lstat(gitDir).catch((error: unknown) => {
      if (isMissing(error)) return undefined;
      throw error;
    });
    if (metadata !== undefined) {
      if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw new Error("Unsafe retained evidence path");
      const evidence = JSON.parse(
        await readFile(join(gitDir, "parang-evidence.json"), "utf8"),
      ) as RetainedRepositoryEvidence & {
        readonly host: string;
        readonly repository: Readonly<{ readonly owner: string; readonly name: string }>;
      };
      if (
        evidence.generationId !== input.generationId ||
        evidence.attemptId !== input.attemptId ||
        evidence.host !== input.host ||
        evidence.repository.owner !== input.repository.owner ||
        evidence.repository.name !== input.repository.name
      )
        throw new Error("Retained evidence generation mismatch");
    }
    const generation = await readFile(join(cache, cacheGenerationName), "utf8").catch((error: unknown) => {
      if (isMissing(error)) return undefined;
      throw error;
    });
    if (generation?.trim() === input.generationId) {
      await runReviewObjectGit(cache, "update-ref", "-d", `refs/parang/attempts/${input.attemptId}/head`);
      await runReviewObjectGit(cache, "update-ref", "-d", `refs/parang/attempts/${input.attemptId}/base`);
      await rm(join(cache, evidencePinsDirectoryName, input.attemptId), { force: true });
    }
    await rm(gitDir, { recursive: true, force: true });
  } finally {
    release();
  }
}

/**
 * Fetches the exact head and base into the repository's bare object cache,
 * under a per-repository lock, and hard-links the cached objects into the
 * optional local checkout. Bare-only callers retain evidence before dispatch.
 * Mutable tips let subsequent fetches negotiate only missing objects. A broken
 * cache is discarded unless an active attempt retains its generation.
 */
export async function populateFromRepositoryCache(
  input: RepositoryPreparation & {
    readonly workspaceRoot: string;
    readonly host: string;
    readonly repository: Readonly<{ readonly owner: string; readonly name: string }>;
    readonly url: string;
    readonly pullRequestNumber: number;
    readonly headSha: string;
    readonly baseSha: string;
    /** The attempt that retains this evidence next; its refs keep the commits from being collected until then. */
    readonly attemptId?: string;
    /** The local checkout's `.git` directory; omit for bare-only remote dispatch. */
    readonly checkoutGitDir?: string;
    readonly git: RepositoryCacheGit;
    /** Overrides the pack count above which the cache is collected. */
    readonly packLimit?: number;
  },
): Promise<void> {
  const { cache, lock } = await cachePaths(input);
  const observation = input.observation;
  preparationStage(input, "populate_lock_wait");
  const release = await observedPreparationLock(input, "lock_wait", lock);
  let fetchFailed = false;
  let unresolvedDrain = false;
  const git: RepositoryCacheGit = async (gitDir, ...args) => {
    assertPreparationCurrent(input);
    const output = await input.git(gitDir, ...args);
    assertPreparationCurrent(input);
    return output;
  };
  try {
    preparationStage(input, "populate_lock_acquired");
    const existing = await lstat(cache).catch((error: unknown) => {
      if (isMissing(error)) return undefined;
      throw error;
    });
    if (existing === undefined) {
      // Built aside and renamed in, so a cache that exists is fully configured.
      const staging = `${cache}.new`;
      assertPreparationCurrent(input);
      await rm(staging, { recursive: true, force: true });
      await git(staging, "init", "--bare", "--quiet");
      await git(staging, "config", "gc.auto", "0");
      // One pack per fetch, so the pack count measures what has accumulated.
      await git(staging, "config", "fetch.unpackLimit", "1");
      await git(staging, "remote", "add", "origin", input.url);
      await writeFile(join(staging, repositoryCacheMarkerName), repositoryCacheMarkerText, { flag: "wx" });
      await rename(staging, cache);
      observeSourceEvent(observation, "cache_created");
    } else if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw new Error("repository cache is not a directory");
    } else if (!(await isMarkedCache(cache))) {
      // Not built by this code: removed below and rebuilt by the next review.
      throw new Error("repository cache has no parang marker");
    }
    preparationStage(input, "fetch");
    // Newer Git ignores gc.auto=0 here and would repack in the background; the pack limit below compacts instead.
    // A warm cache still runs every fetch command; `fetched` records how much the object store grew.
    const fetchCommand = (refspec: string): Promise<string> =>
      observeSourcePhase(
        observation,
        "fetch",
        () =>
          observeFetchedObjects(observation, cache, () =>
            git(cache, "fetch", "--no-tags", "--no-auto-maintenance", "origin", refspec),
          ),
        input.signal,
      );
    const fetch = async (refspec: string, fallback: string): Promise<void> => {
      try {
        await fetchCommand(refspec);
      } catch (error) {
        if (isReviewObjectDrainUnresolved(error)) throw error;
        assertPreparationCurrent(input);
        observeSourceEvent(observation, "fetch_ref_fallback");
        await fetchCommand(fallback).catch((error: unknown) => {
          fetchFailed = true;
          observeSourceEvent(observation, "fetch_failed");
          throw error;
        });
      }
    };
    await fetch(`+${input.headSha}:refs/parang/head`, `+refs/pull/${input.pullRequestNumber}/head:refs/parang/head`);
    await fetch(`+${input.baseSha}:refs/parang/base`, "+HEAD:refs/parang/base");
    preparationStage(input, "verify_cache");
    const packs = (await readdir(join(cache, "objects", "pack"))).filter((name) => name.endsWith(".pack"));
    // Active attempts also retain their own refs; settled local checkouts
    // independently retain hard links to objects from older mutable tips.
    if (packs.length > (input.packLimit ?? defaultPackLimit))
      await observeSourcePhase(observation, "gc", () => git(cache, "gc", "--prune=now", "--quiet"), input.signal);
    await observeSourcePhase(
      observation,
      "verify",
      async () => {
        await git(cache, "cat-file", "-e", `${input.headSha}^{commit}`);
        await git(cache, "cat-file", "-e", `${input.baseSha}^{commit}`);
      },
      input.signal,
    );
    if (input.attemptId !== undefined) {
      // Another attempt may collect before this one retains. If this one ends first, the refs go with the cache.
      validateReviewTransferId(input.attemptId);
      await git(cache, "update-ref", `refs/parang/attempts/${input.attemptId}/head`, input.headSha);
      await git(cache, "update-ref", `refs/parang/attempts/${input.attemptId}/base`, input.baseSha);
    }
    if (input.checkoutGitDir !== undefined) {
      const checkoutGitDir = input.checkoutGitDir;
      await observeSourcePhase(
        observation,
        "link",
        () => linkObjects(join(cache, "objects"), join(checkoutGitDir, "objects"), observation),
        input.signal,
      );
    }
    const used = new Date();
    await utimes(lock, used, used).catch(() => undefined);
  } catch (error) {
    // Neither a fallback fetch nor cache removal is safe while native writers may still be alive.
    unresolvedDrain = isReviewObjectDrainUnresolved(error);
    if (unresolvedDrain) throw error;
    // A broken cache is rebuilt by the next review instead of failing every
    // review after it. A failed fetch into a cache that is still a repository
    // (a GitHub outage, an unfetchable head) keeps the warm cache.
    assertPreparationCurrent(input);
    const intact =
      fetchFailed &&
      (await git(cache, "rev-parse", "--git-dir").then(
        () => true,
        (error: unknown) => {
          unresolvedDrain = isReviewObjectDrainUnresolved(error);
          if (unresolvedDrain) throw error;
          assertPreparationCurrent(input);
          return false;
        },
      ));
    if (intact) observeSourceEvent(observation, "cache_kept");
    else if (await hasRepositoryEvidencePins(input.workspaceRoot, cache))
      observeSourceEvent(observation, "cache_pinned");
    else {
      assertPreparationCurrent(input);
      await rm(cache, { recursive: true, force: true }).catch(() => undefined);
      observeSourceEvent(observation, "cache_discarded");
    }
    throw error;
  } finally {
    release(unresolvedDrain);
  }
}
