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
  readonly publication: "formal_review";
}

export type PublicationMarker = `<!-- parang:${string} -->`;

function publicationMarker(body: string): PublicationMarker {
  const matches = body.match(/<!-- parang:([A-Za-z0-9._:-]+) -->/g);
  if (!matches || matches.length !== 1) throw new TypeError("publication body must contain exactly one deterministic Parang marker");
  return matches[0] as PublicationMarker;
}

function matchingPublication(value: unknown, marker: PublicationMarker, login: string, verdict: Verdict, headSha: string): boolean {
  if (Array.isArray(value)) return value.some((item) => matchingPublication(item, marker, login, verdict, headSha));
  if (value === null || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  const user = record.user;
  if (typeof record.body !== "string" || publicationMarkers(record.body).length !== 1 || publicationMarkers(record.body)[0] !== marker || user === null || typeof user !== "object" || Array.isArray(user)) return false;
  if (String((user as Record<string, unknown>).login).toLowerCase() !== login.toLowerCase()) return false;
  const event = verdict === "CHANGES_REQUESTED" ? "CHANGES_REQUESTED" : "APPROVED";
  return record.state === event && typeof record.commit_id === "string" && record.commit_id.toLowerCase() === headSha.toLowerCase();
}

function publicationMarkers(body: string): string[] {
  return body.match(/<!-- parang:[A-Za-z0-9._:-]+ -->/g) ?? [];
}

/** Checks GitHub for a prior mutation bearing this review's deterministic marker. */
export async function findPublishedVerdict(gateway: GhGateway, verdict: Verdict, pr: HeadPullRequestRef, body: string): Promise<PublishedVerdict | null> {
  assertPullRequestRef(pr);
  assertHeadSha(pr.headSha);
  const marker = publicationMarker(body);
  const endpoint = `repos/${repositorySlug(pr)}/pulls/${pr.number}/reviews`;
  const result = await gateway.run(["api", endpoint, "--method", "GET", "--paginate", "--slurp"]);
  let records: unknown;
  try {
    records = JSON.parse(result.stdout) as unknown;
  } catch {
    throw new Error("GitHub publication reconciliation returned invalid JSON");
  }
  const login = (await gateway.verifyUser()).login;
  if (!matchingPublication(records, marker, login, verdict, pr.headSha)) return null;
  return { verdict, body, publication: "formal_review" };
}
/** Posts one exact-head formal review using the controller credential. */
export async function publishVerdict(gateway: GhGateway, verdict: Verdict, pr: HeadPullRequestRef, body: string): Promise<PublishedVerdict> {
  assertPullRequestRef(pr);
  assertHeadSha(pr.headSha);
  publicationMarker(body);
  await gateway.preflightFormalReview?.(pr);
  const current = await gateway.getPullRequest(pr);
  if (current.state !== "OPEN" || current.isDraft || current.headRefOid.toLowerCase() !== pr.headSha.toLowerCase()) {
    throw new Error("Pull request changed before formal review publication");
  }
  await gateway.run([
    "api", `repos/${repositorySlug(pr)}/pulls/${pr.number}/reviews`, "--method", "POST",
    "--raw-field", `event=${verdict === "CHANGES_REQUESTED" ? "REQUEST_CHANGES" : "APPROVE"}`,
    "--raw-field", `body=${body}`,
    "--raw-field", `commit_id=${pr.headSha}`,
  ]);
  return { verdict, body, publication: "formal_review" };
}
