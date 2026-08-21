import { assertHeadSha, assertPullRequestRef, repositorySlug, type CommandResult, type PullRequestRef, type RepositoryRef } from "./types.js";
import { array, boolean, number, object, parseJson, slurpedPaginatedArray, string } from "./gh-gateway-json.js";
import type { OpenPullRequest, PullRequestCheck, PullRequestData, PullRequestReview, PullRequestReviewRequest } from "./gh-gateway.js";
import { GhApiError } from "./gh-gateway-repository.js";

type Run = (args: readonly string[]) => Promise<CommandResult>;
function isNoChecksYet(error: GhApiError): boolean {
  return error.exitCode === 1
    && error.stdout.trim().length === 0
    && /^no (?:required )?checks reported on the '[^\r\n']+' branch$/i.test(error.stderr.trim());
}
export async function listReviewRequestedPullRequests(run: Run, repository: RepositoryRef): Promise<readonly OpenPullRequest[]> {
  const values = parseJson((await run(["pr", "list", "--repo", repositorySlug(repository), "--state", "open", "--search", "review-requested:@me", "--limit", "1000", "--json", "number,headRefOid,baseRefOid"])).stdout);
  if (!Array.isArray(values)) throw new Error("gh review-requested pull requests JSON must be an array");
  const pullRequests = new Map<number, OpenPullRequest>();
  for (const entry of values) {
    const pull = object(entry);
    const current = {
      number: number(pull.number, "number"),
      headSha: string(pull.headRefOid, "headRefOid"),
      baseSha: string(pull.baseRefOid, "baseRefOid"),
    };
    if (current.number < 1) throw new Error("gh JSON field number must be a positive integer");
    assertHeadSha(current.headSha);
    assertHeadSha(current.baseSha);
    const previous = pullRequests.get(current.number);
    if (previous !== undefined && (previous.headSha !== current.headSha || previous.baseSha !== current.baseSha)) {
      throw new Error("Duplicate open pull request has conflicting exact SHAs");
    }
    pullRequests.set(current.number, current);
  }
  return [...pullRequests.values()];
}

/** Lists open pull requests already reviewed by the authenticated account. */
export async function listReviewedByMePullRequests(run: Run, repository: RepositoryRef): Promise<readonly OpenPullRequest[]> {
  const values = parseJson((await run(["pr", "list", "--repo", repositorySlug(repository), "--state", "open", "--search", "reviewed-by:@me", "--limit", "1000", "--json", "number,headRefOid,baseRefOid"])).stdout);
  if (!Array.isArray(values)) throw new Error("gh reviewed-by pull requests JSON must be an array");
  const pullRequests = new Map<number, OpenPullRequest>();
  for (const entry of values) {
    const pull = object(entry);
    const current = {
      number: number(pull.number, "number"),
      headSha: string(pull.headRefOid, "headRefOid"),
      baseSha: string(pull.baseRefOid, "baseRefOid"),
    };
    if (current.number < 1) throw new Error("gh JSON field number must be a positive integer");
    assertHeadSha(current.headSha);
    assertHeadSha(current.baseSha);
    const previous = pullRequests.get(current.number);
    if (previous !== undefined && (previous.headSha !== current.headSha || previous.baseSha !== current.baseSha)) {
      throw new Error("Duplicate open pull request has conflicting exact SHAs");
    }
    pullRequests.set(current.number, current);
  }
  return [...pullRequests.values()];
}

export async function getPullRequest(run: Run, pr: PullRequestRef): Promise<PullRequestData> {
  assertPullRequestRef(pr);
  const result = await run(["pr", "view", String(pr.number), "--repo", repositorySlug(pr), "--json", "number,author,headRefOid,baseRefOid,baseRefName,title,body,state,isDraft,mergeable"]);
  const value = object(parseJson(result.stdout));
  return { number: number(value.number, "number"), authorLogin: string(object(value.author).login, "author.login"), headRefOid: string(value.headRefOid, "headRefOid"), baseRefOid: string(value.baseRefOid, "baseRefOid"), baseRefName: string(value.baseRefName, "baseRefName"), title: string(value.title, "title"), body: string(value.body, "body"), state: string(value.state, "state"), isDraft: boolean(value.isDraft, "isDraft"), mergeable: string(value.mergeable, "mergeable") };
}

export async function getPullRequestCommitMessages(run: Run, pr: PullRequestRef): Promise<readonly string[]> {
  assertPullRequestRef(pr);
  const slug = repositorySlug(pr);
  const pull = object(parseJson((await run(["api", `repos/${slug}/pulls/${pr.number}`, "--method", "GET"])).stdout));
  if (number(pull.commits, "commits") > 250) throw new Error("Pull request commit history exceeds GitHub's 250-commit API limit");
  const values = slurpedPaginatedArray((await run(["api", `repos/${slug}/pulls/${pr.number}/commits?per_page=100`, "--method", "GET", "--paginate", "--slurp"])).stdout, "gh pull request commits JSON must be a slurped array");
  return values.map((entry) => string(object(object(entry).commit).message, "commit.message"));
}

