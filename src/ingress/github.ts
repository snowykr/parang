import { isGitHubRepositoryName, isGitHubRepositoryOwner } from "../github-user/types.js";
import type { VerifiedGitHubWebhook } from "../github-user/webhooks.js";
import type { Repositories } from "../storage/repositories.js";
import type { ReviewIngressDispatcher } from "./dispatch.js";
import type { ReviewRequestIntent, ReviewRequestSource } from "./types.js";

type ObjectValue = Readonly<Record<string, unknown>>;
const sha = /^[a-f0-9]{40}$/i;
export function parseGitHubRepositorySlug(slug: string): { readonly owner: string; readonly name: string } | undefined {
  if (slug.length > 140) return undefined;
  const parts = slug.split("/");
  const owner = parts[0];
  const name = parts[1];
  if (
    parts.length !== 2 ||
    owner === undefined ||
    name === undefined ||
    !isGitHubRepositoryOwner(owner) ||
    !isGitHubRepositoryName(name)
  )
    return undefined;
  return { owner, name };
}

function object(value: unknown): ObjectValue | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as ObjectValue) : undefined;
}
function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}
function positiveInteger(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export interface GitHubRepositoryTarget {
  readonly id: string;
  readonly externalId: string;
  readonly reviewConfigId: string;
  readonly githubHost?: string;
  /** Chat ingress must never target a repository explicitly disabled in policy. */
  readonly enabled?: boolean;
  /** Webhook events are authoritative only for explicit per-repository opt-in. */
  readonly useWebhook?: boolean;
}

/** Resolves the durable, currently configured GitHub repositories for one ingress event. */
export type GitHubRepositoryTargets = () => readonly GitHubRepositoryTarget[];

/** Builds a live target provider so repository lifecycle changes take effect without a restart.
 * Webhook and chat ingress see only listed repositories with automatic reviews on; an operator's
 * manual review (`allRepositories`) may target any durable row, listed or not. */
export function durableGitHubTargets(repositories: Repositories, allRepositories = false): GitHubRepositoryTargets {
  return () =>
    (allRepositories ? repositories.listRepositories() : repositories.listEnabledRepositories()).map((repository) => ({
      id: repository.id,
      externalId: repository.externalId,
      reviewConfigId: repository.reviewConfigId ?? "",
      ...(repository.githubHost === undefined ? {} : { githubHost: repository.githubHost }),
      enabled: true,
      useWebhook: repository.useWebhook === true,
    }));
}

type GitHubRepositoryTargetInput = GitHubRepositoryTargets | readonly GitHubRepositoryTarget[];

/** Signals a review target that the caller supplied but that is malformed, unconfigured, disabled, or host-mismatched.
 * Callers classify it as a request error; every other submission failure is a server failure. */
export class GitHubReviewTargetError extends TypeError {
  constructor(message: string) {
    super(message);
    this.name = "GitHubReviewTargetError";
    // Diagnostics log this error's first stack frame as its throw site, so drop the
    // constructor frame instead of reporting a fixed line inside this file.
    if (typeof Error.captureStackTrace === "function") Error.captureStackTrace(this, GitHubReviewTargetError);
  }
}

/** GitHub answered not found: the pull request does not exist or the configured account cannot read it. */
export class GitHubPullRequestNotAccessibleError extends GitHubReviewTargetError {
  constructor() {
    super("Pull request not found or not accessible");
    this.name = "GitHubPullRequestNotAccessibleError";
    if (typeof Error.captureStackTrace === "function")
      Error.captureStackTrace(this, GitHubPullRequestNotAccessibleError);
  }
}

function resolveGitHubRepositoryTargets(input: GitHubRepositoryTargetInput): readonly GitHubRepositoryTarget[] {
  return typeof input === "function" ? input() : input;
}

export function parseGitHubPullRequestUrl(url: string): {
  readonly host: string;
  readonly owner: string;
  readonly name: string;
  readonly pullRequestNumber: number;
} {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new GitHubReviewTargetError("Pull request URL must be an absolute GitHub pull request URL");
  }
  const rawPath = /^https:\/\/[^/?#]*([^?#]*)/i.exec(url)?.[1];
  if (
    parsed.protocol !== "https:" ||
    parsed.username ||
    parsed.password ||
    url.includes("?") ||
    url.includes("#") ||
    rawPath !== parsed.pathname
  )
    throw new GitHubReviewTargetError(
      "Pull request URL must not contain credentials, query, fragment, or a normalized path",
    );
  const parts = parsed.pathname.replace(/\/$/, "").slice(1).split("/");
  const slug = parseGitHubRepositorySlug(`${parts[0] ?? ""}/${parts[1] ?? ""}`);
  const number = parts[3] === undefined ? undefined : Number(parts[3]);
  if (
    parts.length !== 4 ||
    parts[2] !== "pull" ||
    !number ||
    number < 1 ||
    !slug ||
    !Number.isSafeInteger(number) ||
    String(number) !== parts[3]
  )
    throw new GitHubReviewTargetError("Pull request URL must use /owner/repository/pull/number");
  return { host: parsed.host, owner: parts[0]!, name: parts[1]!, pullRequestNumber: number };
}

export function manualGitHubReviewIntent(
  url: string,
  actor: string,
  targets: GitHubRepositoryTargetInput,
  presetId?: string,
  requestId?: string,
): ReviewRequestIntent {
  const parsed = parseGitHubPullRequestUrl(url);
  const validActor = nonEmpty(actor);
  if (!validActor) throw new TypeError("Manual review actor is required");
  const repositories = resolveGitHubRepositoryTargets(targets);
  const externalId = `${parsed.owner}/${parsed.name}`.toLowerCase();
  const target = repositories.find(
    (candidate) =>
      candidate.enabled !== false &&
      candidate.externalId.toLowerCase() === externalId &&
      candidate.githubHost === parsed.host,
  );
  if (!target) throw new GitHubReviewTargetError("Pull request URL does not identify an enabled configured repository");
  const effectivePreset = presetId ?? target.reviewConfigId;
  if (!nonEmpty(effectivePreset)) throw new TypeError("Review preset is required");
  return {
    source: "manual",
    dedupeKey: `manual:${target.id}:${parsed.pullRequestNumber}:${effectivePreset}${requestId === undefined ? "" : `:${requestId}`}`,
    repositoryId: target.id,
    pullRequestNumber: parsed.pullRequestNumber,
    actor: validActor,
    presetId: effectivePreset,
    pullRequestUrl: url,
  };
}

export function githubWebhookReviewIntent(
  webhook: VerifiedGitHubWebhook,
  targets: GitHubRepositoryTargetInput,
): ReviewRequestIntent | undefined {
  if (webhook.event !== "pull_request" && webhook.event !== "pull_request_review") return undefined;
  const repositories = resolveGitHubRepositoryTargets(targets);
  const payload = object(webhook.payload);
  const repository = object(payload?.repository);
  const pr = object(payload?.pull_request);
  const sender = object(payload?.sender);
  const action = String(payload?.action);
  // Description edits are lifecycle-only: the daemon revalidates the
  // authenticated current observation before admission and this generic
  // ingress must never manufacture a raw webhook review intent for them.
  if (webhook.event === "pull_request" && action === "edited") return undefined;
  if (
    !payload ||
    !repository ||
    !pr ||
    !sender ||
    (webhook.event === "pull_request" &&
      ![
        "opened",
        "reopened",
        "synchronize",
        "review_requested",
        "closed",
        "converted_to_draft",
        "ready_for_review",
      ].includes(action)) ||
    (webhook.event === "pull_request_review" && !["submitted", "dismissed"].includes(action))
  )
    return undefined;
  const externalId = nonEmpty(repository.full_name);
  const actor = nonEmpty(sender.login);
  const number = positiveInteger(payload.number);
  const head = object(pr.head);
  const base = object(pr.base);
  const headSha = nonEmpty(head?.sha);
  const baseSha = nonEmpty(base?.sha);
  const url = nonEmpty(pr.html_url);
  if (!externalId || !actor || !number || !headSha || !baseSha || !url || !sha.test(headSha) || !sha.test(baseSha))
    return undefined;
  if (webhook.event === "pull_request_review") {
    const review = object(payload.review);
    if (nonEmpty(review?.commit_id) !== headSha) return undefined;
  }
  const target = repositories.find(
    (candidate) => candidate.enabled !== false && candidate.useWebhook === true && candidate.externalId === externalId,
  );
  if (!target) return undefined;
  let parsed: ReturnType<typeof parseGitHubPullRequestUrl>;
  try {
    parsed = parseGitHubPullRequestUrl(url);
  } catch {
    return undefined;
  }
  if (parsed.pullRequestNumber !== number || parsed.host !== target.githubHost) return undefined;
  return {
    source: "github_webhook",
    dedupeKey: webhook.deliveryId,
    repositoryId: target.id,
    pullRequestNumber: number,
    actor,
    headSha,
    baseSha,
    presetId: target.reviewConfigId,
    pullRequestUrl: url,
  };
}

/** Webhook bridge: HMAC verification remains the HTTP handler's responsibility. */
export async function dispatchGitHubWebhookReview(
  dispatcher: ReviewIngressDispatcher,
  webhook: VerifiedGitHubWebhook,
  targets: GitHubRepositoryTargetInput,
): Promise<"accepted" | "duplicate" | "stale" | "ignored"> {
  const intent = githubWebhookReviewIntent(webhook, targets);
  return intent === undefined ? "ignored" : dispatcher.dispatch(intent);
}

export function githubPollReviewIntent(
  request: Omit<ReviewRequestIntent, "source" | "dedupeKey" | "headSha" | "baseSha"> & {
    readonly headSha: string;
    readonly baseSha: string;
    readonly reviewRequestAt?: string;
  },
): ReviewRequestIntent {
  if (!sha.test(request.headSha) || !sha.test(request.baseSha) || !nonEmpty(request.actor))
    throw new TypeError("Poll request must contain an actor and exact 40-character heads");
  return {
    ...request,
    source: "github_poll" as ReviewRequestSource,
    dedupeKey: `${request.repositoryId}:${request.pullRequestNumber}:${request.headSha}:${request.presetId}:${request.reviewRequestAt ?? "manual"}`,
  };
}
