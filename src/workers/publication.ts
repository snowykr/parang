import type { JsonValue } from "../contracts/canonical.js";
import type { GhGateway } from "../github-user/gh-gateway.js";
import {
  type MutationTargetVerifier,
  PublicationFailure,
  type PublishedVerdict,
  publishVerdict,
} from "../github-user/publisher.js";
import { classifyGhError, isTransientGhError } from "../github-user/rate-limit.js";
import type { HeadPullRequestRef, Verdict } from "../github-user/types.js";
import {
  buildQualityPublicationBody,
  type PublishedQualityAuthority,
  publishedQualityAuthoritySchema,
} from "../review/review-publication-authority.js";
import {
  type PublicationDescriptionIdentityInput,
  type PublicationIntentV2Identity,
  PublicationIdentityConflictError,
  type PublicationStoreV2,
  type PublicationTarget,
  publicationActionKeyV2,
  publicationBodyDigestV2,
  publicationDescriptionIdentityIsCurrent,
} from "../storage/repository-types.js";

export type PublicationOutcome =
  | {
      readonly kind: "published";
      readonly publication: PublishedVerdict;
      readonly code: "publication_confirmed";
      readonly detail?: JsonValue;
    }
  | {
      readonly kind: "ambiguous";
      readonly error: unknown;
      readonly code: "publication_ambiguous";
      readonly detail?: JsonValue;
    }
  | { readonly kind: "duplicate"; readonly code: "publication_duplicate_active"; readonly detail?: JsonValue }
  | {
      readonly kind: "deferred";
      readonly error?: unknown;
      readonly code: "github_rate_limited" | "publication_prepost_transient";
      readonly retryNotBefore?: string;
      readonly detail?: JsonValue;
    }
  | {
      readonly kind: "stale";
      readonly code:
        | "head_changed"
        | "base_changed"
        | "description_changed"
        | "request_not_active"
        | "review_config_changed"
        | "controller_policy_changed"
        | "ci_running"
        | "ci_not_authorized"
        | "publication_marker_absent"
        | "publication_authority_mismatch"
        | "self_review_unpublishable";
      readonly detail?: JsonValue;
    };

class PublicationMutationDisabledError extends Error {}
class PublicationAuthorityMismatchError extends Error {}

interface PublicationDependenciesBase {
  readonly repositories: PublicationStoreV2;
  readonly repositoryId: string;
  readonly gateway: GhGateway;
  /** Final authority re-read before materialization. */
  readonly isCurrent: () => Promise<boolean>;
  readonly currentDisposition?: () => Promise<
    Extract<PublicationOutcome, { readonly kind: "stale" }>["code"] | undefined
  >;
  readonly pr: HeadPullRequestRef;
  readonly body: string;
  readonly allowCommentTarget?: boolean;
  /** Final authenticated target selector, run before the synchronous fence. */
  readonly verifyMutationTarget: MutationTargetVerifier;
  /** Synchronous process gate checked in the same turn as the durable fence. */
  readonly mutationAllowed?: () => boolean;
  readonly jobId?: string;
  readonly jobClaimToken?: string;
  readonly evidenceEpoch: string;
  readonly requestEpoch?: string;
  readonly ciFingerprint?: string;
  readonly baseSha: string;
  readonly reviewConfigId: string;
  readonly policyDigest: string;
  /** Target-independent canonical channel. */
  readonly channel: "review" | "ci_failure";
  readonly descriptionIdentity: PublicationDescriptionIdentityInput;
}

export type PublicationDependencies = PublicationDependenciesBase &
  (
    | {
        readonly channel: "review";
        /** Immutable host-derived authority for a native review publication. */
        readonly sourceAuthority: PublishedQualityAuthority;
        readonly sourceQualityRunId: string;
        readonly sourceSealDigest: string;
      }
    | {
        readonly channel: "ci_failure";
        readonly sourceAuthority?: never;
        readonly sourceQualityRunId?: never;
        readonly sourceSealDigest?: never;
      }
  );

function boundedError(error: unknown): string {
  return (
    (error instanceof Error ? error.message : String(error))
      .replace(/[\u0000-\u001F\u007F]/g, " ")
      .trim()
      .slice(0, 2_000) || "Unknown publication failure"
  );
}

