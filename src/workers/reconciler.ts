import type { Repositories, StartupReconciliation } from "../storage/repositories.js";

export interface StartupReconcilerDependencies {
  readonly repositories: Repositories;
  readonly at?: string;
}

/** Runs during normal worker operation to reclaim only expired or legacy leases. */
export function reconcileExpiredLeases(dependencies: StartupReconcilerDependencies): StartupReconciliation {
  return dependencies.repositories.reconcileExpiredLeases(dependencies.at);
}
