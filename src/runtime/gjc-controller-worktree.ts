import type { Stats } from "node:fs";
import { execFile } from "node:child_process";
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { canonicalizeJson, sha256Hex } from "../contracts/canonical.js";
import type { CommandRunner, GitHubUserCredential } from "../github-user/types.js";
import type { AuthorizedControllerWorktreeReclaim } from "../storage/controller-worktree-custody.js";

export interface ControllerWorktreeLease {
  readonly path: string;
}

/** Immutable local-only locator for a checkout retained or recreated by the host. */
export type ExactHeadCheckoutDescriptorV1 = Readonly<{
  readonly schemaVersion: 1;
  readonly workspaceRoot: string;
  readonly checkoutName: string;
  readonly headSha: string;
  readonly baseSha: string;
  readonly mergeBase: string;
  readonly snapshotDigest: string;
}>;

export type ExactHeadCheckoutPreflightResult =
  | Readonly<{ readonly ok: true; readonly descriptor: ExactHeadCheckoutDescriptorV1; readonly path: string }>
  | Readonly<{
      readonly ok: false;
      readonly code: "invalid_descriptor" | "workspace_unavailable" | "checkout_unavailable" | "unsafe_checkout";
    }>;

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
  readonly generation: number;
}

const controllerWorktreeQuarantinePattern =
  /^\.reaping-.+-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const controllerWorktreeMarkerName = ".parang-custody-v1";
const execGit = promisify(execFile);

export function controllerWorktreeMarker(input: {
  readonly workspaceRoot: string;
  readonly checkoutName: string;
  readonly headSha: string;
  readonly baseSha: string;
}): { readonly text: string; readonly digest: string } {
  const text = `${canonicalizeJson({ schemaVersion: 1, workspaceRoot: input.workspaceRoot, checkoutName: input.checkoutName, headSha: input.headSha.toLowerCase(), baseSha: input.baseSha.toLowerCase() })}\n`;
  return { text, digest: sha256Hex(text.slice(0, -1)) };
}

export async function hasExpectedControllerWorktreeMarker(input: {
  readonly path: string;
  readonly markerText: string;
  readonly markerDigest: string;
}): Promise<boolean> {
  const marker = join(input.path, controllerWorktreeMarkerName);
  const stat = await lstat(marker).catch(() => undefined);
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) return false;
  const text = await readFile(marker, "utf8").catch(() => undefined);
  return text === input.markerText && sha256Hex(input.markerText.slice(0, -1)) === input.markerDigest;
}

/** Only an exact-head checkout with no tracked, untracked, ignored, or local-history bytes is disposable. */
async function isCleanControllerWorktree(path: string, headSha: string, baseSha: string): Promise<boolean> {
  const gitEntry = await lstat(join(path, ".git")).catch(() => undefined);
  // A .git file could direct Git outside this checkout; this creator uses an in-place directory.
  if (!gitEntry?.isDirectory() || gitEntry.isSymbolicLink()) return false;
  const args = [
    "--no-optional-locks",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "core.untrackedCache=false",
  ];
  const env = {
    PATH: process.env.PATH,
    HOME: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
  };
  const run = async (...command: string[]): Promise<string> =>
    (
      await execGit("/usr/bin/git", [...args, ...command], {
        cwd: path,
        env,
        timeout: command[0] === "fsck" ? 30000 : 5000,
        maxBuffer: 1024 * 1024,
      })
    ).stdout;
  try {
    const [topLevel, head, status, trackedFlags, stagedFiles, refs, unreachable] = await Promise.all([
      run("rev-parse", "--show-toplevel"),
      run("rev-parse", "--verify", "HEAD^{commit}"),
      run(
        "status",
        "--porcelain=v1",
        "-z",
        "--untracked-files=all",
        "--ignored=matching",
        "--ignore-submodules=none",
        "--",
        ".",
        `:(exclude,top)${controllerWorktreeMarkerName}`,
      ),
      run("ls-files", "-v", "-z"),
      run("ls-files", "--stage", "-z"),
      run("for-each-ref", "--format=%(refname)"),
      // Ignore reflogs so a reset detached commit is not mistaken for fetched
      // history. Both fetched commits (and their ancestors) are permitted roots.
      run("fsck", "--connectivity-only", "--unreachable", "--no-reflogs", "--no-progress", "HEAD", baseSha),
    ]);
    // Git status deliberately trusts assume-unchanged and skip-worktree bits.
    const hiddenTrackedChanges = trackedFlags
      .split("\0")
      .some((entry) => entry && (/^[a-z]/.test(entry) || entry[0] === "S"));
    // An initialized gitlink can hide ignored/untracked bytes even when status
    // reports nothing. A host-created checkout does not initialize submodules.
    for (const entry of stagedFiles.split("\0")) {
      if (!entry.startsWith("160000 ")) continue;
      const match = /^160000 [0-9a-f]{40,64} [0-3]\t(.+)$/s.exec(entry);
      if (!match) return false;
      const submodulePath = resolve(path, match[1]!);
      if (!submodulePath.startsWith(`${path}${sep}`)) return false;
      const stat = await lstat(submodulePath).catch((error: unknown) => {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
        throw error;
      });
      if (stat === undefined) continue;
      if (!stat.isDirectory() || stat.isSymbolicLink() || (await readdir(submodulePath)).length !== 0) return false;
    }
    return (
      topLevel.trimEnd() === path &&
      head.trimEnd().toLowerCase() === headSha.toLowerCase() &&
      status.length === 0 &&
      !hiddenTrackedChanges &&
      refs.length === 0 &&
      unreachable.length === 0
    );
  } catch {
    return false;
  }
}

