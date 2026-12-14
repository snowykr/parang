import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { acquireNativeFileLock, NativeFileLockUnavailableError } from "./native-child-process.js";
import {
  acceptReviewObjectBundle,
  createReviewObjectBundle,
  ensureReviewObjectRoot,
  isReviewObjectDrainUnresolved,
  linkReviewObjectFiles,
  type ReviewObjectGit,
  type ReviewObjectGraph,
  runReviewObjectGit,
  validateReviewObjectId,
  validateReviewTransferId,
  verifyReviewObjectGraph,
} from "./review-object-transfer.js";
import { parseReviewSourceIdentity, type ReviewSourceIdentity } from "./review-source-identity.js";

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
}
interface CacheMetadata extends ReviewObjectGraph {
  readonly repositoryId: string;
  readonly usedAt: number;
}

/** A negotiation miss, not an authorization to start with incomplete history. */
export class ComputeSourceColdRequiredError extends Error {
  constructor() {
    super("Source prerequisites are unavailable; a complete verified bundle is required");
    this.name = "ComputeSourceColdRequiredError";
  }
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
): Promise<T> {
  const key = cacheKey(input.repositoryId);
  limits(input);
  const root = await ensureReviewObjectRoot(input.cacheRoot);
  const release = await lockSourceCache(root, waitMs, input.signal).catch((error: unknown) => {
    if (!(error instanceof NativeFileLockUnavailableError)) throw error;
    return undefined;
  });
  // Mutable cache state is optional. A busy cache must not hold another lane
  // behind a long writer; cold verification uses only attempt-owned evidence.
  if (!release) return cold();
  const custody = join(root, "parang-source-cache-active");
  let ownsCustody = false;
  let unresolvedDrain = false;
  try {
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
async function prune(root: string, input: CacheLocation): Promise<void> {
  const bound = limits(input);
  const entries: { directory: string; usedAt: number; bytes: number }[] = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    // A crashed writer cannot leave unbounded staging generations behind.
    // The root lock excludes every live writer while this cleanup runs.
    if (/^\.incoming-[a-f0-9-]{36}$/.test(entry.name)) {
      await rm(join(root, entry.name), { recursive: true, force: true });
      continue;
    }
    if (!entry.isDirectory() || !/^[a-f0-9]{64}\.git$/.test(entry.name)) continue;
    const directory = join(root, entry.name);
    try {
      const value = await metadata(directory);
      if (`${cacheKey(value.repositoryId)}.git` !== entry.name) throw new Error("Source cache identity mismatch");
      if (value.usedAt <= Date.now() - bound.maxAgeMs) {
        await rm(directory, { recursive: true, force: true });
        continue;
      }
      entries.push({ directory, usedAt: value.usedAt, bytes: await directoryBytes(directory) });
    } catch {
      input.signal?.throwIfAborted();
      await rm(directory, { recursive: true, force: true });
    }
  }
  entries.sort((left, right) => left.usedAt - right.usedAt || left.directory.localeCompare(right.directory));
  let total = entries.reduce((sum, entry) => sum + entry.bytes, 0);
  while (entries.length > bound.maxRepositories || total > bound.maxBytes) {
    const entry = entries.shift()!;
    await rm(entry.directory, { recursive: true, force: true });
    total -= entry.bytes;
  }
}

/** Advertise tips only after freshly proving their entire reachable graph. */
export async function readComputeSourceInventory(input: CacheLocation): Promise<readonly string[]> {
  return withCache<readonly string[]>(
    input,
    async () => [],
    async (_root, directory) => {
      try {
        const value = await metadata(directory);
        if (value.repositoryId !== input.repositoryId) throw new Error("Source cache identity mismatch");
        const graph = await verifyReviewObjectGraph({
          gitDir: directory,
          headSha: value.headSha,
          baseSha: value.baseSha,
          ...(input.git === undefined ? {} : { git: input.git }),
        });
        await writeFile(join(directory, metadataName), JSON.stringify({ ...value, usedAt: Date.now() }), {
          mode: 0o600,
        });
        return [...new Set([graph.headSha, graph.baseSha])];
      } catch (error) {
        if (isReviewObjectDrainUnresolved(error)) throw error;
        input.signal?.throwIfAborted();
        if (!missing(error)) await rm(directory, { recursive: true, force: true });
        return [];
      }
    },
  );
}

/**
 * Keep prerequisites pinned under the cache lock during import. When the
 * cache is busy, verify only standalone bundles into independent evidence.
 */
export async function acceptComputeSourceBundle(
  input: CacheLocation & {
    readonly bundlePath: string;
    readonly evidenceRoot: string;
    readonly attemptId: string;
    readonly headSha: string;
    readonly baseSha: string;
  },
): Promise<{ readonly gitDir: string; readonly graph: ReviewObjectGraph }> {
  const git = input.git ?? runReviewObjectGit;
  const accept = async (prerequisiteGitDir?: string) => {
    input.signal?.throwIfAborted();
    try {
      return await acceptReviewObjectBundle({
        bundlePath: input.bundlePath,
        evidenceRoot: input.evidenceRoot,
        attemptId: input.attemptId,
        headSha: input.headSha,
        baseSha: input.baseSha,
        git,
        ...(prerequisiteGitDir === undefined ? {} : { prerequisiteGitDir }),
      });
    } catch (error) {
      if (isReviewObjectDrainUnresolved(error)) throw error;
      input.signal?.throwIfAborted();
      // The transport retries once with no exclusions. Never acknowledge an
      // incremental payload whose prerequisites are temporarily unavailable.
      throw new ComputeSourceColdRequiredError();
    }
  };
  return withCache(input, accept, async (root, directory) => {
    let prerequisiteGitDir: string | undefined;
    try {
      const value = await metadata(directory);
      if (value.repositoryId !== input.repositoryId) throw new Error("Source cache identity mismatch");
      await verifyReviewObjectGraph({ gitDir: directory, headSha: value.headSha, baseSha: value.baseSha, git });
      prerequisiteGitDir = directory;
    } catch (error) {
      if (isReviewObjectDrainUnresolved(error)) throw error;
      input.signal?.throwIfAborted();
      if (!missing(error)) await rm(directory, { recursive: true, force: true });
    }
    const accepted = await accept(prerequisiteGitDir);
    const staging = join(root, `.incoming-${randomUUID()}`);
    let unresolvedDrain = false;
    try {
      await mkdir(staging, { mode: 0o700 });
      await git(
        staging,
        "init",
        "--bare",
        "--quiet",
        `--object-format=${input.headSha.length === 64 ? "sha256" : "sha1"}`,
        staging,
      );
      await linkReviewObjectFiles(accepted.gitDir, staging, git);
      await git(staging, "update-ref", "refs/parang/head", input.headSha);
      await git(staging, "update-ref", "refs/parang/base", input.baseSha);
      // Pack only this repository's current reachable graph, not abandoned tips
      // carried by the previous cache generation or per-attempt evidence.
      await git(staging, "gc", "--prune=now", "--quiet");
      await verifyReviewObjectGraph({ gitDir: staging, headSha: input.headSha, baseSha: input.baseSha, git });
      await writeFile(
        join(staging, metadataName),
        JSON.stringify({ ...accepted.graph, repositoryId: input.repositoryId, usedAt: Date.now() }),
        { mode: 0o600, flag: "wx" },
      );
      await rm(directory, { recursive: true, force: true });
      await rename(staging, directory);
      await prune(root, input);
    } catch (error) {
      unresolvedDrain = isReviewObjectDrainUnresolved(error);
      throw error;
    } finally {
      if (!unresolvedDrain) await rm(staging, { recursive: true, force: true });
    }
    return accepted;
  });
}

/** Direct preparation holds the cache lock only to copy objects, which is cheaper to wait for than a full fetch. */
const DIRECT_CACHE_WAIT_MS = 10_000;

/** Prepare an attempt-owned repository without holding the cache lock during fetch or graph verification. */
export async function prepareDirectComputeSource(
  input: Omit<CacheLocation, "repositoryId" | "git" | "signal"> & {
    readonly identity: ReviewSourceIdentity;
    readonly approvedHost: string;
    readonly evidenceRoot: string;
    readonly attemptId: string;
    readonly git: ReviewObjectGit;
    readonly signal: AbortSignal;
    readonly fetch: (gitDir: string) => Promise<void>;
    readonly onReserved?: (attemptDirectory: string) => void;
  },
): Promise<{ readonly gitDir: string; readonly graph: ReviewObjectGraph }> {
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
        async () => {},
        async (_root, directory) => {
          const cached = await metadata(directory).catch((error: unknown) => {
            if (missing(error)) return undefined;
            throw error;
          });
          if (!cached) return;
          if (cached.repositoryId !== repositoryId) throw new Error("Source cache identity mismatch");
          seedGeneration = await generation(directory);
          await linkReviewObjectFiles(directory, gitDir, git, input.signal, "copy");
          await git(gitDir, "update-ref", "refs/parang/cache/head", cached.headSha);
          await git(gitDir, "update-ref", "refs/parang/cache/base", cached.baseSha);
          seed = cached;
        },
        DIRECT_CACHE_WAIT_MS,
      );
    } catch (error) {
      if (seedGeneration !== undefined) await resetSeed(error);
      else requireDrained(error);
    }
    input.signal.throwIfAborted();
    let graph: ReviewObjectGraph;
    try {
      await input.fetch(gitDir);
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
        });
      } catch (seedError) {
        requireDrained(seedError);
        corrupt = true;
      }
      if (!corrupt) throw error;
      await resetSeed(error);
      await input.fetch(gitDir);
      graph = await verify();
    }
    input.signal.throwIfAborted();
    await withCache(
      location,
      async () => {},
      async (root, directory) => {
        const staging = join(root, `.incoming-${randomUUID()}`);
        await mkdir(staging, { mode: 0o700 });
        let stagingUnresolved = false;
        try {
          await init(staging);
          await linkReviewObjectFiles(gitDir, staging, git, input.signal, "copy");
          await git(staging, "update-ref", "refs/parang/head", graph.headSha);
          await git(staging, "update-ref", "refs/parang/base", graph.baseSha);
          await writeFile(join(staging, metadataName), JSON.stringify({ ...graph, repositoryId, usedAt: Date.now() }), {
            mode: 0o600,
            flag: "wx",
          });
          input.signal.throwIfAborted();
          await rm(directory, { recursive: true, force: true });
          await rename(staging, directory);
          await prune(root, location);
        } catch (error) {
          stagingUnresolved = isReviewObjectDrainUnresolved(error);
          throw error;
        } finally {
          if (!stagingUnresolved) await rm(staging, { recursive: true, force: true });
        }
      },
      DIRECT_CACHE_WAIT_MS,
    ).catch(requireDrained);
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

