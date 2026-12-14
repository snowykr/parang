import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isRevert, referencedNumbers } from "../scripts/release/candidate.js";
import { promotionBody } from "../scripts/release/render.js";
import { ReleaseRepository, type Result } from "./fixtures/release-repository.js";

const scratch = mkdtempSync(join(tmpdir(), "parang-promotion-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const timeout = 60_000;

let repositories = 0;
const create = () => new ReleaseRepository(join(scratch, `r${++repositories}`));

const scopeOf = (changes: Record<string, unknown> = {}) => ({
  resolved: [],
  related: [],
  reviewedCommits: [],
  compatibility: "No migration.",
  ...changes,
});

/** Inputs for a release whose only decision is the given scope. */
function inputs(
  r: ReleaseRepository,
  scope: Record<string, unknown> = {},
  notes = "### Fixed\n\n- A fix.\n",
): string[] {
  return ["--scope", r.input("scope.json", scopeOf(scope)), "--notes", r.input("notes.md", notes)];
}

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

const manifestOf = (r: ReleaseRepository, commit: string, version: string) =>
  JSON.parse(r.local("show", `${commit}:releases/${version}.json`));

/** Prepares and promotes `version`, and returns its open pull request and candidate. */
function promoted(r: ReleaseRepository, version: string, scope: Record<string, unknown> = {}) {
  ok(r.release("prepare", version, ...inputs(r, scope)));
  ok(r.release("promote", version));
  const pull = r.state().pulls.find((entry) => entry.headRef === `release/${version}`)!;
  return { number: pull.number, candidate: r.local("rev-parse", `release/${version}`) };
}

test(
  "two consecutive releases each add one commit with develop's exact tree and list only their own pull requests",
  () => {
    const r = create();
    r.issue(7, "Broken thing");
    r.issue(8, "Half fixed thing");
    const first = r.land("fix: the broken thing", "Closes #7. Part of #8.", () => {
      r.write({ "src/new.ts": "export {};\n", "src/tool.sh": "#!/bin/sh\n", "src/gone.ts": "gone\n" });
      chmodSync(join(r.clone, "src/tool.sh"), 0o755);
    });
    const second = r.land("refactor: move files", "No issue.", () => {
      renameSync(join(r.clone, "src/kept.ts"), join(r.clone, "src/renamed.ts"));
      rmSync(join(r.clone, "src/gone.ts"));
    });
    const base = r.remote("rev-parse", "main");
    const source = r.remote("rev-parse", "develop");
    const one = promoted(r, "0.2.0", {
      resolved: [{ number: 7, kind: "fix" }],
      related: [{ number: 8, reason: "The operational half is still open." }],
    });

    expect(r.local("rev-list", `${base}..${one.candidate}`)).toBe(one.candidate);
    expect(r.local("show", "-s", "--format=%P", one.candidate)).toBe(base);
    expect(r.local("diff", "--name-status", source, one.candidate).split("\n")).toEqual([
      "M\tCHANGELOG.md",
      "M\tpackage.json",
      "A\treleases/0.2.0.json",
    ]);
    expect(r.local("ls-tree", one.candidate, "src/tool.sh")).toStartWith("100755 ");
    expect(r.local("ls-tree", "--name-only", one.candidate, "src/")).toBe("src/new.ts\nsrc/renamed.ts\nsrc/tool.sh");
    expect(JSON.parse(r.local("show", `${one.candidate}:package.json`)).version).toBe("0.2.0");
    expect(r.local("show", `${one.candidate}:CHANGELOG.md`)).toMatch(
      /## \[Unreleased\]\n\n## \[0\.2\.0\] - \d{4}-\d\d-\d\d\n\n### Fixed\n\n- A fix\.\n\n## \[0\.1\.0\]/,
    );
    expect(manifestOf(r, one.candidate, "0.2.0")).toMatchObject({
      version: "0.2.0",
      previous: { tag: "v0.1.0", commit: base },
      mainBase: base,
      source,
      pullRequests: [
        { number: first.number, commit: first.commit },
        { number: second.number, commit: second.commit },
      ],
      issues: {
        resolved: [{ number: 7, kind: "fix", pullRequests: [first.number] }],
        related: [{ number: 8, reason: "The operational half is still open." }],
      },
      compatibility: "No migration.",
    });
    const { body } = r.state().pulls.find((pull) => pull.number === one.number)!;
    expect(body).toContain(one.candidate);
    expect(body).toContain("Refs #7 Broken thing");
    expect(body).not.toMatch(/(close|fix|resolve)\w*:? #\d/i);

    // The squash commit carries an attribution trailer, and so does the history before it.
    const squash = r.mergePromotion(one.number);
    r.local("fetch", "-q", "origin");
    r.local("tag", "-a", "v0.2.0", "-m", "parang v0.2.0", squash);
    r.local("push", "-q", "origin", "v0.2.0");
    r.sync("0.2.0");
    r.issue(9, "Later thing");
    const third = r.land("feat: later", "For #9, see other/place#7 and #7.", () => r.write({ "src/later.ts": "\n" }));
    const two = promoted(r, "0.3.0", {
      resolved: [{ number: 9, kind: "change" }],
      related: [{ number: 7, reason: "Released in 0.2.0." }],
    });
    expect(r.local("show", "-s", "--format=%P", two.candidate)).toBe(squash);
    const manifest = manifestOf(r, two.candidate, "0.3.0");
    expect(manifest.pullRequests.map((pull: { number: number }) => pull.number)).toEqual([third.number]);
    expect(manifest.previous).toEqual({ tag: "v0.2.0", commit: squash, source });
    expect(manifest.reviewedCommits).toEqual([]);
  },
  timeout,
);

test(
  "dry runs of prepare and promote leave the clone, origin and GitHub untouched",
  () => {
    const r = create();
    r.issue(7, "Broken thing");
    // develop moves on origin only, so the dry run has to fetch what the clone does not have.
    const other = join(r.clone, "..", "other");
    r.git(r.origin, "clone", "-q", "-b", "develop", r.origin, other);
    r.git(other, "commit", "-q", "--allow-empty", "-m", "Elsewhere, for #7");
    r.git(other, "push", "-q", "origin", "develop");
    const elsewhere = r.git(other, "rev-parse", "HEAD");

    rmSync(join(r.clone, ".git", "FETCH_HEAD"), { force: true });
    const before = r.snapshot();
    const listed = ok(r.release("prepare", "0.2.0", "--dry-run")).stdout;
    expect(listed).toContain(`${elsewhere} Elsewhere, for #7 (no pull request merged as this commit)`);
    expect(listed).toContain("#7 Broken thing");
    expect(listed).toContain("--scope <file>");
    expect(listed).toContain("--notes <file>");
    const decided = inputs(r, {
      related: [{ number: 7, reason: "Mentioned only." }],
      reviewedCommits: [{ commit: elsewhere, note: "Empty." }],
    });
    const preview = ok(r.release("prepare", "0.2.0", "--dry-run", ...decided)).stdout;
    expect(preview).toContain("nothing was written");
    expect(preview).toContain("## Release notes\n\n### Fixed\n\n- A fix.");
    expect(preview).toContain("Elsewhere, for #7: Empty.");
    expect(r.snapshot()).toBe(before);

    ok(r.release("prepare", "0.2.0", ...decided));
    const prepared = r.snapshot();
    expect(prepared).not.toBe(before);
    const plan = ok(r.release("promote", "0.2.0", "--dry-run")).stdout;
    expect(plan).toContain(`${r.local("rev-parse", "release/0.2.0")}:refs/heads/release/0.2.0`);
    expect(plan).toContain('open a pull request to main titled "Release 0.2.0"');
    expect(r.snapshot()).toBe(prepared);
  },
  timeout,
);

test(
  "prepare refuses until every mentioned issue, direct commit and revert is decided, and resolves nothing by itself",
  () => {
    const r = create();
    r.issue(7, "Broken thing");
    const fix = r.land("fix: it", "Fixes #7", () => r.write({ "src/a.ts": "1\n" }));
    const revert = r.land('Revert "fix: it"', `This reverts commit ${fix.commit}.`, () =>
      rmSync(join(r.clone, "src/a.ts")),
    );
    r.write({ "src/b.ts": "2\n" });
    r.local("add", ".");
    r.local("commit", "-q", "-m", "Pushed directly");
    r.local("push", "-q", "origin", "develop");
    const direct = r.local("rev-parse", "HEAD");
    // An open pull request that contains the pushed commit did not merge it.
    r.update((state) => {
      const merged = state.pulls.find((pull) => pull.number === fix.number)!;
      state.pulls.push({ ...merged, number: 5, headSha: direct, state: "open", mergeCommit: null });
    });
    const reviewedCommits = [
      { commit: revert.commit, note: "Takes the fix back." },
      { commit: direct, note: "Harmless." },
    ];
    const related = [{ number: 7, reason: "Reverted." }];
    const attempt = (scope: Record<string, unknown>) => r.release("prepare", "0.2.0", ...inputs(r, scope));

    refused(r.release("prepare", "0.2.0"), "0.2.0 still needs");
    refused(attempt({ reviewedCommits }), "whether these issues are resolved or related: #7");
    refused(attempt({ related, reviewedCommits: [reviewedCommits[1]] }), `${revert.commit} "Revert "fix: it" (#`);
    refused(attempt({ related, reviewedCommits: [reviewedCommits[0]] }), `${direct} "Pushed directly"`);
    refused(
      attempt({ related, reviewedCommits: [...reviewedCommits, { commit: fix.commit, note: "Fine." }] }),
      "names commits that need no review",
    );
    const resolve = (number: number, more = {}) =>
      attempt({ related, reviewedCommits, resolved: [{ number, kind: "fix", ...more }] });
    refused(resolve(7), "lists #7 twice");
    refused(resolve(fix.number), `#${fix.number} is a pull request, not an issue`);
    refused(resolve(999), "#999 does not exist");
    const relate = (number: number) =>
      attempt({ related: [...related, { number, reason: "Typed wrong." }], reviewedCommits });
    refused(relate(fix.number), `#${fix.number} is a pull request, not an issue`);
    refused(relate(999), "#999 does not exist");
    r.issue(12, "Not mentioned");
    refused(resolve(12), "No included pull request mentions #12");
    refused(resolve(12, { pullRequests: [5] }), "#12 names #5, which is not in this release");
    refused(attempt({ related, reviewedCommits, solved: [] }), "unknown field solved");
    expect(r.remote("for-each-ref", "refs/heads/release")).toBe("");
    expect(r.local("for-each-ref", "refs/heads/release")).toBe("");

    ok(resolve(12, { pullRequests: [fix.number] }));
    const manifest = manifestOf(r, "release/0.2.0", "0.2.0");
    expect(manifest.issues.resolved.map((issue: { number: number }) => issue.number)).toEqual([12]);
    expect(manifest.reviewedCommits).toEqual([
      { ...reviewedCommits[0], subject: `Revert "fix: it" (#${revert.number})` },
      { ...reviewedCommits[1], subject: "Pushed directly" },
    ]);
  },
  timeout,
);

test(
  "prepare refuses a used or older version, unreleased main changes, a missing sync, a dirty tree and closing words",
  () => {
    const r = create();
    for (const version of ["0.1.0", "0.0.9"])
      refused(r.release("prepare", version), version === "0.1.0" ? "already exists on origin" : "is not newer than");
    for (const version of ["v0.2.0", "0.2", "0.2.0-rc.1", "01.2.0"])
      refused(r.release("prepare", version), "is not a release version");
    refused(r.release("prepare", "0.2.0", ...inputs(r, {}, "### Fixed\n")), "release notes of 0.2.0 are empty");
    refused(
      r.release("prepare", "0.2.0", ...inputs(r, {}, "Fixes #7.")),
      'close issues before the release: "Fixes #7"',
    );
    r.write({ "stray.txt": "x" });
    refused(r.release("prepare", "0.2.0"), "The working tree is not clean");
    rmSync(join(r.clone, "stray.txt"));

    // develop without the sync of the last release.
    const synced = r.remote("rev-parse", "develop");
    r.remote("update-ref", "refs/heads/develop", r.remote("rev-parse", "develop^1"));
    refused(r.release("prepare", "0.2.0", ...inputs(r)), "develop does not contain v0.1.0");
    r.remote("update-ref", "refs/heads/develop", synced);

    // A commit on main that no release contains.
    const extra = r.remote("commit-tree", "main^{tree}", "-p", "main", "-m", "Hotfix");
    r.remote("update-ref", "refs/heads/main", extra);
    refused(r.release("prepare", "0.2.0", ...inputs(r)), "is not the released v0.1.0");
    expect(r.local("for-each-ref", "refs/heads/release")).toBe("");
  },
  timeout,
);

test(
  "a prepared candidate is resumed only when identical, keeps its develop source, and never replaces a branch",
  () => {
    const r = create();
    r.land("feat: one", "Text.", () => r.write({ "src/one.ts": "1\n" }));
    const decided = inputs(r);
    ok(r.release("prepare", "0.2.0", ...decided));
    const candidate = r.local("rev-parse", "release/0.2.0");
    const source = r.remote("rev-parse", "develop");

    // Later develop work belongs to the next release.
    r.land("feat: two", "Text.", () => r.write({ "src/two.ts": "2\n" }));
    expect(ok(r.release("prepare", "0.2.0")).stdout).toContain(`already holds the verified candidate ${candidate}`);
    expect(ok(r.release("prepare", "0.2.0", ...decided)).stdout).toContain(
      `already holds this candidate: ${candidate}`,
    );
    expect(manifestOf(r, "release/0.2.0", "0.2.0").source).toBe(source);
    refused(
      r.release("prepare", "0.2.0", ...inputs(r, {}, "Other notes.")),
      "with another scope or notes; delete the branch",
    );
    expect(r.local("rev-parse", "release/0.2.0")).toBe(candidate);

    // Somebody else's branch of that name.
    r.remote("update-ref", "refs/heads/release/0.2.0", source);
    refused(r.release("promote", "0.2.0"), `is ${candidate} here and ${source} on origin`);
    r.local("branch", "-D", "release/0.2.0");
    refused(r.release("prepare", "0.2.0", ...decided), `${source} has no releases/0.2.0.json`);
    expect(r.remote("rev-parse", "release/0.2.0")).toBe(source);
    expect(r.writes()).toEqual([]);
  },
  timeout,
);

test(
  "promote refuses a candidate that differs from its develop source in anything but the release metadata",
  () => {
    const r = create();
    r.land("feat: one", "Text.", () => r.write({ "src/one.ts": "1\n" }));
    ok(r.release("prepare", "0.2.0", ...inputs(r)));
    const candidate = r.local("rev-parse", "release/0.2.0");
    const manifest = manifestOf(r, candidate, "0.2.0");
    const tampered = (files: Record<string, string>, message: string) => {
      r.local("checkout", "-q", "release/0.2.0");
      r.write(files);
      r.local("add", "-A");
      r.local("commit", "-q", "--amend", "--no-edit");
      r.local("checkout", "-q", "develop");
      refused(r.release("promote", "0.2.0"), message);
      r.local("branch", "-f", "release/0.2.0", candidate);
    };
    const written = (change: Record<string, unknown>) => ({
      "releases/0.2.0.json": `${JSON.stringify({ ...manifest, ...change }, null, 2)}\n`,
    });
    const plus = "plus the release metadata of 0.2.0";
    tampered({ "src/one.ts": "changed\n" }, plus);
    tampered({ "src/extra.ts": "extra\n" }, plus);
    tampered({ "package.json": r.local("show", `${candidate}:package.json`).replace('"parang"', '"other"') }, plus);
    tampered({ "CHANGELOG.md": `${r.local("show", `${candidate}:CHANGELOG.md`)}\nOld entry edited.\n` }, plus);
    tampered({ "releases/0.2.0.json": JSON.stringify(manifest) }, "was edited by hand");
    tampered(written({ pullRequests: [] }), "does not list exactly the develop commits since v0.1.0");
    tampered(written({ version: "0.3.0" }), "is the manifest of 0.3.0");
    tampered(
      written({ previous: { ...manifest.previous, source: r.remote("rev-parse", "develop") } }),
      "v0.1.0 was made from",
    );

    r.local("checkout", "-q", "release/0.2.0");
    r.local("commit", "-q", "--allow-empty", "-m", "Second");
    r.local("checkout", "-q", "develop");
    refused(r.release("promote", "0.2.0"), "is not one commit on top of the pinned main");
    expect(r.remote("for-each-ref", "refs/heads/release")).toBe("");
    expect(r.writes()).toEqual([]);
  },
  timeout,
);

test(
  "promote opens one pull request, recovers from a lost response, and shows the merge command only when every gate holds",
  () => {
    const r = create();
    r.land("feat: one", "Text.", () => r.write({ "src/one.ts": "1\n" }));
    refused(r.release("promote", "0.2.0"), "There is no release/0.2.0; run prepare 0.2.0 first");
    ok(r.release("prepare", "0.2.0", ...inputs(r)));
    const candidate = r.local("rev-parse", "release/0.2.0");
    r.update((state) => {
      state.failures.push({ match: "^POST .*pulls$", stderr: "HTTP 502", lost: true, times: 1 });
    });
    // The pull request was made although the answer never came.
    ok(r.release("promote", "0.2.0"));
    expect(r.writes()).toHaveLength(1);
    expect(r.remote("rev-parse", "release/0.2.0")).toBe(candidate);

    // Another checkout, without the local branch, continues.
    r.local("branch", "-D", "release/0.2.0");
    const open = ok(r.release("promote", "0.2.0")).stdout;
    expect(open).toContain("Not ready to merge");
    expect(open).not.toContain("gh pr merge");
    expect(r.writes()).toHaveLength(1);
    const pull = r.state().pulls.find((entry) => entry.headRef === "release/0.2.0")!;
    expect(pull).toMatchObject({ base: "main", title: "Release 0.2.0", headSha: candidate });

    // Evidence of something else: a manual run, a review of another head, and the same text from another account.
    r.update((state) => {
      state.runs.push(r.ciRun(candidate, "workflow_dispatch", pull.headRef, "success"));
      state.runs.push(r.ciRun(candidate, "push", pull.headRef, "success"));
      state.reviews[pull.number] = [
        r.review(r.remote("rev-parse", "develop"), "APPROVED"),
        r.review(candidate, "APPROVED", "stranger"),
      ];
    });
    const unrelated = ok(r.release("promote", "0.2.0")).stdout;
    expect(unrelated.match(/^ {2}pending/gm)).toHaveLength(5);

    r.passGates(pull.number, { verdict: "CHANGES REQUESTED" });
    expect(ok(r.release("promote", "0.2.0")).stdout).toContain("action_required Parang review: CHANGES REQUESTED");
    r.passGates(pull.number, { gitGuardian: "neutral" });
    const say = (login: string, body: string) =>
      r.update((state) => {
        state.pullComments[pull.number] = [...(state.pullComments[pull.number] ?? []), { login, body }];
      });
    say("stranger", `${candidate} was not scanned.`);
    say("fixture", "An earlier head was not scanned.");
    const undisclosed = ok(r.release("promote", "0.2.0")).stdout;
    expect(undisclosed).toContain("action_required GitGuardian Security Checks: neutral, NOT scanned");
    expect(undisclosed).not.toContain("gh pr merge");
    // The command it prints is what it waits for.
    say("fixture", new RegExp(`gh pr comment ${pull.number} .*--body '([^']+)'`).exec(undisclosed)![1]!);

    // Withdrawing the only approval takes the gate back.
    const dismiss = (state: string) =>
      r.update((current) => {
        for (const review of current.reviews[pull.number]!) if (review.body.includes("APPROVED")) review.state = state;
      });
    dismiss("DISMISSED");
    expect(ok(r.release("promote", "0.2.0")).stdout).not.toContain("gh pr merge");
    dismiss("COMMENTED");
    const ready = ok(r.release("promote", "0.2.0")).stdout;
    expect(ready).toContain("neutral, NOT scanned, disclosed on the pull request");
    expect(ready).toContain(
      `gh pr merge ${pull.number} --repo fixture/parang --squash --match-head-commit ${candidate} --subject 'Release 0.2.0 (#${pull.number})'`,
    );
    r.update((state) => {
      state.runs.push(r.ciRun(candidate, "pull_request", pull.headRef, "failure"));
    });
    expect(ok(r.release("promote", "0.2.0")).stdout).toContain("failed          Test (arm64): failure");
    expect(r.writes()).toHaveLength(1);
  },
  timeout,
);

test(
  "promote refuses a pull request that would close issues early, a moved head and a moved main",
  () => {
    const r = create();
    r.land("feat: one", "Text.", () => r.write({ "src/one.ts": "1\n" }));
    const { number, candidate } = promoted(r, "0.2.0");
    r.passGates(number);
    const original = r.state().pulls.find((pull) => pull.number === number)!;
    const edit = (change: Partial<typeof original>) =>
      r.update((state) => {
        Object.assign(state.pulls.find((pull) => pull.number === number)!, original, change);
      });
    edit({ body: `${original.body}\nCloses fixture/parang#7` });
    refused(r.release("promote", "0.2.0"), '"Closes fixture/parang#7"');
    edit({});
    r.update((state) => {
      state.closing[number] = [7];
    });
    refused(r.release("promote", "0.2.0"), "would close #7 before the release");
    r.update((state) => {
      state.closing = {};
    });
    edit({ body: "Rewritten." });
    expect(ok(r.release("promote", "0.2.0")).stdout).toContain("Its title or body was edited");
    edit({ headSha: r.remote("rev-parse", "develop") });
    refused(r.release("promote", "0.2.0"), `not at the candidate ${candidate}`);
    edit({});

    const extra = r.remote("commit-tree", "main^{tree}", "-p", "main", "-m", "Hotfix");
    r.remote("update-ref", "refs/heads/main", extra);
    refused(r.release("promote", "0.2.0"), "is not the released v0.1.0");
  },
  timeout,
);

test(
  "after the merge the promotion is found without its branch, and only with the candidate's exact tree",
  () => {
    const r = create();
    r.land("feat: one", "Text.", () => r.write({ "src/one.ts": "1\n" }));
    const { number } = promoted(r, "0.2.0");
    r.local("branch", "-D", "release/0.2.0");
    const main = r.remote("rev-parse", "main");
    r.mergePromotion(number, { tree: "develop^{tree}" });
    refused(r.release("promote", "0.2.0"), "does not have the tree of the approved candidate");

    r.remote("update-ref", "refs/heads/main", main);
    r.remote("update-ref", "refs/heads/release/0.2.0", `refs/pull/${number}/head`);
    const commit = r.mergePromotion(number);
    r.land("feat: two", "Text.", () => r.write({ "src/two.ts": "2\n" }));
    expect(ok(r.release("promote", "0.2.0")).stdout).toContain(`was merged as ${commit}`);
    expect(r.remote("for-each-ref", "refs/heads/release")).toBe("");
    expect(r.writes()).toHaveLength(1);
  },
  timeout,
);

test(
  "an unreadable GitHub or origin is reported as unavailable, not as a refused release",
  () => {
    const r = create();
    r.land("feat: one", "Text.", () => r.write({ "src/one.ts": "1\n" }));
    r.update((state) => {
      state.failures.push({ match: "commits/.*/pulls", stderr: "HTTP 503", times: 1 });
    });
    const github = r.release("prepare", "0.2.0", ...inputs(r));
    expect(github.code).toBe(4);
    expect(github.stderr).toStartWith("release: unavailable: ");
    r.local("remote", "set-url", "origin", join(scratch, "nowhere.git"));
    expect(r.release("prepare", "0.2.0").code).toBe(4);
    expect(readFileSync(join(r.clone, "package.json"), "utf8")).toContain('"version": "0.1.0"');
  },
  timeout,
);

test(
  "an upper layer of a merged stack belongs to the release although its base is not develop",
  () => {
    const r = create();
    r.issue(7, "Broken thing");
    const lower = r.land("feat: lower", "Text.", () => r.write({ "src/lower.ts": "\n" }));
    const upper = r.land("fix: upper", `For #7, after #${lower.number}`, () => r.write({ "src/upper.ts": "\n" }));
    r.update((state) => {
      state.pulls.find((pull) => pull.number === upper.number)!.base = "feature-lower";
    });
    ok(r.release("prepare", "0.2.0", ...inputs(r, { resolved: [{ number: 7, kind: "fix" }] })));
    const manifest = manifestOf(r, "release/0.2.0", "0.2.0");
    expect(manifest.pullRequests.map((pull: { number: number }) => pull.number)).toEqual([lower.number, upper.number]);
    expect(manifest.issues.resolved[0].pullRequests).toEqual([upper.number]);
  },
  timeout,
);

test(
  "a sync that carries an edit of its own is reviewed, and a candidate made before another release is not promoted",
  () => {
    const r = create();
    r.land("feat: one", "Text.", () => r.write({ "src/one.ts": "1\n" }));
    ok(r.release("prepare", "0.3.0", ...inputs(r)));
    const { number } = promoted(r, "0.2.0");
    const commit = r.mergePromotion(number);
    r.remote("tag", "-a", "v0.2.0", "-m", "parang v0.2.0", commit);
    r.local("fetch", "-q", "origin", "--tags");
    r.local("checkout", "-q", "develop");
    const before = r.local("rev-parse", "develop");
    const sync = (edit: () => void) => {
      r.local("reset", "-q", "--hard", before);
      r.local("merge", "-q", "--no-ff", "--no-commit", "v0.2.0");
      edit();
      r.local("add", "-A");
      r.local("commit", "-q", "-m", "chore: sync main after 0.2.0");
      r.local("push", "-q", "--force", "origin", "develop");
    };
    const replace = (path: string, from: string, to: string) => () => {
      const text = readFileSync(join(r.clone, path), "utf8");
      expect(text).toContain(from);
      r.write({ [path]: text.replace(from, to) });
    };
    sync(() => undefined);
    for (const command of ["promote", "prepare"])
      refused(r.release(command, "0.3.0"), `main moved to ${commit} after release/0.3.0 was prepared`);
    r.local("branch", "-D", "release/0.3.0");
    expect(ok(r.release("prepare", "0.3.0", "--dry-run")).stdout).not.toContain("sync main");
    for (const edit of [
      () => r.write({ "src/smuggled.ts": "\n" }),
      replace("package.json", '"version"', '"sideEffects": true, "version"'),
      replace("releases/0.2.0.json", "No migration", "A migration"),
    ]) {
      sync(edit);
      refused(
        r.release("prepare", "0.3.0", ...inputs(r)),
        `no reviewedCommits entry for ${r.local("rev-parse", "develop")} "chore: sync main after 0.2.0"`,
      );
    }
  },
  timeout,
);

test(
  "release notes that would end their own changelog section are refused by name",
  () => {
    const r = create();
    for (const line of ["## Highlights", "[docs]: https://example.invalid"])
      refused(r.release("prepare", "0.2.0", ...inputs(r, {}, `- A fix.\n\n${line}\n`)), JSON.stringify(line));
  },
  timeout,
);

test(
  "an issue named only on the pull request, and not in its squash message, has to be decided too",
  () => {
    const r = create();
    for (const number of [7, 8]) r.issue(number, `Issue ${number}`);
    const { number } = r.land("fix: thing", "Text.", () => r.write({ "src/one.ts": "\n" }));
    r.update((state) => {
      const pull = state.pulls.find((entry) => entry.number === number)!;
      pull.title = "fix: thing of #7";
      pull.body = "Text.\n\nFor #8";
    });
    const listed = ok(r.release("prepare", "0.2.0", "--dry-run")).stdout;
    expect(listed).toContain(`#7 Issue 7 (from #${number})`);
    expect(listed).toContain(`#8 Issue 8 (from #${number})`);
  },
  timeout,
);

test("references are found in every form GitHub links, and only those of this repository", () => {
  const found = (text: string) => [...referencedNumbers(text, "own/repo")];
  expect(found("Fixes #160/#161, (#2) and #3.")).toEqual([160, 161, 2, 3]);
  expect(found("https://github.com/own/repo/issues/7#issuecomment-1 https://github.com/Own/Repo/pull/8")).toEqual([
    7, 8,
  ]);
  expect(found("own/repo#9 GH-10")).toEqual([9, 10]);
  expect(found("other/repo#1 https://github.com/other/repo/issues/2 &#39; word#4 #5th")).toEqual([]);
});

test("reverts are recognized by title, by commit across a line break, and by GitHub's button", () => {
  for (const message of [
    'Revert "x" (#3)',
    "Undo x\n\nThis reverts\ncommit 0123456789abcdef.",
    "Undo x\n\nReverts own/repo#12",
    "Undo x\n\nReverts #12",
  ])
    expect(isRevert(message)).toBe(true);
  expect(isRevert("Keep the reverts page\n\nIt reverts to the default on #blur.")).toBe(false);
});

test("a promotion quotes pull request titles without closing anything, and refuses closing words written for it", () => {
  const sha = "a".repeat(40);
  const body = (title: string, compatibility = "None.") =>
    promotionBody({
      commit: sha,
      tree: sha,
      notes: "Notes.",
      manifest: {
        schema: 1,
        repository: "own/repo",
        version: "0.2.0",
        date: "2026-12-13",
        previous: { tag: "v0.1.0", commit: sha, source: sha },
        mainBase: sha,
        source: sha,
        pullRequests: [{ number: 3, title, commit: sha }],
        reviewedCommits: [],
        issues: { resolved: [], related: [] },
        compatibility,
      },
    });
  expect(body("Fixes #7 for good")).toContain("- #3 Fixes `#7` for good");
  for (const text of ["closes #7", "Resolved: own/repo#7", "fix https://github.com/own/repo/issues/7", "Fixes GH-7"])
    expect(() => body("Title", text)).toThrow("would make GitHub close issues");
});
