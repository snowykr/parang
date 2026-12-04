import { link, lstat, mkdir, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { acquireNativeFileLock } from "./native-child-process.js";

/** The workspace-root child that holds one bare object cache per repository. */
export const repositoryCacheDirectoryName = ".repository-cache";

/** A concurrent cold fetch of a large repository holds the lock for about a minute. */
const lockTimeoutMs = 5 * 60_000;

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
 * Fetches the exact head and base into the repository's bare object cache,
 * under a per-repository lock, and hard-links the cached objects into the
 * checkout. The cache keeps two refs so the next fetch can negotiate and
 * download only the missing objects. Any failure leaves the caller to fetch
 * directly.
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
}): Promise<void> {
  const segments = [input.host, input.repository.owner, input.repository.name];
  if (segments.some((segment) => !/^[A-Za-z0-9._:-]{1,200}$/.test(segment) || segment === "." || segment === ".."))
    throw new TypeError("repository cache path is unsafe");
  const directory = join(input.workspaceRoot, repositoryCacheDirectoryName, input.host, input.repository.owner);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  // Close-on-exec: a review session another review spawns meanwhile must not
  // inherit the lock and hold it for its whole run.
  const release = await acquireNativeFileLock(join(directory, `${input.repository.name}.lock`), lockTimeoutMs, {
    closeOnExec: true,
    ...(input.signal === undefined ? {} : { signal: input.signal }),
  });
  try {
    const cache = join(directory, `${input.repository.name}.git`);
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
      await input.git(staging, "remote", "add", "origin", input.url);
      await rename(staging, cache);
    } else if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw new Error("repository cache is not a directory");
    }
    const fetch = async (refspec: string, fallback: string): Promise<void> => {
      try {
        await input.git(cache, "fetch", "--no-tags", "origin", refspec);
      } catch {
        input.signal?.throwIfAborted();
        await input.git(cache, "fetch", "--no-tags", "origin", fallback);
      }
    };
    await fetch(`+${input.headSha}:refs/parang/head`, `+refs/pull/${input.pullRequestNumber}/head:refs/parang/head`);
    await fetch(`+${input.baseSha}:refs/parang/base`, "+HEAD:refs/parang/base");
    await input.git(cache, "cat-file", "-e", `${input.headSha}^{commit}`);
    await input.git(cache, "cat-file", "-e", `${input.baseSha}^{commit}`);
    await linkObjects(join(cache, "objects"), join(input.checkoutGitDir, "objects"));
  } finally {
    release();
  }
}
