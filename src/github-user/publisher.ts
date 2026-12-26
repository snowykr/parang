import { redactCredentialMaterial } from "../review/renderer.js";
import type { PublicationFenceRejection, PublicationReviewResult } from "../storage/repository-types.js";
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
  readonly rejection: PublicationFenceRejection | undefined;

  constructor(
    phase: "preflight" | "post",
    message: string,
    options?: { readonly cause?: unknown; readonly rejection?: PublicationFenceRejection },
  ) {
    super(message, options === undefined ? undefined : { cause: options.cause });
    this.name = "PublicationFailure";
    this.phase = phase;
    this.cause = options?.cause;
    this.rejection = options?.rejection;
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
  retainUnknownActors = false,
): Promise<Record<string, unknown>[]> {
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
  for (const page of pages) {
    for (const value of page) {
      if (value === null || typeof value !== "object" || Array.isArray(value))
        throw new PublicationFailure("preflight", "GitHub publication reconciliation returned an unreadable review");
      const record = value as Record<string, unknown>;
      const user = record.user;
      const pending = record.state === "PENDING";
      if (
        (retainUnknownActors &&
          (typeof record.id !== "number" || !Number.isSafeInteger(record.id) || record.id <= 0)) ||
        (record.body !== null && typeof record.body !== "string") ||
        !["PENDING", "COMMENTED", "APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(String(record.state)) ||
        (!(pending && record.commit_id === null) &&
          (typeof record.commit_id !== "string" ||
            !(retainUnknownActors ? /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i : /^[a-f0-9]{40}$/i).test(record.commit_id))) ||
        (!(pending && (record.submitted_at === null || record.submitted_at === undefined)) &&
          (typeof record.submitted_at !== "string" || !Number.isFinite(Date.parse(record.submitted_at))))
      )
        throw new PublicationFailure("preflight", "GitHub publication reconciliation returned an incomplete review");
      // Normal review recovery ignores unknown actors. Notice recovery must retain them:
      // a same-marker review from an unreadable actor is ambiguity, never absence.
      if (
        !retainUnknownActors &&
        (user === null ||
          typeof user !== "object" ||
          Array.isArray(user) ||
          typeof (user as Record<string, unknown>).login !== "string" ||
          !(user as Record<string, unknown>).login ||
          typeof (user as Record<string, unknown>).id !== "string" ||
          !/^[1-9][0-9]*$/.test((user as Record<string, unknown>).id as string))
      )
        continue;
      records.push(record);
    }
  }
  return records;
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
    const records = await publicationRecords(gateway, endpoint);
    const match = records.find((record) =>
      matchingReview(record, target, marker, body, expectedPublisherUserId, verdict, pr.headSha),
    );
    return match
      ? {
          kind: "MATCH",
          publication: { verdict, body, publication: target, ...reviewResult(match, target, verdict, pr.headSha) },
        }
      : { kind: "NOT_OBSERVED" };
  } catch (error) {
    return { kind: "INCONCLUSIVE", error };
  }
}

export interface PublishedCheckoutPolicyComment extends PublicationReviewResult {
  readonly reviewState: "COMMENTED";
  readonly body: string;
  readonly publication: "pr_comment";
}

function checkoutPolicyMarker(body: string): PublicationMarker {
  if (
    typeof body !== "string" ||
    new TextEncoder().encode(body).byteLength > 4096 ||
    redactCredentialMaterial(body) !== body ||
    body.includes("Reviewed the exact remote head:") ||
    body.includes("parang:pub.v2")
  )
    throw new TypeError("Checkout policy notice must be a bounded, already-redacted sealed body");
  const marker = publicationMarker(body);
  if (!/^<!-- parang:blocked\.v1:[a-f0-9]{64} -->$/.test(marker) || (body.match(/<!--\s*parang:/g) ?? []).length !== 1)
    throw new TypeError("Checkout policy notice must contain exactly one blocked.v1 marker");
  const markerOffset = body.indexOf(marker);
  if (
    !/(?:^|\n)Reported by parang$/.test(body.slice(0, markerOffset).trimEnd()) ||
    body.slice(markerOffset + marker.length).trim() !== ""
  )
    throw new TypeError("Checkout policy notice must end with Reported by parang followed by its marker");
  return marker;
}

