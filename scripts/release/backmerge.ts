import type { Candidate } from "./candidate.js";
import {
  changelogSection,
  droppedLines,
  hasReleaseDate,
  packageVersion,
  packageWithVersion,
  repeatedEntries,
  sameChangelog,
  syncChangelog,
} from "./changelog.js";
import { PartialFailure, Refusal } from "./errors.js";
import { ciGates, describeGates, type Gate, gitGuardianGate, parangGate } from "./gates.js";
import type { Git, RemoteRefs } from "./git.js";
import type { GitHub, PullRequest } from "./github.js";
import { releaseOf } from "./issues.js";
import { manifestPath, taggedVersion } from "./manifest.js";
import { findPromotion, type Promotion } from "./promoted.js";
import { printDisclosures } from "./promotion.js";
import { withRepository } from "./repository.js";

export function backmergeBranch(version: string): string {
  return `backmerge/${version}`;
}

function read(git: Git, commit: string, path: string): string {
  const text = git.file(commit, path);
  if (text === undefined) throw new Refusal(`${commit} has no ${path}`);
  return text;
}

function syncedChangelog(git: Git, develop: string, promotion: Promotion): string {
  const { manifest, notes } = promotion.candidate;
  return syncChangelog({
    develop: read(git, develop, "CHANGELOG.md"),
    source: read(git, manifest.source, "CHANGELOG.md"),
    version: manifest.version,
    date: manifest.date,
    notes,
  });
}

/**
 * develop with the release's own metadata and nothing else. An ordinary merge starts from the
 * previous release, conflicts with every later edit of the same lines, and moves later
 * `[Unreleased]` entries into the published section without a conflict.
 */
export function syncTree(git: Git, develop: string, promotion: Promotion): string {
  const { manifest, tree } = promotion.candidate;
  const { version, source } = manifest;
  const path = manifestPath(version);
  const packageText = read(git, develop, "package.json");
  const current = packageVersion(packageText);
  if (current !== version && current !== packageVersion(read(git, source, "package.json")))
    throw new Refusal(`develop's package.json says ${current}; decide by hand which version it should have`);
  const recorded = git.file(develop, path);
  const released = read(git, promotion.commit, path);
  if (recorded !== undefined && recorded !== released)
    throw new Refusal(`develop has another ${path} than the release`);
  const result = git.treeWith(
    develop,
    new Map([
      ["package.json", packageWithVersion(packageText, version)],
      ["CHANGELOG.md", syncedChangelog(git, develop, promotion)],
      [path, released],
    ]),
  );
  if (git.tree(develop) === git.tree(source) && result !== tree)
    throw new Refusal("develop has no later work, but the sync is not the released tree");
  return result;
}

/** Why a sync commit does not bring exactly the release into its develop base, or undefined when it does. */
function syncProblem(git: Git, sync: string, base: string, promotion: Promotion): string | undefined {
  const { manifest, notes } = promotion.candidate;
  const { version } = manifest;
  if (!git.isAncestor(promotion.commit, sync)) return `does not contain v${version}`;
  const path = manifestPath(version);
  const allowed = new Set(["package.json", "CHANGELOG.md", path]);
  const changed = git.changedPaths(base, sync).filter((entry) => !allowed.has(entry));
  if (changed.length > 0) return `changes more than the release metadata: ${changed.join(", ")}`;
  if (read(git, sync, "package.json") !== packageWithVersion(read(git, base, "package.json"), version))
    return `changes more of package.json than the version ${version}`;
  if (git.file(sync, path) !== read(git, promotion.commit, path)) return `does not have the released ${path}`;
  const changelog = read(git, sync, "CHANGELOG.md");
  if (changelogSection(changelog, version) !== notes)
    return `does not have the released CHANGELOG section of ${version}`;
  if (!hasReleaseDate(changelog, version, manifest.date))
    return `does not have the released date ${manifest.date} for ${version}`;
  let expected: string;
  try {
    expected = syncedChangelog(git, base, promotion);
  } catch (error) {
    // Only a person can resolve this one; droppedBy shows what the resolution leaves out.
    if (error instanceof Refusal) return undefined;
    throw error;
  }
  return sameChangelog(changelog, expected) ? undefined : "does not keep the rest of develop's CHANGELOG.md as it is";
}

/** A resolution by hand may leave out a reworded entry. Whether it left out more is for the reviewer to see. */
export function droppedBy(git: Git, sync: string, develop: string, promotion: Promotion): string[] {
  const [before, source, after] = [develop, promotion.candidate.manifest.source, sync].map((commit) =>
    read(git, commit, "CHANGELOG.md"),
  );
  return droppedLines(before!, source!, after!, promotion.candidate.manifest.version);
}