/** Filter untrusted advertised tips against controller evidence; fall back cold if none apply. */
export async function createComputeSourceBundle(input: Parameters<typeof createReviewObjectBundle>[0]): Promise<{
  readonly bundlePath: string;
  readonly graph: ReviewObjectGraph;
  readonly prerequisiteShas: readonly string[];
}> {
  const git = input.git ?? runReviewObjectGit;
  if ((input.prerequisiteShas?.length ?? 0) > 2) throw new TypeError("Too many source cache tips");
  const graph = await verifyReviewObjectGraph(input);
  const prerequisiteShas: string[] = [];
  for (const sha of new Set(input.prerequisiteShas ?? [])) {
    validateReviewObjectId(sha);
    try {
      await verifyReviewObjectGraph({ gitDir: input.gitDir, headSha: sha, baseSha: sha, git });
      // Excluding both requested tips would produce an empty Git bundle. Keep
      // same-tip retries cold rather than inventing a history-less transfer.
      if (sha === graph.headSha) continue;
      await git(input.gitDir, "merge-base", "--is-ancestor", sha, graph.headSha);
      prerequisiteShas.push(sha);
    } catch (error) {
      if (isReviewObjectDrainUnresolved(error)) throw error;
      /* A remote tip absent from the controller is not a prerequisite. */
    }
  }
  const bundle = await createReviewObjectBundle({ ...input, prerequisiteShas });
  return { ...bundle, prerequisiteShas };
}
