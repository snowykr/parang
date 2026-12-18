import type { PullRequestIntentProjectionV1 } from "../github-user/pr-intent.js";
import { StructuredLogger } from "../observability/logger.js";
import {
  type CiStatus,
  descriptionIdentityIsCurrent,
  makeDescriptionSnapshotKey,
  type Repositories,
  type ReviewIdentity,
  type ReviewJob,
} from "../storage/repositories.js";
import type {
  CiProofFields,
  CompletedReviewObservation,
  WaitingMergeabilityAuthority,
  WaitingMergeabilityObservation,
} from "../storage/repository-types.js";

export interface CiCheckFailure {
  readonly name: string;
  readonly state: string;
  readonly bucket: string;
  readonly link?: string;
}
export interface CiObservation extends Partial<CiProofFields> {
  /** Conservative time before the authenticated CI read; display freshness only. */
  readonly displayCiObservedAt?: string;
  /** Display only: covers the unchanged-failure backoff and a delayed refresh. */
  readonly displayCiLifetimeMs?: number;
  /** PR-wide CI row captured before refresh; undefined is direct input, null is no row. */
  readonly ciSnapshotCursor?: string | null;
  /** A fresh exact-target authenticated display read was handled, not proof of a durable write. */
  readonly waitingMergeabilityObserved?: true;
  /** Independent display CAS captured before remote I/O; never admission authority. */
  readonly waitingMergeability?: {
    readonly authority: WaitingMergeabilityAuthority;
    readonly observation: WaitingMergeabilityObservation;
    /** How long the committed observation stays current; unset keeps the fixed ceiling. */
    readonly lifetimeMs?: number;
  };
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  readonly headSha: string;
  readonly status: CiStatus;
  /** True only when GitHub reports an exact-head Check Run as in progress. */
  readonly running?: boolean;
  /** Display-only: the head's workflows await maintainer approval. Never CI or admission authority. */
  readonly ciApprovalWaiting?: true;
  /** Timestamp of the review-request event that admitted this exact-head review. */
  readonly reviewRequestAt?: string;
  /** Deterministic authorization identity, independent of the display timestamp. */
  readonly requestEpoch?: string;
  readonly requestAuthority?: "assignment" | "auto_self" | "manual";
  readonly autoSelfReviewUserId?: string;
  readonly autoSelfReviewHost?: string;
  /** Stable normalized authorization evidence digest. */
  readonly ciFingerprint?: string;
  /** Canonical required-check evidence used to form the authorization epoch. */
  readonly ciEvidence?: readonly {
    readonly name: string;
    readonly state: string;
    readonly bucket: string;
    readonly running?: boolean;
    readonly link?: string;
  }[];
  readonly sourceUrl?: string;
  readonly baseSha?: string;
  readonly reviewConfigId?: string;
  /** Exact controller policy digest used by production execution/publication. */
  readonly policyDigest?: string;
  /** Authenticated, normalized PR-description identities; never webhook text. */
  readonly snapshotKey?: string;
  readonly observedDescriptionDigest?: string;
  readonly projectionDigest?: string;
  readonly intentProjection?: PullRequestIntentProjectionV1;
  readonly failedChecks?: readonly CiCheckFailure[];
  /** With status CANCELLED: what completed-review discovery records for the closed or merged pull request. */
  readonly endedPullRequest?: CompletedReviewObservation;
}

/** Display capture cannot prevent an otherwise valid CI observation. Never retry or recapture. */
export function captureWaitingMergeability(
  repositories: Repositories,
  repositoryId: string,
  pullRequestNumber: number,
  headSha: string,
): WaitingMergeabilityAuthority | undefined {
  try {
    return repositories.captureWaitingMergeabilityAuthority(repositoryId, pullRequestNumber, headSha);
  } catch (error) {
    new StructuredLogger().error("unable to capture waiting mergeability display", { error });
    return undefined;
  }
}

/**
 * Settles a conflict read under its captured display CAS. Storage treats a positive
 * that expired in transit as inconclusive. For a read that also read the head's checks,
 * call only once that CI state is stored: dropped CI must not change the display alongside
 * a CI state from another read.
 */
