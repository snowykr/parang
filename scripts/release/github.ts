import { PartialFailure, Refusal, Unavailable } from "./errors.js";
import { run } from "./git.js";

export interface GitHubIssue {
  readonly number: number;
  readonly title: string;
  readonly state: string;
  readonly isPullRequest: boolean;
  readonly labels: readonly string[];
}

export interface Comment {
  readonly login: string;
  readonly body: string;
}

export interface PullRequest {
  readonly number: number;
  readonly title: string;
  readonly body: string;
  readonly url: string;
  readonly state: string;
  readonly merged: boolean;
  readonly mergedAt: string | undefined;
  readonly mergeCommit: string | undefined;
  readonly base: string;
  readonly headRef: string;
  readonly headSha: string;
  readonly headRepository: string | undefined;
}

export interface Review {
  readonly login: string;
  readonly dismissed: boolean;
  readonly commit: string;
  readonly body: string;
  readonly submittedAt: string;
  readonly url: string;
}

export interface CheckRun {
  readonly name: string;
  readonly appId: number;
  readonly status: string;
  readonly conclusion: string | null;
  readonly url: string;
}

export interface WorkflowRun {
  readonly id: number;
  /** The run name a workflow gives itself, or the pushed commit's subject. */
  readonly title: string;
  readonly path: string;
  readonly event: string;
  readonly branch: string;
  readonly headSha: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly url: string;
}

export interface GitHubRelease {
  readonly id: number;
  readonly tag: string;
  readonly body: string;
  readonly url: string;
  readonly draft: boolean;
  readonly prerelease: boolean;
}

type Json = Record<string, any>;

function workflowRun(data: Json): WorkflowRun {
  return {
    id: data.id,
    title: data.display_title ?? "",
    path: data.path,
    event: data.event,
    branch: data.head_branch,
    headSha: data.head_sha,
    status: data.status,
    conclusion: data.conclusion,
    url: data.html_url,
  };
}

function pullRequest(data: Json): PullRequest {
  return {
    number: data.number,
    title: data.title,
    body: data.body ?? "",
    url: data.html_url,
    state: data.state,
    merged: typeof data.merged_at === "string",
    mergedAt: data.merged_at ?? undefined,
    mergeCommit: data.merge_commit_sha ?? undefined,
    base: data.base.ref,
    headRef: data.head.ref,
    headSha: data.head.sha,
    headRepository: data.head.repo?.full_name,
  };
}

function release(data: Json): GitHubRelease {
  return {
    id: data.id,
    tag: data.tag_name,
    body: (data.body ?? "").replaceAll("\r\n", "\n"),
    url: data.html_url,
    draft: data.draft,
    prerelease: data.prerelease,
  };
}

/** GitHub through the operator's (or the workflow's) `gh` login. */
export class GitHub {
  constructor(
    readonly repository: string,
    private readonly cwd: string,
  ) {}

  get owner(): string {
    return this.repository.split("/")[0]!;
  }

  private call(args: readonly string[], body?: unknown) {
    return run(["gh", "api", ...args, ...(body === undefined ? [] : ["--input", "-"])], {
      cwd: this.cwd,
      ...(body === undefined ? {} : { input: JSON.stringify(body) }),
    });
  }

  private read(path: string): any {
    const data = this.readOptional(path);
    if (data === undefined) throw new Unavailable(`GitHub has no ${path}`);
    return data;
  }

  private readOptional(path: string): any {
    const result = this.call([`repos/${this.repository}/${path}`]);
    if (result.code === 0) return JSON.parse(result.stdout);
    // 410 is what GitHub answers for a deleted issue.
    if (/HTTP 4(04|10)/.test(result.stderr)) return undefined;
    throw new Unavailable(`Cannot read ${path} from GitHub: ${result.stderr.trim()}`);
  }

  /** Every item of a paginated list; `key` names the array inside an object response. */
  private list(path: string, key?: string, optional = false): Json[] {
    const separator = path.includes("?") ? "&" : "?";
    const result = this.call(["--paginate", "--slurp", `repos/${this.repository}/${path}${separator}per_page=100`]);
    if (optional && result.code !== 0 && /HTTP 4(04|10)/.test(result.stderr)) return [];
    if (result.code !== 0) throw new Unavailable(`Cannot read ${path} from GitHub: ${result.stderr.trim()}`);
    return (JSON.parse(result.stdout) as any[]).flatMap((page) => (key === undefined ? page : page[key]));
  }

  issue(number: number): GitHubIssue | undefined {
    const data = this.readOptional(`issues/${number}`);
    // GitHub answers for a transferred issue with the one in the other repository.
    if (data === undefined || data.number !== number || !data.repository_url.endsWith(`/repos/${this.repository}`))
      return undefined;
    return {
      number,
      title: data.title,
      state: data.state,
      isPullRequest: data.pull_request !== undefined,
      labels: data.labels.map((label: { name: string }) => label.name),
    };
  }

  reopenedAfter(number: number, time: string): boolean {
    return this.list(`issues/${number}/events`).some(
      (event) => event.event === "reopened" && Date.parse(event.created_at) > Date.parse(time),
    );
  }

  /** Like every write here: the reason it failed, or undefined. A failure does not prove that nothing happened. */
  createComment(number: number, body: string): string | undefined {
    return this.write("POST", `issues/${number}/comments`, { body });
  }