function transientOutcome(error: unknown): Extract<PublicationOutcome, { readonly kind: "deferred" }> {
  const classified = classifyGhError(error);
  const retryAt = classified?.retryAtMs === undefined ? undefined : new Date(classified.retryAtMs).toISOString();
  return {
    kind: "deferred",
    error,
    code: classified === undefined ? "publication_prepost_transient" : "github_rate_limited",
    ...(retryAt === undefined ? {} : { retryNotBefore: retryAt }),
    detail: {
      phase: "publication",
      code: classified === undefined ? "publication_prepost_transient" : "github_rate_limited",
      error: boundedError(error),
    },
  };
}

function transientFailure(error: unknown): boolean {
  if (isTransientGhError(error) || classifyGhError(error) !== undefined) return true;
  return (
    error instanceof PublicationFailure &&
    error.cause !== undefined &&
    (isTransientGhError(error.cause) || classifyGhError(error.cause) !== undefined)
  );
}

async function staleCode(
  dependencies: PublicationDependencies,
  fallback: Extract<PublicationOutcome, { readonly kind: "stale" }>["code"],
): Promise<Extract<PublicationOutcome, { readonly kind: "stale" }>["code"]> {
  try {
    return (await dependencies.currentDisposition?.()) ?? fallback;
  } catch {
    return fallback;
  }
}
function preflightStaleCode(
  error: unknown,
): Extract<PublicationOutcome, { readonly kind: "stale" }>["code"] | undefined {
  if (!(error instanceof PublicationFailure) || error.phase !== "preflight") return undefined;
  const message = error.message;
  if (/self-review issue comments cannot be bound/i.test(message)) return "self_review_unpublishable";
  if (/description changed/i.test(message)) return "description_changed";
  if (/base(?:\s|$)/i.test(message)) return "base_changed";
  if (/request|no longer active|claim is no longer live/i.test(message)) return "request_not_active";
  if (/CI authorization|CI .*current|ci .*changed|not authorized/i.test(message)) return "ci_not_authorized";
  if (/configuration changed/i.test(message)) return "review_config_changed";
  if (/policy changed/i.test(message)) return "controller_policy_changed";
  return /pull request changed|changed before|mutation target|\bclosed\b|\bdraft\b|\bhead(?:\s|$)/i.test(message)
    ? "head_changed"
    : undefined;
}

/**
 * Materializes and owns exactly one v2 action. `POST_FENCED` is the local
 * linearization point: no code after a successful callback can release,
 * defer, reserve, or POST the identity again.
 */
