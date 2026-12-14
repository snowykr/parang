import { branchName, type Candidate, verifyCandidate } from "./candidate.js";
import { Refusal } from "./errors.js";
import type { Git, RemoteRefs } from "./git.js";
import type { GitHub, PullRequest } from "./github.js";

/** A release candidate that was merged to main. */
export interface Promotion {
  readonly pull: PullRequest;
  readonly candidate: Candidate;
  /** The squash commit on main: the commit that is released. */
  readonly commit: string;
}

/**
 * The merged promotion of a version, from GitHub alone: the pull request keeps its head after the
 * release branch is deleted. Undefined while nothing was merged; refused when main's commit is not
 * the approved candidate.
 */
export function findPromotion(git: Git, github: GitHub, refs: RemoteRefs, version: string): Promotion | undefined {
  const merged = github
    .pullRequestsFrom(branchName(version), "main")
    .filter((pull) => pull.merged && (pull.headRepository ?? github.repository) === github.repository);
  if (merged.length === 0) return undefined;
  if (merged.length > 1) throw new Refusal(`${branchName(version)} was merged to main more than once`);
  const pull = merged[0]!;
  const commit = pull.mergeCommit;
  const main = refs.heads.get("main");
  const develop = refs.heads.get("develop");
  if (commit === undefined || main === undefined || develop === undefined)
    throw new Refusal(`${pull.url} has no merge commit, or origin has no main and develop`);
  git.fetch(
    ["refs/heads/main", "refs/heads/develop", `refs/pull/${pull.number}/head`],
    [main, develop, commit, pull.headSha],
  );
  const candidate = verifyCandidate(git, pull.headSha, version, develop);
  if (!git.isAncestor(commit, main)) throw new Refusal(`${commit}, the merge of ${pull.url}, is not on main`);
  if (git.parents(commit).join(" ") !== candidate.manifest.mainBase)
    throw new Refusal(`${commit} is not one commit on top of the pinned main ${candidate.manifest.mainBase}`);
  if (git.tree(commit) !== candidate.tree)
    throw new Refusal(`${commit} on main does not have the tree of the approved candidate ${candidate.commit}`);
  return { pull, candidate, commit };
}
