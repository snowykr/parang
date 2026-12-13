import { PartialFailure, Refusal, Unavailable } from "./errors.js";
import { ciGates, describeGates, type Gate, promotionGates } from "./gates.js";
import type { Git, RemoteRefs } from "./git.js";
import type { GitHub, GitHubRelease } from "./github.js";
import { semverPattern } from "./manifest.js";
import { findPromotion, type Promotion } from "./promoted.js";
import { withRepository } from "./repository.js";

/**
 * Links a published release to what was reviewed. It is written with the release in one request, so
 * the release ID and this record always exist together.
 */
export interface ReleaseRecord {
  readonly version: string;
  readonly promotion: number;
  readonly source: string;
  readonly candidate: string;
  readonly commit: string;
  readonly tree: string;
}

function recordOf(promotion: Promotion): ReleaseRecord {
  const { pull, candidate, commit } = promotion;
  return {
    version: candidate.manifest.version,
    promotion: pull.number,
    source: candidate.manifest.source,
    candidate: candidate.commit,
    commit,
    tree: candidate.tree,
  };
}

function recordMarker(record: ReleaseRecord): string {
  return `<!-- parang:release.v1 ${JSON.stringify(record)} -->`;
}

function tagName(version: string): string {
  return `v${version}`;
}

function tagMessage(promotion: Promotion): string {
  const record = recordOf(promotion);
  return [
    `parang ${tagName(record.version)}`,
    "",
    `Promotion: ${promotion.pull.url}`,
    `Candidate: ${record.candidate}`,
    `Develop source: ${record.source}`,
    `Tree: ${record.tree}`,
  ].join("\n");
}

/** Everything that must hold before a version is published: the promotion's gates and main's own CI. */
export function publicationGates(github: GitHub, promotion: Promotion): Gate[] {
  return [
    ...promotionGates(github, promotion.pull),
    ...ciGates(github, promotion.commit, "push", "main").map((gate) => ({ ...gate, name: `main ${gate.name}` })),
  ];
}

function requirePublishable(git: Git, github: GitHub, refs: RemoteRefs, version: string): Promotion {
  const promotion = findPromotion(git, github, refs, version);
  if (promotion === undefined)
    throw new Refusal(`No promotion of ${version} was merged to main; run promote ${version}`);
  const gates = publicationGates(github, promotion);
  console.log(
    `${version}: ${promotion.pull.url} is ${promotion.commit} on main, with the approved tree ${promotion.candidate.tree}.\n${describeGates(gates)}\n`,
  );
  const open = gates.filter((gate) => gate.state !== "verified");
  if (open.length > 0)
    throw new Refusal(
      `${version} cannot be published yet: ${open.map((gate) => `${gate.name} ${gate.state}`).join(", ")}`,
    );
  return promotion;
}

/** True when the tag is there for this commit; refuses a tag that is anything else. */
export function tagIsPublished(refs: RemoteRefs, version: string, commit: string): boolean {
  const tag = refs.tags.get(tagName(version));
  if (tag === undefined) return false;
  if (tag.commit !== commit)
    throw new Refusal(`${tagName(version)} is at ${tag.commit}, not at the promoted ${commit}; it is never moved`);
  if (tag.object === tag.commit) throw new Refusal(`${tagName(version)} is not an annotated tag; it is never replaced`);
  return true;
}

/** A commit without its tag can only get one while it is main's tip. */
export function requireMainTip(refs: RemoteRefs, version: string, commit: string): void {
  if (refs.heads.get("main") !== commit)
    throw new Refusal(
      `main moved past ${commit} before ${tagName(version)} existed; a new tag is only made at main's tip`,
    );
}

/** Pushes the annotated tag. The release itself is made by the workflow that the tag starts. */
export function publish(options: { readonly version: string; readonly dryRun: boolean }): void {
  const { version, dryRun } = options;
  const tag = tagName(version);
  withRepository(dryRun, (git, github, refs) => {
    const promotion = requirePublishable(git, github, refs, version);
    const { commit } = promotion;
    const follow = `The Release workflow makes the GitHub release: https://github.com/${github.repository}/actions/workflows/release.yml
If it did not run or failed, start it again for this version: gh workflow run release.yml --repo ${github.repository} --ref main -f version=${version} -f dry_run=false`;
    if (tagIsPublished(refs, version, commit)) {
      console.log(`${tag} is already on origin at ${commit}; nothing to push.\n${follow}`);
      return;
    }
    requireMainTip(refs, version, commit);
    const newer = [...refs.tags.keys()].find(
      (name) => semverPattern.test(name.slice(1)) && Bun.semver.order(name.slice(1), version) > 0,
    );
    if (newer !== undefined) throw new Refusal(`${version} is not newer than the existing tag ${newer}`);
    const message = tagMessage(promotion);
    if (dryRun) {
      console.log(`Dry run: would push the annotated tag ${tag} at ${commit}:\n\n${message}\n\n${follow}`);
      return;
    }
    const object = git.text(["mktag"], {
      input: `object ${commit}\ntype commit\ntag ${tag}\ntagger ${git.text(["var", "GIT_COMMITTER_IDENT"])}\n\n${message}\n`,
    });
    // Checking the gates took a while. With main still at the commit this sends only the tag, and
    // with main elsewhere it sends nothing.
    const pushed = git.try([
      "push",
      "--atomic",
      `--force-with-lease=refs/heads/main:${commit}`,
      "origin",
      `${object}:refs/tags/${tag}`,
      `${commit}:refs/heads/main`,
    ]);
    if (pushed.code !== 0) {
      // The push may have arrived although its answer did not.
      const now = git.remoteRefs();
      if (!tagIsPublished(now, version, commit)) {
        requireMainTip(now, version, commit);
        throw new PartialFailure(
          `Pushing ${tag} failed and origin does not have it: ${pushed.stderr.trim()}\nRun publish ${version} again.`,
        );
      }
    }
    console.log(`Pushed ${tag} at ${commit}.\n${follow}`);
  });
}

