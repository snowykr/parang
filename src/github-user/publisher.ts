import { redactCredentialMaterial } from "../review/renderer.js";
import type { PublicationReviewResult } from "../storage/repository-types.js";
import type { GhGateway } from "./gh-gateway.js";
import { parseGitHubUserJson } from "./gh-gateway-json.js";
import { assertHeadSha, assertPullRequestRef, type HeadPullRequestRef, repositorySlug, type Verdict } from "./types.js";

export interface PublishedVerdict extends PublicationReviewResult {
  readonly verdict: Verdict;
  readonly body: string;
  readonly publication: "formal_review" | "pr_comment";
}

function reviewResult(
  record: Record<string, unknown>,
  target: PublicationTarget,
  verdict: Verdict,
  headSha: string,
): PublicationReviewResult {
  const reviewState = target === "pr_comment" ? "COMMENTED" : verdict;
  if (
    typeof record.id !== "number" ||
    !Number.isSafeInteger(record.id) ||
    record.id <= 0 ||
    typeof record.commit_id !== "string" ||
    record.commit_id.toLowerCase() !== headSha.toLowerCase() ||
    (record.state !== reviewState && !(target === "formal_review" && record.state === "DISMISSED")) ||
    typeof record.submitted_at !== "string" ||
    !Number.isFinite(Date.parse(record.submitted_at))
  )
    throw new TypeError("GitHub review returned an incomplete or mismatched publication result");
  return {
    reviewId: record.id,
    reviewHeadSha: record.commit_id.toLowerCase(),
    reviewState,
    submittedAt: record.submitted_at,
  };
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

function matchingReview(
  record: Record<string, unknown>,
  target: PublicationTarget,
  marker: PublicationMarker,
  body: string,
  publisherUserId: string,
  verdict: Verdict,
  headSha: string,
): boolean {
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
  if ((user as Record<string, unknown>).id !== publisherUserId) return false;
  const event =
    target === "pr_comment" ? "COMMENTED" : verdict === "CHANGES_REQUESTED" ? "CHANGES_REQUESTED" : "APPROVED";
  return (
    (record.state === event || (target === "formal_review" && record.state === "DISMISSED")) &&
    typeof record.commit_id === "string" &&
    record.commit_id.toLowerCase() === headSha.toLowerCase()
  );
}

function publicationMarkers(body: string): string[] {
  return body.match(/<!-- parang:[A-Za-z0-9._:-]+ -->/g) ?? [];
}

/** Host-owned final mutation target selected from one coherent PR observation. */
export type MutationTarget = PublishedVerdict["publication"];
/** Historical durable token `pr_comment` means a native PR review with event COMMENT, never an issue comment. */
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

async function publicationRecords(
  gateway: GhGateway,
  endpoint: string,
): Promise<{ records: Record<string, unknown>[]; unknownActor: boolean }> {
  let result: Awaited<ReturnType<GhGateway["run"]>>;
  try {
    result = await gateway.run(["api", endpoint, "--method", "GET", "--paginate", "--slurp"]);
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    if (error instanceof PublicationFailure) throw error;
    throw new PublicationFailure("preflight", error instanceof Error ? error.message : String(error), { cause: error });
  }
  let pages: unknown;
  try {
    pages = parseGitHubUserJson(result.stdout, "unknown");
  } catch {
    throw new PublicationFailure("preflight", "GitHub publication reconciliation returned invalid JSON");
  }
  if (!Array.isArray(pages) || pages.length === 0 || pages.some((page) => !Array.isArray(page)))
    throw new PublicationFailure("preflight", "GitHub publication reconciliation returned incomplete review pages");
  const records: Record<string, unknown>[] = [];
  let unknownActor = false;
  for (const page of pages) {
    for (const value of page) {
      if (value === null || typeof value !== "object" || Array.isArray(value))
        throw new PublicationFailure("preflight", "GitHub publication reconciliation returned an unreadable review");
      const record = value as Record<string, unknown>;
      const user = record.user;
      const pending = record.state === "PENDING";
      if (
        (record.body !== null && typeof record.body !== "string") ||
        !["PENDING", "COMMENTED", "APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(String(record.state)) ||
        (!(pending && record.commit_id === null) &&
          (typeof record.commit_id !== "string" || !/^[a-f0-9]{40}$/i.test(record.commit_id))) ||
        (!(pending && (record.submitted_at === null || record.submitted_at === undefined)) &&
          (typeof record.submitted_at !== "string" || !Number.isFinite(Date.parse(record.submitted_at))))
      )
        throw new PublicationFailure("preflight", "GitHub publication reconciliation returned an incomplete review");
      if (
        user === null ||
        typeof user !== "object" ||
        Array.isArray(user) ||
        typeof (user as Record<string, unknown>).login !== "string" ||
        !(user as Record<string, unknown>).login ||
        typeof (user as Record<string, unknown>).id !== "string" ||
        !/^[1-9][0-9]*$/.test((user as Record<string, unknown>).id as string)
      ) {
        unknownActor = true;
        continue;
      }
      records.push(record);
    }
  }
  return { records, unknownActor };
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
  rawBody: string,
  expectedPublisherUserId: string,
): Promise<PublicationReconciliation> {
  // Enforced here as well as in the renderer: a caller that never rendered the
  // body must still not reconcile against a credential-bearing publication.
  const body = redactCredentialMaterial(rawBody);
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
    if (
      typeof expectedPublisherUserId !== "string" ||
      !/^[1-9][0-9]*$/.test(expectedPublisherUserId) ||
      !identity ||
      identity.id !== expectedPublisherUserId ||
      typeof identity.login !== "string" ||
      !identity.login
    )
      throw new Error("GitHub USER identity does not match the sealed publication publisher");
    const endpoint = `repos/${repositorySlug(pr)}/pulls/${pr.number}/reviews`;
    const { records, unknownActor } = await publicationRecords(gateway, endpoint);
    const match = records.find((record) =>
      matchingReview(record, target, marker, body, expectedPublisherUserId, verdict, pr.headSha),
    );
    return match
      ? {
          kind: "MATCH",
          publication: { verdict, body, publication: target, ...reviewResult(match, target, verdict, pr.headSha) },
        }
      : unknownActor
        ? {
            kind: "INCONCLUSIVE",
            error: new PublicationFailure(
              "preflight",
              "GitHub publication reconciliation returned an unknown review actor",
            ),
          }
        : { kind: "NOT_OBSERVED" };
  } catch (error) {
    return { kind: "INCONCLUSIVE", error };
  }
}
/** Posts one exact-head review using the host-selected mutation target. */
export async function publishVerdict(
  gateway: GhGateway,
  verdict: Verdict,
  pr: HeadPullRequestRef,
  rawBody: string,
  allowCommentTarget: boolean,
  verifyMutationTarget: MutationTargetVerifier,
  beforePost: BeforePost,
): Promise<PublishedVerdict> {
  // The publication boundary enforces the same redaction as the renderer, so a
  // future caller cannot publish credential-shaped text by skipping it.
  const body = redactCredentialMaterial(rawBody);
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
  if (target === "pr_comment" && !allowCommentTarget)
    throw new PublicationFailure("preflight", "Pull request comment target is not authorized");
  try {
    beforePost(target);
  } catch (error) {
    throw new PublicationFailure("preflight", "POST fence rejected publication", { cause: error });
  }
  try {
    const result = await gateway.run(
      ["api", `repos/${repositorySlug(pr)}/pulls/${pr.number}/reviews`, "--method", "POST", "--input", "-"],
      JSON.stringify({
        event: target === "pr_comment" ? "COMMENT" : verdict === "CHANGES_REQUESTED" ? "REQUEST_CHANGES" : "APPROVE",
        body,
        commit_id: pr.headSha,
      }),
    );
    let response: unknown;
    try {
      response = JSON.parse(result.stdout);
    } catch {
      throw new TypeError("GitHub review POST returned invalid JSON");
    }
    if (
      response === null ||
      typeof response !== "object" ||
      Array.isArray(response) ||
      !("submitted_at" in response) ||
      typeof response.submitted_at !== "string" ||
      !Number.isFinite(Date.parse(response.submitted_at))
    )
      throw new TypeError("GitHub review POST returned no authenticated submission time");
    return {
      verdict,
      body,
      publication: target,
      ...reviewResult(response as Record<string, unknown>, target, verdict, pr.headSha),
    };
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    throw new PublicationFailure("post", error instanceof Error ? error.message : String(error), { cause: error });
  }
}