export async function publishReview(
  verdict: Verdict,
  dependencies: PublicationDependencies,
): Promise<PublicationOutcome> {
  if (
    dependencies.baseSha === undefined ||
    dependencies.reviewConfigId === undefined ||
    dependencies.policyDigest === undefined ||
    dependencies.evidenceEpoch === undefined ||
    dependencies.channel === undefined ||
    dependencies.verifyMutationTarget === undefined
  ) {
    return {
      kind: "stale",
      code: "publication_authority_mismatch",
      detail: {
        phase: "publication",
        code: "publication_authority_mismatch",
        reason: "Complete v2 identity and target verifier are required.",
      },
    };
  }
  if (dependencies.channel === "review") {
    const parsed = publishedQualityAuthoritySchema.safeParse(dependencies.sourceAuthority);
    if (!parsed.success)
      return {
        kind: "stale",
        code: "publication_authority_mismatch",
        detail: { phase: "publication", code: "missing_source_authority" },
      };
    const authority = parsed.data;
    if (
      authority.identity.verdict !== verdict ||
      dependencies.sourceQualityRunId !== authority.qualityRunId ||
      dependencies.sourceSealDigest !== authority.sealDigest ||
      dependencies.jobId !== authority.owner.jobId ||
      dependencies.jobClaimToken !== authority.owner.jobClaimToken ||
      dependencies.evidenceEpoch !== authority.owner.jobEpoch
    ) {
      return {
        kind: "stale",
        code: "publication_authority_mismatch",
        detail: {
          phase: "publication",
          code: "publication_authority_mismatch",
          reason: "Native publication authority is incomplete or does not match its source.",
        },
      };
    }
  } else if (
    dependencies.sourceQualityRunId !== undefined ||
    dependencies.sourceSealDigest !== undefined ||
    dependencies.sourceAuthority !== undefined
  ) {
    return {
      kind: "stale",
      code: "publication_authority_mismatch",
      detail: {
        phase: "publication",
        code: "publication_authority_mismatch",
        reason: "Only native review publications may carry source provenance.",
      },
    };
  }
  const { baseSha, reviewConfigId, policyDigest, evidenceEpoch, verifyMutationTarget } = dependencies;
  const description = dependencies.descriptionIdentity;
  if (
    !publicationDescriptionIdentityIsCurrent({
      repositoryId: dependencies.repositoryId,
      pullRequestNumber: dependencies.pr.number,
      headSha: dependencies.pr.headSha,
      baseSha,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projectionDigest,
      descriptionSnapshotKey: description.snapshotKey,
    })
  ) {
    return {
      kind: "stale",
      code: "publication_authority_mismatch",
      detail: {
        phase: "publication",
        code: "publication_authority_mismatch",
        reason: "Sealed description identity is incomplete or internally inconsistent.",
      },
    };
  }
  const identity: PublicationIntentV2Identity = {
    channel: dependencies.channel,
    repositoryId: dependencies.repositoryId,
    pullRequestNumber: dependencies.pr.number,
    headSha: dependencies.pr.headSha,
    baseSha,
    verdict,
    evidenceEpoch,
    reviewConfigId,
    policyDigest,
    observedDescriptionDigest: description.observedDescriptionDigest,
    projectionDigest: description.projectionDigest,
    descriptionSnapshotKey: description.snapshotKey,
    ...(dependencies.requestEpoch === undefined ? {} : { requestEpoch: dependencies.requestEpoch }),
    ...(dependencies.ciFingerprint === undefined ? {} : { ciFingerprint: dependencies.ciFingerprint }),
  };
  const store = dependencies.repositories;
  let action: {
    readonly intentId: string;
    readonly actionId: string;
    readonly identityDigest: string;
    readonly body?: string;
  };
  try {
    if (
      dependencies.channel === "review" &&
      dependencies.body !== buildQualityPublicationBody(dependencies.sourceAuthority)
    )
      throw new PublicationIdentityConflictError();
    action = store.materializePublicationIntentV2({
      ...identity,
      body: dependencies.body,
      ...(dependencies.channel === "review"
        ? {
            sourceQualityRunId: dependencies.sourceAuthority.qualityRunId,
            sourceSealDigest: dependencies.sourceAuthority.sealDigest,
            sourceAuthority: dependencies.sourceAuthority,
          }
        : {}),
    });
  } catch (error) {
    if (!(error instanceof PublicationIdentityConflictError)) throw error;
    return {
      kind: "stale",
      code: "publication_authority_mismatch",
      detail: { phase: "publication", code: "publication_authority_mismatch", error: boundedError(error) },
    };
  }
  // Local seal/body validation and materialization precede network freshness checks,
  // so a transient observation failure cannot strand a completed analysis without publication work.
  try {
    if (!(await dependencies.isCurrent())) {
      const code = await staleCode(dependencies, "request_not_active");
      return { kind: "stale", code, detail: { phase: "publication", code } };
    }
  } catch (error) {
    return transientFailure(error)
      ? transientOutcome(error)
      : {
          kind: "deferred",
          error,
          code: "publication_prepost_transient",
          detail: { phase: "publication", code: "publication_prepost_transient", error: boundedError(error) },
        };
  }
  const owner =
    dependencies.jobId === undefined || dependencies.jobClaimToken === undefined
      ? undefined
      : { jobId: dependencies.jobId, jobEpoch: evidenceEpoch, jobClaimToken: dependencies.jobClaimToken };
  if (dependencies.jobId !== undefined && owner === undefined)
    return {
      kind: "deferred",
      code: "publication_prepost_transient",
      error: new Error("Publication job claim token is required"),
      detail: { phase: "publication", code: "missing_job_claim_token" },
    };
  const reservation = store.reservePublicationIntentV2(action.intentId, action.actionId, owner);
  if (reservation === null) {
    if (store.publicationActionIsActiveV2(action.intentId, action.actionId))
      return {
        kind: "duplicate",
        code: "publication_duplicate_active",
        detail: { phase: "publication", code: "publication_duplicate_active" },
      };
    const disposition = await staleCode(dependencies, "publication_authority_mismatch");
    const code = disposition === "publication_marker_absent" ? "publication_authority_mismatch" : disposition;
    return {
      kind: "stale",
      code,
      detail: {
        phase: "publication",
        code,
        reason: "Publication reservation authority is no longer current; no target was sealed or queried.",
      },
    };
  }
  const actionKey = publicationActionKeyV2(identity);
  const effectiveBody = action.body ?? dependencies.body;
  const bodyDigest = publicationBodyDigestV2(effectiveBody);
  let fencedTarget: PublicationTarget | undefined;
  const beforePost = (target: PublicationTarget): void => {
    if (dependencies.mutationAllowed?.() === false)
      throw new PublicationMutationDisabledError("Publication disabled by native custody safe mode");
    if (dependencies.channel === "review" && target !== dependencies.sourceAuthority.publicationTarget)
      throw new PublicationAuthorityMismatchError("Publication target differs from its sealed mode");
    if (
      !store.fencePublicationV2({
        intentId: action.intentId,
        actionId: action.actionId,
        identityDigest: action.identityDigest,
        actionKey,
        bodyDigest,
        claimToken: reservation.claimToken,
        target,
      })
    )
      throw new Error("Publication POST fence rejected");
    fencedTarget = target;
  };
  try {
    const verifySealedMutationTarget: MutationTargetVerifier = async () => {
      if (dependencies.channel === "review") {
        const viewer = await dependencies.gateway.verifyUser();
        if (viewer.login.toLowerCase() !== dependencies.sourceAuthority.viewerLogin.toLowerCase())
          throw new PublicationAuthorityMismatchError("Publication viewer differs from its sealed admission");
      }
      const target = await verifyMutationTarget();
      if (dependencies.channel === "review" && target !== dependencies.sourceAuthority.publicationTarget)
        throw new PublicationAuthorityMismatchError("Publication target differs from its sealed mode");
      return target;
    };
    const publication = await publishVerdict(
      dependencies.gateway,
      verdict,
      dependencies.pr,
      effectiveBody,
      dependencies.channel === "review"
        ? dependencies.sourceAuthority.publicationTarget === "comment_review"
        : (dependencies.allowCommentTarget ?? false),
      verifySealedMutationTarget,
      beforePost,
    );
    if (
      fencedTarget === undefined ||
      !store.confirmPublicationPostV2({
        intentId: action.intentId,
        actionId: action.actionId,
        identityDigest: action.identityDigest,
        publicationTarget: fencedTarget,
      })
    )
      throw new Error("Unable to confirm fenced publication");
    return {
      kind: "published",
      publication,
      code: "publication_confirmed",
      detail: { phase: "publication", code: "publication_confirmed" },
    };
  } catch (error) {
    if (fencedTarget !== undefined) {
      const detail = { phase: "publication", code: "publication_ambiguous", error: boundedError(error) } as const;
      store.markPublicationPostAmbiguousV2(action.intentId, action.actionId, fencedTarget, detail);
      return { kind: "ambiguous", error, code: "publication_ambiguous", detail };
    }
    const cause = error instanceof PublicationFailure ? error.cause : error;
    if (cause instanceof PublicationAuthorityMismatchError) {
      store.releasePublicationReservationV2(action.intentId, action.actionId, reservation.claimToken);
      return {
        kind: "stale",
        code: "publication_authority_mismatch",
        detail: { phase: "publication", code: "publication_authority_mismatch", error: boundedError(error) },
      };
    }
    if (cause instanceof PublicationMutationDisabledError) {
      store.releasePublicationReservationV2(action.intentId, action.actionId, reservation.claimToken);
      return {
        kind: "deferred",
        error,
        code: "publication_prepost_transient",
        detail: { phase: "publication", code: "publication_prepost_transient", error: boundedError(error) },
      };
    }
    if (error instanceof DOMException && error.name === "AbortError") {
      store.releasePublicationReservationV2(action.intentId, action.actionId, reservation.claimToken);
      return {
        kind: "stale",
        code: "request_not_active",
        detail: { phase: "publication", code: "request_not_active" },
      };
    }
    const stale = preflightStaleCode(error);
    if (stale !== undefined) {
      store.releasePublicationReservationV2(action.intentId, action.actionId, reservation.claimToken);
      return { kind: "stale", code: stale, detail: { phase: "publication", code: stale, error: boundedError(error) } };
    }
    if (transientFailure(error)) {
      const outcome = transientOutcome(
        error instanceof PublicationFailure && error.cause !== undefined ? error.cause : error,
      );
      store.deferPublicationReservationV2(
        action.intentId,
        action.actionId,
        reservation.claimToken,
        outcome.retryNotBefore ?? new Date().toISOString(),
        boundedError(error),
      );
      return outcome;
    }
    store.releasePublicationReservationV2(action.intentId, action.actionId, reservation.claimToken);
    return {
      kind: "deferred",
      error,
      code: "publication_prepost_transient",
      detail: { phase: "publication", code: "publication_prepost_transient", error: boundedError(error) },
    };
  }
}
