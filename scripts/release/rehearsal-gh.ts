// A stateful `gh api` for the release rehearsal and its tests: GitHub's answers come from a JSON file, pull request
// heads from the disposable bare origin. Writes change that file, and every call is logged.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

export interface FakeIssue {
  title: string;
  state: string;
  reason: string | null;
  labels: string[];
  comments: { login: string; body: string }[];
  events: { event: string; created_at: string }[];
  /** Where GitHub answers from after a transfer. */
  repository: string;
}

export interface FakeGitHubState {
  readonly repository: string;
  readonly origin: string;
  /** The start of every link. */
  web: string;
  nextNumber: number;
  issues: Record<number, FakeIssue>;
  pulls: {
    number: number;
    title: string;
    body: string;
    base: string;
    headRef: string;
    headSha: string;
    state: string;
    mergeCommit: string | null;
  }[];
  reviews: Record<number, { login: string; commit: string; body: string; submittedAt: string; state?: string }[]>;
  /** What was said on a pull request. */
  pullComments: Record<number, { login: string; body: string }[]>;
  checks: Record<string, { name: string; appId: number; status: string; conclusion: string | null }[]>;
  runs: {
    id: number;
    title: string;
    path: string;
    event: string;
    branch: string;
    headSha: string;
    status: string;
    conclusion: string | null;
    jobs: { name: string; status: string; conclusion: string | null }[];
  }[];
  closing: Record<number, number[]>;
  releases: {
    id: number;
    tag: string;
    title: string;
    body: string;
    draft: boolean;
    prerelease: boolean;
    latest: boolean;
  }[];
  /** Fails matching calls. `lost` performs the write first, as when only the response is lost. */
  failures: { match: string; stderr: string; lost?: boolean; times: number }[];
}

function git(origin: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", "--git-dir", origin, ...args], { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
}

export const mergedAt = "2026-12-13T12:00:00Z";

class Reject extends Error {}

function pullJson(state: FakeGitHubState, pull: FakeGitHubState["pulls"][number]) {
  return {
    number: pull.number,
    title: pull.title,
    body: pull.body,
    html_url: `${state.web}/${state.repository}/pull/${pull.number}`,
    state: pull.state,
    merged_at: pull.mergeCommit === null ? null : mergedAt,
    merge_commit_sha: pull.mergeCommit,
    base: { ref: pull.base },
    head: { ref: pull.headRef, sha: pull.headSha, repo: { full_name: state.repository } },
  };
}

/** The `run-name` of the release workflows, by which a run is found again. */
export function releaseWorkflowTitle(workflow: string, version: string): string {
  return workflow === "release.yml" ? `Release v${version}` : `Release issues v${version}`;
}

function runJson(
  state: FakeGitHubState,
  { title, branch, headSha, jobs: _jobs, ...run }: FakeGitHubState["runs"][number],
) {
  return {
    ...run,
    display_title: title,
    head_branch: branch,
    head_sha: headSha,
    html_url: `${state.web}/run/${run.id}`,
  };
}

function releaseJson(state: FakeGitHubState, release: FakeGitHubState["releases"][number]) {
  return {
    id: release.id,
    tag_name: release.tag,
    name: release.title,
    // GitHub stores what a browser edit sends with CRLF.
    body: release.body.replaceAll("\n", "\r\n"),
    html_url: `${state.web}/${state.repository}/releases/tag/${release.tag}`,
    draft: release.draft,
    prerelease: release.prerelease,
    published_at: release.draft ? null : "2026-12-13T00:00:00Z",
  };
}

