#!/usr/bin/env bun
// Release driver. It works on the git repository that contains the current
// directory, never on the tree the script itself lives in.
//
//   bun scripts/release.ts prepare <X.Y.Z> [--scope <file>] [--notes <file>] [--dry-run]
//   bun scripts/release.ts promote <X.Y.Z> [--dry-run]
//   bun scripts/release.ts publish <X.Y.Z> [--dry-run]
//   bun scripts/release.ts publish-release <X.Y.Z> [--dry-run]   (the Release workflow)
//   bun scripts/release.ts issues <X.Y.Z> [--dry-run]            (the Release issues workflow)
//   bun scripts/release.ts backmerge <X.Y.Z> [--apply <commit>] [--dry-run]
//   bun scripts/release.ts watch <X.Y.Z> [--json] [--wait <minutes>] [--interval <seconds>]
//   bun scripts/release.ts resume <X.Y.Z> [--dry-run]
//   bun scripts/release.ts rehearse <X.Y.Z> --scope <file> [--notes <file>]
//
// Exit codes: 0 done, 1 refused (nothing changed), 2 usage, 3 failed partway
// (the message says what was done and how to finish), 4 git or GitHub unreadable.

import { backmerge } from "./release/backmerge.js";
import { PartialFailure, Refusal, Unavailable, UsageError } from "./release/errors.js";
import { reconcileIssues } from "./release/issues.js";
import { semverPattern } from "./release/manifest.js";
import { prepare, promote } from "./release/promotion.js";
import { publish, publishRelease } from "./release/publication.js";
import { rehearse } from "./release/rehearsal.js";
import { resume, watch } from "./release/watch.js";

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
  bun scripts/release.ts publish <X.Y.Z> [--dry-run]
      After the promotion was merged: check the promotion, its gates and main's own CI again and
      push the annotated tag vX.Y.Z at that commit of main. The tag starts the Release workflow.
  bun scripts/release.ts publish-release <X.Y.Z> [--dry-run]
      What the Release workflow runs: the same checks and the tag, then the GitHub release from
      the version's CHANGELOG section. Outside the workflow only --dry-run works.
  bun scripts/release.ts issues <X.Y.Z> [--dry-run]
      What the Release issues workflow runs: comment on the issues the release resolves once it is
      on main, and comment again and close them once its GitHub release is public. Outside the
      workflow only --dry-run works; it prints every target and the exact text.
  bun scripts/release.ts backmerge <X.Y.Z> [--apply <commit>] [--dry-run]
      After publication: make or update the branch backmerge/X.Y.Z, a merge of the released commit
      into the current develop that changes only the release metadata, and open a pull request for
      its review and CI. --apply moves develop to exactly that commit; nothing else does.
  bun scripts/release.ts watch <X.Y.Z> [--json] [--wait <minutes>] [--interval <seconds>]
      Show where the release stands, from the candidate to develop, with links and the first
      unfinished step. Reads only. --wait looks again while there is nothing to do but wait.
  bun scripts/release.ts resume <X.Y.Z> [--dry-run]
      Do the first unfinished step if it needs no decision: open a missing promotion pull
      request, start the Release or the Release issues workflow, or prepare the backmerge. It
      never prepares a candidate, merges, pushes a tag or moves develop.
  bun scripts/release.ts rehearse <X.Y.Z> --scope <file> [--notes <file>]
      Run the whole release against disposable git remotes and a stand-in for GitHub, filled
      from the real develop, pull requests and issues. The real ones are only read.

--dry-run checks everything, prints what would happen and writes nothing.

Exit codes: 0 done, 1 refused (nothing changed), 2 usage, 3 failed partway,
4 git or GitHub could not be read. For watch and resume: 0 everything is finished, 1 a step failed
or contradicts the record, 4 unreadable, 5 the next step needs you or resume, 6 waiting.
`;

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

function versionCommand(command: string, action: (options: { version: string; dryRun: boolean }) => unknown) {
  return (input: readonly string[]): unknown => {
    const args = [...input];
    const dryRun = takeFlag(args, "--dry-run");
    return action({ version: takeVersion(command, args), dryRun });
  };
}

function issuesCommand(input: readonly string[]): void {
  const args = [...input];
  const dryRun = takeFlag(args, "--dry-run");
  const commit = takeOption(args, "--merged");
  if (commit === undefined) reconcileIssues({ target: { version: takeVersion("issues", args) }, dryRun });
  else if (args.length > 0 || !/^[0-9a-f]{40}$/.test(commit))
    throw new UsageError("issues takes one version X.Y.Z, or --merged <full commit SHA>");
  else reconcileIssues({ target: { commit }, dryRun });
}

function backmergeCommand(input: readonly string[]): void {
  const args = [...input];
  const dryRun = takeFlag(args, "--dry-run");
  const apply = takeOption(args, "--apply");
  if (apply !== undefined && !/^[0-9a-f]{40}$/.test(apply)) throw new UsageError("--apply takes a full commit SHA");
  backmerge({ version: takeVersion("backmerge", args), dryRun, apply });
}

function rehearseCommand(input: readonly string[]): void {
  const args = [...input];
  const scope = takeOption(args, "--scope");
  const notes = takeOption(args, "--notes");
  if (scope === undefined) throw new UsageError("rehearse needs --scope; prepare --dry-run prints one to fill in");
  rehearse({ version: takeVersion("rehearse", args), scope, notes });
}

function takeNumber(args: string[], name: string, fallback: number): number {
  const value = takeOption(args, name);
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value)) throw new UsageError(`${name} takes a whole number`);
  return Number(value);
}

function watchCommand(input: readonly string[]): number {
  const args = [...input];
  const json = takeFlag(args, "--json");
  const waitSeconds = takeNumber(args, "--wait", 0) * 60;
  const intervalSeconds = Math.max(1, takeNumber(args, "--interval", 30));
  return watch({ version: takeVersion("watch", args), json, waitSeconds, intervalSeconds });
}

const commands: Record<string, (args: readonly string[]) => number | void> = {
  prepare: prepareCommand,
  promote: versionCommand("promote", promote),
  publish: versionCommand("publish", publish),
  "publish-release": versionCommand("publish-release", publishRelease),
  issues: issuesCommand,
  backmerge: backmergeCommand,
  watch: watchCommand,
  resume: versionCommand("resume", resume),
  rehearse: rehearseCommand,
};

function main(argv: readonly string[]): number {
  const [command, ...args] = argv;
  try {
    if (command === "--help" || command === "-h" || command === "help") console.log(usage);
    else if (command === undefined) throw new UsageError("Missing command");
    else if (!Object.hasOwn(commands, command)) throw new UsageError(`Unknown command ${command}`);
    else {
      // Only watch and resume have more to say than that they are done.
      const code = commands[command]!(args);
      return typeof code === "number" ? code : 0;
    }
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