export function persistWaitingMergeability(
  repositories: Repositories,
  { waitingMergeability }: Pick<CiObservation, "waitingMergeability">,
): void {
  if (!waitingMergeability) return;
  try {
    repositories.commitWaitingMergeabilityIfCurrent(
      waitingMergeability.authority,
      waitingMergeability.observation,
      waitingMergeability.lifetimeMs,
    );
  } catch (error) {
    new StructuredLogger().error("unable to persist waiting mergeability display", { error });
  }
}

/** Top-level proof metadata present on an observation; absence stays absence for legacy reads. */
export function ciProofMetadata(observation: Partial<CiProofFields>): Partial<CiProofFields> {
  return {
    ...(observation.ciEvaluatorVersion === undefined ? {} : { ciEvaluatorVersion: observation.ciEvaluatorVersion }),
    ...(observation.rollupState === undefined ? {} : { rollupState: observation.rollupState }),
    ...(observation.ciPolicyResult === undefined ? {} : { ciPolicyResult: observation.ciPolicyResult }),
    ...(observation.ciActivity === undefined ? {} : { ciActivity: observation.ciActivity }),
  };
}

/** Display-only names stored with the snapshot, in the same cursor-checked write. */
export function failedCheckNames(observation: Pick<CiObservation, "failedChecks">): {
  readonly failedCheckNames?: readonly string[];
} {
  return observation.failedChecks === undefined
    ? {}
    : { failedCheckNames: observation.failedChecks.map((check) => check.name) };
}

/** Retains captured evidence only while its PR-wide CI cursor is current. */
export function persistCiObservationSnapshot(
  repositories: Repositories,
  observation: CiObservation,
): string | undefined {
  const result = repositories.recordCiSnapshotIfCurrent({
    repositoryId: observation.repositoryId,
    pullRequestNumber: observation.pullRequestNumber,
    headSha: observation.headSha,
    status: observation.status,
    ...(observation.sourceUrl === undefined ? {} : { sourceUrl: observation.sourceUrl }),
    running: observation.running === true,
    ciApprovalWaiting: observation.ciApprovalWaiting === true,
    ...failedCheckNames(observation),
    ...(observation.ciFingerprint === undefined ? {} : { authorizationFingerprint: observation.ciFingerprint }),
    ...ciProofMetadata(observation),
    observationPolicy: observation,
    ...(observation.ciSnapshotCursor === undefined ? {} : { ciSnapshotCursor: observation.ciSnapshotCursor }),
  });
  if (result !== undefined) persistWaitingMergeability(repositories, observation);
  return result;
}

export interface CiObservationProcessingOutcome {
  readonly job: ReviewJob | null;
}

