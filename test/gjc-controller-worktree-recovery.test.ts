import { expect, test } from "bun:test";
import { lstat, mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reconcileControllerWorkspaces } from "../src/runtime/gjc-controller-worktree-recovery.js";

const repository = { id: "repo-1", owner: "acme", name: "widget" };
const emptyEvidence = { sessions: [], liveJobIds: [] };

test("workspace recovery removes absent and terminal ownership but preserves active and ambiguous worktrees", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-worktree-sweep-"));
  try {
    for (const name of ["acme-widget-pr7-g1", "acme-widget-pr7-g2", "acme-widget-pr7-g3", "acme-widget-pr7-g4"]) {
      await mkdir(join(root, name, ".git"), { recursive: true });
    }
    await mkdir(join(root, ".reaping-acme-widget-pr7-g8-01234567-89ab-cdef-0123-456789abcdef", ".git"), { recursive: true });
    await writeFile(join(root, "operator-notes"), "must remain");
    const active = join(root, "acme-widget-pr7-g3");
    const audits: unknown[] = [];
    const evidence = new Map([
      ["1", emptyEvidence],
      ["2", { sessions: [{ id: "terminal", state: "CANCELLED", jobId: null, finishedAt: "2026-08-21T00:00:00.000Z" }], liveJobIds: [] }],
      ["3", { sessions: [{ id: "active", state: "ADMITTED", jobId: "job-3", finishedAt: null }], liveJobIds: ["job-3"] }],
      ["4", { sessions: [{ id: "ambiguous", state: "ADMITTED", jobId: "job-4", finishedAt: null }], liveJobIds: [] }],
    ]);
    const result = await reconcileControllerWorkspaces({
      workspaceRoot: root,
      repositories: {
        listEnabledRepositories: () => [repository],
        controllerWorktreeEvidence: (_repositoryId, _pullRequestNumber, generation) => evidence.get(String(generation)) ?? emptyEvidence,
        appendAudit: (...audit) => audits.push(audit),
      },
      isActive: (path) => path === active,
      diagnose: (error) => { throw error; },
    });
    expect(result.removed).toBe(3);
    expect(result.kept).toBe(2);
    expect(result.ambiguous).toBe(1);
    await expect(lstat(join(root, "acme-widget-pr7-g1"))).rejects.toThrow();
    await expect(lstat(join(root, "acme-widget-pr7-g2"))).rejects.toThrow();
    expect(await lstat(active)).toBeDefined();
    expect(await lstat(join(root, "acme-widget-pr7-g4"))).toBeDefined();
    expect(await Bun.file(join(root, "operator-notes")).text()).toBe("must remain");
    expect(audits).toHaveLength(4);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("workspace recovery leaves unknown and symlink children untouched", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-worktree-sweep-safe-"));
  try {
    await mkdir(join(root, "outside"));
    await symlink(join(root, "outside"), join(root, "acme-widget-pr7-g1"));
    await mkdir(join(root, "not-a-controller"));
    await writeFile(join(root, "not-a-controller", "keep"), "keep");
    const result = await reconcileControllerWorkspaces({
      workspaceRoot: root,
      repositories: {
        listEnabledRepositories: () => [repository],
        controllerWorktreeEvidence: () => emptyEvidence,
        appendAudit: () => undefined,
      },
      isActive: () => false,
      diagnose: (error) => { throw error; },
    });
    expect(result).toEqual({ removed: 0, kept: 0, ambiguous: 0 });
    expect((await lstat(join(root, "acme-widget-pr7-g1"))).isSymbolicLink()).toBe(true);
    expect(await Bun.file(join(root, "not-a-controller", "keep")).text()).toBe("keep");
  } finally { await rm(root, { recursive: true, force: true }); }
});
