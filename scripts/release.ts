#!/usr/bin/env bun
// Local release driver. It works on the git repository that contains the current
// directory, never on the tree the script itself lives in.
//
//   bun scripts/release.ts prepare <X.Y.Z> [--allow-empty]
//   bun scripts/release.ts publish [--dry-run]
//
// Exit codes: 0 done, 1 refused (nothing changed), 2 usage, 3 failed partway
// (the message says what was done and how to finish).

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const usage = `Usage:
  bun scripts/release.ts prepare <X.Y.Z> [--allow-empty]
      On a branch from develop: set package.json's version to X.Y.Z and move the
      CHANGELOG's [Unreleased] section into [X.Y.Z] - <today>. Commits nothing.
  bun scripts/release.ts publish [--dry-run]
      On main after the promotion: tag main's HEAD vX.Y.Z (package.json's version),
      push the tag and create the GitHub release from that version's CHANGELOG section.
      --dry-run checks everything and prints what it would do.

Exit codes: 0 done, 1 refused (nothing changed), 2 usage, 3 failed partway.
`;

class Refusal extends Error {}
class UsageError extends Error {}
class PartialFailure extends Error {}

const semverPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

function run(command: readonly string[], cwd: string): { code: number; stdout: string; stderr: string } {
  const result = Bun.spawnSync([...command], { cwd, stdout: "pipe", stderr: "pipe" });
  return { code: result.exitCode, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

function git(root: string, ...args: string[]): string {
  const result = run(["git", ...args], root);
  if (result.code !== 0)
    throw new Refusal(`git ${args.join(" ")} failed: ${result.stderr.trim() || result.stdout.trim()}`);
  return result.stdout.trim();
}

function repositoryRoot(): string {
  const result = run(["git", "rev-parse", "--show-toplevel"], process.cwd());
  if (result.code !== 0) throw new Refusal("The current directory is not inside a git repository");
  return result.stdout.trim();
}

function currentBranch(root: string): string | undefined {
  const result = run(["git", "symbolic-ref", "--quiet", "--short", "HEAD"], root);
  return result.code === 0 ? result.stdout.trim() : undefined;
}

function requireCleanTree(root: string): void {
  const status = git(root, "status", "--porcelain", "--untracked-files=normal");
  if (status.length > 0) throw new Refusal(`The working tree is not clean:\n${status}`);
}

function packageVersion(root: string): string {
  const { version } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version?: unknown };
  if (typeof version !== "string" || !semverPattern.test(version))
    throw new Refusal(`package.json version ${JSON.stringify(version)} is not X.Y.Z`);
  return version;
}

function latestVersion(versions: Iterable<string>): string | undefined {
  let latest: string | undefined;
  for (const version of versions) {
    if (!semverPattern.test(version)) continue;
    if (latest === undefined || Bun.semver.order(version, latest) > 0) latest = version;
  }
  return latest;
}

function localTagVersions(root: string): string[] {
  return git(root, "tag", "--list", "v*")
    .split("\n")
    .filter((tag) => tag.length > 0)
    .map((tag) => tag.slice(1));
}

function remoteTagVersions(root: string): string[] {
  return git(root, "ls-remote", "--tags", "--refs", "origin", "refs/tags/v*")
    .split("\n")
    .map((line) => line.split("\t")[1] ?? "")
    .filter((ref) => ref.startsWith("refs/tags/v"))
    .map((ref) => ref.slice("refs/tags/v".length));
}

function today(): string {
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

interface Section {
  readonly start: number;
  readonly end: number;
  readonly body: string[];
}

/** The lines of the `## [name]` section, up to the next `## ` heading or a link-reference footer. */
function findSection(lines: readonly string[], name: string): Section | undefined {
  const heading = `## [${name}]`;
  const start = lines.findIndex((line) => line === heading || line.startsWith(`${heading} `));
  if (start === -1) return undefined;
  let end = start + 1;
  while (end < lines.length && !lines[end]!.startsWith("## ") && !/^\[[^\]]+\]: /.test(lines[end]!)) end += 1;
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
function hasEntries(lines: readonly string[]): boolean {
  return lines.some((line) => line.trim() !== "" && !/^###\s/.test(line));
}

function prepare(args: readonly string[]): void {
  const allowEmpty = args.includes("--allow-empty");
  const rest = args.filter((arg) => arg !== "--allow-empty");
  if (rest.length !== 1 || rest[0]!.startsWith("-")) throw new UsageError("prepare takes exactly one version X.Y.Z");
  const version = rest[0]!;
  if (!semverPattern.test(version)) throw new Refusal(`${version} is not a release version of the form X.Y.Z`);

  const root = repositoryRoot();
  requireCleanTree(root);
  const branch = currentBranch(root);
  if (branch === undefined) throw new Refusal("HEAD is detached; prepare on a branch from develop");
  if (branch === "main") throw new Refusal("prepare runs on a branch from develop, not on main");

  const current = packageVersion(root);
  if (Bun.semver.order(version, current) <= 0)
    throw new Refusal(`${version} is not newer than package.json's version ${current}`);
  const latestTag = latestVersion(localTagVersions(root));
  if (latestTag !== undefined && Bun.semver.order(version, latestTag) <= 0)
    throw new Refusal(`${version} is not newer than the latest tag v${latestTag}`);

  const changelogPath = join(root, "CHANGELOG.md");
  const lines = readFileSync(changelogPath, "utf8").split("\n");
  if (findSection(lines, version) !== undefined) throw new Refusal(`CHANGELOG.md already has a [${version}] section`);
  const unreleased = findSection(lines, "Unreleased");
  if (unreleased === undefined) throw new Refusal("CHANGELOG.md has no ## [Unreleased] section");
  if (!hasEntries(unreleased.body) && !allowEmpty)
    throw new Refusal("CHANGELOG.md [Unreleased] is empty; add entries or pass --allow-empty");

  const body = trimBlankLines(unreleased.body);
  const date = today();
  const released = [
    ...lines.slice(0, unreleased.start),
    "## [Unreleased]",
    "",
    `## [${version}] - ${date}`,
    "",
    ...(body.length > 0 ? [...body, ""] : []),
    ...lines.slice(unreleased.end),
  ];
  writeFileSync(changelogPath, released.join("\n"));

  // Replace only the version value so package.json keeps its formatting.
  const packagePath = join(root, "package.json");
  const packageText = readFileSync(packagePath, "utf8");
  const updated = packageText.replace(/^(\s*"version":\s*")[^"]*(")/m, `$1${version}$2`);
  if ((JSON.parse(updated) as { version?: unknown }).version !== version)
    throw new PartialFailure(
      "Could not set package.json's version; CHANGELOG.md was already changed (git checkout -- CHANGELOG.md)",
    );
  writeFileSync(packagePath, updated);

  console.log(`Prepared ${version} (${date}) on ${branch}: package.json and CHANGELOG.md updated.

Next:
  1. Review the diff and commit it:  git commit -am "Prepare release ${version}"
  2. Open a pull request to develop and merge it.
  3. Promote develop to main through the promotion pull request.
  4. On main, after the promotion: bun scripts/release.ts publish`);
}

function publish(args: readonly string[]): void {
  const dryRun = args.includes("--dry-run");
  const unknown = args.filter((arg) => arg !== "--dry-run");
  if (unknown.length > 0) throw new UsageError(`publish does not take ${unknown.join(" ")}`);

  const root = repositoryRoot();
  const branch = currentBranch(root);
  if (branch !== "main") throw new Refusal(`publish runs on main, not ${branch ?? "a detached HEAD"}`);
  requireCleanTree(root);
  git(root, "fetch", "--quiet", "--tags", "origin");
  const head = git(root, "rev-parse", "HEAD");
  const remoteHead = run(["git", "rev-parse", "--verify", "--quiet", "refs/remotes/origin/main"], root);
  if (remoteHead.code !== 0) throw new Refusal("origin/main does not exist");
  if (remoteHead.stdout.trim() !== head)
    throw new Refusal(
      `main (${head.slice(0, 7)}) is not equal to origin/main (${remoteHead.stdout.trim().slice(0, 7)})`,
    );

  const version = packageVersion(root);
  const tag = `v${version}`;
  if (run(["git", "rev-parse", "--verify", "--quiet", `refs/tags/${tag}`], root).code === 0)
    throw new Refusal(`Tag ${tag} already exists locally`);
  const remoteTags = remoteTagVersions(root);
  if (remoteTags.includes(version)) throw new Refusal(`Tag ${tag} already exists on origin`);
  const latestTag = latestVersion([...localTagVersions(root), ...remoteTags]);
  if (latestTag !== undefined && Bun.semver.order(version, latestTag) <= 0)
    throw new Refusal(`package.json's version ${version} is not newer than the latest tag v${latestTag}`);

  const section = findSection(readFileSync(join(root, "CHANGELOG.md"), "utf8").split("\n"), version);
  if (section === undefined) throw new Refusal(`CHANGELOG.md has no [${version}] section`);
  const notes = `${trimBlankLines(section.body).join("\n")}\n`;

  const notesFile = join(mkdtempSync(join(tmpdir(), "parang-release-")), `${tag}.md`);
  writeFileSync(notesFile, notes);
  const steps = [
    ["git", "tag", "-a", tag, "-m", `parang ${tag}`, head],
    ["git", "push", "origin", `refs/tags/${tag}`],
    ["gh", "release", "create", tag, "--title", `parang ${tag}`, "--notes-file", notesFile, "--verify-tag"],
  ];
  const show = (command: readonly string[]) =>
    command.map((part) => (/^[\w./:=@+-]+$/.test(part) ? part : `'${part.replaceAll("'", "'\\''")}'`)).join(" ");

  if (dryRun) {
    console.log(`Dry run: all checks passed for ${tag} at ${head.slice(0, 7)}. Would run:`);
    for (const command of steps) console.log(`  ${show(command)}`);
    console.log(`\nRelease notes:\n${notes}`);
    rmSync(dirname(notesFile), { recursive: true, force: true });
    return;
  }

  const done: string[] = [];
  for (const command of steps) {
    const result = run(command, root);
    if (result.code !== 0) {
      const remaining = steps.slice(steps.indexOf(command)).map((step) => `  ${show(step)}`);
      throw new PartialFailure(
        `${show(command)} failed: ${result.stderr.trim() || result.stdout.trim()}\n` +
          `Done so far: ${done.length === 0 ? "nothing" : done.join(", ")}. To finish, fix the cause and run:\n${remaining.join("\n")}`,
      );
    }
    done.push(
      command[0] === "gh" ? "release created" : command[1] === "tag" ? `tag ${tag} created` : `tag ${tag} pushed`,
    );
  }
  rmSync(dirname(notesFile), { recursive: true, force: true });
  console.log(`Published ${tag} at ${head.slice(0, 7)}: tag pushed to origin and GitHub release created.`);
}

function main(argv: readonly string[]): number {
  const [command, ...args] = argv;
  try {
    if (command === "prepare") prepare(args);
    else if (command === "publish") publish(args);
    else if (command === "--help" || command === "-h" || command === "help") console.log(usage);
    else throw new UsageError(command === undefined ? "Missing command" : `Unknown command ${command}`);
    return 0;
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`release: ${error.message}\n\n${usage}`);
      return 2;
    }
    if (error instanceof Refusal) {
      console.error(`release: refused: ${error.message}`);
      return 1;
    }
    if (error instanceof PartialFailure) {
      console.error(`release: failed: ${error.message}`);
      return 3;
    }
    throw error;
  }
}

process.exitCode = main(Bun.argv.slice(2));
