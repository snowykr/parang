import type { CiRollupState } from "../storage/repository-types.js";
import type {
  OpenPullRequest,
  PullRequestCheck,
  PullRequestData,
  PullRequestReview,
  PullRequestReviewRequest,
} from "./gh-gateway.js";
import { array, boolean, number, object, parseJson, slurpedPaginatedArray, string } from "./gh-gateway-json.js";
import {
  attachCoherentPullRequestDiagnostic,
  type CoherentPullRequestObservationDiagnostic,
  CoherentPullRequestObservationError,
  type CoherentPullRequestObservationFailure,
  type CoherentPullRequestObservationPhase,
  createCoherentPullRequestDiagnostic,
  createDescriptionObservationV1,
  type DescriptionObservationV1,
} from "./pr-intent.js";
import { classifyGhError } from "./rate-limit.js";
import {
  assertHeadSha,
  assertPullRequestRef,
  type CommandResult,
  isGitHubUserLogin,
  type PullRequestRef,
  type RepositoryRef,
  repositorySlug,
} from "./types.js";

type Run = (args: readonly string[]) => Promise<CommandResult>;
export type ObservePullRequestChecks = (
  pr: PullRequestRef,
  expectedHeadSha: string,
) => Promise<PullRequestChecksObservation>;

/**
 * Observed checks. Metadata stays non-enumerable so the array contract is
 * preserved. `rollupState` is GitHub's PR aggregate verdict; `ciApprovalWaiting`
 * is display-only: a head suite is held for maintainer approval and the selected
 * contexts are absent or all pending.
 */
export type PullRequestChecksObservation = readonly PullRequestCheck[] & {
  readonly rollupState?: CiRollupState;
  readonly ciApprovalWaiting?: true;
};

function defineObservationMetadata(
  checks: PullRequestCheck[],
  key: "rollupState" | "ciApprovalWaiting",
  value: CiRollupState | true,
): void {
  Object.defineProperty(checks, key, {
    value,
    enumerable: false,
    configurable: false,
    writable: false,
  });
}

/** Copies an observation while retaining its non-enumerable metadata. */
export function copyPullRequestChecksObservation(checks: PullRequestChecksObservation): PullRequestChecksObservation {
  const copy: PullRequestCheck[] = [...checks];
  if (checks.rollupState !== undefined) defineObservationMetadata(copy, "rollupState", checks.rollupState);
  if (checks.ciApprovalWaiting === true) defineObservationMetadata(copy, "ciApprovalWaiting", true);
  return Object.freeze(copy);
}

export type CoherentPullRequestObservation = Readonly<{
  readonly pullRequest: PullRequestData;
  readonly checks: PullRequestChecksObservation;
  readonly description: DescriptionObservationV1;
  /** Code-owned final authenticated PR read time for mergeability display only; not CI authority. */
  readonly mergeabilityObservedAt?: string;
  /** Display-only; never CI or admission authority. */
  readonly ciApprovalWaiting?: true;
}>;

export interface CiRefreshReadOptions {
  readonly enrichWithRestDiagnostics: boolean;
  readonly reuseNegativeDiagnostics: boolean;
  readonly initial: PullRequestData;
  readonly onHeadRead: (headSha: string) => void;
  readonly onBaseRead: (baseSha: string) => void;
  readonly onCheckOutcome: (outcome: "success" | "failure" | "rate_limited") => void;
}

