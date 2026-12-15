import {
  backmergeBranch,
  backmergeGates,
  backmergePullRequest,
  droppedBy,
  inspectBackmerge,
  repeatWarning,
} from "./backmerge.js";
import { branchName, pinRelease } from "./candidate.js";
import { Refusal, Unavailable } from "./errors.js";
import { type Gate, type GateState, promotionGates } from "./gates.js";
import type { Git, RemoteRefs } from "./git.js";
import type { GitHub, GitHubRelease, WorkflowRun } from "./github.js";
import { nextIssueStep, releaseOf, revertedPullRequests } from "./issues.js";
import { findPromotion, type Promotion } from "./promoted.js";
import { existingCandidate, promotionPullRequest, refuseEarlyClose, requireCurrentBase } from "./promotion.js";
import { publicationGates, requireMainTip, tagIsPublished } from "./publication.js";

/** `unavailable` says only that git or GitHub could not be read, never that the release failed. */
export type StepState = GateState | "unavailable";

/** What `resume` may do without another decision. Everything else names a command for the operator. */
export type Retry = "open-promotion" | "dispatch-release" | "dispatch-issues" | "prepare-backmerge";

export interface Step {
  readonly id: "candidate" | "promotion" | "merge" | "main-ci" | "tag" | "release" | "issues" | "develop";
  readonly state: StepState;
  readonly detail: string;
  readonly url?: string;
  /** The operator's command or decision, when one is needed. */
  readonly action?: string;
  readonly retry?: Retry;
  readonly items?: readonly {
    readonly name: string;
    readonly state: string;
    readonly detail: string;
    readonly url?: string;
  }[];
}

export interface ReleaseStatus {
  readonly version: string;
  /** Null when it could not be read. True whatever the issues and develop still need. */
  readonly published: boolean | null;
  readonly complete: boolean;
  /** The first step that is not verified. */
  readonly next: Step["id"] | null;
  readonly identity: {
    readonly source?: string;
    readonly candidate?: string;
    readonly tree?: string;
    readonly promotion?: number;
    readonly commit?: string;
    readonly tag?: string;
    readonly release?: number;
  };
  readonly steps: readonly Step[];
}

/** The worst gate decides: a failure, then an open decision, then waiting. */
function worst(gates: readonly Gate[]): GateState {
  const order = ["failed", "action_required", "pending"] as const;
  return order.find((state) => gates.some((gate) => gate.state === state)) ?? "verified";
}

/** The command to run when all that is left to decide is a comment that a gate waits for. */
function disclosure(gates: readonly Gate[], command: string): Pick<Step, "action"> {
  const waits = gates.filter((gate) => gate.state === "action_required");
  return worst(gates) === "action_required" && waits.every((gate) => gate.disclose !== undefined)
    ? { action: `${command} prints the comment that discloses the missing scan` }
    : {};
}

function gateItems(gates: readonly Gate[]): NonNullable<Step["items"]> {
  return gates.map(({ name, state, detail, url }) => ({ name, state, detail, ...(url === undefined ? {} : { url }) }));
}

/** Only a matching title proves a result. A dispatch, however, could evict any waiting run in the group. */
export function newestRun(
  github: GitHub,
  workflow: string,
  title: string,
  sharedJob?: "Publish" | "Reconcile",
): WorkflowRun | undefined {
  const runs = github.recentRuns(workflow).sort((left, right) => right.id - left.id);
  if (sharedJob) {
    for (const run of runs) {
      if (run.status === "completed") continue;
      if (run.title === title) return run;
      // Concurrency is per job. The reusable workflow appears as Issues / Reconcile.
      const jobs = github.workflowJobs(run.id);
      if (
        jobs.some(
          (job) => job.status !== "completed" && (job.name === sharedJob || job.name === `Issues / ${sharedJob}`),
        )
      )
        return run;
      // Before jobs appear, an unversioned legacy run may be our own dispatch.
      if (!jobs.length && !/^Release(?: issues)? v\d+\.\d+\.\d+$/.test(run.title)) return run;
    }
  }
  return runs.find((run) => run.title === title);
}

export const releaseRunTitle = (version: string) => `Release v${version}`;
export const issuesRunTitle = (version: string) => `Release issues v${version}`;

function runStep(run: WorkflowRun | undefined, missing: string, retry: Retry): Omit<Step, "id"> {
  if (run !== undefined && run.status !== "completed")
    return {
      state: "pending",
      detail: `${missing}; waiting for workflow run ${run.id} (${run.status})`,
      url: run.url,
    };
  return {
    state: run === undefined || run.conclusion === "success" ? "action_required" : "failed",
    detail:
      run === undefined
        ? `${missing}, and no workflow run for it`
        : `${missing}; its workflow ended as ${run.conclusion}`,
    ...(run === undefined ? {} : { url: run.url }),
    retry,
  };
}

