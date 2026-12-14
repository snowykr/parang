#!/usr/bin/env bun
// Release driver. It works on the git repository that contains the current
// directory, never on the tree the script itself lives in.
//
//   bun scripts/release.ts prepare <X.Y.Z> [--scope <file>] [--notes <file>] [--dry-run]
//   bun scripts/release.ts promote <X.Y.Z> [--dry-run]
//   bun scripts/release.ts publish [--dry-run]
//
// Exit codes: 0 done, 1 refused (nothing changed), 2 usage, 3 failed partway
// (the message says what was done and how to finish), 4 git or GitHub unreadable.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { changelogSection } from "./release/changelog.js";
import { PartialFailure, Refusal, Unavailable, UsageError } from "./release/errors.js";
import { semverPattern } from "./release/manifest.js";
import { prepare, promote } from "./release/promotion.js";

const usage = `Usage:
  bun scripts/release.ts prepare <X.Y.Z> [--scope <file>] [--notes <file>] [--dry-run]
      Make the release candidate: one commit on origin/main with the tree of origin/develop,
      the new version, its CHANGELOG section and the manifest releases/X.Y.Z.json. It becomes
      the local branch release/X.Y.Z; nothing is pushed. Without --scope, --dry-run lists what
      the release contains and prints a scope file to fill in. --notes is the text of the
      CHANGELOG section; without it develop's [Unreleased] entries are used.
  bun scripts/release.ts promote <X.Y.Z> [--dry-run]
      Verify the candidate, push release/X.Y.Z, open its pull request to main, and show its
      gates and the exact merge command. Run it again to see the gates. It never merges.
  bun scripts/release.ts publish [--dry-run]
      On main after the promotion: tag main's HEAD vX.Y.Z (package.json's version),
      push the tag and create the GitHub release from that version's CHANGELOG section.

--dry-run checks everything, prints what would happen and writes nothing.

Exit codes: 0 done, 1 refused (nothing changed), 2 usage, 3 failed partway,
4 git or GitHub could not be read.
`;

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

function takeOption(args: string[], name: string): string | undefined {
  const at = args.indexOf(name);
  if (at === -1) return undefined;
  const [, value] = args.splice(at, 2);
  if (value === undefined || value.startsWith("--")) throw new UsageError(`${name} needs a value`);
  return value;
}

function takeFlag(args: string[], name: string): boolean {
  const at = args.indexOf(name);
  if (at !== -1) args.splice(at, 1);
  return at !== -1;
}

function takeVersion(command: string, args: readonly string[]): string {
  if (args.length !== 1 || args[0]!.startsWith("-")) throw new UsageError(`${command} takes exactly one version X.Y.Z`);
  if (!semverPattern.test(args[0]!)) throw new Refusal(`${args[0]} is not a release version of the form X.Y.Z`);
  return args[0]!;
}

function prepareCommand(input: readonly string[]): void {
  const args = [...input];
  const dryRun = takeFlag(args, "--dry-run");
  const scope = takeOption(args, "--scope");
  const notes = takeOption(args, "--notes");
  prepare({ version: takeVersion("prepare", args), dryRun, scope, notes });
}

function promoteCommand(input: readonly string[]): void {
  const args = [...input];
  const dryRun = takeFlag(args, "--dry-run");
  promote({ version: takeVersion("promote", args), dryRun });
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

  const section = changelogSection(readFileSync(join(root, "CHANGELOG.md"), "utf8"), version);
  if (section === undefined) throw new Refusal(`CHANGELOG.md has no [${version}] section`);
  const notes = `${section}\n`;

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
    if (command === "prepare") prepareCommand(args);
    else if (command === "promote") promoteCommand(args);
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
    if (error instanceof Unavailable) {
      console.error(`release: unavailable: ${error.message}`);
      return 4;
    }
    throw error;
  }
}

process.exitCode = main(Bun.argv.slice(2));