const ROLLUP_PAGE_SIZE = 100;
const ROLLUP_PAGE_LIMIT = 10;
const OPEN_PULL_REQUEST_PAGE_SIZE = 100;
const OPEN_PULL_REQUEST_PAGE_LIMIT = 10;
const OPEN_PULL_REQUEST_ITEM_LIMIT = OPEN_PULL_REQUEST_PAGE_SIZE * OPEN_PULL_REQUEST_PAGE_LIMIT;
const REVIEW_AUTHORITY_HISTORY_LIMIT = 1_000;
const CHECK_SUITE_PAGE_SIZE = 50;
// Approval is an optional hint: spend at most two additional GraphQL reads per observation.
const CHECK_SUITE_PAGE_LIMIT = 3;
const CHECK_SUITE_FIELDS = "pageInfo { hasNextPage endCursor } nodes { status conclusion checkRuns { totalCount } }";
const ROLLUP_QUERY = `query($owner:String!, $name:String!, $number:Int!) {
  repository(owner:$owner, name:$name) {
    pullRequest(number:$number) {
      headRefOid
      baseRefOid
      commits(last:1) {
        nodes {
          commit {
            id
            oid
            checkSuites(first:${CHECK_SUITE_PAGE_SIZE}) {
              ${CHECK_SUITE_FIELDS}
            }
            statusCheckRollup {
              state
              contexts(first:${ROLLUP_PAGE_SIZE}) {
                pageInfo { hasNextPage endCursor }
                nodes {
                  __typename
                  ... on CheckRun {
                    databaseId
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
              databaseId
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

const CHECK_SUITE_PAGE_QUERY = `query($id:ID!, $after:String!) {
  node(id:$id) {
    ... on Commit {
      oid
      checkSuites(first:${CHECK_SUITE_PAGE_SIZE}, after:$after) {
        ${CHECK_SUITE_FIELDS}
      }
    }
  }
}`;

function nullableString(value: unknown, field: string): string | null {
  if (value === undefined) return null;
  if (value !== null && typeof value !== "string")
    throw new Error(`gh GraphQL field ${field} must be a string or null`);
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

function nullableStringRest(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw new Error(`gh REST field ${field} must be a string or null`);
  return value;
}

/**
 * Completed failed check runs whose diagnostics were read in full and carried
 * no needs-human marker, keyed by run ID, completion time and head. A needs-human
 * result is never remembered: it exempts the run from gating, so it is read
 * again on every observation. A remembered run is not read again until its
 * identity changes (a re-run is a new ID; a re-completion a new time); each hit
 * still charges the diagnostic budget what its read cost, so later runs are
 * classified exactly as without the cache. Bounded, least recently used first out.
 */
export class NegativeCheckDiagnostics {
  readonly #costs = new Map<string, number>();
  constructor(readonly limit = 1_000) {}
  cost(key: string): number | undefined {
    const cost = this.#costs.get(key);
    if (cost === undefined) return undefined;
    this.#costs.delete(key);
    this.#costs.set(key, cost);
    return cost;
  }
  remember(key: string, cost: number): void {
    this.#costs.delete(key);
    this.#costs.set(key, cost);
    if (this.#costs.size > this.limit) this.#costs.delete(this.#costs.keys().next().value as string);
  }
  forget(key: string): void {
    this.#costs.delete(key);
  }
  get size(): number {
    return this.#costs.size;
  }
}

/**
 * PR-selected CI truth with REST diagnostics for selected failed check runs only.
 * Every read keeps `negatives` current (a fresh read also replaces what it
 * remembered); only with `reuse` are remembered runs not read again.
 */
export async function getPullRequestRestChecks(
  run: Run,
  pr: PullRequestRef,
  headSha?: string,
  negatives?: NegativeCheckDiagnostics,
  reuse = false,
  onHeadRead?: (headSha: string) => void,
): Promise<PullRequestChecksObservation> {
  return observePullRequestChecks(run, pr, headSha, true, negatives, reuse, onHeadRead);
}

/** `complete` is false when the budget ran out before every annotation page was read. */
async function enrichFailedCheckRun(
  run: Run,
  pr: PullRequestRef,
  headSha: string,
  id: number,
  mapped: PullRequestCheck,
  budget: { remaining: number },
): Promise<Readonly<{ check: PullRequestCheck; complete: boolean }>> {
  budget.remaining -= 1;
  const check = object(
    parseJson((await run(["api", `repos/${repositorySlug(pr)}/check-runs/${id}`, "--method", "GET"])).stdout),
  );
  const returnedHead = string(check.head_sha, "check_run.head_sha");
  assertHeadSha(returnedHead);
  if (number(check.id, "check_run.id") !== id || returnedHead.toLowerCase() !== headSha)
    throw new Error("gh REST check-run diagnostics do not match the selected exact-head check");
  const output = object(check.output);
  const needsHuman = [
    nullableStringRest(output.title, "check_run.output.title"),
    nullableStringRest(output.summary, "check_run.output.summary"),
    nullableStringRest(output.text, "check_run.output.text"),
  ].some((part) => part !== null && /\bneeds-human\b/i.test(part.slice(0, 131_072)));
  const annotationsCount = number(output.annotations_count, "check_run.output.annotations_count");
  if (annotationsCount < 0) throw new Error("check-run annotation count must not be negative");
  if (annotationsCount > 1_000) throw new Error("check-run annotations exceed the supported limit");
  if (needsHuman) return { check: { ...mapped, needsHuman: true }, complete: true };
  if (annotationsCount === 0) return { check: mapped, complete: true };
  const annotations: unknown[] = [];
  for (let page = 1; annotations.length < annotationsCount; page += 1) {
    if (page > 10) throw new Error("check-run annotation pagination exceeded the supported limit");
    // Diagnostics are optional: unclassified failures remain failures, never passes.
    if (budget.remaining === 0) return { check: mapped, complete: false };
    budget.remaining -= 1;
    const pageValues = array(
      parseJson(
        (
          await run([
            "api",
            `repos/${repositorySlug(pr)}/check-runs/${id}/annotations?per_page=100&page=${page}`,
            "--method",
            "GET",
          ])
        ).stdout,
      ),
      "gh check-run annotations must be an array",
    );
    if (pageValues.length > 100) throw new Error("check-run annotations page exceeds the supported page size");
    annotations.push(...pageValues);
    if (pageValues.length < 100) break;
  }
  if (annotations.length < annotationsCount) throw new Error("check-run annotations response was incomplete");
  // Validate every annotation before accepting a marker from any of them.
  let humanBlocked = false;
  for (const value of annotations) {
    const annotation = object(value);
    const parts = [
      nullableStringRest(annotation.title, "check_run.annotation.title"),
      nullableStringRest(annotation.message, "check_run.annotation.message"),
      nullableStringRest(annotation.raw_details, "check_run.annotation.raw_details"),
    ];
    if (parts.some((part) => part !== null && /\bneeds-human\b/i.test(part.slice(0, 131_072)))) humanBlocked = true;
  }
  return { check: humanBlocked ? { ...mapped, needsHuman: true as const } : mapped, complete: true };
}

function rollupPage(value: unknown): {
  readonly nodes: readonly unknown[];
  readonly hasNextPage: boolean;
  readonly endCursor: string | null;
} {
  const contexts = object(value);
  const nodes = array(contexts.nodes, "gh GraphQL status-check rollup nodes must be an array");
  if (nodes.length > ROLLUP_PAGE_SIZE)
    throw new Error("gh GraphQL status-check rollup page exceeds the supported page size");
  const pageInfo = object(contexts.pageInfo);
  const hasNextPage = pageInfo.hasNextPage;
  if (typeof hasNextPage !== "boolean")
    throw new Error("gh GraphQL status-check rollup pageInfo.hasNextPage must be a boolean");
  const endCursor = nullableString(pageInfo.endCursor, "status-check rollup pageInfo.endCursor");
  return { nodes, hasNextPage, endCursor };
}

const ROLLUP_STATES: ReadonlySet<string> = new Set(["SUCCESS", "FAILURE", "ERROR", "PENDING", "EXPECTED"]);

function parseRollupState(value: unknown): Exclude<CiRollupState, null> {
  if (value === undefined) throw new Error("gh GraphQL status-check rollup state is missing");
  if (typeof value !== "string") throw new Error("gh GraphQL status-check rollup state must be a string");
  if (!ROLLUP_STATES.has(value)) throw new Error(`Unsupported gh GraphQL status-check rollup state ${value}`);
  return value as Exclude<CiRollupState, null>;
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
    nullableString(context.completedAt, "CheckRun.completedAt");
    const detailsUrl = nullableString(context.detailsUrl, "CheckRun.detailsUrl");
    const workflow = workflowName(context.checkSuite);
    if (status === "COMPLETED") {
      if (conclusion === undefined)
        throw new Error("gh GraphQL field CheckRun.conclusion must be a string for a completed check");
      if (
        conclusion === "FAILURE" ||
        conclusion === "STARTUP_FAILURE" ||
        conclusion === "TIMED_OUT" ||
        conclusion === "ACTION_REQUIRED"
      ) {
        return { name, state: conclusion, bucket: "fail", link: detailsUrl, workflow, running: false };
      }
      if (conclusion === "SUCCESS")
        return { name, state: conclusion, bucket: "pass", link: detailsUrl, workflow, running: false };
      if (conclusion === "SKIPPED" || conclusion === "NEUTRAL")
        return { name, state: conclusion, bucket: "skipping", link: detailsUrl, workflow, running: false };
      if (conclusion === "CANCELLED" || conclusion === "STALE")
        return { name, state: conclusion, bucket: "cancel", link: detailsUrl, workflow, running: false };
      throw new Error(`Unsupported CheckRun conclusion ${conclusion}`);
    }
    if (status === "QUEUED" || status === "WAITING" || status === "PENDING" || status === "REQUESTED") {
      return { name, state: status, bucket: "pending", link: detailsUrl, workflow, running: true };
    }
    if (status === "IN_PROGRESS")
      return { name, state: status, bucket: "pending", link: detailsUrl, workflow, running: true };
    throw new Error(`Unsupported CheckRun status ${status}`);
  }
  if (typeName === "StatusContext") {
    const name = string(context.context, "StatusContext.context");
    const state = string(context.state, "StatusContext.state").toUpperCase();
    const link = nullableString(context.targetUrl, "StatusContext.targetUrl");
    if (state === "SUCCESS") return { name, state, bucket: "pass", link, workflow: null, running: false };
    if (state === "FAILURE" || state === "ERROR")
      return { name, state, bucket: "fail", link, workflow: null, running: false };
    if (state === "PENDING" || state === "EXPECTED")
      return { name, state, bucket: "pending", link, workflow: null, running: true };
    throw new Error(`Unsupported StatusContext state ${state}`);
  }
  throw new Error(`Unsupported status-check rollup context type ${typeName}`);
}
/** Bounded REST listing of every open pull request, independent of review assignment. */
export async function listOpenPullRequests(run: Run, repository: RepositoryRef): Promise<readonly OpenPullRequest[]> {
  const values: unknown[] = [];
  for (let page = 1; page <= OPEN_PULL_REQUEST_PAGE_LIMIT; page += 1) {
    const pageValues = array(
      parseJson(
        (
          await run([
            "api",
            `repos/${repositorySlug(repository)}/pulls?state=open&per_page=${OPEN_PULL_REQUEST_PAGE_SIZE}&page=${page}`,
            "--method",
            "GET",
          ])
        ).stdout,
      ),
      "gh REST open pull requests JSON must be an array",
    );
    if (pageValues.length > OPEN_PULL_REQUEST_PAGE_SIZE)
      throw new Error("gh REST open pull requests page exceeds the supported page size");
    if (values.length + pageValues.length > OPEN_PULL_REQUEST_ITEM_LIMIT)
      throw new Error("gh REST open pull requests exceed the supported item limit");
    values.push(...pageValues);
    if (pageValues.length < OPEN_PULL_REQUEST_PAGE_SIZE) break;
    if (page === OPEN_PULL_REQUEST_PAGE_LIMIT)
      throw new Error("gh REST open pull requests pagination exceeded the supported page limit");
  }
  const pullRequests = new Map<number, OpenPullRequest>();
  for (const entry of values) {
    const pull = object(entry);
    const requested =
      pull.requested_reviewers === undefined || pull.requested_reviewers === null
        ? []
        : array(pull.requested_reviewers, "gh REST pull request requested_reviewers must be an array");
    if (pull.requested_teams !== undefined && pull.requested_teams !== null)
      array(pull.requested_teams, "gh REST pull request requested_teams must be an array");
    // Unknown authors cannot authorize self review, but must not hide genuine assignments.
    const author = pull.user;
    const authorLogin =
      author !== null && typeof author === "object" && !Array.isArray(author)
        ? (author as Record<string, unknown>).login
        : undefined;
    const head = object(pull.head);
    const base = object(pull.base);
    const current = {
      number: number(pull.number, "number"),
      headSha: string(head.sha, "pull.head.sha"),
      baseSha: string(base.sha, "pull.base.sha"),
      ...(typeof authorLogin === "string" && isGitHubUserLogin(authorLogin) ? { authorLogin } : {}),
      requestedReviewers: requested.map((entry) => string(object(entry).login, "requested_reviewers.login")),
      draft: pull.draft === true,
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

/** The numbers of every open pull request of the repository. */
export async function listOpenPullRequestNumbers(run: Run, repository: RepositoryRef): Promise<readonly number[]> {
  const numbers: number[] = [];
  for (let page = 1; page <= OPEN_PULL_REQUEST_PAGE_LIMIT; page += 1) {
    const pageValues = array(
      parseJson(
        (
          await run([
            "api",
            `repos/${repositorySlug(repository)}/pulls?state=open&per_page=${OPEN_PULL_REQUEST_PAGE_SIZE}&page=${page}`,
            "--method",
            "GET",
          ])
        ).stdout,
      ),
      "gh REST open pull requests JSON must be an array",
    );
    if (pageValues.length > OPEN_PULL_REQUEST_PAGE_SIZE)
      throw new Error("gh REST open pull requests page exceeds the supported page size");
    if (numbers.length + pageValues.length > OPEN_PULL_REQUEST_ITEM_LIMIT)
      throw new Error("gh REST open pull requests exceed the supported item limit");
    for (const entry of pageValues) {
      const value = number(object(entry).number, "number");
      if (value < 1) throw new Error("gh JSON field number must be a positive integer");
      numbers.push(value);
    }
    if (pageValues.length < OPEN_PULL_REQUEST_PAGE_SIZE) break;
    if (page === OPEN_PULL_REQUEST_PAGE_LIMIT)
      throw new Error("gh REST open pull requests pagination exceeded the supported page limit");
  }
  return numbers;
}

/** Lists open pull requests already reviewed by the authenticated account. */
export async function listReviewedByMePullRequests(
  run: Run,
  repository: RepositoryRef,
): Promise<readonly OpenPullRequest[]> {
  const values = parseJson(
    (
      await run([
        "pr",
        "list",
        "--repo",
        repositorySlug(repository),
        "--state",
        "open",
        "--search",
        "reviewed-by:@me",
        "--limit",
        "25",
        "--json",
        "number,headRefOid,baseRefOid",
      ])
    ).stdout,
  );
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
  const result = await run([
    "pr",
    "view",
    String(pr.number),
    "--repo",
    repositorySlug(pr),
    "--json",
    "number,author,reviewRequests,headRefOid,baseRefOid,baseRefName,title,body,state,isDraft,mergeable",
  ]);
  const value = object(parseJson(result.stdout));
  const requestedReviewers: string[] = [];
  for (const entry of array(value.reviewRequests, "gh PR reviewRequests must be an array")) {
    const reviewer = object(entry);
    const typeName = string(reviewer.__typename, "reviewRequests.__typename");
    if (typeName === "User") {
      const login = string(reviewer.login, "reviewRequests.login");
      if (!isGitHubUserLogin(login)) throw new Error("Invalid gh PR reviewRequests.login");
      requestedReviewers.push(login);
    } else if (typeName === "Team") {
      const slug = string(reviewer.slug, "reviewRequests.slug");
      if (slug.length === 0 || /\s/.test(slug)) throw new Error("Invalid gh PR reviewRequests.slug");
    } else {
      throw new Error(`Unsupported PR reviewRequests type ${typeName}`);
    }
  }
  return {
    number: number(value.number, "number"),
    authorLogin: string(object(value.author).login, "author.login"),
    requestedReviewers,
    headRefOid: string(value.headRefOid, "headRefOid"),
    baseRefOid: string(value.baseRefOid, "baseRefOid"),
    baseRefName: string(value.baseRefName, "baseRefName"),
    title: string(value.title, "title"),
    body: string(value.body, "body"),
    state: string(value.state, "state"),
    isDraft: boolean(value.isDraft, "isDraft"),
    mergeable: string(value.mergeable, "mergeable"),
  };
}

function descriptionObservation(pullRequest: PullRequestData): DescriptionObservationV1 {
  if (typeof pullRequest.title !== "string" || typeof pullRequest.body !== "string") {
    throw new Error("Pull request title and body are required for coherent observation");
  }
  return createDescriptionObservationV1({ title: pullRequest.title, body: pullRequest.body });
}

/**
 * Reads one PR before CI, pins CI to the expected head, then re-reads the PR
 * and accepts the checks only when every host-owned freshness field remains
 * unchanged.  The check observer is injected so callers retain their
 * configured REST or explicit GraphQL source.
 */
export async function getCoherentPullRequestObservation(
  run: Run,
  pr: PullRequestRef,
  expectedHeadSha: string,
  observeChecks: ObservePullRequestChecks,
  /** Told the base of each read of the pull request as it returns, also when the observation then fails. */
  onBaseRead?: (baseSha: string) => void,
  /** Exact authenticated GET evidence, independent of CI coherence. */
  onHeadRead?: (headSha: string) => void,
): Promise<CoherentPullRequestObservation> {
  assertPullRequestRef(pr);
  assertHeadSha(expectedHeadSha);
  if (typeof observeChecks !== "function") throw new TypeError("A pull request check observer is required");

  const before = await getPullRequest(run, pr);
  onHeadRead?.(before.headRefOid);
  onBaseRead?.(before.baseRefOid);
  return completeCoherentPullRequestObservation(
    run,
    pr,
    expectedHeadSha,
    before,
    observeChecks,
    onBaseRead,
    onHeadRead,
  );
}

/** Complete the control refresh using its authenticated eligibility read as the opening view. */
export async function getPullRequestCiRefreshObservation(
  run: Run,
  pr: PullRequestRef,
  expectedHeadSha: string,
  options: CiRefreshReadOptions,
  negatives: NegativeCheckDiagnostics,
): Promise<CoherentPullRequestObservation> {
  const { initial } = options;
  assertHeadSha(expectedHeadSha);
  return completeCoherentPullRequestObservation(
    run,
    pr,
    expectedHeadSha,
    initial,
    (target, head) =>
      observePullRequestChecks(
        run,
        target,
        head,
        options.enrichWithRestDiagnostics,
        negatives,
        options.reuseNegativeDiagnostics,
        options.onHeadRead,
        initial.baseRefOid,
      ),
    options.onBaseRead,
    options.onHeadRead,
    options.onCheckOutcome,
  );
}

async function completeCoherentPullRequestObservation(
  run: Run,
  pr: PullRequestRef,
  expectedHeadSha: string,
  before: PullRequestData,
  observeChecks: ObservePullRequestChecks,
  onBaseRead?: (baseSha: string) => void,
  onHeadRead?: (headSha: string) => void,
  onCheckOutcome?: CiRefreshReadOptions["onCheckOutcome"],
): Promise<CoherentPullRequestObservation> {
  const diagnostic = (
    reason: CoherentPullRequestObservationFailure,
    phase: CoherentPullRequestObservationPhase,
    observedHeadSha: string,
  ): CoherentPullRequestObservationDiagnostic =>
    createCoherentPullRequestDiagnostic({
      reason,
      phase,
      pullRequestNumber: pr.number,
      expectedHeadSha,
      observedHeadSha,
    });
  const expectedHead = expectedHeadSha.toLowerCase();
  if (before.headRefOid.toLowerCase() !== expectedHead) {
    throw new CoherentPullRequestObservationError(
      "expected_head_mismatch",
      undefined,
      diagnostic("expected_head_mismatch", "initial_head", before.headRefOid),
    );
  }
  const description = descriptionObservation(before);
  let checks: PullRequestChecksObservation;
  let after: PullRequestData;
  try {
    checks = await observeChecks(pr, expectedHeadSha);
    after = await getPullRequest(run, pr);
    onHeadRead?.(after.headRefOid);
    onBaseRead?.(after.baseRefOid);
  } catch (error) {
    onCheckOutcome?.(classifyGhError(error) ? "rate_limited" : "failure");
    throw error;
  }
  const mergeabilityObservedAt = new Date(Date.now()).toISOString();

  if (after.headRefOid.toLowerCase() !== before.headRefOid.toLowerCase()) {
    onCheckOutcome?.("failure");
    throw new CoherentPullRequestObservationError(
      "head_drift",
      undefined,
      diagnostic("head_drift", "reread", after.headRefOid),
    );
  }
  if (after.baseRefOid.toLowerCase() !== before.baseRefOid.toLowerCase()) {
    onCheckOutcome?.("failure");
    throw new CoherentPullRequestObservationError(
      "base_drift",
      undefined,
      diagnostic("base_drift", "reread", after.headRefOid),
    );
  }
  onCheckOutcome?.("success");
  if (after.state !== before.state || after.authorLogin.toLowerCase() !== before.authorLogin.toLowerCase()) {
    throw new CoherentPullRequestObservationError(
      "state_drift",
      undefined,
      diagnostic("state_drift", "reread", after.headRefOid),
    );
  }
  if (after.isDraft !== before.isDraft) {
    throw new CoherentPullRequestObservationError(
      "draft_drift",
      undefined,
      diagnostic("draft_drift", "reread", after.headRefOid),
    );
  }
  let afterDigest: string | undefined;
  try {
    afterDigest = descriptionObservation(after).observedDescriptionDigest;
  } catch {
    // A description that no longer projects has changed too.
  }
  if (afterDigest !== description.observedDescriptionDigest) {
    throw new CoherentPullRequestObservationError(
      "description_drift",
      after.baseRefOid,
      diagnostic("description_drift", "reread", after.headRefOid),
    );
  }

  return Object.freeze({
    pullRequest: after,
    checks: copyPullRequestChecksObservation(checks),
    description,
    mergeabilityObservedAt,
    ...(checks.ciApprovalWaiting === true ? { ciApprovalWaiting: true as const } : {}),
  });
}

export async function getPullRequestCommitMessages(run: Run, pr: PullRequestRef): Promise<readonly string[]> {
  assertPullRequestRef(pr);
  const slug = repositorySlug(pr);
  const pull = object(parseJson((await run(["api", `repos/${slug}/pulls/${pr.number}`, "--method", "GET"])).stdout));
  if (number(pull.commits, "commits") > 250)
    throw new Error("Pull request commit history exceeds GitHub's 250-commit API limit");
  const values = slurpedPaginatedArray(
    (
      await run([
        "api",
        `repos/${slug}/pulls/${pr.number}/commits?per_page=100`,
        "--method",
        "GET",
        "--paginate",
        "--slurp",
      ])
    ).stdout,
    "gh pull request commits JSON must be a slurped array",
  );
  return values.map((entry) => string(object(object(entry).commit).message, "commit.message"));
}

export async function getPullRequestCommitShas(run: Run, pr: PullRequestRef): Promise<readonly string[]> {
  assertPullRequestRef(pr);
  const slug = repositorySlug(pr);
  const pull = object(parseJson((await run(["api", `repos/${slug}/pulls/${pr.number}`, "--method", "GET"])).stdout));
  if (number(pull.commits, "commits") > 250)
    throw new Error("Pull request commit history exceeds GitHub's 250-commit API limit");
  const values = slurpedPaginatedArray(
    (
      await run([
        "api",
        `repos/${slug}/pulls/${pr.number}/commits?per_page=100`,
        "--method",
        "GET",
        "--paginate",
        "--slurp",
      ])
    ).stdout,
    "gh pull request commits JSON must be a slurped array",
  );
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
  const values = slurpedPaginatedArray(
    (
      await run([
        "api",
        `repos/${repositorySlug(pr)}/pulls/${pr.number}/reviews?per_page=100`,
        "--method",
        "GET",
        "--paginate",
        "--slurp",
      ])
    ).stdout,
    "gh pull request reviews JSON must be a slurped array",
  );
  if (values.length > REVIEW_AUTHORITY_HISTORY_LIMIT)
    throw new Error("Pull request review history exceeds the supported limit");
  return values.flatMap((entry) => {
    const review = object(entry);
    const state = string(review.state, "state");
    if (state.toUpperCase() === "PENDING") return [];
    return [
      {
        id: number(review.id, "id"),
        state,
        commitId: string(review.commit_id, "commit_id"),
        login: review.user === null ? null : string(object(review.user).login, "user.login"),
        submittedAt: string(review.submitted_at, "submitted_at"),
        ...(typeof review.body === "string" ? { body: review.body } : {}),
      },
    ];
  });
}

/** Returns durable review-request events, including requests made after a prior review. */
export async function getPullRequestReviewRequests(
  run: Run,
  pr: PullRequestRef,
): Promise<readonly PullRequestReviewRequest[]> {
  assertPullRequestRef(pr);
  const values = slurpedPaginatedArray(
    (
      await run([
        "api",
        `repos/${repositorySlug(pr)}/issues/${pr.number}/timeline?per_page=100`,
        "--method",
        "GET",
        "--paginate",
        "--slurp",
      ])
    ).stdout,
    "gh review-request timeline must be a slurped array",
  );
  const requests = values.flatMap((entry) => {
    const event = object(entry);
    if (event.event !== "review_requested") return [];
    const requested = event.requested_reviewer;
    if (requested === null || typeof requested !== "object" || Array.isArray(requested)) return [];
    return [
      {
        login: string((requested as Record<string, unknown>).login, "requested_reviewer.login"),
        requestedAt: string(event.created_at, "created_at"),
      },
    ];
  });
  if (requests.length > REVIEW_AUTHORITY_HISTORY_LIMIT)
    throw new Error("Pull request review-request history exceeds the supported limit");
  return requests;
}

/** Explicit rollup-only mode, without REST check-run diagnostics. */
export async function getPullRequestGraphQlChecks(
  run: Run,
  pr: PullRequestRef,
  expectedHeadSha?: string,
  onHeadRead?: (headSha: string) => void,
): Promise<PullRequestChecksObservation> {
  return observePullRequestChecks(run, pr, expectedHeadSha, false, undefined, false, onHeadRead);
}

type MappedRollupContext = Readonly<{
  check: PullRequestCheck;
  databaseId: number | null;
  completedAt: string | null;
}>;

// GitHub's PR rollup is the selection authority. Display names and timestamps
// cannot establish job identity or prove that another context supersedes it.
function mapRollupContexts(values: readonly unknown[]): readonly MappedRollupContext[] {
  return values.map((value) => {
    const context = object(value);
    const check = mapRollupContext(context);
    if (context.__typename === "StatusContext") return { check, databaseId: null, completedAt: null };
    const databaseId = context.databaseId === null ? null : number(context.databaseId, "CheckRun.databaseId");
    if (databaseId !== null && databaseId < 1) throw new Error("CheckRun.databaseId must be a positive integer");
    return { check, databaseId, completedAt: nullableString(context.completedAt, "CheckRun.completedAt") };
  });
}

function isApprovalHeldSuite(node: unknown): boolean {
  if (node === null || typeof node !== "object") return false;
  const suite = node as Record<string, unknown>;
  const checkRuns = suite.checkRuns;
  return (
    suite.status === "COMPLETED" &&
    suite.conclusion === "ACTION_REQUIRED" &&
    checkRuns !== null &&
    typeof checkRuns === "object" &&
    (checkRuns as Record<string, unknown>).totalCount === 0
  );
}

async function awaitingWorkflowApproval(
  run: Run,
  commitId: string,
  commitOid: string,
  checkSuites: unknown,
): Promise<boolean> {
  const cursors = new Set<string>();
  try {
    for (let page = 1; page <= CHECK_SUITE_PAGE_LIMIT && checkSuites != null; page += 1) {
      const connection = object(checkSuites);
      const nodes = connection.nodes;
      if (!Array.isArray(nodes) || nodes.length > CHECK_SUITE_PAGE_SIZE) return false;
      if (nodes.some(isApprovalHeldSuite)) return true;
      if (page === CHECK_SUITE_PAGE_LIMIT || connection.pageInfo == null) return false;
      const { hasNextPage, endCursor } = object(connection.pageInfo);
      if (
        hasNextPage !== true ||
        typeof endCursor !== "string" ||
        endCursor.trim().length === 0 ||
        cursors.has(endCursor)
      ) {
        return false;
      }
      cursors.add(endCursor);
      const result = await run([
        "api",
        "graphql",
        "-f",
        `id=${commitId}`,
        "-f",
        `after=${endCursor}`,
        "-f",
        `query=${CHECK_SUITE_PAGE_QUERY}`,
      ]);
      if (result.exitCode !== 0) {
        const classified = classifyGhError(result);
        if (classified) throw classified;
        return false;
      }
      const nextCommit = object(graphQlPayload(result.stdout).node);
      if (string(nextCommit.oid, "commit.oid").toLowerCase() !== commitOid) return false;
      checkSuites = nextCommit.checkSuites;
    }
  } catch (error) {
    const classified = classifyGhError(error);
    if (classified) throw classified;
    // Unlike the required rollup, an unavailable suite page supplies no approval hint.
  }
  return false;
}

export async function collectPullRequestRollup(
  run: Run,
  pr: PullRequestRef,
  expectedHeadSha?: string,
  expectedBaseSha?: string,
  onHeadRead?: (headSha: string) => void,
): Promise<
  Readonly<{
    head: string;
    base: string;
    contexts: readonly MappedRollupContext[];
    rollupState: CiRollupState;
    ciApprovalWaiting: boolean;
  }>
> {
  assertPullRequestRef(pr);
  if (expectedHeadSha !== undefined) assertHeadSha(expectedHeadSha);
  const first = graphQlPayload(
    (
      await run([
        "api",
        "graphql",
        "-F",
        `owner=${pr.owner}`,
        "-F",
        `name=${pr.repo}`,
        "-F",
        `number=${pr.number}`,
        "-f",
        `query=${ROLLUP_QUERY}`,
      ])
    ).stdout,
  );
  const repository = object(first.repository);
  const pullRequest = object(repository.pullRequest);
  const observedHead = string(pullRequest.headRefOid, "pullRequest.headRefOid");
  assertHeadSha(observedHead);
  const headRefOid = observedHead.toLowerCase();
  const baseRefOid = string(pullRequest.baseRefOid, "pullRequest.baseRefOid").toLowerCase();
  assertHeadSha(baseRefOid);
  // Only an authenticated PR view can settle display evidence. A rejected
  // rollup must not replace the opening view in a deferred webhook buffer.
  if (expectedHeadSha !== undefined && headRefOid !== expectedHeadSha.toLowerCase())
    throw attachCoherentPullRequestDiagnostic(new Error("Pull request head does not match the requested exact SHA"), {
      reason: "head_drift",
      phase: "reread",
      pullRequestNumber: pr.number,
      expectedHeadSha,
      observedHeadSha: headRefOid,
    });
  const commits = object(pullRequest.commits);
  const commitNodes = array(commits.nodes, "gh GraphQL pull request commits.nodes must be an array");
  if (commitNodes.length !== 1) throw new Error("gh GraphQL pull request head commit is missing");
  const commit = object(object(commitNodes[0]).commit);
  const commitId = string(commit.id, "commit.id");
  if (commitId.length === 0) throw new Error("gh GraphQL pull request head commit ID is missing");
  const commitOid = string(commit.oid, "commit.oid").toLowerCase();
  assertHeadSha(commitOid);
  if (commitOid !== headRefOid) throw new Error("gh GraphQL pull request head commit does not match headRefOid");
  if (expectedBaseSha !== undefined && baseRefOid !== expectedBaseSha.toLowerCase()) {
    // Reject this rollup either way. Only a fresh PR view establishes drift
    // for display settlement; an A→B→A rollup must not clear the A display.
    const confirmed = await getPullRequest(run, pr);
    onHeadRead?.(confirmed.headRefOid);
    if (confirmed.headRefOid.toLowerCase() !== headRefOid)
      throw new CoherentPullRequestObservationError(
        "head_drift",
        undefined,
        createCoherentPullRequestDiagnostic({
          reason: "head_drift",
          phase: "reread",
          pullRequestNumber: pr.number,
          ...(expectedHeadSha === undefined ? {} : { expectedHeadSha }),
          observedHeadSha: confirmed.headRefOid,
        }),
      );
    if (confirmed.baseRefOid.toLowerCase() !== expectedBaseSha.toLowerCase())
      throw new CoherentPullRequestObservationError(
        "base_drift",
        undefined,
        createCoherentPullRequestDiagnostic({
          reason: "base_drift",
          phase: "reread",
          pullRequestNumber: pr.number,
          ...(expectedHeadSha === undefined ? {} : { expectedHeadSha }),
          observedHeadSha: confirmed.headRefOid,
        }),
      );
    throw new Error("Pull request head or base changed while observing CI");
  }
  const rollup = commit.statusCheckRollup;
  let rollupState: CiRollupState;
  let page: ReturnType<typeof rollupPage> | null;
  if (rollup === null) {
    rollupState = null;
    page = null;
  } else {
    if (rollup === undefined) throw new Error("gh GraphQL status-check rollup is missing");
    const rollupObject = object(rollup);
    rollupState = parseRollupState(rollupObject.state);
    page = rollupPage(rollupObject.contexts);
  }
  const contexts = [...(page?.nodes ?? [])];
  let pages = 1;
  const cursors = new Set<string>();
  while (page?.hasNextPage) {
    if (pages >= ROLLUP_PAGE_LIMIT) throw new Error("gh GraphQL status-check rollup exceeds the supported page limit");
    if (page.endCursor === null || page.endCursor.length === 0)
      throw new Error("gh GraphQL status-check rollup pagination cursor is missing");
    if (cursors.has(page.endCursor)) throw new Error("gh GraphQL status-check rollup pagination cursor repeated");
    cursors.add(page.endCursor);
    const next = graphQlPayload(
      (
        await run([
          "api",
          "graphql",
          "-F",
          `id=${commitId}`,
          "-F",
          `after=${page.endCursor}`,
          "-f",
          `query=${ROLLUP_PAGE_QUERY}`,
        ])
      ).stdout,
    );
    const node = next.node;
    if (node === null) throw new Error("gh GraphQL status-check rollup commit node is missing");
    const nextCommit = object(node);
    const nextOid = string(nextCommit.oid, "commit.oid").toLowerCase();
    if (nextOid !== commitOid) throw new Error("gh GraphQL status-check rollup commit changed during pagination");
    const nextRollup = nextCommit.statusCheckRollup;
    if (nextRollup === null || nextRollup === undefined)
      throw new Error("gh GraphQL status-check rollup disappeared during pagination");
    const nextRollupObject = object(nextRollup);
    const nextRollupState = parseRollupState(nextRollupObject.state);
    if (nextRollupState !== rollupState)
      throw new Error("gh GraphQL status-check rollup state changed during pagination");
    page = rollupPage(nextRollupObject.contexts);
    contexts.push(...page.nodes);
    pages += 1;
  }
  const mapped = mapRollupContexts(contexts);
  return {
    head: headRefOid,
    base: baseRefOid,
    contexts: mapped,
    rollupState,
    // The hint applies only when GitHub selected no contexts, or only pending ones.
    ciApprovalWaiting:
      mapped.every(({ check }) => check.bucket === "pending") &&
      (await awaitingWorkflowApproval(run, commitId, commitOid, commit.checkSuites)),
  };
}

async function observePullRequestChecks(
  run: Run,
  pr: PullRequestRef,
  expectedHeadSha: string | undefined,
  enrich: boolean,
  negatives?: NegativeCheckDiagnostics,
  reuse = false,
  onHeadRead?: (headSha: string) => void,
  /** Only the code-owned refresh bracket supplies a base and confirms it in its own after read. */
  bracketBaseSha?: string,
): Promise<PullRequestChecksObservation> {
  const rollup = await collectPullRequestRollup(run, pr, expectedHeadSha, bracketBaseSha, onHeadRead);
  const checks: PullRequestCheck[] = [];
  // Share the cap across detail and annotation requests, not separately per check.
  const diagnosticBudget = { remaining: 10 };
  for (const { check, databaseId, completedAt } of rollup.contexts) {
    let observed = check;
    if (enrich && check.bucket === "fail" && databaseId !== null && diagnosticBudget.remaining > 0) {
      // A run without a completion time has no stable identity to remember.
      const key =
        negatives === undefined || completedAt === null
          ? undefined
          : `${repositorySlug(pr).toLowerCase()}:${rollup.head}:${databaseId}:${completedAt}:${check.state}`;
      const remembered = key === undefined || !reuse ? undefined : negatives!.cost(key);
      if (remembered !== undefined) {
        diagnosticBudget.remaining = Math.max(0, diagnosticBudget.remaining - remembered);
      } else {
        try {
          const before = diagnosticBudget.remaining;
          const enriched = await enrichFailedCheckRun(run, pr, rollup.head, databaseId, check, diagnosticBudget);
          observed = enriched.check;
          // Only a complete read is a negative: a budget cut leaves the run unclassified.
          if (key !== undefined && enriched.complete && observed.needsHuman !== true)
            negatives!.remember(key, before - diagnosticBudget.remaining);
          else if (key !== undefined) negatives!.forget(key);
        } catch {
          if (key !== undefined) negatives!.forget(key);
          // Diagnostics cannot erase a trusted rollup failure or grant an exemption.
          // Stop after one error rather than retrying an auth/quota failure per check.
          diagnosticBudget.remaining = 0;
        }
      }
    }
    checks.push(observed);
  }
  if (bracketBaseSha === undefined) {
    const confirmed = await getPullRequest(run, pr);
    onHeadRead?.(confirmed.headRefOid);
    const headChanged = confirmed.headRefOid.toLowerCase() !== rollup.head;
    const baseChanged = confirmed.baseRefOid.toLowerCase() !== rollup.base;
    if (headChanged || baseChanged) {
      throw new Error("Pull request head or base changed while observing CI");
    }
  }
  defineObservationMetadata(checks, "rollupState", rollup.rollupState);
  if (rollup.ciApprovalWaiting) defineObservationMetadata(checks, "ciApprovalWaiting", true);
  return checks;
}

/** Routine CI uses PR-selected contexts with REST failure diagnostics. */
export async function getPullRequestChecks(
  run: Run,
  pr: PullRequestRef,
  expectedHeadSha?: string,
): Promise<PullRequestChecksObservation> {
  return getPullRequestRestChecks(run, pr, expectedHeadSha);
}

export interface PullRequestHeadObservation {
  readonly number: number;
  readonly headRefOid: string;
  readonly baseRefOid: string;
  readonly state: string;
  readonly isDraft: boolean;
}

/** Lightweight exact-head revalidation using REST pull-request reads. */
export async function getPullRequestHeads(
  run: Run,
  repository: RepositoryRef,
  numbers: readonly number[],
): Promise<ReadonlyMap<number, PullRequestHeadObservation>> {
  if (!numbers.every((numberValue) => Number.isSafeInteger(numberValue) && numberValue > 0))
    throw new TypeError("Pull request numbers must be positive safe integers");
  const unique = [...new Set(numbers)];
  const result = new Map<number, PullRequestHeadObservation>();
  for (const numberValue of unique) {
    const pullRequest = await getPullRequest(run, {
      owner: repository.owner,
      repo: repository.repo,
      number: numberValue,
    });
    const headRefOid = pullRequest.headRefOid.toLowerCase();
    assertHeadSha(headRefOid);
    result.set(numberValue, {
      number: numberValue,
      headRefOid,
      baseRefOid: pullRequest.baseRefOid,
      state: pullRequest.state,
      isDraft: pullRequest.isDraft,
    });
  }
  return result;
}
