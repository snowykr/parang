import { findPublishedVerdict, publishVerdict, type PublishedVerdict } from "../github-user/publisher.js";
import type { GhGateway } from "../github-user/gh-gateway.js";
import type { HeadPullRequestRef, Verdict } from "../github-user/types.js";
import { withActionHeartbeat } from "./action-heartbeat.js";
import type { Repositories } from "../storage/repositories.js";

export type PublicationOutcome =
  | { readonly kind: "published"; readonly publication: PublishedVerdict }
  | { readonly kind: "reconciled"; readonly publication: PublishedVerdict }
  | { readonly kind: "ambiguous"; readonly error: unknown }
  | { readonly kind: "duplicate" }
  | { readonly kind: "stale" };
export type ConfirmedPublicationOutcome = Extract<PublicationOutcome, { readonly kind: "published" | "reconciled" }>;

export function publicationConfirmsVerdict(outcome: PublicationOutcome): outcome is ConfirmedPublicationOutcome {
  return outcome.kind === "published" || outcome.kind === "reconciled";
}

export interface PublicationDependencies {
  readonly repositories: Repositories;
  readonly repositoryId: string;
  readonly gateway: GhGateway;
  /** Must re-read the PR, exact head/base, draft state, CI, and effective policy/config. */
  readonly isCurrent: () => Promise<boolean>;
  readonly pr: HeadPullRequestRef;
  readonly body: string;
  /** Publish a PR comment rather than an unavailable self-review. */
  readonly commentOnSelfReview?: boolean;
  /** Overrides verdict-scoped deduplication for a distinct publication generation. */
  actionKey?: string;
  /** Durable job which owns this publication reservation. */
  jobId?: string;
}

/** Reserves one durable action; uncertain mutations are retained for marker reconciliation. */
export async function publishReview(verdict: Verdict, dependencies: PublicationDependencies): Promise<PublicationOutcome> {
  if (!await dependencies.isCurrent()) return { kind: "stale" };
  const { repositories, repositoryId, pr } = dependencies;
  const actionKey = dependencies.actionKey ?? `publish:${verdict}`;
  let reservation = repositories.reserveAction(repositoryId, pr.number, pr.headSha, actionKey, { body: dependencies.body }, undefined, dependencies.jobId);
  if (reservation === null) {
    // A lease may have expired after the external POST but before the durable
    // AMBIGUOUS transition. Demote only lease-expired reservations before
    // classifying this as a duplicate; live owners remain protected.
    repositories.reconcileExpiredLeases();
    const existing = await findPublishedVerdict(dependencies.gateway, verdict, pr, dependencies.body, dependencies.commentOnSelfReview);
    if (existing) {
      if (repositories.releaseAmbiguousActionReservation(repositoryId, pr.number, pr.headSha, actionKey)) {
        const recovered = repositories.reserveAction(repositoryId, pr.number, pr.headSha, actionKey, { body: dependencies.body }, undefined, dependencies.jobId);
        if (recovered === null) throw new Error(`Action reservation ${actionKey} cannot be recovered`);
        repositories.completeActionReservation(repositoryId, pr.number, pr.headSha, actionKey, recovered.claimToken);
      }
      return await dependencies.isCurrent() ? { kind: "reconciled", publication: existing } : { kind: "stale" };
    }
    if (!repositories.confirmAmbiguousActionAbsent(repositoryId, pr.number, pr.headSha, actionKey)) return { kind: "duplicate" };
    reservation = repositories.reserveAction(repositoryId, pr.number, pr.headSha, actionKey, { body: dependencies.body }, undefined, dependencies.jobId);
    if (reservation === null) return { kind: "duplicate" };
  }
  const claimToken = reservation.claimToken;
  try {
    if (!await dependencies.isCurrent()) {
      repositories.releaseActionReservation(repositoryId, pr.number, pr.headSha, actionKey, claimToken);
      return { kind: "stale" };
    }
    const existing = await findPublishedVerdict(dependencies.gateway, verdict, pr, dependencies.body, dependencies.commentOnSelfReview);
    if (existing) {
      repositories.completeActionReservation(repositoryId, pr.number, pr.headSha, actionKey, claimToken);
      return await dependencies.isCurrent() ? { kind: "reconciled", publication: existing } : { kind: "stale" };
    }
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      repositories.releaseActionReservation(repositoryId, pr.number, pr.headSha, actionKey, claimToken);
      return { kind: "stale" };
    }
    repositories.markActionAmbiguous(repositoryId, pr.number, pr.headSha, actionKey, claimToken);
    return { kind: "ambiguous", error };
  }
  try {
    repositories.heartbeatActionReservation(repositoryId, pr.number, pr.headSha, actionKey, claimToken);
    if (!await dependencies.isCurrent()) {
      repositories.releaseActionReservation(repositoryId, pr.number, pr.headSha, actionKey, claimToken);
      return { kind: "stale" };
    }
    const publication = await withActionHeartbeat(
      () => repositories.heartbeatActionReservation(repositoryId, pr.number, pr.headSha, actionKey, claimToken),
      async () => publishVerdict(dependencies.gateway, verdict, pr, dependencies.body, dependencies.commentOnSelfReview),
    );
    repositories.completeActionReservation(repositoryId, pr.number, pr.headSha, actionKey, claimToken);
    return await dependencies.isCurrent() ? { kind: "published", publication } : { kind: "stale" };
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      repositories.releaseActionReservation(repositoryId, pr.number, pr.headSha, actionKey, claimToken);
      return { kind: "stale" };
    }
    repositories.markActionAmbiguous(repositoryId, pr.number, pr.headSha, actionKey, claimToken);
    return { kind: "ambiguous", error };
  }
}
