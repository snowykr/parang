import { expect, test } from "bun:test";
import { access, lstat, mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ControllerWorktreeExistsError, createControllerWorktree, reclaimControllerWorktree } from "../src/runtime/gjc-controller-worktree.js";
import { materializeExactHeadSnapshot } from "../src/runtime/gjc-exact-head-snapshot.js";
import type { CommandRunner } from "../src/github-user/types.js";

async function command(command: string, args: readonly string[], cwd?: string, env?: Readonly<Record<string, string | undefined>>) {
  const child = Bun.spawn([command, ...args], { ...(cwd === undefined ? {} : { cwd }), env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (exitCode !== 0) throw new Error(`${command} ${args.join(" ")} failed: ${stderr}`);
  return stdout.trim();
}

test("concrete worktree uses exact local commits and cleanup restores readonly directories safely", async () => {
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
      const args = request.command === "git" && request.args[0] === "remote" && request.args[1] === "add"
        ? [...request.args.slice(0, 3), remote]
        : request.args;
      const child = Bun.spawn([request.command, ...args], { ...(request.cwd === undefined ? {} : { cwd: request.cwd }), env: { ...process.env, ...request.env }, stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      return { exitCode, stdout, stderr };
    };
    const workspace = join(root, "workspaces");
    const lease = await createControllerWorktree({ workspaceRoot: workspace, repository: { owner: "acme", name: "widget" }, pullRequestNumber: 7, generation: 1, headSha: head, baseSha: base, runner, credential: { kind: "github_user", token: "test" } });
    expect(await command("git", ["rev-parse", "HEAD"], lease.path)).toBe(head);
    expect(await command("git", ["merge-base", base, head], lease.path)).not.toBe(base);
    const snapshot = await materializeExactHeadSnapshot({
      workspacePath: lease.path, runner, repository: { owner: "acme", name: "widget" }, pullRequestNumber: 7,
      headSha: head, baseSha: base, reviewPolicyId: "d".repeat(64), reviewConfigId: "e".repeat(64), generation: "1",
      checks: { passed: true }, protection: { state: "OPEN" },
    });
    expect(snapshot.baseSha).toBe(base);
    expect(snapshot.headSha).toBe(head);
    expect(snapshot.manifest).toEqual([{ status: "M", oldPath: "review.txt", newPath: "review.txt" }]);
    expect(new TextDecoder().decode(snapshot.diff)).not.toContain("base-only.txt");
    await expect(access(join(lease.path, "review.txt"), 2)).rejects.toThrow();
    expect((await lstat(join(lease.path, "review-link"))).isSymbolicLink()).toBe(true);
    expect((await lstat(join(lease.path, "escape-link"))).isSymbolicLink()).toBe(true);
    await lease.cleanup();
    await expect(lstat(lease.path)).rejects.toThrow();
    expect(await Bun.file(join(root, "outside")).text()).toBe("must remain\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("existing controller worktree reports a typed collision and reclaim is evidence-safe", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-worktree-recovery-"));
  try {
    const workspace = join(root, "workspaces");
    await mkdir(join(workspace, "acme-widget-pr7-g1", ".git"), { recursive: true });
    const runner: CommandRunner = async () => ({ exitCode: 1, stdout: "", stderr: "unused" });
    let collision: unknown;
    try {
      await createControllerWorktree({ workspaceRoot: workspace, repository: { owner: "acme", name: "widget" }, pullRequestNumber: 7, generation: 1, headSha: "a".repeat(40), baseSha: "b".repeat(40), runner, credential: { kind: "github_user", token: "test" } });
    } catch (error) {
      collision = error;
    }
    expect(collision instanceof ControllerWorktreeExistsError && collision.path.endsWith("acme-widget-pr7-g1") && collision.name === "acme-widget-pr7-g1").toBeTrue();
    await expect(reclaimControllerWorktree({ workspaceRoot: workspace, name: "acme-widget-pr7-g1" })).resolves.toBe("removed");
    await expect(lstat(join(workspace, "acme-widget-pr7-g1"))).rejects.toThrow();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("controller worktree reclaim refuses links and non-worktree directories and serializes races", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-worktree-reclaim-"));
  try {
    const workspace = join(root, "workspaces");
    await mkdir(workspace, { recursive: true });
    await mkdir(join(root, "outside"));
    await symlink(join(root, "outside"), join(workspace, "acme-widget-pr7-g1"));
    expect(await reclaimControllerWorktree({ workspaceRoot: workspace, name: "acme-widget-pr7-g1" })).toBe("refused");
    await rm(join(workspace, "acme-widget-pr7-g1"));
    await mkdir(join(workspace, "acme-widget-pr7-g1"));
    expect(await reclaimControllerWorktree({ workspaceRoot: workspace, name: "acme-widget-pr7-g1" })).toBe("refused");
    await mkdir(join(workspace, "acme-widget-pr7-g2", ".git"), { recursive: true });
    const outcomes = await Promise.all([
      reclaimControllerWorktree({ workspaceRoot: workspace, name: "acme-widget-pr7-g2" }),
      reclaimControllerWorktree({ workspaceRoot: workspace, name: "acme-widget-pr7-g2" }),
    ]);
    expect(outcomes.filter((outcome) => outcome === "removed")).toHaveLength(1);
    expect(outcomes.filter((outcome) => outcome === "gone")).toHaveLength(1);
    expect(await lstat(join(root, "outside"))).toBeDefined();
  } finally { await rm(root, { recursive: true, force: true }); }
});

