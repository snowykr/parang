import { canonicalGitHubHost, type GhGateway } from "../github-user/gh-gateway.js";
import { classifyGhError, isTransientGhError } from "../github-user/rate-limit.js";
import { assertHeadSha, assertRepositoryRef } from "../github-user/types.js";

/**
 * `unreadable`: this worker's GitHub login cannot read the repository.
 * `changed`: the pull request no longer matches the admitted commits.
 * `failed`: anything else, such as a network error.
 */
export const REVIEW_SOURCE_FAILURES = ["unreadable", "changed", "failed"] as const;
export type ReviewSourceFailure = (typeof REVIEW_SOURCE_FAILURES)[number];
export class ReviewSourceFetchError extends Error {
  override readonly name = "ReviewSourceFetchError";
  constructor(
    readonly failure: ReviewSourceFailure,
    message: string,
  ) {
    super(message);
  }
}

export interface ReviewSourceIdentity {
  readonly host: string;
  readonly owner: string;
  readonly name: string;
  readonly repositoryNodeId: string;
  readonly pullRequestNumber: number;
  readonly headSha: string;
  readonly baseSha: string;
}

type ExpectedSource = Omit<ReviewSourceIdentity, "repositoryNodeId">;

const identityKeys = ["host", "owner", "name", "repositoryNodeId", "pullRequestNumber", "headSha", "baseSha"];

function record(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    throw new TypeError("Invalid review source identity");
  return value as Record<string, unknown>;
}

function canonicalHost(host: unknown): host is string {
  if (typeof host !== "string" || host.length === 0 || /[\s/\\@?#]/.test(host)) return false;
  try {
    return canonicalGitHubHost(host) === host;
  } catch {
    return false;
  }
}

export function parseReviewSourceIdentity(value: unknown, approvedHost: string): ReviewSourceIdentity {
  const source = record(value);
  const keys = Reflect.ownKeys(source);
  if (keys.length !== identityKeys.length || keys.some((key) => typeof key !== "string" || !identityKeys.includes(key)))
    throw new TypeError("Invalid review source identity fields");
  const { repositoryNodeId } = source;
  if (
    typeof repositoryNodeId !== "string" ||
    repositoryNodeId.length > 1024 ||
    !/^[A-Za-z0-9_=-]+(?![\s\S])/.test(repositoryNodeId)
  )
    throw new TypeError("Invalid review source repository node ID");
  return { ...expectedSource(source, approvedHost), repositoryNodeId };
}

function expectedSource(source: Record<string, unknown>, approvedHost: string): ExpectedSource {
  const { host, owner, name, pullRequestNumber, headSha, baseSha } = source;
  if (!canonicalHost(approvedHost) || !canonicalHost(host) || host !== approvedHost)
    throw new TypeError("Invalid review source host");
  if (
    typeof owner !== "string" ||
    typeof name !== "string" ||
    owner !== owner.toLowerCase() ||
    name !== name.toLowerCase()
  )
    throw new TypeError("Invalid review source repository");
  assertRepositoryRef({ owner, repo: name });
  if (name.endsWith(".git")) throw new TypeError("Ambiguous review source repository name");
  if (typeof pullRequestNumber !== "number" || !Number.isSafeInteger(pullRequestNumber) || pullRequestNumber < 1)
    throw new TypeError("Invalid review source pull request number");
  if (typeof headSha !== "string" || typeof baseSha !== "string") throw new TypeError("Invalid review source SHA");
  assertHeadSha(headSha);
  assertHeadSha(baseSha);
  return { host, owner, name, pullRequestNumber, headSha, baseSha };
}

export function reviewSourceIdentityFromPullRequest(expected: ExpectedSource, response: unknown): ReviewSourceIdentity {
  // Validate the expected identity before using it as an authority or in a request.
  const validated = expectedSource(expected, expected.host);
  const pr = record(response);
  const head = record(pr.head);
  const base = record(pr.base);
  const repository = record(base.repo);
  if (
    pr.number !== validated.pullRequestNumber ||
    pr.state !== "open" ||
    head.sha !== validated.headSha ||
    base.sha !== validated.baseSha ||
    typeof repository.full_name !== "string" ||
    repository.full_name.toLowerCase() !== `${validated.owner}/${validated.name}`
  )
    throw new Error("Pull request does not match the expected review source");
  return parseReviewSourceIdentity({ ...validated, repositoryNodeId: repository.node_id }, validated.host);
}

export async function readReviewSourceIdentity(
  gateway: Pick<GhGateway, "run">,
  expected: ExpectedSource,
): Promise<ReviewSourceIdentity> {
  const validated = expectedSource(expected, expected.host);
  let response: unknown;
  try {
    const result = await gateway.run([
      "api",
      `repos/${validated.owner}/${validated.name}/pulls/${validated.pullRequestNumber}`,
      "--method",
      "GET",
      "--hostname",
      validated.host,
    ]);
    if (result.exitCode !== 0) throw new Error();
    response = JSON.parse(result.stdout) as unknown;
  } catch (error) {
    // The caller waits out a rate limit or an outage; anything else stays opaque.
    if (classifyGhError(error) !== undefined || isTransientGhError(error)) throw error;
    throw new Error("Unable to read review source identity");
  }
  return reviewSourceIdentityFromPullRequest(validated, response);
}