/** Commits captured CI and optional description identity under the current policy transaction. */
export function processCiObservation(
  repositories: Repositories,
  observation: CiObservation,
): CiObservationProcessingOutcome {
  const carriesDescriptionIdentity =
    observation.snapshotKey !== undefined ||
    observation.observedDescriptionDigest !== undefined ||
    observation.projectionDigest !== undefined ||
    observation.intentProjection !== undefined;
  if (
    observation.baseSha !== undefined &&
    observation.reviewConfigId !== undefined &&
    (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i.test(observation.baseSha) ||
      !/^[0-9a-f]{64}$/i.test(observation.reviewConfigId))
  )
    throw new TypeError("current base SHA and review policy identity are required");

  if (
    observation.status !== "CANCELLED" &&
    carriesDescriptionIdentity &&
    (observation.baseSha === undefined ||
      observation.reviewConfigId === undefined ||
      observation.snapshotKey === undefined ||
      observation.observedDescriptionDigest === undefined ||
      observation.projectionDigest === undefined ||
      observation.intentProjection === undefined ||
      observation.ciFingerprint === undefined ||
      !/^[0-9a-f]{64}$/i.test(observation.ciFingerprint) ||
      (observation.reviewRequestAt !== undefined && observation.reviewRequestAt.length === 0) ||
      !descriptionIdentityIsCurrent({
        observedDescriptionDigest: observation.observedDescriptionDigest,
        projectionDigest: observation.projectionDigest,
      }))
  ) {
    throw new TypeError("CI admission requires complete sealed identity and request/CI epochs");
  }
  if (observation.status !== "CANCELLED" && carriesDescriptionIdentity) {
    const expectedSnapshotKey = makeDescriptionSnapshotKey({
      repositoryId: observation.repositoryId,
      pullRequestNumber: observation.pullRequestNumber,
      headSha: observation.headSha,
      baseSha: observation.baseSha!,
      observedDescriptionDigest: observation.observedDescriptionDigest!,
    });
    if (observation.snapshotKey !== expectedSnapshotKey)
      throw new TypeError("CI admission snapshot key does not match its exact-head identity");
  }

  const request = repositories
    .listOpenReviewRequests(observation.repositoryId)
    .find(
      (candidate) =>
        candidate.pullRequestNumber === observation.pullRequestNumber &&
        candidate.headSha.toLowerCase() === observation.headSha.toLowerCase(),
    );
  const requestAuthority = observation.requestAuthority ?? request?.requestAuthority ?? "assignment";
  const requestEpoch =
    observation.requestEpoch ??
    (requestAuthority === "auto_self"
      ? request?.requestEpoch
      : (observation.reviewRequestAt ?? request?.requestEpoch ?? request?.requestedAt));
  const identity: ReviewIdentity | undefined =
    observation.baseSha === undefined || observation.reviewConfigId === undefined
      ? undefined
      : {
          baseSha: observation.baseSha,
          reviewConfigId: observation.reviewConfigId,
          ...(observation.policyDigest === undefined ? {} : { policyDigest: observation.policyDigest }),
          ...(requestEpoch === undefined ? {} : { requestEpoch }),
          ...(observation.autoSelfReviewUserId === undefined
            ? {}
            : { autoSelfReviewUserId: observation.autoSelfReviewUserId }),
          ...(observation.autoSelfReviewHost === undefined
            ? {}
            : { autoSelfReviewHost: observation.autoSelfReviewHost }),
          ...(observation.ciFingerprint === undefined ? {} : { ciFingerprint: observation.ciFingerprint }),
          ...(observation.observedDescriptionDigest === undefined
            ? {}
            : { observedDescriptionDigest: observation.observedDescriptionDigest }),
          ...(observation.projectionDigest === undefined ? {} : { projectionDigest: observation.projectionDigest }),
        };
  if (observation.status !== "CANCELLED") {
    if (
      requestAuthority !== "auto_self" &&
      repositories.hasEffectiveFormalReview(
        observation.repositoryId,
        observation.pullRequestNumber,
        observation.headSha,
        requestEpoch,
      )
    ) {
      persistCiObservationSnapshot(repositories, observation);
      return { job: null };
    }
    if (carriesDescriptionIdentity && (typeof requestEpoch !== "string" || requestEpoch.length === 0))
      throw new TypeError("CI admission requires complete sealed identity and request/CI epochs");
  }

  const descriptionSnapshot =
    observation.baseSha !== undefined &&
    observation.intentProjection !== undefined &&
    observation.observedDescriptionDigest !== undefined &&
    observation.projectionDigest !== undefined
      ? {
          repositoryId: observation.repositoryId,
          pullRequestNumber: observation.pullRequestNumber,
          headSha: observation.headSha,
          baseSha: observation.baseSha,
          observedDescriptionDigest: observation.observedDescriptionDigest,
          projectionDigest: observation.projectionDigest,
          projection: observation.intentProjection,
        }
      : undefined;
  const result = repositories.recordCiObservationWithAuthority({
    repositoryId: observation.repositoryId,
    pullRequestNumber: observation.pullRequestNumber,
    headSha: observation.headSha,
    status: observation.status,
    requestAuthority,
    ...(observation.sourceUrl === undefined ? {} : { sourceUrl: observation.sourceUrl }),
    ...(identity === undefined ? {} : { identity }),
    running: observation.running === true,
    ciApprovalWaiting: observation.ciApprovalWaiting === true,
    ...failedCheckNames(observation),
    ...(observation.ciFingerprint === undefined ? {} : { authorizationFingerprint: observation.ciFingerprint }),
    ...ciProofMetadata(observation),
    observationPolicy: observation,
    ...(observation.ciSnapshotCursor === undefined ? {} : { ciSnapshotCursor: observation.ciSnapshotCursor }),
    ...(descriptionSnapshot === undefined ? {} : { descriptionSnapshot }),
    ...(observation.status === "CANCELLED" && observation.endedPullRequest !== undefined
      ? { endedPullRequest: observation.endedPullRequest }
      : {}),
  });
  if (!result.stale && !result.paused) persistWaitingMergeability(repositories, observation);
  return { job: result.job };
}
