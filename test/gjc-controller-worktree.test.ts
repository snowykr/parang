import { expect, spyOn, test } from "bun:test";
import * as fsPromises from "node:fs/promises";
import { access, chmod, lstat, mkdir, mkdtemp, rename as renamePath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandRunner } from "../src/github-user/types.js";
import {
  ControllerWorktreeExistsError,
  controllerWorktreeMarker,
  controllerWorktreeMarkerName,
  controllerWorktreeName,
  createControllerWorktree,
  parseControllerWorktreeName,
  readControllerWorktreeMarker,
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

async function concreteWorktreeWithTrackedMarker(trackedMarkerKind: "regular" | "symlink"): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "parang-worktree-"));
  try {
    const source = join(root, "source");
    const remote = join(root, "remote.git");
    await mkdir(source);
    await command("git", ["init", "--quiet"], source);
    await command("git", ["config", "user.email", "test@example.invalid"], source);
    await command("git", ["config", "user.name", "Test"], source);
    await writeFile(join(source, "review.txt"), "base\n");
    await writeFile(join(source, "marker-content.txt"), "PR-controlled marker content\n");
    if (trackedMarkerKind === "regular")
      await writeFile(join(source, controllerWorktreeMarkerName), "PR-controlled regular marker\n");
    else await symlink("marker-content.txt", join(source, controllerWorktreeMarkerName));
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
    const checkoutName = controllerWorktreeName({
      repository: { owner: "acme", name: "widget" },
      pullRequestNumber: 7,
      attemptId: "claim-1",
    });
    const lease = await createControllerWorktree({
      workspaceRoot: workspace,
      repository: { owner: "acme", name: "widget" },
      pullRequestNumber: 7,
      attemptId: "claim-1",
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
    expect((await lstat(join(lease.path, controllerWorktreeMarkerName))).isSymbolicLink()).toBe(
      trackedMarkerKind === "symlink",
    );
    expect(await Bun.file(join(lease.path, controllerWorktreeMarkerName)).text()).toBe(
      trackedMarkerKind === "regular" ? "PR-controlled regular marker\n" : "PR-controlled marker content\n",
    );
    const hostMarker = controllerWorktreeMarker({
      workspaceRoot: workspace,
      checkoutName,
      headSha: head,
      baseSha: base,
    });
    expect(await readControllerWorktreeMarker({ path: lease.path, checkoutName })).toBe(hostMarker.text);
    expect(await Bun.file(join(lease.path, ".git", controllerWorktreeMarkerName)).text()).toBe(hostMarker.text);
    await expect(lstat(lease.path)).resolves.toMatchObject({});
    expect(await Bun.file(join(root, "outside")).text()).toBe("must remain\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test.each(["regular", "symlink"] as const)(
  "concrete worktree preserves host marker with PR-controlled %s marker",
  concreteWorktreeWithTrackedMarker,
);

test("controller worktree lease reports the verified merge base rather than the requested base", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-worktree-merge-base-"));
  try {
    const source = join(root, "source");
    const remote = join(root, "remote.git");
    await mkdir(source);
    await command("git", ["init", "--quiet"], source);
    await command("git", ["config", "user.email", "test@example.invalid"], source);
    await command("git", ["config", "user.name", "Test"], source);
    await writeFile(join(source, "review.txt"), "merge base\n");
    await command("git", ["add", "review.txt"], source);
    await command("git", ["commit", "--quiet", "-m", "merge base"], source);
    const mergeBase = await command("git", ["rev-parse", "HEAD"], source);
    const defaultBranch = await command("git", ["symbolic-ref", "--short", "HEAD"], source);
    await command("git", ["checkout", "--quiet", "-b", "pr"], source);
    await writeFile(join(source, "review.txt"), "head\n");
    await command("git", ["commit", "--quiet", "-am", "head"], source);
    const head = await command("git", ["rev-parse", "HEAD"], source);
    await command("git", ["checkout", "--quiet", defaultBranch], source);
    await writeFile(join(source, "base-only.txt"), "base advanced after branch creation\n");
    await command("git", ["add", "base-only.txt"], source);
    await command("git", ["commit", "--quiet", "-m", "base advanced"], source);
    const base = await command("git", ["rev-parse", "HEAD"], source);
    expect(base).not.toBe(mergeBase);
    expect(head).not.toBe(mergeBase);
    expect(await command("git", ["merge-base", base, head], source)).toBe(mergeBase);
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
    const lease = await createControllerWorktree({
      workspaceRoot: join(root, "workspaces"),
      repository: { owner: "acme", name: "widget" },
      pullRequestNumber: 7,
      attemptId: "claim-1",
      headSha: head,
      baseSha: base,
      runner,
      credential: { kind: "github_user", token: "test" },
    });
    expect(lease.mergeBaseSha).toBe(mergeBase);
    expect(lease.mergeBaseSha).not.toBe(base);
    expect(lease.mergeBaseSha).not.toBe(head);
    expect(await command("git", ["merge-base", base, head], lease.path)).toBe(mergeBase);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("existing controller worktree reports a typed collision", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-worktree-recovery-"));
  try {
    const workspace = join(root, "workspaces");
    await mkdir(join(workspace, "acme-widget-pr7-aclaim-1", ".git"), { recursive: true });
    const runner: CommandRunner = async () => ({ exitCode: 1, stdout: "", stderr: "unused" });
    let collision: unknown;
    try {
      await createControllerWorktree({
        workspaceRoot: workspace,
        repository: { owner: "acme", name: "widget" },
        pullRequestNumber: 7,
        attemptId: "claim-1",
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
        collision.path.endsWith("acme-widget-pr7-aclaim-1") &&
        collision.name === "acme-widget-pr7-aclaim-1",
    ).toBeTrue();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("controller worktree helper and parser round-trip safe attempt IDs unambiguously", () => {
  for (const attemptId of ["a", "claim-1", "123e4567-e89b-12d3-a456-426614174000"]) {
    const name = controllerWorktreeName({
      repository: { owner: "acme", name: "widget-pr9-g4-aclaim-4" },
      pullRequestNumber: 7,
      attemptId,
    });
    expect(parseControllerWorktreeName(name)).toEqual({
      owner: "acme",
      name: "widget-pr9-g4-aclaim-4",
      pullRequestNumber: 7,
      attemptId,
    });
  }
  const hyphenatedIdentity = { owner: "team-alpha", name: "review-tools" };
  const name = controllerWorktreeName({
    repository: hyphenatedIdentity,
    pullRequestNumber: 7,
    attemptId: "claim-1",
  });
  const parsed = parseControllerWorktreeName(name);
  expect(parsed).toMatchObject({ pullRequestNumber: 7, attemptId: "claim-1" });
  expect(`${parsed?.owner}-${parsed?.name}`).toBe(`${hyphenatedIdentity.owner}-${hyphenatedIdentity.name}`);
});

test("attempt checkout identity preserves maximum GitHub owner/repository name headroom", () => {
  const name = controllerWorktreeName({
    repository: { owner: "o".repeat(39), name: "r".repeat(100) },
    pullRequestNumber: Number.MAX_SAFE_INTEGER,
    attemptId: "123e4567-e89b-12d3-a456-426614174000",
  });
  expect(name.length).toBeLessThanOrEqual(200);
  expect(parseControllerWorktreeName(name)).toMatchObject({
    pullRequestNumber: Number.MAX_SAFE_INTEGER,
    attemptId: "123e4567-e89b-12d3-a456-426614174000",
  });
});

test.each([
  undefined,
  "",
  "../claim-1",
  "claim/1",
  "x".repeat(129),
  "bad$claim",
  "claim-pr7-g1",
  "claim-pr7-aclaim",
] as const)("controller worktree rejects unsafe attempt IDs before touching the workspace: %s", async (attemptId) => {
  const root = await mkdtemp(join(tmpdir(), "parang-worktree-invalid-attempt-"));
  try {
    const workspace = join(root, "workspaces");
    const runner: CommandRunner = async () => {
      throw new Error("invalid attempt IDs must not reach Git");
    };
    const input = {
      workspaceRoot: workspace,
      repository: { owner: "acme", name: "widget" },
      pullRequestNumber: 7,
      attemptId,
      headSha: "a".repeat(40),
      baseSha: "b".repeat(40),
      runner,
      credential: { kind: "github_user" as const, token: "test" },
    };
    await expect(
      createControllerWorktree(input as unknown as Parameters<typeof createControllerWorktree>[0]),
    ).rejects.toThrow("safe attempt ID");
    await expect(lstat(workspace)).rejects.toThrow();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("authorized reaping requires an exact marker commitment", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-authorized-reclaim-"));
  try {
    const workspace = join(root, "workspaces");
    const names = ["acme-widget-pr7-g1", "acme-widget-pr7-aclaim-1"];
    expect(parseControllerWorktreeName(names[0]!)).toMatchObject({ generation: 1 });
    expect(parseControllerWorktreeName(names[1]!)).toMatchObject({ attemptId: "claim-1" });
    for (const name of names) {
      const path = join(workspace, name);
      await mkdir(join(path, ".git"), { recursive: true });
      const marker = controllerWorktreeMarker({
        workspaceRoot: workspace,
        checkoutName: name,
        headSha: "a".repeat(40),
        baseSha: "b".repeat(40),
      });
      const quarantineName = `.reaping-${name}-123e4567-e89b-12d3-a456-426614174000`;
      const markerPath =
        parseControllerWorktreeName(name)?.attemptId === undefined
          ? join(path, controllerWorktreeMarkerName)
          : join(path, ".git", controllerWorktreeMarkerName);
      await writeFile(markerPath, marker.text);
      expect(
        await reclaimAuthorizedControllerWorktree({ workspaceRoot: workspace, name, quarantineName, marker }),
      ).toBe("removed");
      await expect(lstat(path)).rejects.toThrow();
      await mkdir(path, { recursive: true });
      if (parseControllerWorktreeName(name)?.attemptId !== undefined)
        await mkdir(join(path, ".git"), { recursive: true });
      await writeFile(markerPath, `${marker.text}tampered`);
      expect(
        await reclaimAuthorizedControllerWorktree({ workspaceRoot: workspace, name, quarantineName, marker }),
      ).toBe("refused");
      expect(await lstat(path)).toBeDefined();
      await rm(path, { recursive: true, force: true });
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("attempt reaping refuses missing or linked Git metadata without following host-marker symlinks", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-worktree-marker-links-"));
  try {
    const workspace = join(root, "workspaces");
    const name = controllerWorktreeName({
      repository: { owner: "acme", name: "widget" },
      pullRequestNumber: 7,
      attemptId: "claim-1",
    });
    const path = join(workspace, name);
    const outside = join(root, "outside-metadata");
    const outsideMarker = join(outside, controllerWorktreeMarkerName);
    const marker = controllerWorktreeMarker({
      workspaceRoot: workspace,
      checkoutName: name,
      headSha: "a".repeat(40),
      baseSha: "b".repeat(40),
    });
    const quarantineName = `.reaping-${name}-123e4567-e89b-12d3-a456-426614174000`;
    await mkdir(path, { recursive: true });
    await writeFile(join(path, controllerWorktreeMarkerName), marker.text);
    await mkdir(outside);
    await writeFile(outsideMarker, marker.text);
    expect(await readControllerWorktreeMarker({ path, checkoutName: name })).toBeUndefined();
    expect(await reclaimAuthorizedControllerWorktree({ workspaceRoot: workspace, name, quarantineName, marker })).toBe(
      "refused",
    );

    await symlink(outside, join(path, ".git"));
    expect(await readControllerWorktreeMarker({ path, checkoutName: name })).toBeUndefined();
    expect(await reclaimAuthorizedControllerWorktree({ workspaceRoot: workspace, name, quarantineName, marker })).toBe(
      "refused",
    );
    expect(await Bun.file(outsideMarker).text()).toBe(marker.text);

    await rm(join(path, ".git"));
    await mkdir(join(path, ".git"));
    await symlink(outsideMarker, join(path, ".git", controllerWorktreeMarkerName));
    expect(await readControllerWorktreeMarker({ path, checkoutName: name })).toBeUndefined();
    expect(await reclaimAuthorizedControllerWorktree({ workspaceRoot: workspace, name, quarantineName, marker })).toBe(
      "refused",
    );
    expect(await Bun.file(outsideMarker).text()).toBe(marker.text);
    expect(await lstat(path)).toBeDefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("authorized reaping removes populated mode-0555 directories without changing symlink targets", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-worktree-readonly-reclaim-"));
  const workspace = join(root, "workspaces");
  const name = "acme-widget-pr7-g1";
  const path = join(workspace, name);
  const quarantineName = `.reaping-${name}-123e4567-e89b-12d3-a456-426614174000`;
  const quarantine = join(workspace, quarantineName);
  const outside = join(root, "outside");
  const marker = controllerWorktreeMarker({
    workspaceRoot: workspace,
    checkoutName: name,
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
  });
  try {
    await mkdir(join(path, "readonly", "child"), { recursive: true });
    await mkdir(join(path, "readonly", "private"));
    await writeFile(join(path, controllerWorktreeMarkerName), marker.text);
    await writeFile(join(path, "readonly", "child", "review.txt"), "remove this tree\n");
    await writeFile(join(path, "readonly", "private", "review.txt"), "remove this private tree\n");
    await mkdir(outside);
    await writeFile(join(outside, "keep.txt"), "outside target remains\n");
    await chmod(outside, 0o555);
    const outsideMode = (await lstat(outside)).mode & 0o777;
    await symlink(outside, join(path, "outside-link"));
    await chmod(join(path, "readonly", "child"), 0o555);
    await chmod(join(path, "readonly", "private"), 0o000);
    await chmod(join(path, "readonly"), 0o555);

    expect(await reclaimAuthorizedControllerWorktree({ workspaceRoot: workspace, name, quarantineName, marker })).toBe(
      "removed",
    );
    await expect(lstat(path)).rejects.toThrow();
    await expect(lstat(quarantine)).rejects.toThrow();
    expect((await lstat(outside)).mode & 0o777).toBe(outsideMode);
    expect(await Bun.file(join(outside, "keep.txt")).text()).toBe("outside target remains\n");
  } finally {
    for (const tree of [path, quarantine]) {
      await chmod(join(tree, "readonly", "child"), 0o700).catch(() => {});
      await chmod(join(tree, "readonly", "private"), 0o700).catch(() => {});
      await chmod(join(tree, "readonly"), 0o700).catch(() => {});
    }
    await chmod(outside, 0o700).catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test("authorized reaping skips a replaced nested directory symlink without chmodding its target", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-worktree-reclaim-swap-"));
  const workspace = join(root, "workspaces");
  const name = "acme-widget-pr7-g1";
  const path = join(workspace, name);
  const quarantineName = `.reaping-${name}-123e4567-e89b-12d3-a456-426614174000`;
  const quarantine = join(workspace, quarantineName);
  const moved = join(root, "moved-readonly-directory");
  const outside = join(root, "outside");
  const marker = controllerWorktreeMarker({
    workspaceRoot: workspace,
    checkoutName: name,
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
  });
  const originalRename = fsPromises.rename;
  const swap = spyOn(fsPromises, "rename").mockImplementation(async (oldPath, newPath) => {
    await originalRename(oldPath, newPath);
    if (String(oldPath).endsWith(`/${name}`)) {
      // Moving a directory across parents requires permission to update its
      // own .. entry. The replacing actor owns the fixture and can change it.
      await chmod(join(quarantine, "replace"), 0o700);
      await renamePath(join(quarantine, "replace"), moved);
      await chmod(moved, 0o555);
      await symlink(outside, join(quarantine, "replace"));
    }
  });
  try {
    await mkdir(join(path, "replace"), { recursive: true });
    await writeFile(join(path, controllerWorktreeMarkerName), marker.text);
    await mkdir(outside);
    await writeFile(join(outside, "keep.txt"), "outside target remains\n");
    await chmod(outside, 0o555);
    await chmod(join(path, "replace"), 0o555);
    const outsideMode = (await lstat(outside)).mode & 0o777;

    expect(await reclaimAuthorizedControllerWorktree({ workspaceRoot: workspace, name, quarantineName, marker })).toBe(
      "removed",
    );
    expect((await lstat(moved)).mode & 0o777).toBe(0o555);
    expect((await lstat(outside)).mode & 0o777).toBe(outsideMode);
    expect(await Bun.file(join(outside, "keep.txt")).text()).toBe("outside target remains\n");
  } finally {
    swap.mockRestore();
    await chmod(moved, 0o700).catch(() => {});
    await chmod(outside, 0o700).catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test("rename ENOENT reconciles the winning quarantine and both-absent cleanup is idempotent", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-worktree-reclaim-race-"));
  const workspace = join(root, "workspaces");
  const name = "acme-widget-pr7-g1";
  const path = join(workspace, name);
  const quarantineName = `.reaping-${name}-123e4567-e89b-12d3-a456-426614174000`;
  const quarantine = join(workspace, quarantineName);
  const marker = controllerWorktreeMarker({
    workspaceRoot: workspace,
    checkoutName: name,
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
  });
  const originalRename = fsPromises.rename;
  try {
    await mkdir(path, { recursive: true });
    await writeFile(join(path, controllerWorktreeMarkerName), marker.text);
    const winner = spyOn(fsPromises, "rename").mockImplementation(async (oldPath, newPath) => {
      await originalRename(oldPath, newPath);
      if (String(oldPath).endsWith(`/${name}`))
        throw Object.assign(new Error("rename already completed"), { code: "ENOENT" });
    });
    try {
      expect(
        await reclaimAuthorizedControllerWorktree({ workspaceRoot: workspace, name, quarantineName, marker }),
      ).toBe("removed");
      expect(winner).toHaveBeenCalledTimes(1);
    } finally {
      winner.mockRestore();
    }
    await expect(lstat(path)).rejects.toThrow();
    await expect(lstat(quarantine)).rejects.toThrow();

    expect(await reclaimAuthorizedControllerWorktree({ workspaceRoot: workspace, name, quarantineName, marker })).toBe(
      "gone",
    );
    expect(await reclaimAuthorizedControllerWorktree({ workspaceRoot: workspace, name, quarantineName, marker })).toBe(
      "gone",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("mixed source-before and quarantine-after rename observations still reclaim the authorized tree", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-reclaim-mixed-"));
  const name = "acme-widget-pr7-g1";
  const quarantineName = `.reaping-${name}-123e4567-e89b-12d3-a456-426614174000`;
  const source = join(root, name);
  const quarantine = join(root, quarantineName);
  const marker = controllerWorktreeMarker({
    workspaceRoot: root,
    checkoutName: name,
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
  });
  const originalLstat = fsPromises.lstat;
  let moved = false;
  const observe = spyOn(fsPromises, "lstat").mockImplementation((async (
    ...args: Parameters<typeof fsPromises.lstat>
  ) => {
    const metadata = await originalLstat(...args);
    if (!moved && String(args[0]).endsWith(`/${name}`)) {
      moved = true;
      await renamePath(source, quarantine);
    }
    return metadata;
  }) as typeof fsPromises.lstat);
  try {
    await mkdir(source);
    await writeFile(join(source, controllerWorktreeMarkerName), marker.text);
    expect(await reclaimAuthorizedControllerWorktree({ workspaceRoot: root, name, quarantineName, marker })).toBe(
      "removed",
    );
    expect(moved).toBe(true);
    await expect(lstat(source)).rejects.toThrow();
    await expect(lstat(quarantine)).rejects.toThrow();
  } finally {
    observe.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

test("restart reclaims an exact-marked quarantine left by an interrupted rename", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-reclaim-restart-"));
  const workspace = join(root, "workspaces");
  const name = "acme-widget-pr7-g1";
  const source = join(workspace, name);
  const quarantineName = `.reaping-${name}-123e4567-e89b-12d3-a456-426614174000`;
  const quarantine = join(workspace, quarantineName);
  const marker = controllerWorktreeMarker({
    workspaceRoot: workspace,
    checkoutName: name,
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
  });
  try {
    await mkdir(quarantine, { recursive: true });
    await writeFile(join(quarantine, controllerWorktreeMarkerName), marker.text);
    await writeFile(join(quarantine, "review.txt"), "authorized contents\n");
    await expect(lstat(source)).rejects.toThrow();

    expect(await reclaimAuthorizedControllerWorktree({ workspaceRoot: workspace, name, quarantineName, marker })).toBe(
      "removed",
    );
    await expect(lstat(source)).rejects.toThrow();
    await expect(lstat(quarantine)).rejects.toThrow();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("authorized reaping unlinks nested symlinks without changing shared sibling targets", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-reclaim-shared-links-"));
  const workspace = join(root, "workspaces");
  const name = "acme-widget-pr7-g1";
  const path = join(workspace, name);
  const quarantineName = `.reaping-${name}-123e4567-e89b-12d3-a456-426614174000`;
  const quarantine = join(workspace, quarantineName);
  const credentials = join(workspace, ".gjc", "credentials");
  const session = join(workspace, "native", "session");
  const marker = controllerWorktreeMarker({
    workspaceRoot: workspace,
    checkoutName: name,
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
  });
  try {
    await mkdir(join(path, "nested"), { recursive: true });
    await mkdir(credentials, { recursive: true });
    await mkdir(session, { recursive: true });
    await writeFile(join(path, controllerWorktreeMarkerName), marker.text);
    await writeFile(join(credentials, "token"), "shared credential remains\n");
    await writeFile(join(session, "state"), "shared native session remains\n");
    await symlink(credentials, join(path, "nested", "credentials"));
    await symlink(session, join(path, "nested", "session"));

    expect(await reclaimAuthorizedControllerWorktree({ workspaceRoot: workspace, name, quarantineName, marker })).toBe(
      "removed",
    );
    await expect(lstat(path)).rejects.toThrow();
    await expect(lstat(quarantine)).rejects.toThrow();
    expect(await Bun.file(join(credentials, "token")).text()).toBe("shared credential remains\n");
    expect(await Bun.file(join(session, "state")).text()).toBe("shared native session remains\n");
    expect((await lstat(credentials)).isDirectory()).toBe(true);
    expect((await lstat(session)).isDirectory()).toBe(true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("authorized reaping refuses a source and quarantine collision without changing either", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-reclaim-collision-"));
  const workspace = join(root, "workspaces");
  const name = "acme-widget-pr7-g1";
  const source = join(workspace, name);
  const quarantineName = `.reaping-${name}-123e4567-e89b-12d3-a456-426614174000`;
  const quarantine = join(workspace, quarantineName);
  const marker = controllerWorktreeMarker({
    workspaceRoot: workspace,
    checkoutName: name,
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
  });
  try {
    for (const [path, content] of [
      [source, "source must be preserved\n"],
      [quarantine, "quarantine must be preserved\n"],
    ] as const) {
      await mkdir(path, { recursive: true });
      await writeFile(join(path, controllerWorktreeMarkerName), marker.text);
      await writeFile(join(path, "review.txt"), content);
    }

    expect(await reclaimAuthorizedControllerWorktree({ workspaceRoot: workspace, name, quarantineName, marker })).toBe(
      "refused",
    );
    expect(await Bun.file(join(source, "review.txt")).text()).toBe("source must be preserved\n");
    expect(await Bun.file(join(quarantine, "review.txt")).text()).toBe("quarantine must be preserved\n");
    expect(await Bun.file(join(source, controllerWorktreeMarkerName)).text()).toBe(marker.text);
    expect(await Bun.file(join(quarantine, controllerWorktreeMarkerName)).text()).toBe(marker.text);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("authorized reaping refuses malformed and escaping names without changing filesystem entries", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-reclaim-invalid-names-"));
  const workspace = join(root, "workspaces");
  const name = "acme-widget-pr7-g1";
  const source = join(workspace, name);
  const quarantineName = `.reaping-${name}-123e4567-e89b-12d3-a456-426614174000`;
  const malformedQuarantineName = `.reaping-${name}-not-a-uuid`;
  const victimName = "victim-123e4567-e89b-12d3-a456-426614174000";
  const victim = join(workspace, victimName);
  const marker = controllerWorktreeMarker({
    workspaceRoot: workspace,
    checkoutName: name,
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
  });
  try {
    await mkdir(source, { recursive: true });
    await writeFile(join(source, controllerWorktreeMarkerName), marker.text);
    await writeFile(join(source, "review.txt"), "source remains\n");
    expect(
      await reclaimAuthorizedControllerWorktree({
        workspaceRoot: workspace,
        name,
        quarantineName: malformedQuarantineName,
        marker,
      }),
    ).toBe("refused");
    expect(await Bun.file(join(source, "review.txt")).text()).toBe("source remains\n");

    expect(
      await reclaimAuthorizedControllerWorktree({
        workspaceRoot: workspace,
        name,
        quarantineName: ".reaping-acme-widget-pr8-g1-123e4567-e89b-12d3-a456-426614174000",
        marker,
      }),
    ).toBe("refused");
    expect(await Bun.file(join(source, "review.txt")).text()).toBe("source remains\n");

    await rm(source, { recursive: true });
    await mkdir(victim);
    await writeFile(join(victim, controllerWorktreeMarkerName), marker.text);
    await writeFile(join(victim, "review.txt"), "escaping quarantine target remains\n");
    const escapingQuarantineName = `.reaping-decoy/../${victimName}`;
    expect(
      await reclaimAuthorizedControllerWorktree({
        workspaceRoot: workspace,
        name,
        quarantineName: escapingQuarantineName,
        marker,
      }),
    ).toBe("refused");
    expect(await Bun.file(join(victim, "review.txt")).text()).toBe("escaping quarantine target remains\n");
    expect(await Bun.file(join(victim, controllerWorktreeMarkerName)).text()).toBe(marker.text);

    expect(
      await reclaimAuthorizedControllerWorktree({
        workspaceRoot: workspace,
        name: `../${victimName}`,
        quarantineName,
        marker,
      }),
    ).toBe("refused");
    expect(await Bun.file(join(victim, "review.txt")).text()).toBe("escaping quarantine target remains\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an unavailable workspace is a retryable failure rather than proof that its checkout is gone", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-reclaim-unavailable-root-"));
  const workspaceRoot = join(root, "workspaces");
  const movedRoot = join(root, "temporarily-unavailable");
  const name = "acme-widget-pr7-g1";
  const quarantineName = `.reaping-${name}-123e4567-e89b-12d3-a456-426614174000`;
  const marker = controllerWorktreeMarker({
    workspaceRoot,
    checkoutName: name,
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
  });
  try {
    await mkdir(join(workspaceRoot, name), { recursive: true });
    await writeFile(join(workspaceRoot, name, controllerWorktreeMarkerName), marker.text);
    await renamePath(workspaceRoot, movedRoot);
    await expect(
      reclaimAuthorizedControllerWorktree({ workspaceRoot, name, quarantineName, marker }),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect(await Bun.file(join(movedRoot, name, controllerWorktreeMarkerName)).text()).toBe(marker.text);
    await renamePath(movedRoot, workspaceRoot);
    expect(await reclaimAuthorizedControllerWorktree({ workspaceRoot, name, quarantineName, marker })).toBe("removed");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a failed git command reports git's own error, without credentials", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-worktree-git-error-"));
  try {
    const token = "ghp_secretToken123";
    const auth = Buffer.from(`x-access-token:${token}`).toString("base64");
    const runner: CommandRunner = async (request) =>
      request.args[0] === "fetch"
        ? {
            exitCode: 128,
            stdout: "",
            stderr: `${"warning: noise\n".repeat(200)}remote: Repository not found.\u001b[0m\nfatal: unable to access 'https://x-access-token:${token}@github.com/acme/widget.git/': The requested URL returned error: 403 (${token}, ${auth})\n`,
          }
        : { exitCode: 0, stdout: "", stderr: "" };
    let failure: unknown;
    try {
      await createControllerWorktree({
        workspaceRoot: join(root, "workspaces"),
        repository: { owner: "acme", name: "widget" },
        pullRequestNumber: 7,
        attemptId: "claim-1",
        headSha: "a".repeat(40),
        baseSha: "b".repeat(40),
        runner,
        credential: { kind: "github_user", token },
      });
    } catch (error) {
      failure = error;
    }
    const message = failure instanceof Error ? failure.message : String(failure);
    expect(message).toStartWith("git fetch failed (exit 128): ");
    expect(message).toContain("remote: Repository not found.");
    expect(message).toContain(
      "fatal: unable to access 'https://***@github.com/acme/widget.git/': The requested URL returned error: 403",
    );
    expect(message).not.toContain(token);
    expect(message).not.toContain(auth);
    expect(message).not.toContain("\u001b");
    expect(message.length).toBeLessThan(1_200);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
