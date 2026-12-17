import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { acquireNativeFileLock, NativeFileLockUnavailableError } from "./native-child-process.js";
import {
  ensureReviewObjectRoot,
  isReviewObjectDrainUnresolved,
  linkReviewObjectFiles,
  type ReviewObjectGit,
  type ReviewObjectGraph,
  validateReviewObjectId,
  validateReviewTransferId,
  verifyReviewObjectGraph,
} from "./review-object-transfer.js";
import { parseReviewSourceIdentity, type ReviewSourceIdentity } from "./review-source-identity.js";
import {
  observeSourceEvent,
  observeSourcePhase,
  type SourceObservation,
  type SourcePhase,
  sourceOutcomeOf,
  sourcePhaseEnd,
  sourcePhaseStart,
} from "./source-observations.js";

const metadataName = "parang-source-cache.json";
const defaultLimits = { maxRepositories: 16, maxBytes: 2 * 1024 ** 3, maxAgeMs: 14 * 24 * 60 * 60_000 };
export interface ComputeSourceCacheLimits {
  readonly maxRepositories?: number;
  readonly maxBytes?: number;
  readonly maxAgeMs?: number;
}
interface CacheLocation {
  readonly cacheRoot: string;
  /** Opaque admitted controller repository identity; never interpolated in a path. */
  readonly repositoryId: string;
  readonly git?: ReviewObjectGit;
  readonly signal?: AbortSignal;
  readonly limits?: ComputeSourceCacheLimits;
  readonly hasDrainProof?: () => boolean;
  readonly observation?: SourceObservation;
}
interface CacheMetadata extends ReviewObjectGraph {
  readonly repositoryId: string;
  readonly usedAt: number;
}

function cacheKey(repositoryId: string): string {
  if (!repositoryId || Buffer.byteLength(repositoryId) > 2048 || /[\u0000-\u001f\u007f]/.test(repositoryId))
    throw new TypeError("Invalid admitted source repository identity");
  return createHash("sha256").update(repositoryId).digest("hex");
}
function limits(input: CacheLocation) {
  const resolved = { ...defaultLimits, ...input.limits };
  for (const value of Object.values(resolved))
    if (!Number.isSafeInteger(value) || value < 0) throw new TypeError("Invalid source cache bound");
  return resolved;
}
function missing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}
async function metadata(directory: string): Promise<CacheMetadata> {
  const entry = await lstat(directory);
  if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error("Unsafe source cache entry");
  const marker = join(directory, metadataName);
  const stat = await lstat(marker);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4096) throw new Error("Unsafe source cache metadata");
  const value = JSON.parse(await readFile(marker, "utf8")) as CacheMetadata;
  if (!value || typeof value.repositoryId !== "string" || !Number.isSafeInteger(value.usedAt) || value.usedAt < 0)
    throw new Error("Invalid source cache metadata");
  for (const sha of [value.headSha, value.baseSha, value.mergeBaseSha]) validateReviewObjectId(sha);
  return value;
}
async function directoryBytes(directory: string): Promise<number> {
  let bytes = 0;
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isSymbolicLink()) throw new Error("Source cache contains a symlink");
    if (entry.isDirectory()) bytes += await directoryBytes(path);
    else if (entry.isFile()) bytes += (await lstat(path)).size;
    else throw new Error("Source cache contains a special file");
  }
  return bytes;
}
async function lockSourceCache(root: string, timeoutMs: number, signal?: AbortSignal) {
  const lockPath = join(root, "cache.lock");
  const lock = await lstat(lockPath).catch(async (error: unknown) => {
    if (missing(error)) return undefined;
    throw error;
  });
  if (
    lock !== undefined &&
    (!lock.isFile() ||
      lock.isSymbolicLink() ||
      lock.nlink !== 1 ||
      (process.getuid !== undefined && lock.uid !== process.getuid()))
  )
    throw new Error("Unsafe source cache lock");
  return acquireNativeFileLock(lockPath, timeoutMs, {
    closeOnExec: true,
    ...(signal === undefined ? {} : { signal }),
  });
}

async function clearCacheCustody(root: string, hasDrainProof: () => boolean): Promise<boolean> {
  const custody = join(root, "parang-source-cache-active");
  const guard = await lstat(custody).catch((error: unknown) => {
    if (missing(error)) return undefined;
    throw error;
  });
  if (guard === undefined) return true;
  if (!guard.isFile() || guard.isSymbolicLink()) throw new Error("Unsafe source cache custody guard");
  if (!hasDrainProof()) return false;
  await rm(custody);
  return true;
}

