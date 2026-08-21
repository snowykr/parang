import { assertHeadSha, assertPullRequestRef, repositorySlug, type CommandResult, type PullRequestRef, type RepositoryRef } from "./types.js";
import { array, boolean, number, object, parseJson, slurpedPaginatedArray, string } from "./gh-gateway-json.js";
import type { OpenPullRequest, PullRequestCheck, PullRequestData, PullRequestReview, PullRequestReviewRequest } from "./gh-gateway.js";
import { classifyGhError } from "./rate-limit.js";

type Run = (args: readonly string[]) => Promise<CommandResult>;

const ROLLUP_PAGE_SIZE = 100;
const ROLLUP_PAGE_LIMIT = 10;
const ROLLUP_QUERY = `query($owner:String!, $name:String!, $number:Int!) {
  repository(owner:$owner, name:$name) {
    pullRequest(number:$number) {
      headRefOid
      commits(last:1) {
        nodes {
          commit {
            id
            oid
            statusCheckRollup {
              state
              contexts(first:${ROLLUP_PAGE_SIZE}) {
                pageInfo { hasNextPage endCursor }
                nodes {
                  __typename
                  ... on CheckRun {
                    name
                    status
                    conclusion
                    completedAt
                    detailsUrl
                    checkSuite {
                      workflowRun {
                        workflow { name }
                      }
                    }
                  }
                  ... on StatusContext {
                    context
                    state
                    targetUrl
                  }
                }
              }
            }
          }
        }
      }
    }
  }
}`;
const ROLLUP_PAGE_QUERY = `query($id:ID!, $after:String) {
  node(id:$id) {
    ... on Commit {
      oid
      statusCheckRollup {
        state
        contexts(first:${ROLLUP_PAGE_SIZE}, after:$after) {
          pageInfo { hasNextPage endCursor }
          nodes {
            __typename
            ... on CheckRun {
              name
              status
              conclusion
              completedAt
              detailsUrl
              checkSuite {
                workflowRun {
                  workflow { name }
                }
              }
            }
            ... on StatusContext {
              context
              state
              targetUrl
            }
          }
        }
      }
    }
  }
}`;

function nullableString(value: unknown, field: string): string | null {
  if (value === undefined) return null;
  if (value !== null && typeof value !== "string") throw new Error(`gh GraphQL field ${field} must be a string or null`);
  return value as string | null;
}

function graphQlPayload(stdout: string): Record<string, unknown> {
  const payload = object(parseJson(stdout));
  const classified = classifyGhError(payload);
  if (classified) throw classified;
  if (payload.errors !== undefined) {
    const errors = array(payload.errors, "gh GraphQL errors must be an array");
    if (errors.length > 0) throw new Error("gh GraphQL query returned errors");
  }
  return object(payload.data);
}

export interface PullRequestCheckRollup {
  readonly number: number;
  readonly headRefOid: string;
  readonly baseRefOid: string;
  readonly state: string;
  readonly isDraft: boolean;
  readonly checks: readonly PullRequestCheck[];
}

const ROLLUP_BATCH_LIMIT = 10;

function rollupCommit(value: unknown): { readonly oid: string; readonly id: string; readonly checks: readonly PullRequestCheck[]; readonly hasNextPage: boolean } {
  const pullRequest = object(value);
  const headRefOid = string(pullRequest.headRefOid, "pullRequest.headRefOid").toLowerCase();
  assertHeadSha(headRefOid);
  const commits = object(pullRequest.commits);
  const nodes = array(commits.nodes, "gh GraphQL pull request commits.nodes must be an array");
  if (nodes.length !== 1) throw new Error("gh GraphQL pull request head commit is missing");
  const commit = object(object(nodes[0]).commit);
  const commitId = string(commit.id, "commit.id");
  const commitOid = string(commit.oid, "commit.oid").toLowerCase();
  assertHeadSha(commitOid);
  if (commitOid !== headRefOid) throw new Error("gh GraphQL pull request head commit does not match headRefOid");
  if (commit.statusCheckRollup === null || commit.statusCheckRollup === undefined) return { oid: headRefOid, id: commitId, checks: [], hasNextPage: false };
  const page = rollupPage(object(commit.statusCheckRollup).contexts);
  return { oid: headRefOid, id: commitId, checks: page.nodes.map(mapRollupContext), hasNextPage: page.hasNextPage };
}

