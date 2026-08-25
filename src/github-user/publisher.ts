import type { GhGateway } from "./gh-gateway.js";
import {
  assertHeadSha,
  assertPullRequestRef,
  repositorySlug,
  type HeadPullRequestRef,

  type Verdict,
} from "./types.js";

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
  if (!matches || matches.length !== 1) throw new TypeError("publication body must contain exactly one deterministic Parang marker");
  return matches[0] as PublicationMarker;
}

function matchingFormalReview(value: unknown, marker: PublicationMarker, login: string, verdict: Verdict, headSha: string): boolean {
  if (Array.isArray(value)) return value.some((item) => matchingFormalReview(item, marker, login, verdict, headSha));
  if (value === null || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  const user = record.user;
  if (typeof record.body !== "string" || publicationMarkers(record.body).length !== 1 || publicationMarkers(record.body)[0] !== marker || user === null || typeof user !== "object" || Array.isArray(user)) return false;
  if (String((user as Record<string, unknown>).login).toLowerCase() !== login.toLowerCase()) return false;
  const event = verdict === "CHANGES_REQUESTED" ? "CHANGES_REQUESTED" : "APPROVED";
  return record.state === event && typeof record.commit_id === "string" && record.commit_id.toLowerCase() === headSha.toLowerCase();
}

function matchingPullRequestComment(value: unknown, marker: PublicationMarker, login: string): boolean {
  if (Array.isArray(value)) return value.some((item) => matchingPullRequestComment(item, marker, login));
  if (value === null || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  const user = record.user;
  return typeof record.body === "string"
    && publicationMarkers(record.body).length === 1
    && publicationMarkers(record.body)[0] === marker
    && user !== null
    && typeof user === "object"
    && !Array.isArray(user)
    && String((user as Record<string, unknown>).login).toLowerCase() === login.toLowerCase();
}

function publicationMarkers(body: string): string[] {
  return body.match(/<!-- parang:[A-Za-z0-9._:-]+ -->/g) ?? [];
}

interface PublicationTarget {
  readonly publication: PublishedVerdict["publication"];
  readonly login: string;
}

interface PublicationLookup {
  readonly login: string;
  readonly pullRequestAuthorLogin: string | undefined;
  readonly isDraft: boolean;
}

async function publicationTarget(gateway: GhGateway, pr: HeadPullRequestRef, commentOnSelfReview: boolean, allowDraft = false): Promise<PublicationTarget> {
  let identity: Awaited<ReturnType<GhGateway["verifyUser"]>>;
  let current: Awaited<ReturnType<GhGateway["getPullRequest"]>>;
  try {
    [identity, current] = await Promise.all([gateway.verifyUser(), gateway.getPullRequest(pr)]);
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    if (error instanceof PublicationFailure) throw error;
    throw new PublicationFailure("preflight", error instanceof Error ? error.message : String(error), { cause: error });
  }
  if (current.state !== "OPEN" || (current.isDraft && !allowDraft) || current.headRefOid.toLowerCase() !== pr.headSha.toLowerCase()) {
    throw new PublicationFailure("preflight", "Pull request changed before formal review publication");
  }
  return {
    login: identity.login,
    publication: (allowDraft && current.isDraft) || (commentOnSelfReview && typeof current.authorLogin === "string" && current.authorLogin.toLowerCase() === identity.login.toLowerCase())
      ? "pr_comment"
      : "formal_review",
  };
}

async function publicationLookup(gateway: GhGateway, pr: HeadPullRequestRef): Promise<PublicationLookup> {
  let identity: Awaited<ReturnType<GhGateway["verifyUser"]>>;
  let current: Awaited<ReturnType<GhGateway["getPullRequest"]>>;
  try {
    [identity, current] = await Promise.all([gateway.verifyUser(), gateway.getPullRequest(pr)]);
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    if (error instanceof PublicationFailure) throw error;
    throw new PublicationFailure("preflight", error instanceof Error ? error.message : String(error), { cause: error });
  }
  return { login: identity.login, pullRequestAuthorLogin: typeof current.authorLogin === "string" ? current.authorLogin : undefined, isDraft: current.isDraft };
}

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

/** Checks GitHub for a prior mutation bearing this review's deterministic marker. */
export async function findPublishedVerdict(gateway: GhGateway, verdict: Verdict, pr: HeadPullRequestRef, body: string, commentOnSelfReview = true, allowStaleHead = false, allowDraft = false): Promise<PublishedVerdict | null> {
  assertPullRequestRef(pr);
  assertHeadSha(pr.headSha);
  const marker = publicationMarker(body);
  // The stale-head argument is retained for callers compiled against the
  // original API. Read-only reconciliation deliberately never applies that
  // mutation preflight gate.
  void allowStaleHead;
  const lookup = await publicationLookup(gateway, pr);
  const selfAuthored = typeof lookup.pullRequestAuthorLogin === "string" && lookup.pullRequestAuthorLogin.toLowerCase() === lookup.login.toLowerCase();
  const commentsEndpoint = `repos/${repositorySlug(pr)}/issues/${pr.number}/comments`;
  const reviewsEndpoint = `repos/${repositorySlug(pr)}/pulls/${pr.number}/reviews`;

  // Self-authored reviews are issue comments. Their historical marker must
  // remain discoverable after the PR changes state, head, or draft status.
  if (commentOnSelfReview && selfAuthored) {
    const records = await publicationRecords(gateway, commentsEndpoint);
    return matchingPullRequestComment(records, marker, lookup.login) ? { verdict, body, publication: "pr_comment" } : null;
  }

  const reviews = await publicationRecords(gateway, reviewsEndpoint);
  if (matchingFormalReview(reviews, marker, lookup.login, verdict, pr.headSha)) {
    return { verdict, body, publication: "formal_review" };
  }
  if (allowDraft) {
    const comments = await publicationRecords(gateway, commentsEndpoint);
    if (matchingPullRequestComment(comments, marker, lookup.login)) return { verdict, body, publication: "pr_comment" };
  }
  return null;
}
/** Posts one exact-head formal review using the controller credential. */
export async function publishVerdict(
  gateway: GhGateway,
  verdict: Verdict,
  pr: HeadPullRequestRef,
  body: string,
  commentOnSelfReview = true,
  allowDraft = false,
  verifyMutationTarget?: () => Promise<boolean | undefined>,
): Promise<PublishedVerdict> {
  assertPullRequestRef(pr);
  assertHeadSha(pr.headSha);
  publicationMarker(body);
  const target = await publicationTarget(gateway, pr, commentOnSelfReview, allowDraft);
  const verifyTarget = async (): Promise<void> => {
    if (verifyMutationTarget === undefined) return;
    let current: boolean | undefined;
    try {
      current = await verifyMutationTarget();
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") throw error;
      throw new PublicationFailure("preflight", "Mutation target changed before publication", { cause: error });
    }
    if (current === false) throw new PublicationFailure("preflight", "Mutation target changed before publication");
  };
  if (target.publication === "pr_comment") {
    if (!allowDraft) throw new PublicationFailure("preflight", "Self-review issue comments cannot be bound to an exact commit");
    await verifyTarget();
    try {
      await gateway.run([
        "api", `repos/${repositorySlug(pr)}/issues/${pr.number}/comments`, "--method", "POST",
        "--raw-field", `body=${body}`,
      ]);
    } catch (error) {
      if (error instanceof DOMException && error.name === "AbortError") throw error;
      throw new PublicationFailure("post", error instanceof Error ? error.message : String(error), { cause: error });
    }
    return { verdict, body, publication: "pr_comment" };
  }
  try {
    await gateway.preflightFormalReview?.(pr);
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    throw new PublicationFailure("preflight", error instanceof Error ? error.message : String(error), { cause: error });
  }
  await verifyTarget();
  try {
    await gateway.run([
      "api", `repos/${repositorySlug(pr)}/pulls/${pr.number}/reviews`, "--method", "POST",
      "--raw-field", `event=${verdict === "CHANGES_REQUESTED" ? "REQUEST_CHANGES" : "APPROVE"}`,
      "--raw-field", `body=${body}`,
      "--raw-field", `commit_id=${pr.headSha}`,
    ]);
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    throw new PublicationFailure("post", error instanceof Error ? error.message : String(error), { cause: error });
  }
  return { verdict, body, publication: "formal_review" };
}