function printDropped(git: Git, sync: string, develop: string, promotion: Promotion): void {
  const warning = repeatWarning(git, sync, promotion);
  if (warning) console.log(warning.trim());
  const dropped = droppedBy(git, sync, develop, promotion);
  if (dropped.length > 0)
    console.log(`The resolution by hand leaves out these lines of develop's CHANGELOG.md:\n${dropped.join("\n")}\n`);
}

/** Git's own merge from the pinned source has to agree on every path except the changelog. */
function requireIndependentAgreement(git: Git, develop: string, promotion: Promotion, tree: string): void {
  const merged = git.mergeTree(promotion.candidate.manifest.source, develop, promotion.commit);
  const different = git.changedPaths(tree, merged).filter((path) => path !== "CHANGELOG.md");
  if (different.length > 0)
    throw new Refusal(`The sync differs from git's own merge in ${different.join(", ")}; resolve it by hand`);
}

function checkCompletedSync(git: Git, refs: RemoteRefs, develop: string, promotion: Promotion): string {
  const {
    manifest: { version, date },
    notes,
  } = promotion.candidate;
  // A later sync owns the package version, but does not replace historical release records.
  let superseded = false;
  for (const [tag, { commit }] of refs.tags) {
    const later = taggedVersion(tag);
    if (
      later &&
      Bun.semver.order(later, version) > 0 &&
      commit !== promotion.commit &&
      git.hasCommit(commit) &&
      git.isAncestor(promotion.commit, commit) &&
      git.isAncestor(commit, refs.heads.get("main")!) &&
      (git.isAncestor(commit, develop) ||
        (git.file(develop, manifestPath(later)) !== undefined &&
          git.file(develop, manifestPath(later)) === git.file(commit, manifestPath(later))))
    ) {
      superseded = true;
      break;
    }
  }
  const problems: string[] = [];
  if (!superseded) {
    const pkg = git.file(develop, "package.json");
    try {
      if (!pkg || packageVersion(pkg) !== version) problems.push(`set package.json's version to ${version}`);
    } catch (error) {
      if (!(error instanceof SyntaxError || error instanceof TypeError)) throw error;
      problems.push(`repair package.json and set its version to ${version}`);
    }
  }
  const path = manifestPath(version);
  if (git.file(develop, path) !== read(git, promotion.commit, path)) problems.push(`restore ${path} from v${version}`);
  const log = git.file(develop, "CHANGELOG.md") ?? "";
  if (changelogSection(log, version) !== notes || !hasReleaseDate(log, version, date))
    problems.push(`restore the [${version}] section of CHANGELOG.md from v${version}, including its date ${date}`);
  if (changelogSection(log, "Unreleased") === undefined) problems.push("restore [Unreleased] in CHANGELOG.md");
  if (problems.length) throw new Refusal(`In a pull request to develop, ${problems.join("; ")}.`);
  return superseded ? "" : repeatWarning(git, develop, promotion);
}

export function repeatWarning(git: Git, commit: string, promotion: Promotion): string {
  const {
    manifest: { version, source },
    notes,
  } = promotion.candidate;
  const matches = repeatedEntries(read(git, commit, "CHANGELOG.md"), read(git, source, "CHANGELOG.md"), notes);
  return matches.length
    ? ` Check CHANGELOG.md [Unreleased] for entries already in v${version}; remove only accidental repeats in a pull request to develop: ${matches.join("; ")}`
    : "";
}

export type Backmerge =
  | { readonly state: "complete"; readonly warning: string }
  | { readonly state: "absent" }
  /** The branch was made for an earlier develop. */
  | { readonly state: "stale"; readonly head: string }
  | { readonly state: "ready"; readonly head: string }
  /** The branch exists and is not a sync of this release; it is never touched. */
  | { readonly state: "foreign"; readonly head: string; readonly problem: string };

/** Where the sync of a release into develop stands, from origin alone. */
export function inspectBackmerge(git: Git, refs: RemoteRefs, promotion: Promotion): Backmerge {
  const develop = refs.heads.get("develop")!;
  if (git.isAncestor(promotion.commit, develop))
    return { state: "complete", warning: checkCompletedSync(git, refs, develop, promotion) };
  const branch = backmergeBranch(promotion.candidate.manifest.version);
  const head = refs.heads.get(branch);
  if (head === undefined) return { state: "absent" };
  git.fetch([`refs/heads/${branch}`], [head]);
  // An updated branch merges its earlier sync. Anything else behind the release would enter develop's
  // history without its changes, and a later merge would then leave them out.
  for (let commit = head; commit !== promotion.commit; ) {
    const [base, merged, ...more] = git.parents(commit);
    const problem =
      base === undefined || merged === undefined || more.length > 0 || !git.isAncestor(base, develop)
        ? "is not one merge on top of develop"
        : syncProblem(git, commit, base, promotion);
    if (problem !== undefined)
      return { state: "foreign", head, problem: commit === head ? problem : `merges ${commit}, which ${problem}` };
    commit = merged!;
  }
  return { state: git.parents(head)[0] === develop ? "ready" : "stale", head };
}

