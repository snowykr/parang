import { constants, createReadStream, createWriteStream } from "node:fs";
import { copyFile, link, lstat, mkdir, readdir, realpath, rm } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { observeSourcePhase, observeSourceTransfer, type SourceObservation } from "./source-observations.js";

export type ReviewObjectGit = (gitDir: string, ...args: string[]) => Promise<string>;

/** An injected native supervisor can fail without proving descendant termination. */
export function isReviewObjectDrainUnresolved(error: unknown): boolean {
  return error instanceof Error && error.name === "UndrainedCommandError";
}

export interface ReviewObjectGraph {
  readonly headSha: string;
  readonly baseSha: string;
  readonly mergeBaseSha: string;
}

export function validateReviewObjectId(value: string): void {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value)) throw new TypeError("Invalid immutable Git object ID");
}

export function validateReviewTransferId(value: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value)) throw new TypeError("Unsafe review transfer identity");
}

/** An explicit controller-owned root, not an untrusted checkout or a symlink. */
export async function ensureReviewObjectRoot(root: string): Promise<string> {
  if (!isAbsolute(root) || resolve(root) !== root)
    throw new TypeError("Review object root must be an absolute normalized path");
  await mkdir(root, { recursive: true, mode: 0o700 });
  const metadata = await lstat(root);
  if (
    !metadata.isDirectory() ||
    metadata.isSymbolicLink() ||
    (process.getuid !== undefined && metadata.uid !== process.getuid()) ||
    (metadata.mode & 0o022) !== 0
  )
    throw new Error("Review object root is not controller-owned and private");
  // Resolve ancestors once, so subsequent paths never traverse a mutable symlink.
  return realpath(root);
}

/** Git used here is deliberately incapable of fetching missing objects. */
export function reviewObjectGitCommand(gitDir: string, args: readonly string[]) {
  return {
    command: "git",
    args: [
      "--no-replace-objects",
      "-c",
      "protocol.allow=never",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "core.fsmonitor=false",
      ...args,
    ],
    cwd: "/",
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: "/dev/null",
      LC_ALL: "C",
      GIT_DIR: gitDir,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_NO_LAZY_FETCH: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_OPTIONAL_LOCKS: "0",
    },
  };
}

export async function runReviewObjectGit(gitDir: string, ...args: string[]): Promise<string> {
  const request = reviewObjectGitCommand(gitDir, args);
  const child = Bun.spawn([request.command, ...request.args], {
    cwd: request.cwd,
    env: request.env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(`Immutable Git evidence ${args[0]} failed: ${stderr.trim()}`);
  return stdout.trim();
}

async function exists(path: string): Promise<boolean> {
  return lstat(path).then(
    () => true,
    (error: unknown) => {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
      throw error;
    },
  );
}

/** Reject filesystem and Git mechanisms that can hide an incomplete graph. */
export async function assertIsolatedReviewObjectRepository(
  gitDir: string,
  git: ReviewObjectGit = runReviewObjectGit,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  if (!isAbsolute(gitDir) || resolve(gitDir) !== gitDir)
    throw new TypeError("Evidence repository path must be absolute and normalized");
  const root = await lstat(gitDir);
  if (
    !root.isDirectory() ||
    root.isSymbolicLink() ||
    (process.getuid !== undefined && root.uid !== process.getuid()) ||
    (root.mode & 0o022) !== 0
  )
    throw new Error("Evidence repository must be a controller-owned real directory");
  const scan = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      signal?.throwIfAborted();
      if (entry.isSymbolicLink()) throw new Error("Evidence repository contains a symlink");
      if (entry.isDirectory()) await scan(join(directory, entry.name));
      else if (!entry.isFile()) throw new Error("Evidence repository contains a special file");
    }
  };
  await scan(gitDir);
  for (const path of ["shallow", "objects/info/alternates", "objects/info/http-alternates", "info/grafts"])
    if (await exists(join(gitDir, path))) throw new Error(`Unsupported evidence repository: ${path}`);
  if ((await readdir(join(gitDir, "objects", "pack"))).some((name) => name.endsWith(".promisor")))
    throw new Error("Promisor evidence repository is forbidden");
  const configuration = await git(gitDir, "config", "--local", "--list");
  if (
    /^(?:remote\..*\.(?:promisor|partialclonefilter)|extensions\.partialclone|include(?:if\..*)?\.path|core\.alternateRefsCommand)=/im.test(
      configuration,
    )
  )
    throw new Error("External or partial evidence configuration is forbidden");
  if ((await git(gitDir, "for-each-ref", "--format=%(refname)", "refs/replace")) !== "")
    throw new Error("Replacement evidence refs are forbidden");
  if ((await git(gitDir, "rev-parse", "--is-bare-repository")) !== "true")
    throw new Error("Evidence repository must be bare");
}

/** Verify all reachable ancestors, trees and blobs, never just the selected tips. */
export async function verifyReviewObjectGraph(input: {
  readonly gitDir: string;
  readonly headSha: string;
  readonly baseSha: string;
  readonly git?: ReviewObjectGit;
  readonly signal?: AbortSignal;
  readonly observation?: SourceObservation;
}): Promise<ReviewObjectGraph> {
  return observeSourcePhase(input.observation, "verify", () => verifyGraph(input), input.signal);
}