function answer(state: FakeGitHubState, method: string, path: string, body: any): unknown {
  if (path === "graphql") {
    const nodes = (state.closing[body.variables.number] ?? []).map((number) => ({ number }));
    return { data: { repository: { pullRequest: { closingIssuesReferences: { nodes } } } } };
  }
  const prefix = `repos/${state.repository}/`;
  if (!path.startsWith(prefix)) throw new Reject("HTTP 404");
  const url = new URL(path.slice(prefix.length), "https://github.test/");
  const route = url.pathname.slice(1);
  const query = url.searchParams;
  let match: RegExpExecArray | null;
  if (method === "POST" && route === "pulls") {
    if (state.pulls.some((pull) => pull.headRef === body.head && pull.base === body.base && pull.state === "open"))
      throw new Reject("HTTP 422: A pull request already exists");
    const number = state.nextNumber++;
    const headSha = git(state.origin, "rev-parse", `refs/heads/${body.head}`);
    git(state.origin, "update-ref", `refs/pull/${number}/head`, headSha);
    const { title, base } = body;
    const pull = {
      number,
      title,
      body: body.body,
      base,
      headRef: body.head,
      headSha,
      state: "open",
      mergeCommit: null,
    };
    state.pulls.push(pull);
    return pullJson(state, pull);
  }
  if (method === "POST" && route === "releases") {
    if (state.releases.some((release) => release.tag === body.tag_name && !release.draft))
      throw new Reject("HTTP 422: Validation Failed (already_exists)");
    if (git(state.origin, "for-each-ref", `refs/tags/${body.tag_name}`) === "")
      throw new Error("the release would have created its own tag");
    const latest = body.make_latest === "true";
    if (latest) for (const release of state.releases) release.latest = false;
    const { tag_name: tag, name: title, draft, prerelease } = body;
    const release = { id: 9000 + state.releases.length, tag, title, body: body.body, draft, prerelease, latest };
    state.releases.push(release);
    return releaseJson(state, release);
  }
  match = /^actions\/workflows\/([\w.-]+)\/(runs|dispatches)$/.exec(route);
  if (match !== null) {
    const workflow = match[1]!;
    const runs = state.runs.filter((run) => run.path === `.github/workflows/${workflow}`);
    if (method === "GET") return { workflow_runs: runs.map((run) => runJson(state, run)) };
    const { version, dry_run } = body.inputs;
    if (body.ref !== "main" || dry_run !== "false") throw new Error(`unexpected start ${JSON.stringify(body)}`);
    state.runs.push({
      id: 1 + Math.max(1_000, ...state.runs.map((run) => run.id)),
      title: releaseWorkflowTitle(workflow, version),
      path: `.github/workflows/${workflow}`,
      event: "workflow_dispatch",
      branch: "main",
      headSha: "",
      status: "queued",
      conclusion: null,
      jobs: [],
    });
    return {};
  }
  const writable = /^issues\/(\d+)(\/comments)?$/.exec(route);
  if (method !== "GET" && writable !== null) {
    const issue = state.issues[Number(writable[1])];
    if (issue === undefined) throw new Reject("HTTP 404");
    if (method === "POST" && writable[2] !== undefined) {
      issue.comments.push({
        login: process.env.GITHUB_ACTIONS === "true" ? "github-actions[bot]" : "fixture",
        body: body.body,
      });
      return {};
    }
    if (method === "PATCH" && writable[2] === undefined) {
      Object.assign(issue, { state: body.state, reason: body.state_reason });
      return {};
    }
  }
  if (method !== "GET") throw new Reject(`HTTP 405: ${method} ${route}`);
  if (route === "releases") return state.releases.map((release) => releaseJson(state, release));
  if (route === "releases/latest" || route.startsWith("releases/tags/")) {
    const release = state.releases.find((entry) =>
      route === "releases/latest" ? entry.latest : entry.tag === route.slice("releases/tags/".length) && !entry.draft,
    );
    if (release === undefined) throw new Reject("HTTP 404");
    return releaseJson(state, release);
  }
  if (route === "pulls") {
    const head = query.get("head")?.split(":")[1];
    return state.pulls
      .filter((pull) => (head === undefined || pull.headRef === head) && pull.base === (query.get("base") ?? pull.base))
      .map((pull) => pullJson(state, pull));
  }
  match = /^issues\/(\d+)$/.exec(route);
  if (match !== null) {
    const number = Number(match[1]);
    const pull = state.pulls.find((entry) => entry.number === number);
    const repository_url = `https://api.github.test/repos/${state.repository}`;
    if (pull !== undefined)
      return { number, title: pull.title, state: pull.state, pull_request: {}, labels: [], repository_url };
    const issue = state.issues[number];
    if (issue === undefined) throw new Reject("HTTP 410: This issue was deleted");
    return {
      number,
      title: issue.title,
      state: issue.state,
      labels: issue.labels.map((name) => ({ name })),
      repository_url: `https://api.github.test/repos/${issue.repository}`,
    };
  }
  match = /^issues\/(\d+)\/(comments|events)$/.exec(route);
  if (match !== null) {
    const issue = state.issues[Number(match[1])];
    if (issue === undefined)
      return (state.pullComments[Number(match[1])] ?? []).map(({ login, body }) => ({ user: { login }, body }));
    return match[2] === "events"
      ? issue.events
      : issue.comments.map((comment) => ({ user: { login: comment.login }, body: comment.body }));
  }
  match = /^commits\/(\w+)\/pulls$/.exec(route);
  if (match !== null)
    // GitHub also answers with pull requests that only contain the commit.
    return state.pulls
      .filter((pull) => [pull.mergeCommit, pull.headSha].includes(match![1]!))
      .map((pull) => pullJson(state, pull));
  match = /^commits\/(\w+)\/check-runs$/.exec(route);
  if (match !== null)
    return {
      check_runs: (state.checks[match[1]!] ?? []).map((check) => ({
        ...check,
        app: { id: check.appId },
        html_url: `${state.web}/check/${encodeURIComponent(check.name)}`,
      })),
    };
  match = /^pulls\/(\d+)$/.exec(route);
  if (match !== null) {
    const pull = state.pulls.find((entry) => entry.number === Number(match![1]));
    if (pull === undefined) throw new Reject("HTTP 404");
    return pullJson(state, pull);
  }
  match = /^pulls\/(\d+)\/reviews$/.exec(route);
  if (match !== null)
    return (state.reviews[Number(match[1])] ?? []).map((review) => ({
      user: { login: review.login },
      commit_id: review.commit,
      body: review.body,
      state: review.state ?? "COMMENTED",
      submitted_at: review.submittedAt,
      html_url: `${state.web}/review/${review.submittedAt}`,
    }));
  if (route === "actions/runs")
    return {
      workflow_runs: state.runs
        .filter((run) => run.headSha === query.get("head_sha") && run.event === query.get("event"))
        .map((run) => runJson(state, run)),
    };
  match = /^actions\/runs\/(\d+)\/jobs$/.exec(route);
  if (match !== null)
    return {
      jobs: state.runs
        .find((run) => run.id === Number(match![1]))!
        .jobs.map((job) => ({ ...job, html_url: `${state.web}/job/${encodeURIComponent(job.name)}` })),
    };
  throw new Reject(`HTTP 404: ${route}`);
}