function checkoutPolicyPublication(
  record: Record<string, unknown>,
  pr: HeadPullRequestRef,
  body: string,
  marker: PublicationMarker,
  expectedPublisherUserId: string,
): PublishedCheckoutPolicyComment {
  const user = record.user;
  if (
    record.body !== body ||
    publicationMarkers(body).length !== 1 ||
    publicationMarkers(body)[0] !== marker ||
    user === null ||
    typeof user !== "object" ||
    Array.isArray(user) ||
    (user as Record<string, unknown>).id !== expectedPublisherUserId ||
    typeof (user as Record<string, unknown>).login !== "string" ||
    !(user as Record<string, unknown>).login ||
    typeof record.id !== "number" ||
    !Number.isSafeInteger(record.id) ||
    record.id <= 0 ||
    record.state !== "COMMENTED" ||
    typeof record.commit_id !== "string" ||
    record.commit_id.toLowerCase() !== pr.headSha.toLowerCase() ||
    typeof record.submitted_at !== "string" ||
    !Number.isFinite(Date.parse(record.submitted_at))
  )
    throw new TypeError("GitHub checkout policy review does not match the sealed notice and publisher");
  return {
    reviewId: record.id,
    reviewHeadSha: record.commit_id.toLowerCase(),
    reviewState: "COMMENTED",
    submittedAt: record.submitted_at,
    body,
    publication: "pr_comment",
  };
}

/**
 * Authenticates the gateway user and reads every native review page before
 * concluding absence. Same-marker conflicts, including unknown actors, are
 * inconclusive. A MATCH is remote evidence only: callers must freshly verify
 * notice authority before confirming it in their store; no local fence is implied.
 */
export async function reconcileCheckoutPolicyComment(
  gateway: GhGateway,
  pr: HeadPullRequestRef,
  rawBody: string,
  expectedPublisherUserId: string,
): Promise<
  | { readonly kind: "MATCH"; readonly publication: PublishedCheckoutPolicyComment }
  | { readonly kind: "NOT_OBSERVED" }
  | { readonly kind: "INCONCLUSIVE"; readonly error: unknown }
> {
  try {
    assertPullRequestRef(pr);
    assertHeadSha(pr.headSha);
    const marker = checkoutPolicyMarker(rawBody);
    const identity = await gateway.verifyUser();
    if (
      typeof expectedPublisherUserId !== "string" ||
      !/^[1-9][0-9]*$/.test(expectedPublisherUserId) ||
      !identity ||
      identity.id !== expectedPublisherUserId ||
      typeof identity.login !== "string" ||
      !identity.login
    )
      throw new TypeError("GitHub USER identity does not match the sealed checkout policy publisher");
    const endpoint = `repos/${repositorySlug(pr)}/pulls/${pr.number}/reviews`;
    const records = await publicationRecords(gateway, endpoint, true);
    const candidates = records.filter((record) => typeof record.body === "string" && record.body.includes(marker));
    if (candidates.length === 0) return { kind: "NOT_OBSERVED" };
    if (candidates.length !== 1) throw new TypeError("GitHub checkout policy notice marker occurs in multiple reviews");
    return {
      kind: "MATCH",
      publication: checkoutPolicyPublication(candidates[0]!, pr, rawBody, marker, expectedPublisherUserId),
    };
  } catch (error) {
    return {
      kind: "INCONCLUSIVE",
      error: new PublicationFailure("preflight", error instanceof Error ? error.message : String(error), {
        cause: error,
      }),
    };
  }
}

/**
 * Posts only a native exact-commit COMMENT; the sealed body is never rewritten.
 * Gateway construction fixes the host. verifyAuthority MUST freshly verify the
 * caller's host/publisher pins, exact PR head/base/open state, request,
 * description, policy, custody, stop, successor and abort authority. It runs
 * only after complete authenticated absence discovery. beforePost MUST be the
 * notice-owned synchronous final CAS, not a normal review claim or target selector.
 * No await intervenes between that fence and transport; every later failure is
 * ambiguous and is never automatically resent here.
 * A recovered result still requires fresh caller authority before store confirmation
 * and deliberately does not invoke verifyAuthority or fabricate a local POST fence.
 */
