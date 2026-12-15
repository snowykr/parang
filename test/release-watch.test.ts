import { afterAll, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReleaseRepository, type Result } from "./fixtures/release-repository.js";

const scratch = mkdtempSync(join(tmpdir(), "parang-watch-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const timeout = 120_000;

let repositories = 0;
function create(): ReleaseRepository {
  const r = new ReleaseRepository(join(scratch, `r${++repositories}`));
  r.issue(7, "Broken thing");
  r.land("fix: thing", "For #7", () => r.write({ "src/one.ts": "1\n" }));
  return r;
}
const scope = { resolved: [{ number: 7, kind: "fix" }] };
const fullScope = { related: [], reviewedCommits: [], compatibility: "No migration.", ...scope };

function ok(result: Result): Result {
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
  return result;
}

/** One look from a checkout that has nothing but origin, which must not change anything. */
function look(r: ReleaseRepository, version = "0.2.0") {
  const before = r.snapshot();
  const result = r.release("watch", version, "--json");
  expect(result.stderr).toBe("");
  expect(r.snapshot()).toBe(before);
  const status = JSON.parse(result.stdout);
  expect(status.exitCode).toBe(result.code);
  const step = status.steps.find((entry: { id: string }) => entry.id === status.next);
  return { ...status, code: result.code, step };
}

const prepared = (r: ReleaseRepository) =>
  ok(r.release("prepare", "0.2.0", "--scope", r.input("s.json", fullScope), "--notes", r.input("n.md", "- Fixed.")));
const tagObject = (r: ReleaseRepository) => r.remote("for-each-ref", "--format=%(objectname)", "refs/tags/v0.2.0");
const releases = (r: ReleaseRepository) => r.state().releases.filter((release) => release.tag === "v0.2.0");
const fail = (r: ReleaseRepository, match: string, lost: boolean, times = 1) =>
  r.update((state) => {
    state.failures = [{ match, stderr: "HTTP 502", lost, times }];
  });

test(
  "every stage of a release is shown from a fresh checkout, and resume does only the steps that need no decision",
  () => {
    const r = create();
    expect(look(r)).toMatchObject({ code: 5, published: false, next: "candidate", step: { action: "prepare 0.2.0" } });
    prepared(r);
    expect(look(r)).toMatchObject({ code: 5, next: "promotion", step: { action: "promote 0.2.0" } });

    // The branch arrived and the pull request did not.
    fail(r, "^POST .*pulls$", false);
    expect(r.release("promote", "0.2.0").code).toBe(3);
    r.reclone();
    expect(look(r)).toMatchObject({ code: 5, next: "promotion", step: { retry: "open-promotion" } });
    const idle = r.snapshot();
    expect(r.release("resume", "0.2.0", "--dry-run").stdout).toContain("Dry run: would open the pull request");
    expect(r.snapshot()).toBe(idle);
    // Nothing about the release is in the checkout, so its state does not matter.
    r.write({ "notes.txt": "unrelated\n" });
    expect(r.release("resume", "0.2.0").code).toBe(6);
    rmSync(join(r.clone, "notes.txt"));
    const { number } = r.state().pulls.at(-1)!;
    const setPull = (state: string) =>
      r.update((current) => {
        current.pulls.find((pull) => pull.number === number)!.state = state;
      });
    setPull("closed");
    expect(look(r)).toMatchObject({ code: 5, next: "promotion", step: { state: "action_required" } });
    expect(look(r).step.detail).toBe(`#${number} was closed without a merge`);
    expect(r.release("resume", "0.2.0").code).toBe(5);
    expect(r.state().pulls.at(-1)!.number).toBe(number);
    setPull("open");
    r.update((state) => {
      state.closing[number] = [7];
    });
    expect(look(r)).toMatchObject({ code: 1, next: "promotion", step: { state: "failed" } });
    r.update((state) => {
      state.closing = {};
    });
    expect(look(r)).toMatchObject({ code: 6, next: "promotion", step: { state: "pending" } });

    r.passGates(number, { gitGuardian: "neutral" });
    expect(look(r)).toMatchObject({ code: 5, next: "promotion", step: { state: "action_required" } });
    expect(look(r).step.action).toBe("promote 0.2.0 prints the comment that discloses the missing scan");
    // The comment does not repair a red check, and is not all that a requested change needs.
    const gates = r.state();
    r.update((state) => {
      state.runs.at(-1)!.jobs[0]!.conclusion = "failure";
    });
    expect(look(r)).toMatchObject({ code: 1, next: "promotion", step: { state: "failed" } });
    expect(look(r).step.action).toBeUndefined();
    r.update((state) => Object.assign(state, gates));
    r.passGates(number, { gitGuardian: "neutral", verdict: "CHANGES_REQUESTED" });
    expect(look(r)).toMatchObject({ code: 5, next: "promotion", step: { state: "action_required" } });
    expect(look(r).step.action).toBeUndefined();
    r.update((state) => Object.assign(state, gates));
    r.passGates(number);
    const gated = look(r);
    expect(gated).toMatchObject({ code: 5, next: "merge", identity: { promotion: number } });
    const writes = r.writes().length;
    // Merging is never resumed.
    expect(r.release("resume", "0.2.0").code).toBe(5);
    expect(r.writes()).toHaveLength(writes);

    const commit = r.mergePromotion(number);
    const ci = r.state().runs;
    r.update((state) => {
      state.runs = state.runs.filter((run) => run.headSha !== commit);
    });
    expect(look(r)).toMatchObject({ code: 6, next: "main-ci", identity: { commit } });
    r.update((state) => {
      state.runs = [...state.runs, r.ciRun(commit, "push", "main", "failure")];
    });
    expect(look(r)).toMatchObject({ code: 1, next: "main-ci", published: false });
    r.update((state) => {
      state.runs = ci;
    });
    const beyond = r.remote("commit-tree", `${commit}^{tree}`, "-p", commit, "-m", "Beyond");
    r.remote("update-ref", "refs/heads/main", beyond);
    expect(look(r)).toMatchObject({ code: 1, next: "tag", published: false, step: { state: "failed" } });
    r.remote("update-ref", "refs/heads/main", commit);
    // Neither is a first publication.
    expect(look(r)).toMatchObject({ code: 5, next: "tag", step: { action: "publish 0.2.0" } });
    expect(r.release("resume", "0.2.0").code).toBe(5);
    expect(tagObject(r)).toBe("");

    ok(r.release("publish", "0.2.0"));
    // The run of another version says nothing about this one.
    r.update((state) => {
      state.runs.push({
        ...r.ciRun("", "push", "", "failure"),
        path: ".github/workflows/release.yml",
        title: "Release v0.1.0",
      });
    });
    expect(look(r)).toMatchObject({ code: 5, next: "release", published: false, step: { retry: "dispatch-release" } });
    expect(r.release("resume", "0.2.0").stdout).toContain("Started https://github.test/run/");
    expect(look(r)).toMatchObject({ code: 6, next: "release", step: { detail: expect.stringContaining("queued") } });
    const started = r.writes().length;
    r.update((state) => {
      state.runs.at(-1)!.status = "in_progress";
    });
    expect(r.release("resume", "0.2.0").code).toBe(6);
    expect(r.writes()).toHaveLength(started);
    r.update((state) => {
      state.runs.at(-1)!.status = "queued";
    });
    for (const result of r.runReleaseWorkflow("0.2.0")) ok(result);

    const published = look(r);
    expect(published).toMatchObject({ code: 5, published: true, complete: false, next: "develop" });
    expect(published.identity.release).toBe(releases(r)[0]!.id);
    const develop = r.remote("rev-parse", "develop");
    // Between the release and the last job of its workflow there is only waiting to do.
    const last = r.remote("rev-parse", "backmerge/0.2.0");
    r.remote("update-ref", "-d", "refs/heads/backmerge/0.2.0");
    r.update((state) =>
      Object.assign(state.runs.at(-1)!, { title: "Release", status: "in_progress", event: "push", headSha: commit }),
    );
    expect(look(r)).toMatchObject({ code: 6, next: "develop" });
    r.update((state) => {
      state.runs.at(-1)!.title = "Release v0.2.0";
    });
    const setRun = (status: string) =>
      r.update((state) => {
        state.runs.at(-1)!.status = status;
      });
    setRun("in_progress");
    expect(look(r)).toMatchObject({ code: 6, published: true, next: "develop" });
    setRun("completed");
    r.remote("update-ref", "refs/heads/backmerge/0.2.0", last);
    expect(r.release("resume", "0.2.0").stdout).toContain("Review: ");
    const sync = r.remote("rev-parse", "backmerge/0.2.0");
    expect(look(r)).toMatchObject({ code: 5, step: { action: `backmerge 0.2.0 --apply ${sync}` } });
    r.release("resume", "0.2.0");
    expect(r.remote("rev-parse", "develop")).toBe(develop);
    ok(r.release("backmerge", "0.2.0", "--apply", sync));

    r.reclone();
    expect(look(r)).toMatchObject({ code: 0, published: true, complete: true, next: null });
    const done = r.snapshot();
    ok(r.release("resume", "0.2.0"));
    expect(r.snapshot()).toBe(done);
  },
  timeout,
);

test(
  "a candidate that another release overtook has to be prepared again, whatever its gates say",
  () => {
    const r = create();
    ok(r.release("prepare", "0.3.0", "--scope", r.input("s.json", fullScope), "--notes", r.input("n.md", "- Three.")));
    ok(r.release("promote", "0.3.0"));
    r.passGates(r.state().pulls.at(-1)!.number);
    expect(look(r, "0.3.0")).toMatchObject({ code: 5, next: "merge" });
    r.ship("0.2.0", scope);
    r.publish("0.2.0");
    const overtaken = look(r, "0.3.0");
    expect(overtaken).toMatchObject({ code: 1, published: false, next: "candidate" });
    r.sync("0.2.0");
    expect(look(r, "0.3.0").step.detail).toContain("after release/0.3.0 was prepared; delete the branch");
    // The overtaken one is complete apart from its own issues.
    expect(look(r)).toMatchObject({ published: true, next: "issues" });
  },
  timeout,
);

test(
  "another version's backmerge does not occupy publication or reconciliation",
  () => {
    const r = create();
    r.ship("0.2.0", scope);
    ok(r.release("publish", "0.2.0"));
    r.update((state) =>
      state.runs.push({
        ...r.ciRun("", "push", "v0.1.0", ""),
        path: ".github/workflows/release.yml",
        title: "Release v0.1.0",
        status: "in_progress",
        conclusion: null,
        jobs: [
          { name: "Publish", status: "completed", conclusion: "success" },
          { name: "Backmerge branch", status: "in_progress", conclusion: null },
          { name: "Issues / Reconcile", status: "queued", conclusion: null },
        ],
      }),
    );
    expect(look(r).step.retry).toBe("dispatch-release");
    expect(r.release("resume", "0.2.0").stdout).toContain("Started https://github.test/run/");
    r.update((state) => {
      Object.assign(state.runs.at(-1)!, { status: "completed", conclusion: "failure" });
    });
    ok(r.workflow("publish-release", "0.2.0"));
    expect(look(r).code).toBe(6);
    r.update((state) => {
      Object.assign(state.runs.at(-2)!.jobs[2]!, { status: "completed", conclusion: "success" });
    });
    expect(look(r).step.retry).toBe("dispatch-issues");
    expect(r.release("resume", "0.2.0").stdout).toContain("Started https://github.test/run/");
  },
  timeout,
);

test(
  "resume waits for another version or a legacy run in each shared workflow without dispatching",
  () => {
    const r = create();
    r.ship("0.2.0", scope);
    ok(r.release("publish", "0.2.0"));
    for (const [step, workflow, name] of [
      ["release", "release.yml", "Release"],
      ["issues", "release-issues.yml", "Release issues"],
    ] as const) {
      r.update((state) => {
        for (let i = 0; i < 100; i++)
          state.runs.push({
            ...r.ciRun("", "push", "main", "success"),
            path: `.github/workflows/${workflow}`,
            title: `${name} v0.1.0`,
          });
      });
      for (const [title, status] of [
        [`${name} v0.1.0`, "waiting"],
        [`${name}\x1b[2J`, "in_progress"],
      ] as const) {
        r.update((state) => {
          state.runs.push({
            ...r.ciRun("", "workflow_dispatch", "main", ""),
            path: `.github/workflows/${workflow}`,
            title,
            status,
            conclusion: null,
            jobs: [{ name: step === "release" ? "Publish" : "Reconcile", status, conclusion: null }],
          });
        });
        const before = r.state().runs;
        const writes = r.writes().length;
        const waiting = look(r);
        expect(waiting).toMatchObject({ code: 6, next: step, step: { state: "pending" } });
        expect(waiting.step.retry).toBeUndefined();
        const resumed = r.release("resume", "0.2.0");
        expect(resumed.code).toBe(6);
        expect(resumed.stdout).not.toContain("\x1b[2J");
        expect(r.writes()).toHaveLength(writes);
        expect(r.state().runs).toEqual(before);
        r.update((state) => {
          Object.assign(state.runs.at(-1)!, { status: "completed", conclusion: "success" });
        });
      }
      expect(look(r).step.retry).toBe(`dispatch-${step}`);
      if (step === "release") ok(r.workflow("publish-release", "0.2.0"));
    }
  },
  timeout,
);

test(
  "interrupted publication and issue updates are finished once, without a second tag, release or comment",
  () => {
    const r = create();
    r.ship("0.2.0", scope);
    r.reclone();
    ok(r.release("publish", "0.2.0"));
    const object = tagObject(r);
    // The release exists, the job lost the answer and every look at it, and nothing after it ran.
    r.update((state) => {
      state.failures = [
        { match: "^POST .*releases$", stderr: "HTTP 502", lost: true, times: 1 },
        { match: "^GET .*releases/tags", stderr: "HTTP 502", times: 50 },
      ];
    });
    expect(r.runReleaseWorkflow("0.2.0")[0]!.code).not.toBe(0);
    r.update((state) => {
      state.failures = [];
    });
    expect(releases(r)).toHaveLength(1);
    expect(look(r)).toMatchObject({ code: 1, published: true, next: "issues", step: { retry: "dispatch-issues" } });

    expect(r.release("resume", "0.2.0").code).toBe(6);
    fail(r, "^PATCH .*issues/7$", false);
    expect(r.runIssuesWorkflow("0.2.0")[0]!.code).toBe(3);
    const half = look(r);
    expect(half).toMatchObject({ code: 1, published: true, next: "issues" });
    expect(half.step.items).toEqual([{ name: "#7", state: "todo", detail: "close as completed" }]);
    expect(r.release("resume", "0.2.0").code).toBe(6);
    ok(r.runIssuesWorkflow("0.2.0")[0]!);
    expect(r.state().issues[7]).toMatchObject({ state: "closed" });
    expect(r.state().issues[7]!.comments).toHaveLength(1);
    expect(look(r)).toMatchObject({ code: 5, next: "develop" });
    expect(tagObject(r)).toBe(object);
    expect(releases(r)).toHaveLength(1);
  },
  timeout,
);

test(
  "an unreadable GitHub or origin is not a failed release, and contradictions are never retried",
  () => {
    const r = create();
    const { commit } = r.ship("0.2.0", scope);
    r.publish("0.2.0");
    fail(r, "", false, 100);
    const dark = look(r);
    expect(dark).toMatchObject({ code: 4, published: null, step: { state: "unavailable" } });
    expect(r.release("resume", "0.2.0").code).toBe(4);
    // The release can be read and only the issues cannot.
    fail(r, "issues/7", false, 100);
    expect(look(r)).toMatchObject({ code: 4, published: true, next: "issues" });
    r.update((state) => {
      state.failures = [];
    });
    const url = r.local("remote", "get-url", "origin");
    r.local("remote", "set-url", "origin", join(scratch, "nowhere.git"));
    const result = r.release("watch", "0.2.0", "--json");
    expect(result.code).toBe(4);
    expect(JSON.parse(result.stdout)).toMatchObject({ published: null, complete: false });
    r.local("remote", "set-url", "origin", url);

    // A release by hand, then a tag on another commit.
    const good = r.state();
    r.update((state) => {
      for (const release of state.releases) if (release.tag === "v0.2.0") release.body = "By hand.";
    });
    const writes = r.writes().length;
    expect(look(r)).toMatchObject({ code: 1, published: null, next: "release", step: { state: "failed" } });
    expect(r.release("resume", "0.2.0").code).toBe(1);
    r.update((state) => Object.assign(state, good));
    r.remote("tag", "-d", "v0.2.0");
    r.remote("tag", "-a", "v0.2.0", "-m", "Elsewhere", `${commit}^`);
    expect(look(r)).toMatchObject({ code: 1, published: null, next: "tag", step: { state: "failed" } });
    expect(r.release("resume", "0.2.0").code).toBe(1);
    expect(r.writes()).toHaveLength(writes);
    // A version published before releases were recorded, and one nobody started.
    expect(look(r, "0.1.0")).toMatchObject({ code: 1, published: null, next: "promotion" });
    expect(look(r, "0.9.0").published).toBe(false);
  },
  timeout,
);

test(
  "a blocked backmerge leaves the release published, and simultaneous resumes make one branch and one pull request",
  async () => {
    const r = create();
    r.ship("0.2.0", scope);
    r.publish("0.2.0");
    ok(r.workflow("issues", "0.2.0"));
    r.land("feat: later", "Text.", () => r.write({ "src/later.ts": "\n" }));
    for (const result of await r.concurrently(3, "resume", "0.2.0")) {
      expect(result.stderr).toBe("");
      expect(result.code).toBe(6);
    }
    const pulls = () => r.state().pulls.filter((pull) => pull.headRef === "backmerge/0.2.0");
    expect(pulls()).toHaveLength(1);
    expect(look(r)).toMatchObject({ code: 6, published: true, next: "develop" });
    r.passGates(pulls()[0]!.number, { gitGuardian: "neutral" });
    const disclose = "backmerge 0.2.0 prints the comment that discloses the missing scan";
    expect(look(r)).toMatchObject({ code: 5, next: "develop", step: { action: disclose } });

    r.remote("update-ref", "refs/heads/backmerge/0.2.0", "develop");
    expect(look(r)).toMatchObject({ code: 1, published: true, next: "develop", step: { state: "failed" } });
    expect(r.release("resume", "0.2.0").code).toBe(1);
    expect(r.remote("rev-parse", "backmerge/0.2.0")).toBe(r.remote("rev-parse", "develop"));
  },
  timeout,
);

test(
  "a resolution by hand that leaves out changelog lines says so before anyone applies it",
  () => {
    const r = create();
    const changelog = () => readFileSync(join(r.clone, "CHANGELOG.md"), "utf8");
    const entry = (from: string, to: string) => () => r.write({ "CHANGELOG.md": changelog().replace(from, to) });
    r.land("feat: one", "Text.", entry("## [Unreleased]\n", "## [Unreleased]\n\n- One.\n"));
    const { commit } = r.ship("0.2.0", scope);
    r.land("docs: reword", "Text.", entry("- One.\n", "- One, reworded.\n- Two.\n"));
    r.publish("0.2.0");
    ok(r.workflow("issues", "0.2.0"));
    const sync = r.remote("commit-tree", `${commit}^{tree}`, "-p", "develop", "-p", commit, "-m", "By hand");
    r.remote("update-ref", "refs/heads/backmerge/0.2.0", sync);
    ok(r.release("backmerge", "0.2.0"));
    const { step } = look(r);
    expect(step.action).toBe(`backmerge 0.2.0 --apply ${sync}`);
    expect(step.detail).toContain("leaves out 2 lines of develop's CHANGELOG.md; backmerge 0.2.0 lists them");
  },
  timeout,
);

test(
  "a bounded wait ends at its limit, or as soon as something other than time is needed",
  async () => {
    const r = create();
    prepared(r);
    ok(r.release("promote", "0.2.0"));
    const { number } = r.state().pulls.at(-1)!;
    const [waiting] = await Promise.all([
      r.concurrently(1, "watch", "0.2.0", "--wait", "1", "--interval", "1"),
      Bun.sleep(3_000).then(() => r.passGates(number)),
    ]);
    expect(waiting[0]!.code).toBe(5);
    expect(waiting[0]!.stdout).toContain("merging is your decision");
    expect(waiting[0]!.stdout.match(/0\.2\.0: not published/g)).toHaveLength(1);
    // Nothing to wait for: it returns at once.
    const start = Date.now();
    expect(r.release("watch", "0.2.0", "--wait", "5").code).toBe(5);
    expect(Date.now() - start).toBeLessThan(60_000);
  },
  timeout,
);

test(
  "rehearse uses the caller's date and launches gh from a checkout with a space and an apostrophe",
  () => {
    const r = create();
    // The launcher uses the script's own directory, not just the fixture working directory.
    const scripts = join(scratch, "release author's checkout", "scripts");
    cpSync(join(import.meta.dir, "..", "scripts"), scripts, { recursive: true });
    const inputs = ["--scope", r.input("s.json", fullScope), "--notes", r.input("n.md", "- Fixed.")];
    // Always choose a local day different from UTC, at least an hour away from local midnight.
    r.env.TZ = new Date().getUTCHours() < 11 ? "Etc/GMT+12" : "Pacific/Kiritimati";
    const prepared = ok(r.release("prepare", "0.2.0", "--dry-run", ...inputs));
    const tree = prepared.stdout.match(/^Candidate tree: [0-9a-f]{40}$/m)?.[0];
    expect(tree).toBeDefined();
    const result = Bun.spawnSync([process.execPath, join(scripts, "release.ts"), "rehearse", "0.2.0", ...inputs], {
      cwd: r.clone,
      env: r.env,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(result.stderr.toString()).toBe("");
    expect(result.exitCode).toBe(0);
    // The candidate tree includes the dated manifest and changelog, but not the commit timestamp.
    expect(result.stdout.toString()).toContain(tree!);
  },
  timeout,
);

test(
  "rehearse runs a whole second release from real history in a disposable copy and writes nothing to the real one",
  () => {
    const r = create();
    r.ship("0.2.0", scope);
    r.publish("0.2.0");
    r.sync("0.2.0");
    r.issue(9, "Wish");
    r.issue(8, "Half");
    const { number } = r.land("feat: wish", "For #9 and #8", () => r.write({ "src/wish.ts": "\n" }));
    const before = r.snapshot();
    const state = JSON.stringify(r.state());
    const result = ok(
      r.release(
        "rehearse",
        "0.3.0",
        "--scope",
        r.input("s.json", {
          ...fullScope,
          resolved: [{ number: 9, kind: "change" }],
          related: [{ number: 8, reason: "Half." }],
        }),
        "--notes",
        r.input("n.md", "### Added\n\n- A wish.\n"),
      ),
    ).stdout;
    expect(r.snapshot()).toBe(before);
    expect(JSON.stringify(r.state())).toBe(state);
    expect(result).toContain("=== prepare 0.3.0");
    expect(result).toContain("## Release notes\n\n### Added\n\n- A wish.");
    expect(result).toContain(`- #${number} feat: wish`);
    expect(result).toContain("0.3.0: published, complete");
    expect(result).toMatch(/#9: This change is now on `main` via .*\n#9: Released in \[v0\.3\.0\]/);
    expect(result).not.toMatch(/^#8: /m);
    expect(result).toMatch(/[0-9a-f]{40} refs\/tags\/v0\.3\.0/);
  },
  timeout,
);
