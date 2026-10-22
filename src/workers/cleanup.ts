import type { Dirent } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { resolve, sep } from "node:path";
import {
  controllerWorktreeMarker,
  isControllerWorktreeQuarantineName,
  parseControllerWorktreeName,
  readControllerWorktreeMarker,
  reclaimAuthorizedControllerWorktree,
} from "../runtime/gjc-controller-worktree.js";
import { pruneReviewDiagnostics } from "../runtime/review-diagnostic-store.js";
import type { ControllerWorktreeCustody } from "../storage/controller-worktree-custody.js";

export interface StaleArtifactCleanupOptions {
  readonly workspaceRoot: string;
  readonly maxAgeMs: number;
  /** Durable custody authorizes and performs each reaping decision. */
  readonly reclaim: (name: string) => Promise<"removed" | "gone" | "refused">;
  readonly now?: () => Date;
  readonly diagnose?: (message: string) => void;
}

export interface StaleArtifactCleanupResult {
  readonly workspacesRemoved: number;
}

async function hasControllerWorktreeMarker(root: string, name: string): Promise<boolean> {
  const text = await readControllerWorktreeMarker({ path: resolve(root, name), checkoutName: name });
  if (text === undefined) return false;
  try {
    const value = JSON.parse(text) as Record<string, unknown>;
    return value.schemaVersion === 1 && value.workspaceRoot === root && value.checkoutName === name;
  } catch {
    return false;
  }
}

function rootedDirectory(path: string, label: string): string {
  if (path.length === 0) throw new TypeError(`${label} must not be empty`);
  const root = resolve(path);
  if (root !== path || !root.startsWith(sep)) throw new TypeError(`${label} must be an absolute normalized path`);
  return root;
}

async function removeStaleChildren(
  root: string,
  cutoff: number,
  options: Pick<StaleArtifactCleanupOptions, "reclaim" | "diagnose">,
): Promise<number> {
  const rootMetadata = await lstat(root).catch((error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  });
  if (rootMetadata === undefined) return 0;
  if (rootMetadata.isSymbolicLink() || !rootMetadata.isDirectory())
    throw new Error("workspace root must be a non-symlink directory");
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
      options.diagnose?.("skipping unknown workspace child");
      continue;
    }
    const candidate = resolve(root, entry.name);
    if (!candidate.startsWith(`${root}${sep}`)) throw new Error("Cleanup path escapes its configured root");
    const metadata = await lstat(candidate).catch((error: unknown) => {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
      throw error;
    });
    if (metadata === undefined) continue;
    if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
      options.diagnose?.("preserving non-directory workspace child");
      continue;
    }
    if (metadata.mtimeMs > cutoff) continue;
    if (!isQuarantineName && !(await hasControllerWorktreeMarker(root, entry.name))) {
      options.diagnose?.("preserving unmarked workspace child");
      continue;
    }
    const outcome = await options.reclaim(entry.name);
    if (outcome === "refused") {
      options.diagnose?.("preserving active or unresolved workspace child");
      continue;
    }
    if (outcome === "gone") continue;
    removed += 1;
  }
  return removed;
}

/** Removes stale immediate workspace children while refusing any root-relative escape. */
export async function cleanupStaleArtifacts(options: StaleArtifactCleanupOptions): Promise<StaleArtifactCleanupResult> {
  if (!Number.isFinite(options.maxAgeMs) || options.maxAgeMs < 0)
    throw new TypeError("maxAgeMs must be a finite non-negative number");
  const workspaceRoot = rootedDirectory(options.workspaceRoot, "workspaceRoot");
  const cutoff = (options.now ?? (() => new Date()))().getTime() - options.maxAgeMs;
  if (typeof options.reclaim !== "function") throw new TypeError("reclaim is required");
  pruneReviewDiagnostics(workspaceRoot, (options.now ?? (() => new Date()))().getTime());
  return { workspacesRemoved: await removeStaleChildren(workspaceRoot, cutoff, options) };
}

export interface LiveControllerWorktreeCleanupResult {
  readonly afterCheckoutName: string;
  readonly attempts: readonly {
    readonly checkoutName: string;
    readonly trigger: "lifecycle" | "terminal";
    readonly outcome: "deferred" | "refused" | "failed" | "reclaimed" | "gone";
    readonly error?: unknown;
  }[];
}

/** Age-independent catch-up, not filesystem discovery or permission to bypass a live owner. */
export async function cleanupLiveControllerWorktrees(options: {
  readonly workspaceRoot: string;
  readonly custody: ControllerWorktreeCustody;
  /** Current-worker barrier; custody additionally requires durable descendant-drain proof. */
  readonly isWorktreeReclaimable: (name: string) => boolean;
  readonly afterCheckoutName?: string;
  readonly limit?: number;
}): Promise<LiveControllerWorktreeCleanupResult> {
  const workspaceRoot = rootedDirectory(options.workspaceRoot, "workspaceRoot");
  const limit = options.limit ?? 50;
  const candidates = options.custody.listLiveCleanup(workspaceRoot, options.afterCheckoutName ?? "", limit);
  const attempts: LiveControllerWorktreeCleanupResult["attempts"][number][] = [];
  for (const candidate of candidates) {
    const identity = {
      checkoutName: candidate.checkoutName,
      trigger: candidate.lifecycleObservationId === undefined ? ("terminal" as const) : ("lifecycle" as const),
    };
    try {
      // No await separates the current-worker barrier and the durable, transactionally fenced claim.
      if (!options.isWorktreeReclaimable(candidate.checkoutName)) {
        attempts.push({ ...identity, outcome: "deferred" });
        continue;
      }
      const reclaim = options.custody.claimLiveCleanup(workspaceRoot, candidate);
      if (reclaim === undefined) {
        attempts.push({ ...identity, outcome: "deferred" });
        continue;
      }
      const marker = controllerWorktreeMarker({
        workspaceRoot,
        checkoutName: reclaim.checkoutName,
        headSha: reclaim.headSha,
        baseSha: reclaim.baseSha,
      });
      const outcome =
        marker.digest !== reclaim.markerDigest
          ? "refused"
          : await reclaimAuthorizedControllerWorktree({
              workspaceRoot,
              name: reclaim.checkoutName,
              quarantineName: reclaim.quarantineName,
              marker,
            });
      const recorded =
        outcome === "refused"
          ? options.custody.markPreserved(workspaceRoot, reclaim.checkoutName, reclaim.quarantineName)
          : options.custody.markReclaimed(workspaceRoot, reclaim.checkoutName, reclaim.quarantineName);
      if (!recorded) throw new Error("controller worktree cleanup outcome lost its custody fence");
      attempts.push({ ...identity, outcome: outcome === "removed" ? "reclaimed" : outcome });
    } catch (error) {
      // Operational failures keep REAPING authority recoverable, including after rename.
      attempts.push({ ...identity, outcome: "failed", error });
    }
  }
  return {
    afterCheckoutName: candidates.length === limit ? candidates[candidates.length - 1]!.checkoutName : "",
    attempts,
  };
}