function rollupPage(value: unknown): { readonly nodes: readonly unknown[]; readonly hasNextPage: boolean; readonly endCursor: string | null } {
  const contexts = object(value);
  const nodes = array(contexts.nodes, "gh GraphQL status-check rollup nodes must be an array");
  const pageInfo = object(contexts.pageInfo);
  const hasNextPage = pageInfo.hasNextPage;
  if (typeof hasNextPage !== "boolean") throw new Error("gh GraphQL status-check rollup pageInfo.hasNextPage must be a boolean");
  const endCursor = nullableString(pageInfo.endCursor, "status-check rollup pageInfo.endCursor");
  return { nodes, hasNextPage, endCursor };
}

function workflowName(checkSuite: unknown): string | null {
  if (checkSuite === null || checkSuite === undefined) return null;
  const suite = object(checkSuite);
  if (suite.workflowRun === null || suite.workflowRun === undefined) return null;
  const workflowRun = object(suite.workflowRun);
  if (workflowRun.workflow === null || workflowRun.workflow === undefined) return null;
  return string(object(workflowRun.workflow).name, "checkSuite.workflowRun.workflow.name");
}

function mapRollupContext(value: unknown): PullRequestCheck {
  const context = object(value);
  const typeName = string(context.__typename, "status-check rollup context.__typename");
  if (typeName === "CheckRun") {
    const name = string(context.name, "CheckRun.name");
    const status = string(context.status, "CheckRun.status").toUpperCase();
    const conclusionValue = nullableString(context.conclusion, "CheckRun.conclusion");
    const conclusion = conclusionValue?.toUpperCase();
    const completedAt = nullableString(context.completedAt, "CheckRun.completedAt");
    const detailsUrl = nullableString(context.detailsUrl, "CheckRun.detailsUrl");
    const workflow = workflowName(context.checkSuite);
    if (status === "COMPLETED" || conclusion === "STALE" || completedAt !== null) {
      if (conclusion === undefined) throw new Error("gh GraphQL field CheckRun.conclusion must be a string for a completed check");
      if (conclusion === "FAILURE" || conclusion === "STARTUP_FAILURE" || conclusion === "TIMED_OUT" || conclusion === "ACTION_REQUIRED") {
        return { name, state: conclusion, bucket: "fail", link: detailsUrl, workflow, running: false };
      }
      if (conclusion === "SUCCESS") return { name, state: conclusion, bucket: "pass", link: detailsUrl, workflow, running: false };
      if (conclusion === "SKIPPED" || conclusion === "NEUTRAL") return { name, state: conclusion, bucket: "skipping", link: detailsUrl, workflow, running: false };
      if (conclusion === "CANCELLED" || conclusion === "STALE") return { name, state: conclusion, bucket: "cancel", link: detailsUrl, workflow, running: false };
      throw new Error(`Unsupported CheckRun conclusion ${conclusion}`);
    }
    if (status === "QUEUED" || status === "WAITING" || status === "PENDING" || status === "REQUESTED") {
      return { name, state: status, bucket: "pending", link: detailsUrl, workflow, running: false };
    }
    if (status === "IN_PROGRESS") return { name, state: status, bucket: "pending", link: detailsUrl, workflow, running: true };
    throw new Error(`Unsupported CheckRun status ${status}`);
  }
  if (typeName === "StatusContext") {
    const name = string(context.context, "StatusContext.context");
    const state = string(context.state, "StatusContext.state").toUpperCase();
    const link = nullableString(context.targetUrl, "StatusContext.targetUrl");
    if (state === "SUCCESS") return { name, state, bucket: "pass", link, workflow: null, running: false };
    if (state === "FAILURE" || state === "ERROR") return { name, state, bucket: "fail", link, workflow: null, running: false };
    if (state === "PENDING" || state === "EXPECTED") return { name, state, bucket: "pending", link, workflow: null, running: false };
    throw new Error(`Unsupported StatusContext state ${state}`);
  }
  throw new Error(`Unsupported status-check rollup context type ${typeName}`);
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
  const first = graphQlPayload((await run([
    "api", "graphql",
    "-F", `owner=${pr.owner}`,
    "-F", `name=${pr.repo}`,
    "-F", `number=${pr.number}`,
    "-f", `query=${ROLLUP_QUERY}`,
  ])).stdout);
  const repository = object(first.repository);
  const pullRequest = object(repository.pullRequest);
  const headRefOid = string(pullRequest.headRefOid, "pullRequest.headRefOid").toLowerCase();
  assertHeadSha(headRefOid);
  const commits = object(pullRequest.commits);
  const commitNodes = array(commits.nodes, "gh GraphQL pull request commits.nodes must be an array");
  if (commitNodes.length !== 1) throw new Error("gh GraphQL pull request head commit is missing");
  const commit = object(object(commitNodes[0]).commit);
  const commitId = string(commit.id, "commit.id");
  const commitOid = string(commit.oid, "commit.oid").toLowerCase();
  assertHeadSha(commitOid);
  if (commitOid !== headRefOid) throw new Error("gh GraphQL pull request head commit does not match headRefOid");
  const rollup = commit.statusCheckRollup;
  if (rollup === null) return [];
  let page = rollupPage(object(rollup).contexts);
  const contexts = [...page.nodes];
  let pages = 1;
  while (page.hasNextPage) {
    if (pages >= ROLLUP_PAGE_LIMIT) throw new Error("gh GraphQL status-check rollup exceeds the supported page limit");
    if (page.endCursor === null || page.endCursor.length === 0) throw new Error("gh GraphQL status-check rollup pagination cursor is missing");
    const next = graphQlPayload((await run([
      "api", "graphql",
      "-F", `id=${commitId}`,
      "-F", `after=${page.endCursor}`,
      "-f", `query=${ROLLUP_PAGE_QUERY}`,
    ])).stdout);
    const node = next.node;
    if (node === null) throw new Error("gh GraphQL status-check rollup commit node is missing");
    const nextCommit = object(node);
    const nextOid = string(nextCommit.oid, "commit.oid").toLowerCase();
    if (nextOid !== commitOid) throw new Error("gh GraphQL status-check rollup commit changed during pagination");
    const nextRollup = nextCommit.statusCheckRollup;
    if (nextRollup === null) throw new Error("gh GraphQL status-check rollup disappeared during pagination");
    page = rollupPage(object(nextRollup).contexts);
    contexts.push(...page.nodes);
    pages += 1;
  }
  return contexts.map(mapRollupContext);
}

