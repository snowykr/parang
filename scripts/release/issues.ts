import { PartialFailure, Refusal, Unavailable } from "./errors.js";
import type { Git, RemoteRefs } from "./git.js";
import type { GitHub, GitHubRelease } from "./github.js";
import { type Manifest, type ResolvedIssue, semverPattern } from "./manifest.js";
import { findPromotion, type Promotion } from "./promoted.js";
import { findRelease, requireWorkflow, tagIsPublished } from "./publication.js";
import { withRepository } from "./repository.js";

/** An issue with this label is left alone, also when the reviewed scope resolves it. */
export const holdLabel = "release-hold";
/** Receipts count only from the Actions token; anyone else can write the same text. */
const receiptAuthor = "github-actions[bot]";

type Phase = "main" | "released";

export interface IssueStep {
  readonly number: number;
  /** `done` needs nothing more; `left` stays open on purpose and is for a person to decide. */
  readonly state: "done" | "left" | "todo";
  readonly detail: string;
  readonly comment?: string;
  readonly close?: boolean;
}

export function mainComment(kind: ResolvedIssue["kind"], pull: { number: number; url: string }): string {
  const [subject, noun] = kind === "fix" ? ["The fix", "fix"] : ["This change", "change"];
  return `${subject} is now on \`main\` via [#${pull.number}](${pull.url}). This issue will stay open until the ${noun} is released.`;
}

export function releasedComment(version: string, url: string): string {
  return `Released in [v${version}](${url}).`;
}

function receipt(manifest: Manifest, promotion: number, issue: number, phase: Phase): string {
  const { repository, version } = manifest;
  return `<!-- parang:release-issue.v1 ${JSON.stringify({ repository, issue, promotion, version, phase })} -->`;
}

/** What one resolved issue still needs. It reads everything again, so it also decides a rerun. */
export function nextIssueStep(
  github: GitHub,
  promotion: Promotion,
  release: GitHubRelease | undefined,
  issue: ResolvedIssue,
  reverted: ReadonlySet<number>,
): IssueStep {
  const { manifest } = promotion.candidate;
  const { number } = issue;
  const left = (detail: string): IssueStep => ({ number, state: "left", detail });
  const current = github.issue(number);
  if (current === undefined) return left("is not an issue of this repository any more");
  if (current.isPullRequest) return left("is a pull request");
  if (current.state !== "open") return { number, state: "done", detail: "is already closed" };
  if (current.labels.includes(holdLabel)) return left(`has the ${holdLabel} label`);
  const undone = issue.pullRequests.find((pull) => reverted.has(pull));
  if (undone !== undefined) return left(`#${undone} was reverted on develop after ${manifest.version} was prepared`);
  // The scope was reviewed before the merge. Whoever reopened the issue since then disagrees with it.
  if (github.reopenedAfter(number, promotion.pull.mergedAt!)) return left("was reopened after the promotion");

  const own = github.comments(number).filter((comment) => comment.login === receiptAuthor);
  const has = (phase: Phase) =>
    own.some((comment) => comment.body.includes(receipt(manifest, promotion.pull.number, number, phase)));
  const comment = (phase: Phase, text: string) =>
    `${text}\n\n${receipt(manifest, promotion.pull.number, number, phase)}`;
  if (release !== undefined)
    return has("released")
      ? { number, state: "todo", detail: "close as completed", close: true }
      : {
          number,
          state: "todo",
          detail: "comment that it is released, then close as completed",
          comment: comment("released", releasedComment(manifest.version, release.url)),
          close: true,
        };
  if (has("main")) return { number, state: "done", detail: "waits for the release" };
  return {
    number,
    state: "todo",
    detail: "comment that it is on main and stays open",
    comment: comment("main", mainComment(issue.kind, promotion.pull)),
  };
}

/** Included pull requests whose develop commit a later develop commit reverts. */
export function revertedPullRequests(git: Git, refs: RemoteRefs, manifest: Manifest): Set<number> {
  const later = git
    .text(["log", "--format=%B", `${manifest.source}..${refs.heads.get("develop")}`])
    .replace(/\s+/g, " ");
  const reverted = new Set<number>();
  for (const { number, commit } of manifest.pullRequests) {
    // Git names the commit, GitHub's Revert button the pull request.
    const button = new RegExp(`\\breverts (?:${RegExp.escape(manifest.repository)})?#${number}\\b`, "i");
    if (later.includes(`This reverts commit ${commit}`) || button.test(later)) reverted.add(number);
  }
  return reverted;
}

