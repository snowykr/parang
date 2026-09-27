import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { access, lstat, mkdtemp, mkdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ControllerWorktreeExistsError,
  controllerWorktreeMarker,
  controllerWorktreeMarkerName,
  createControllerWorktree,
  hasExpectedControllerWorktreeMarker,
  reclaimAuthorizedControllerWorktree,
} from "../src/runtime/gjc-controller-worktree.js";
import type { CommandRunner } from "../src/github-user/types.js";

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

async function detachedCheckout(path: string, source: string, headSha: string): Promise<void> {
  await mkdir(path);
  await command("git", ["init", "--quiet"], path);
  await command("git", ["fetch", "--quiet", "--no-tags", source, headSha], path);
  await command("git", ["checkout", "--quiet", "--detach", headSha], path);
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
    const marker = controllerWorktreeMarker({
      workspaceRoot: workspace,
      checkoutName: "acme-widget-pr7-g1",
      headSha: head,
      baseSha: base,
    });
    expect(marker.digest).toBe(createHash("sha256").update(marker.text.trimEnd()).digest("hex"));
    expect(await Bun.file(join(lease.path, controllerWorktreeMarkerName)).text()).toBe(marker.text);
    expect(
      await hasExpectedControllerWorktreeMarker({
        path: lease.path,
        markerText: marker.text,
        markerDigest: marker.digest,
      }),
    ).toBe(true);
    expect(await lstat(lease.path)).toBeDefined();
    expect(await Bun.file(join(root, "outside")).text()).toBe("must remain\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("existing controller worktree reports a typed collision without deleting foreign checkout", async () => {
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
    expect(await lstat(join(workspace, "acme-widget-pr7-g1", ".git"))).toBeDefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("authorized reclaim requires matching receipt and marker, and refuses foreign or symlinked entries", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-worktree-reclaim-"));
  try {
    const workspace = join(root, "workspaces");
    await mkdir(workspace, { recursive: true });
    await mkdir(join(root, "outside"));
    const checkoutName = "acme-widget-pr7-g1";
    const path = join(workspace, checkoutName);
    await mkdir(path);
    await command("git", ["init", "--quiet"], path);
    await command("git", ["config", "user.email", "test@example.invalid"], path);
    await command("git", ["config", "user.name", "Test"], path);
    await writeFile(join(path, "tracked.txt"), "original\n");
    await command("git", ["add", "tracked.txt"], path);
    await command("git", ["commit", "--quiet", "-m", "checkout"], path);
    const headSha = await command("git", ["rev-parse", "HEAD"], path);
    const fixture = join(root, "fixture");
    await command("git", ["clone", "--quiet", path, fixture]);
    await rm(path, { recursive: true });
    const receipt = {
      workspaceRoot: workspace,
      checkoutName,
      quarantineName: `.reaping-${checkoutName}-123e4567-e89b-12d3-a456-426614174000`,
      headSha,
      baseSha: headSha,
      markerDigest: "",
    };
    const marker = controllerWorktreeMarker(receipt);
    const authorized = { ...receipt, markerDigest: marker.digest };
    await symlink(join(root, "outside"), path);
    expect(await reclaimAuthorizedControllerWorktree(authorized)).toBe("refused");
    await rm(path);
    await mkdir(join(path, ".git"), { recursive: true });
    expect(await reclaimAuthorizedControllerWorktree(authorized)).toBe("refused");
    expect(await lstat(path)).toBeDefined();
    await symlink(join(root, "outside"), join(path, controllerWorktreeMarkerName));
    expect(await reclaimAuthorizedControllerWorktree(authorized)).toBe("refused");
    await rm(join(path, controllerWorktreeMarkerName));
    await writeFile(join(path, controllerWorktreeMarkerName), `${marker.text}tampered`);
    expect(await reclaimAuthorizedControllerWorktree(authorized)).toBe("refused");
    await rm(path, { recursive: true });
    await mkdir(path);
    await writeFile(join(path, controllerWorktreeMarkerName), marker.text);
    expect(await reclaimAuthorizedControllerWorktree(authorized)).toBe("refused");
    expect(await lstat(path)).toBeDefined();
    await rm(path, { recursive: true });
    await detachedCheckout(path, fixture, headSha);
    await writeFile(join(path, controllerWorktreeMarkerName), marker.text);
    expect(await reclaimAuthorizedControllerWorktree({ ...authorized, markerDigest: "c".repeat(64) })).toBe("refused");
    expect(await reclaimAuthorizedControllerWorktree({ ...authorized, headSha: "d".repeat(40) })).toBe("refused");
    expect(
      await reclaimAuthorizedControllerWorktree({
        ...authorized,
        quarantineName: ".reaping-acme-widget-pr7-g2-123e4567-e89b-12d3-a456-426614174000",
      }),
    ).toBe("refused");
    await mkdir(join(workspace, authorized.quarantineName));
    expect(await reclaimAuthorizedControllerWorktree(authorized)).toBe("refused");
    expect(await lstat(path)).toBeDefined();
    await rm(join(workspace, authorized.quarantineName), { recursive: true });
    await writeFile(join(path, "tracked.txt"), "user modified\n");
    expect(await reclaimAuthorizedControllerWorktree(authorized)).toBe("refused");
    expect(await Bun.file(join(path, "tracked.txt")).text()).toBe("user modified\n");
    await writeFile(join(path, "tracked.txt"), "original\n");
    await writeFile(join(path, "untracked.txt"), "user created\n");
    expect(await reclaimAuthorizedControllerWorktree(authorized)).toBe("refused");
    expect(await Bun.file(join(path, "untracked.txt")).text()).toBe("user created\n");
    await rm(join(path, "untracked.txt"));
    await mkdir(join(path, "nested"));
    await writeFile(join(path, "nested", controllerWorktreeMarkerName), "user nested file\n");
    expect(await reclaimAuthorizedControllerWorktree(authorized)).toBe("refused");
    expect(await Bun.file(join(path, "nested", controllerWorktreeMarkerName)).text()).toBe("user nested file\n");
    await rm(join(path, "nested"), { recursive: true });
    await writeFile(join(path, ".gitignore"), "ignored.txt\n");
    await writeFile(join(path, "ignored.txt"), "ignored user file\n");
    expect(await reclaimAuthorizedControllerWorktree(authorized)).toBe("refused");
    expect(await Bun.file(join(path, "ignored.txt")).text()).toBe("ignored user file\n");
    await rm(join(path, ".gitignore"));
    await rm(join(path, "ignored.txt"));
    await command("git", ["update-index", "--skip-worktree", "tracked.txt"], path);
    expect(await reclaimAuthorizedControllerWorktree(authorized)).toBe("refused");
    await command("git", ["update-index", "--no-skip-worktree", "tracked.txt"], path);
    const quarantined = join(workspace, authorized.quarantineName);
    await rename(path, quarantined);
    await writeFile(join(quarantined, "tracked.txt"), "quarantined edit\n");
    expect(await reclaimAuthorizedControllerWorktree(authorized)).toBe("refused");
    expect(await Bun.file(join(quarantined, "tracked.txt")).text()).toBe("quarantined edit\n");
    await writeFile(join(quarantined, "tracked.txt"), "original\n");
    await writeFile(join(quarantined, "untracked.txt"), "quarantined new file\n");
    expect(await reclaimAuthorizedControllerWorktree(authorized)).toBe("refused");
    expect(await Bun.file(join(quarantined, "untracked.txt")).text()).toBe("quarantined new file\n");
    await rm(join(quarantined, "untracked.txt"));
    await rename(quarantined, path);
    expect(await reclaimAuthorizedControllerWorktree(authorized)).toBe("removed");
    expect(await reclaimAuthorizedControllerWorktree(authorized)).toBe("gone");
    await expect(lstat(path)).rejects.toThrow();
    expect(await lstat(join(root, "outside"))).toBeDefined();
    await symlink(join(root, "outside"), join(workspace, authorized.quarantineName));
    expect(await reclaimAuthorizedControllerWorktree(authorized)).toBe("refused");
    await rm(join(workspace, authorized.quarantineName));
    await detachedCheckout(join(workspace, authorized.quarantineName), fixture, headSha);
    await writeFile(join(workspace, authorized.quarantineName, controllerWorktreeMarkerName), `${marker.text}foreign`);
    expect(await reclaimAuthorizedControllerWorktree(authorized)).toBe("refused");
    await writeFile(join(workspace, authorized.quarantineName, controllerWorktreeMarkerName), marker.text);
    expect(await reclaimAuthorizedControllerWorktree(authorized)).toBe("removed");
    expect(await lstat(join(root, "outside"))).toBeDefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("authorized reclaim preserves detached commits after reset even without reflogs", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-worktree-history-"));
  try {
    const workspace = join(root, "workspaces");
    const checkoutName = "acme-widget-pr7-g1";
    const path = join(workspace, checkoutName);
    const source = join(root, "source");
    await mkdir(source);
    await command("git", ["init", "--quiet"], source);
    await writeFile(join(source, "tracked.txt"), "original\n");
    await command("git", ["add", "tracked.txt"], source);
    await command(
      "git",
      ["-c", "user.email=test@example.invalid", "-c", "user.name=Test", "commit", "--quiet", "-m", "head"],
      source,
    );
    const headSha = await command("git", ["rev-parse", "HEAD"], source);
    await mkdir(workspace);
    await detachedCheckout(path, source, headSha);
    const receipt = {
      workspaceRoot: workspace,
      checkoutName,
      quarantineName: `.reaping-${checkoutName}-123e4567-e89b-12d3-a456-426614174000`,
      headSha,
      baseSha: headSha,
    };
    const marker = controllerWorktreeMarker(receipt);
    const authorized = { ...receipt, markerDigest: marker.digest };
    await writeFile(join(path, controllerWorktreeMarkerName), marker.text);
    await writeFile(join(path, "tracked.txt"), "operator commit\n");
    await command("git", ["add", "tracked.txt"], path);
    await command(
      "git",
      ["-c", "user.email=test@example.invalid", "-c", "user.name=Test", "commit", "--quiet", "-m", "operator"],
      path,
    );
    const operatorSha = await command("git", ["rev-parse", "HEAD"], path);
    await command("git", ["reset", "--hard", headSha], path);
    expect(await command("git", ["status", "--porcelain", "--", "tracked.txt"], path)).toBe("");
    expect(await reclaimAuthorizedControllerWorktree(authorized)).toBe("refused");
    expect(await command("git", ["cat-file", "-p", operatorSha], path)).toContain("operator");
    await command("git", ["reflog", "expire", "--expire=now", "--expire-unreachable=now", "--all"], path);
    expect(await reclaimAuthorizedControllerWorktree(authorized)).toBe("refused");
    expect(await command("git", ["cat-file", "-p", operatorSha], path)).toContain("operator");
    expect(await Bun.file(join(path, "tracked.txt")).text()).toBe("original\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("authorized reclaim preserves initialized submodules despite ignore=all and ignored user files", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-worktree-submodule-"));
  try {
    const workspace = join(root, "workspaces");
    const path = join(workspace, "acme-widget-pr7-g1");
    const child = join(root, "child-source");
    await mkdir(child);
    await command("git", ["init", "--quiet"], child);
    await command(
      "git",
      [
        "-c",
        "user.email=test@example.invalid",
        "-c",
        "user.name=Test",
        "commit",
        "--quiet",
        "--allow-empty",
        "-m",
        "child",
      ],
      child,
    );
    await writeFile(join(child, "tracked.txt"), "original\n");
    await writeFile(join(child, ".gitignore"), "ignored.txt\n");
    await command("git", ["add", "."], child);
    await command(
      "git",
      ["-c", "user.email=test@example.invalid", "-c", "user.name=Test", "commit", "--quiet", "-m", "child files"],
      child,
    );
    await mkdir(path, { recursive: true });
    await command("git", ["init", "--quiet"], path);
    await command("git", ["-c", "protocol.file.allow=always", "submodule", "add", "--quiet", child, "nested"], path);
    await command("git", ["config", "-f", ".gitmodules", "submodule.nested.ignore", "all"], path);
    await command("git", ["config", "submodule.nested.ignore", "all"], path);
    await command("git", ["add", ".gitmodules", "nested"], path);
    await command(
      "git",
      ["-c", "user.email=test@example.invalid", "-c", "user.name=Test", "commit", "--quiet", "-m", "parent"],
      path,
    );
    const headSha = await command("git", ["rev-parse", "HEAD"], path);
    const branch = await command("git", ["symbolic-ref", "--short", "HEAD"], path);
    await command("git", ["checkout", "--quiet", "--detach", headSha], path);
    await command("git", ["branch", "-D", branch], path);
    const receipt = {
      workspaceRoot: workspace,
      checkoutName: "acme-widget-pr7-g1",
      quarantineName: ".reaping-acme-widget-pr7-g1-123e4567-e89b-12d3-a456-426614174000",
      headSha,
      baseSha: "b".repeat(40),
    };
    const marker = controllerWorktreeMarker(receipt);
    const authorized = { ...receipt, markerDigest: marker.digest };
    await writeFile(join(path, controllerWorktreeMarkerName), marker.text);
    await writeFile(join(path, "nested", "tracked.txt"), "user modified\n");
    await writeFile(join(path, "nested", "untracked.txt"), "user untracked\n");
    await writeFile(join(path, "nested", "ignored.txt"), "user ignored\n");
    expect(await reclaimAuthorizedControllerWorktree(authorized)).toBe("refused");
    expect(await Bun.file(join(path, "nested", "tracked.txt")).text()).toBe("user modified\n");
    expect(await Bun.file(join(path, "nested", "untracked.txt")).text()).toBe("user untracked\n");
    expect(await Bun.file(join(path, "nested", "ignored.txt")).text()).toBe("user ignored\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("authorized reclaim preserves custom local refs invisible to status", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-worktree-refs-"));
  try {
    const workspace = join(root, "workspaces");
    const path = join(workspace, "acme-widget-pr7-g1");
    await mkdir(path, { recursive: true });
    await command("git", ["init", "--quiet"], path);
    await command(
      "git",
      [
        "-c",
        "user.email=test@example.invalid",
        "-c",
        "user.name=Test",
        "commit",
        "--quiet",
        "--allow-empty",
        "-m",
        "head",
      ],
      path,
    );
    const headSha = await command("git", ["rev-parse", "HEAD"], path);
    const branch = await command("git", ["symbolic-ref", "--short", "HEAD"], path);
    await command("git", ["checkout", "--quiet", "--detach", headSha], path);
    await command("git", ["branch", "-D", branch], path);
    const receipt = {
      workspaceRoot: workspace,
      checkoutName: "acme-widget-pr7-g1",
      quarantineName: ".reaping-acme-widget-pr7-g1-123e4567-e89b-12d3-a456-426614174000",
      headSha,
      baseSha: "b".repeat(40),
    };
    const marker = controllerWorktreeMarker(receipt);
    const authorized = { ...receipt, markerDigest: marker.digest };
    await writeFile(join(path, controllerWorktreeMarkerName), marker.text);
    await command("git", ["update-ref", "refs/heads/user-branch", headSha], path);
    expect(await reclaimAuthorizedControllerWorktree(authorized)).toBe("refused");
    expect(await command("git", ["rev-parse", "refs/heads/user-branch"], path)).toBe(headSha);
    await command("git", ["update-ref", "-d", "refs/heads/user-branch"], path);
    await command("git", ["update-ref", "refs/tags/user-tag", headSha], path);
    expect(await reclaimAuthorizedControllerWorktree(authorized)).toBe("refused");
    expect(await command("git", ["rev-parse", "refs/tags/user-tag"], path)).toBe(headSha);
    await command("git", ["update-ref", "-d", "refs/tags/user-tag"], path);
    await command("git", ["update-ref", "refs/stash", headSha], path);
    expect(await reclaimAuthorizedControllerWorktree(authorized)).toBe("refused");
    expect(await command("git", ["rev-parse", "refs/stash"], path)).toBe(headSha);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("failed checkout retains its Git failure and leaves partial materialization for custody", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-worktree-failure-"));
  try {
    const workspace = join(root, "workspaces");
    const request = {
      workspaceRoot: workspace,
      repository: { owner: "acme", name: "widget" },
      pullRequestNumber: 7,
      generation: 1,
      headSha: "a".repeat(40),
      baseSha: "b".repeat(40),
      credential: { kind: "github_user" as const, token: "test" },
    };
    const failedRunner: CommandRunner = async () => ({ exitCode: 1, stdout: "", stderr: "unused" });
    await expect(createControllerWorktree({ ...request, runner: failedRunner })).rejects.toThrow("git init failed");
    const marker = controllerWorktreeMarker({
      workspaceRoot: workspace,
      checkoutName: "acme-widget-pr7-g1",
      headSha: request.headSha,
      baseSha: request.baseSha,
    });
    expect(await Bun.file(join(workspace, "acme-widget-pr7-g1", controllerWorktreeMarkerName)).text()).toBe(
      marker.text,
    );

    const outside = join(root, "outside");
    await mkdir(outside);
    const racingRunner: CommandRunner = async ({ cwd }) => {
      await rm(cwd!, { recursive: true, force: true });
      await symlink(outside, cwd!);
      return { exitCode: 1, stdout: "", stderr: "unused" };
    };
    let failure: unknown;
    try {
      await createControllerWorktree({ ...request, generation: 2, runner: racingRunner });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain("git init failed");
    expect((await lstat(join(workspace, "acme-widget-pr7-g2"))).isSymbolicLink()).toBe(true);
    expect((await lstat(outside)).isDirectory()).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