function batchQuery(numbers: readonly number[], includeChecks: boolean): string {
  const fields = includeChecks ? `
      commits(last:1) {
        nodes { commit { id oid statusCheckRollup {
          contexts(first:${ROLLUP_PAGE_SIZE}) { pageInfo { hasNextPage endCursor } nodes {
            __typename
            ... on CheckRun { name status conclusion completedAt detailsUrl checkSuite { workflowRun { workflow { name } } } }
            ... on StatusContext { context state targetUrl }
          } }
        } } }
      }` : "";
  const selections = numbers.map((numberValue) => `pr${numberValue}: pullRequest(number:${numberValue}) { headRefOid baseRefOid state isDraft${fields} }`).join("\n");
  return `query($owner:String!, $name:String!) { repository(owner:$owner, name:$name) { ${selections} } }`;
}

function batchArgs(repository: RepositoryRef, query: string): readonly string[] {
  return ["api", "graphql", "-F", `owner=${repository.owner}`, "-F", `name=${repository.repo}`, "-f", `query=${query}`];
}

/** Fetches bounded batches of PR rollups.  Aliases are capped at ten to keep
 * GraphQL node/complexity cost bounded even when a repository has a large
 * pending queue. */
export async function getPullRequestCheckRollups(run: Run, repository: RepositoryRef, numbers: readonly number[]): Promise<ReadonlyMap<number, PullRequestCheckRollup>> {
  if (!numbers.every((numberValue) => Number.isSafeInteger(numberValue) && numberValue > 0)) throw new TypeError("Pull request numbers must be positive safe integers");
  const unique = [...new Set(numbers)];
  const result = new Map<number, PullRequestCheckRollup>();
  for (let offset = 0; offset < unique.length; offset += ROLLUP_BATCH_LIMIT) {
    const chunk = unique.slice(offset, offset + ROLLUP_BATCH_LIMIT);
    const payload = graphQlPayload((await run(batchArgs(repository, batchQuery(chunk, true)))).stdout);
    const repositoryValue = object(payload.repository);
    for (const numberValue of chunk) {
      const value = repositoryValue[`pr${numberValue}`];
      if (value === null || value === undefined) continue;
      const pullRequest = object(value);
      const rollup = rollupCommit(pullRequest);
      let checks = rollup.checks;
      if (rollup.hasNextPage) {
        checks = await getPullRequestChecks(run, { owner: repository.owner, repo: repository.repo, number: numberValue });
      }
      result.set(numberValue, {
        number: numberValue,
        headRefOid: rollup.oid,
        baseRefOid: string(pullRequest.baseRefOid, "pullRequest.baseRefOid"),
        state: string(pullRequest.state, "pullRequest.state"),
        isDraft: boolean(pullRequest.isDraft, "pullRequest.isDraft"),
        checks: Object.freeze([...checks]),
      });
    }
  }
  return result;
}

