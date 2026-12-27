import type { Stats } from "node:fs";
import { constants } from "node:fs";
import { chmod, lstat, mkdir, open, readdir, rename, rm, stat, writeFile } from "node:fs/promises";

import { join, resolve, sep } from "node:path";
import { canonicalizeJson, sha256Hex } from "../contracts/canonical.js";
import type { CommandRunner, GitHubUserCredential } from "../github-user/types.js";
import { StructuredLogger } from "../observability/logger.js";
import { NativeFileLockUnavailableError } from "./native-child-process.js";
import {
  discardRepositoryCache,
  isRepositoryCacheHeld,
  populateFromRepositoryCache,
} from "./repository-object-cache.js";
import { finalizeReviewDiagnosticsForCleanup } from "./review-diagnostic-store.js";
import { isReviewObjectDrainUnresolved } from "./review-object-transfer.js";
import {
  observeFetchedObjects,
  observeSourceEvent,
  observeSourcePhase,
  type SourceObservation,
  sourceOutcomeOf,
  sourcePhaseEnd,
  sourcePhaseStart,
} from "./source-observations.js";

export interface ControllerWorktreeLease {
  readonly path: string;
  /** The verified merge base of the requested exact base and head commits. */
  readonly mergeBaseSha: string;
}

/** A controller worktree name is occupied by an existing filesystem entry. */
export class ControllerWorktreeExistsError extends Error {
  readonly path: string;
  readonly name: string;

  constructor(path: string, name: string) {
    super("controller worktree already exists");
    this.name = name;
    this.path = path;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export interface ParsedControllerWorktreeName {
  readonly owner: string;
  readonly name: string;
  readonly pullRequestNumber: number;
  readonly generation?: number;
  readonly attemptId?: string;
}

const controllerWorktreeQuarantinePattern =
  /^\.reaping-(.+)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const controllerWorktreeMarkerName = ".parang-custody-v1";

export function controllerWorktreeMarker(input: {
  readonly workspaceRoot: string;
  readonly checkoutName: string;
  readonly headSha: string;
  readonly baseSha: string;
}): { readonly text: string; readonly digest: string } {
  const text = `${canonicalizeJson({ schemaVersion: 1, workspaceRoot: input.workspaceRoot, checkoutName: input.checkoutName, headSha: input.headSha.toLowerCase(), baseSha: input.baseSha.toLowerCase() })}\n`;
  return { text, digest: sha256Hex(text.slice(0, -1)) };
}

function isAbsentFilesystemError(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR");
}

async function lstatOrUndefined(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch (error) {
    if (isAbsentFilesystemError(error)) return undefined;
    throw error;
  }
}

const linuxOPath = 0o10000000;

function errorHasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

function descriptorPath(fd: number): string {
  return `/proc/self/fd/${fd}`;
}

async function assertDescriptorPath(handle: Awaited<ReturnType<typeof open>>, expected: Stats): Promise<void> {
  const metadata = await stat(descriptorPath(handle.fd));
  if (!metadata.isDirectory() || metadata.dev !== expected.dev || metadata.ino !== expected.ino)
    throw new Error("directory descriptor path is unavailable");
}

async function openDirectoryWithoutFollowingLinks(path: string): Promise<{
  readonly handle: Awaited<ReturnType<typeof open>>;
  readonly pathOnly: boolean;
}> {
  try {
    return {
      handle: await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW),
      pathOnly: false,
    };
  } catch (error) {
    if (!errorHasCode(error, "EACCES")) throw error;
    // O_PATH permits a safe handle to an owner-only mode-000 directory. Linux
    // procfs then provides the only pathname used to chmod that pinned inode.
    return {
      handle: await open(path, linuxOPath | constants.O_DIRECTORY | constants.O_NOFOLLOW),
      pathOnly: true,
    };
  }
}

async function makeDirectoryTraversable(handle: Awaited<ReturnType<typeof open>>, pathOnly: boolean): Promise<void> {
  const metadata = await handle.stat();
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) throw new Error("authorized directory changed type");
  const mode = metadata.mode & 0o7777;
  const traversableMode = mode | 0o700;
  if (traversableMode === mode) return;
  if (pathOnly) {
    // This procfs magic link names the inode held by `handle`; it cannot be
    // redirected by replacing a checkout path with a content symlink.
    await chmod(descriptorPath(handle.fd), traversableMode);
  } else {
    await handle.chmod(traversableMode);
  }
}