async function verifyGraph(input: {
  readonly gitDir: string;
  readonly headSha: string;
  readonly baseSha: string;
  readonly git?: ReviewObjectGit;
  readonly signal?: AbortSignal;
}): Promise<ReviewObjectGraph> {
  const git = input.git ?? runReviewObjectGit;
  validateReviewObjectId(input.headSha);
  validateReviewObjectId(input.baseSha);
  if (input.headSha.length !== input.baseSha.length) throw new TypeError("Mixed Git object formats are forbidden");
  await assertIsolatedReviewObjectRepository(input.gitDir, git, input.signal);
  await git(input.gitDir, "cat-file", "-e", `${input.headSha}^{commit}`);
  await git(input.gitDir, "cat-file", "-e", `${input.baseSha}^{commit}`);
  // fsck checks object hashes as well as recursive connectivity. No shallow,
  // graft, replacement or promisor boundary is permitted above.
  await git(input.gitDir, "fsck", "--full", "--strict", "--no-reflogs", input.headSha, input.baseSha);
  const mergeBaseSha = await git(input.gitDir, "merge-base", input.headSha, input.baseSha);
  validateReviewObjectId(mergeBaseSha);
  return { headSha: input.headSha, baseSha: input.baseSha, mergeBaseSha };
}

/**
 * A reflink is instant and takes no space. Any other copy of a large pack must be possible to stop,
 * and reports its progress, since no command runs that could show the work is alive.
 */
async function copyObjectFile(
  source: string,
  target: string,
  signal?: AbortSignal,
  onProgress?: () => void,
  totals?: ObjectTransferTotals,
): Promise<void> {
  try {
    await copyFile(source, target, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE_FORCE);
    onProgress?.();
    if (totals) {
      totals.reflinkFiles += 1;
      totals.reflinkBytes += await observedSize(target);
    }
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") throw error;
    // The failed attempt may leave an empty file.
    await rm(target, { force: true });
  }
  const read = createReadStream(source, { highWaterMark: 1024 ** 2 });
  if (onProgress || totals)
    read.on("data", (chunk: string | Buffer) => {
      onProgress?.();
      if (totals) totals.streamBytes += chunk.length;
    });
  await pipeline(read, createWriteStream(target, { flags: "wx", mode: 0o400 }), {
    ...(signal === undefined ? {} : { signal }),
  });
  if (totals) totals.streamFiles += 1;
}

/** Measurement never changes the outcome of the transfer itself. */
function observedSize(path: string): Promise<number> {
  return lstat(path).then(
    (metadata) => metadata.size,
    () => 0,
  );
}

interface ObjectTransferTotals {
  hardlinkFiles: number;
  hardlinkBytes: number;
  reflinkFiles: number;
  reflinkBytes: number;
  streamFiles: number;
  streamBytes: number;
}

/** Take immutable objects, never config, refs, alternates, or a mutable checkout. */
export async function linkReviewObjectFiles(
  sourceGitDir: string,
  targetGitDir: string,
  git: ReviewObjectGit = runReviewObjectGit,
  signal?: AbortSignal,
  mode: "link" | "copy" = "link",
  onProgress?: () => void,
  observation?: SourceObservation,
): Promise<void> {
  const totals: ObjectTransferTotals | undefined =
    observation === undefined
      ? undefined
      : { hardlinkFiles: 0, hardlinkBytes: 0, reflinkFiles: 0, reflinkBytes: 0, streamFiles: 0, streamBytes: 0 };
  try {
    await transferObjectFiles(sourceGitDir, targetGitDir, git, signal, mode, onProgress, totals);
  } finally {
    // Partial work before a failure is still I/O that happened.
    if (totals) {
      if (mode === "link") observeSourceTransfer(observation, "hardlink", totals.hardlinkFiles, totals.hardlinkBytes);
      else {
        observeSourceTransfer(observation, "reflink", totals.reflinkFiles, totals.reflinkBytes);
        observeSourceTransfer(observation, "stream", totals.streamFiles, totals.streamBytes);
      }
    }
  }
}

async function transferObjectFiles(
  sourceGitDir: string,
  targetGitDir: string,
  git: ReviewObjectGit,
  signal: AbortSignal | undefined,
  mode: "link" | "copy",
  onProgress: (() => void) | undefined,
  totals: ObjectTransferTotals | undefined,
): Promise<void> {
  await assertIsolatedReviewObjectRepository(sourceGitDir, git, signal);
  for (const entry of await readdir(join(sourceGitDir, "objects"), { withFileTypes: true })) {
    signal?.throwIfAborted();
    if (!entry.isDirectory() || !(entry.name === "pack" || /^[a-f0-9]{2}$/.test(entry.name))) continue;
    const source = join(sourceGitDir, "objects", entry.name);
    const target = join(targetGitDir, "objects", entry.name);
    await mkdir(target, { recursive: true, mode: 0o700 });
    for (const file of await readdir(source, { withFileTypes: true })) {
      signal?.throwIfAborted();
      if (
        !file.isFile() ||
        !(entry.name === "pack"
          ? /^pack-[a-f0-9]+\.(?:pack|idx|rev)$/.test(file.name)
          : /^(?:[a-f0-9]{38}|[a-f0-9]{62})$/.test(file.name))
      )
        continue;
      // A worker's attempt copy is later linked into the review checkout, so it
      // must not share inodes with the cache that seeds other attempts.
      if (mode === "copy")
        await copyObjectFile(join(source, file.name), join(target, file.name), signal, onProgress, totals);
      else {
        await link(join(source, file.name), join(target, file.name));
        if (totals) {
          // A hard link shares the inode: logical bytes only, no data written.
          totals.hardlinkFiles += 1;
          totals.hardlinkBytes += await observedSize(join(target, file.name));
        }
      }
    }
  }
}
