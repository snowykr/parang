import { policyReviewConfigId } from "../../src/cli/policy-identity.js";
import type { RepositoryConfig } from "../../src/config/types.js";
import { gjcReviewPolicyDigest } from "../../src/runtime/gjc-review-session.js";
import type { ParangDatabase } from "../../src/storage/database.js";
import type { Repositories, ReviewJob } from "../../src/storage/repositories.js";

/** Creates repository rows with their current review identity, as `parang repo add` leaves them. */
export function seedRepositories(
  repositories: Repositories,
  list: readonly RepositoryConfig[],
  githubHost = "github.com",
): void {
  for (const repository of list)
    repositories.createRepository({
      ...repository,
      reviewConfigId: policyReviewConfigId(repository, githubHost),
      policyDigest: gjcReviewPolicyDigest(),
      githubHost,
    });
}

/** Ordinary CI fixtures carry the observed policy; explicit legacy bindings stay untouched. */
export function recordCurrentCiSnapshot(
  repositories: Repositories,
  ...args: Parameters<Repositories["recordCiSnapshot"]>
): string {
  const current = repositories.getRepository(args[0]);
  return repositories.recordCiSnapshot(
    args[0],
    args[1],
    args[2],
    args[3],
    args[4],
    args[5],
    args[6],
    args[7] ?? {
      ...(current?.reviewConfigId === undefined ? {} : { reviewConfigId: current.reviewConfigId }),
      ...(current?.policyDigest === undefined ? {} : { policyDigest: current.policyDigest }),
    },
    args[8],
  );
}

/** The repository's queued and running reviews, oldest request first, as the claim path reads them. */
export function activeReviewJobs(
  database: ParangDatabase,
  repositories: Repositories,
  repositoryId: string,
): readonly ReviewJob[] {
  return database.sqlite
    .query<{ pull_request_number: number; head_sha: string }, [string]>(
      `SELECT pull_request_number, head_sha FROM review_jobs
       WHERE repository_id = ? AND state IN ('QUEUED', 'RUNNING') ORDER BY requested_at, rowid, id`,
    )
    .all(repositoryId)
    .map((row) => repositories.getActiveReviewJobForHead(repositoryId, row.pull_request_number, row.head_sha)!);
}

/**
 * Defers a claimed review as the worker does after a retryable runtime failure: the run
 * is closed and the same job is queued again, claimable at once as its next attempt.
 */
export function deferClaimedReview(
  repositories: Repositories,
  job: { readonly id: string; readonly claimToken?: string },
): boolean {
  if (job.claimToken === undefined) throw new Error(`Review job ${job.id} is not claimed`);
  return repositories.deferReviewJob(
    job.id,
    job.claimToken,
    {
      kind: "runtime_failure",
      code: "runtime_failure",
      detail: { phase: "controller", code: "runtime_failure" },
      retry: "defer",
      phase: "controller",
    },
    new Date(0).toISOString(),
  );
}
