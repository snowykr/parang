import type { Dirent } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { cleanupWorkspace } from "../workspace/cleanup.js";

export interface StaleArtifactCleanupOptions {
  readonly workspaceRoot: string;
  readonly maxAgeMs: number;
  readonly now?: () => Date;
}

export interface StaleArtifactCleanupResult {
  readonly workspacesRemoved: number;
}

function rootedDirectory(path: string, label: string): string {
  if (path.length === 0) throw new TypeError(`${label} must not be empty`);
  const root = resolve(path);
  if (root !== path || !root.startsWith(sep)) throw new TypeError(`${label} must be an absolute normalized path`);
  return root;
}

async function removeStaleChildren(root: string, cutoff: number): Promise<number> {
  let entries: Dirent[];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return 0;
    throw error;
  }
  let removed = 0;
  for (const entry of entries) {
    const candidate = resolve(root, entry.name);
    if (!candidate.startsWith(`${root}${sep}`)) throw new Error("Cleanup path escapes its configured root");
    const metadata = await lstat(candidate);
    if (metadata.mtimeMs > cutoff) continue;
    // Deleting the child itself, rather than resolving it, ensures symlinks cannot redirect cleanup outside root.
    await cleanupWorkspace(candidate);
    removed += 1;
  }
  return removed;
}

/** Removes stale immediate workspace children while refusing any root-relative escape. */
export async function cleanupStaleArtifacts(options: StaleArtifactCleanupOptions): Promise<StaleArtifactCleanupResult> {
  if (!Number.isFinite(options.maxAgeMs) || options.maxAgeMs < 0) throw new TypeError("maxAgeMs must be a finite non-negative number");
  const workspaceRoot = rootedDirectory(options.workspaceRoot, "workspaceRoot");
  const cutoff = (options.now ?? (() => new Date()))().getTime() - options.maxAgeMs;
  return { workspacesRemoved: await removeStaleChildren(workspaceRoot, cutoff) };
}