/** Only the host's durable native supervisor ledger can release unresolved cache custody. */
export async function recoverComputeSourceCache(input: {
  readonly cacheRoot: string;
  readonly hasDrainProof: () => boolean;
  readonly signal?: AbortSignal;
}): Promise<boolean> {
  const root = await ensureReviewObjectRoot(input.cacheRoot);
  const release = await lockSourceCache(root, 60_000, input.signal);
  try {
    input.signal?.throwIfAborted();
    return await clearCacheCustody(root, input.hasDrainProof);
  } finally {
    release();
  }
}

async function withCache<T>(
  input: CacheLocation,
  cold: () => Promise<T>,
  action: (root: string, directory: string) => Promise<T>,
  waitMs = 0,
  waitPhase?: SourcePhase,
): Promise<T> {
  const key = cacheKey(input.repositoryId);
  limits(input);
  const root = await ensureReviewObjectRoot(input.cacheRoot);
  const observation = waitPhase === undefined ? undefined : input.observation;
  const waitStart = sourcePhaseStart(observation);
  const release = await lockSourceCache(root, waitMs, input.signal).catch((error: unknown) => {
    if (!(error instanceof NativeFileLockUnavailableError)) {
      if (waitPhase) sourcePhaseEnd(observation, waitPhase, sourceOutcomeOf(error, input.signal), waitStart);
      throw error;
    }
    return undefined;
  });
  // Mutable cache state is optional. A busy cache delays another lane by at most
  // `waitMs`; cold verification uses only attempt-owned evidence.
  if (!release) {
    if (waitPhase) sourcePhaseEnd(observation, waitPhase, "bypassed", waitStart);
    return cold();
  }
  const custody = join(root, "parang-source-cache-active");
  let ownsCustody = false;
  let unresolvedDrain = false;
  try {
    if (waitPhase) sourcePhaseEnd(observation, waitPhase, "ok", waitStart);
    input.signal?.throwIfAborted();
    if (input.hasDrainProof && !(await clearCacheCustody(root, input.hasDrainProof)))
      throw new Error("Source cache retains unresolved supervisor custody");
    // Persist before any Git child can acquire cache objects. A crash or an
    // undrained native command leaves this guard until explicit host recovery
    // proves all corresponding supervisor-ledger executions drained.
    await writeFile(custody, `${input.repositoryId}\n`, { flag: "wx", mode: 0o600 });
    ownsCustody = true;
    await prune(root, input);
    return await action(root, join(root, `${key}.git`));
  } catch (error) {
    unresolvedDrain = isReviewObjectDrainUnresolved(error);
    throw error;
  } finally {
    try {
      if (ownsCustody && !unresolvedDrain) await rm(custody);
    } finally {
      release();
    }
  }
}
/** Bounded LRU eviction removes only controller-created cache generations, never evidence. */
function prune(root: string, input: CacheLocation): Promise<void> {
  return observeSourcePhase(input.observation, "evict", () => pruneEntries(root, input), input.signal);
}

async function pruneEntries(root: string, input: CacheLocation): Promise<void> {
  const observation = input.observation;
  const bound = limits(input);
  const entries: { directory: string; usedAt: number; bytes: number }[] = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    // A crashed writer cannot leave unbounded staging generations behind.
    // The root lock excludes every live writer while this cleanup runs.
    if (/^\.incoming-[a-f0-9-]{36}$/.test(entry.name)) {
      await rm(join(root, entry.name), { recursive: true, force: true });
      observeSourceEvent(observation, "staging_removed");
      continue;
    }
    if (!entry.isDirectory() || !/^[a-f0-9]{64}\.git$/.test(entry.name)) continue;
    const directory = join(root, entry.name);
    try {
      const value = await metadata(directory);
      if (`${cacheKey(value.repositoryId)}.git` !== entry.name) throw new Error("Source cache identity mismatch");
      if (value.usedAt <= Date.now() - bound.maxAgeMs) {
        await rm(directory, { recursive: true, force: true });
        observeSourceEvent(observation, "evicted_stale");
        continue;
      }
      entries.push({ directory, usedAt: value.usedAt, bytes: await directoryBytes(directory) });
    } catch {
      input.signal?.throwIfAborted();
      await rm(directory, { recursive: true, force: true });
      observeSourceEvent(observation, "evicted_invalid");
    }
  }
  entries.sort((left, right) => left.usedAt - right.usedAt || left.directory.localeCompare(right.directory));
  let total = entries.reduce((sum, entry) => sum + entry.bytes, 0);
  while (entries.length > bound.maxRepositories || total > bound.maxBytes) {
    const entry = entries.shift()!;
    await rm(entry.directory, { recursive: true, force: true });
    observeSourceEvent(observation, "evicted_lru");
    total -= entry.bytes;
  }
}

/** The lock is held only to copy objects: waiting for a seed is cheaper than a full fetch. Publishing never waits. */
const DIRECT_CACHE_WAIT_MS = 10_000;
const DIRECT_PACK_LIMIT = 20;

