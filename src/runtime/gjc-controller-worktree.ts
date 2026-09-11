import type { Stats } from "node:fs";
import { chmod, lstat, mkdir, readdir, rename, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join, resolve, sep } from "node:path";
import type { CommandRunner, GitHubUserCredential } from "../github-user/types.js";

export interface ControllerWorktreeLease {
  readonly path: string;
  cleanup(): Promise<void>;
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

/**
 * Restores only directory permissions needed for unlinking descendants. Every
 * path is lstat'ed, so cleanup never follows a checkout-provided symlink.
 */
async function makeRemovable(path: string, root = true): Promise<void> {
  const stat = await lstat(path);
  // Only the lease root may not be a link: reaching it would redirect cleanup
  // outside the configured workspace. Descendant links are removed by rm.
  if (stat.isSymbolicLink()) {
    if (root) throw new Error("controller worktree cleanup root is a symbolic link");
    return;
  }
  if (!stat.isDirectory()) return;
  for (const entry of await readdir(path, { withFileTypes: true })) {
    await makeRemovable(join(path, entry.name), false);
  }
  await chmod(path, 0o700);
}

/**
 * Reclaims an abandoned controller worktree only after structural and
 * containment checks. Rename into a private quarantine first so concurrent
 * reapers cannot both remove the same directory or race an owner using it.
 */
export async function reclaimControllerWorktree(input: {
  readonly workspaceRoot: string;
  readonly name: string;
}): Promise<"removed" | "gone" | "refused"> {
  const root = normalizedRoot(input.workspaceRoot);
  if (parseControllerWorktreeName(input.name) === undefined) return "refused";
  let rootStat: Stats;
  try {
    rootStat = await lstat(root);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return "gone";
    throw error;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return "refused";
  const path = childPath(root, input.name);
  let candidate: Stats;
  try {
    candidate = await lstat(path);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return "gone";
    throw error;
  }
  if (candidate.isSymbolicLink() || !candidate.isDirectory()) return "refused";
  let gitEntry: Stats;
  try {
    gitEntry = await lstat(join(path, ".git"));
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      // Another reaper may have renamed the validated directory after lstat.
      // A still-present non-worktree is refused; a removed directory is gone.
      try {
        await lstat(path);
      } catch (missing) {
        if (missing instanceof Error && "code" in missing && missing.code === "ENOENT") return "gone";
        throw missing;
      }
      return "refused";
    }
    throw error;
  }
  if (!gitEntry.isDirectory() && !gitEntry.isFile()) return "refused";
  const quarantine = childPath(root, `.reaping-${input.name}-${randomUUID()}`);
  try {
    await rename(path, quarantine);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return "gone";
    throw error;
  }
  await makeRemovable(quarantine, true);
  await rm(quarantine, { recursive: true, force: true, maxRetries: 3 });
  return "removed";
}

/** Finishes removal of a previously quarantined controller worktree. */
export async function finishControllerWorktreeReclaim(workspaceRoot: string, name: string): Promise<boolean> {
  const root = normalizedRoot(workspaceRoot);
  const path = childPath(root, name);
  let metadata: Stats;
  try {
    metadata = await lstat(path);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
  if (metadata.isSymbolicLink() || !metadata.isDirectory()) return false;
  await makeRemovable(path, true);
  await rm(path, { recursive: true, force: true, maxRetries: 3 });
  return true;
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
  let active = true;
  const cleanup = async (): Promise<void> => {
    if (!active) return;
    await makeRemovable(path, true);
    await rm(path, { recursive: true, force: true, maxRetries: 3 });
    active = false;
  };
  try {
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
    return { path, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
