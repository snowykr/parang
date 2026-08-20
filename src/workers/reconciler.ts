import type { Repositories, StartupReconciliation } from "../storage/repositories.js";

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
