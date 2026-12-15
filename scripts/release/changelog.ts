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

export function hasReleaseDate(changelog: string, version: string, date: string): boolean {
  const lines = changelog.split("\n");
  const section = findSection(lines, version);
  return section !== undefined && lines[section.start] === `## [${version}] - ${date}`;
}

/** A later entry can repeat an earlier one, so report matches without removing them. */
export function repeatedEntries(changelog: string, source: string, notes: string): string[] {
  const released = new Set(
    [...(changelogSection(source, "Unreleased") ?? "").split("\n"), ...notes.split("\n")].filter(hasEntries),
  );
  const section = findSection(changelog.split("\n"), "Unreleased");
  if (!section) return [];
  return section.body.flatMap((line, index) =>
    released.has(line) ? [`line ${section.start + index + 2}: ${line}`] : [],
  );
}

/** Puts `notes` under a dated `[version]` section and leaves `unreleased` above it. */
export function releaseChangelog(
  changelog: string,
  version: string,
  date: string,
  notes: string,
  remaining = "",
): string {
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
    ...(remaining === "" ? [] : [remaining, ""]),
    `## [${version}] - ${date}`,
    "",
    ...section,
    "",
    ...lines.slice(unreleased.end),
  ].join("\n");
}

/** Drops `###` headings without entries and repeated blank lines. */
function withoutEmptyGroups(lines: readonly string[]): string {
  const groups: string[][] = [[]];
  for (const line of lines) {
    if (/^###\s/.test(line)) groups.push([]);
    groups.at(-1)!.push(line);
  }
  return groups
    .map((group) =>
      trimBlankLines(group)
        .join("\n")
        .replace(/\n{3,}/g, "\n\n"),
    )
    .filter(hasEntries)
    .join("\n\n");
}

/**
 * develop's changelog after a release: the published section is added, and of `[Unreleased]` only what
 * was written after the release's source stays. Refused when a released entry was changed since.
 * An entry reworded to B with a new copy of A below it is the same file as a new B above the old A;
 * either way B stays, and A is published.
 */
export function syncChangelog(input: {
  readonly develop: string;
  readonly source: string;
  readonly version: string;
  readonly date: string;
  readonly notes: string;
}): string {
  const { develop, source, version, date, notes } = input;
  const lines = develop.split("\n");
  const present = findSection(lines, version);
  if (present !== undefined) {
    if (trimBlankLines(present.body).join("\n") !== notes)
      throw new Refusal(`develop's CHANGELOG.md has another [${version}] section`);
    // A date-only correction has an exact expected result, not a conflict to resolve by hand.
    lines[present.start] = `## [${version}] - ${date}`;
    return lines.join("\n");
  }
  const released = (changelogSection(source, "Unreleased") ?? "").split("\n").filter((line) => hasEntries(line));
  const unreleased = changelogSection(develop, "Unreleased");
  if (unreleased === undefined) throw new Refusal("develop's CHANGELOG.md has no ## [Unreleased] section");
  const changed = (line: string) =>
    new Refusal(
      `develop changed an [Unreleased] entry that ${version} released: ${JSON.stringify(line)}; resolve CHANGELOG.md by hand`,
    );
  let next = 0;
  let continued = false;
  const later = unreleased.split("\n").filter((line) => {
    if (next < released.length && line === released[next]) {
      next += 1;
      continued = true;
      return false;
    }
    // Indented text belongs to the entry above it; without that entry it would be a fragment.
    if (continued && /^\s+\S/.test(line)) throw changed(line);
    if (line.trim() !== "") continued = false;
    return true;
  });
  if (next < released.length) throw changed(released[next]!);
  return releaseChangelog(develop, version, date, notes, withoutEmptyGroups(later));
}

/**
 * Lines of develop's changelog that a sync neither keeps nor has from the release's source, each as
 * often as it is missing. A released section that the sync adds says nothing about what was kept.
 */
export function droppedLines(develop: string, source: string, sync: string, version: string): string[] {
  const synced = sync.split("\n");
  const added = changelogSection(develop, version) === undefined ? findSection(synced, version) : undefined;
  if (added !== undefined) synced.splice(added.start, added.end - added.start);
  const known = [...synced, ...(changelogSection(source, "Unreleased") ?? "").split("\n")];
  return develop.split("\n").filter((line) => {
    if (!hasEntries(line)) return false;
    const found = known.indexOf(line);
    if (found !== -1) known.splice(found, 1);
    return found === -1;
  });
}

/** Whether two changelogs differ in nothing but blank lines. */
export function sameChangelog(left: string, right: string): boolean {
  const text = (changelog: string) =>
    changelog
      .split("\n")
      .filter((line) => line.trim() !== "")
      .join("\n");
  return text(left) === text(right);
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