  closeIssue(number: number): string | undefined {
    return this.write("PATCH", `issues/${number}`, { state: "closed", state_reason: "completed" });
  }

  private write(method: string, path: string, body: unknown): string | undefined {
    const result = this.call(["--method", method, `repos/${this.repository}/${path}`], body);
    return result.code === 0 ? undefined : result.stderr.trim();
  }

  pullRequest(number: number): PullRequest {
    return pullRequest(this.read(`pulls/${number}`));
  }

  pullRequestsOfCommit(sha: string): PullRequest[] {
    return this.list(`commits/${sha}/pulls`).map(pullRequest);
  }

  pullRequestsFrom(branch: string, base: string): PullRequest[] {
    return this.list(`pulls?state=all&base=${base}&head=${this.owner}:${branch}`)
      .map(pullRequest)
      .filter((pull) => pull.headRef === branch && pull.base === base);
  }

  comments(number: number): Comment[] {
    return this.list(`issues/${number}/comments`).map((comment) => ({
      login: comment.user?.login ?? "",
      body: (comment.body ?? "").replaceAll("\r\n", "\n"),
    }));
  }

  reviews(number: number): Review[] {
    return this.list(`pulls/${number}/reviews`).map((review) => ({
      login: review.user?.login ?? "",
      dismissed: review.state === "DISMISSED",
      commit: review.commit_id ?? "",
      body: review.body ?? "",
      submittedAt: review.submitted_at ?? "",
      url: review.html_url,
    }));
  }

  checkRuns(sha: string): CheckRun[] {
    return this.list(`commits/${sha}/check-runs`, "check_runs").map((check) => ({
      name: check.name,
      appId: check.app?.id,
      status: check.status,
      conclusion: check.conclusion,
      url: check.html_url,
    }));
  }

  workflowRuns(query: string): WorkflowRun[] {
    return this.list(`actions/runs?${query}`, "workflow_runs").map(workflowRun);
  }

  /** An old run can be rerun without moving to the first page. */
  recentRuns(workflow: string): WorkflowRun[] {
    return this.list(`actions/workflows/${workflow}/runs`, "workflow_runs", true).map(workflowRun);
  }

  /** Starts a workflow with main's version of it. */
  dispatchWorkflow(workflow: string, inputs: Record<string, string>): string | undefined {
    return this.write("POST", `actions/workflows/${workflow}/dispatches`, { ref: "main", inputs });
  }

  /** The jobs of the latest attempt of a run. */
  workflowJobs(run: number): CheckRun[] {
    return this.list(`actions/runs/${run}/jobs`, "jobs").map((job) => ({
      name: job.name,
      appId: 15368,
      status: job.status,
      conclusion: job.conclusion,
      url: job.html_url,
    }));
  }

  /** Issues GitHub would close on merge, from keywords and from manually linked issues. */
  closingIssues(number: number): number[] {
    const [owner, name] = this.repository.split("/");
    const query =
      "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){closingIssuesReferences(first:50){nodes{number}}}}}";
    const result = this.call(["graphql"], { query, variables: { owner, name, number } });
    if (result.code !== 0)
      throw new Unavailable(`Cannot read the issues #${number} would close: ${result.stderr.trim()}`);
    const nodes = JSON.parse(result.stdout).data?.repository?.pullRequest?.closingIssuesReferences?.nodes;
    if (!Array.isArray(nodes)) throw new Unavailable(`GitHub did not say which issues #${number} would close`);
    return nodes.map((node: { number: number }) => node.number);
  }

  /** Every release; drafts are listed only for a login that may write. */
  releases(): GitHubRelease[] {
    return this.list("releases").map(release);
  }

  releaseByTag(tag: string): GitHubRelease | undefined {
    const data = this.readOptional(`releases/tags/${tag}`);
    return data === undefined ? undefined : release(data);
  }

  latestRelease(): GitHubRelease | undefined {
    const data = this.readOptional("releases/latest");
    return data === undefined ? undefined : release(data);
  }

  /** The reason it failed, or undefined. A failure does not prove that nothing was created. */
  createRelease(input: { tag: string; title: string; body: string; latest: boolean }): string | undefined {
    return this.write("POST", "releases", {
      tag_name: input.tag,
      name: input.title,
      body: input.body,
      draft: false,
      prerelease: false,
      make_latest: input.latest ? "true" : "false",
    });
  }

  createPullRequest(input: { head: string; base: string; title: string; body: string }): PullRequest {
    const result = this.call(["--method", "POST", `repos/${this.repository}/pulls`], input);
    if (result.code !== 0) {
      // It may exist although the answer was lost, or another run may have been faster.
      const existing = this.pullRequestsFrom(input.head, input.base).find((pull) => pull.state === "open");
      if (existing !== undefined) return existing;
      throw new PartialFailure(`Creating the pull request failed: ${result.stderr.trim()}`);
    }
    return pullRequest(JSON.parse(result.stdout));
  }
}

/** `owner/name` from package.json's repository URL. */
export function repositoryName(manifest: string): string {
  const { repository } = JSON.parse(manifest) as { repository?: string | { url?: string } };
  const url = typeof repository === "string" ? repository : (repository?.url ?? "");
  const match = /github\.com[/:]([\w.-]+)\/([\w.-]+?)(?:\.git)?$/.exec(url);
  if (match === null) throw new Refusal("package.json names no GitHub repository");
  return `${match[1]}/${match[2]}`;
}
