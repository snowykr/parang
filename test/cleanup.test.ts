import { expect, test } from "bun:test";
import { lstat, mkdir, mkdtemp, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { controllerWorktreeMarkerName } from "../src/runtime/gjc-controller-worktree.js";
import { cleanupStaleArtifacts } from "../src/workers/cleanup.js";

async function mark(root: string, name: string): Promise<void> {
  await writeFile(
    join(root, name, controllerWorktreeMarkerName),
    JSON.stringify({ schemaVersion: 1, workspaceRoot: root, checkoutName: name }),
  );
}

test("periodic cleanup removes only evidence-reclaimable controller worktrees", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-cleanup-"));
  try {
    const activeName = "acme-widget-pr7-g1";
    const staleName = "acme-widget-pr7-aclaim-2";
    const active = join(root, activeName);
    const stale = join(root, staleName);
    await mkdir(active, { recursive: true });
    await mkdir(stale, { recursive: true });
    await mark(root, activeName);
    await mark(root, staleName);
    await writeFile(join(stale, "stale"), "stale");
    const old = new Date("2000-01-01T00:00:00.000Z");
    await utimes(active, old, old);
    await utimes(stale, old, old);
    const diagnostics: string[] = [];
    const result = await cleanupStaleArtifacts({
      workspaceRoot: root,
      maxAgeMs: 1,
      now: () => new Date("2026-08-21T00:00:00.000Z"),
      reclaim: async (name) => {
        if (name !== staleName) return "refused";
        await rm(join(root, name), { recursive: true, force: true });
        return "removed";
      },
      diagnose: (message) => diagnostics.push(message),
    });
    expect(result.workspacesRemoved).toBe(1);
    expect(await lstat(active)).toBeDefined();
    await expect(lstat(stale)).rejects.toThrow();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("periodic cleanup preserves unknown and symlink children", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-cleanup-safe-"));
  try {
    const outside = join(root, "outside");
    const link = join(root, "acme-widget-pr7-g1");
    await mkdir(outside);
    await symlink(outside, link);
    await mkdir(join(root, "unknown"));
    const unmarked = join(root, "acme-widget-pr7-aclaim-2");
    await mkdir(unmarked);
    const factsName = `.review-tree-facts-review-tree-${"a".repeat(64)}`;
    await mkdir(join(root, factsName));
    const old = new Date("2000-01-01T00:00:00.000Z");
    await utimes(link, old, old);
    await utimes(join(root, "unknown"), old, old);
    await utimes(unmarked, old, old);
    const diagnostics: string[] = [];
    const result = await cleanupStaleArtifacts({
      workspaceRoot: root,
      maxAgeMs: 1,
      now: () => new Date("2026-08-21T00:00:00.000Z"),
      reclaim: async () => "refused",
      diagnose: (message) => diagnostics.push(message),
    });
    expect(result.workspacesRemoved).toBe(0);
    expect((await lstat(link)).isSymbolicLink()).toBe(true);
    expect(await lstat(join(root, "unknown"))).toBeDefined();
    expect(await lstat(unmarked)).toBeDefined();
    expect(await lstat(join(root, factsName))).toBeDefined();
    expect(diagnostics.includes("skipping unknown workspace child")).toBe(true);
    expect(diagnostics.includes("preserving unmarked workspace child")).toBe(true);
    expect(diagnostics.some((message) => message.includes(factsName))).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