export async function publishCheckoutPolicyComment(
  gateway: GhGateway,
  pr: HeadPullRequestRef,
  rawBody: string,
  expectedPublisherUserId: string,
  verifyAuthority: () => Promise<void>,
  beforePost: () => void,
): Promise<
  | { readonly kind: "published" | "recovered"; readonly publication: PublishedCheckoutPolicyComment }
  | { readonly kind: "inconclusive"; readonly error: unknown }
> {
  let marker: PublicationMarker;
  try {
    marker = checkoutPolicyMarker(rawBody);
    if (typeof verifyAuthority !== "function" || typeof beforePost !== "function")
      throw new TypeError("Checkout policy publication requires authority verification and a synchronous POST fence");
  } catch (error) {
    return {
      kind: "inconclusive",
      error: new PublicationFailure("preflight", "Invalid checkout policy publication", { cause: error }),
    };
  }
  const discovery = await reconcileCheckoutPolicyComment(gateway, pr, rawBody, expectedPublisherUserId);
  if (discovery.kind === "MATCH") return { kind: "recovered", publication: discovery.publication };
  if (discovery.kind === "INCONCLUSIVE") return { kind: "inconclusive", error: discovery.error };
  try {
    await verifyAuthority();
  } catch (error) {
    return {
      kind: "inconclusive",
      error: new PublicationFailure("preflight", "Checkout policy authority changed before publication", {
        cause: error,
      }),
    };
  }
  try {
    beforePost();
  } catch (error) {
    return {
      kind: "inconclusive",
      error: new PublicationFailure("preflight", "Checkout policy POST fence rejected publication", { cause: error }),
    };
  }
  try {
    const result = await postNativeReview(gateway, pr, "COMMENT", rawBody);
    const response: unknown = JSON.parse(result.stdout);
    if (response === null || typeof response !== "object" || Array.isArray(response))
      throw new TypeError("GitHub checkout policy POST returned an unreadable review");
    const reviewId = (response as Record<string, unknown>).id;
    if (typeof reviewId !== "number" || !Number.isSafeInteger(reviewId) || reviewId <= 0)
      throw new TypeError("GitHub checkout policy POST returned no valid review ID");
    const readback = await gateway.run([
      "api",
      `repos/${repositorySlug(pr)}/pulls/${pr.number}/reviews/${reviewId}`,
      "--method",
      "GET",
    ]);
    const record = parseGitHubUserJson(readback.stdout);
    if (record === null || typeof record !== "object" || Array.isArray(record))
      throw new TypeError("GitHub checkout policy readback returned an unreadable review");
    const publication = checkoutPolicyPublication(
      record as Record<string, unknown>,
      pr,
      rawBody,
      marker,
      expectedPublisherUserId,
    );
    if (publication.reviewId !== reviewId)
      throw new TypeError("GitHub checkout policy readback returned a different review ID");
    return { kind: "published", publication };
  } catch (error) {
    return {
      kind: "inconclusive",
      error: new PublicationFailure("post", error instanceof Error ? error.message : String(error), { cause: error }),
    };
  }
}

function postNativeReview(
  gateway: GhGateway,
  pr: HeadPullRequestRef,
  event: "COMMENT" | "REQUEST_CHANGES" | "APPROVE",
  body: string,
): ReturnType<GhGateway["run"]> {
  return gateway.run(
    ["api", `repos/${repositorySlug(pr)}/pulls/${pr.number}/reviews`, "--method", "POST", "--input", "-"],
    JSON.stringify({ event, body, commit_id: pr.headSha }),
  );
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
    if (error instanceof PublicationFailure && error.rejection !== undefined) throw error;
    throw new PublicationFailure("preflight", "POST fence rejected publication", {
      rejection: { code: "rejected", reason: "POST fence rejected publication" },
    });
  }
  try {
    const result = await postNativeReview(
      gateway,
      pr,
      target === "pr_comment" ? "COMMENT" : verdict === "CHANGES_REQUESTED" ? "REQUEST_CHANGES" : "APPROVE",
      body,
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
