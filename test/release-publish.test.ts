import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lookupRelease, prepareSourceTree, sourceVersion } from "../src/cli/update/source-tree.js";
import type { Exec } from "../src/cli/update/system.js";
import { ReleaseRepository, type Result } from "./fixtures/release-repository.js";

const scratch = mkdtempSync(join(tmpdir(), "parang-publish-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const timeout = 90_000;

let repositories = 0;
function create(): ReleaseRepository {
  const r = new ReleaseRepository(join(scratch, `r${++repositories}`));
  r.land("feat: one", "Text.", () => r.write({ "src/one.ts": "1\n" }));
  return r;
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

const tags = (r: ReleaseRepository) => r.remote("for-each-ref", "--format=%(refname) %(objectname)", "refs/tags");
const published = (r: ReleaseRepository, version: string) =>
  r.state().releases.filter((release) => release.tag === `v${version}`);

test(
  "publish pushes one annotated tag, and the workflow publishes the changelog section the updater then finds",
  async () => {
    const r = create();
    const { commit, pull } = r.ship("0.2.0");
    const before = r.snapshot();
    const plan = ok(r.release("publish", "0.2.0", "--dry-run")).stdout;
    expect(plan).toContain(`would push the annotated tag v0.2.0 at ${commit}`);
    expect(ok(r.release("publish-release", "0.2.0", "--dry-run")).stdout).toContain("as the latest");
    expect(r.snapshot()).toBe(before);

    // Neither a tag nor a release of another form is a newer version.
    r.remote("tag", "x9.9.9", `${commit}^`);
    r.update((state) => {
      state.releases.push({ ...state.releases[0]!, id: 999, tag: "x9.9.9", latest: false });
    });
    const writes = r.writes().length;
    ok(r.release("publish", "0.2.0"));
    expect(r.writes()).toHaveLength(writes);
    expect(r.remote("cat-file", "-t", "refs/tags/v0.2.0")).toBe("tag");
    expect(r.remote("rev-parse", "refs/tags/v0.2.0^{commit}")).toBe(commit);
    const message = r.remote("for-each-ref", "--format=%(contents)", "refs/tags/v0.2.0");
    expect(message).toStartWith("parang v0.2.0\n");
    expect(message).toContain(`/pull/${pull}`);
    // The operator's checkout keeps no tag that a later fetch could disagree with.
    expect(r.local("tag", "--list", "v0.2.0")).toBe("");

    refused(r.release("publish-release", "0.2.0"), "Only the Release workflow publishes");
    expect(published(r, "0.2.0")).toEqual([]);
    ok(r.workflow("publish-release", "0.2.0"));
    const [release] = published(r, "0.2.0");
    expect(release).toMatchObject({ title: "parang v0.2.0", draft: false, prerelease: false, latest: true });
    expect(release!.body).toStartWith("### Fixed\n\n- Fixed in 0.2.0.\n\n<!-- parang:release.v1 ");
    const record = JSON.parse(/release\.v1 (.*) -->/.exec(release!.body)![1]!);
    expect(record).toEqual({
      version: "0.2.0",
      promotion: pull,
      source: r.remote("rev-parse", "develop"),
      candidate: r.remote("rev-parse", `refs/pull/${pull}/head`),
      commit,
      tree: r.remote("rev-parse", `${commit}^{tree}`),
    });

    // A duplicate delivery of either step changes nothing.
    const after = JSON.stringify([tags(r), r.state().releases, r.writes()]);
    expect(ok(r.release("publish", "0.2.0")).stdout).toContain("already on origin");
    expect(ok(r.workflow("publish-release", "0.2.0")).stdout).toContain("already published as release");
    expect(JSON.stringify([tags(r), r.state().releases, r.writes()])).toBe(after);

    // `parang update` reads the release and clones its annotated tag.
    const exec: Exec = async (command) => {
      const install = command[1] === "install";
      const child = Bun.spawnSync(install ? ["true"] : [...command], { env: r.env, stdout: "pipe", stderr: "pipe" });
      return { exitCode: child.exitCode, stdout: child.stdout.toString(), stderr: child.stderr.toString() };
    };
    const found = await lookupRelease(exec, "fixture/parang");
    expect(found).toMatchObject({ tag: "v0.2.0", version: "0.2.0" });
    const root = await prepareSourceTree(exec, {
      sourcesDir: join(scratch, "sources"),
      tag: found.tag,
      remote: r.origin,
      bun: process.execPath,
      log: () => {},
    });
    expect(await sourceVersion(root)).toBe("0.2.0");
    expect(r.git(root, "rev-parse", "HEAD")).toBe(commit);
  },
  timeout,
);

test(
  "publish refuses missing, red or unrelated evidence and leaves no tag",
  () => {
    const r = create();
    refused(r.release("publish", "0.2.0"), "No promotion of 0.2.0 was merged to main");
    const { commit, pull } = r.ship("0.2.0");
    const good = r.state();
    const head = r.remote("rev-parse", `refs/pull/${pull}/head`);
    const withState = (change: (state: typeof good) => void, message: string) => {
      r.update((state) => Object.assign(state, structuredClone(good)));
      r.update(change);
      refused(r.release("publish", "0.2.0"), message);
    };
    const runs = (state: typeof good, sha: string) => state.runs.filter((run) => run.headSha === sha);

    withState((state) => {
      state.runs = runs(state, head);
    }, "main Check pending, main Test pending, main Test (arm64) pending");
    withState((state) => {
      for (const run of runs(state, commit)) run.jobs[1]!.conclusion = "failure";
    }, "cannot be published yet: main Test failed");
    withState((state) => {
      state.runs = runs(state, commit);
    }, "cannot be published yet: Check pending, Test pending, Test (arm64) pending");
    withState((state) => {
      // The pull request's green run says nothing about main's push, nor the other way round.
      for (const run of state.runs) run.event = run.event === "push" ? "pull_request" : "push";
    }, "main Check pending");
    withState((state) => {
      state.checks = {};
    }, "GitGuardian Security Checks pending");
    withState((state) => {
      state.reviews[pull]!.push(r.review(head, "REQUEST_CHANGES"));
    }, "Parang review action_required");
    expect(tags(r)).not.toContain("v0.2.0");
  },
  timeout,
);

test(
  "publish refuses a main commit with another parent or tree, a moved main, a foreign tag and a newer version",
  () => {
    const r = create();
    const { commit, pull } = r.ship("0.2.0");
    const replace = (next: string) => {
      r.remote("update-ref", "refs/heads/main", next);
      r.update((state) => {
        state.pulls.find((entry) => entry.number === pull)!.mergeCommit = next;
        state.runs.push(r.ciRun(next, "push", "main", "success"));
      });
    };
    replace(r.remote("commit-tree", `${commit}^{tree}`, "-p", commit, "-m", "Release"));
    refused(r.release("publish", "0.2.0"), "is not one commit on top of the pinned main");
    replace(r.remote("commit-tree", "develop^{tree}", "-p", `${commit}^`, "-m", "Release"));
    refused(r.release("publish", "0.2.0"), "does not have the tree of the approved candidate");
    replace(commit);

    const later = r.remote("commit-tree", `${commit}^{tree}`, "-p", commit, "-m", "Later");
    r.remote("update-ref", "refs/heads/main", later);
    refused(r.release("publish", "0.2.0"), `main moved past ${commit}`);
    r.remote("update-ref", "refs/heads/main", commit);

    // main moves after the checks and before the push. Only the lease stops a push over an earlier commit.
    const shim = join(r.clone, "..", "bin", "git");
    for (const moved of [later, r.remote("rev-parse", `${commit}^`)]) {
      r.remote("update-ref", "refs/heads/main", commit);
      writeFileSync(
        shim,
        `#!/bin/sh\n[ "$1" = push ] && '${Bun.which("git")}' --git-dir '${r.origin}' update-ref refs/heads/main ${moved}\nexec '${Bun.which("git")}' "$@"\n`,
      );
      chmodSync(shim, 0o755);
      const late = r.release("publish", "0.2.0");
      rmSync(shim);
      refused(late, `main moved past ${commit}`);
      expect(tags(r)).not.toContain("v0.2.0");
      expect(r.remote("rev-parse", "main")).toBe(moved);
    }
    r.remote("update-ref", "refs/heads/main", commit);

    r.remote("tag", "-a", "v0.3.0", "-m", "parang v0.3.0", `${commit}^`);
    refused(r.release("publish", "0.2.0"), "0.2.0 is not newer than the existing tag v0.3.0");
    r.remote("tag", "-d", "v0.3.0");
    r.remote("tag", "-a", "v0.2.0", "-m", "parang v0.2.0", `${commit}^`);
    refused(r.release("publish", "0.2.0"), `not at the promoted ${commit}; it is never moved`);
    refused(r.workflow("publish-release", "0.2.0"), "it is never moved");
    r.remote("tag", "-d", "v0.2.0");
    r.remote("tag", "v0.2.0", commit);
    refused(r.release("publish", "0.2.0"), "is not an annotated tag");
    expect(r.remote("rev-parse", "v0.2.0")).toBe(commit);
    expect(published(r, "0.2.0")).toEqual([]);
  },
  timeout,
);

test(
  "lost answers and simultaneous runs end in one tag and one release",
  async () => {
    const r = create();
    const { commit } = r.ship("0.2.0");
    const racing = await r.concurrently(3, "publish", "0.2.0");
    expect(racing.map((result) => result.code)).toEqual([0, 0, 0]);
    expect(r.remote("rev-parse", "v0.2.0^{commit}")).toBe(commit);
    const object = r.remote("rev-parse", "v0.2.0");
    expect(ok(r.release("publish", "0.2.0")).stdout).toContain("already on origin");
    expect(r.remote("rev-parse", "v0.2.0")).toBe(object);

    // The request fails without creating anything: reported as unfinished, and a rerun finishes it.
    const fail = (lost: boolean) =>
      r.update((state) => {
        state.failures = [{ match: "^POST .*releases$", stderr: "HTTP 502", lost, times: 1 }];
      });
    fail(false);
    const failed = r.workflow("publish-release", "0.2.0");
    expect(failed.code).toBe(3);
    expect(failed.stderr).toContain("v0.2.0 is on origin but its GitHub release was not created");
    // The request arrives and only its answer is lost.
    fail(true);
    expect(ok(r.workflow("publish-release", "0.2.0")).stdout).toContain("Published v0.2.0");
    expect(published(r, "0.2.0")).toHaveLength(1);
  },
  timeout,
);

test(
  "a conflicting, draft or prerelease GitHub release is never replaced",
  () => {
    const r = create();
    r.ship("0.2.0");
    // GitHub would make a lightweight tag for a release whose tag is missing.
    refused(r.workflow("publish-release", "0.2.0"), "v0.2.0 is not on origin; run publish 0.2.0 first");
    expect(published(r, "0.2.0")).toEqual([]);
    ok(r.release("publish", "0.2.0"));
    const existing = {
      id: 1,
      tag: "v0.2.0",
      title: "x",
      body: "By hand.",
      draft: false,
      prerelease: false,
      latest: false,
    };
    for (const [change, message] of [
      [{}, "does not record this promotion"],
      [{ draft: true }, "is a draft"],
      [{ prerelease: true }, "is a prerelease"],
    ] as const) {
      r.update((state) => {
        state.releases = [{ ...existing, ...change }];
      });
      const writes = r.writes().length;
      refused(r.workflow("publish-release", "0.2.0"), message);
      expect(r.writes()).toHaveLength(writes);
      expect(r.state().releases).toEqual([{ ...existing, ...change }]);
    }
    r.update((state) => {
      state.releases = [existing, { ...existing, id: 2 }];
    });
    refused(r.workflow("publish-release", "0.2.0"), "v0.2.0 has 2 GitHub releases");
  },
  timeout,
);

test(
  "an older version is recovered after main moved on, without becoming the latest release",
  () => {
    const r = create();
    const old = r.ship("0.2.0");
    ok(r.release("publish", "0.2.0"));
    r.sync("0.2.0");
    r.land("feat: two", "Text.", () => r.write({ "src/two.ts": "2\n" }));
    r.ship("0.3.0");
    ok(r.release("publish", "0.3.0"));
    ok(r.workflow("publish-release", "0.3.0"));
    ok(r.workflow("publish-release", "0.2.0"));
    expect(published(r, "0.2.0")[0]).toMatchObject({ latest: false });
    expect(published(r, "0.2.0")[0]!.body).toContain("Fixed in 0.2.0.");
    expect(published(r, "0.2.0")[0]!.body).toContain(`"commit":"${old.commit}"`);
    expect(published(r, "0.3.0")[0]).toMatchObject({ latest: true });
  },
  timeout,
);
