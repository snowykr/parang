import type { PullRequestRef } from "../github-user/types.js";
import type { Repositories, StartupReconciliation } from "../storage/repositories.js";

export type ReconciliationOutcome =
  | { readonly kind: "merged" }
  | { readonly kind: "open" }
  | { readonly kind: "closed_unmerged" }
  | { readonly kind: "unknown" };

export interface MergeObservation {
  readonly state: "OPEN" | "CLOSED" | "MERGED" | "UNKNOWN";
  readonly headSha: string;
}

export interface StartupReconcilerDependencies {
  readonly repositories: Repositories;
  readonly at?: string;
}

/**
 * Must run before workers claim work. External actions are deliberately retained
 * as AMBIGUOUS for read-only observation, never retried here.
 */
export function reconcileStartup(dependencies: StartupReconcilerDependencies): StartupReconciliation {
  return dependencies.repositories.reconcileStartup(dependencies.at);
}
/** Runs during normal worker operation to reclaim only expired or legacy leases. */
export function reconcileExpiredLeases(dependencies: StartupReconcilerDependencies): StartupReconciliation {
  return dependencies.repositories.reconcileExpiredLeases(dependencies.at);
}
export interface ReconcilerDependencies {
  readonly repositories: Repositories;
  readonly repositoryId: string;
  readonly pr: PullRequestRef;
  /** Read-only observation only. This contract intentionally cannot issue a merge command. */
  readonly observe: (pr: PullRequestRef) => Promise<MergeObservation>;
}

/** Records the observed post-ambiguous state. It never reserves or retries a merge action. */
export async function reconcileMerge(dependencies: ReconcilerDependencies): Promise<ReconciliationOutcome> {
  const observation = await dependencies.observe(dependencies.pr);
  const kind: ReconciliationOutcome["kind"] = observation.state === "MERGED"
    ? "merged"
    : observation.state === "OPEN"
      ? "open"
      : observation.state === "CLOSED"
        ? "closed_unmerged"
        : "unknown";
  if (kind !== "unknown") {
    dependencies.repositories.reconcileMergeAction(
      dependencies.repositoryId,
      dependencies.pr.number,
      observation.headSha,
      observation.state,
      kind,
    );
  }
  return { kind };
}