export function isControllerWorktreeQuarantineName(name: string): boolean {
  return controllerWorktreeQuarantinePattern.test(name);
}

/** Strictly parses the controller worktree naming contract. */
export function parseControllerWorktreeName(name: string): ParsedControllerWorktreeName | undefined {
  if (!/^[A-Za-z0-9._-]{1,200}$/.test(name)) return undefined;
  const match = /^(.+)-pr([1-9][0-9]*)-g([1-9][0-9]*)$/.exec(name);
  if (!match) return undefined;
  const prefix = match[1]!;
  const separator = prefix.indexOf("-");
  if (separator <= 0 || separator === prefix.length - 1) return undefined;
  const pullRequestNumber = Number(match[2]!);
  const generation = Number(match[3]!);
  if (!Number.isSafeInteger(pullRequestNumber) || !Number.isSafeInteger(generation)) return undefined;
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

/** Creates a descriptor without consulting refs or any remote state. */
export function createExactHeadCheckoutDescriptorV1(
  input: Omit<ExactHeadCheckoutDescriptorV1, "schemaVersion">,
): ExactHeadCheckoutDescriptorV1 {
  if (
    !input ||
    typeof input.workspaceRoot !== "string" ||
    typeof input.checkoutName !== "string" ||
    typeof input.headSha !== "string" ||
    typeof input.baseSha !== "string" ||
    typeof input.mergeBase !== "string" ||
    typeof input.snapshotDigest !== "string"
  )
    throw new TypeError("exact-head checkout descriptor is invalid");
  const workspaceRoot = normalizedRoot(input.workspaceRoot);
  if (
    parseControllerWorktreeName(input.checkoutName) === undefined ||
    !/^[0-9a-f]{40,64}$/i.test(input.headSha) ||
    !/^[0-9a-f]{40,64}$/i.test(input.baseSha) ||
    !/^[0-9a-f]{40,64}$/i.test(input.mergeBase) ||
    !/^[0-9a-f]{64}$/.test(input.snapshotDigest)
  )
    throw new TypeError("exact-head checkout descriptor is invalid");
  childPath(workspaceRoot, input.checkoutName);
  return Object.freeze({
    schemaVersion: 1,
    workspaceRoot,
    checkoutName: input.checkoutName,
    headSha: input.headSha.toLowerCase(),
    baseSha: input.baseSha.toLowerCase(),
    mergeBase: input.mergeBase.toLowerCase(),
    snapshotDigest: input.snapshotDigest,
  });
}

/** Fail-closed filesystem preflight. It never resolves or follows checkout-controlled links. */
export async function preflightExactHeadCheckoutV1(value: unknown): Promise<ExactHeadCheckoutPreflightResult> {
  let descriptor: ExactHeadCheckoutDescriptorV1;
  try {
    descriptor = createExactHeadCheckoutDescriptorV1(value as Omit<ExactHeadCheckoutDescriptorV1, "schemaVersion">);
  } catch {
    return Object.freeze({ ok: false, code: "invalid_descriptor" });
  }
  let root: Stats;
  try {
    root = await lstat(descriptor.workspaceRoot);
  } catch {
    return Object.freeze({ ok: false, code: "workspace_unavailable" });
  }
  if (root.isSymbolicLink() || !root.isDirectory()) return Object.freeze({ ok: false, code: "unsafe_checkout" });
  const path = childPath(descriptor.workspaceRoot, descriptor.checkoutName);
  let checkout: Stats;
  try {
    checkout = await lstat(path);
  } catch {
    return Object.freeze({ ok: false, code: "checkout_unavailable" });
  }
  if (checkout.isSymbolicLink() || !checkout.isDirectory())
    return Object.freeze({ ok: false, code: "unsafe_checkout" });
  try {
    const metadata = await lstat(join(path, ".git"));
    if (metadata.isSymbolicLink() || (!metadata.isDirectory() && !metadata.isFile()))
      return Object.freeze({ ok: false, code: "unsafe_checkout" });
  } catch {
    return Object.freeze({ ok: false, code: "unsafe_checkout" });
  }
  return Object.freeze({ ok: true, descriptor, path });
}

/** Removes only the exact quarantine path returned by durable custody authorization. */
export async function reclaimAuthorizedControllerWorktree(
  input: AuthorizedControllerWorktreeReclaim,
): Promise<"removed" | "gone" | "refused"> {
  const root = normalizedRoot(input.workspaceRoot);
  if (
    parseControllerWorktreeName(input.checkoutName) === undefined ||
    !isControllerWorktreeQuarantineName(input.quarantineName) ||
    !input.quarantineName.startsWith(`.reaping-${input.checkoutName}-`) ||
    !/^[0-9a-f]{40,64}$/i.test(input.headSha) ||
    !/^[0-9a-f]{40,64}$/i.test(input.baseSha) ||
    !/^[0-9a-f]{64}$/.test(input.markerDigest)
  )
    return "refused";
  const marker = controllerWorktreeMarker(input);
  if (marker.digest !== input.markerDigest) return "refused";
  let rootStat: Stats;
  try {
    rootStat = await lstat(root);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return "gone";
    throw error;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return "refused";
  const source = childPath(root, input.checkoutName);
  const quarantine = childPath(root, input.quarantineName);
  const sourceStat = await lstat(source).catch((error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  });
  const quarantineStat = await lstat(quarantine).catch((error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  });
  if (sourceStat !== undefined && quarantineStat !== undefined) return "refused";
  if (sourceStat !== undefined) {
    if (sourceStat.isSymbolicLink() || !sourceStat.isDirectory()) return "refused";
    if (
      !(await hasExpectedControllerWorktreeMarker({
        path: source,
        markerText: marker.text,
        markerDigest: marker.digest,
      }))
    )
      return "refused";
    if (!(await isCleanControllerWorktree(source, input.headSha, input.baseSha))) return "refused";
    try {
      await rename(source, quarantine);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return "gone";
      throw error;
    }
  }
  const candidate = await lstat(quarantine).catch((error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  });
  if (candidate === undefined) return "gone";
  if (candidate.isSymbolicLink() || !candidate.isDirectory()) return "refused";
  if (
    !(await hasExpectedControllerWorktreeMarker({
      path: quarantine,
      markerText: marker.text,
      markerDigest: marker.digest,
    }))
  )
    return "refused";
  if (!(await isCleanControllerWorktree(quarantine, input.headSha, input.baseSha))) return "refused";
  // rm unlinks descendant symlinks rather than traversing them; chmod after
  // validation would introduce a symlink race, so never alter permissions here.
  await rm(quarantine, { recursive: true, force: true, maxRetries: 3 });
  return "removed";
}

/** Creates one writable exact-head review checkout for a single repo/PR/generation. */
export async function createControllerWorktree(input: {
  readonly workspaceRoot: string;
  readonly repository: Readonly<{ readonly owner: string; readonly name: string }>;
  readonly pullRequestNumber: number;
  readonly generation: number;
  readonly headSha: string;
  readonly baseSha: string;
  readonly runner: CommandRunner;
  readonly credential: GitHubUserCredential;
}): Promise<ControllerWorktreeLease> {
  const root = normalizedRoot(input.workspaceRoot);
  if (
    !Number.isSafeInteger(input.pullRequestNumber) ||
    input.pullRequestNumber <= 0 ||
    !Number.isSafeInteger(input.generation) ||
    input.generation <= 0
  )
    throw new TypeError("controller worktree requires positive PR and generation");
  if (!/^[0-9a-f]{40,64}$/i.test(input.headSha) || !/^[0-9a-f]{40,64}$/i.test(input.baseSha))
    throw new TypeError("controller worktree requires full commit SHAs");
  if (input.credential.kind !== "github_user" || input.credential.token.length === 0)
    throw new TypeError("controller worktree requires a GitHub user credential");
  const name = `${input.repository.owner}-${input.repository.name}-pr${input.pullRequestNumber}-g${input.generation}`;
  if (!/^[A-Za-z0-9._-]{1,200}$/.test(name)) throw new TypeError("controller worktree name is unsafe");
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
  await writeFile(join(path, controllerWorktreeMarkerName), marker.text, { encoding: "utf8", mode: 0o600, flag: "wx" });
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
  const git = async (...args: string[]): Promise<string> => {
    const result = await input.runner({ command: "git", args, cwd: path, env });
    if (result.exitCode !== 0) throw new Error(`git ${args[0]} failed`);
    return result.stdout.trim();
  };
  await git("init", "--quiet");
  await git("remote", "add", "origin", `https://${host}/${input.repository.owner}/${input.repository.name}.git`);
  try {
    await git("fetch", "--no-tags", "origin", input.headSha);
  } catch {
    await git("fetch", "--no-tags", "origin", `refs/pull/${input.pullRequestNumber}/head`);
  }
  try {
    await git("fetch", "--no-tags", "origin", input.baseSha);
  } catch {
    await git("fetch", "--no-tags", "origin", "HEAD");
  }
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
  if (
    (await git("rev-parse", "--verify", "--end-of-options", `${mergeBase}^{commit}`)).toLowerCase() !==
    mergeBase.toLowerCase()
  )
    throw new Error("merge base is not a commit");
  await git("checkout", "--detach", "--force", input.headSha);
  if (
    (await git("rev-parse", "--verify", "--end-of-options", "HEAD^{commit}")).toLowerCase() !==
    input.headSha.toLowerCase()
  )
    throw new Error("checked out head does not match requested exact head");
  await git("remote", "set-url", "--push", "origin", "disabled://parang-read-only");
  await git("config", "remote.origin.receivepack", "false");
  return { path };
}
