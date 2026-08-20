import type { OutboxMessage, ReviewJob } from "../storage/repositories.js";
import type { Repositories } from "../storage/repositories.js";

export interface ScheduledWork {
  readonly review: ReviewJob | null;
}
export interface ReviewExecution {
  readonly verdict: "OWNER_CONFIRMATION_REQUIRED" | "CHANGES_REQUESTED" | "APPROVED";
  readonly detail: import("../contracts/canonical.js").JsonValue;
  /** A stale exact-head publication cancels rather than falsely completing the job. */
  readonly completion?: "complete" | "cancel";
}

function isCancellation(error: unknown): boolean {
  return error instanceof DOMException
    ? error.name === "AbortError"
    : error instanceof Error && error.name === "AbortError";
}

/** Claims at most one durable review job; callers may safely poll this from many workers. */
export function claimScheduledWork(repositories: Repositories): ScheduledWork {
  return { review: repositories.claimNextReviewJob() };
}

/** Runs a single claimed review with durable terminal state on success or failure. */
export async function runOneReview(
  repositories: Repositories,
  execute: (job: ReviewJob) => Promise<ReviewExecution>,
): Promise<boolean> {
  const job = repositories.claimNextReviewJob();
  if (!job) return false;
  if (!job.claimToken) throw new Error(`Review job ${job.id} is missing a claim token`);
  if (!repositories.hasLiveReviewClaim(job.id, job.claimToken)) return true;
  if (!repositories.getEnabledRepository(job.repositoryId)) {
    repositories.failReviewJob(job.id, job.claimToken, "Repository disabled");
    return true;
  }
  try {
    const result = await execute(job);
    if (repositories.hasLiveReviewClaim(job.id, job.claimToken)) {
      if (result.completion === "cancel") repositories.cancelReviewJob(job.id, job.claimToken, "Formal review publication became stale");
      else repositories.completeReviewJob(job.id, job.claimToken, result.verdict, result.detail);
    }
  } catch (error) {
    if (!repositories.hasLiveReviewClaim(job.id, job.claimToken)) return true;
    const message = error instanceof Error ? error.message : String(error);
    if (isCancellation(error)) {
      repositories.cancelReviewJob(job.id, job.claimToken, message || "Review generation cancelled");
      return true;
    }
    repositories.retryReviewJob(job.id, job.claimToken, message);
    throw error;
  }
  return true;
}
/** Dispatches one durable outbox message, returning it to pending after a delivery failure. */
export async function dispatchOneOutbox(
  repositories: Repositories,
  dispatch: (message: OutboxMessage) => Promise<void>,
  retryAt: (error: unknown) => string,
): Promise<boolean> {
  const message = repositories.claimNextOutboxMessage();
  if (!message) return false;
  if (!message.claimToken) throw new Error(`Outbox message ${message.id} is missing a claim token`);
  try {
    await dispatch(message);
    repositories.markOutboxSent(message.id, message.claimToken);
  } catch (error) {
    repositories.retryOutboxMessage(
      message.id,
      message.claimToken,
      error instanceof Error ? error.message : String(error),
      retryAt(error),
    );
    throw error;
  }
  return true;
}
