import { mergeExactHead, type MergeResult } from "../github-user/merge.js";
import { publicationConfirmsVerdict, type PublicationOutcome } from "./publication.js";
import type { CommandRunner, GitHubUserCredential, HeadPullRequestRef, MergeMethod } from "../github-user/types.js";
import type { Repositories } from "../storage/repositories.js";
import { withActionHeartbeat } from "./action-heartbeat.js";

export type MergeWorkerOutcome =
  | { readonly kind: "merged"; readonly result: MergeResult }
  | { readonly kind: "rejected"; readonly result: MergeResult }
  | { readonly kind: "ambiguous"; readonly result: MergeResult }
  | { readonly kind: "duplicate" }
  | { readonly kind: "stale" }
  | { readonly kind: "review_only" };

export interface MergeDependencies {
  readonly repositories: Repositories;
  readonly repositoryId: string;
  readonly credential: GitHubUserCredential;
  readonly runner: CommandRunner;
  readonly pr: HeadPullRequestRef;
  readonly method: MergeMethod;
  readonly reviewOnly: boolean;
  /** Re-checks the current head, exact-head PASSED CI, protection and user authority. */
  readonly canMergeCurrentHead: () => Promise<boolean>;
  /** When supplied by orchestration, merge requires a durable matching publication. */
  readonly publication?: PublicationOutcome;
}

/** Makes one guarded stock-gh merge attempt. Ambiguous results are durable and intentionally never retried. */
export async function mergeReview(dependencies: MergeDependencies): Promise<MergeWorkerOutcome> {
  if (dependencies.reviewOnly) return { kind: "review_only" };
  if (dependencies.publication !== undefined && !publicationConfirmsVerdict(dependencies.publication)) return { kind: "stale" };
  if (!await dependencies.canMergeCurrentHead()) return { kind: "stale" };
  const actionKey = "merge";
  const { repositories, repositoryId, pr } = dependencies;
  const reservation = repositories.reserveAction(repositoryId, pr.number, pr.headSha, actionKey);
  if (reservation === null) return { kind: "duplicate" };
  const claimToken = reservation.claimToken;
  repositories.heartbeatActionReservation(repositoryId, pr.number, pr.headSha, actionKey, claimToken);
  try {
    if (!await dependencies.canMergeCurrentHead()) {
      repositories.releaseActionReservation(repositoryId, pr.number, pr.headSha, actionKey, claimToken);
      return { kind: "stale" };
    }
    const result = await withActionHeartbeat(
      () => repositories.heartbeatActionReservation(repositoryId, pr.number, pr.headSha, actionKey, claimToken),
      async () => mergeExactHead(dependencies.credential, dependencies.runner, pr, dependencies.method),
    );
    if (result.status === "ambiguous") {
      repositories.markActionAmbiguous(repositoryId, pr.number, pr.headSha, actionKey, claimToken);
      repositories.appendAudit(repositoryId, "merge_ambiguous", pr.headSha, { status: result.status });
      return { kind: "ambiguous", result };
    }
    repositories.completeActionReservation(repositoryId, pr.number, pr.headSha, actionKey, claimToken);
    return result.status === "merged" ? { kind: "merged", result } : { kind: "rejected", result };
  } catch (error) {
    repositories.markActionAmbiguous(repositoryId, pr.number, pr.headSha, actionKey, claimToken);
    repositories.appendAudit(repositoryId, "merge_ambiguous", pr.headSha, { status: "threw" });
    throw error;
  }
}
