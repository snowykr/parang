import { canonicalJsonSha256 } from "../contracts/canonical.js";
import type { ControlPlaneMetrics } from "../observability/metrics.js";
import type { Repositories } from "../storage/repositories.js";
import { descriptionIdentityIsCurrent, ReviewIngressPayloadConflictError } from "../storage/repository-types.js";
import { type GitHubRepositoryTarget, type GitHubRepositoryTargets, manualGitHubReviewIntent } from "./github.js";
import type { ReviewIntentQueue, ReviewIntentResolver, ReviewRequestIntent, VerifiedChatEvent } from "./types.js";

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

/** Validates the authoritative exact head, then transactionally deduplicates and queues it. */
export class ReviewIngressDispatcher {
  constructor(private readonly options: ReviewIngressDispatcherOptions) {}

  async dispatch(intent: ReviewRequestIntent): Promise<"accepted" | "duplicate" | "stale"> {
    const resolved = await this.options.resolver.resolve(intent);
    if (!resolved) return this.measured("stale");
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
      return this.measured("stale");
    // Chat/manual requests deliberately resolve the current authoritative head
    // rather than trusting a client-supplied revision.
    if (
      intent.headSha !== undefined &&
      (resolved.headSha.toLowerCase() !== intent.headSha.toLowerCase() ||
        resolved.baseSha.toLowerCase() !== intent.baseSha?.toLowerCase())
    ) {
      return this.measured("stale");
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
    let admitted: boolean | undefined;
    try {
      admitted = this.options.repositories.admitReviewIngress(
        intent.source,
        exactDedupeKey,
        payloadHash,
        () => {
          this.options.queue(resolved);
          return true;
        },
        intent.source === "manual"
          ? () =>
              this.options.repositories.manualReviewCanRetry(
                intent.repositoryId,
                intent.pullRequestNumber,
                resolved.headSha,
              )
          : undefined,
      );
    } catch (error) {
      if (
        error instanceof ReviewIngressQueueRefused ||
        (intent.source === "manual" && error instanceof ReviewIngressPayloadConflictError)
      )
        return this.measured("stale");
      throw error;
    }
    if (admitted === undefined) return this.measured("duplicate");
    this.options.metrics?.queue(this.options.repositories.queuedReviewDepth());
    return this.measured("accepted");
  }

  private measured(outcome: "accepted" | "duplicate" | "stale"): typeof outcome {
    this.options.metrics?.ingress(outcome);
    return outcome;
  }
}

export interface ChatCommandService {
  status(id: string | undefined, actor: string): Promise<string>;
  cancel(id: string, actor: string): Promise<"cancelled" | "not_found" | "terminal">;
}

export interface ChatIngressDispatcherOptions {
  readonly reviews: ReviewIngressDispatcher;
  readonly repositories: GitHubRepositoryTargets | readonly GitHubRepositoryTarget[];
  readonly commands: ChatCommandService;
}

/** Adapter boundary: no raw chat content or provider session identity crosses it. */
export async function dispatchVerifiedChatEvent(
  event: VerifiedChatEvent,
  options: ChatIngressDispatcherOptions,
): Promise<string> {
  if (event.command.kind === "status") return options.commands.status(event.command.id, event.actor);
  if (event.command.kind === "cancel") {
    const outcome = await options.commands.cancel(event.command.id, event.actor);
    return outcome === "cancelled"
      ? `Cancelled ${event.command.id}.`
      : outcome === "terminal"
        ? `Request ${event.command.id} is already terminal.`
        : `Request ${event.command.id} was not found.`;
  }
  let intent: ReviewRequestIntent;
  try {
    const base = manualGitHubReviewIntent(event.command.pullRequestUrl, event.actor, options.repositories);
    intent = { ...base, source: event.provider, dedupeKey: `${event.provider}:${event.eventId}` };
  } catch {
    return "That pull request is not an enabled configured repository.";
  }
  const outcome = await options.reviews.dispatch(intent);
  return outcome === "accepted"
    ? "Review request accepted."
    : outcome === "duplicate"
      ? "This request was already received."
      : "That pull request is no longer current.";
}
