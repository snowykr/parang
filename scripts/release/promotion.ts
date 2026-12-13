import { readFileSync } from "node:fs";
import {
  branchName,
  buildManifest,
  type Candidate,
  commitCandidate,
  developRange,
  type Inventory,
  inventory,
  pinRelease,
  verifyCandidate,
} from "./candidate.js";
import { changelogSection, hasEntries } from "./changelog.js";
import { PartialFailure, Refusal } from "./errors.js";
import { describeGates, type Gate, promotionGates } from "./gates.js";
import type { Git, RemoteRefs } from "./git.js";
import type { GitHub, PullRequest } from "./github.js";
import { mainComment } from "./issues.js";
import { parseScope } from "./manifest.js";
import { findPromotion } from "./promoted.js";
import { candidateMessage, promotionBody, promotionTitle, refuseClosingWords, squashMessage } from "./render.js";
import { withRepository } from "./repository.js";

export interface PrepareOptions {
  readonly version: string;
  readonly dryRun: boolean;
  readonly scope: string | undefined;
  readonly notes: string | undefined;
}

function today(): string {
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

export function readInput(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    throw new Refusal(`Cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function show(command: readonly string[]): string {
  return command.map((part) => (/^[\w./:=@+-]+$/.test(part) ? part : `'${part.replaceAll("'", "'\\''")}'`)).join(" ");
}

/** The candidate on the local or the remote release branch; both must be the same commit. */
export function existingCandidate(git: Git, refs: RemoteRefs, version: string, develop: string): Candidate | undefined {
  const branch = branchName(version);
  const local = git.localBranch(branch);
  const remote = refs.heads.get(branch);
  if (local !== undefined && remote !== undefined && local !== remote)
    throw new Refusal(`${branch} is ${local} here and ${remote} on origin; delete the wrong one`);
  if (remote !== undefined) git.fetch([`refs/heads/${branch}`], [remote]);
  const commit = remote ?? local;
  return commit === undefined ? undefined : verifyCandidate(git, commit, version, develop);
}

function scopeTemplate(found: Inventory): string {
  const template = {
    resolved: [],
    related: found.mentions.map(({ number }) => ({ number, reason: "" })),
    reviewedCommits: found.needsReview.map(({ commit }) => ({ commit, note: "" })),
    compatibility: "",
  };
  return JSON.stringify(template, null, 2);
}

function describeInventory(found: Inventory): string {
  return [
    "Included pull requests:",
    ...found.pullRequests.map((pull) => `  #${pull.number} ${pull.title}`),
    ...(found.needsReview.length === 0
      ? []
      : [
          "Commits to review one by one:",
          ...found.needsReview.map((entry) => `  ${entry.commit} ${entry.subject} (${entry.why})`),
        ]),
    "Issues mentioned (a mention does not mean resolved):",
    ...found.mentions.map(
      (issue) => `  #${issue.number} ${issue.title} (from ${issue.pullRequests.map((pull) => `#${pull}`).join(", ")})`,
    ),
  ].join("\n");
}

function preview(candidate: Candidate): string {
  return [
    `Candidate tree: ${candidate.tree}`,
    `Commit message:\n\n${candidateMessage(candidate.manifest)}`,
    `Pull request title: ${promotionTitle(candidate.manifest.version)}`,
    `Pull request body:\n\n${promotionBody(candidate)}`,
  ].join("\n\n");
}

export function requireCurrentBase({ manifest }: Candidate, mainBase: string): void {
  if (manifest.mainBase !== mainBase)
    throw new Refusal(
      `main moved to ${mainBase} after ${branchName(manifest.version)} was prepared; delete the branch and prepare again`,
    );
}

export function prepare(options: PrepareOptions): void {
  const { version, dryRun } = options;
  withRepository(dryRun, (git, github, refs) => {
    const pins = pinRelease(git, refs, version);
    const existing = existingCandidate(git, refs, version, pins.source);
    // A candidate keeps the develop commit and date it was made with: later develop work is the next release's.
    const source = existing?.manifest.source ?? pins.source;
    const date = existing?.manifest.date ?? today();
    const branch = branchName(version);
    if (existing !== undefined) requireCurrentBase(existing, pins.mainBase);
    if (existing !== undefined && options.scope === undefined && options.notes === undefined) {
      console.log(`${branch} already holds the verified candidate ${existing.commit}.\n\n${preview(existing)}`);
      return;
    }

    const found = inventory(
      github,
      developRange(git, { mainBase: pins.mainBase, source, previousSource: pins.previous.source }),
    );
    console.log(
      `Release ${version}: develop ${source} onto ${pins.previous.tag} ${pins.mainBase}, since develop ${pins.previous.source}.\n`,
    );
    console.log(describeInventory(found));
    const unreleased = changelogSection(git.file(source, "CHANGELOG.md") ?? "", "Unreleased") ?? "";
    const missing = [
      ...(options.scope === undefined
        ? [`--scope <file>: decide every issue and commit above, starting from\n${scopeTemplate(found)}`]
        : []),
      ...(options.notes === undefined && existing === undefined && !hasEntries(unreleased)
        ? ["--notes <file>: develop's [Unreleased] section is empty, so write the release notes"]
        : []),
    ];
    if (missing.length > 0) {
      const needed = `${version} still needs:\n${missing.join("\n")}`;
      if (!dryRun) throw new Refusal(needed);
      console.log(`\n${needed}`);
      return;
    }

    const scope = parseScope(readInput(options.scope!), options.scope!);
    const notes = options.notes === undefined ? (existing?.notes ?? unreleased) : readInput(options.notes);
    if (options.notes !== undefined && hasEntries(unreleased))
      console.log(`\n--notes replaces these [Unreleased] entries of develop:\n${unreleased}`);
    const manifest = buildManifest(github, { version, date, pins: { ...pins, source }, found, scope });
    const candidate = commitCandidate(git, manifest, notes);
    // The dry run's commit is not the one a later run makes, because a commit records its time.
    const text = preview(dryRun ? { ...candidate, commit: "assigned when it is prepared" } : candidate);
    if (existing !== undefined) {
      if (existing.tree !== candidate.tree)
        throw new Refusal(
          `${branch} already holds ${existing.commit} with another scope or notes; delete the branch (and its pull request) to prepare again`,
        );
      console.log(`\n${branch} already holds this candidate: ${existing.commit}.`);
      return;
    }
    verifyCandidate(git, candidate.commit, version, pins.source);
    if (dryRun) {
      console.log(`\nDry run: nothing was written. The candidate would be:\n\n${text}`);
      return;
    }
    git.text(["update-ref", `refs/heads/${branch}`, candidate.commit, "0".repeat(40)]);
    console.log(`\nPrepared ${candidate.commit} on the local branch ${branch}; nothing was pushed.\n\n${text}

Next: review and qualify exactly this commit, then
  bun scripts/release.ts promote ${version} --dry-run
  bun scripts/release.ts promote ${version}`);
  });
}

/** The promotion pull request of a candidate, or undefined before there is one. */
export function promotionPullRequest(github: GitHub, candidate: Candidate): PullRequest | undefined {
  const { version } = candidate.manifest;
  const pulls = github
    .pullRequestsFrom(branchName(version), "main")
    .filter((pull) => pull.headRepository === github.repository);
  const open = pulls.filter((pull) => pull.state === "open");
  if (open.length > 1) throw new Refusal(`${branchName(version)} has more than one open pull request`);
  if (open[0] !== undefined && open[0].headSha !== candidate.commit)
    throw new Refusal(`${open[0].url} is at ${open[0].headSha}, not at the candidate ${candidate.commit}`);
  return open[0];
}

/** The comments that gates wait for. */
export function printDisclosures(github: GitHub, pull: PullRequest, gates: readonly Gate[]): void {
  for (const { disclose } of gates)
    if (disclose !== undefined)
      console.log(
        `\nDisclose what was not verified:\n  ${show(["gh", "pr", "comment", `${pull.number}`, "--repo", github.repository, "--body", disclose])}`,
      );
}

/** Refuses a pull request whose merge would close an issue before the release. */
export function refuseEarlyClose(github: GitHub, pull: PullRequest): void {
  refuseClosingWords(`The title or body of ${pull.url}`, `${pull.title}\n${pull.body}`);
  const closes = github.closingIssues(pull.number);
  if (closes.length > 0)
    throw new Refusal(
      `Merging ${pull.url} would close ${closes.map((number) => `#${number}`).join(", ")} before the release; unlink them on the pull request`,
    );
}

function reportPromotion(github: GitHub, candidate: Candidate, pull: PullRequest): void {
  const { manifest } = candidate;
  refuseEarlyClose(github, pull);
  for (const { number, kind } of manifest.issues.resolved)
    console.log(
      `\n#${number} gets this comment after the merge, and a second one and the close after the release (issues ${manifest.version} --dry-run):\n  ${mainComment(kind, pull)}`,
    );
  const gates = promotionGates(github, pull);
  console.log(`\nGates of ${pull.url} at ${pull.headSha}:\n${describeGates(gates)}`);
  printDisclosures(github, pull, gates);
  if (gates.some((gate) => gate.state !== "verified")) {
    console.log(`\nNot ready to merge. Run this again when the gates have moved.`);
    return;
  }
  const squash = squashMessage(manifest, pull.number);
  console.log(`\nNo gate is open. This command merges nothing; after your own approval run:
  ${show([
    "gh",
    "pr",
    "merge",
    `${pull.number}`,
    "--repo",
    github.repository,
    "--squash",
    "--match-head-commit",
    candidate.commit,
    "--subject",
    squash.subject,
    "--body",
    squash.body,
  ])}`);
}

export function promote(options: {
  readonly version: string;
  readonly dryRun: boolean;
  readonly anyTree?: boolean;
}): void {
  const { version, dryRun, anyTree = false } = options;
  withRepository(
    dryRun,
    (git, github, refs) => {
      const promoted = findPromotion(git, github, refs, version);
      if (promoted !== undefined) {
        console.log(
          `${version} is already on main: ${promoted.pull.url} was merged as ${promoted.commit} with the candidate's exact tree.`,
        );
        return;
      }
      const { mainBase, source } = pinRelease(git, refs, version);
      const candidate = existingCandidate(git, refs, version, source);
      const branch = branchName(version);
      if (candidate === undefined) throw new Refusal(`There is no ${branch}; run prepare ${version} first`);
      requireCurrentBase(candidate, mainBase);
      const title = promotionTitle(version);
      const body = promotionBody(candidate);
      const pushed = refs.heads.has(branch);
      const pull = promotionPullRequest(github, candidate);
      const push = [
        "git",
        "push",
        `--force-with-lease=refs/heads/${branch}:`,
        "origin",
        `${candidate.commit}:refs/heads/${branch}`,
      ];
      if (dryRun) {
        console.log(`Dry run for the verified candidate ${candidate.commit}. Would:`);
        console.log(pushed ? `  keep ${branch} on origin` : `  ${show(push)}`);
        console.log(
          pull === undefined ? `  open a pull request to main titled "${title}":\n\n${body}` : `  keep ${pull.url}`,
        );
        if (pull !== undefined) reportPromotion(github, candidate, pull);
        return;
      }
      if (!pushed) {
        // The lease on an absent branch only ever creates it.
        const result = git.try(push.slice(1));
        if (result.code !== 0 && git.remoteRefs().heads.get(branch) !== candidate.commit)
          throw new PartialFailure(
            `Pushing ${branch} failed and origin does not hold the candidate: ${result.stderr.trim()}\nRun promote ${version} again.`,
          );
        console.log(`Pushed ${candidate.commit} to ${branch}.`);
      }
      const opened = pull ?? github.createPullRequest({ head: branch, base: "main", title, body });
      if (opened.headSha !== candidate.commit)
        throw new PartialFailure(`${opened.url} is at ${opened.headSha}, not at the candidate ${candidate.commit}`);
      console.log(pull === undefined ? `Opened ${opened.url}.` : `${opened.url} is open.`);
      if (pull !== undefined && (pull.title !== title || pull.body.replaceAll("\r\n", "\n") !== body))
        console.log("Its title or body was edited. Only the manifest in the candidate counts for the release.");
      try {
        reportPromotion(github, candidate, opened);
      } catch (error) {
        if (pull === undefined && error instanceof Refusal)
          throw new PartialFailure(`${opened.url} is open, but ${error.message}`);
        throw error;
      }
    },
    { anyTree },
  );
}