/** Deletes every cached repository, for a disk that is too full to start a review. */
export function clearComputeSourceCache(input: Omit<CacheLocation, "repositoryId" | "limits">): Promise<void> {
  // Opening the cache prunes it, and no repository fits this limit.
  const location: CacheLocation = { ...input, repositoryId: "none", limits: { maxRepositories: 0 } };
  const nothing = async () => {};
  return withCache(location, nothing, nothing, DIRECT_CACHE_WAIT_MS);
}

type DirectComputeSourceInput = Omit<CacheLocation, "repositoryId" | "git" | "signal"> & {
  readonly identity: ReviewSourceIdentity;
  readonly approvedHost: string;
  readonly evidenceRoot: string;
  readonly attemptId: string;
  readonly git: ReviewObjectGit;
  readonly signal: AbortSignal;
  readonly fetch: (gitDir: string) => Promise<void>;
  readonly onReserved?: (attemptDirectory: string) => void;
  /** Whether the disk can take this many more bytes. The cache is optional, so it gives way to the review. */
  readonly hasRoom?: (bytes: number) => boolean;
  /** Called while objects are copied to or from the cache, where no command shows progress. */
  readonly onProgress?: () => void;
};

/**
 * Prepare an attempt-owned repository without holding the cache lock during fetch or graph verification.
 * `observation` records phases and decisions only; pass the same handle to the `fetch` callback's
 * `fetchReviewSource` so metadata and Git transfer are observed separately.
 */
export function prepareDirectComputeSource(
  input: DirectComputeSourceInput,
): Promise<{ readonly gitDir: string; readonly graph: ReviewObjectGraph }> {
  return observeSourcePhase(input.observation, "prepare", () => prepareDirectSource(input), input.signal);
}

