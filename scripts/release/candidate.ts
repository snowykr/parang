import { changelogSection, hasEntries, packageVersion, packageWithVersion, releaseChangelog } from "./changelog.js";
import { Refusal } from "./errors.js";
import type { Git, RemoteRefs } from "./git.js";
import type { GitHub } from "./github.js";
import {
  type Manifest,
  manifestPath,
  parseManifest,
  type ReviewedCommit,
  type Scope,
  semverPattern,
  serializeManifest,
} from "./manifest.js";
import { candidateMessage } from "./render.js";

/**
 * 0.5.4 was promoted before releases carried a manifest (#321). Its develop source and sync commit
 * are recorded here and checked against the repository before they are used.
 */
const unrecorded = {
  tag: "v0.5.4",
  source: "cab4fdcd8b26060c1b571c26870d0c8ede8017ef",
  sync: "4ac2398644571f5c60670c3c71f2882200c93192",
} as const;

export interface PreviousRelease {
  readonly tag: string;
  readonly version: string;
  readonly commit: string;
  readonly source: string;
}

/** The remote commits a candidate is made from. */
export interface Pins {
  readonly mainBase: string;
  readonly source: string;
  readonly previous: PreviousRelease;
}

export function branchName(version: string): string {
  return `release/${version}`;
}

function latestStable(refs: RemoteRefs): { tag: string; version: string; commit: string } {
  let latest: { tag: string; version: string; commit: string } | undefined;
  for (const [tag, { commit }] of refs.tags) {
    const version = tag.slice(1);
    if (!semverPattern.test(version)) continue;
    if (latest === undefined || Bun.semver.order(version, latest.version) > 0) latest = { tag, version, commit };
  }
  if (latest === undefined) throw new Refusal("origin has no stable release tag to continue from");
  return latest;
}

function previousSource(git: Git, tag: string, version: string, commit: string): string {
  const recorded = git.file(commit, manifestPath(version));
  if (recorded !== undefined) return parseManifest(recorded, version).source;
  if (tag !== unrecorded.tag)
    throw new Refusal(`${tag} has no ${manifestPath(version)}; its develop source is unknown`);
  const { source, sync } = unrecorded;
  if (!git.hasCommit(source) || git.tree(source) !== git.tree(commit))
    throw new Refusal(`The recorded develop source of ${tag} (${source}) does not have the tree of ${tag}`);
  if (git.parents(sync).join(" ") !== `${source} ${commit}`)
    throw new Refusal(`${sync} is not the sync of ${tag} into develop`);
  return source;
}

/** Pins main, develop and the previous release, and refuses when main or its sync is not where a release starts. */
export function pinRelease(git: Git, refs: RemoteRefs, version: string): Pins {
  if (refs.tags.has(`v${version}`)) throw new Refusal(`Tag v${version} already exists on origin`);
  const mainBase = refs.heads.get("main");
  const source = refs.heads.get("develop");
  if (mainBase === undefined || source === undefined) throw new Refusal("origin needs both main and develop");
  const latest = latestStable(refs);
  if (Bun.semver.order(version, latest.version) <= 0)
    throw new Refusal(`${version} is not newer than the latest release tag ${latest.tag}`);
  git.fetch(["refs/heads/main", "refs/heads/develop"], [mainBase, source]);
  if (latest.commit !== mainBase)
    throw new Refusal(
      `origin/main (${mainBase.slice(0, 8)}) is not the released ${latest.tag} (${latest.commit.slice(0, 8)}); publish or integrate main's own changes first`,
    );
  if (!git.isAncestor(mainBase, source))
    throw new Refusal(`develop does not contain ${latest.tag}; run backmerge ${latest.version} first`);
  const boundary = previousSource(git, latest.tag, latest.version, latest.commit);
  if (!git.isAncestor(boundary, source))
    throw new Refusal(`develop does not contain ${boundary.slice(0, 8)}, the develop source of ${latest.tag}`);
  return { mainBase, source, previous: { ...latest, source: boundary } };
}

