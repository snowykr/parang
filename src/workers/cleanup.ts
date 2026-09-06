import type { Dirent } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { cleanupWorkspace } from "../workspace/cleanup.js";
import { isControllerWorktreeQuarantineName, parseControllerWorktreeName } from "../runtime/gjc-controller-worktree.js";

export interface StaleArtifactCleanupOptions {
  readonly workspaceRoot: string;
  readonly maxAgeMs: number;
  /** Positive durable evidence is required before any child is removed. */
  readonly isReclaimable: (name: string) => boolean;
  readonly now?: () => Date;
  readonly diagnose?: (message: string) => void;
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

async function removeStaleChildren(root: string, cutoff: number, options: Pick<StaleArtifactCleanupOptions, "isReclaimable" | "diagnose">): Promise<number> {
  const rootMetadata = await lstat(root).catch((error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  });
  if (rootMetadata === undefined) return 0;
  if (rootMetadata.isSymbolicLink() || !rootMetadata.isDirectory()) throw new Error("workspace root must be a non-symlink directory");
  let entries: Dirent[];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return 0;
    throw error;
  }
  let removed = 0;
  for (const entry of entries) {
    const isControllerName = parseControllerWorktreeName(entry.name) !== undefined;
    const isQuarantineName = isControllerWorktreeQuarantineName(entry.name);
    const isNativeFactsName = /^\.review-tree-facts-review-tree-[0-9a-f]{64}$/.test(entry.name);
    // Native facts are reconciled with their durable tree by the custody worker.
    // Generic age-based cleanup has no tree authority and must leave them alone.
    if (isNativeFactsName) continue;
    if (!isControllerName && !isQuarantineName) {
      options.diagnose?.(`skipping unknown workspace child ${entry.name}`);
      continue;
    }
    const candidate = resolve(root, entry.name);
    if (!candidate.startsWith(`${root}${sep}`)) throw new Error("Cleanup path escapes its configured root");
    const metadata = await lstat(candidate);
    if (metadata.mtimeMs > cutoff) continue;
    if (!options.isReclaimable(entry.name)) {
      options.diagnose?.(`preserving active or unresolved workspace child ${entry.name}`);
      continue;
    }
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
  if (typeof options.isReclaimable !== "function") throw new TypeError("isReclaimable is required");
  return { workspacesRemoved: await removeStaleChildren(workspaceRoot, cutoff, options) };
}
