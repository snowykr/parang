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
import { evictInactiveRepositoryCaches, repositoryCacheDirectoryName } from "../runtime/repository-object-cache.js";
import { pruneReviewDiagnostics, reviewDiagnosticsDirectoryName } from "../runtime/review-diagnostic-store.js";
import type {
  AuthorizedControllerWorktreeReclaim,
  ControllerWorktreeCustody,
  OperatorReleaseClaim,
} from "../storage/controller-worktree-custody.js";

export interface StaleArtifactCleanupOptions {
  readonly workspaceRoot: string;
  readonly maxAgeMs: number;
  /** Durable custody authorizes and performs each reaping decision. */
  readonly reclaim: (name: string) => Promise<"removed" | "gone" | "refused">;
  /**
   * Whether custody holds this checkout or quarantine name for the operator.
   * A held tree is passed silently whatever its marker or path shows; this
   * scan does not take over an operator release.
   */
  readonly isHeld?: (name: string) => boolean;
  readonly now?: () => Date;
  readonly diagnose?: (message: string) => void;
}

export interface StaleArtifactCleanupResult {
  readonly workspacesRemoved: number;
}

const sharedWorkspaceChildren: ReadonlySet<string> = new Set([
  repositoryCacheDirectoryName,
  reviewDiagnosticsDirectoryName,
  ".gjc",
]);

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
  options: Pick<StaleArtifactCleanupOptions, "reclaim" | "diagnose" | "isHeld">,
  onFailure?: (name: string, error: unknown, reclaimAttempted: boolean) => void,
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
  const failures: unknown[] = [];
  const state = { reclaimAttempted: false };
  for (const entry of entries) {
    state.reclaimAttempted = false;
    try {
      removed += await removeStaleChild(root, entry, cutoff, options, state);
    } catch (error) {
      if (!onFailure) throw error;
      onFailure(entry.name, error, state.reclaimAttempted);
      failures.push(error);
    }
  }
  if (failures.length > 0) throw new AggregateError(failures, "stale workspace cleanup failed");
  return removed;
}

async function removeStaleChild(
  root: string,
  entry: Dirent,
  cutoff: number,
  options: Pick<StaleArtifactCleanupOptions, "reclaim" | "diagnose" | "isHeld">,
  state: { reclaimAttempted: boolean },
): Promise<number> {
  const isControllerName = parseControllerWorktreeName(entry.name) !== undefined;
  const isQuarantineName = isControllerWorktreeQuarantineName(entry.name);
  const isNativeFactsName = /^\.review-tree-facts-review-tree-[0-9a-f]{64}$/.test(entry.name);
  // Native facts are reconciled with their durable tree by the custody worker.
  // Generic age-based cleanup has no tree authority and must leave them alone.
  if (isNativeFactsName) return 0;
  // The shared object cache, the retained review diagnostics (pruned by their
  // own retention) and the shared GJC directory are not review checkouts and
  // have no custody.
  if (sharedWorkspaceChildren.has(entry.name)) return 0;
  if (!isControllerName && !isQuarantineName) {
    options.diagnose?.("skipping unknown workspace child");
    return 0;
  }
  if (options.isHeld?.(entry.name) === true) return 0;
  const candidate = resolve(root, entry.name);
  if (!candidate.startsWith(`${root}${sep}`)) throw new Error("Cleanup path escapes its configured root");
  const metadata = await lstat(candidate).catch((error: unknown) => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  });
  if (metadata === undefined) return 0;
  if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
    options.diagnose?.("preserving non-directory workspace child");
    return 0;
  }
  if (metadata.mtimeMs > cutoff) return 0;
  if (!isQuarantineName && !(await hasControllerWorktreeMarker(root, entry.name))) {
    options.diagnose?.("preserving unmarked workspace child");
    return 0;
  }
  state.reclaimAttempted = true;
  const outcome = await options.reclaim(entry.name);
  if (outcome === "refused") {
    options.diagnose?.("preserving active or unresolved workspace child");
    return 0;
  }
  if (outcome === "gone") return 0;
  return 1;
}

function validateStaleCleanup(options: StaleArtifactCleanupOptions): { workspaceRoot: string; cutoff: number } {
  if (!Number.isFinite(options.maxAgeMs) || options.maxAgeMs < 0)
    throw new TypeError("maxAgeMs must be a finite non-negative number");
  const workspaceRoot = rootedDirectory(options.workspaceRoot, "workspaceRoot");
  const cutoff = (options.now ?? (() => new Date()))().getTime() - options.maxAgeMs;
  if (typeof options.reclaim !== "function") throw new TypeError("reclaim is required");
  return { workspaceRoot, cutoff };
}

