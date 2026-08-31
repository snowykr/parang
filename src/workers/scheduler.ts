import type { OutboxMessage, ReviewJob } from "../storage/repositories.js";
import type { Repositories } from "../storage/repositories.js";
import { assertReviewCompletion, type NativeReviewTreeExecution, type ReviewCompletion } from "../storage/repository-types.js";
export type { ReviewCompletion as ReviewExecutionOutcome } from "../storage/repository-types.js";

export interface ScheduledWork {
  readonly review: ReviewJob | null;
}
export interface ReviewExecution {
  readonly verdict: "OWNER_CONFIRMATION_REQUIRED" | "CHANGES_REQUESTED" | "APPROVED";
  readonly detail: import("../contracts/canonical.js").JsonValue;
  /** Explicit durable disposition; no caller reason is collapsed to generic stale text. */
  readonly completion?: ReviewCompletion;
  /** Native tree custody, when execution was admitted to the v2 tree. */
  readonly nativeTree?: NativeReviewTreeExecution;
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
    const detail = { phase: "operator", code: "operator_stopped", reason: "Repository disabled" } as const;
    repositories.failReviewJob(job.id, job.claimToken, "operator_stopped", detail, { kind: "operator_stopped", code: "operator_stopped", detail, retry: "none", phase: "operator" });
    return true;
  }
  try {
    const result = await execute(job);
    if (repositories.hasLiveReviewClaim(job.id, job.claimToken)) {
      if (result.completion !== undefined) assertReviewCompletion(result.completion);
      const durableDetail = result.completion?.detail ?? result.detail;
      if (result.completion === undefined) {
        if (result.verdict === "OWNER_CONFIRMATION_REQUIRED") repositories.failReviewJob(job.id, job.claimToken, "owner_confirmation_required", durableDetail);
        else repositories.completeReviewJob(job.id, job.claimToken, result.verdict, durableDetail);
      } else if (result.completion.kind === "completed_publication") {
        repositories.completeReviewJob(job.id, job.claimToken, result.verdict, durableDetail, result.completion);
      } else if (result.completion.code === "continuation_assigned") {
        // Exit reconciliation has durably assigned same-tree custody to this
        // exact live owner. Finalizing here would make the repair unbindable.
        // Only a terminal repair receipt may finalize the owner job.
        return true;
      } else if (result.completion.kind === "ci_running" || result.completion.retry === "defer") {
        repositories.deferReviewJob(job.id, job.claimToken, result.completion, result.completion.retryNotBefore);
      } else if (result.completion.kind === "retryable_lane_runtime_failure" && result.completion.retry === "controller") {
        // Native lane permits are the only retry authority. A scheduler turn
        // must never restart an entire review tree.
        repositories.failReviewJob(job.id, job.claimToken, result.completion.code, durableDetail, result.completion);
      } else if (result.completion.kind === "retryable_lane_runtime_failure" && result.completion.retry === "publication") {
        repositories.deferReviewJob(job.id, job.claimToken, result.completion, result.completion.retryNotBefore);
      } else if (result.completion.kind === "publication_reconciliation" || result.completion.kind === "publication_duplicate") {
        // A possibly-mutating publication is terminal for tree
        // execution. Reconciliation owns the durable intent and must not
        // consume another tree attempt.
        repositories.failReviewJob(job.id, job.claimToken, result.completion.code, durableDetail, result.completion);
      } else if (result.completion.kind === "lane_exhausted") {
        repositories.failReviewJob(job.id, job.claimToken, result.completion.code, durableDetail, result.completion);
      } else {
        repositories.cancelReviewJob(job.id, job.claimToken, result.completion.code, durableDetail, result.completion);
      }
    }
  } catch (error) {
    if (!repositories.hasLiveReviewClaim(job.id, job.claimToken)) return true;
    const message = error instanceof Error ? error.message : String(error);
    if (isCancellation(error)) {
      const code = message.toLowerCase().includes("dashboard") || message.toLowerCase().includes("operator") ? "operator_stopped" : "claim_cancelled";
      repositories.cancelReviewJob(job.id, job.claimToken, code, { phase: "operator", code, reason: message || "Review tree execution cancelled" }, {
        kind: code === "operator_stopped" ? "operator_stopped" : "claim_cancelled",
        code,
        detail: { phase: "operator", code, reason: message || "Review tree execution cancelled" },
        retry: "none",
        phase: "operator",
        ...(job.evidenceEpoch === undefined ? {} : { evidenceEpoch: job.evidenceEpoch }),
        ...(job.requestEpoch === undefined ? {} : { requestEpoch: job.requestEpoch }),
        ...(job.ciFingerprint === undefined ? {} : { ciFingerprint: job.ciFingerprint }),
      });
      return true;
    }
    const detail = { phase: "controller", code: "runtime_failure", error: message } as const;
    repositories.failReviewJob(job.id, job.claimToken, message, detail, {
      kind: "retryable_lane_runtime_failure",
      code: "runtime_failure",
      detail,
      retry: "none",
      phase: "controller",
      ...(job.evidenceEpoch === undefined ? {} : { evidenceEpoch: job.evidenceEpoch }),
      ...(job.requestEpoch === undefined ? {} : { requestEpoch: job.requestEpoch }),
      ...(job.ciFingerprint === undefined ? {} : { ciFingerprint: job.ciFingerprint }),
    });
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
