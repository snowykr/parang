import { Refusal } from "./errors.js";
import { type Manifest, manifestPath } from "./manifest.js";

const reference = String.raw`(?:(?:[\w.-]+\/[\w.-]+)?#\d+|GH-\d+|https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/issues\/\d+)`;
const closing = new RegExp(String.raw`\b(close[sd]?|fix(?:e[sd])?|resolve[sd]?)(:?\s+)(${reference})`, "gi");

/** main is the default branch: GitHub closes an issue named after one of these words as soon as the merge lands. */
export function refuseClosingWords(name: string, text: string): void {
  const found = [...text.matchAll(closing)].map((match) => `"${match[0]}"`);
  if (found.length > 0)
    throw new Refusal(
      `${name} would make GitHub close issues before the release: ${found.join(", ")}; use "Refs #123"`,
    );
}

/** Pull request titles are quoted as they are, except that they must not close issues. */
function quoteTitle(title: string): string {
  return title.replace(closing, (_, word: string, gap: string, target: string) => `${word}${gap}\`${target}\``);
}

function numbers(items: readonly { readonly number: number }[]): string {
  return items.map((item) => `#${item.number}`).join(", ");
}

export function promotionTitle(version: string): string {
  return `Release ${version}`;
}

function summary(manifest: Manifest): string {
  const { resolved } = manifest.issues;
  return [
    `Promote develop ${manifest.source} onto ${manifest.previous.tag} (${manifest.mainBase}).`,
    "",
    ...(manifest.pullRequests.length > 0 ? [`Includes ${numbers(manifest.pullRequests)}.`] : []),
    ...(resolved.length > 0 ? [`Refs ${numbers(resolved)}.`] : []),
    `Scope: ${manifestPath(manifest.version)}`,
  ].join("\n");
}

/** The message of the candidate commit, and with the pull request number of the squash commit on main. */
export function candidateMessage(manifest: Manifest): string {
  return `${promotionTitle(manifest.version)}\n\n${summary(manifest)}`;
}

export function squashMessage(manifest: Manifest, pullRequest: number): { subject: string; body: string } {
  return { subject: `${promotionTitle(manifest.version)} (#${pullRequest})`, body: summary(manifest) };
}

export function promotionBody(candidate: {
  readonly commit: string;
  readonly tree: string;
  readonly manifest: Manifest;
  readonly notes: string;
}): string {
  const { manifest } = candidate;
  const { resolved, related } = manifest.issues;
  const section = (title: string, lines: readonly string[]) => [`## ${title}`, "", ...lines, ""];
  const body = [
    `Promote one reviewed develop snapshot to \`main\` as ${manifest.version}. The scope is \`${manifestPath(manifest.version)}\` in this commit; this description is a rendering of it.`,
    "",
    "| | |",
    "|---|---|",
    `| Candidate | \`${candidate.commit}\` |`,
    `| Candidate tree | \`${candidate.tree}\` |`,
    `| Develop source | \`${manifest.source}\` |`,
    `| Main base | \`${manifest.mainBase}\` (${manifest.previous.tag}) |`,
    `| Source of ${manifest.previous.tag} | \`${manifest.previous.source}\` |`,
    "",
    ...section(
      "Included pull requests",
      manifest.pullRequests.length === 0
        ? ["None."]
        : manifest.pullRequests.map((pull) => `- #${pull.number} ${quoteTitle(pull.title)}`),
    ),
    ...(manifest.reviewedCommits.length === 0
      ? []
      : section(
          "Commits reviewed one by one",
          manifest.reviewedCommits.map(
            (entry) => `- \`${entry.commit.slice(0, 12)}\` ${quoteTitle(entry.subject)}: ${entry.note}`,
          ),
        )),
    ...section(
      "Issues resolved when this is released",
      resolved.length === 0
        ? ["None."]
        : resolved.map(
            (issue) =>
              `- Refs #${issue.number} ${quoteTitle(issue.title)} (${issue.kind}, ${issue.pullRequests.map((pull) => `#${pull}`).join(", ")})`,
          ),
    ),
    ...(related.length === 0
      ? []
      : section(
          "Related issues this release does not resolve",
          related.map((issue) => `- Refs #${issue.number}: ${issue.reason}`),
        )),
    ...section("Migration and controller/worker compatibility", [manifest.compatibility]),
    ...section("Release notes", [candidate.notes]),
  ]
    .join("\n")
    .trimEnd();
  refuseClosingWords("The promotion pull request", body);
  refuseClosingWords("The promotion commit", candidateMessage(manifest));
  return body;
}