/** The evidence for one sync commit. Identical to the released tree, it was already tested on main. */
export function backmergeGates(
  git: Git,
  github: GitHub,
  promotion: Promotion,
  head: string,
  pull: PullRequest | undefined,
): Gate[] {
  const review = pull === undefined ? undefined : parangGate(github.owner, github.reviews(pull.number), head);
  // The operator reviews the sync by naming its commit. An open finding still has to be settled first.
  const findings = review?.state === "action_required" ? [review] : [];
  if (git.tree(head) === promotion.candidate.tree)
    return [
      ...ciGates(github, promotion.commit, "push", "main").map((gate) => ({
        ...gate,
        name: `${gate.name} (same tree on main)`,
      })),
      ...findings,
    ];
  const branch = backmergeBranch(promotion.candidate.manifest.version);
  return [...ciGates(github, head, "pull_request", branch), gitGuardianGate(github, head, pull?.number), ...findings];
}

export function backmergePullRequest(github: GitHub, version: string): PullRequest | undefined {
  return github
    .pullRequestsFrom(backmergeBranch(version), "develop")
    .find((pull) => pull.state === "open" && pull.headRepository === github.repository);
}

function pullRequestBody(candidate: Candidate, commit: string): string {
  const { manifest } = candidate;
  const { version } = manifest;
  return `Bring the published \`v${version}\` (\`${commit}\`) into \`develop\`. Relative to \`develop\` this changes only the version in \`package.json\`, the \`${version}\` section of \`CHANGELOG.md\` and \`${manifestPath(version)}\`.

**Do not merge this with the button.** A squash merge copies the files and loses the ancestry that the next release needs. Once CI has passed, the reviewed commit itself is pushed to \`develop\`:

\`\`\`sh
bun scripts/release.ts backmerge ${version} --apply <head commit>
\`\`\`

That push closes this pull request as merged. If \`develop\` moved in the meantime, \`bun scripts/release.ts backmerge ${version}\` updates this branch, and the new commit needs its own CI run.`;
}

export interface BackmergeOptions {
  readonly version: string;
  readonly dryRun: boolean;
  /** The reviewed sync commit to fast-forward develop to. */
  readonly apply: string | undefined;
}

export function backmerge(options: BackmergeOptions): void {
  const { version, dryRun } = options;
  withRepository(
    dryRun,
    (git, github, refs) => {
      const promotion = findPromotion(git, github, refs, version);
      if (promotion === undefined) throw new Refusal(`No promotion of ${version} was merged to main`);
      if (releaseOf(github, refs, promotion) === undefined)
        throw new Refusal(`${version} is not published yet; only a published release is synced`);
      const found = inspectBackmerge(git, refs, promotion);
      if (found.state === "complete") {
        console.log(`develop already contains v${version} (${promotion.commit}); nothing to do.${found.warning}`);
        return;
      }
      if (found.state === "foreign")
        throw new Refusal(
          `${backmergeBranch(version)} on origin (${found.head}) ${found.problem}; it is left as it is`,
        );
      if (options.apply === undefined) proposeSync(git, github, refs, promotion, found, dryRun);
      else applySync(git, github, refs, promotion, found, options.apply, dryRun);
    },
    { anyTree: true },
  );
}

type Open = Extract<Backmerge, { state: "absent" | "stale" | "ready" }>;

