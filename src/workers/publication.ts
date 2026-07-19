import { findPublishedVerdict, publishRequestChanges, publishVerdict, type PublishedVerdict } from "../github-user/publisher.js";
import type { GhGateway } from "../github-user/gh-gateway.js";
import type { HeadPullRequestRef, PullRequestRef, Verdict } from "../github-user/types.js";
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
  /** Must re-read the PR and exact-head CI, not use a cached webhook payload. */
  readonly isCurrent: () => Promise<boolean>;
  readonly pr: HeadPullRequestRef;
  readonly body: string;
  /** Overrides verdict-scoped deduplication for a distinct publication generation. */
  readonly actionKey?: string;
}

/** Reserves one durable action; uncertain mutations are retained for marker reconciliation. */
export async function publishReview(verdict: Verdict, dependencies: PublicationDependencies): Promise<PublicationOutcome> {
  if (!await dependencies.isCurrent()) return { kind: "stale" };
  const { repositories, repositoryId, pr } = dependencies;
  const actionKey = dependencies.actionKey ?? `publish:${verdict}`;
  let reservation = repositories.reserveAction(repositoryId, pr.number, pr.headSha, actionKey, { body: dependencies.body });
  if (reservation === null) {
    const existing = await findPublishedVerdict(dependencies.gateway, verdict, pr, dependencies.body);
    if (existing) {
      if (repositories.releaseAmbiguousActionReservation(repositoryId, pr.number, pr.headSha, actionKey)) {
        const recovered = repositories.reserveAction(repositoryId, pr.number, pr.headSha, actionKey, { body: dependencies.body });
        if (recovered === null) throw new Error(`Action reservation ${actionKey} cannot be recovered`);
        repositories.completeActionReservation(repositoryId, pr.number, pr.headSha, actionKey, recovered.claimToken);
      }
      return { kind: "reconciled", publication: existing };
    }
    if (!repositories.releaseAmbiguousActionReservation(repositoryId, pr.number, pr.headSha, actionKey)) return { kind: "duplicate" };
    reservation = repositories.reserveAction(repositoryId, pr.number, pr.headSha, actionKey, { body: dependencies.body });
    if (reservation === null) return { kind: "duplicate" };
  }
  const claimToken = reservation.claimToken;
  try {
    const existing = await findPublishedVerdict(dependencies.gateway, verdict, pr, dependencies.body);
    if (existing) {
      repositories.completeActionReservation(repositoryId, pr.number, pr.headSha, actionKey, claimToken);
      return { kind: "reconciled", publication: existing };
    }
  } catch (error) {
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
      async () => verdict === "REQUEST_CHANGES"
        ? publishRequestChanges(dependencies.gateway, pr, dependencies.body)
        : publishVerdict(dependencies.gateway, verdict, pr as PullRequestRef, dependencies.body),
    );
    repositories.completeActionReservation(repositoryId, pr.number, pr.headSha, actionKey, claimToken);
    return { kind: "published", publication };
  } catch (error) {
    repositories.markActionAmbiguous(repositoryId, pr.number, pr.headSha, actionKey, claimToken);
    return { kind: "ambiguous", error };
  }
}
