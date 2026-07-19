import { chmod, lstat, readdir } from "node:fs/promises";
import { join } from "node:path";

export interface GitCommand {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

export interface GitCommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type GitCommandRunner = (command: GitCommand) => Promise<GitCommandResult>;

export async function runBunGit(command: GitCommand): Promise<GitCommandResult> {
  const process = Bun.spawn([command.command, ...command.args], {
    ...(command.cwd === undefined ? {} : { cwd: command.cwd }),
    ...(command.env === undefined ? {} : { env: command.env }),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(process.stdout).text(),
    new Response(process.stderr).text(),
    process.exited,
  ]);
  return { exitCode, stdout, stderr };
}

export async function runGitOrThrow(
  runner: GitCommandRunner,
  args: readonly string[],
  cwd: string,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<string> {
  const command: GitCommand = env === undefined
    ? { command: "git", args, cwd }
    : { command: "git", args, cwd, env };
  const result = await runner(command);
  if (result.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr.trim() || result.stdout.trim() || `exit ${result.exitCode}`}`);
  }
  return result.stdout;
}

async function makeReadonly(path: string): Promise<void> {
  const metadata = await lstat(path);
  if (metadata.isSymbolicLink()) throw new Error("Workspace contains a symbolic link and cannot be locked safely");
  if (!metadata.isDirectory()) {
    await chmod(path, 0o444);
    return;
  }
  const entries = await readdir(path, { withFileTypes: true });
  await Promise.all(entries.map(async (entry) => {
    const child = join(path, entry.name);
    const childMetadata = await lstat(child);
    if (childMetadata.isSymbolicLink()) throw new Error("Workspace contains a symbolic link and cannot be locked safely");
    await makeReadonly(child);
  }));
  await chmod(path, 0o555);
}

/** Prevents ordinary Git pushes and removes write permission from the complete checkout. */
export async function lockWorkspaceReadOnly(workspacePath: string, runner: GitCommandRunner = runBunGit): Promise<void> {
  await runGitOrThrow(runner, ["remote", "set-url", "--push", "origin", "disabled://parang-read-only"], workspacePath);
  await runGitOrThrow(runner, ["config", "remote.origin.receivepack", "false"], workspacePath);
  await makeReadonly(workspacePath);
}
