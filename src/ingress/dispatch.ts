import { canonicalJsonSha256 } from "../contracts/canonical.js";
import type { ControlPlaneMetrics } from "../observability/metrics.js";
import type { Repositories } from "../storage/repositories.js";
import { descriptionIdentityIsCurrent, RepositoryPausedError } from "../storage/repository-types.js";
import type {
  ReviewIntentQueue,
  ReviewIntentResolver,
  ReviewQueueResult,
  ReviewRequestIntent,
  VerifiedChatEvent,
} from "./types.js";

export interface ReviewIngressDispatcherOptions {
  readonly repositories: Repositories;
  readonly resolver: ReviewIntentResolver;
  readonly queue: ReviewIntentQueue;
  readonly metrics?: ControlPlaneMetrics;
}

/** Roll back ingress dedupe when durable admission refuses the resolved request. */
export class ReviewIngressQueueRefused extends Error {
  constructor() {
    super("Review admission refused the resolved request");
    this.name = "ReviewIngressQueueRefused";
  }
}

/** Carries a queue's live or refused answer out of the ingress transaction, rolling back its receipt. */
class ReviewIngressNotAdmitted extends Error {
  constructor(readonly result: Exclude<ReviewQueueResult, { readonly outcome: "accepted" }>) {
    super("Review admission answered without admitting");
    this.name = "ReviewIngressNotAdmitted";
  }
}

/**
 * What happened to a review request: `accepted` queued a new review; `live`
 * found a queued or running review of the pull request that answers a manual
 * request; `duplicate` is a delivery already received; `closed` means the
 * pull request is closed or merged; `publication_unresolved` means a review
 * POST of the requested head is unresolved, so a second review could be
 * posted twice; `stale` means no exact head could be resolved and admitted.
 */
export type ReviewIngressOutcome =
  | "accepted"
  | "live"
  | "duplicate"
  | "stale"
  | "closed"
  | "publication_unresolved"
  | "paused";

export interface ReviewIngressResult {
  readonly outcome: ReviewIngressOutcome;
  /** The admitted review (accepted) or the review that answers the request (live). */
  readonly jobId?: string;
  /** The state of the live review. */
  readonly jobState?: "QUEUED" | "RUNNING";
}

/** The operator-facing sentence for a manual request's outcome, shared by the dashboard, the CLI and chat. */
export function manualReviewOutcomeMessage(result: ReviewIngressResult): string {
  const job = result.jobId === undefined ? "" : ` (job ${result.jobId})`;
  switch (result.outcome) {
    case "accepted":
      return `Review queued${job}.`;
    case "live":
      return `A review of this pull request is already ${result.jobState === "RUNNING" ? "running" : "queued"}${job}; no second review was queued.`;
    case "duplicate":
      return "This request was already received.";
    case "closed":
      return "The pull request is closed or merged; no review was queued.";
    case "paused":
      return "The repository is paused; no review was queued.";
    case "publication_unresolved":
      return "A review POST for the pull request's current head is unresolved; no review was queued. Request again after it is reconciled.";
    case "stale":
      return "The pull request changed or could not be read consistently; no review was queued. Request again.";
  }
}

/** Validates the authoritative exact head, then transactionally deduplicates and queues it. */
export class ReviewIngressDispatcher {
  constructor(private readonly options: ReviewIngressDispatcherOptions) {}

  async dispatch(intent: ReviewRequestIntent, guard?: (apply: () => void) => void): Promise<ReviewIngressOutcome> {
    return (await this.dispatchDetailed(intent, guard)).outcome;
  }

