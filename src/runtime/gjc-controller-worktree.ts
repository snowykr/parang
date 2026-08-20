import { chmod, lstat, mkdir, readdir, rm } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import type { CommandRunner, GitHubUserCredential } from "../github-user/types.js";

export interface ControllerWorktreeLease {
  readonly path: string;
  cleanup(): Promise<void>;
}

function childPath(root: string, name: string): string {
  const path = resolve(root, name);
  if (!path.startsWith(`${root}${sep}`)) throw new TypeError("controller worktree escapes its configured root");
  return path;
}

async function makeReadonly(path: string, root = true): Promise<void> {
  const stat = await lstat(path);
  // A checkout may legitimately contain links. lstat makes them terminal
  // entries, so neither their target nor its permissions are touched.
  if (stat.isSymbolicLink()) {
    if (root) throw new Error("controller worktree root cannot be a symbolic link");
    return;
  }
  if (!stat.isDirectory()) { await chmod(path, 0o444); return; }
  await Promise.all((await readdir(path, { withFileTypes: true })).map((entry) => makeReadonly(join(path, entry.name), false)));
  await chmod(path, 0o555);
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

/** Creates one isolated, immutable checkout for a single repo/PR/generation. */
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
  const root = resolve(input.workspaceRoot);
  if (root !== input.workspaceRoot || !root.startsWith(sep)) throw new TypeError("workspace root must be an absolute normalized path");
  if (!Number.isSafeInteger(input.pullRequestNumber) || input.pullRequestNumber <= 0 || !Number.isSafeInteger(input.generation) || input.generation <= 0) throw new TypeError("controller worktree requires positive PR and generation");
  if (!/^[0-9a-f]{40,64}$/i.test(input.headSha) || !/^[0-9a-f]{40,64}$/i.test(input.baseSha)) throw new TypeError("controller worktree requires full commit SHAs");
  if (input.credential.kind !== "github_user" || input.credential.token.length === 0) throw new TypeError("controller worktree requires a GitHub user credential");
  const name = `${input.repository.owner}-${input.repository.name}-pr${input.pullRequestNumber}-g${input.generation}`;
  if (!/^[A-Za-z0-9._-]{1,200}$/.test(name)) throw new TypeError("controller worktree name is unsafe");
  await mkdir(root, { recursive: true, mode: 0o700 });
  if ((await lstat(root)).isSymbolicLink()) throw new Error("workspace root cannot be a symbolic link");
  const path = childPath(root, name);
  try { await lstat(path); throw new Error("controller worktree already exists"); } catch (error) { if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") throw error; }
  await mkdir(path, { mode: 0o700 });
  const host = input.credential.host ?? "github.com";
  if (!/^[A-Za-z0-9.-]+(?::[0-9]+)?$/.test(host)) throw new TypeError("GitHub host is invalid");
  const auth = Buffer.from(`x-access-token:${input.credential.token}`).toString("base64");
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `http.https://${host}/.extraheader`, GIT_CONFIG_VALUE_0: `Authorization: Basic ${auth}` };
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
    if ((await git("rev-parse", "--verify", "--end-of-options", `${input.headSha}^{commit}`)).toLowerCase() !== input.headSha.toLowerCase()) throw new Error("fetched head does not match requested exact head");
    if ((await git("rev-parse", "--verify", "--end-of-options", `${input.baseSha}^{commit}`)).toLowerCase() !== input.baseSha.toLowerCase()) throw new Error("fetched base does not match requested exact base");
    const mergeBase = await git("merge-base", "--", input.baseSha, input.headSha);
    if (!/^[0-9a-f]{40,64}$/i.test(mergeBase)) throw new Error("cannot establish merge base for exact commits");
    if ((await git("rev-parse", "--verify", "--end-of-options", `${mergeBase}^{commit}`)).toLowerCase() !== mergeBase.toLowerCase()) throw new Error("merge base is not a commit");
    await git("checkout", "--detach", "--force", input.headSha);
    if ((await git("rev-parse", "--verify", "--end-of-options", "HEAD^{commit}")).toLowerCase() !== input.headSha.toLowerCase()) throw new Error("checked out head does not match requested exact head");
    await git("remote", "set-url", "--push", "origin", "disabled://parang-read-only");
    await git("config", "remote.origin.receivepack", "false");
    await makeReadonly(path);
    return { path, cleanup };
  } catch (error) { await cleanup(); throw error; }
}
