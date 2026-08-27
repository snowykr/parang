import type { Dirent, Stats } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { resolve, sep } from "node:path";
import type { RepositoryConfig } from "../config/types.js";
import type { JsonValue } from "../contracts/canonical.js";
import {
  finishControllerWorktreeReclaim,
  isControllerWorktreeQuarantineName,
  parseControllerWorktreeName,
  reclaimControllerWorktree,
  type ParsedControllerWorktreeName,
} from "./gjc-controller-worktree.js";

export interface ControllerWorktreeSessionEvidence {
  readonly id: string;
  readonly state: string;
  readonly jobId: string | null;
  readonly finishedAt: string | null;
}

export interface ControllerWorktreeEvidence {
  readonly sessions: readonly ControllerWorktreeSessionEvidence[];
  readonly liveJobIds: readonly string[];
}

export interface ControllerWorktreeRecoveryRepositories {
  readonly listEnabledRepositories: () => readonly Pick<RepositoryConfig, "id" | "owner" | "name">[];
  readonly controllerWorktreeEvidence: (repositoryId: string, pullRequestNumber: number, generation: number) => ControllerWorktreeEvidence;
  readonly appendAudit: (repositoryId: string | null, eventType: string, subject: string, detail: JsonValue) => void;
}

export interface ControllerWorktreeRecoveryDependencies {
  readonly workspaceRoot: string;
  readonly repositories: ControllerWorktreeRecoveryRepositories;
  readonly isActive: (path: string) => boolean;
  readonly diagnose: (error: unknown) => void;
  readonly only?: (parsed: ParsedControllerWorktreeName) => boolean;
  readonly onDecision?: (outcome: "removed" | "active" | "ambiguous" | "refused" | "failed") => void;
}

export interface ControllerWorktreeRecoveryResult {
  readonly removed: number;
  readonly kept: number;
  readonly ambiguous: number;
}

export type ControllerWorktreeOwnership = "active" | "ambiguous" | "stale" | "refused";

const TERMINAL_SESSION_STATES = new Set(["SUCCEEDED", "FAILED", "CANCELLED"]);

function rootedDirectory(path: string): string {
  const root = resolve(path);
  if (root !== path || !root.startsWith(sep)) throw new TypeError("workspace root must be an absolute normalized path");
  return root;
}

function repositoryForName(repositories: ControllerWorktreeRecoveryRepositories, parsed: ParsedControllerWorktreeName): Pick<RepositoryConfig, "id" | "owner" | "name"> | undefined {
  const repositoryKey = `${parsed.owner}-${parsed.name}`;
  const matches = repositories.listEnabledRepositories().filter((repository) => `${repository.owner}-${repository.name}` === repositoryKey);
  return matches.length === 1 ? matches[0] : undefined;
}

export function classifyControllerWorktreeOwnership(
  path: string,
  evidence: ControllerWorktreeEvidence | undefined,
  isActive: (path: string) => boolean,
  ignoredSessionId?: string,
  ignoredJobId?: string,
): ControllerWorktreeOwnership {
  if (isActive(path)) return "active";
  if (evidence === undefined) return "refused";
  const sessions = evidence.sessions.filter((session) => session.id !== ignoredSessionId);
  const liveJobIds = evidence.liveJobIds.filter((jobId) => jobId !== ignoredJobId);
  // Native review trees do not create a legacy review_sessions row. A live
  // review job is sufficient durable ownership and must protect its exact-head
  // worktree from the periodic legacy workspace reclaimer.
  if (liveJobIds.length > 0) return "active";
  const nonTerminal = sessions.some((session) => !TERMINAL_SESSION_STATES.has(session.state));
  if (nonTerminal) return "ambiguous";
  return "stale";
}

function audit(
  repositories: ControllerWorktreeRecoveryRepositories,
  repositoryId: string | null,
  parsedName: string,
  detail: Record<string, JsonValue>,
): void {
  repositories.appendAudit(repositoryId, "controller.worktree.reclaim", parsedName, detail);
}

/**
 * Reconciles only controller worktrees in the configured root. Unknown root
 * children and symlinks are intentionally left untouched.
 */
