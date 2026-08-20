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
  readonly sourceUrl?: string;
  readonly baseSha?: string;
  readonly reviewConfigId?: string;
  readonly failedChecks?: readonly CiCheckFailure[];
}

/** Persists CI first, then atomically queues a review only for a passed current head. */
export function processCiObservation(repositories: Repositories, observation: CiObservation): ReviewJob | null {
  const identity: ReviewIdentity | undefined = observation.baseSha === undefined || observation.reviewConfigId === undefined
    ? undefined
    : { baseSha: observation.baseSha, reviewConfigId: observation.reviewConfigId };
  return repositories.recordCiAndEnqueue(
    observation.repositoryId,
    observation.pullRequestNumber,
    observation.headSha,
    observation.status,
    observation.sourceUrl,
    identity,
    observation.running === true,
  );
}