export async function getPullRequestCommitShas(run: Run, pr: PullRequestRef): Promise<readonly string[]> {
  assertPullRequestRef(pr);
  const slug = repositorySlug(pr);
  const pull = object(parseJson((await run(["api", `repos/${slug}/pulls/${pr.number}`, "--method", "GET"])).stdout));
  if (number(pull.commits, "commits") > 250) throw new Error("Pull request commit history exceeds GitHub's 250-commit API limit");
  const values = slurpedPaginatedArray((await run(["api", `repos/${slug}/pulls/${pr.number}/commits?per_page=100`, "--method", "GET", "--paginate", "--slurp"])).stdout, "gh pull request commits JSON must be a slurped array");
  const shas = values.map((entry) => {
    const sha = string(object(entry).sha, "sha");
    assertHeadSha(sha);
    return sha;
  });
  if (shas.length === 0) throw new Error("Pull request commit history is empty");
  return shas;
}

export async function getPullRequestReviews(run: Run, pr: PullRequestRef): Promise<readonly PullRequestReview[]> {
  assertPullRequestRef(pr);
  const values = slurpedPaginatedArray((await run(["api", `repos/${repositorySlug(pr)}/pulls/${pr.number}/reviews?per_page=100`, "--method", "GET", "--paginate", "--slurp"])).stdout, "gh pull request reviews JSON must be a slurped array");
  const effective = new Map<string, PullRequestReview & { readonly id: number }>();
  for (const entry of values) {
    const review = object(entry);
    const current = { id: number(review.id, "id"), state: string(review.state, "state"), commitId: string(review.commit_id, "commit_id"), login: string(object(review.user).login, "user.login"), submittedAt: string(review.submitted_at, "submitted_at") };
    const previous = effective.get(current.login.toLowerCase());
    if (previous === undefined || current.id > previous.id) effective.set(current.login.toLowerCase(), current);
  }
  return [...effective.values()].map(({ id: _id, ...review }) => review);
}

/** Returns durable review-request events, including requests made after a prior review. */
export async function getPullRequestReviewRequests(run: Run, pr: PullRequestRef): Promise<readonly PullRequestReviewRequest[]> {
  assertPullRequestRef(pr);
  const values = slurpedPaginatedArray((await run(["api", `repos/${repositorySlug(pr)}/issues/${pr.number}/timeline?per_page=100`, "--method", "GET", "--paginate", "--slurp"])).stdout, "gh review-request timeline must be a slurped array");
  return values.flatMap((entry) => {
    const event = object(entry);
    if (event.event !== "review_requested") return [];
    const requested = event.requested_reviewer;
    if (requested === null || typeof requested !== "object" || Array.isArray(requested)) return [];
    return [{ login: string((requested as Record<string, unknown>).login, "requested_reviewer.login"), requestedAt: string(event.created_at, "created_at") }];
  });
}

export async function getPullRequestChecks(run: Run, pr: PullRequestRef): Promise<readonly PullRequestCheck[]> {
  assertPullRequestRef(pr);
  let output: string;
  try {
    output = (await run(["pr", "checks", String(pr.number), "--repo", repositorySlug(pr), "--json", "name,state,bucket,link,workflow"])).stdout;
  } catch (error) {
    if (!(error instanceof GhApiError) || (error.exitCode !== 8 && !isNoChecksYet(error))) throw error;
    output = error.exitCode === 8 ? error.stdout : "[]";
  }
  const values = parseJson(output);
  if (!Array.isArray(values)) throw new Error("gh checks JSON must be an array");
  const head = object(parseJson((await run(["pr", "view", String(pr.number), "--repo", repositorySlug(pr), "--json", "headRefOid"])).stdout));
  const headSha = string(head.headRefOid, "headRefOid");
  const pages = array(parseJson((await run(["api", `repos/${repositorySlug(pr)}/commits/${headSha}/check-runs?per_page=100`, "--method", "GET", "--paginate", "--slurp"])).stdout), "gh check-runs JSON must be a paginated array");
  const runningNames = new Set(pages.flatMap((page) => array(object(page).check_runs, "gh check-runs page must contain an array"))
    .filter((entry) => string(object(entry).status, "check_runs.status") === "in_progress")
    .map((entry) => string(object(entry).name, "check_runs.name")));
  return values.map((entry) => {
    const check = object(entry);
    const link = check.link;
    const workflow = check.workflow;
    if (link !== null && typeof link !== "string") throw new Error("gh JSON field link must be a string or null");
    if (workflow !== null && typeof workflow !== "string") throw new Error("gh JSON field workflow must be a string or null");
    const name = string(check.name, "name");
    return { name, state: string(check.state, "state"), bucket: string(check.bucket, "bucket"), link, workflow, running: runningNames.has(name) };
  });
}