/** Where one release stands, from origin and GitHub alone. It never writes. */
export function evaluateRelease(git: Git, github: GitHub, refs: RemoteRefs, version: string): ReleaseStatus {
  const steps: Step[] = [];
  let identity: ReleaseStatus["identity"] = {};
  let published: boolean | null = false;
  /** Runs one observation. Unreadable evidence and contradictory evidence become different steps. */
  const observe = <T>(id: Step["id"], read: () => T): T | undefined => {
    try {
      return read();
    } catch (error) {
      if (error instanceof Unavailable) steps.push({ id, state: "unavailable", detail: error.message });
      else if (error instanceof Refusal) steps.push({ id, state: "failed", detail: error.message });
      else throw error;
      return undefined;
    }
  };
  const result = (): ReleaseStatus => {
    const next = steps.find((step) => step.state !== "verified")?.id ?? null;
    return { version, published, complete: next === null && published === true, next, identity, steps };
  };

  const merged = observe("promotion", () => ({ promotion: findPromotion(git, github, refs, version) }));
  if (merged === undefined) {
    if (refs.tags.has(`v${version}`)) published = null;
    return result();
  }
  const { promotion } = merged;
  if (promotion === undefined) {
    if (refs.tags.has(`v${version}`)) {
      published = null;
      steps.push({ id: "promotion", state: "failed", detail: `v${version} exists, but no recorded promotion made it` });
      return result();
    }
    const open = observe("candidate", () => {
      const pins = pinRelease(git, refs, version);
      const candidate = existingCandidate(git, refs, version, pins.source);
      if (candidate !== undefined) requireCurrentBase(candidate, pins.mainBase);
      return { candidate };
    });
    if (open === undefined) return result();
    const { candidate } = open;
    const branch = branchName(version);
    if (candidate === undefined) {
      steps.push({
        id: "candidate",
        state: "action_required",
        detail: `there is no ${branch}`,
        action: `prepare ${version}`,
      });
      return result();
    }
    identity = { source: candidate.manifest.source, candidate: candidate.commit, tree: candidate.tree };
    steps.push({ id: "candidate", state: "verified", detail: `${candidate.commit} on ${branch}` });
    const pull = observe("promotion", () => {
      const open = promotionPullRequest(github, candidate);
      const all = open === undefined ? github.pullRequestsFrom(branch, "main") : [];
      return { open, closed: all.find((entry) => entry.headSha === candidate.commit) };
    });
    if (pull === undefined) return result();
    if (pull.closed !== undefined) {
      const { number, url } = pull.closed;
      steps.push({
        id: "promotion",
        state: "action_required",
        detail: `#${number} was closed without a merge`,
        url,
        action: `promote ${version} opens a new pull request, or delete ${branch} to give the candidate up`,
      });
      return result();
    }
    if (pull.open === undefined) {
      // Pushing the branch was the operator's decision; only its pull request may be missing.
      steps.push({
        id: "promotion",
        state: "action_required",
        detail: "has no pull request",
        ...(refs.heads.has(branch) ? { retry: "open-promotion" as const } : { action: `promote ${version}` }),
      });
      return result();
    }
    const { number, url } = pull.open;
    identity = { ...identity, promotion: number };
    const gates = observe("promotion", () => {
      refuseEarlyClose(github, pull.open!);
      return promotionGates(github, pull.open!);
    });
    if (gates === undefined) return result();
    const state = worst(gates);
    steps.push({
      id: "promotion",
      state,
      detail: `#${number} is open`,
      url,
      items: gateItems(gates),
      ...disclosure(gates, `promote ${version}`),
    });
    if (state === "verified")
      steps.push({
        id: "merge",
        state: "action_required",
        detail: "every gate holds; merging is your decision",
        action: `promote ${version} prints the exact command`,
        url,
      });
    return result();
  }

  const { candidate, pull, commit } = promotion;
  identity = {
    source: candidate.manifest.source,
    candidate: candidate.commit,
    tree: candidate.tree,
    promotion: pull.number,
    commit,
  };
  steps.push({ id: "candidate", state: "verified", detail: candidate.commit });
  steps.push({ id: "merge", state: "verified", detail: `#${pull.number} is ${commit} on main`, url: pull.url });

  const tagged = observe("tag", () => ({ there: tagIsPublished(refs, version, commit) }));
  if (tagged?.there === false) {
    const atTip = observe("tag", () => {
      requireMainTip(refs, version, commit);
      return true;
    });
    if (atTip === undefined) return result();
  }
  const found =
    tagged?.there === true
      ? observe("release", () => ({ release: releaseOf(github, refs, promotion) }))
      : tagged === undefined
        ? undefined
        : { release: undefined };
  if (found === undefined) {
    published = null;
    return result();
  }
  const { release } = found;
  if (release === undefined) {
    // The gates decide about a publication only until it has happened.
    const gates = observe("main-ci", () => publicationGates(github, promotion));
    if (gates === undefined) return result();
    const state = worst(gates);
    steps.push({
      id: "main-ci",
      state,
      detail: "the promotion's gates and main's own CI",
      items: gateItems(gates),
    });
    if (state !== "verified") return result();
  }
  if (tagged!.there) {
    identity = { ...identity, tag: refs.tags.get(`v${version}`)!.object };
    steps.push({ id: "tag", state: "verified", detail: `v${version} at ${commit}` });
  } else {
    steps.push({ id: "tag", state: "action_required", detail: "is not on origin", action: `publish ${version}` });
    return result();
  }
  if (release === undefined) {
    const step = observe("release", () =>
      runStep(
        newestRun(github, "release.yml", releaseRunTitle(version), "Publish"),
        "there is no GitHub release",
        "dispatch-release",
      ),
    );
    if (step !== undefined) steps.push({ id: "release", ...step });
    return result();
  }
  published = true;
  identity = { ...identity, release: release.id };
  steps.push({ id: "release", state: "verified", detail: `release ${release.id} is public`, url: release.url });

  const issues = observe("issues", () => issuesStep(git, github, refs, promotion, release));
  if (issues !== undefined) steps.push(issues);
  const develop = observe("develop", () => developStep(git, github, refs, promotion));
  if (develop !== undefined) steps.push(develop);
  return result();
}