/** Why a release of this version's tag is not the one the promotion makes, or undefined when it is. */
export function releaseProblem(release: GitHubRelease, promotion: Promotion): string | undefined {
  if (release.draft) return "is a draft";
  if (release.prerelease) return "is a prerelease";
  if (!release.body.includes(recordMarker(recordOf(promotion)))) return "does not record this promotion";
  return undefined;
}

/** The published release of a promotion; undefined when there is none, refused when another one is in its place. */
export function findRelease(github: GitHub, promotion: Promotion): GitHubRelease | undefined {
  const tag = tagName(promotion.candidate.manifest.version);
  const found = github.releases().filter((release) => release.tag === tag);
  if (found.length > 1) throw new Refusal(`${tag} has ${found.length} GitHub releases`);
  const [release] = found;
  if (release === undefined) return undefined;
  const problem = releaseProblem(release, promotion);
  if (problem !== undefined)
    throw new Refusal(`The existing GitHub release ${release.url} ${problem}; resolve it by hand`);
  return release;
}

function isLatest(github: GitHub, version: string): boolean {
  return github
    .releases()
    .filter((release) => !release.draft && !release.prerelease && semverPattern.test(release.tag.slice(1)))
    .every((release) => Bun.semver.order(release.tag.slice(1), version) <= 0);
}

/** Reads the public release back the way `parang update` finds it. */
function readBack(github: GitHub, promotion: Promotion, latest: boolean): GitHubRelease {
  const { version } = promotion.candidate.manifest;
  for (let attempt = 1; ; attempt += 1) {
    const release = github.releaseByTag(tagName(version));
    const problem = release === undefined ? "is not public yet" : releaseProblem(release, promotion);
    const asLatest = problem === undefined && (!latest || github.latestRelease()?.id === release!.id);
    if (asLatest) return release!;
    if (attempt === 5)
      throw new Unavailable(`The GitHub release of ${tagName(version)} ${problem ?? "is not the latest yet"}`);
    Bun.sleepSync(attempt * 1_000);
  }
}

/** One identity does it, so a second publisher or an unrecognized receipt cannot appear. */
export function requireWorkflow(action: string): void {
  if (process.env.GITHUB_ACTIONS !== "true")
    throw new Refusal(`Only the Release workflow ${action}; use --dry-run here`);
}

/** Makes the GitHub release of a pushed tag. Only the Release workflow does this; a dry run works anywhere. */
export function publishRelease(options: { readonly version: string; readonly dryRun: boolean }): void {
  const { version, dryRun } = options;
  const tag = tagName(version);
  if (!dryRun) requireWorkflow("publishes the GitHub release");
  withRepository(dryRun, (git, github, refs) => {
    const promotion = requirePublishable(git, github, refs, version);
    if (!tagIsPublished(refs, version, promotion.commit)) {
      if (!dryRun) throw new Refusal(`${tag} is not on origin; run publish ${version} first`);
      console.log(`${tag} is not on origin yet.`);
    }
    const existing = findRelease(github, promotion);
    if (existing !== undefined) {
      console.log(`${tag} is already published as release ${existing.id}: ${existing.url}`);
      return;
    }
    const latest = isLatest(github, version);
    const body = `${promotion.candidate.notes}\n\n${recordMarker(recordOf(promotion))}`;
    if (dryRun) {
      console.log(
        `Dry run: would publish the GitHub release "parang ${tag}"${latest ? " as the latest" : ", not as the latest"}:\n\n${body}`,
      );
      return;
    }
    const failure = github.createRelease({ tag, title: `parang ${tag}`, body, latest });
    // Without an answer the release may exist; look before anyone tries again.
    if (failure !== undefined && findRelease(github, promotion) === undefined)
      throw new PartialFailure(
        `${tag} is on origin but its GitHub release was not created: ${failure}\nRun this job again.`,
      );
    const release = readBack(github, promotion, latest);
    console.log(`Published ${tag} as release ${release.id}: ${release.url}`);
  });
}
