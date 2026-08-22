import type { CiStatus, Repositories, ReviewIdentity, ReviewJob } from "../storage/repositories.js";

export interface CiCheckFailure {
  readonly name: string;
  readonly state: string;
  readonly bucket: string;
  readonly link?: string;
}
export interface CiObservation {
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  readonly headSha: string;
  readonly status: CiStatus;
  /** True only when GitHub reports an exact-head Check Run as in progress. */
  readonly running?: boolean;
  /** Timestamp of the review-request event that admitted this exact-head review. */
  readonly reviewRequestAt?: string;
  /** Stable normalized authorization evidence digest. */
  readonly ciFingerprint?: string;
  /** Canonical required-check evidence used to form the authorization epoch. */
  readonly ciEvidence?: readonly { readonly name: string; readonly state: string; readonly bucket: string; readonly running?: boolean; readonly link?: string }[];
  readonly sourceUrl?: string;
  readonly baseSha?: string;
  readonly reviewConfigId?: string;
  readonly failedChecks?: readonly CiCheckFailure[];
}

/** Persists CI first, then atomically queues a review when repository policy allows the exact observation. */
export function processCiObservation(repositories: Repositories, observation: CiObservation): ReviewJob | null {
  const identity: ReviewIdentity | undefined = observation.baseSha === undefined || observation.reviewConfigId === undefined
    ? undefined
    : {
      baseSha: observation.baseSha,
      reviewConfigId: observation.reviewConfigId,
      ...(observation.reviewRequestAt === undefined ? {} : { requestEpoch: observation.reviewRequestAt }),
      ...(observation.ciFingerprint === undefined ? {} : { ciFingerprint: observation.ciFingerprint }),
    };
  return repositories.recordCiAndEnqueue(
    observation.repositoryId,
    observation.pullRequestNumber,
    observation.headSha,
    observation.status,
    observation.sourceUrl,
    identity,
    observation.running === true,
    false,
    0,
    observation.ciFingerprint,
  );
}
