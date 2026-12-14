import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FakeIssue } from "../scripts/release/rehearsal-gh.js";
import { ReleaseRepository, type Result } from "./fixtures/release-repository.js";

const scratch = mkdtempSync(join(tmpdir(), "parang-issues-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));
const timeout = 90_000;

let repositories = 0;

/** One pull request per issue on develop, and the scope that resolves them all. */
function create(...issues: number[]) {
  const r = new ReleaseRepository(join(scratch, `r${++repositories}`));
  const pulls = issues.map((issue) => {
    r.issue(issue, `Thing ${issue}`);
    return r.land(`fix: thing ${issue}`, `For #${issue}`, () => r.write({ [`src/${issue}.ts`]: "\n" }));
  });
  return { r, pulls, scope: { resolved: issues.map((number) => ({ number, kind: "fix" })) } };
}

function ok(result: Result): Result {
  expect(result.stderr).toBe("");
  expect(result.code).toBe(0);
  return result;
}

const issueOf = (r: ReleaseRepository, number: number) => r.state().issues[number]!;
const change = (r: ReleaseRepository, number: number, action: (issue: FakeIssue) => void) =>
  r.update((state) => action(state.issues[number]!));
const texts = (r: ReleaseRepository, number: number) =>
  issueOf(r, number).comments.map((comment) => comment.body.split("\n\n<!--")[0]!);

const onMain = (pull: number, words = ["The fix", "fix"]) =>
  `${words[0]} is now on \`main\` via [#${pull}](https://github.test/fixture/parang/pull/${pull}). This issue will stay open until the ${words[1]} is released.`;
const released = (version: string) =>
  `Released in [v${version}](https://github.test/fixture/parang/releases/tag/v${version}).`;

test(
  "over two releases every resolved issue gets one comment on main, stays open, and is closed with its own release",
  () => {
    const { r, scope } = create(7);
    r.issue(8, "Half done");
    r.land("fix: more of 7 and half of 8", "For #7 and #8", () => r.write({ "src/more.ts": "\n" }));
    const first = r.ship("0.2.0", { ...scope, related: [{ number: 8, reason: "The operational half is open." }] });
    ok(r.workflow("issues", "--merged", first.commit));
    ok(r.workflow("issues", "--merged", first.commit));
    expect(texts(r, 7)).toEqual([onMain(first.pull)]);
    expect(issueOf(r, 7).state).toBe("open");

    // A pushed tag is no release yet.
    ok(r.release("publish", "0.2.0"));
    expect(ok(r.workflow("issues", "0.2.0")).stdout).toContain("not released yet");
    expect(issueOf(r, 7).state).toBe("open");
    ok(r.workflow("publish-release", "0.2.0"));
    ok(r.workflow("issues", "0.2.0"));
    ok(r.workflow("issues", "0.2.0"));
    expect(texts(r, 7)).toEqual([onMain(first.pull), released("0.2.0")]);
    expect(issueOf(r, 7)).toMatchObject({ state: "closed", reason: "completed" });
    expect(issueOf(r, 8)).toMatchObject({ state: "open", comments: [] });

    r.sync("0.2.0");
    r.issue(9, "Wish");
    r.land("feat: finish 8, add 9", "For #8 and #9", () => r.write({ "src/rest.ts": "\n" }));
    const second = r.ship("0.3.0", {
      resolved: [
        { number: 8, kind: "fix" },
        { number: 9, kind: "change" },
      ],
    });
    ok(r.workflow("issues", "--merged", second.commit));
    expect(texts(r, 9)).toEqual([onMain(second.pull, ["This change", "change"])]);
    r.publish("0.3.0");
    ok(r.workflow("issues", "0.3.0"));
    for (const number of [8, 9]) {
      expect(texts(r, number)).toHaveLength(2);
      expect(texts(r, number)[1]).toBe(released("0.3.0"));
      expect(issueOf(r, number).state).toBe("closed");
    }
    expect(texts(r, 7)).toHaveLength(2);
  },
  timeout,
);

test(
  "a preview shows the targets and the exact text without writing, and nobody but the workflow writes",
  () => {
    const { r, scope } = create(7);
    ok(
      r.release(
        "prepare",
        "0.2.0",
        "--scope",
        r.input("s.json", { related: [], reviewedCommits: [], compatibility: "None.", ...scope }),
        "--notes",
        r.input("n.md", "- Text."),
      ),
    );
    const promotion = ok(r.release("promote", "0.2.0")).stdout;
    const number = r.state().pulls.at(-1)!.number;
    expect(promotion).toContain(`#7 gets this comment after the merge`);
    expect(promotion).toContain(onMain(number));
    // An open pull request, also one with every gate passed, concerns no issue.
    r.passGates(number);
    const early = r.workflow("issues", "0.2.0");
    expect(early.stderr).toContain("No promotion of 0.2.0 was merged to main");

    r.mergePromotion(number);
    const before = r.snapshot();
    expect(ok(r.release("issues", "0.2.0", "--dry-run")).stdout).toContain(onMain(number));
    expect(r.release("issues", "0.2.0").stderr).toContain("Only the Release workflow comments on issues");
    expect(r.snapshot()).toBe(before);
  },
  timeout,
);

test(
  "a push to main that is no promotion concerns no issue, and develop commits are refused",
  () => {
    const { r, scope } = create(7);
    const { commit } = r.ship("0.2.0", scope);
    const other = r.remote("commit-tree", `${commit}^{tree}`, "-p", commit, "-m", "Fixes #7");
    r.remote("update-ref", "refs/heads/main", other);
    expect(ok(r.workflow("issues", "--merged", other)).stdout).toContain("is not a promotion");
    expect(r.workflow("issues", "--merged", r.remote("rev-parse", "develop")).stderr).toContain("is not on main");
    expect(issueOf(r, 7).comments).toEqual([]);
  },
  timeout,
);

test(
  "publication first skips the waiting comment, and a forged or edited receipt is handled by its author",
  () => {
    const { r, scope } = create(7, 8);
    const { commit, pull } = r.ship("0.2.0", scope);
    ok(r.workflow("issues", "--merged", commit));
    const genuine = issueOf(r, 7).comments[0]!;
    // Somebody reworded the bot's comment on 7; on 8 the bot's is gone and a person wrote the same text.
    change(r, 7, (issue) => {
      issue.comments[0]!.body = genuine.body.replace("The fix", "The long awaited fix");
    });
    change(r, 8, (issue) => {
      issue.comments[0]!.login = "stranger";
    });
    ok(r.workflow("issues", "--merged", commit));
    expect(issueOf(r, 7).comments).toHaveLength(1);
    expect(issueOf(r, 8).comments.map((comment) => comment.login)).toEqual(["stranger", "github-actions[bot]"]);

    change(r, 8, (issue) => {
      issue.comments = [];
    });
    r.publish("0.2.0");
    ok(r.workflow("issues", "--merged", commit));
    expect(texts(r, 8)).toEqual([released("0.2.0")]);
    expect(texts(r, 7)[0]).toContain(`The long awaited fix is now on \`main\` via [#${pull}]`);
    expect(issueOf(r, 8).state).toBe("closed");
  },
  timeout,
);

test(
  "closed, held, reopened, reverted and transferred issues are left alone, each for itself",
  () => {
    const { r, pulls, scope } = create(1, 2, 3, 4, 5, 6, 10, 11, 12);
    const { commit } = r.ship("0.2.0", scope);
    const event = (created_at: string) => ({ event: "reopened", created_at });
    change(r, 1, (issue) => {
      issue.state = "closed";
    });
    change(r, 2, (issue) => {
      issue.labels = ["release-hold"];
    });
    change(r, 3, (issue) => {
      issue.events = [event("2026-12-13T12:00:01Z")];
    });
    change(r, 5, (issue) => {
      issue.repository = "fixture/elsewhere";
    });
    // Reopened before the scope was reviewed: the promotion answers that.
    change(r, 6, (issue) => {
      issue.events = [event("2026-12-13T11:59:59Z")];
    });
    r.land('Revert "fix: thing 4"', `This reverts commit ${pulls[3]!.commit}.`, () =>
      rmSync(join(r.clone, "src/4.ts")),
    );
    r.land('Revert "fix: thing 10"', `Reverts\nfixture/parang#${pulls[6]!.number}`, () =>
      rmSync(join(r.clone, "src/10.ts")),
    );
    // Neither names a pull request of this release.
    const other = pulls[5]!.number;
    r.land("Undo others", `Reverts elsewhere/parang#${other}\n\nReverts #${other}0`, () =>
      r.write({ "src/u.ts": "\n" }),
    );
    r.update((state) => {
      delete state.issues[11];
      delete state.issues[12];
      state.pulls.push({ ...state.pulls.at(-1)!, number: 12, state: "open", mergeCommit: null });
    });
    const merged = ok(r.workflow("issues", "--merged", commit)).stdout;
    r.publish("0.2.0");
    const output = ok(r.workflow("issues", "0.2.0")).stdout;
    for (const text of [merged, output]) {
      expect(text).toContain("done  #1 is already closed");
      expect(text).toContain("left  #2 has the release-hold label");
      expect(text).toContain("left  #3 was reopened after the promotion");
      expect(text).toContain(`left  #4 #${pulls[3]!.number} was reverted on develop after 0.2.0 was prepared`);
      expect(text).toContain(`left  #10 #${pulls[6]!.number} was reverted`);
      for (const number of [5, 11])
        expect(text).toContain(`left  #${number} is not an issue of this repository any more`);
      expect(text).toContain("left  #12 is a pull request");
    }
    for (const number of [1, 2, 3, 4, 5, 10]) expect(issueOf(r, number).comments).toEqual([]);
    for (const number of [2, 3, 4, 5, 10]) expect(issueOf(r, number).state).toBe("open");
    expect(issueOf(r, 6).state).toBe("closed");

    // Reopened after the release closed it: a replay does not close it again.
    change(r, 6, (issue) => {
      issue.state = "open";
      issue.events.push(event("2026-12-14T00:00:00Z"));
    });
    ok(r.workflow("issues", "0.2.0"));
    expect(issueOf(r, 6).state).toBe("open");
    expect(texts(r, 6)).toHaveLength(2);
  },
  timeout,
);

test(
  "lost answers, a denied target and an interruption between comment and close leave only the unfinished part",
  () => {
    const { r, scope } = create(7, 8, 9);
    const { commit } = r.ship("0.2.0", scope);
    const fail = (match: string, lost: boolean, stderr = "HTTP 502") =>
      r.update((state) => {
        state.failures = [{ match, stderr, lost, times: 1 }];
      });
    fail("^POST .*issues/7/comments", true);
    ok(r.workflow("issues", "--merged", commit));
    expect(texts(r, 7)).toHaveLength(1);

    r.publish("0.2.0");
    fail("^POST .*issues/7/comments", false, "HTTP 403: API rate limit exceeded");
    const denied = r.workflow("issues", "0.2.0");
    expect(denied.code).toBe(3);
    expect(denied.stdout).toContain("fail  #7 commenting failed: gh: HTTP 403: API rate limit exceeded");
    expect(denied.stderr).toContain("#7 is unfinished. The release itself is not affected");
    expect([7, 8, 9].map((number) => issueOf(r, number).state)).toEqual(["open", "closed", "closed"]);

    fail("^PATCH .*issues/7$", false);
    expect(r.workflow("issues", "0.2.0").code).toBe(3);
    expect(issueOf(r, 7).state).toBe("open");
    expect(texts(r, 7)).toHaveLength(2);
    fail("^PATCH .*issues/7$", true);
    const last = ok(r.workflow("issues", "0.2.0")).stdout;
    expect(last).toContain("todo  #7 close as completed");
    expect(issueOf(r, 7).state).toBe("closed");
    for (const number of [7, 8, 9]) expect(texts(r, number)).toHaveLength(2);
  },
  timeout,
);

test(
  "a draft, prerelease or foreign release and another repository close nothing",
  () => {
    const { r, scope } = create(7);
    r.ship("0.2.0", scope);
    r.publish("0.2.0");
    const good = r.state().releases;
    for (const bad of [{ draft: true }, { prerelease: true }, { body: "By hand." }]) {
      r.update((state) => {
        state.releases = good.map((release) => (release.tag === "v0.2.0" ? { ...release, ...bad } : release));
      });
      expect(r.workflow("issues", "0.2.0").code).toBe(1);
    }
    r.update((state) => {
      state.releases = good;
    });
    const tag = r.remote("rev-parse", "v0.2.0");
    r.remote("tag", "-d", "v0.2.0");
    expect(ok(r.workflow("issues", "0.2.0")).stdout).toContain("not released yet");
    expect(issueOf(r, 7).state).toBe("open");
    r.remote("update-ref", "refs/tags/v0.2.0", tag);
    change(r, 7, (issue) => {
      issue.comments = [];
    });
    r.env.GITHUB_REPOSITORY = "someone/fork";
    expect(r.workflow("issues", "0.2.0").stderr).toContain("someone/fork is not fixture/parang; no issue is touched");
    expect(issueOf(r, 7)).toMatchObject({ state: "open", comments: [] });
  },
  timeout,
);