async function restoreAuthorizedDirectoryPermissions(
  handle: Awaited<ReturnType<typeof open>>,
  pathOnly: boolean,
): Promise<void> {
  await makeDirectoryTraversable(handle, pathOnly);
  for (const entry of await readdir(descriptorPath(handle.fd), { withFileTypes: true })) {
    const child = await openDirectoryWithoutFollowingLinks(join(descriptorPath(handle.fd), entry.name)).catch(
      (error: unknown) => {
        // Files, symlinks, and entries concurrently removed/replaced by non-
        // directories are left to rm; no chmod is ever attempted through them.
        if (errorHasCode(error, "ENOENT") || errorHasCode(error, "ENOTDIR") || errorHasCode(error, "ELOOP"))
          return undefined;
        throw error;
      },
    );
    if (child === undefined) continue;
    try {
      const metadata = await child.handle.stat();
      if (!metadata.isDirectory() || metadata.isSymbolicLink()) continue;
      await restoreAuthorizedDirectoryPermissions(child.handle, child.pathOnly);
    } finally {
      await child.handle.close();
    }
  }
}

async function readMarkerFromDirectoryHandle(
  directory: Awaited<ReturnType<typeof open>>,
  checkoutName: string,
): Promise<string | undefined> {
  const parsed = parseControllerWorktreeName(checkoutName);
  if (parsed === undefined) return undefined;
  let markerDirectory: Awaited<ReturnType<typeof open>> | undefined;
  try {
    let markerDirectoryPath = descriptorPath(directory.fd);
    if (parsed.attemptId !== undefined) {
      const metadata = await openDirectoryWithoutFollowingLinks(join(markerDirectoryPath, ".git")).catch(
        (error: unknown) => {
          if (isAbsentFilesystemError(error) || errorHasCode(error, "ELOOP")) return undefined;
          throw error;
        },
      );
      if (metadata === undefined) return undefined;
      markerDirectory = metadata.handle;
      if (!(await markerDirectory.stat()).isDirectory()) return undefined;
      markerDirectoryPath = descriptorPath(markerDirectory.fd);
    }
    let marker: Awaited<ReturnType<typeof open>>;
    try {
      marker = await open(
        join(markerDirectoryPath, controllerWorktreeMarkerName),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
    } catch (error) {
      if (isAbsentFilesystemError(error) || errorHasCode(error, "ELOOP")) return undefined;
      throw error;
    }
    try {
      if (!(await marker.stat()).isFile()) return undefined;
      return await marker.readFile("utf8");
    } finally {
      await marker.close();
    }
  } finally {
    await markerDirectory?.close();
  }
}

/** Reads only the host marker location selected by its persisted checkout identity. */
export async function readControllerWorktreeMarker(input: {
  readonly path: string;
  readonly checkoutName: string;
}): Promise<string | undefined> {
  const parsed = parseControllerWorktreeName(input.checkoutName);
  if (parsed === undefined) return undefined;

  const checkout = await lstatOrUndefined(input.path);
  if (!checkout || checkout.isSymbolicLink() || !checkout.isDirectory()) return undefined;

  const metadataDirectory = parsed.attemptId === undefined ? input.path : join(input.path, ".git");
  if (parsed.attemptId !== undefined) {
    const metadata = await lstatOrUndefined(metadataDirectory);
    if (!metadata || metadata.isSymbolicLink() || !metadata.isDirectory()) return undefined;
  }

  const markerPath = join(metadataDirectory, controllerWorktreeMarkerName);
  const marker = await lstatOrUndefined(markerPath);
  if (!marker || marker.isSymbolicLink() || !marker.isFile()) return undefined;

  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(markerPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const opened = await handle.stat();
    if (!opened.isFile()) return undefined;
    return await handle.readFile("utf8");
  } catch (error) {
    if (isAbsentFilesystemError(error) || (error instanceof Error && "code" in error && error.code === "ELOOP"))
      return undefined;
    throw error;
  } finally {
    await handle?.close();
  }
}

export async function hasExpectedControllerWorktreeMarker(input: {
  readonly path: string;
  readonly checkoutName: string;
  readonly markerText: string;
  readonly markerDigest: string;
}): Promise<boolean> {
  const text = await readControllerWorktreeMarker({ path: input.path, checkoutName: input.checkoutName });
  return text === input.markerText && sha256Hex(input.markerText.slice(0, -1)) === input.markerDigest;
}

export function isControllerWorktreeQuarantineName(name: string): boolean {
  const match = controllerWorktreeQuarantinePattern.exec(name);
  return match !== null && parseControllerWorktreeName(match[1]!) !== undefined;
}

function validControllerWorktreeAttemptId(attemptId: string): boolean {
  return (
    /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,126}[A-Za-z0-9])?$/.test(attemptId) &&
    !/-pr[1-9][0-9]*-(?:a|g[1-9][0-9]*)/i.test(attemptId)
  );
}