  async dispatchDetailed(
    intent: ReviewRequestIntent,
    guard?: (apply: () => void) => void,
  ): Promise<ReviewIngressResult> {
    const effects: Array<() => void> = [];
    const deferEffect = (effect: () => void) => {
      effects.push(effect);
    };
    let resolved: Awaited<ReturnType<ReviewIntentResolver["resolve"]>>;
    try {
      resolved = await this.options.resolver.resolve(intent, guard ? { deferEffect } : undefined);
    } catch (error) {
      if (guard)
        guard(() => {
          for (const effect of effects) effect();
        });
      if (error instanceof RepositoryPausedError) return this.measured({ outcome: "paused" });
      throw error;
    }
    if (resolved === "closed" || !resolved) {
      if (guard)
        guard(() => {
          for (const effect of effects) effect();
        });
      return this.measured({ outcome: resolved === "closed" ? "closed" : "stale" });
    }
    if (
      resolved.repositoryId !== intent.repositoryId ||
      resolved.pullRequestNumber !== intent.pullRequestNumber ||
      resolved.presetId !== intent.presetId
    ) {
      throw new Error("Ingress resolver returned a different review identity");
    }
    // Every admitted exact head must carry authenticated description identity;
    // in particular, manual/draft requests may not fall back to head/base-only
    // admission. The resolver owns persistence of the bounded projection.
    if (
      !descriptionIdentityIsCurrent(resolved) ||
      resolved.intentProjection === undefined ||
      resolved.intentProjection.projectionDigest.toLowerCase() !== resolved.projectionDigest.toLowerCase()
    )
      return this.measured({ outcome: "stale" });
    // Chat/manual requests deliberately resolve the current authoritative head
    // rather than trusting a client-supplied revision.
    if (
      intent.headSha !== undefined &&
      (resolved.headSha.toLowerCase() !== intent.headSha.toLowerCase() ||
        resolved.baseSha.toLowerCase() !== intent.baseSha?.toLowerCase())
    ) {
      return this.measured({ outcome: "stale" });
    }
    const exactDedupeKey =
      intent.headSha === undefined ? `${intent.dedupeKey}:${resolved.headSha.toLowerCase()}` : intent.dedupeKey;
    const payloadHash = canonicalJsonSha256({
      source: intent.source,
      dedupeKey: intent.dedupeKey,
      repositoryId: intent.repositoryId,
      pullRequestNumber: intent.pullRequestNumber,
      actor: intent.actor,
      headSha: resolved.headSha,
      baseSha: resolved.baseSha,
      presetId: intent.presetId,
      pullRequestUrl: intent.pullRequestUrl,
      observedDescriptionDigest: resolved.observedDescriptionDigest,
      projectionDigest: resolved.projectionDigest,
    });
    let queued: ReviewQueueResult | undefined;
    try {
      const admit = () => {
        queued = this.options.repositories.admitReviewIngress(intent.source, exactDedupeKey, payloadHash, () => {
          for (const effect of effects) effect();
          const result = this.options.queue(resolved);
          // A receipt records an admitted request only; any other answer rolls it back.
          if (result.outcome !== "accepted") throw new ReviewIngressNotAdmitted(result);
          return result;
        });
      };
      if (guard) guard(admit);
      else admit();
    } catch (error) {
      if (error instanceof RepositoryPausedError) return this.measured({ outcome: "paused" });
      if (error instanceof ReviewIngressNotAdmitted) queued = error.result;
      else if (error instanceof ReviewIngressQueueRefused) return this.measured({ outcome: "stale" });
      else throw error;
    }
    if (queued === undefined) return this.measured({ outcome: "duplicate" });
    if (queued.outcome === "live")
      return this.measured({ outcome: "live", jobId: queued.jobId, jobState: queued.state });
    if (queued.outcome === "publication_unresolved") return this.measured({ outcome: "publication_unresolved" });
    this.options.metrics?.queue(this.options.repositories.queuedReviewDepth());
    return this.measured({ outcome: "accepted", ...(queued.jobId === undefined ? {} : { jobId: queued.jobId }) });
  }

  private measured(result: ReviewIngressResult): ReviewIngressResult {
    this.options.metrics?.ingress(result.outcome);
    return result;
  }
}

export interface ChatCommandService {
  /** The live review jobs, or the one named, one line each. */
  status(id: string | undefined): Promise<string>;
  /**
   * Stops a queued or running review job, as the dashboard's Stop does;
   * `posting` when its review POST is already in flight and cannot be stopped.
   */
  cancel(jobId: string): Promise<"cancelled" | "not_found" | "terminal" | "posting">;
}

export interface ChatIngressDispatcherOptions {
  /** A manual review request, admitted as the dashboard's Queue review admits it. */
  readonly review: (pullRequestUrl: string, event: VerifiedChatEvent) => Promise<ReviewIngressResult>;
  readonly commands: ChatCommandService;
}

/** Adapter boundary: no raw chat content or provider session identity crosses it. */
export async function dispatchVerifiedChatEvent(
  event: VerifiedChatEvent,
  options: ChatIngressDispatcherOptions,
): Promise<string> {
  if (event.command.kind === "status") return options.commands.status(event.command.id);
  if (event.command.kind === "cancel") {
    const id = event.command.id;
    const outcome = await options.commands.cancel(id);
    if (outcome === "cancelled") return `Stopped review job ${id}.`;
    if (outcome === "posting") return `Review job ${id} is posting its review to GitHub now; that cannot be stopped.`;
    return outcome === "terminal" ? `Review job ${id} is not queued or running.` : `Review job ${id} was not found.`;
  }
  return manualReviewOutcomeMessage(await options.review(event.command.pullRequestUrl, event));
}
