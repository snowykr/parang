import { backmerge } from "./backmerge.js";
import { PartialFailure, Unavailable } from "./errors.js";
import type { GitHub } from "./github.js";
import { promote } from "./promotion.js";
import { withRepository } from "./repository.js";
import {
  evaluateRelease,
  issuesRunTitle,
  newestRun,
  type ReleaseStatus,
  type Retry,
  releaseRunTitle,
  type Step,
} from "./status.js";

/** Exit codes of `watch` and `resume`; 2 and 3 keep their general meaning. */
export function statusCode(status: ReleaseStatus): number {
  if (status.complete) return 0;
  const { state } = status.steps.find((step) => step.id === status.next)!;
  return { failed: 1, unavailable: 4, action_required: 5, pending: 6, verified: 0 }[state];
}

const retries: Record<Retry, (version: string) => string> = {
  "open-promotion": (version) => `open the pull request of release/${version} to main`,
  "dispatch-release": (version) => `start the Release workflow for v${version}; it makes the GitHub release`,
  "dispatch-issues": (version) => `start the Release issues workflow for ${version}; it updates only what is missing`,
  "prepare-backmerge": (version) => `make or update backmerge/${version} and its pull request; develop is not moved`,
};

function describeNext(version: string, step: Step): string {
  if (step.action !== undefined) return `Next: ${step.action}`;
  if (step.retry !== undefined) return `Next: resume ${version} would ${retries[step.retry](version)}`;
  if (step.state === "pending") return "Next: wait";
  if (step.state === "unavailable") return "Next: look again; this says nothing about the release";
  return "Next: needs a person";
}

export function renderStatus(status: ReleaseStatus): string {
  const published = { true: "published", false: "not published", null: "publication unknown" }[`${status.published}`];
  const next = status.steps.find((step) => step.id === status.next);
  return [
    `${status.version}: ${published}${status.complete ? ", complete" : ""}`,
    ...status.steps.flatMap((step) => [
      `  ${step.state.padEnd(15)} ${step.id}: ${step.detail}${step.url === undefined ? "" : `  ${step.url}`}`,
      ...(step.items ?? []).map(
        (item) =>
          `    ${item.state.padEnd(15)} ${item.name}: ${item.detail}${item.url === undefined ? "" : `  ${item.url}`}`,
      ),
    ]),
    ...(next === undefined ? [] : [describeNext(status.version, next)]),
  ].join("\n");
}

/** One observation in a repository that keeps nothing. */
function observe(version: string): ReleaseStatus {
  try {
    return withRepository(true, (git, github, refs) => evaluateRelease(git, github, refs, version), {
      anyTree: true,
    });
  } catch (error) {
    if (!(error instanceof Unavailable)) throw error;
    const steps = [{ id: "candidate", state: "unavailable", detail: error.message }] as const;
    return { version, published: null, complete: false, next: "candidate", identity: {}, steps };
  }
}

export interface WatchOptions {
  readonly version: string;
  readonly json: boolean;
  /** How long to wait while there is nothing to do but wait; zero looks once. */
  readonly waitSeconds: number;
  readonly intervalSeconds: number;
}

/** Shows where a release stands and, with a wait, returns as soon as something other than time is needed. */
export function watch(options: WatchOptions): number {
  const deadline = Date.now() + options.waitSeconds * 1_000;
  for (;;) {
    const status = observe(options.version);
    const code = statusCode(status);
    const left = deadline - Date.now();
    if ((code !== 6 && code !== 4) || left <= 0) {
      console.log(options.json ? JSON.stringify({ ...status, exitCode: code }, null, 2) : renderStatus(status));
      return code;
    }
    Bun.sleepSync(Math.min(options.intervalSeconds * 1_000, left));
  }
}

function dispatch(github: GitHub, workflow: string, title: string, version: string): void {
  const issues = workflow === "release-issues.yml";
  const before = newestRun(github, workflow, title, issues ? "Reconcile" : "Publish");
  const active =
    before && before.status !== "completed"
      ? before
      : issues
        ? newestRun(github, "release.yml", releaseRunTitle(version), "Reconcile")
        : undefined;
  if (active !== undefined && active.status !== "completed") {
    console.log(`Another run is already ${active.status}: ${active.url}`);
    return;
  }
  const failure = github.dispatchWorkflow(workflow, { version, dry_run: "false" });
  // The answer names no run, and it can be lost. A new run is the only proof.
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const run = newestRun(github, workflow, title);
    if (run !== undefined && run.id !== before?.id) {
      console.log(`Started ${run.url}`);
      return;
    }
    if (failure !== undefined && attempt === 2) break;
    Bun.sleepSync(2_000);
  }
  throw new PartialFailure(
    `${failure === undefined ? "GitHub accepted the start" : `Starting failed: ${failure}`}, but ${workflow} shows no new run yet; watch ${version} before trying again`,
  );
}

/** Continues a release with the first unfinished step, if that step needs no decision, and looks again. */
export function resume(options: { readonly version: string; readonly dryRun: boolean }): number {
  const { version, dryRun } = options;
  const status = observe(version);
  console.log(renderStatus(status));
  const step = status.steps.find((entry) => entry.id === status.next);
  if (step?.retry === undefined) return statusCode(status);
  const { retry } = step;
  console.log(`\n${dryRun ? "Dry run: would" : "Resuming: will"} ${retries[retry](version)}.\n`);
  if (retry === "open-promotion") promote({ version, dryRun, anyTree: true });
  else if (retry === "prepare-backmerge") backmerge({ version, dryRun, apply: undefined });
  else if (!dryRun)
    withRepository(
      false,
      (_git, github) => {
        if (retry === "dispatch-release") dispatch(github, "release.yml", releaseRunTitle(version), version);
        else dispatch(github, "release-issues.yml", issuesRunTitle(version), version);
      },
      { anyTree: true },
    );
  if (dryRun) return statusCode(status);
  const now = observe(version);
  console.log(`\n${renderStatus(now)}`);
  return statusCode(now);
}