function proposeSync(
  git: Git,
  github: GitHub,
  refs: RemoteRefs,
  promotion: Promotion,
  found: Open,
  dryRun: boolean,
): void {
  const { version } = promotion.candidate.manifest;
  const develop = refs.heads.get("develop")!;
  const branch = backmergeBranch(version);
  const inActions = process.env.GITHUB_ACTIONS === "true";
  let pull = backmergePullRequest(github, version);
  if (found.state === "stale" && pull !== undefined && inActions) {
    // GitHub holds the CI run of a pull request that the Actions token updated until somebody approves it.
    console.log(`develop moved after ${found.head} was made. Run backmerge ${version} with your own login.`);
    return;
  }
  let head: string;
  if (found.state === "ready") {
    head = found.head;
    console.log(`${branch} holds the sync ${head} for the current develop ${develop}.`);
    printDropped(git, head, develop, promotion);
  } else {
    const tree = syncTree(git, develop, promotion);
    requireIndependentAgreement(git, develop, promotion, tree);
    // An update descends from the branch it replaces, so neither push is ever forced.
    const second = found.state === "stale" ? found.head : promotion.commit;
    head = git.commitTree(tree, [develop, second], `chore: sync main after ${version}`);
    const problem = syncProblem(git, head, develop, promotion);
    if (problem !== undefined) throw new Refusal(`The sync ${problem}`);
    const warning = repeatWarning(git, head, promotion);
    if (warning) console.log(warning.trim());
    console.log(
      `Sync of v${version} into develop ${develop}${found.state === "stale" ? `, updating ${found.head}` : ""}:\n${git.text(["diff", "--stat", develop, head])}\nTree: ${tree}${tree === promotion.candidate.tree ? " (the released tree)" : ""}`,
    );
    if (dryRun) {
      console.log(`Dry run: would push it to ${branch} and open a pull request to develop for review and CI.`);
      return;
    }
    const pushed = git.try(["push", "origin", `${head}:refs/heads/${branch}`]);
    if (pushed.code !== 0) {
      // Another run may have pushed an equally good sync; its commit is the one to review then.
      const now = inspectBackmerge(git, git.remoteRefs(), promotion);
      if (now.state !== "ready")
        throw new PartialFailure(`Pushing ${branch} failed: ${pushed.stderr.trim()}\nRun backmerge ${version} again.`);
      head = now.head;
    }
    console.log(`${branch} is at ${head}.`);
  }

  if (pull === undefined && dryRun) console.log("Dry run: would open a pull request to develop for review and CI.");
  // A pull request opened with the Actions token would start no CI run.
  else if (pull === undefined && inActions)
    console.log(`Run backmerge ${version} with your own login to open its pull request.`);
  else if (pull === undefined)
    pull = github.createPullRequest({
      head: branch,
      base: "develop",
      title: `chore: sync main after ${version} (do not squash)`,
      body: pullRequestBody(promotion.candidate, promotion.commit),
    });
  if (pull !== undefined) console.log(`Review: ${pull.url}`);
  const gates = backmergeGates(git, github, promotion, head, pull);
  console.log(`\n${describeGates(gates)}`);
  if (pull !== undefined) printDisclosures(github, pull, gates);
  console.log(`
After reviewing the diff, and once these hold, move develop to exactly this commit:
  bun scripts/release.ts backmerge ${version} --apply ${head}`);
}

function applySync(
  git: Git,
  github: GitHub,
  refs: RemoteRefs,
  promotion: Promotion,
  found: Open,
  approved: string,
  dryRun: boolean,
): void {
  const { version } = promotion.candidate.manifest;
  const develop = refs.heads.get("develop")!;
  const again = `run backmerge ${version} and review the new commit`;
  if (found.state === "absent") throw new Refusal(`There is no ${backmergeBranch(version)} on origin; ${again}`);
  if (found.head !== approved)
    throw new Refusal(`${backmergeBranch(version)} is at ${found.head}, not at the approved ${approved}; ${again}`);
  if (found.state === "stale") throw new Refusal(`develop moved to ${develop} after ${approved} was made; ${again}`);
  printDropped(git, approved, develop, promotion);
  const gates = backmergeGates(git, github, promotion, approved, backmergePullRequest(github, version));
  console.log(describeGates(gates));
  const open = gates.filter((gate) => gate.state !== "verified");
  if (open.length > 0)
    throw new Refusal(
      `${approved} cannot be applied yet: ${open.map((gate) => `${gate.name} ${gate.state}`).join(", ")}`,
    );
  if (dryRun) {
    console.log(`Dry run: would fast-forward develop from ${develop} to ${approved}.`);
    return;
  }
  const pushed = git.try(["push", "origin", `${approved}:refs/heads/develop`]);
  const now = git.remoteRefs().heads.get("develop");
  if (now === undefined) throw new PartialFailure("origin has no develop after the push");
  git.fetch(["refs/heads/develop"], [now]);
  // develop may already have moved on from the commit; what counts is what it contains.
  if (!git.isAncestor(approved, now)) {
    const reason = pushed.stderr.trim();
    if (/GH0\d\d|protected branch|repository rule|declined/i.test(reason))
      throw new Refusal(
        `The rules of develop do not allow this push, and they are not worked around: ${reason}\nThe release stays published; change the rule or the procedure deliberately.`,
      );
    throw new Refusal(`develop was not moved (it is at ${now}); ${again}: ${reason}`);
  }
  for (const [name, commit] of [
    ["the previous develop", develop],
    [`v${version}`, promotion.commit],
  ] as const)
    if (!git.isAncestor(commit, now)) throw new PartialFailure(`develop ${now} does not contain ${name} ${commit}`);
  console.log(`develop is at ${now} and contains the previous develop ${develop} and v${version} ${promotion.commit}.`);
}
