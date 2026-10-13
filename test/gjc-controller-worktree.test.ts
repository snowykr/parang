import { expect, test } from "bun:test";
import { access, lstat, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandRunner } from "../src/github-user/types.js";
import {
  ControllerWorktreeExistsError,
  controllerWorktreeMarker,
  createControllerWorktree,
  reclaimAuthorizedControllerWorktree,
} from "../src/runtime/gjc-controller-worktree.js";

async function command(
  command: string,
  args: readonly string[],
  cwd?: string,
  env?: Readonly<Record<string, string | undefined>>,
) {
  const child = Bun.spawn([command, ...args], {
    ...(cwd === undefined ? {} : { cwd }),
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exitCode !== 0) throw new Error(`${command} ${args.join(" ")} failed: ${stderr}`);
  return stdout.trim();
}

test("concrete worktree uses exact local commits and remains writable for GJC", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-worktree-"));
  try {
    const source = join(root, "source");
    const remote = join(root, "remote.git");
    await mkdir(source);
    await command("git", ["init", "--quiet"], source);
    await command("git", ["config", "user.email", "test@example.invalid"], source);
    await command("git", ["config", "user.name", "Test"], source);
    await writeFile(join(source, "review.txt"), "base\n");
    await writeFile(join(root, "outside"), "must remain\n");
    await symlink("review.txt", join(source, "review-link"));
    await symlink("../../../outside", join(source, "escape-link"));
    await command("git", ["add", "."], source);
    await command("git", ["commit", "--quiet", "-m", "base"], source);
    await command("git", ["checkout", "--quiet", "-b", "pr"], source);
    await writeFile(join(source, "review.txt"), "head\n");
    await command("git", ["commit", "--quiet", "-am", "head"], source);
    const head = await command("git", ["rev-parse", "HEAD"], source);
    await command("git", ["checkout", "--quiet", "master"], source);
    await writeFile(join(source, "base-only.txt"), "base advanced after branch creation\n");
    await command("git", ["add", "base-only.txt"], source);
    await command("git", ["commit", "--quiet", "-m", "base advanced"], source);
    const base = await command("git", ["rev-parse", "HEAD"], source);
    await command("git", ["clone", "--bare", "--quiet", source, remote]);

    const runner: CommandRunner = async (request) => {
      const args =
        request.command === "git" && request.args[0] === "remote" && request.args[1] === "add"
          ? [...request.args.slice(0, 3), remote]
          : request.args;
      const child = Bun.spawn([request.command, ...args], {
        ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
        env: { ...process.env, ...request.env },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      return { exitCode, stdout, stderr };
    };
    const workspace = join(root, "workspaces");
    const lease = await createControllerWorktree({
      workspaceRoot: workspace,
      repository: { owner: "acme", name: "widget" },
      pullRequestNumber: 7,
      generation: 1,
      headSha: head,
      baseSha: base,
      runner,
      credential: { kind: "github_user", token: "test" },
    });
    expect(await command("git", ["rev-parse", "HEAD"], lease.path)).toBe(head);
    expect(await command("git", ["merge-base", base, head], lease.path)).not.toBe(base);
    await access(join(lease.path, "review.txt"), 2);
    expect((await lstat(join(lease.path, "review-link"))).isSymbolicLink()).toBe(true);
    expect((await lstat(join(lease.path, "escape-link"))).isSymbolicLink()).toBe(true);
    await expect(lstat(lease.path)).resolves.toMatchObject({});
    expect(await Bun.file(join(root, "outside")).text()).toBe("must remain\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("existing controller worktree reports a typed collision", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-worktree-recovery-"));
  try {
    const workspace = join(root, "workspaces");
    await mkdir(join(workspace, "acme-widget-pr7-g1", ".git"), { recursive: true });
    const runner: CommandRunner = async () => ({ exitCode: 1, stdout: "", stderr: "unused" });
    let collision: unknown;
    try {
      await createControllerWorktree({
        workspaceRoot: workspace,
        repository: { owner: "acme", name: "widget" },
        pullRequestNumber: 7,
        generation: 1,
        headSha: "a".repeat(40),
        baseSha: "b".repeat(40),
        runner,
        credential: { kind: "github_user", token: "test" },
      });
    } catch (error) {
      collision = error;
    }
    expect(
      collision instanceof ControllerWorktreeExistsError &&
        collision.path.endsWith("acme-widget-pr7-g1") &&
        collision.name === "acme-widget-pr7-g1",
    ).toBeTrue();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("authorized reaping requires an exact marker commitment", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-authorized-reclaim-"));
  try {
    const workspace = join(root, "workspaces");
    const name = "acme-widget-pr7-g1";
    const path = join(workspace, name);
    await mkdir(path, { recursive: true });
    const marker = controllerWorktreeMarker({
      workspaceRoot: workspace,
      checkoutName: name,
      headSha: "a".repeat(40),
      baseSha: "b".repeat(40),
    });
    const quarantineName = ".reaping-acme-widget-pr7-g1-123e4567-e89b-12d3-a456-426614174000";
    await writeFile(join(path, ".parang-custody-v1"), marker.text);
    expect(await reclaimAuthorizedControllerWorktree({ workspaceRoot: workspace, name, quarantineName, marker })).toBe(
      "removed",
    );
    await expect(lstat(path)).rejects.toThrow();
    await mkdir(path, { recursive: true });
    await writeFile(join(path, ".parang-custody-v1"), `${marker.text}tampered`);
    expect(await reclaimAuthorizedControllerWorktree({ workspaceRoot: workspace, name, quarantineName, marker })).toBe(
      "refused",
    );
    expect(await lstat(path)).toBeDefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