/** Builds a checkout path unique to one durable review claim. */
export function controllerWorktreeName(input: {
  readonly repository: Readonly<{ readonly owner: string; readonly name: string }>;
  readonly pullRequestNumber: number;
  readonly attemptId: string;
}): string {
  if (!Number.isSafeInteger(input.pullRequestNumber) || input.pullRequestNumber <= 0)
    throw new TypeError("controller worktree requires a positive PR number");
  if (typeof input.attemptId !== "string" || !validControllerWorktreeAttemptId(input.attemptId))
    throw new TypeError("controller worktree requires a safe attempt ID");
  const name = `${input.repository.owner}-${input.repository.name}-pr${input.pullRequestNumber}-a${input.attemptId}`;
  if (!/^[A-Za-z0-9._-]{1,200}$/.test(name)) throw new TypeError("controller worktree name is unsafe");
  const parsed = parseControllerWorktreeName(name);
  if (
    parsed === undefined ||
    `${parsed.owner}-${parsed.name}` !== `${input.repository.owner}-${input.repository.name}` ||
    parsed.pullRequestNumber !== input.pullRequestNumber ||
    parsed.attemptId !== input.attemptId
  )
    throw new TypeError("controller worktree name cannot be parsed unambiguously");
  return name;
}

/** Strictly parses the controller worktree naming contract. */
export function parseControllerWorktreeName(name: string): ParsedControllerWorktreeName | undefined {
  if (!/^[A-Za-z0-9._-]{1,200}$/.test(name)) return undefined;
  const attemptPattern = /^(.+)-pr([1-9][0-9]*)-a([A-Za-z0-9](?:[A-Za-z0-9-]{0,126}[A-Za-z0-9])?)$/;
  const attempt = attemptPattern.exec(name);
  if (attempt && validControllerWorktreeAttemptId(attempt[3]!)) {
    const prefix = attempt[1]!;
    const separator = prefix.indexOf("-");
    const pullRequestNumber = Number(attempt[2]!);
    if (separator > 0 && separator !== prefix.length - 1 && Number.isSafeInteger(pullRequestNumber))
      return {
        owner: prefix.slice(0, separator),
        name: prefix.slice(separator + 1),
        pullRequestNumber,
        attemptId: attempt[3]!,
      };
  }
  const legacy = /^(.+)-pr([1-9][0-9]*)-g([1-9][0-9]*)$/.exec(name);
  if (!legacy) return undefined;
  const prefix = legacy[1]!;
  const separator = prefix.indexOf("-");
  const pullRequestNumber = Number(legacy[2]!);
  const generation = Number(legacy[3]!);
  if (
    separator <= 0 ||
    separator === prefix.length - 1 ||
    !Number.isSafeInteger(pullRequestNumber) ||
    !Number.isSafeInteger(generation)
  )
    return undefined;
  return { owner: prefix.slice(0, separator), name: prefix.slice(separator + 1), pullRequestNumber, generation };
}

function childPath(root: string, name: string): string {
  const path = resolve(root, name);
  if (!path.startsWith(`${root}${sep}`)) throw new TypeError("controller worktree escapes its configured root");
  return path;
}

function normalizedRoot(workspaceRoot: string): string {
  const root = resolve(workspaceRoot);
  if (root !== workspaceRoot || !root.startsWith(sep))
    throw new TypeError("workspace root must be an absolute normalized path");
  return root;
}

