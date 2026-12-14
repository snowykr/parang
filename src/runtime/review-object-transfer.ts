import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, link, lstat, mkdir, readdir, realpath, rename, rm } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";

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

/** Take immutable objects, never config, refs, alternates, or a mutable checkout. */
export async function linkReviewObjectFiles(
  sourceGitDir: string,
  targetGitDir: string,
  git: ReviewObjectGit = runReviewObjectGit,
  signal?: AbortSignal,
  mode: "link" | "copy" = "link",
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
        await copyFile(
          join(source, file.name),
          join(target, file.name),
          constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE,
        );
      else await link(join(source, file.name), join(target, file.name));
    }
  }
}

/** A bundle may omit only explicitly negotiated, locally verified ancestors. */
export async function createReviewObjectBundle(input: {
  readonly gitDir: string;
  readonly headSha: string;
  readonly baseSha: string;
  readonly transferRoot: string;
  readonly transferId: string;
  readonly prerequisiteShas?: readonly string[];
  readonly git?: ReviewObjectGit;
}): Promise<{ readonly bundlePath: string; readonly graph: ReviewObjectGraph }> {
  const git = input.git ?? runReviewObjectGit;
  validateReviewTransferId(input.transferId);
  const graph = await verifyReviewObjectGraph(input);
  const root = await ensureReviewObjectRoot(input.transferRoot);
  const directory = join(root, input.transferId);
  await mkdir(directory, { mode: 0o700 });
  let unresolvedDrain = false;
  try {
    for (const sha of input.prerequisiteShas ?? []) {
      validateReviewObjectId(sha);
      await verifyReviewObjectGraph({ gitDir: input.gitDir, headSha: sha, baseSha: sha, git });
    }
    const bundlePath = join(directory, "objects.bundle");
    // Temporary refs let bundle advertise the immutable SHA tips, even when
    // the caller retained only per-attempt refs rather than mutable cache refs.
    const prefix = `refs/parang/transfers/${randomUUID()}`;
    try {
      await git(input.gitDir, "update-ref", `${prefix}/head`, graph.headSha);
      await git(input.gitDir, "update-ref", `${prefix}/base`, graph.baseSha);
      await git(
        input.gitDir,
        "bundle",
        "create",
        bundlePath,
        `${prefix}/head`,
        `${prefix}/base`,
        ...(input.prerequisiteShas ?? []).map((sha) => `^${sha}`),
      );
    } catch (error) {
      unresolvedDrain = isReviewObjectDrainUnresolved(error);
      throw error;
    } finally {
      if (!unresolvedDrain) {
        await git(input.gitDir, "update-ref", "-d", `${prefix}/head`);
        await git(input.gitDir, "update-ref", "-d", `${prefix}/base`);
      }
    }
    return { bundlePath, graph };
  } catch (error) {
    if (!isReviewObjectDrainUnresolved(error)) await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

/** Publish a fresh immutable bare repository only after prerequisite and graph verification. */
export async function acceptReviewObjectBundle(input: {
  readonly bundlePath: string;
  readonly evidenceRoot: string;
  readonly attemptId: string;
  readonly headSha: string;
  readonly baseSha: string;
  readonly prerequisiteGitDir?: string;
  readonly git?: ReviewObjectGit;
}): Promise<{ readonly gitDir: string; readonly graph: ReviewObjectGraph }> {
  const git = input.git ?? runReviewObjectGit;
  validateReviewTransferId(input.attemptId);
  validateReviewObjectId(input.headSha);
  validateReviewObjectId(input.baseSha);
  const root = await ensureReviewObjectRoot(input.evidenceRoot);
  const target = join(root, input.attemptId);
  if (await exists(target)) throw new Error("Attempt evidence already exists");
  const staging = join(root, `.incoming-${randomUUID()}`);
  await mkdir(staging, { mode: 0o700 });
  const gitDir = join(staging, "repository.git");
  let unresolvedDrain = false;
  try {
    const bundle = await lstat(input.bundlePath);
    if (!bundle.isFile() || bundle.isSymbolicLink()) throw new Error("Bundle must be a regular file");
    const incoming = join(staging, "objects.bundle");
    await copyFile(input.bundlePath, incoming);
    await git(
      gitDir,
      "init",
      "--bare",
      "--quiet",
      `--object-format=${input.headSha.length === 64 ? "sha256" : "sha1"}`,
      gitDir,
    );
    if (input.prerequisiteGitDir !== undefined) await linkReviewObjectFiles(input.prerequisiteGitDir, gitDir, git);
    await git(gitDir, "bundle", "verify", incoming);
    await git(gitDir, "bundle", "unbundle", incoming);
    const graph = await verifyReviewObjectGraph({ ...input, gitDir });
    await git(gitDir, "update-ref", "refs/parang/head", graph.headSha);
    await git(gitDir, "update-ref", "refs/parang/base", graph.baseSha);
    await rm(incoming);
    // mkdir reserves the identity without rename replacing an existing attempt.
    await mkdir(target, { mode: 0o700 });
    try {
      await rename(gitDir, join(target, "repository.git"));
    } catch (error) {
      await rm(target, { recursive: true, force: true });
      throw error;
    }
    return { gitDir: join(target, "repository.git"), graph };
  } catch (error) {
    unresolvedDrain = isReviewObjectDrainUnresolved(error);
    throw error;
  } finally {
    if (!unresolvedDrain) await rm(staging, { recursive: true, force: true });
  }
}
