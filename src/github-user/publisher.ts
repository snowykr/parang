import type { GhGateway } from "./gh-gateway.js";
import { assertHeadSha, assertPullRequestRef, type HeadPullRequestRef, repositorySlug, type Verdict } from "./types.js";

export interface PublishedVerdict {
  readonly verdict: Verdict;
  readonly body: string;
  readonly publication: "formal_review" | "comment_review";
}

export type PublicationMarker = `<!-- parang:pub.v2:${string} -->`;

export class PublicationFailure extends Error {
  readonly phase: "preflight" | "post";
  readonly cause: unknown;

  constructor(phase: "preflight" | "post", message: string, options?: { readonly cause?: unknown }) {
    super(message, options);
    this.name = "PublicationFailure";
    this.phase = phase;
    this.cause = options?.cause;
  }
}

function publicationMarker(body: string, headSha: string): PublicationMarker {
  const identities = body.match(/<!-- parang:pub\.v2:[0-9a-f]{64} -->/g) ?? [];
  const commentHeads = body.match(/<!-- parang:gjc-comment-review:[0-9a-f]{40} -->/g) ?? [];
  const headers = body.match(/<!--\s*parang\s*:/gi) ?? [];
  if (
    identities.length !== 1 ||
    commentHeads.length > 1 ||
    headers.length !== identities.length + commentHeads.length
  ) {
    throw new PublicationFailure(
      "preflight",
      "Publication body must contain exactly one pub.v2 identity and at most one valid comment-review head marker",
    );
  }
  if (commentHeads.length === 1 && commentHeads[0] !== `<!-- parang:gjc-comment-review:${headSha} -->`) {
    throw new PublicationFailure("preflight", "Comment-review marker does not match the reviewed head");
  }
  return identities[0] as PublicationMarker;
}

function matchingReview(
  value: unknown,
  target: PublicationTarget,
  body: string,
  login: string,
  verdict: Verdict,
  headSha: string,
): boolean {
  if (Array.isArray(value)) return value.some((item) => matchingReview(item, target, body, login, verdict, headSha));
  if (value === null || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  const user = record.user;
  // Exact body equality also binds the identity and optional head marker validated before the read.
  if (record.body !== body || user === null || typeof user !== "object" || Array.isArray(user)) return false;
  const author = (user as Record<string, unknown>).login;
  if (typeof author !== "string" || author.toLowerCase() !== login.toLowerCase()) return false;
  const stateMatches =
    target === "comment_review"
      ? record.state === "COMMENTED"
      : record.state === verdict || record.state === "DISMISSED";
  return (
    stateMatches && typeof record.commit_id === "string" && record.commit_id.toLowerCase() === headSha.toLowerCase()
  );
}

/** Host-owned final mutation target selected from one coherent PR observation. */
export type MutationTarget = PublishedVerdict["publication"];
export type PublicationTarget = MutationTarget;

export type MutationTargetVerifier = () => Promise<MutationTarget>;
/**
 * Synchronous action-owned POST fence. It must durably seal `target` before
 * the caller invokes the matching GitHub mutation endpoint.
 */
export type BeforePost = (target: PublicationTarget) => void;

export type PublicationReconciliation =
  | {
      readonly kind: "MATCH";
      readonly publication: PublishedVerdict;
    }
  | { readonly kind: "NOT_OBSERVED" }
  | { readonly kind: "INCONCLUSIVE"; readonly error: unknown };

async function publicationRecords(gateway: GhGateway, endpoint: string): Promise<unknown> {
  let result: Awaited<ReturnType<GhGateway["run"]>>;
  try {
    result = await gateway.run(["api", endpoint, "--method", "GET", "--paginate", "--slurp"]);
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    if (error instanceof PublicationFailure) throw error;
    throw new PublicationFailure("preflight", error instanceof Error ? error.message : String(error), { cause: error });
  }
  try {
    return JSON.parse(result.stdout) as unknown;
  } catch {
    throw new PublicationFailure("preflight", "GitHub publication reconciliation returned invalid JSON");
  }
}

/**
 * Looks up a marker on exactly the target sealed at the POST fence. This is
 * deliberately read-only: endpoint selection is never re-derived during
 * recovery and an unreadable response is not absence evidence.
 */
export async function reconcilePublishedVerdict(
  gateway: GhGateway,
  target: PublicationTarget,
  verdict: Verdict,
  pr: HeadPullRequestRef,
  body: string,
): Promise<PublicationReconciliation> {
  assertPullRequestRef(pr);
  assertHeadSha(pr.headSha);
  if (target !== "formal_review" && target !== "comment_review")
    return {
      kind: "INCONCLUSIVE",
      error: new PublicationFailure("preflight", "GitHub publication reconciliation target is invalid"),
    };
  try {
    publicationMarker(body, pr.headSha);
    const identity = await gateway.verifyUser();
    const endpoint = `repos/${repositorySlug(pr)}/pulls/${pr.number}/reviews`;
    const records = await publicationRecords(gateway, endpoint);
    const matches = matchingReview(records, target, body, identity.login, verdict, pr.headSha);
    return matches ? { kind: "MATCH", publication: { verdict, body, publication: target } } : { kind: "NOT_OBSERVED" };
  } catch (error) {
    return { kind: "INCONCLUSIVE", error };
  }
}
/** Posts one exact-head review using the host-selected mutation target. */
export async function publishVerdict(
  gateway: GhGateway,
  verdict: Verdict,
  pr: HeadPullRequestRef,
  body: string,
  allowCommentTarget: boolean,
  verifyMutationTarget: MutationTargetVerifier,
  beforePost: BeforePost,
): Promise<PublishedVerdict> {
  assertPullRequestRef(pr);
  assertHeadSha(pr.headSha);
  publicationMarker(body, pr.headSha);
  let target: MutationTarget;
  try {
    target = await verifyMutationTarget();
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    if (error instanceof PublicationFailure) throw error;
    throw new PublicationFailure("preflight", "Mutation target changed before publication", { cause: error });
  }
  if (target !== "formal_review" && target !== "comment_review") {
    throw new PublicationFailure("preflight", "Mutation target verifier returned an invalid target");
  }
  if (target === "comment_review" && !allowCommentTarget) {
    throw new PublicationFailure("preflight", "Comment-review target is not authorized");
  }
  try {
    beforePost(target);
  } catch (error) {
    throw new PublicationFailure("preflight", "POST fence rejected publication", { cause: error });
  }
  try {
    await gateway.run([
      "api",
      `repos/${repositorySlug(pr)}/pulls/${pr.number}/reviews`,
      "--method",
      "POST",
      "--raw-field",
      `event=${target === "comment_review" ? "COMMENT" : verdict === "CHANGES_REQUESTED" ? "REQUEST_CHANGES" : "APPROVE"}`,
      "--raw-field",
      `body=${body}`,
      "--raw-field",
      `commit_id=${pr.headSha}`,
    ]);
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    throw new PublicationFailure("post", error instanceof Error ? error.message : String(error), { cause: error });
  }
  return { verdict, body, publication: target };
}