/** Removes only the exact quarantine path returned by durable custody authorization. */
export async function reclaimAuthorizedControllerWorktree(input: {
  readonly workspaceRoot: string;
  readonly name: string;
  readonly quarantineName: string;
  readonly marker: { readonly text: string; readonly digest: string };
  /**
   * Opt-in benchmark observation (#382), timed as `reclaim`: `removed`/`gone` is `ok`,
   * `refused` is `bypassed` (nothing deleted). Production never passes it.
   */
  readonly observation?: SourceObservation;
}): Promise<"removed" | "gone" | "refused"> {
  const start = sourcePhaseStart(input.observation);
  if (start === undefined) return reclaimControllerWorktree(input);
  try {
    const outcome = await reclaimControllerWorktree(input);
    sourcePhaseEnd(input.observation, "reclaim", outcome === "refused" ? "bypassed" : "ok", start);
    return outcome;
  } catch (error) {
    sourcePhaseEnd(input.observation, "reclaim", sourceOutcomeOf(error), start);
    throw error;
  }
}

async function reclaimControllerWorktree(input: {
  readonly workspaceRoot: string;
  readonly name: string;
  readonly quarantineName: string;
  readonly marker: { readonly text: string; readonly digest: string };
}): Promise<"removed" | "gone" | "refused"> {
  const root = normalizedRoot(input.workspaceRoot);
  if (
    parseControllerWorktreeName(input.name) === undefined ||
    !isControllerWorktreeQuarantineName(input.quarantineName) ||
    controllerWorktreeQuarantinePattern.exec(input.quarantineName)?.[1] !== input.name
  )
    return "refused";
  // An unavailable workspace (for example an unmounted volume) is not proof
  // that this owned checkout is gone. Keep the durable grant retryable.
  const rootStat = await lstat(root);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return "refused";
  // Every owner/live/age/startup reaper reaches this boundary after durable
  // custody/drain authorization. Recover interrupted evidence before deletion.
  finalizeReviewDiagnosticsForCleanup(root, input.name);
  const rootHandle = await open(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const openedRoot = await rootHandle.stat();
    if (!openedRoot.isDirectory() || openedRoot.dev !== rootStat.dev || openedRoot.ino !== rootStat.ino)
      return "refused";
    await assertDescriptorPath(rootHandle, openedRoot);
    const anchoredRoot = descriptorPath(rootHandle.fd);
    const source = join(anchoredRoot, input.name);
    const quarantine = join(anchoredRoot, input.quarantineName);
    let sourceStat = await lstatOrUndefined(source);
    let quarantineStat = await lstatOrUndefined(quarantine);
    await assertDescriptorPath(rootHandle, openedRoot);
    if (sourceStat !== undefined && quarantineStat !== undefined) {
      // These observations may straddle another reaper's atomic rename.
      sourceStat = await lstatOrUndefined(source);
      if (sourceStat !== undefined) return "refused";
      quarantineStat = await lstatOrUndefined(quarantine);
      await assertDescriptorPath(rootHandle, openedRoot);
    }
    if (sourceStat === undefined && quarantineStat === undefined) return "gone";

    if (sourceStat !== undefined) {
      if (sourceStat.isSymbolicLink() || !sourceStat.isDirectory()) return "refused";
      if (
        !(await hasExpectedControllerWorktreeMarker({
          path: source,
          checkoutName: input.name,
          markerText: input.marker.text,
          markerDigest: input.marker.digest,
        }))
      )
        return "refused";
      try {
        await rename(source, quarantine);
      } catch (error) {
        if (!errorHasCode(error, "ENOENT")) throw error;
        // Source-first observation cannot mistake the atomic source-to-quarantine
        // rename for two absent names. A reappearing source is unknown evidence.
        sourceStat = await lstatOrUndefined(source);
        quarantineStat = await lstatOrUndefined(quarantine);
        await assertDescriptorPath(rootHandle, openedRoot);
        if (sourceStat !== undefined) return "refused";
        if (quarantineStat === undefined) return "gone";
      }
    }

    let candidate = await lstatOrUndefined(quarantine);
    if (candidate === undefined) {
      sourceStat = await lstatOrUndefined(source);
      quarantineStat = await lstatOrUndefined(quarantine);
      await assertDescriptorPath(rootHandle, openedRoot);
      if (sourceStat !== undefined) return "refused";
      return quarantineStat === undefined ? "gone" : "refused";
    }
    if (candidate.isSymbolicLink() || !candidate.isDirectory()) return "refused";
    const openedCandidate = await openDirectoryWithoutFollowingLinks(quarantine).catch((error: unknown) => {
      if (errorHasCode(error, "ENOENT")) return undefined;
      if (errorHasCode(error, "ENOTDIR") || errorHasCode(error, "ELOOP")) return null;
      throw error;
    });
    if (openedCandidate === undefined) {
      sourceStat = await lstatOrUndefined(source);
      quarantineStat = await lstatOrUndefined(quarantine);
      await assertDescriptorPath(rootHandle, openedRoot);
      if (sourceStat !== undefined) return "refused";
      return quarantineStat === undefined ? "gone" : "refused";
    }
    if (openedCandidate === null) return "refused";
    try {
      const candidateHandleStat = await openedCandidate.handle.stat();
      if (
        !candidateHandleStat.isDirectory() ||
        candidateHandleStat.dev !== candidate.dev ||
        candidateHandleStat.ino !== candidate.ino
      )
        return "refused";
      if (
        (await readMarkerFromDirectoryHandle(openedCandidate.handle, input.name)) !== input.marker.text ||
        sha256Hex(input.marker.text.slice(0, -1)) !== input.marker.digest
      )
        return "refused";
      sourceStat = await lstatOrUndefined(source);
      if (sourceStat !== undefined) return "refused";
      await restoreAuthorizedDirectoryPermissions(openedCandidate.handle, openedCandidate.pathOnly);

      candidate = await lstatOrUndefined(quarantine);
      if (
        candidate === undefined ||
        candidate.isSymbolicLink() ||
        candidate.dev !== candidateHandleStat.dev ||
        candidate.ino !== candidateHandleStat.ino
      )
        return "refused";
      sourceStat = await lstatOrUndefined(source);
      if (sourceStat !== undefined) return "refused";
      try {
        await rm(quarantine, { recursive: true, force: true, maxRetries: 3 });
      } catch (error) {
        if (!errorHasCode(error, "ENOENT")) throw error;
        const remainingSource = await lstatOrUndefined(source);
        const remainingQuarantine = await lstatOrUndefined(quarantine);
        await assertDescriptorPath(rootHandle, openedRoot);
        if (remainingSource !== undefined) return "refused";
        if (remainingQuarantine !== undefined) throw error;
        return "gone";
      }
    } finally {
      await openedCandidate.handle.close();
    }

    const remainingSource = await lstatOrUndefined(source);
    const remainingQuarantine = await lstatOrUndefined(quarantine);
    await assertDescriptorPath(rootHandle, openedRoot);
    if (remainingSource !== undefined || remainingQuarantine !== undefined) return "refused";
    return "removed";
  } finally {
    await rootHandle.close();
  }
}

