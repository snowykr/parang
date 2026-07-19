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
export type PublicationMarker = `<!-- parang:${string} -->`;

function publicationMarker(body: string): PublicationMarker {
  const matches = body.match(/<!-- parang:([A-Za-z0-9._:-]+) -->/g);
  if (!matches || matches.length !== 1) throw new TypeError("publication body must contain exactly one deterministic Parang marker");
  return matches[0] as PublicationMarker;
}

function containsMarker(value: unknown, marker: PublicationMarker): boolean {
  if (Array.isArray(value)) return value.some((item) => containsMarker(item, marker));
  if (value === null || typeof value !== "object") return false;
  const body = (value as Record<string, unknown>).body;
  return typeof body === "string" && body.includes(marker);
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
  if (!containsMarker(records, marker)) return null;
  return { verdict, body: rendered, publication: verdict === "REQUEST_CHANGES" ? "formal_review" : "comment" };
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
