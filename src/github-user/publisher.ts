import type { GhGateway } from "./gh-gateway.js";
import {
  assertHeadSha,
  assertPullRequestRef,
  repositorySlug,
  renderParangBody,
  type HeadPullRequestRef,
  type PullRequestRef,
  type Verdict,
} from "./types.js";

export interface PublishedVerdict {
  readonly verdict: Verdict;
  readonly body: string;
  readonly publication: "formal_review" | "comment";
}
export type RequestChangesDismissal = "dismissed" | "already_dismissed" | "not_found";

export type PublicationMarker = `<!-- parang:${string} -->`;

function publicationMarker(body: string): PublicationMarker {
  const matches = body.match(/<!-- parang:([A-Za-z0-9._:-]+) -->/g);
  if (!matches || matches.length !== 1) throw new TypeError("publication body must contain exactly one deterministic Parang marker");
  return matches[0] as PublicationMarker;
}

function matchingPublication(value: unknown, marker: PublicationMarker, login: string, verdict: Verdict, headSha?: string): boolean {
  if (Array.isArray(value)) return value.some((item) => matchingPublication(item, marker, login, verdict, headSha));
  if (value === null || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  const user = record.user;
  if (typeof record.body !== "string" || !record.body.includes(marker) || user === null || typeof user !== "object" || Array.isArray(user)) return false;
  if (String((user as Record<string, unknown>).login).toLowerCase() !== login.toLowerCase()) return false;
  if (verdict !== "REQUEST_CHANGES") return true;
  return record.state === "CHANGES_REQUESTED" && typeof record.commit_id === "string"
    && headSha !== undefined && record.commit_id.toLowerCase() === headSha.toLowerCase();
}
function matchingRequestChangesReview(value: unknown, marker: PublicationMarker, login: string, headSha: string): { readonly id: number; readonly state: "CHANGES_REQUESTED" | "DISMISSED" } | undefined {
  if (Array.isArray(value)) {
    let dismissed: { readonly id: number; readonly state: "CHANGES_REQUESTED" | "DISMISSED" } | undefined;
    for (const item of value) {
      const review = matchingRequestChangesReview(item, marker, login, headSha);
      if (review?.state === "CHANGES_REQUESTED") return review;
      dismissed ??= review;
    }
    return dismissed;
  }
  if (value === null || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  const user = record.user;
  if (typeof record.body !== "string" || !record.body.includes(marker) || user === null || typeof user !== "object" || Array.isArray(user)) return undefined;
  if (String((user as Record<string, unknown>).login).toLowerCase() !== login.toLowerCase() || typeof record.commit_id !== "string" || record.commit_id.toLowerCase() !== headSha.toLowerCase()) return undefined;
  const id = record.id;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) return undefined;
  return record.state === "CHANGES_REQUESTED" || record.state === "DISMISSED" ? { id, state: record.state } : undefined;
}

/** Checks GitHub for a prior mutation bearing this review's deterministic marker. */
export async function findPublishedVerdict(gateway: GhGateway, verdict: Verdict, pr: PullRequestRef, body: string): Promise<PublishedVerdict | null> {
  assertPullRequestRef(pr);
  const rendered = renderParangBody(body);
  const marker = publicationMarker(rendered);
  const endpoint = verdict === "REQUEST_CHANGES"
    ? `repos/${repositorySlug(pr)}/pulls/${pr.number}/reviews`
    : `repos/${repositorySlug(pr)}/issues/${pr.number}/comments`;
  const result = await gateway.run(["api", endpoint, "--method", "GET", "--paginate", "--slurp"]);
  let records: unknown;
  try {
    records = JSON.parse(result.stdout) as unknown;
  } catch {
    throw new Error("GitHub publication reconciliation returned invalid JSON");
  }
  const login = (await gateway.verifyUser()).login;
  const headSha = "headSha" in pr && typeof pr.headSha === "string" ? pr.headSha : undefined;
  if (!matchingPublication(records, marker, login, verdict, headSha)) return null;
  return { verdict, body: rendered, publication: verdict === "REQUEST_CHANGES" ? "formal_review" : "comment" };
}
/** Dismisses Parang's exact-head CI failure review after required CI recovers. */
export async function dismissRequestChanges(gateway: GhGateway, pr: HeadPullRequestRef, body: string): Promise<RequestChangesDismissal> {
  assertPullRequestRef(pr);
  assertHeadSha(pr.headSha);
  const rendered = renderParangBody(body);
  const marker = publicationMarker(rendered);
  const endpoint = `repos/${repositorySlug(pr)}/pulls/${pr.number}/reviews`;
  const records = JSON.parse((await gateway.run(["api", endpoint, "--method", "GET", "--paginate", "--slurp"])).stdout) as unknown;
  const login = (await gateway.verifyUser()).login;
  const review = matchingRequestChangesReview(records, marker, login, pr.headSha);
  if (review === undefined) return "not_found";
  if (review.state === "DISMISSED") return "already_dismissed";
  await gateway.run(["api", `${endpoint}/${review.id}/dismissals`, "--method", "PUT", "--raw-field", "message=Required CI recovered; continuing with code review."]);
  return "dismissed";
}

async function publishComment(gateway: GhGateway, pr: PullRequestRef, body: string): Promise<void> {
  assertPullRequestRef(pr);
  await gateway.run(["pr", "comment", String(pr.number), "--repo", repositorySlug(pr), "--body", body]);
}

/** Posts the only formal review Parang emits: a current-head REQUEST_CHANGES review. */
export async function publishRequestChanges(
  gateway: GhGateway,
  pr: HeadPullRequestRef,
  body: string,
): Promise<PublishedVerdict> {
  assertPullRequestRef(pr);
  assertHeadSha(pr.headSha);
  const rendered = renderParangBody(body);
  await gateway.run([
    "api", `repos/${repositorySlug(pr)}/pulls/${pr.number}/reviews`, "--method", "POST",
    "--raw-field", "event=REQUEST_CHANGES",
    "--raw-field", `body=${rendered}`,
    "--raw-field", `commit_id=${pr.headSha}`,
  ]);
  return { verdict: "REQUEST_CHANGES", body: rendered, publication: "formal_review" };
}

export async function publishVerdict(
  gateway: GhGateway,
  verdict: Exclude<Verdict, "REQUEST_CHANGES">,
  pr: PullRequestRef,
  body: string,
): Promise<PublishedVerdict> {
  const rendered = renderParangBody(body);
  await publishComment(gateway, pr, rendered);
  return { verdict, body: rendered, publication: "comment" };
}
