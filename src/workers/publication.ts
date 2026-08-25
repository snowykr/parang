import { findPublishedVerdict, publishVerdict, PublicationFailure, type MutationTargetVerifier, type PublishedVerdict } from "../github-user/publisher.js";
import type { GhGateway } from "../github-user/gh-gateway.js";
import type { HeadPullRequestRef, Verdict } from "../github-user/types.js";
import { classifyGhError, isTransientGhError } from "../github-user/rate-limit.js";
import { withActionHeartbeat } from "./action-heartbeat.js";
import type { Repositories } from "../storage/repositories.js";
import type { JsonValue } from "../contracts/canonical.js";
import { makeDescriptionSnapshotKey, publicationDescriptionIdentityIsCurrent, type PublicationDescriptionIdentityInput } from "../storage/repository-types.js";

export type PublicationOutcome =
  | { readonly kind: "published"; readonly publication: PublishedVerdict; readonly code: "publication_confirmed"; readonly detail?: JsonValue }
  | { readonly kind: "reconciled"; readonly publication: PublishedVerdict; readonly code: "publication_reconciled"; readonly detail?: JsonValue }
  | { readonly kind: "ambiguous"; readonly error: unknown; readonly code: "publication_ambiguous"; readonly detail?: JsonValue }
  | { readonly kind: "duplicate"; readonly code: "publication_duplicate_active"; readonly detail?: JsonValue }
  | { readonly kind: "deferred"; readonly error?: unknown; readonly code: "github_rate_limited" | "publication_prepost_transient"; readonly retryNotBefore?: string; readonly detail?: JsonValue }
  | { readonly kind: "stale"; readonly code: "head_changed" | "base_changed" | "description_changed" | "request_not_active" | "review_config_changed" | "controller_policy_changed" | "ci_running" | "ci_not_authorized" | "publication_marker_absent" | "self_review_unpublishable"; readonly detail?: JsonValue };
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
  readonly currentDisposition?: () => Promise<Extract<PublicationOutcome, { readonly kind: "stale" }>["code"] | undefined>;
  readonly pr: HeadPullRequestRef;
  readonly body: string;
  /** Publish a PR comment rather than an unavailable self-review. */
  readonly commentOnSelfReview?: boolean;
  /** Allow explicit manual draft reviews to fall back to an issue comment. */
  readonly allowDraft?: boolean;
  /** Host-owned coherent verifier; its returned target is posted immediately. */
  readonly verifyMutationTarget?: MutationTargetVerifier;
  /** Overrides verdict-scoped deduplication for a distinct publication generation. */
  actionKey?: string;
  /** Durable job which owns this publication reservation. */
  jobId?: string;
  /** Stable evidence epoch persisted with the publication intent/reservation. */
  evidenceEpoch?: string;
  readonly requestEpoch?: string;
  readonly ciFingerprint?: string;
  readonly baseSha?: string;
  readonly reviewConfigId?: string;
  readonly policyDigest?: string;
  readonly publicationIntentId?: string;
  /** Complete sealed description identity for a fresh publication boundary. */
  readonly descriptionIdentity?: PublicationDescriptionIdentityInput;
  /** Flat aliases accepted at the publication boundary for the same tuple. */
  readonly snapshotKey?: string;
  readonly observedDescriptionDigest?: string;
  readonly projectionDigest?: string;
}

async function staleCode(dependencies: PublicationDependencies, fallback: Extract<PublicationOutcome, { readonly kind: "stale" }>["code"]): Promise<Extract<PublicationOutcome, { readonly kind: "stale" }>["code"]> {
  try {
    return await dependencies.currentDisposition?.() ?? fallback;
  } catch {
    return fallback;
  }
}

function boundedError(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/[\u0000-\u001F\u007F]/g, " ").trim().slice(0, 2_000) || "Unknown publication failure";
}

function retryNotBefore(error: unknown): string | undefined {
  const classified = classifyGhError(error);
  return classified?.retryAtMs === undefined ? undefined : new Date(classified.retryAtMs).toISOString();
}

function transientOutcome(error: unknown): Extract<PublicationOutcome, { readonly kind: "deferred" }> {
  const classified = classifyGhError(error);
  const retryAt = retryNotBefore(error);
  return {
    kind: "deferred",
    error,
    code: classified === undefined ? "publication_prepost_transient" : "github_rate_limited",
    ...(retryAt === undefined ? {} : { retryNotBefore: retryAt }),
    detail: { phase: "publication", code: classified ? "github_rate_limited" : "publication_prepost_transient", error: boundedError(error) },
  };
}