async function prepareDirectSource(
  input: DirectComputeSourceInput,
): Promise<{ readonly gitDir: string; readonly graph: ReviewObjectGraph }> {
  const observation = input.observation;
  const identity = parseReviewSourceIdentity(input.identity, input.approvedHost);
  validateReviewTransferId(input.attemptId);
  input.signal.throwIfAborted();
  const repositoryId = JSON.stringify([identity.host, identity.repositoryNodeId]);
  const location: CacheLocation = { ...input, repositoryId };
  limits(location);
  const evidenceRoot = await ensureReviewObjectRoot(input.evidenceRoot);
  const attempt = join(evidenceRoot, input.attemptId);
  const gitDir = join(attempt, "repository.git");
  const git: ReviewObjectGit = async (dir, ...args) => {
    input.signal.throwIfAborted();
    const output = await input.git(dir, ...args);
    input.signal.throwIfAborted();
    return output;
  };
  const hasRoom = input.hasRoom ?? (() => true);
  const requireDrained = (error: unknown) => {
    if (isReviewObjectDrainUnresolved(error)) throw error;
    input.signal.throwIfAborted();
  };
  const init = (dir: string) =>
    git(
      dir,
      "init",
      "--bare",
      "--quiet",
      "--template=",
      `--object-format=${identity.headSha.length === 64 ? "sha256" : "sha1"}`,
      dir,
    );
  const verify = () =>
    verifyReviewObjectGraph({
      gitDir,
      headSha: identity.headSha,
      baseSha: identity.baseSha,
      git,
      signal: input.signal,
      ...(observation === undefined ? {} : { observation }),
    });
  // Exclusive reservation ensures a collision can never delete another attempt.
  await mkdir(attempt, { mode: 0o700 });
  let unresolved = false;
  let succeeded = false;
  try {
    input.onReserved?.(attempt);
    await init(gitDir);
    let seed: CacheMetadata | undefined;
    const generation = async (directory: string) => {
      const { dev, ino, ctimeNs } = await lstat(directory, { bigint: true });
      return `${dev}:${ino}:${ctimeNs}`;
    };
    let seedGeneration: string | undefined;
    const resetSeed = async (error: unknown) => {
      requireDrained(error);
      // Never remove a newer generation published while verifying this copy.
      if (seedGeneration !== undefined)
        await withCache(
          location,
          async () => {},
          async (_root, directory) => {
            if ((await generation(directory)) === seedGeneration) await rm(directory, { recursive: true, force: true });
          },
          DIRECT_CACHE_WAIT_MS,
        ).catch(requireDrained);
      await rm(gitDir, { recursive: true, force: true });
      await init(gitDir);
      seed = undefined;
    };
    try {
      await withCache(
        location,
        async () => observeSourceEvent(observation, "bypass_busy"),
        async (_root, directory) => {
          const cached = await metadata(directory).catch((error: unknown) => {
            if (missing(error)) return undefined;
            throw error;
          });
          if (!cached) {
            observeSourceEvent(observation, "cache_cold");
            return;
          }
          if (cached.repositoryId !== repositoryId) throw new Error("Source cache identity mismatch");
          if (!hasRoom(await directoryBytes(join(directory, "objects")))) {
            // The fetch needs the same space again, so free what the cached copy takes.
            await rm(directory, { recursive: true, force: true });
            observeSourceEvent(observation, "bypass_space");
            return;
          }
          seedGeneration = await generation(directory);
          await observeSourcePhase(
            observation,
            "seed",
            async () => {
              await linkReviewObjectFiles(directory, gitDir, git, input.signal, "copy", input.onProgress, observation);
              await git(gitDir, "update-ref", "refs/parang/cache/head", cached.headSha);
              await git(gitDir, "update-ref", "refs/parang/cache/base", cached.baseSha);
            },
            input.signal,
          );
          seed = cached;
          observeSourceEvent(observation, "seed_hit");
        },
        DIRECT_CACHE_WAIT_MS,
        "seed_lock_wait",
      );
    } catch (error) {
      if (seedGeneration !== undefined) {
        observeSourceEvent(observation, "seed_failed");
        await resetSeed(error);
      } else requireDrained(error);
    }
    input.signal.throwIfAborted();
    let graph: ReviewObjectGraph;
    try {
      await input.fetch(gitDir);
      // Every reviewed change adds a pack, and verification reads them all. Compact this copy, outside the cache lock.
      // The check below finds real damage, so a failed compaction alone is not an error.
      if (seed && hasRoom(await directoryBytes(join(gitDir, "objects"))))
        await observeSourcePhase(
          observation,
          "gc",
          () =>
            git(
              gitDir,
              "-c",
              "gc.autoDetach=false",
              "-c",
              "gc.pruneExpire=now",
              "-c",
              `gc.autoPackLimit=${DIRECT_PACK_LIMIT}`,
              "gc",
              "--auto",
              "--quiet",
            ),
          input.signal,
        ).catch(requireDrained);
      else if (seed) observeSourceEvent(observation, "gc_skipped_space");
      graph = await verify();
    } catch (error) {
      requireDrained(error);
      if (!seed) throw error;
      // A missing delta base can break fetch itself. Check the copied seed's
      // original tips before attributing any fetch or validation error to it.
      let corrupt = false;
      try {
        await verifyReviewObjectGraph({
          gitDir,
          headSha: seed.headSha,
          baseSha: seed.baseSha,
          git,
          signal: input.signal,
          ...(observation === undefined ? {} : { observation }),
        });
      } catch (seedError) {
        requireDrained(seedError);
        corrupt = true;
      }
      if (!corrupt) throw error;
      observeSourceEvent(observation, "bypass_corrupt");
      await resetSeed(error);
      await input.fetch(gitDir);
      graph = await verify();
    }
    input.signal.throwIfAborted();
    await withCache(
      location,
      async () => observeSourceEvent(observation, "writeback_busy"),
      async (root, directory) => {
        const bytes = await directoryBytes(join(gitDir, "objects"));
        if (bytes > limits(location).maxBytes) {
          observeSourceEvent(observation, "writeback_skipped_oversize");
          return;
        }
        if (!hasRoom(bytes)) {
          observeSourceEvent(observation, "writeback_skipped_space");
          return;
        }
        const staging = join(root, `.incoming-${randomUUID()}`);
        await mkdir(staging, { mode: 0o700 });
        let stagingUnresolved = false;
        try {
          await observeSourcePhase(
            observation,
            "writeback",
            async () => {
              await init(staging);
              await linkReviewObjectFiles(gitDir, staging, git, input.signal, "copy", input.onProgress, observation);
              await git(staging, "update-ref", "refs/parang/head", graph.headSha);
              await git(staging, "update-ref", "refs/parang/base", graph.baseSha);
              await writeFile(
                join(staging, metadataName),
                JSON.stringify({ ...graph, repositoryId, usedAt: Date.now() }),
                { mode: 0o600, flag: "wx" },
              );
              input.signal.throwIfAborted();
              await rm(directory, { recursive: true, force: true });
              await rename(staging, directory);
            },
            input.signal,
          );
          observeSourceEvent(observation, "writeback_published");
          await prune(root, location);
        } catch (error) {
          stagingUnresolved = isReviewObjectDrainUnresolved(error);
          throw error;
        } finally {
          if (!stagingUnresolved) await rm(staging, { recursive: true, force: true });
        }
      },
      0,
      "writeback_lock_wait",
    ).catch((error: unknown) => {
      observeSourceEvent(observation, "writeback_failed");
      requireDrained(error);
    });
    input.signal.throwIfAborted();
    succeeded = true;
    return { gitDir, graph };
  } catch (error) {
    unresolved = isReviewObjectDrainUnresolved(error);
    throw error;
  } finally {
    if (!unresolved && !succeeded) await rm(attempt, { recursive: true, force: true });
  }
}