export interface PullRequestHeadObservation {
  readonly number: number;
  readonly headRefOid: string;
  readonly baseRefOid: string;
  readonly state: string;
  readonly isDraft: boolean;
}

/** Lightweight exact-head revalidation used after a batched rollup fetch. */
export async function getPullRequestHeads(run: Run, repository: RepositoryRef, numbers: readonly number[]): Promise<ReadonlyMap<number, PullRequestHeadObservation>> {
  if (!numbers.every((numberValue) => Number.isSafeInteger(numberValue) && numberValue > 0)) throw new TypeError("Pull request numbers must be positive safe integers");
  const unique = [...new Set(numbers)];
  const result = new Map<number, PullRequestHeadObservation>();
  for (let offset = 0; offset < unique.length; offset += ROLLUP_BATCH_LIMIT) {
    const chunk = unique.slice(offset, offset + ROLLUP_BATCH_LIMIT);
    const payload = graphQlPayload((await run(batchArgs(repository, batchQuery(chunk, false)))).stdout);
    const repositoryValue = object(payload.repository);
    for (const numberValue of chunk) {
      const value = repositoryValue[`pr${numberValue}`];
      if (value === null || value === undefined) continue;
      const pullRequest = object(value);
      const headRefOid = string(pullRequest.headRefOid, "pullRequest.headRefOid").toLowerCase();
      assertHeadSha(headRefOid);
      result.set(numberValue, {
        number: numberValue,
        headRefOid,
        baseRefOid: string(pullRequest.baseRefOid, "pullRequest.baseRefOid"),
        state: string(pullRequest.state, "pullRequest.state"),
        isDraft: boolean(pullRequest.isDraft, "pullRequest.isDraft"),
      });
    }
  }
  return result;
}
