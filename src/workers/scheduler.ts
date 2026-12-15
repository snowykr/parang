import { RemoteReviewPreparationError } from "../runtime/remote-review-compute.js";
import type { Repositories, ReviewJob } from "../storage/repositories.js";
import {
  assertReviewCompletion,
  type CheckoutPolicyNoticePublisher,
  type ReviewCompletion,
} from "../storage/repository-types.js";

export interface ReviewExecution {
  readonly verdict?: "OWNER_CONFIRMATION_REQUIRED" | "CHANGES_REQUESTED" | "APPROVED";
  readonly detail: import("../contracts/canonical.js").JsonValue;
  /** Explicit durable disposition; no caller reason is collapsed to generic stale text. */
  readonly completion?: ReviewCompletion;
  /** Host-authenticated principal for atomic blocked-notice admission, never review content. */
  readonly checkoutPolicyNoticePublisher?: CheckoutPolicyNoticePublisher;
}

/** The abort reason of a review that a worker shutdown interrupted. */
export const REVIEW_WORKER_SHUTDOWN = "review worker shutdown";

function isCancellation(error: unknown): boolean {
  return error instanceof DOMException
    ? error.name === "AbortError"
    : error instanceof Error && error.name === "AbortError";
}

/** Runs a single claimed review with durable terminal state on success or failure. */
export async function runOneReview(
  repositories: Repositories,
  execute: (job: ReviewJob) => Promise<ReviewExecution>,
  afterSettlement?: (job: ReviewJob) => void,
  beforeDefer?: (job: ReviewJob) => void,
): Promise<boolean> {
  const job = repositories.claimNextReviewJob();
  if (!job) return false;
  const { claimToken } = job;
  if (!claimToken) throw new Error(`Review job ${job.id} is missing a claim token`);
  if (!repositories.hasLiveReviewClaim(job.id, claimToken)) return true;
  try {
    const result = await execute(job);
    repositories.settleReviewExecution(job.id, claimToken, () => {
      if (result.completion !== undefined) assertReviewCompletion(result.completion);
      const durableDetail = result.completion?.detail ?? result.detail;
      if (result.completion === undefined) {
        if (result.verdict === undefined) throw new Error("Review execution is missing its verdict");
        if (result.verdict === "OWNER_CONFIRMATION_REQUIRED")
          repositories.failReviewJob(job.id, claimToken, "owner_confirmation_required", durableDetail);
        else repositories.completeReviewJob(job.id, claimToken, result.verdict, durableDetail);
      } else if (result.completion.kind === "blocked") {
        if (result.verdict !== undefined) throw new TypeError("blocked execution cannot carry a verdict");
        repositories.blockReviewJob(job.id, claimToken, result.completion, result.checkoutPolicyNoticePublisher);
      } else if (result.completion.kind === "review_submitted") {
        repositories.completeReviewJobAfterGjc(job.id, claimToken, durableDetail, result.completion);
      } else if (result.completion.kind === "completed_publication") {
        if (result.verdict === undefined) throw new Error("Published review completion is missing its verdict");
        repositories.completeReviewJob(job.id, claimToken, result.verdict, durableDetail, result.completion);
      } else if (result.completion.retry === "defer") {
        // A confirmed operator attempt competes atomically with ordinary
        // deferral; storage decides from the original durable result fence.
        beforeDefer?.(job);
        if (
          !repositories.deferReviewJob(job.id, claimToken, result.completion, result.completion.retryNotBefore) &&
          repositories.hasLiveReviewClaim(job.id, claimToken) &&
          !repositories.isCheckingEnvironmentRequeue(claimToken)
        )
          throw new Error("Review deferral did not settle its exact claim");
      } else {
        repositories.cancelReviewJob(job.id, claimToken, result.completion.code, durableDetail, result.completion);
      }
    });
  } catch (error) {
    // The operator requeue owns this exact physical attempt until evidence
    // settles it; generic cancellation would discard the claim prematurely.
    if (repositories.isCheckingEnvironmentRequeue(claimToken)) return true;
    if (
      job.preparationDeadline !== undefined &&
      error instanceof RemoteReviewPreparationError &&
      error.reason === "native_drain_unresolved"
    ) {
      // Only the exact undispatched owner can record this controller outcome.
      // After expiry, record late evidence without changing the settled run or its successor.
      if (
        !repositories.failReviewPreparationDrainUnresolved(job.id, claimToken) &&
        repositories.hasLiveReviewClaim(job.id, claimToken)
      ) {
        // The remote execution was already dispatched, but this review still has no trustworthy evidence.
        const code = "controller_preparation_drain_unresolved";
        repositories.failReviewJob(job.id, claimToken, code, { phase: "controller", code });
      }
      return true;
    }
    if (
      job.preparationDeadline !== undefined &&
      !isCancellation(error) &&
      repositories.retryReviewPreparationFailure(
        job.id,
        claimToken,
        Date.now() >= Date.parse(job.preparationDeadline)
          ? "controller_preparation_timeout"
          : "controller_preparation_failed",
      )
    )
      return true;
    if (!repositories.hasLiveReviewClaim(job.id, claimToken)) return true;
    const message = error instanceof Error ? error.message : String(error);
    if (isCancellation(error)) {
      // An interrupted review is not a result: the same job goes back to the
      // queue for the next worker, unless its review POST is already fenced.
      if (
        message === REVIEW_WORKER_SHUTDOWN &&
        repositories.requeueInterruptedReviewJob(job.id, claimToken, {
          phase: "operator",
          code: "claim_cancelled",
          reason: message,
        })
      )
        return true;
      const code = "claim_cancelled";
      repositories.cancelReviewJob(
        job.id,
        claimToken,
        code,
        { phase: "operator", code, reason: message || "Review execution cancelled" },
        {
          kind: code,
          code,
          detail: { phase: "operator", code, reason: message || "Review execution cancelled" },
          retry: "none",
          phase: "operator",
          ...(job.evidenceEpoch === undefined ? {} : { evidenceEpoch: job.evidenceEpoch }),
          ...(job.requestEpoch === undefined ? {} : { requestEpoch: job.requestEpoch }),
          ...(job.ciFingerprint === undefined ? {} : { ciFingerprint: job.ciFingerprint }),
        },
      );
      return true;
    }
    const detail = { phase: "controller", code: "runtime_failure", error: message } as const;
    repositories.failReviewJob(job.id, claimToken, message, detail, {
      kind: "runtime_failure",
      code: "runtime_failure",
      detail,
      retry: "none",
      phase: "controller",
      ...(job.evidenceEpoch === undefined ? {} : { evidenceEpoch: job.evidenceEpoch }),
      ...(job.requestEpoch === undefined ? {} : { requestEpoch: job.requestEpoch }),
      ...(job.ciFingerprint === undefined ? {} : { ciFingerprint: job.ciFingerprint }),
    });
    throw error;
  } finally {
    afterSettlement?.(job);
  }
  return true;
}