/**
 * The end of git's stderr, for a failure's message: the credential and any
 * user information in a URL are removed, and control characters collapsed.
 */
function gitErrorTail(stderr: string, secrets: readonly string[]): string {
  let text = stderr;
  for (const secret of secrets) if (secret.length > 0) text = text.split(secret).join("***");
  text = text
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@'"]*@/gi, "$1***@")
    .replace(/\u001b\[[0-9;?]*[A-Za-z]/g, "")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/ {2,}/g, " ")
    .trim();
  return text.length > 1_000 ? `...${text.slice(-1_000)}` : text;
}

/** Creates one writable exact-head review checkout for a single repo/PR/execution claim. */
/** A git command of the checkout ran and failed; `subcommand` is its first argument. */
export class ControllerWorktreeGitError extends Error {
  override readonly name = "ControllerWorktreeGitError";
  constructor(
    readonly subcommand: string,
    message: string,
  ) {
    super(message);
  }
}

export async function createControllerWorktree(input: {
  readonly workspaceRoot: string;
  readonly repository: Readonly<{ readonly owner: string; readonly name: string }>;
  readonly pullRequestNumber: number;
  readonly attemptId: string;
  readonly headSha: string;
  readonly baseSha: string;
  readonly runner: CommandRunner;
  readonly credential: GitHubUserCredential;
  /** The review's abort signal: a shutdown or cancellation stops a running git command. */
  readonly signal?: AbortSignal;
  /** Overrides the repository cache's pack limit (tests). */
  readonly repositoryCachePackLimit?: number;
  /**
   * Opt-in benchmark observation (#382). Forwarded to the repository cache; the checkout's own
   * direct fetches, exact-commit verification and `git checkout` are timed as `fetch`, `verify`
   * and `checkout`. Production never passes it.
   */
  readonly observation?: SourceObservation;
}): Promise<ControllerWorktreeLease> {
  const observation = input.observation;
  const root = normalizedRoot(input.workspaceRoot);
  const name = controllerWorktreeName(input);
  if (!/^[0-9a-f]{40,64}$/i.test(input.headSha) || !/^[0-9a-f]{40,64}$/i.test(input.baseSha))
    throw new TypeError("controller worktree requires full commit SHAs");
  if (input.credential.kind !== "github_user" || input.credential.token.length === 0)
    throw new TypeError("controller worktree requires a GitHub user credential");
  await mkdir(root, { recursive: true, mode: 0o700 });
  const rootMetadata = await lstat(root);
  if (rootMetadata.isSymbolicLink()) throw new Error("workspace root cannot be a symbolic link");
  if (!rootMetadata.isDirectory()) throw new Error("workspace root must be a directory");
  const path = childPath(root, name);
  try {
    await lstat(path);
    throw new ControllerWorktreeExistsError(path, name);
  } catch (error) {
    if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error;
  }
  await mkdir(path, { mode: 0o700 });
  const marker = controllerWorktreeMarker({
    workspaceRoot: root,
    checkoutName: name,
    headSha: input.headSha,
    baseSha: input.baseSha,
  });
  const metadataPath = join(path, ".git");
  await mkdir(metadataPath, { mode: 0o700 });
  await writeFile(join(metadataPath, controllerWorktreeMarkerName), marker.text, {
    encoding: "utf8",
    mode: 0o600,
    flag: "wx",
  });
  const host = input.credential.host ?? "github.com";
  if (!/^[A-Za-z0-9.-]+(?::[0-9]+)?$/.test(host)) throw new TypeError("GitHub host is invalid");
  const auth = Buffer.from(`x-access-token:${input.credential.token}`).toString("base64");
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: `http.https://${host}/.extraheader`,
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${auth}`,
  };
  // Every command runs from the checkout under its custody; a cache command
  // selects the bare cache with GIT_DIR, so its arguments keep their shape.
  const runGit = async (gitDir: string | undefined, args: string[]): Promise<string> => {
    const result = await input.runner({
      command: "git",
      args,
      cwd: path,
      env: gitDir === undefined ? env : { ...env, GIT_DIR: gitDir },
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    });
    if (result.exitCode !== 0) {
      const tail = gitErrorTail(result.stderr, [input.credential.token, auth]);
      throw new ControllerWorktreeGitError(
        args[0]!,
        `git ${args[0]} failed (exit ${result.exitCode})${tail.length === 0 ? "" : `: ${tail}`}`,
      );
    }
    return result.stdout.trim();
  };
  const git = (...args: string[]): Promise<string> => runGit(undefined, args);
  const url = `https://${host}/${input.repository.owner}/${input.repository.name}.git`;
  let mergeBaseSha: string | undefined;
  try {
    await git("init", "--quiet");
    await git("remote", "add", "origin", url);
    let cached = false;
    try {
      await populateFromRepositoryCache({
        workspaceRoot: root,
        host,
        repository: input.repository,
        url,
        pullRequestNumber: input.pullRequestNumber,
        headSha: input.headSha,
        baseSha: input.baseSha,
        checkoutGitDir: metadataPath,
        git: (gitDir, ...args) => runGit(gitDir, args),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
        ...(input.repositoryCachePackLimit === undefined ? {} : { packLimit: input.repositoryCachePackLimit }),
        ...(observation === undefined ? {} : { observation }),
      });
      cached = true;
    } catch (error) {
      // A held cache is not a broken cache. Preserve both the writer's own
      // failure and the distinct hold seen by its waiters.
      if (isReviewObjectDrainUnresolved(error) || isRepositoryCacheHeld(error)) throw error;
      input.signal?.throwIfAborted();
      // A busy lock is a bypass; a broken cache already reported kept/pinned/discarded.
      if (error instanceof NativeFileLockUnavailableError) observeSourceEvent(observation, "bypass_busy");
      new StructuredLogger().warn("repository object cache failed; fetching the review checkout directly", {
        repository: `${input.repository.owner}/${input.repository.name}`,
        pullRequestNumber: input.pullRequestNumber,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    // Without an observation this is exactly `git("fetch", ...)`.
    const fetchCommand = (refspec: string): Promise<string> =>
      observeSourcePhase(
        observation,
        "fetch",
        () => observeFetchedObjects(observation, metadataPath, () => git("fetch", "--no-tags", "origin", refspec)),
        input.signal,
      );
    const fetchWithFallback = async (refspec: string, fallback: string): Promise<void> => {
      try {
        await fetchCommand(refspec);
      } catch (error) {
        if (isReviewObjectDrainUnresolved(error)) throw error;
        input.signal?.throwIfAborted();
        observeSourceEvent(observation, "fetch_ref_fallback");
        await fetchCommand(fallback).catch((fallbackError: unknown) => {
          observeSourceEvent(observation, "fetch_failed");
          throw fallbackError;
        });
      }
    };
    const fetchDirectly = async (): Promise<void> => {
      await fetchWithFallback(input.headSha, `refs/pull/${input.pullRequestNumber}/head`);
      await fetchWithFallback(input.baseSha, "HEAD");
    };
    const verifyCommits = async (fromCache: boolean): Promise<void> => {
      if (
        (await git("rev-parse", "--verify", "--end-of-options", `${input.headSha}^{commit}`)).toLowerCase() !==
        input.headSha.toLowerCase()
      )
        throw new Error("fetched head does not match requested exact head");
      if (
        (await git("rev-parse", "--verify", "--end-of-options", `${input.baseSha}^{commit}`)).toLowerCase() !==
        input.baseSha.toLowerCase()
      )
        throw new Error("fetched base does not match requested exact base");
      const mergeBase = await git("merge-base", "--", input.baseSha, input.headSha);
      if (!/^[0-9a-f]{40,64}$/i.test(mergeBase)) throw new Error("cannot establish merge base for exact commits");
      const verifiedMergeBase = (
        await git("rev-parse", "--verify", "--end-of-options", `${mergeBase}^{commit}`)
      ).toLowerCase();
      if (verifiedMergeBase !== mergeBase.toLowerCase()) throw new Error("merge base is not a commit");
      // A cache can hold these commits yet miss a tree or blob they reach (a
      // base-only file would only fail the later exact-commit diff). Check the
      // three trees, not their history; rev-list fails on any missing object.
      if (fromCache)
        await git("rev-list", "--objects", "--no-walk", "--quiet", input.baseSha, verifiedMergeBase, input.headSha);
      mergeBaseSha = verifiedMergeBase;
    };
    const verifyAndCheckOut = async (fromCache: boolean): Promise<void> => {
      await observeSourcePhase(observation, "verify", () => verifyCommits(fromCache), input.signal);
      await observeSourcePhase(
        observation,
        "checkout",
        () => git("checkout", "--detach", "--force", input.headSha),
        input.signal,
      );
      if (
        (await git("rev-parse", "--verify", "--end-of-options", "HEAD^{commit}")).toLowerCase() !==
        input.headSha.toLowerCase()
      )
        throw new Error("checked out head does not match requested exact head");
    };
    if (!cached) await fetchDirectly();
    try {
      await verifyAndCheckOut(cached);
    } catch (error) {
      if (!cached || isReviewObjectDrainUnresolved(error)) throw error;
      input.signal?.throwIfAborted();
      observeSourceEvent(observation, "bypass_corrupt");
      // The cache had the exact commits but not every object they reach. Its
      // objects are dropped from the checkout, which is fetched directly, and
      // the next review rebuilds the cache.
      new StructuredLogger().warn("cached objects failed the review checkout; discarding the repository cache", {
        repository: `${input.repository.owner}/${input.repository.name}`,
        pullRequestNumber: input.pullRequestNumber,
        error: error instanceof Error ? error.message : String(error),
      });
      await discardRepositoryCache({
        workspaceRoot: root,
        host,
        repository: input.repository,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
        ...(observation === undefined ? {} : { observation }),
      }).catch((discardError: unknown) => {
        if (isRepositoryCacheHeld(discardError) || isReviewObjectDrainUnresolved(discardError)) throw discardError;
      });
      input.signal?.throwIfAborted();
      await rm(join(metadataPath, "objects"), { recursive: true, force: true });
      await mkdir(join(metadataPath, "objects", "pack"), { recursive: true });
      await fetchDirectly();
      await verifyAndCheckOut(false);
    }
    await git("remote", "set-url", "--push", "origin", "disabled://parang-read-only");
    await git("config", "remote.origin.receivepack", "false");
    if (mergeBaseSha === undefined) throw new Error("merge base was not verified");
    return { path, mergeBaseSha };
  } catch (error) {
    // The caller owns durable custody. Leaving a partial marked directory is
    // safer than bypassing that authority during a failed materialization.
    throw error;
  }
}