function preflightStale(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return error instanceof PublicationFailure && error.phase === "preflight" && /(?:pull request changed|changed before|mutation target|no longer active|claim is no longer live|configuration changed|policy changed|CI authorization changed|description changed|\bclosed\b|\bdraft\b|\bhead(?:\s|$)|\bbase(?:\s|$))/i.test(message);
}
function preflightStaleCode(error: unknown): Extract<PublicationOutcome, { readonly kind: "stale" }>['code'] | undefined {
  if (!preflightStale(error)) return undefined;
  const message = error instanceof Error ? error.message : String(error);
  if (/description changed/i.test(message)) return "description_changed";
  if (/base(?:\s|$)/i.test(message)) return "base_changed";
  if (/request|no longer active|claim is no longer live/i.test(message)) return "request_not_active";
  if (/CI authorization|CI .*current|ci .*changed|not authorized/i.test(message)) return "ci_not_authorized";
  if (/configuration changed/i.test(message)) return "review_config_changed";
  if (/policy changed/i.test(message)) return "controller_policy_changed";
  return "head_changed";
}
function selfReviewUnpublishable(error: unknown): boolean {
  return error instanceof PublicationFailure && error.phase === "preflight" && /self-review issue comments cannot be bound to an exact commit/i.test(error.message);
}
function transientFailure(error: unknown): boolean {
  if (isTransientGhError(error)) return true;
  if (classifyGhError(error) !== undefined) return true;
  if (!(error instanceof PublicationFailure) || error.cause === undefined) return false;
  return isTransientGhError(error.cause) || classifyGhError(error.cause) !== undefined;
}