export interface RangeCommit {
  readonly commit: string;
  readonly subject: string;
  readonly message: string;
  readonly revert: boolean;
}

/** By its title, git's own sentence or the one of GitHub's Revert button, however the lines are wrapped. */
export function isRevert(message: string): boolean {
  return /^revert\b/i.test(message) || /\breverts\s+(commit\s+[0-9a-f]{7,}|([\w.-]+\/[\w.-]+)?#\d+)/i.test(message);
}

/** The numbers a message refers to in this repository, in every form that GitHub links. */
export function referencedNumbers(message: string, repository: string): Set<number> {
  const forms =
    /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(?:issues|pull)\/(\d+)|([\w.-]+\/[\w.-]+)#(\d+)\b|(?<![\w&])(?:#|GH-)(\d+)\b/gi;
  const numbers = new Set<number>();
  for (const [, linked, linkedNumber, qualifier, qualifiedNumber, bare] of message.matchAll(forms)) {
    const named = linked ?? qualifier;
    if (named === undefined || named.toLowerCase() === repository.toLowerCase())
      numbers.add(Number(linkedNumber ?? qualifiedNumber ?? bare));
  }
  return numbers;
}

/**
 * Whether a merge changed only what a release sync changes: the released version, the released
 * manifest, and the changelog, whose text ships nowhere but in the notes written for a release.
 */
function changesOnlyReleaseMetadata(git: Git, commit: string, first: string, merged: readonly string[]): boolean {
  return git.changedPaths(first, commit).every((path) => {
    if (path === "CHANGELOG.md") return true;
    const content = git.file(commit, path);
    if (/^releases\/.+\.json$/.test(path)) return merged.some((parent) => git.file(parent, path) === content);
    if (path !== "package.json") return false;
    const before = git.file(first, path)!;
    return merged.some((parent) => packageWithVersion(before, packageVersion(git.file(parent, path)!)) === content);
  });
}

/** develop's own commits since the previous release's source, without syncs of main. */
export function developRange(
  git: Git,
  pins: { readonly mainBase: string; readonly source: string; readonly previousSource: string },
): RangeCommit[] {
  const commits = git
    .text(["rev-list", "--first-parent", "--reverse", `${pins.previousSource}..${pins.source}`])
    .split("\n")
    .filter(Boolean);
  return commits
    .filter((commit) => {
      const [first, ...merged] = git.parents(commit);
      if (merged.length === 0) return true;
      // A sync brings in only main's commits and changes only release metadata. Any other merge,
      // also one that carries an edit of its own, is reviewed like a direct commit.
      return (
        git.text(["rev-list", "--no-merges", ...merged, `^${first}`, `^${pins.mainBase}`]) !== "" ||
        !changesOnlyReleaseMetadata(git, commit, first!, merged)
      );
    })
    .map((commit) => {
      const message = git.message(commit);
      const subject = message.split("\n", 1)[0]!;
      return { commit, subject, message, revert: isRevert(message) };
    });
}

export interface Inventory {
  readonly pullRequests: { readonly number: number; readonly title: string; readonly commit: string }[];
  /** Direct commits, reverts and commits without exactly one merged pull request. */
  readonly needsReview: { readonly commit: string; readonly subject: string; readonly why: string }[];
  readonly mentions: { readonly number: number; readonly title: string; readonly pullRequests: number[] }[];
}

/** What the range contains, for the operator to classify. */
export function inventory(github: GitHub, range: readonly RangeCommit[]): Inventory {
  const pullRequests: Inventory["pullRequests"] = [];
  const needsReview: Inventory["needsReview"] = [];
  const mentioned = new Map<number, Set<number>>();
  for (const { commit, subject, message, revert } of range) {
    // Not by base branch: an upper layer of a stack keeps the layer below it as its base.
    const merged = github.pullRequestsOfCommit(commit).filter((pull) => pull.merged && pull.mergeCommit === commit);
    const pull = merged.length === 1 ? merged[0]! : undefined;
    if (pull === undefined)
      needsReview.push({
        commit,
        subject,
        why: merged.length === 0 ? "no pull request merged as this commit" : "more than one pull request",
      });
    else {
      pullRequests.push({ number: pull.number, title: pull.title, commit });
      if (revert) needsReview.push({ commit, subject, why: "revert" });
    }
    // The squash message is written when merging and may say less, or more, than the pull request.
    const text = pull === undefined ? message : `${message}\n${pull.title}\n${pull.body}`;
    for (const number of referencedNumbers(text, github.repository)) {
      if (number === pull?.number) continue;
      const from = mentioned.get(number) ?? new Set();
      if (pull !== undefined) from.add(pull.number);
      mentioned.set(number, from);
    }
  }
  const mentions: Inventory["mentions"] = [];
  for (const [number, from] of [...mentioned].sort(([left], [right]) => left - right)) {
    const issue = github.issue(number);
    if (issue !== undefined && !issue.isPullRequest)
      mentions.push({ number, title: issue.title, pullRequests: [...from].sort((left, right) => left - right) });
  }
  return { pullRequests, needsReview, mentions };
}

/** Joins the inventory with the operator's decisions; refuses while anything is undecided. */
export function buildManifest(
  github: GitHub,
  input: {
    readonly version: string;
    readonly date: string;
    readonly pins: Pins;
    readonly found: Inventory;
    readonly scope: Scope;
  },
): Manifest {
  const { version, date, pins, found, scope } = input;
  const decided = new Set([...scope.resolved, ...scope.related].map((issue) => issue.number));
  const undecided = found.mentions.filter((issue) => !decided.has(issue.number));
  if (undecided.length > 0)
    throw new Refusal(
      `The scope does not say whether these issues are resolved or related: ${undecided.map((issue) => `#${issue.number}`).join(", ")}`,
    );
  const notes = new Map(scope.reviewedCommits.map((entry) => [entry.commit, entry.note]));
  const reviewedCommits: ReviewedCommit[] = found.needsReview.map(({ commit, subject, why }) => {
    const note = notes.get(commit);
    if (note === undefined)
      throw new Refusal(`The scope has no reviewedCommits entry for ${commit} "${subject}" (${why})`);
    notes.delete(commit);
    return { commit, subject, note };
  });
  if (notes.size > 0)
    throw new Refusal(`reviewedCommits names commits that need no review: ${[...notes.keys()].join(", ")}`);
  const included = new Set(found.pullRequests.map((pull) => pull.number));
  const issueOf = (number: number) => {
    const issue = github.issue(number);
    if (issue === undefined) throw new Refusal(`#${number} does not exist in ${github.repository}`);
    if (issue.isPullRequest) throw new Refusal(`#${number} is a pull request, not an issue`);
    return issue;
  };
  for (const { number } of scope.related) issueOf(number);
  const resolved = scope.resolved.map(({ number, kind, pullRequests }) => {
    const issue = issueOf(number);
    const via = pullRequests ?? found.mentions.find((mention) => mention.number === number)?.pullRequests ?? [];
    const outside = via.find((pull) => !included.has(pull));
    if (outside !== undefined) throw new Refusal(`#${number} names #${outside}, which is not in this release`);
    if (via.length === 0)
      throw new Refusal(`No included pull request mentions #${number}; name the ones that resolve it in pullRequests`);
    return { number, title: issue.title, kind, pullRequests: via };
  });
  return {
    schema: 1,
    repository: github.repository,
    version,
    date,
    previous: { tag: pins.previous.tag, commit: pins.previous.commit, source: pins.previous.source },
    mainBase: pins.mainBase,
    source: pins.source,
    pullRequests: found.pullRequests,
    reviewedCommits,
    issues: { resolved, related: scope.related },
    compatibility: scope.compatibility,
  };
}

/** The tree a release of `manifest` with these notes must have: its develop source plus release metadata. */
export function releaseTree(git: Git, manifest: Manifest, notes: string): string {
  const { source, version, date } = manifest;
  const packageText = git.file(source, "package.json");
  const changelog = git.file(source, "CHANGELOG.md");
  if (packageText === undefined || changelog === undefined)
    throw new Refusal(`${source} has no package.json or CHANGELOG.md`);
  const previous = manifest.previous.tag.slice(1);
  if (packageVersion(packageText) !== previous)
    throw new Refusal(`develop's package.json says ${packageVersion(packageText)}, not the released ${previous}`);
  if (git.file(source, manifestPath(version)) !== undefined)
    throw new Refusal(`develop already has ${manifestPath(version)}`);
  if (!hasEntries(notes)) throw new Refusal(`The release notes of ${version} are empty`);
  return git.treeWith(
    source,
    new Map([
      ["package.json", packageWithVersion(packageText, version)],
      ["CHANGELOG.md", releaseChangelog(changelog, version, date, notes)],
      [manifestPath(version), serializeManifest(manifest)],
    ]),
  );
}

export interface Candidate {
  readonly commit: string;
  readonly tree: string;
  readonly manifest: Manifest;
  readonly notes: string;
}

/**
 * Reads a candidate from its commit alone and rebuilds it from the develop source it names. Anything
 * that is not that source plus reviewed release metadata, or not one commit on the previous release, is refused.
 */
export function verifyCandidate(git: Git, commit: string, version: string, develop: string): Candidate {
  const text = git.file(commit, manifestPath(version));
  if (text === undefined) throw new Refusal(`${commit} has no ${manifestPath(version)}`);
  const manifest = parseManifest(text, version);
  if (serializeManifest(manifest) !== text) throw new Refusal(`${manifestPath(version)} was edited by hand`);
  if (git.parents(commit).join(" ") !== manifest.mainBase)
    throw new Refusal(`${commit} is not one commit on top of the pinned main ${manifest.mainBase}`);
  if (manifest.previous.commit !== manifest.mainBase)
    throw new Refusal(`${manifestPath(version)} does not start from the previous release ${manifest.previous.tag}`);
  if (!git.hasCommit(manifest.source) || !git.isAncestor(manifest.source, develop))
    throw new Refusal(`develop does not contain ${manifest.source}, the source ${version} names`);
  const boundary = previousSource(git, manifest.previous.tag, manifest.previous.tag.slice(1), manifest.mainBase);
  if (manifest.previous.source !== boundary)
    throw new Refusal(`${manifest.previous.tag} was made from ${boundary}, not ${manifest.previous.source}`);
  if (!git.isAncestor(boundary, manifest.source) || !git.isAncestor(manifest.mainBase, manifest.source))
    throw new Refusal(`${manifest.source} does not contain ${manifest.previous.tag} and its develop source`);
  const notes = changelogSection(git.file(commit, "CHANGELOG.md") ?? "", version);
  if (notes === undefined) throw new Refusal(`CHANGELOG.md of ${commit} has no [${version}] section`);
  const tree = git.tree(commit);
  if (releaseTree(git, manifest, notes) !== tree)
    throw new Refusal(`${commit} is not develop ${manifest.source} plus the release metadata of ${version}`);
  const range = developRange(git, { ...manifest, previousSource: manifest.previous.source });
  const listed = new Set([...manifest.pullRequests, ...manifest.reviewedCommits].map((entry) => entry.commit));
  const missing = range.filter(({ commit: sha }) => !listed.delete(sha));
  if (missing.length > 0 || listed.size > 0)
    throw new Refusal(
      `${manifestPath(version)} does not list exactly the develop commits since ${manifest.previous.tag}: ${[...missing.map((entry) => entry.commit), ...listed].join(", ")}`,
    );
  return { commit, tree, manifest, notes };
}

/** Makes the one commit with main as its only parent. */
export function commitCandidate(git: Git, manifest: Manifest, notes: string): Candidate {
  const tree = releaseTree(git, manifest, notes);
  return { commit: git.commitTree(tree, [manifest.mainBase], candidateMessage(manifest)), tree, manifest, notes };
}
