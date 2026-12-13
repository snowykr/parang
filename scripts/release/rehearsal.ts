import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { developRange, pinRelease, referencedNumbers } from "./candidate.js";
import { DisposableRepository, type Result } from "./disposable.js";
import { Refusal } from "./errors.js";
import type { Git, RemoteRefs } from "./git.js";
import type { GitHub } from "./github.js";
import { parseScope } from "./manifest.js";
import { readInput } from "./promotion.js";
import { withRepository } from "./repository.js";

export interface RehearseOptions {
  readonly version: string;
  readonly scope: string;
  readonly notes: string | undefined;
}

/** The disposable copy of what the release would start from; the real origin and GitHub are only read. */
function copy(
  git: Git,
  github: GitHub,
  refs: RemoteRefs,
  base: string,
  version: string,
  issues: readonly number[],
): DisposableRepository {
  const pins = pinRelease(git, refs, version);
  const { tag, commit } = pins.previous;
  git.fetch([`refs/tags/${tag}`], [commit]);
  const disposable = new DisposableRepository(base, github.repository, [
    { id: 1, tag, title: `parang ${tag}`, body: "", draft: false, prerelease: false, latest: true },
  ]);
  writeFileSync(join(disposable.origin, "objects", "info", "alternates"), `${git.objectDirectories.join("\n")}\n`);
  disposable.remote("update-ref", "refs/heads/main", pins.mainBase);
  disposable.remote("update-ref", "refs/heads/develop", pins.source);
  disposable.remote("update-ref", `refs/tags/${tag}`, refs.tags.get(tag)!.object);
  disposable.git(base, "clone", "-q", "--shared", "--branch", "develop", disposable.origin, disposable.clone);

  const range = developRange(git, {
    mainBase: pins.mainBase,
    source: pins.source,
    previousSource: pins.previous.source,
  });
  const numbers = new Set(issues);
  const pulls = range.flatMap(({ commit }) => github.pullRequestsOfCommit(commit));
  for (const text of [...range.map(({ message }) => message), ...pulls.map(({ title, body }) => `${title}\n${body}`)])
    for (const number of referencedNumbers(text, github.repository)) numbers.add(number);
  const titles = [...numbers].flatMap((number) => {
    const issue = github.issue(number);
    return issue === undefined || issue.isPullRequest ? [] : [issue];
  });
  for (const issue of titles) disposable.issue(issue.number, issue.title);
  disposable.update((state) => {
    state.web = "https://github.com";
    for (const issue of titles)
      Object.assign(state.issues[issue.number]!, { state: issue.state, labels: [...issue.labels] });
    for (const { number, title, body, base: target, headRef, headSha, state: open, mergeCommit, merged } of pulls)
      state.pulls.push({
        number,
        title,
        body,
        base: target,
        headRef,
        headSha,
        state: open,
        mergeCommit: merged ? (mergeCommit ?? null) : null,
      });
    state.nextNumber = 1 + Math.max(...state.pulls.map((pull) => pull.number), ...numbers, 0);
  });
  return disposable;
}

/**
 * Runs the unchanged release commands from `prepare` to a synced develop. Checks, the review, the
 * merge and the workflows are played by the stand-in; each is announced where a real release waits.
 */
export function rehearse(options: RehearseOptions): void {
  const { version } = options;
  const { resolved, related } = parseScope(readInput(options.scope), options.scope);
  const base = mkdtempSync(join(tmpdir(), "parang-rehearsal-"));
  const issues = [...resolved, ...related].map((issue) => issue.number);
  try {
    withRepository(true, (git, github, refs) => {
      const r = copy(git, github, refs, base, version, issues);
      const show = (command: string, results: readonly Result[]) => {
        for (const result of results) {
          console.log(`\n=== ${command}\n\n${result.stdout.trim()}`);
          if (![0, 5, 6].includes(result.code))
            throw new Refusal(`The rehearsal stopped at ${command}: ${result.stderr.trim()}`);
        }
      };
      const run = (...args: string[]) => show(args.join(" "), [r.release(...args)]);
      const played = (what: string) => console.log(`\n--- Played here, a gate in a real release: ${what}`);

      const inputs = ["--scope", resolve(options.scope)];
      if (options.notes !== undefined) inputs.push("--notes", resolve(options.notes));
      run("prepare", version, ...inputs);
      run("promote", version);
      const { number } = r.state().pulls.find((pull) => pull.headRef === `release/${version}`)!;
      r.passGates(number);
      played("independent review, the Linux gate, CI, GitGuardian, Parang, and your decision to merge");
      const commit = r.mergePromotion(number);
      show("Release issues workflow for the push to main", [r.workflow("issues", "--merged", commit)]);
      played("main's own CI, and your decision to publish");
      run("publish", version);
      show("Release workflow for the tag", r.runReleaseWorkflow(version));
      run("backmerge", version);
      const sync = r.remote("rev-parse", `backmerge/${version}`);
      played("your review of the sync, and your decision to apply it");
      run("backmerge", version, "--apply", sync);
      run("watch", version);

      console.log(`\n=== Comments on the issues; GitHub assigns the real number instead of #${number}\n`);
      for (const issue of resolved)
        for (const comment of r.state().issues[issue.number]!.comments)
          console.log(`#${issue.number}: ${comment.body.split("\n\n<!--")[0]}`);
      console.log("\n=== Refs of the disposable origin\n");
      console.log(r.remote("for-each-ref", "--format=%(objectname) %(refname)"));
      console.log(`\nRehearsed ${version}. Nothing outside ${base} was written, and it is removed now.`);
    });
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
}
