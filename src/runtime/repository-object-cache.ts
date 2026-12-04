import { link, lstat, mkdir, readdir, rename, rm, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { acquireNativeFileLock } from "./native-child-process.js";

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

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/**
 * Hard-links the cache's packs and loose objects into a checkout's object
 * directory. Git never rewrites an object file in place, so the checkout is
 * self-contained (no alternates) and survives the cache being removed.
 */
async function linkObjects(source: string, target: string): Promise<void> {
  for (const directory of await readdir(source, { withFileTypes: true })) {
    if (!directory.isDirectory() || !(directory.name === "pack" || /^[0-9a-f]{2}$/.test(directory.name))) continue;
    const from = join(source, directory.name);
    const to = join(target, directory.name);
    await mkdir(to, { recursive: true });
    const files = (await readdir(from, { withFileTypes: true })).filter(
      (file) => file.isFile() && !file.name.startsWith("tmp_"),
    );
    await Promise.all(
      files.map((file) =>
        link(join(from, file.name), join(to, file.name)).catch((error: unknown) => {
          if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
        }),
      ),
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
  const directory = join(input.workspaceRoot, repositoryCacheDirectoryName, input.host, input.repository.owner);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  return {
    cache: join(directory, `${input.repository.name}.git`),
    lock: join(directory, `${input.repository.name}.lock`),
  };
}

// Close-on-exec: a review session another review spawns meanwhile must not
// inherit the lock and hold it for its whole run.
function lockCache(lock: string, timeoutMs: number, signal?: AbortSignal, create = true) {
  return acquireNativeFileLock(lock, timeoutMs, {
    closeOnExec: true,
    create,
    ...(signal === undefined ? {} : { signal }),
  });
}

/** Removes the repository's cache under its lock, so the next review rebuilds it. */
export async function discardRepositoryCache(input: {
  readonly workspaceRoot: string;
  readonly host: string;
  readonly repository: Readonly<{ readonly owner: string; readonly name: string }>;
  readonly signal?: AbortSignal;
}): Promise<void> {
  const { cache, lock } = await cachePaths(input);
  const release = await lockCache(lock, lockTimeoutMs, input.signal);
  try {
    await rm(cache, { recursive: true, force: true });
  } finally {
    release();
  }
}

/**
 * Evicts every marked cache whose last successful use (its lock file's mtime)
 * is older than the retention. An entry that is not a marked directory, or
 * has no lock file, is left alone; a cache whose lock is held is in use.
 */
export async function evictInactiveRepositoryCaches(
  workspaceRoot: string,
  now: number,
  retentionMs: number = repositoryCacheRetentionMs,
): Promise<number> {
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
          if (!(await inactive(lock))) continue;
          await rm(cache, { recursive: true, force: true });
          evicted += 1;
        } finally {
          release();
        }
      }
    }
  return evicted;
}

/**
 * Fetches the exact head and base into the repository's bare object cache,
 * under a per-repository lock, and hard-links the cached objects into the
 * checkout. The cache keeps two refs so the next fetch can negotiate and
 * download only the missing objects. Any failure other than an abort removes
 * the cache and leaves the caller to fetch directly.
 */
export async function populateFromRepositoryCache(input: {
  readonly workspaceRoot: string;
  readonly host: string;
  readonly repository: Readonly<{ readonly owner: string; readonly name: string }>;
  readonly url: string;
  readonly pullRequestNumber: number;
  readonly headSha: string;
  readonly baseSha: string;
  /** The checkout's `.git` directory. */
  readonly checkoutGitDir: string;
  readonly git: RepositoryCacheGit;
  readonly signal?: AbortSignal;
  /** Overrides the pack count above which the cache is collected. */
  readonly packLimit?: number;
}): Promise<void> {
  const { cache, lock } = await cachePaths(input);
  const release = await lockCache(lock, lockTimeoutMs, input.signal);
  let fetchFailed = false;
  try {
    const existing = await lstat(cache).catch((error: unknown) => {
      if (isMissing(error)) return undefined;
      throw error;
    });
    if (existing === undefined) {
      // Built aside and renamed in, so a cache that exists is fully configured.
      const staging = `${cache}.new`;
      await rm(staging, { recursive: true, force: true });
      await input.git(staging, "init", "--bare", "--quiet");
      await input.git(staging, "config", "gc.auto", "0");
      // One pack per fetch, so the pack count measures what has accumulated.
      await input.git(staging, "config", "fetch.unpackLimit", "1");
      await input.git(staging, "remote", "add", "origin", input.url);
      await writeFile(join(staging, repositoryCacheMarkerName), repositoryCacheMarkerText, { flag: "wx" });
      await rename(staging, cache);
    } else if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw new Error("repository cache is not a directory");
    } else if (!(await isMarkedCache(cache))) {
      // Not built by this code: removed below and rebuilt by the next review.
      throw new Error("repository cache has no parang marker");
    }
    const fetch = async (refspec: string, fallback: string): Promise<void> => {
      try {
        await input.git(cache, "fetch", "--no-tags", "origin", refspec);
      } catch {
        input.signal?.throwIfAborted();
        await input.git(cache, "fetch", "--no-tags", "origin", fallback).catch((error: unknown) => {
          fetchFailed = true;
          throw error;
        });
      }
    };
    await fetch(`+${input.headSha}:refs/parang/head`, `+refs/pull/${input.pullRequestNumber}/head:refs/parang/head`);
    await fetch(`+${input.baseSha}:refs/parang/base`, "+HEAD:refs/parang/base");
    const packs = (await readdir(join(cache, "objects", "pack"))).filter((name) => name.endsWith(".pack"));
    // Only refs/parang/head and refs/parang/base survive: older PR heads are
    // dropped, and past checkouts keep their own hard links to them.
    if (packs.length > (input.packLimit ?? defaultPackLimit)) await input.git(cache, "gc", "--prune=now", "--quiet");
    await input.git(cache, "cat-file", "-e", `${input.headSha}^{commit}`);
    await input.git(cache, "cat-file", "-e", `${input.baseSha}^{commit}`);
    await linkObjects(join(cache, "objects"), join(input.checkoutGitDir, "objects"));
    const used = new Date();
    await utimes(lock, used, used).catch(() => undefined);
  } catch (error) {
    // A broken cache is rebuilt by the next review instead of failing every
    // review after it. A failed fetch into a cache that is still a repository
    // (a GitHub outage, an unfetchable head) keeps the warm cache.
    if (!input.signal?.aborted) {
      const intact =
        fetchFailed &&
        (await input.git(cache, "rev-parse", "--git-dir").then(
          () => true,
          () => false,
        ));
      if (!intact) await rm(cache, { recursive: true, force: true }).catch(() => undefined);
    }
    throw error;
  } finally {
    release();
  }
}
