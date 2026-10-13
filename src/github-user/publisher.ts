import type { GhGateway } from "./gh-gateway.js";
import { assertHeadSha, assertPullRequestRef, type HeadPullRequestRef, repositorySlug, type Verdict } from "./types.js";

export interface PublishedVerdict {
  readonly verdict: Verdict;
  readonly body: string;
  readonly publication: "formal_review" | "pr_comment";
}

export type PublicationMarker = `<!-- parang:${string} -->`;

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

function publicationMarker(body: string): PublicationMarker {
  const matches = body.match(/<!-- parang:([A-Za-z0-9._:-]+) -->/g);
  if (!matches || matches.length !== 1)
    throw new TypeError("publication body must contain exactly one deterministic Parang marker");
  return matches[0] as PublicationMarker;
}

function matchingFormalReview(
  value: unknown,
  marker: PublicationMarker,
  body: string,
  login: string,
  verdict: Verdict,
  headSha: string,
): boolean {
  if (Array.isArray(value))
    return value.some((item) => matchingFormalReview(item, marker, body, login, verdict, headSha));
  if (value === null || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  const user = record.user;
  if (
    record.body !== body ||
    publicationMarkers(record.body).length !== 1 ||
    publicationMarkers(record.body)[0] !== marker ||
    user === null ||
    typeof user !== "object" ||
    Array.isArray(user)
  )
    return false;
  if (String((user as Record<string, unknown>).login).toLowerCase() !== login.toLowerCase()) return false;
  const event = verdict === "CHANGES_REQUESTED" ? "CHANGES_REQUESTED" : "APPROVED";
  return (
    (record.state === event || record.state === "DISMISSED") &&
    typeof record.commit_id === "string" &&
    record.commit_id.toLowerCase() === headSha.toLowerCase()
  );
}

function matchingPullRequestComment(value: unknown, marker: PublicationMarker, body: string, login: string): boolean {
  if (Array.isArray(value)) return value.some((item) => matchingPullRequestComment(item, marker, body, login));
  if (value === null || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  const user = record.user;
  return (
    record.body === body &&
    publicationMarkers(record.body).length === 1 &&
    publicationMarkers(record.body)[0] === marker &&
    user !== null &&
    typeof user === "object" &&
    !Array.isArray(user) &&
    String((user as Record<string, unknown>).login).toLowerCase() === login.toLowerCase()
  );
}

function publicationMarkers(body: string): string[] {
  return body.match(/<!-- parang:[A-Za-z0-9._:-]+ -->/g) ?? [];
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
  if (target !== "formal_review" && target !== "pr_comment")
    return {
      kind: "INCONCLUSIVE",
      error: new PublicationFailure("preflight", "GitHub publication reconciliation target is invalid"),
    };
  const marker = publicationMarker(body);
  try {
    const identity = await gateway.verifyUser();
    const endpoint =
      target === "formal_review"
        ? `repos/${repositorySlug(pr)}/pulls/${pr.number}/reviews`
        : `repos/${repositorySlug(pr)}/issues/${pr.number}/comments`;
    const records = await publicationRecords(gateway, endpoint);
    const matches =
      target === "formal_review"
        ? matchingFormalReview(records, marker, body, identity.login, verdict, pr.headSha)
        : matchingPullRequestComment(records, marker, body, identity.login);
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
  publicationMarker(body);
  let target: MutationTarget;
  try {
    target = await verifyMutationTarget();
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    if (error instanceof PublicationFailure) throw error;
    throw new PublicationFailure("preflight", "Mutation target changed before publication", { cause: error });
  }
  if (target !== "formal_review" && target !== "pr_comment") {
    throw new PublicationFailure("preflight", "Mutation target verifier returned an invalid target");
  }
  if (target === "pr_comment") {
    if (!allowCommentTarget) throw new PublicationFailure("preflight", "Pull request comment target is not authorized");
    try {
      beforePost(target);
    } catch (error) {
      throw new PublicationFailure("preflight", "POST fence rejected publication", { cause: error });
    }
    try {
      await gateway.run([
        "api",
        `repos/${repositorySlug(pr)}/issues/${pr.number}/comments`,
        "--method",
        "POST",
        "--raw-field",
        `body=${body}`,
      ]);
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") throw error;
      throw new PublicationFailure("post", error instanceof Error ? error.message : String(error), { cause: error });
    }
    return { verdict, body, publication: "pr_comment" };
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
      `event=${verdict === "CHANGES_REQUESTED" ? "REQUEST_CHANGES" : "APPROVE"}`,
      "--raw-field",
      `body=${body}`,
      "--raw-field",
      `commit_id=${pr.headSha}`,
    ]);
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    throw new PublicationFailure("post", error instanceof Error ? error.message : String(error), { cause: error });
  }
  return { verdict, body, publication: "formal_review" };
}