/** The release only counts with its tag on the promoted commit. */
export function releaseOf(github: GitHub, refs: RemoteRefs, promotion: Promotion): GitHubRelease | undefined {
  return tagIsPublished(refs, promotion.candidate.manifest.version, promotion.commit)
    ? findRelease(github, promotion)
    : undefined;
}

/** The version whose promotion is exactly this commit of main, or undefined for any other commit. */
function versionMergedAs(git: Git, refs: RemoteRefs, commit: string): string | undefined {
  const main = refs.heads.get("main");
  if (main === undefined) throw new Refusal("origin has no main");
  git.fetch(["refs/heads/main"], [main, commit]);
  if (!git.isAncestor(commit, main)) throw new Refusal(`${commit} is not on main`);
  const added = git
    .text(["diff-tree", "-r", "--no-commit-id", "--name-only", "--diff-filter=A", commit, "--", "releases/"])
    .split("\n")
    .map((path) => /^releases\/(.+)\.json$/.exec(path)?.[1])
    .filter((version) => version !== undefined && semverPattern.test(version));
  if (added.length > 1) throw new Refusal(`${commit} adds more than one release manifest`);
  return added[0];
}

export interface IssuesOptions {
  /** A version, or the commit that was just pushed to main. */
  readonly target: { readonly version: string } | { readonly commit: string };
  readonly dryRun: boolean;
}

/**
 * Brings the issues a release resolves to where the release is: a comment once it is on main, and
 * after its GitHub release a second comment and the close. Each issue stands alone, and a rerun
 * continues with what is missing.
 */
export function reconcileIssues(options: IssuesOptions): void {
  const { target, dryRun } = options;
  if (!dryRun) requireWorkflow("comments on issues");
  withRepository(dryRun, (git, github, refs) => {
    const version = "version" in target ? target.version : versionMergedAs(git, refs, target.commit);
    if (version === undefined) {
      console.log("This commit of main is not a promotion; no issue is concerned.");
      return;
    }
    const promotion = findPromotion(git, github, refs, version);
    if (promotion === undefined) throw new Refusal(`No promotion of ${version} was merged to main`);
    if ("commit" in target && promotion.commit !== target.commit)
      throw new Refusal(`${version} was promoted as ${promotion.commit}, not as ${target.commit}`);
    const { manifest } = promotion.candidate;
    for (const repository of [manifest.repository, process.env.GITHUB_REPOSITORY ?? github.repository])
      if (repository !== github.repository)
        throw new Refusal(`${repository} is not ${github.repository}; no issue is touched`);
    const release = releaseOf(github, refs, promotion);
    const reverted = revertedPullRequests(git, refs, manifest);
    console.log(
      `${version} is on main via ${promotion.pull.url} and ${release === undefined ? "not released yet" : `released as ${release.url}`}.`,
    );
    if (manifest.issues.resolved.length === 0) console.log("It resolves no issue.");

    const unfinished: string[] = [];
    for (const issue of manifest.issues.resolved) {
      const name = `#${issue.number}`;
      try {
        const step = nextIssueStep(github, promotion, release, issue, reverted);
        console.log(`${step.state.padEnd(5)} ${name} ${step.detail}`);
        if (step.state !== "todo") continue;
        if (dryRun) {
          if (step.comment !== undefined) console.log(step.comment.replace(/^/gm, "        "));
          continue;
        }
        if (step.comment !== undefined) {
          const failure = github.createComment(issue.number, step.comment);
          if (failure !== undefined) {
            // The comment may be there although the answer was lost.
            const wrote = github
              .comments(issue.number)
              .some((comment) => comment.login === receiptAuthor && comment.body === step.comment);
            if (!wrote) throw new Unavailable(`commenting failed: ${failure}`);
          }
        }
        if (step.close === true) {
          const failure = github.closeIssue(issue.number);
          if (failure !== undefined && github.issue(issue.number)?.state !== "closed")
            throw new Unavailable(`closing failed: ${failure}`);
        }
      } catch (error) {
        if (!(error instanceof Unavailable)) throw error;
        console.log(`fail  ${name} ${error.message}`);
        unfinished.push(name);
      }
    }
    if (unfinished.length > 0)
      throw new PartialFailure(
        `${unfinished.join(", ")} ${unfinished.length === 1 ? "is" : "are"} unfinished. The release itself is not affected; run the Release issues workflow again for ${version}.`,
      );
  });
}