function issuesStep(git: Git, github: GitHub, refs: RemoteRefs, promotion: Promotion, release: GitHubRelease): Step {
  const { version, issues } = promotion.candidate.manifest;
  const reverted = revertedPullRequests(git, refs, promotion.candidate.manifest);
  const targets = issues.resolved.map((issue) => nextIssueStep(github, promotion, release, issue, reverted));
  const items = targets.map(({ number, state, detail }) => ({ name: `#${number}`, state, detail }));
  const open = targets.filter((target) => target.state === "todo").length;
  if (open === 0)
    return { id: "issues", state: "verified", detail: `${targets.length} resolved, none to update`, items };
  // Both the release run and a separate reconciliation update the issues.
  const runs = [
    newestRun(github, "release-issues.yml", issuesRunTitle(version), "Reconcile"),
    newestRun(github, "release.yml", releaseRunTitle(version), "Reconcile"),
  ].filter((run) => run !== undefined);
  const run = runs.find((entry) => entry.status !== "completed") ?? runs.sort((left, right) => right.id - left.id)[0];
  return { id: "issues", items, ...runStep(run, `${open} of ${targets.length} to update`, "dispatch-issues") };
}

function developStep(git: Git, github: GitHub, refs: RemoteRefs, promotion: Promotion): Step {
  const { version } = promotion.candidate.manifest;
  const branch = backmergeBranch(version);
  const sync = inspectBackmerge(git, refs, promotion);
  if (sync.state === "complete")
    return { id: "develop", state: "verified", detail: `contains v${version}${sync.warning}` };
  if (sync.state === "foreign")
    return { id: "develop", state: "failed", detail: `${branch} (${sync.head}) ${sync.problem}` };
  const pull = backmergePullRequest(github, version);
  if (sync.state !== "ready" || pull === undefined) {
    const detail =
      sync.state === "absent"
        ? `does not contain v${version}, and there is no ${branch}`
        : sync.state === "stale"
          ? `moved after ${branch} was made`
          : `${branch} has no pull request`;
    // The release run makes the branch in its last job.
    const run = github
      .recentRuns("release.yml")
      .find(
        (entry) =>
          entry.status !== "completed" &&
          (entry.title === releaseRunTitle(version) || (entry.event === "push" && entry.headSha === promotion.commit)),
      );
    return sync.state === "absent" && run !== undefined
      ? { id: "develop", state: "pending", detail: `${detail}; its workflow is ${run.status}`, url: run.url }
      : { id: "develop", state: "action_required", detail, retry: "prepare-backmerge" };
  }
  const gates = backmergeGates(git, github, promotion, sync.head, pull);
  const state = worst(gates);
  const dropped = droppedBy(git, sync.head, refs.heads.get("develop")!, promotion).length;
  return {
    id: "develop",
    state: state === "verified" ? "action_required" : state,
    detail: `${branch} is ${sync.head}${dropped === 0 ? "" : `, and leaves out ${dropped} ${dropped === 1 ? "line" : "lines"} of develop's CHANGELOG.md; backmerge ${version} lists them`}${repeatWarning(git, sync.head, promotion)}`,
    url: pull.url,
    items: gateItems(gates),
    ...(state === "verified"
      ? { action: `backmerge ${version} --apply ${sync.head}` }
      : disclosure(gates, `backmerge ${version}`)),
  };
}