async function main(): Promise<void> {
  const statePath = process.env.FAKE_GH_STATE!;
  const args = process.argv.slice(2);
  if (args.shift() !== "api") throw new Error(`the release script only calls gh api, not ${args.join(" ")}`);
  let method: string | undefined;
  let input = false;
  let slurp = false;
  let path = "";
  while (args.length > 0) {
    const arg = args.shift()!;
    if (arg === "--method") method = args.shift()!;
    else if (arg === "--input") input = args.shift() === "-";
    else if (arg === "--slurp") slurp = true;
    else if (arg !== "--paginate") path = arg;
  }
  const body = input ? await Bun.stdin.json() : undefined;
  method ??= input ? "POST" : "GET";
  // A GraphQL query is a read although it is sent as a POST.
  const call = `${path === "graphql" ? "GET" : method} ${path}`;
  appendFileSync(process.env.FAKE_GH_LOG!, `${call}\n`);
  const state = JSON.parse(readFileSync(statePath, "utf8")) as FakeGitHubState;
  const save = () => writeFileSync(statePath, JSON.stringify(state));
  const failure = state.failures.find((entry) => entry.times > 0 && new RegExp(entry.match).test(call));
  if (failure !== undefined) failure.times -= 1;
  try {
    if (failure !== undefined && failure.lost !== true) throw new Reject(failure.stderr);
    const data = answer(state, method, path, body);
    if (failure !== undefined) throw new Reject(failure.stderr);
    // Like gh, --slurp wraps the pages in one array; two pages keep the caller honest.
    if (slurp && Array.isArray(data)) console.log(JSON.stringify([data.slice(0, 1), data.slice(1)]));
    else if (
      data &&
      typeof data === "object" &&
      "workflow_runs" in data &&
      Array.isArray(data.workflow_runs) &&
      data.workflow_runs.length > 100
    ) {
      const runs = data.workflow_runs;
      const pages = [{ workflow_runs: runs.slice(0, 100) }, { workflow_runs: runs.slice(100) }];
      console.log(JSON.stringify(slurp ? pages : pages[0]));
    } else console.log(JSON.stringify(slurp ? [data] : data));
  } catch (error) {
    if (!(error instanceof Reject)) throw error;
    console.error(`gh: ${error.message}`);
    process.exitCode = 1;
  } finally {
    save();
  }
}

if (import.meta.main) await main();