/**
 * Runs the workspace scan, then inactive-cache eviction even when the scan
 * failed. Either failure is thrown as is; both together are aggregated.
 */
async function withCacheEviction(
  workspaceRoot: string,
  options: StaleArtifactCleanupOptions,
  scan: () => Promise<number>,
): Promise<StaleArtifactCleanupResult> {
  const failures: unknown[] = [];
  let workspacesRemoved = 0;
  try {
    workspacesRemoved = await scan();
  } catch (error) {
    failures.push(error);
  }
  try {
    await evictInactiveRepositoryCaches(workspaceRoot, (options.now ?? (() => new Date()))().getTime());
  } catch (error) {
    failures.push(error);
  }
  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) throw new AggregateError(failures, "stale workspace cleanup and cache eviction failed");
  return { workspacesRemoved };
}

/** Scans workspaces using the custody-authorized reaper without global diagnostic pruning. */
export async function cleanupStaleWorkspaces(
  options: StaleArtifactCleanupOptions,
  onFailure: (name: string, error: unknown, reclaimAttempted: boolean) => void,
): Promise<StaleArtifactCleanupResult> {
  const { workspaceRoot, cutoff } = validateStaleCleanup(options);
  return await withCacheEviction(workspaceRoot, options, () =>
    removeStaleChildren(workspaceRoot, cutoff, options, onFailure),
  );
}

/** Removes stale immediate workspace children while refusing any root-relative escape. */
export async function cleanupStaleArtifacts(options: StaleArtifactCleanupOptions): Promise<StaleArtifactCleanupResult> {
  const { workspaceRoot, cutoff } = validateStaleCleanup(options);
  pruneReviewDiagnostics(workspaceRoot, (options.now ?? (() => new Date()))().getTime());
  return await withCacheEviction(workspaceRoot, options, () => removeStaleChildren(workspaceRoot, cutoff, options));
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

export type HeldControllerWorktreeRelease =
  | "reclaimed"
  | "gone"
  | "refused"
  | Exclude<OperatorReleaseClaim["kind"], "authorized">;

/**
 * The operator path for a held checkout (`parang worktree release`). It removes
 * only the exact tree whose marker matches the custody record; a mismatch keeps
 * it PRESERVED for inspection. An interruption leaves the exact grant REAPING
 * and available to another explicit release.
 */
export async function releaseHeldControllerWorktree(options: {
  readonly workspaceRoot: string;
  readonly custody: ControllerWorktreeCustody;
  readonly checkoutName: string;
}): Promise<HeldControllerWorktreeRelease> {
  const workspaceRoot = rootedDirectory(options.workspaceRoot, "workspaceRoot");
  let retry: AuthorizedControllerWorktreeReclaim | undefined;
  for (;;) {
    const claim = options.custody.claimOperatorRelease(workspaceRoot, options.checkoutName, retry?.quarantineName);
    if (claim.kind !== "authorized") {
      if (retry !== undefined && claim.kind === "not_held" && options.custody.reclaimSettlement(retry) === "RECLAIMED")
        return "gone";
      return claim.kind;
    }
    const { reclaim } = claim;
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
    if (recorded) return outcome === "removed" ? "reclaimed" : outcome;

    const settled = options.custody.reclaimSettlement(reclaim);
    if (settled === "RECLAIMED") return outcome === "removed" ? "reclaimed" : "gone";
    if (settled !== "PRESERVED") return "changed";
    if (outcome === "refused") return "refused";
    // A competing reaper may have refused a tree while we removed it. Recheck
    // the filesystem once after reauthorizing the same grant, not a new path.
    if (retry !== undefined) return "changed";
    retry = reclaim;
  }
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
      if (recorded) {
        attempts.push({ ...identity, outcome: outcome === "removed" ? "reclaimed" : outcome });
        continue;
      }
      const settled = options.custody.reclaimSettlement(reclaim);
      if (settled === undefined) throw new Error("controller worktree cleanup outcome lost its custody fence");
      attempts.push({ ...identity, outcome: settled === "RECLAIMED" ? "gone" : "refused" });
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
