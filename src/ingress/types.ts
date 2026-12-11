import type { PullRequestIntentProjectionV1 } from "../github-user/pr-intent.js";

export type ReviewRequestSource = "github_webhook" | "github_poll" | "manual" | "discord" | "slack";

/** Closed, normalized ingress contract. It deliberately contains no controller prompt. */
export interface ReviewRequestIntent {
  readonly source: ReviewRequestSource;
  readonly dedupeKey: string;
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  readonly actor: string;
  /** Absent only for manual/chat requests; resolver must obtain the current exact identity. */
  readonly headSha?: string;
  readonly baseSha?: string;
  readonly presetId: string;
  readonly pullRequestUrl: string;
}

export interface ExactHeadReviewRequest {
  readonly repositoryId: string;
  readonly pullRequestNumber: number;
  readonly actor: string;
  readonly headSha: string;
  readonly baseSha: string;
  readonly presetId: string;
  readonly pullRequestUrl: string;
  /** Management revision captured before authenticated reads, fenced again in admission. */
  readonly managementRevision?: number;
  /** Pre-read request projection used to fence automatic assignment admission. */
  readonly requestAuthoritySnapshot?: string | null;
  readonly assignmentMutationGeneration?: number;
  /** Authenticated, bounded PR-description identity captured with this exact head. */
  readonly observedDescriptionDigest: string;
  readonly projectionDigest: string;
  readonly intentProjection: PullRequestIntentProjectionV1;
  readonly requestEpoch?: string;
  /** Explicit manual/chat requests remain authorized without a GitHub reviewer assignment. */
  readonly requestAuthority?: "assignment" | "manual";
}

export interface ReviewResolutionContext {
  readonly deferEffect: (effect: () => void) => void;
}

export interface ReviewIntentResolver {
  /** `"closed"` when the pull request is closed or merged; `undefined` when no exact head could be resolved. */
  resolve(
    intent: ReviewRequestIntent,
    context?: ReviewResolutionContext,
  ): Promise<ExactHeadReviewRequest | "closed" | undefined>;
}

/**
 * What a queue did with a resolved request. `accepted` admitted it (`jobId`
 * names the review); `live` means a queued or running review of the pull
 * request answers a manual request instead; `publication_unresolved` refused
 * it because a review POST of that head is unresolved.
 */
export type ReviewQueueResult =
  | { readonly outcome: "accepted"; readonly jobId?: string }
  | { readonly outcome: "live"; readonly jobId: string; readonly state: "QUEUED" | "RUNNING" }
  | { readonly outcome: "publication_unresolved" };

/** Must durably enqueue before returning; this is called inside the ingress transaction. Throwing rolls back. */
export type ReviewIntentQueue = (intent: ExactHeadReviewRequest) => ReviewQueueResult;

/** A chat command is deliberately parsed before it reaches any controller surface. */
export type ChatCommand =
  | { readonly kind: "review"; readonly pullRequestUrl: string }
  | { readonly kind: "status"; readonly id?: string }
  | { readonly kind: "cancel"; readonly id: string };

export interface VerifiedChatEvent {
  readonly provider: "discord" | "slack";
  readonly eventId: string;
  readonly actor: string;
  readonly channelId: string;
  readonly workspaceId: string;
  /** Verified provider-native callback authority, retained only for this reply. */
  readonly replyTarget: Readonly<
    | { readonly provider: "discord"; readonly applicationId: string; readonly interactionToken: string }
    | {
        readonly provider: "slack";
        readonly channelId: string;
        readonly responseUrl?: string;
        readonly threadTs?: string;
      }
  >;
  readonly command: ChatCommand;
}