export async function reconcileControllerWorkspaces(
  dependencies: ControllerWorktreeRecoveryDependencies,
): Promise<ControllerWorktreeRecoveryResult> {
  const root = rootedDirectory(dependencies.workspaceRoot);
  let rootMetadata: Stats;
  try { rootMetadata = await lstat(root); } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return { removed: 0, kept: 0, ambiguous: 0 };
    throw error;
  }
  if (rootMetadata.isSymbolicLink() || !rootMetadata.isDirectory()) throw new Error("workspace root must be a non-symlink directory");
  let entries: Dirent[];
  try { entries = await readdir(root, { withFileTypes: true }); } catch (error) {
    dependencies.diagnose(error);
    return { removed: 0, kept: 0, ambiguous: 0 };
  }
  let removed = 0;
  let kept = 0;
  let ambiguous = 0;
  for (const entry of entries) {
    if (entry.isSymbolicLink() || (!entry.isDirectory() && !entry.isFile())) continue;
    const path = resolve(root, entry.name);
    if (!path.startsWith(`${root}${sep}`)) {
      dependencies.diagnose(new Error("Controller worktree path escapes its configured root"));
      continue;
    }
    if (entry.name.startsWith(".reaping-")) {
      if (!entry.isDirectory() || !isControllerWorktreeQuarantineName(entry.name)) continue;
      try {
        // A quarantine is created only after the candidate's .git structural
        // proof and an atomic rename. Keep the same proof on restart.
        const gitEntry = await lstat(resolve(path, ".git"));
        if (!gitEntry.isDirectory() && !gitEntry.isFile()) continue;
        if (await finishControllerWorktreeReclaim(root, entry.name)) {
          removed += 1;
          dependencies.onDecision?.("removed");
        }
      } catch (error) {
        dependencies.diagnose(error);
        dependencies.onDecision?.("failed");
        kept += 1;
      }
      continue;
    }
    const parsed = parseControllerWorktreeName(entry.name);
    if (parsed === undefined || !entry.isDirectory()) continue;
    if (dependencies.only !== undefined && !dependencies.only(parsed)) continue;
    const repository = repositoryForName(dependencies.repositories, parsed);
    if (repository === undefined) {
      audit(dependencies.repositories, null, entry.name, { classification: "refused", outcome: "kept", reason: "repository identity is missing or ambiguous" });
      dependencies.onDecision?.("refused");
      kept += 1;
      continue;
    }
    let evidence: ControllerWorktreeEvidence;
    try {
      evidence = dependencies.repositories.controllerWorktreeEvidence(repository.id, parsed.pullRequestNumber, parsed.generation);
    } catch (error) {
      dependencies.diagnose(error);
      audit(dependencies.repositories, repository.id, entry.name, { classification: "refused", outcome: "failed" });
      dependencies.onDecision?.("failed");
      kept += 1;
      continue;
    }
    const ownership = classifyControllerWorktreeOwnership(path, evidence, dependencies.isActive);
    const sessionStates = evidence.sessions.map((session) => session.state);
    if (ownership === "active") {
      audit(dependencies.repositories, repository.id, entry.name, { classification: "active", outcome: "kept", sessionStates, liveJobIds: [...evidence.liveJobIds] });
      dependencies.onDecision?.("active");
      kept += 1;
      continue;
    }
    if (ownership === "ambiguous") {
      audit(dependencies.repositories, repository.id, entry.name, { classification: "ambiguous", outcome: "kept", sessionStates, liveJobIds: [...evidence.liveJobIds] });
      dependencies.onDecision?.("ambiguous");
      kept += 1;
      ambiguous += 1;
      continue;
    }
    try {
      const outcome = await reclaimControllerWorktree({ workspaceRoot: root, name: entry.name });
      if (outcome === "removed" || outcome === "gone") removed += 1;
      else kept += 1;
      dependencies.onDecision?.(outcome === "removed" ? "removed" : outcome === "gone" ? "removed" : "refused");
      audit(dependencies.repositories, repository.id, entry.name, { classification: ownership, outcome, sessionStates, liveJobIds: [...evidence.liveJobIds] });
    } catch (error) {
      dependencies.diagnose(error);
      audit(dependencies.repositories, repository.id, entry.name, { classification: ownership, outcome: "failed", sessionStates, liveJobIds: [...evidence.liveJobIds] });
      dependencies.onDecision?.("failed");
      kept += 1;
    }
  }
  return { removed, kept, ambiguous };
}

/** Reconciles only the controller worktrees belonging to a closed pull request. */
export async function reconcileClosedControllerWorkspaces(
  dependencies: Omit<ControllerWorktreeRecoveryDependencies, "only">,
  repository: Pick<RepositoryConfig, "owner" | "name">,
  pullRequestNumber: number,
): Promise<ControllerWorktreeRecoveryResult> {
  return reconcileControllerWorkspaces({
    ...dependencies,
    only: (parsed) => `${parsed.owner}-${parsed.name}` === `${repository.owner}-${repository.name}` && parsed.pullRequestNumber === pullRequestNumber,
  });
}
