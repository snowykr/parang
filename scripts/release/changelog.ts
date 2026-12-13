import { Refusal } from "./errors.js";

interface Section {
  readonly start: number;
  readonly end: number;
  readonly body: readonly string[];
}

function endsSection(line: string): boolean {
  return line.startsWith("## ") || /^\[[^\]]+\]: /.test(line);
}

/** The lines of the `## [name]` section, up to the next `## ` heading or a link-reference footer. */
function findSection(lines: readonly string[], name: string): Section | undefined {
  const heading = `## [${name}]`;
  const start = lines.findIndex((line) => line === heading || line.startsWith(`${heading} `));
  if (start === -1) return undefined;
  let end = start + 1;
  while (end < lines.length && !endsSection(lines[end]!)) end += 1;
  return { start, end, body: lines.slice(start + 1, end) };
}

function trimBlankLines(lines: readonly string[]): string[] {
  let first = 0;
  let last = lines.length;
  while (first < last && lines[first]!.trim() === "") first += 1;
  while (last > first && lines[last - 1]!.trim() === "") last -= 1;
  return lines.slice(first, last);
}

/** Content apart from blank lines and bare `###` group headings. */
export function hasEntries(text: string): boolean {
  return text.split("\n").some((line) => line.trim() !== "" && !/^###\s/.test(line));
}

/** The text of a section without surrounding blank lines, or undefined when there is no such section. */
export function changelogSection(changelog: string, name: string): string | undefined {
  const section = findSection(changelog.split("\n"), name);
  return section === undefined ? undefined : trimBlankLines(section.body).join("\n");
}

/** Empties `[Unreleased]` and puts `notes` under a dated `[version]` section below it. */
export function releaseChangelog(changelog: string, version: string, date: string, notes: string): string {
  const lines = changelog.split("\n");
  if (findSection(lines, version) !== undefined) throw new Refusal(`CHANGELOG.md already has a [${version}] section`);
  const unreleased = findSection(lines, "Unreleased");
  if (unreleased === undefined) throw new Refusal("CHANGELOG.md has no ## [Unreleased] section");
  const section = trimBlankLines(notes.split("\n"));
  const ends = section.find((line) => endsSection(line));
  if (ends !== undefined)
    throw new Refusal(
      `The release notes contain ${JSON.stringify(ends)}, which ends their CHANGELOG section; use ### headings and inline links`,
    );
  return [
    ...lines.slice(0, unreleased.start),
    "## [Unreleased]",
    "",
    `## [${version}] - ${date}`,
    "",
    ...section,
    "",
    ...lines.slice(unreleased.end),
  ].join("\n");
}

/** Replaces only the version value, so package.json keeps its formatting. */
export function packageWithVersion(text: string, version: string): string {
  const updated = text.replace(/^(\s*"version":\s*")[^"]*(")/m, `$1${version}$2`);
  if (packageVersion(updated) !== version) throw new Refusal("Cannot set package.json's version");
  return updated;
}

export function packageVersion(text: string): string {
  return String((JSON.parse(text) as { version?: unknown }).version);
}
