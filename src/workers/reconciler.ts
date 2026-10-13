import { sha256Hex } from "../contracts/canonical.js";
import type {
  Repositories,
  ReviewTreeRepairCandidateV2,
  ReviewTreeRepairLaunchV2,
  ReviewTreeRepairWorkV2,
  StartupReconciliation,
} from "../storage/repositories.js";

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

export type NativeTreeRepairPreflight =
  | { readonly kind: "ready" }
  | { readonly kind: "owner_confirmation"; readonly reason: string };

export interface NativeTreeRepairDispatcherDependencies {
  readonly repositories: Repositories;
  readonly workerId: string;
  readonly limit?: number;
  /** Must validate immutable launch material before the repair work is bound or launched. */
  readonly preflight: (candidate: ReviewTreeRepairCandidateV2) => Promise<NativeTreeRepairPreflight>;
  /** Atomically binds the exact repair claim after successful preflight. */
  readonly bind: (work: ReviewTreeRepairWorkV2) => Promise<ReviewTreeRepairLaunchV2>;
  /** May launch only a preflighted, storage-bound same-tree repair claim. */
  readonly launch: (work: ReviewTreeRepairLaunchV2) => Promise<void>;
  readonly onOutcome?: (outcome: "launched" | "owner_confirmation" | "claim_lost") => void;
}

/**
 * Claims durable repair work only after immutable-material preflight.  A failed
 * preflight is terminalized by the host and never reaches a model or sandbox.
 */
export async function dispatchNativeTreeRepairs(dependencies: NativeTreeRepairDispatcherDependencies): Promise<void> {
  const limit = dependencies.limit ?? 25;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1_000)
    throw new TypeError("repair dispatch limit is invalid");
  if (dependencies.workerId.length === 0) throw new TypeError("repair worker ID is required");
  for (const candidate of dependencies.repositories.scanStrandedReviewTreesV2(limit)) {
    const work = dependencies.repositories.claimReviewTreeRepairWorkV2({
      treeId: candidate.treeId,
      launchId: candidate.launchId,
      workerId: dependencies.workerId,
    });
    if (work === undefined) {
      dependencies.onOutcome?.("claim_lost");
      continue;
    }
    const preflight = await dependencies.preflight(candidate);
    // Immutable preflight may be expensive. Re-establish the exact claim before
    // either terminalizing material or binding a successor; an expired claim is
    // reclaimable custody loss, never authority to fail the tree.
    if (!dependencies.repositories.renewReviewTreeRepairWorkClaimV2(work.id, work.claimToken)) {
      dependencies.onOutcome?.("claim_lost");
      continue;
    }
    if (preflight.kind === "owner_confirmation") {
      const detailDigest = sha256Hex(preflight.reason.slice(0, 1_000));
      try {
        dependencies.repositories.terminalizeReviewTreeRepairMaterialFailureV2({
          repairWorkId: work.id,
          claimToken: work.claimToken,
          detailDigest,
        });
        dependencies.onOutcome?.("owner_confirmation");
      } catch {
        // Another exact owner may have terminalized the idempotent repair first.
        dependencies.onOutcome?.("claim_lost");
      }
      continue;
    }
    let launch: ReviewTreeRepairLaunchV2;
    try {
      launch = await dependencies.bind(work);
      if (
        launch.id !== work.id ||
        launch.treeId !== candidate.treeId ||
        launch.launchId !== candidate.launchId ||
        launch.claimToken !== work.claimToken
      ) {
        throw new Error("repair bind returned a different exact work claim");
      }
    } catch {
      // A bind CAS or lease race is custody loss. Material incompatibility must
      // be authenticated by preflight above, while this path remains reclaimable.
      dependencies.onOutcome?.("claim_lost");
      continue;
    }
    // A bound launch can fail for live infrastructure reasons (for example,
    // an unavailable sandbox runtime). Do not recast that as invalid durable
    // authority: startup must remain in safe mode and retain the exact claim.
    await dependencies.launch(launch);
    dependencies.onOutcome?.("launched");
  }
}