/** Reserves one durable action; uncertain mutations are retained for marker reconciliation. */
export async function publishReview(verdict: Verdict, dependencies: PublicationDependencies): Promise<PublicationOutcome> {
  const identity = dependencies.descriptionIdentity ?? (dependencies.snapshotKey !== undefined && dependencies.observedDescriptionDigest !== undefined && dependencies.projectionDigest !== undefined
    ? { snapshotKey: dependencies.snapshotKey, observedDescriptionDigest: dependencies.observedDescriptionDigest, projectionDigest: dependencies.projectionDigest }
    : undefined);
  if (identity !== undefined && (dependencies.baseSha === undefined || !publicationDescriptionIdentityIsCurrent({
    observedDescriptionDigest: identity.observedDescriptionDigest,
    projectionDigest: identity.projectionDigest,
    descriptionSnapshotKey: identity.snapshotKey,
  }) || identity.snapshotKey !== makeDescriptionSnapshotKey({ repositoryId: dependencies.repositoryId, pullRequestNumber: dependencies.pr.number, headSha: dependencies.pr.headSha, baseSha: dependencies.baseSha, observedDescriptionDigest: identity.observedDescriptionDigest }))) {
    return { kind: "stale", code: "description_changed", detail: { phase: "publication", code: "description_changed", reason: "Publication identity is incomplete or not sealed to this exact head." } };
  }
  try {
    if (!await dependencies.isCurrent()) {
      const code = await staleCode(dependencies, "request_not_active");
      return { kind: "stale", code, detail: { phase: "publication", code } };
    }
  } catch (error) {
    if (transientFailure(error)) return transientOutcome(error instanceof PublicationFailure ? error.cause ?? error : error);
    return { kind: "deferred", error, code: "publication_prepost_transient", detail: { phase: "publication", code: "publication_prepost_transient", error: boundedError(error) } };
  }
  const { repositories, repositoryId, pr } = dependencies;
  const actionKey = dependencies.actionKey ?? (dependencies.evidenceEpoch === undefined ? `publish:${verdict}` : `publish:${verdict}:${dependencies.evidenceEpoch}`);
  const reservationDetail = { body: dependencies.body, ...(identity === undefined ? {} : { snapshotKey: identity.snapshotKey, observedDescriptionDigest: identity.observedDescriptionDigest, projectionDigest: identity.projectionDigest }), ...(dependencies.evidenceEpoch === undefined ? {} : { evidenceEpoch: dependencies.evidenceEpoch }), ...(dependencies.requestEpoch === undefined ? {} : { requestEpoch: dependencies.requestEpoch }), ...(dependencies.ciFingerprint === undefined ? {} : { ciFingerprint: dependencies.ciFingerprint }) } as const;
  let reservation = repositories.reserveAction(repositoryId, pr.number, pr.headSha, actionKey, reservationDetail, undefined, dependencies.jobId, dependencies.evidenceEpoch, identity);
  if (reservation === null) {
    // A lease may have expired after the external POST but before the durable
    // AMBIGUOUS transition. Demote only lease-expired reservations before
    // classifying this as a duplicate; live owners remain protected.
    repositories.reconcileExpiredLeases?.();
    try {
      const existing = await findPublishedVerdict(dependencies.gateway, verdict, pr, dependencies.body, dependencies.commentOnSelfReview, false, dependencies.allowDraft);
      if (existing) {
        if (repositories.releaseAmbiguousActionReservation(repositoryId, pr.number, pr.headSha, actionKey)) {
          const recovered = repositories.reserveAction(repositoryId, pr.number, pr.headSha, actionKey, reservationDetail, undefined, dependencies.jobId, dependencies.evidenceEpoch, identity);
          if (recovered === null) return { kind: "duplicate", code: "publication_duplicate_active", detail: { phase: "reconciliation", code: "publication_duplicate_active" } };
          repositories.completeActionReservation(repositoryId, pr.number, pr.headSha, actionKey, recovered.claimToken);
        }
        return { kind: "reconciled", publication: existing, code: "publication_reconciled", detail: { phase: "reconciliation", code: "publication_reconciled" } };
      }
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") return { kind: "stale", code: "request_not_active", detail: { phase: "reconciliation", code: "request_not_active" } };
      if (transientFailure(error)) return transientOutcome(error instanceof PublicationFailure ? error.cause ?? error : error);
      const stale = preflightStaleCode(error);
      if (stale !== undefined) return { kind: "stale", code: stale, detail: { phase: "reconciliation", code: stale, error: boundedError(error) } };
      // An unclassified transport/read failure leaves the mutation boundary
      // unknowable. Preserve the reservation as AMBIGUOUS; the lifecycle
      // reconciler, not a controller retry, must establish marker evidence.
      const detail = { phase: "reconciliation", code: "publication_ambiguous", error: boundedError(error) } as const;
      return { kind: "ambiguous", error, code: "publication_ambiguous", detail };
    }
    if (!repositories.confirmAmbiguousActionAbsent(repositoryId, pr.number, pr.headSha, actionKey)) return { kind: "duplicate", code: "publication_duplicate_active", detail: { phase: "reconciliation", code: "publication_duplicate_active" } };
    reservation = repositories.reserveAction(repositoryId, pr.number, pr.headSha, actionKey, reservationDetail, undefined, dependencies.jobId, dependencies.evidenceEpoch, identity);
    if (reservation === null) return { kind: "duplicate", code: "publication_duplicate_active", detail: { phase: "reconciliation", code: "publication_duplicate_active" } };
  }
  const claimToken = reservation.claimToken;
  try {
    let current: boolean;
    try {
      current = await dependencies.isCurrent();
    } catch (error) {
      repositories.releaseActionReservation(repositoryId, pr.number, pr.headSha, actionKey, claimToken);
      if (error instanceof DOMException && error.name === "AbortError") return { kind: "stale", code: "request_not_active", detail: { phase: "publication", code: "request_not_active" } };
      if (transientFailure(error)) return transientOutcome(error instanceof PublicationFailure ? error.cause ?? error : error);
      return { kind: "deferred", error, code: "publication_prepost_transient", detail: { phase: "publication", code: "publication_prepost_transient", error: boundedError(error) } };
    }
    if (!current) {
      repositories.releaseActionReservation(repositoryId, pr.number, pr.headSha, actionKey, claimToken);
      const code = await staleCode(dependencies, "head_changed");
      return { kind: "stale", code, detail: { phase: "publication", code } };
    }
    let existing: PublishedVerdict | null;
    try {
      existing = await findPublishedVerdict(dependencies.gateway, verdict, pr, dependencies.body, dependencies.commentOnSelfReview, false, dependencies.allowDraft);
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") {
        repositories.releaseActionReservation(repositoryId, pr.number, pr.headSha, actionKey, claimToken);
        return { kind: "stale", code: "request_not_active", detail: { phase: "publication", code: "request_not_active" } };
      }
      if (transientFailure(error)) {
        repositories.releaseActionReservation(repositoryId, pr.number, pr.headSha, actionKey, claimToken);
        return transientOutcome(error instanceof PublicationFailure ? error.cause ?? error : error);
      }
      const stale = preflightStaleCode(error);
      if (stale !== undefined) {
        repositories.releaseActionReservation(repositoryId, pr.number, pr.headSha, actionKey, claimToken);
        return { kind: "stale", code: stale, detail: { phase: "publication", code: stale, error: boundedError(error) } };
      }
      const detail = { phase: "publication", code: "publication_ambiguous", error: boundedError(error) } as const;
      repositories.markActionAmbiguous(repositoryId, pr.number, pr.headSha, actionKey, claimToken, detail);
      return { kind: "ambiguous", error, code: "publication_ambiguous", detail };
    }
    if (existing) {
      repositories.completeActionReservation(repositoryId, pr.number, pr.headSha, actionKey, claimToken);
      return { kind: "reconciled", publication: existing, code: "publication_reconciled", detail: { phase: "reconciliation", code: "publication_reconciled" } };
    }
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      repositories.releaseActionReservation(repositoryId, pr.number, pr.headSha, actionKey, claimToken);
      return { kind: "stale", code: "request_not_active", detail: { phase: "publication", code: "request_not_active" } };
    }
    const detail = { phase: "publication", code: "publication_ambiguous", error: boundedError(error) } as const;
    repositories.markActionAmbiguous(repositoryId, pr.number, pr.headSha, actionKey, claimToken, detail);
    return { kind: "ambiguous", error, code: "publication_ambiguous", detail };
  }
  try {
    const verifyMutationTarget = dependencies.verifyMutationTarget;
    if (verifyMutationTarget === undefined) {
      repositories.releaseActionReservation(repositoryId, pr.number, pr.headSha, actionKey, claimToken);
      return { kind: "deferred", code: "publication_prepost_transient", detail: { phase: "publication", code: "publication_prepost_transient", error: "Mutation target verifier is required before publication" } };
    }
    repositories.heartbeatActionReservation(repositoryId, pr.number, pr.headSha, actionKey, claimToken);
    let current: boolean;
    try {
      current = await dependencies.isCurrent();
    } catch (error) {
      repositories.releaseActionReservation(repositoryId, pr.number, pr.headSha, actionKey, claimToken);
      if (error instanceof DOMException && error.name === "AbortError") return { kind: "stale", code: "request_not_active", detail: { phase: "publication", code: "request_not_active" } };
      if (transientFailure(error)) return transientOutcome(error instanceof PublicationFailure ? error.cause ?? error : error);
      return { kind: "deferred", error, code: "publication_prepost_transient", detail: { phase: "publication", code: "publication_prepost_transient", error: boundedError(error) } };
    }
    if (!current) {
      repositories.releaseActionReservation(repositoryId, pr.number, pr.headSha, actionKey, claimToken);
      const code = await staleCode(dependencies, "head_changed");
      return { kind: "stale", code, detail: { phase: "publication", code } };
    }
    const publication = await withActionHeartbeat(
      () => repositories.heartbeatActionReservation(repositoryId, pr.number, pr.headSha, actionKey, claimToken),
      async () => publishVerdict(dependencies.gateway, verdict, pr, dependencies.body, dependencies.commentOnSelfReview, dependencies.allowDraft, verifyMutationTarget),
    );
    repositories.completeActionReservation(repositoryId, pr.number, pr.headSha, actionKey, claimToken);
    return { kind: "published", publication, code: "publication_confirmed", detail: { phase: "publication", code: "publication_confirmed" } };
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      repositories.releaseActionReservation(repositoryId, pr.number, pr.headSha, actionKey, claimToken);
      return { kind: "stale", code: "request_not_active", detail: { phase: "publication", code: "request_not_active" } };
    }
    if (error instanceof PublicationFailure && error.phase === "preflight" && transientFailure(error)) {
      repositories.releaseActionReservation(repositoryId, pr.number, pr.headSha, actionKey, claimToken);
      return transientOutcome(error.cause ?? error);
    }
    const stale = preflightStaleCode(error);
    if (stale !== undefined) {
      repositories.releaseActionReservation(repositoryId, pr.number, pr.headSha, actionKey, claimToken);
      return { kind: "stale", code: stale, detail: { phase: "publication", code: stale, error: boundedError(error) } };
    }
    if (selfReviewUnpublishable(error)) {
      repositories.releaseActionReservation(repositoryId, pr.number, pr.headSha, actionKey, claimToken);
      return { kind: "stale", code: "self_review_unpublishable", detail: { phase: "publication", code: "self_review_unpublishable", error: boundedError(error) } };
    }
    if (error instanceof PublicationFailure && error.phase === "preflight") {
      repositories.releaseActionReservation(repositoryId, pr.number, pr.headSha, actionKey, claimToken);
      return { kind: "deferred", error, code: "publication_prepost_transient", detail: { phase: "publication", code: "publication_prepost_transient", error: boundedError(error) } };
    }
    // Every failure after the POST boundary is retained as AMBIGUOUS. The
    // marker reconciler, not a controller retry, decides whether publication
    // happened and may perform a fresh publication only after positive absence.
    const detail = { phase: "publication", code: "publication_ambiguous", error: boundedError(error) } as const;
    repositories.markActionAmbiguous(repositoryId, pr.number, pr.headSha, actionKey, claimToken, detail);
    return { kind: "ambiguous", error, code: "publication_ambiguous", detail };
  }
}
