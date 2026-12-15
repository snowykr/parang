import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { droppedLines, syncChangelog } from "../scripts/release/changelog.js";
import { ReleaseRepository, type Result } from "./fixtures/release-repository.js";

const scratch = mkdtempSync(join(tmpdir(), "parang-backmerge-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const timeout = 90_000;

let repositories = 0;

/** 0.2.0 is published from one pull request; `later` lands on develop before the sync. */
function create(later?: (r: ReleaseRepository) => void) {
  const r = new ReleaseRepository(join(scratch, `r${++repositories}`));
  r.land("feat: one", "Text.", () =>
    r.write({
      "src/one.ts": "1\n",
      "CHANGELOG.md": changelog(r).replace("## [Unreleased]\n", "## [Unreleased]\n\n### Added\n\n- One.\n"),
    }),
  );
  const { commit } = r.ship("0.2.0");
  later?.(r);
  r.publish("0.2.0");
  return { r, commit };
}

const changelog = (r: ReleaseRepository) => readFileSync(join(r.clone, "CHANGELOG.md"), "utf8");
const develop = (r: ReleaseRepository) => r.remote("rev-parse", "develop");
const branch = (r: ReleaseRepository) => r.remote("rev-parse", "backmerge/0.2.0");
const contains = (r: ReleaseRepository, ancestor: string, commit: string) =>
  r.remote("merge-base", ancestor, commit) === r.remote("rev-parse", ancestor);

function ok(result: Result): Result {
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
  return result;
}

function refused(result: Result, message: string): void {
  expect(result.stderr).toContain(message);
  expect(result.stderr).toStartWith("release: refused: ");
  expect(result.code).toBe(1);
}

function pullOf(r: ReleaseRepository) {
  return r.state().pulls.filter((pull) => pull.headRef === "backmerge/0.2.0");
}

function directMerge(edit: (r: ReleaseRepository) => void) {
  const { r, commit } = create();
  r.local("fetch", "-q", "origin", "main");
  r.local("checkout", "-q", "--detach", commit);
  edit(r);
  r.local("add", "-A");
  const merged = r.local("commit-tree", r.local("write-tree"), "-p", "develop", "-p", commit, "-m", "Merge main");
  r.local("checkout", "-q", "-B", "develop", merged);
  r.local("push", "-q", "origin", "develop");
  return r;
}

for (const [problem, edit] of [
  ["package.json", (r: ReleaseRepository) => r.local("checkout", "develop", "--", "package.json")],
  ["releases/0.2.0.json", (r: ReleaseRepository) => r.local("rm", "-q", "releases/0.2.0.json")],
  [
    "date",
    (r: ReleaseRepository) =>
      r.write({
        "CHANGELOG.md": changelog(r).replace(/## \[0\.2\.0\] - \d{4}-\d{2}-\d{2}/, "## [0.2.0] - 2001-01-01"),
      }),
  ],
] as const) {
  test(
    `a direct merge with incorrect ${problem} needs a repair pull request, not another sync`,
    () => {
      const r = directMerge(edit);
      const before = r.snapshot();
      const result = r.release("backmerge", "0.2.0");
      refused(result, problem);
      expect(result.stderr).toContain("pull request");
      const watch = r.release("watch", "0.2.0", "--json");
      expect(watch.code).toBe(1);
      const status = JSON.parse(watch.stdout);
      expect(status).toMatchObject({ published: true, complete: false, next: "develop" });
      const step = status.steps.find((entry: { id: string }) => entry.id === "develop");
      expect(step.state).toBe("failed");
      expect(JSON.stringify(step)).toContain(problem);
      expect(JSON.stringify(step)).toContain("pull request");
      expect(r.snapshot()).toBe(before);
    },
    timeout,
  );
}

test(
  "a released entry under Unreleased is flagged at its current line without blocking the sync",
  () => {
    const r = directMerge((r) =>
      r.write({
        "CHANGELOG.md": changelog(r).replace("## [Unreleased]\n", "## [Unreleased]\n\n### Added\n\n- Later.\n- One.\n"),
      }),
    );
    const lines = changelog(r).split("\n");
    const line = lines.indexOf("- One.") + 1;
    expect(r.local("show", "develop^1:CHANGELOG.md")).toContain("- One.");
    expect(line).toBeGreaterThan(0);
    const before = r.snapshot();
    expect(ok(r.release("backmerge", "0.2.0")).stdout).toContain(`line ${line}`);
    const status = JSON.parse(ok(r.release("watch", "0.2.0", "--json")).stdout);
    expect(status.complete).toBe(true);
    const step = status.steps.find((entry: { id: string }) => entry.id === "develop");
    expect(step.detail).toContain(`line ${line}`);
    expect(r.snapshot()).toBe(before);
  },
  timeout,
);

test(
  "a later sync does not hide a wrong historical date or demand a package downgrade",
  () => {
    const r = directMerge((repo) =>
      repo.write({ "CHANGELOG.md": changelog(repo).replace(/## \[0\.2\.0\] - .*/, "## [0.2.0] - 2001-01-01") }),
    );
    r.land("feat: next", "Text.", () => r.write({ "src/next.ts": "2\n" }));
    r.ship("0.3.0");
    r.publish("0.3.0");
    r.sync("0.3.0");
    const before = r.snapshot();
    const result = r.release("backmerge", "0.2.0");
    refused(result, "date");
    expect(result.stderr).not.toContain("package.json");
    expect(r.release("watch", "0.2.0").code).toBe(1);
    expect(r.snapshot()).toBe(before);
    const heading = r
      .remote("show", "v0.2.0:CHANGELOG.md")
      .split("\n")
      .find((line) => line.startsWith("## [0.2.0]"))!;
    r.land("docs: repair date", "Text.", () =>
      r.write({ "CHANGELOG.md": changelog(r).replace("## [0.2.0] - 2001-01-01", heading) }),
    );
    ok(r.release("backmerge", "0.2.0"));
    ok(r.release("watch", "0.2.0"));
  },
  timeout,
);

const laterWork = (r: ReleaseRepository) => {
  r.land("feat: later", "Text.", () => {
    r.write({
      // The release contains this file too: a merge from the previous release would conflict here.
      "src/one.ts": "1 and more\n",
      "src/later.ts": "2\n",
      "CHANGELOG.md": changelog(r).replace("- One.\n", "- One.\n- Two.\n\n### Fixed\n\n- Three.\n"),
    });
  });
};

test(
  "without later work the sync is the released tree, tested on main, and the next release starts after it",
  () => {
    const { r, commit } = create();
    const before = develop(r);
    const idle = r.snapshot();
    expect(ok(r.release("backmerge", "0.2.0", "--dry-run")).stdout).toContain("(the released tree)");
    expect(r.snapshot()).toBe(idle);
    refused(r.release("prepare", "0.3.0"), "develop does not contain v0.2.0; run backmerge 0.2.0 first");

    ok(r.release("backmerge", "0.2.0"));
    const sync = branch(r);
    expect(develop(r)).toBe(before);
    expect(r.remote("show", "-s", "--format=%P", sync)).toBe(`${before} ${commit}`);
    expect(r.remote("rev-parse", `${sync}^{tree}`)).toBe(r.remote("rev-parse", `${commit}^{tree}`));
    // Main tested this tree, which does not settle a finding about the sync itself.
    const { number } = pullOf(r)[0]!;
    r.update((state) => {
      state.reviews[number] = [r.review(sync, "REQUEST_CHANGES")];
    });
    refused(r.release("backmerge", "0.2.0", "--apply", sync), "Parang review action_required");
    r.update((state) => {
      state.reviews[number] = [];
    });
    const prepared = r.snapshot();
    expect(ok(r.release("backmerge", "0.2.0", "--apply", sync, "--dry-run")).stdout).toContain("would fast-forward");
    expect(r.snapshot()).toBe(prepared);
    ok(r.release("backmerge", "0.2.0", "--apply", sync));
    expect(develop(r)).toBe(sync);
    const done = r.snapshot();
    for (const extra of [[], ["--apply", sync]])
      expect(ok(r.release("backmerge", "0.2.0", ...extra)).stdout).toContain("already contains v0.2.0");
    expect(r.snapshot()).toBe(done);

    r.local("fetch", "-q", "origin");
    r.local("checkout", "-q", "develop");
    r.local("merge", "-q", "--ff-only", "origin/develop");
    const next = r.land("feat: next", "Text.", () => r.write({ "src/next.ts": "\n" }));
    expect(ok(r.release("backmerge", "0.2.0")).stdout).toContain("already contains v0.2.0");
    r.ship("0.3.0");
    r.publish("0.3.0");
    const squash = r.remote("commit-tree", "v0.3.0^{tree}", "-p", "develop", "-m", "Squash sync");
    r.remote("update-ref", "refs/heads/develop", squash);
    expect(ok(r.release("backmerge", "0.2.0")).stdout).toContain("already contains v0.2.0");
    r.local("fetch", "-q", "origin");
    r.local("checkout", "-q", "develop");
    r.local("merge", "-q", "--ff-only", "origin/develop");
    r.sync("0.3.0");
    const later = r.snapshot();
    expect(ok(r.release("backmerge", "0.2.0", "--apply", sync)).stdout).toContain("already contains v0.2.0");
    expect(JSON.parse(ok(r.release("watch", "0.2.0", "--json")).stdout).complete).toBe(true);
    expect(r.snapshot()).toBe(later);
    const manifest = JSON.parse(r.remote("show", "main:releases/0.3.0.json"));
    expect(manifest.pullRequests.map((pull: { number: number }) => pull.number)).toEqual([next.number]);
    expect(manifest.reviewedCommits).toEqual([]);
  },
  timeout,
);

test(
  "later work survives: only release metadata changes, and later changelog entries stay unreleased",
  () => {
    const { r, commit } = create(laterWork);
    const before = develop(r);
    ok(r.release("backmerge", "0.2.0"));
    const sync = branch(r);
    expect(r.remote("diff", "--name-only", before, sync).split("\n")).toEqual([
      "CHANGELOG.md",
      "package.json",
      "releases/0.2.0.json",
    ]);
    expect(r.remote("show", `${sync}:CHANGELOG.md`)).toContain(
      "## [Unreleased]\n\n### Added\n\n- Two.\n\n### Fixed\n\n- Three.\n\n## [0.2.0] - ",
    );
    expect(r.remote("show", `${sync}:CHANGELOG.md`)).toContain("### Fixed\n\n- Fixed in 0.2.0.\n\n## [0.1.0]");

    // This tree was never tested, so main's CI does not count for it.
    const [pull] = pullOf(r);
    expect(pull).toMatchObject({ base: "develop", headSha: sync });
    expect(pull!.body).toContain("Do not merge this with the button");
    refused(r.release("backmerge", "0.2.0", "--apply", sync), "Check pending, Test pending");
    r.update((state) => {
      state.runs.push(r.ciRun(sync, "pull_request", "backmerge/0.2.0", "failure"));
    });
    refused(r.release("backmerge", "0.2.0", "--apply", sync), "Check failed");
    r.passGates(pull!.number, { verdict: "REQUEST_CHANGES" });
    refused(r.release("backmerge", "0.2.0", "--apply", sync), "Parang review action_required");
    r.passGates(pull!.number, { gitGuardian: "neutral" });
    refused(r.release("backmerge", "0.2.0", "--apply", sync), "GitGuardian Security Checks action_required");
    const disclose = /gh pr comment \d+ .*--body '([^']+)'/.exec(ok(r.release("backmerge", "0.2.0")).stdout)![1]!;
    r.update((state) => {
      state.pullComments[pull!.number] = [{ login: "fixture", body: disclose }];
    });
    refused(r.release("backmerge", "0.2.0", "--apply", before), `not at the approved ${before}`);
    ok(r.release("backmerge", "0.2.0", "--apply", sync));
    expect(develop(r)).toBe(sync);
    expect(contains(r, commit, "develop") && contains(r, before, "develop")).toBe(true);
    expect(pullOf(r)).toHaveLength(1);
  },
  timeout,
);

test(
  "when develop moves, the approval is void and the branch is updated without a forced push",
  () => {
    const { r, commit } = create(laterWork);
    ok(r.release("backmerge", "0.2.0"));
    const first = branch(r);
    r.passGates(pullOf(r)[0]!.number);
    r.land("feat: meanwhile", "Text.", () => r.write({ "src/meanwhile.ts": "\n" }));
    const moved = develop(r);
    refused(r.release("backmerge", "0.2.0", "--apply", first), `develop moved to ${moved}`);
    expect(develop(r)).toBe(moved);

    r.update((state) => {
      // GitHub moves the pull request's head with its branch.
      state.pulls.at(-1)!.headSha = first;
    });
    // An update by the workflow would leave the pull request without a CI run.
    expect(ok(r.workflow("backmerge", "0.2.0")).stdout).toContain("Run backmerge 0.2.0 with your own login");
    expect(branch(r)).toBe(first);
    r.remote("config", "receive.denyNonFastForwards", "true");
    ok(r.release("backmerge", "0.2.0"));
    const second = branch(r);
    expect(r.remote("show", "-s", "--format=%P", second)).toBe(`${moved} ${first}`);
    expect(r.remote("diff", "--name-only", moved, second).split("\n")).toHaveLength(3);
    refused(r.release("backmerge", "0.2.0", "--apply", second), "Check pending");
    r.update((state) => {
      state.pulls.find((pull) => pull.headRef === "backmerge/0.2.0")!.headSha = second;
    });
    r.passGates(pullOf(r)[0]!.number);
    ok(r.release("backmerge", "0.2.0", "--apply", second));
    expect(contains(r, commit, "develop") && contains(r, moved, "develop")).toBe(true);

    // The updated sync is still no work of its own for the next release.
    r.local("fetch", "-q", "origin");
    r.local("checkout", "-q", "-B", "develop", "origin/develop");
    const listed = ok(r.release("prepare", "0.3.0", "--dry-run")).stdout;
    expect(listed).toContain("feat: meanwhile");
    expect(listed).not.toContain("Commits to review one by one");
  },
  timeout,
);

test(
  "a squash with a repeated entry warns before applying the sync",
  () => {
    const r = directMerge((repo) =>
      repo.write({ "CHANGELOG.md": changelog(repo).replace("## [Unreleased]\n", "## [Unreleased]\n\n- One.\n") }),
    );
    const squash = r.remote("commit-tree", "develop^{tree}", "-p", "develop^1", "-m", "Squash sync");
    r.remote("update-ref", "refs/heads/develop", squash);
    expect(ok(r.release("backmerge", "0.2.0")).stdout).toContain("line 5: - One.");
    expect(r.release("watch", "0.2.0").stdout).toContain("line 5: - One.");
    r.passGates(pullOf(r)[0]!.number);
    expect(ok(r.release("backmerge", "0.2.0", "--apply", branch(r))).stdout).toContain("line 5: - One.");
  },
  timeout,
);

test(
  "a squash merge of the sync leaves the ancestry missing, and the sync can still be completed",
  () => {
    const { r, commit } = create();
    ok(r.release("backmerge", "0.2.0"));
    const squash = r.remote("commit-tree", `${commit}^{tree}`, "-p", "develop", "-m", "chore: sync main after 0.2.0");
    r.remote("update-ref", "refs/heads/develop", squash);
    expect(r.remote("rev-parse", "develop^{tree}")).toBe(r.remote("rev-parse", `${commit}^{tree}`));
    refused(r.release("prepare", "0.3.0"), "develop does not contain v0.2.0");
    ok(r.release("backmerge", "0.2.0"));
    ok(r.release("backmerge", "0.2.0", "--apply", branch(r)));
    expect(contains(r, commit, "develop") && contains(r, squash, "develop")).toBe(true);
    expect(r.remote("rev-parse", "develop^{tree}")).toBe(r.remote("rev-parse", `${commit}^{tree}`));
  },
  timeout,
);

test(
  "conflicts and foreign branches stop the sync, and a resolution by hand is accepted when it touches metadata only",
  () => {
    const { r, commit } = create((r) =>
      r.land("docs: reword", "Text.", () =>
        r.write({ "CHANGELOG.md": changelog(r).replace("- One.", "- One, reworded.") }),
      ),
    );
    refused(r.release("backmerge", "0.2.0"), 'develop changed an [Unreleased] entry that 0.2.0 released: "- One."');
    expect(r.remote("for-each-ref", "refs/heads/backmerge")).toBe("");

    r.local("fetch", "-q", "origin", "main");
    const push = (files: Record<string, string>) => {
      r.local("checkout", "-q", "--detach", "develop");
      r.write(files);
      r.local("add", "-A");
      const merged = r.local("commit-tree", r.local("write-tree"), "-p", "develop", "-p", commit, "-m", "By hand");
      r.local("reset", "-q", "--hard");
      r.local("checkout", "-q", "develop");
      r.local("push", "-q", "-f", "origin", `${merged}:refs/heads/backmerge/0.2.0`);
      return merged;
    };
    const resolved = {
      "package.json": `${r.remote("show", `${commit}:package.json`)}\n`,
      "releases/0.2.0.json": `${r.remote("show", `${commit}:releases/0.2.0.json`)}\n`,
      "CHANGELOG.md": `${r.remote("show", `${commit}:CHANGELOG.md`)}\n`,
    };
    for (const [files, problem] of [
      [{ ...resolved, "src/one.ts": "lost\n" }, "changes more than the release metadata: src/one.ts"],
      [{ ...resolved, "CHANGELOG.md": changelog(r) }, "does not have the released CHANGELOG section"],
      [{ ...resolved, "releases/0.2.0.json": "{}\n" }, "does not have the released releases/0.2.0.json"],
      [{ ...resolved, "package.json": resolved["package.json"].replace("0.2.0", "0.1.0") }, "more of package.json"],
    ] as const) {
      const foreign = push(files);
      refused(r.release("backmerge", "0.2.0"), problem);
      refused(r.release("backmerge", "0.2.0", "--apply", foreign), problem);
      expect(branch(r)).toBe(foreign);
    }
    const unrelated = r.local("commit-tree", "develop^{tree}", "-p", "develop", "-p", "develop~1", "-m", "Not v0.2.0");
    r.local("push", "-q", "-f", "origin", `${unrelated}:refs/heads/backmerge/0.2.0`);
    refused(r.release("backmerge", "0.2.0"), "does not contain v0.2.0");
    const merged = push(resolved);
    expect(ok(r.release("backmerge", "0.2.0")).stdout).toContain(
      "leaves out these lines of develop's CHANGELOG.md:\n- One, reworded.\n\n",
    );
    r.passGates(pullOf(r)[0]!.number);
    ok(r.release("backmerge", "0.2.0", "--apply", merged));
    expect(develop(r)).toBe(merged);
  },
  timeout,
);

test(
  "repairing a wrong date cannot discard later work in a manual sync",
  () => {
    const r = directMerge((repo) =>
      repo.write({
        "CHANGELOG.md": changelog(repo)
          .replace(/## \[0\.2\.0\] - .*/, "## [0.2.0] - 2001-01-01")
          .replace("## [Unreleased]\n", "## [Unreleased]\n\n- Later.\n"),
      }),
    );
    const squash = r.remote("commit-tree", "develop^{tree}", "-p", "develop^1", "-m", "Squash sync");
    r.remote("update-ref", "refs/heads/develop", squash);
    const lossy = r.remote(
      "commit-tree",
      "v0.2.0^{tree}",
      "-p",
      squash,
      "-p",
      "v0.2.0^{commit}",
      "-m",
      "Fix date, losing later work",
    );
    r.remote("update-ref", "refs/heads/backmerge/0.2.0", lossy);
    refused(r.release("backmerge", "0.2.0"), "does not keep the rest");
    refused(r.release("backmerge", "0.2.0", "--apply", lossy), "does not keep the rest");
  },
  timeout,
);

test(
  "a merge by hand that loses a later changelog entry is not a sync, also when its tree was tested on main",
  () => {
    const { r, commit } = create((r) =>
      r.land("docs: later entry", "Text.", () =>
        r.write({ "CHANGELOG.md": changelog(r).replace("- One.\n", "- One.\n- Two.\n") }),
      ),
    );
    const before = develop(r);
    const lossy = r.remote("commit-tree", `${commit}^{tree}`, "-p", before, "-p", commit, "-m", "By hand");
    r.remote("update-ref", "refs/heads/backmerge/0.2.0", lossy);
    const problem = "does not keep the rest of develop's CHANGELOG.md";
    refused(r.release("backmerge", "0.2.0"), problem);
    refused(r.release("backmerge", "0.2.0", "--apply", lossy), problem);
    expect(develop(r)).toBe(before);

    r.remote("update-ref", "-d", "refs/heads/backmerge/0.2.0");
    ok(r.release("backmerge", "0.2.0"));
    // The right files, and unrelated history behind the release whose changes develop would never get.
    const stray = r.remote("commit-tree", "develop~1^{tree}", "-p", commit, "-m", "feat: unrelated");
    const tree = `${branch(r)}^{tree}`;
    const own = branch(r);
    for (const [merged, found] of [
      [stray, `merges ${stray}, which is not one merge on top of develop`],
      [r.remote("commit-tree", tree, "-p", before, "-p", stray, "-m", "By hand"), `merges ${stray}, which is not`],
    ] as const) {
      const sync = r.remote("commit-tree", tree, "-p", before, "-p", merged, "-m", "By hand");
      r.remote("update-ref", "refs/heads/backmerge/0.2.0", sync);
      refused(r.release("backmerge", "0.2.0", "--apply", sync), found);
    }
    r.remote("update-ref", "refs/heads/backmerge/0.2.0", own);
    expect(develop(r)).toBe(before);

    // Blank lines are no difference.
    r.local("fetch", "-q", "origin");
    r.local("checkout", "-q", "--detach", "origin/backmerge/0.2.0");
    r.write({ "CHANGELOG.md": changelog(r).replace("- Two.\n", "- Two.\n\n") });
    r.local("add", "-A");
    const spaced = r.local("commit-tree", r.local("write-tree"), "-p", before, "-p", commit, "-m", "By hand");
    r.local("reset", "-q", "--hard");
    r.local("push", "-q", "-f", "origin", `${spaced}:refs/heads/backmerge/0.2.0`);
    expect(ok(r.release("backmerge", "0.2.0")).stdout).toContain(`holds the sync ${spaced}`);
  },
  timeout,
);

test(
  "only a published release is synced, the workflow only pushes the branch, and a refused or lost push is read back",
  () => {
    const r = new ReleaseRepository(join(scratch, `r${++repositories}`));
    r.land("feat: one", "Text.", () => r.write({ "src/one.ts": "1\n" }));
    r.ship("0.2.0");
    ok(r.release("publish", "0.2.0"));
    refused(r.release("backmerge", "0.2.0"), "0.2.0 is not published yet");
    ok(r.workflow("publish-release", "0.2.0"));
    const before = develop(r);
    expect(ok(r.workflow("backmerge", "0.2.0")).stdout).toContain("with your own login to open its pull request");
    expect(pullOf(r)).toEqual([]);
    const sync = branch(r);
    ok(r.release("backmerge", "0.2.0"));
    expect(branch(r)).toBe(sync);
    expect(pullOf(r)).toHaveLength(1);

    const hook = join(r.origin, "hooks", "update");
    const install = (body: string) => {
      writeFileSync(hook, `#!/bin/sh\n${body}\n`);
      chmodSync(hook, 0o755);
    };
    install('echo "GH013: Repository rule violations found" >&2; exit 1');
    refused(r.release("backmerge", "0.2.0", "--apply", sync), "The rules of develop do not allow this push");
    expect(develop(r)).toBe(before);
    expect(r.state().releases.some((release) => release.tag === "v0.2.0")).toBe(true);
    // The update arrives although git reports a failure.
    install(`git update-ref "$1" "$3"; exit 1`);
    ok(r.release("backmerge", "0.2.0", "--apply", sync));
    expect(develop(r)).toBe(sync);
  },
  timeout,
);

test("droppedLines lists a lost entry also when an older section has the same line", () => {
  const older = "## [0.1.0]\n\n- Same.\n";
  const develop = `## [Unreleased]\n\n- Kept.\n- Reworded.\n- Same.\n\n${older}`;
  const source = `## [Unreleased]\n\n- Released.\n\n${older}`;
  const sync = `## [Unreleased]\n\n- Kept.\n\n## [0.2.0]\n\n- Released.\n\n${older}`;
  expect(droppedLines(develop, source, sync, "0.2.0")).toEqual(["- Reworded.", "- Same."]);
  expect(droppedLines(develop, source, develop, "0.2.0")).toEqual([]);
  // The released copy of a line does not stand for a later one.
  const twice = develop.replace("- Same.", "- Released.\n- Released.");
  expect(droppedLines(twice, source, sync, "0.2.0")).toEqual(["- Reworded.", "- Released."]);
  // develop already has the section after a squash merge by mistake, and something was added to it.
  expect(droppedLines(sync.replace("- Released.", "- Released.\n- Later."), source, sync, "0.2.0")).toEqual([
    "- Later.",
  ]);
});

test("syncChangelog keeps develop's own edits elsewhere and drops groups that the release emptied", () => {
  const text = (unreleased: string, older = "Old.") =>
    `# Changelog\n\n## [Unreleased]\n${unreleased}\n## [0.1.0] - 2026-10-13\n\n${older}\n`;
  const input = { version: "0.2.0", date: "2026-12-13", notes: "Notes." };
  const released = (unreleased: string, older = "Old.") =>
    text(`${unreleased}\n## [0.2.0] - 2026-12-13\n\nNotes.\n`, older);
  const source = text("\n### Added\n\n- A\n  wrapped\n\n### Fixed\n\n- B\n");
  expect(syncChangelog({ ...input, source, develop: source })).toBe(released(""));
  expect(
    syncChangelog({
      ...input,
      source,
      develop: text("\n### Added\n\n- New\n- A\n  wrapped\n\n### Fixed\n\n- B\n\n### Removed\n\n- C\n", "Typo fixed."),
    }),
  ).toBe(released("\n### Added\n\n- New\n\n### Removed\n\n- C\n", "Typo fixed."));
  expect(syncChangelog({ ...input, source: text("\n- A\n"), develop: text("\n- A revised\n- A\n") })).toBe(
    released("\n- A revised\n"),
  );
  expect(syncChangelog({ ...input, source: text(""), develop: text("\n- Only later\n") })).toBe(
    released("\n- Only later\n"),
  );
  expect(syncChangelog({ ...input, source, develop: released("\n- Later\n") })).toBe(released("\n- Later\n"));
  expect(() => syncChangelog({ ...input, source, develop: text("\n### Added\n\n- A\n") })).toThrow('"  wrapped"');
  for (const gap of ["\n", "\n\n"])
    expect(() =>
      syncChangelog({ ...input, source: text("\n- A\n"), develop: text(`\n- A${gap}  More about A.\n`) }),
    ).toThrow('"  More about A."');
  expect(() => syncChangelog({ ...input, source, develop: released("").replace("Notes.", "Other.") })).toThrow(
    "has another [0.2.0] section",
  );
});
