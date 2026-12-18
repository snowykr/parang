// CI-failed PR notices (#216): one editable issue comment per waiting pull request whose CI
// failed, rendered only from the stored row and corrected as the state changes.
import { expect, test } from "bun:test";
import { startDaemonLifecycle } from "../src/cli/daemon/lifecycle.js";
import { policyReviewConfigId } from "../src/cli/policy-identity.js";
import { sha256Hex } from "../src/contracts/canonical.js";
import { createGhGateway, type GhGateway } from "../src/github-user/gh-gateway.js";
import { GhApiError } from "../src/github-user/gh-gateway-repository.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import type { CommandRunner } from "../src/github-user/types.js";
import { StructuredLogger } from "../src/observability/logger.js";
import { gjcReviewPolicyDigest } from "../src/runtime/gjc-review-session.js";
import { createProductionControlRuntime } from "../src/runtime/production.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import { boundedFailedCheckNames, NOTICE_CHECK_NAME_MAX_LENGTH } from "../src/storage/repository-types.js";
import { persistCiObservationSnapshot } from "../src/workers/ci-gate.js";
import {
  escapeCheckName,
  type PullRequestNoticeOptions,
  processPullRequestNotices,
  pullRequestNoticeMarker,
  renderPullRequestNotice,
} from "../src/workers/pull-request-notice.js";
import { ciProof, ciRollupChecks } from "./fixtures/ci-rollup.js";

const head = (digit: string): string => digit.repeat(40);
const baseSha = head("b");
const policy = {
  id: "notice-repo",
  provider: "github" as const,
  externalId: "acme/widget",
  owner: "acme",
  name: "widget",
  defaultBranch: "main",
  enabled: true,
  listed: true,
  githubHost: "github.com",
  requirePassedCi: true,
};
const reviewConfigId = policyReviewConfigId(policy, "github.com");
const repository = { ...policy, reviewConfigId, policyDigest: gjcReviewPolicyDigest() };
const identity = {
  baseSha,
  reviewConfigId,
  policyDigest: repository.policyDigest,
  observedDescriptionDigest: "d".repeat(64),
  projectionDigest: "e".repeat(64),
};
/** Real comment ids are past 2^31. */
const FIRST_COMMENT_ID = 3_000_000_001;
const PUBLISHER = "101";

interface Comment {
  id: number;
  body: string;
  userId: string | null;
}

function world() {
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  repositories.upsertRepository(repository);
  const comments: Comment[] = [];
  const logs: string[] = [];
  const calls: { kind: "post" | "patch" | "list"; number: number; commentId?: number; body?: string }[] = [];
  let nextId = FIRST_COMMENT_ID;
  const hooks: {
    post?: ((body: string) => void) | undefined;
    patch?: ((commentId: number) => void) | undefined;
    publisher?: (() => void) | undefined;
  } = {};
  const gateway: PullRequestNoticeOptions["gateway"] = {
    async createIssueComment(pr, body) {
      calls.push({ kind: "post", number: pr.number, body });
      hooks.post?.(body);
      const id = nextId++;
      comments.push({ id, body, userId: PUBLISHER });
      return id;
    },
    async updateIssueComment(pr, commentId, body) {
      calls.push({ kind: "patch", number: Reflect.get(pr, "number") as number, commentId, body });
      hooks.patch?.(commentId);
      const comment = comments.find((candidate) => candidate.id === commentId);
      if (comment === undefined) throw new GhApiError(1, "gh: Not Found (HTTP 404)");
      comment.body = body;
    },
    async listIssueComments(pr) {
      calls.push({ kind: "list", number: pr.number });
      return comments.map((comment) => ({ ...comment }));
    },
  };
  /** One notice pass. `undecided` names what the daemon's pass did not decide: repository ids, and pull requests as `repositoryId:number`. */
  const pass = (
    undecided: { readonly repositories?: readonly string[]; readonly pullRequests?: readonly string[] } = {},
  ) =>
    processPullRequestNotices({
      repositories,
      gateway,
      publisherUserId: async () => {
        hooks.publisher?.();
        return PUBLISHER;
      },
      signal: new AbortController().signal,
      logger: new StructuredLogger({ write: (entry) => logs.push(entry) }),
      undecided: { repositories: new Set(undecided.repositories), pullRequests: new Set(undecided.pullRequests) },
    });
  const request = (number: number, sha: string) =>
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: number,
      headSha: sha,
      source: "poll",
    });
  const observe = (
    number: number,
    sha: string,
    status: "FAILED" | "PASSED" | "PENDING" | "CANCELLED",
    names: readonly string[] = [],
    running = false,
    at = "2026-12-06T05:46:30.000Z",
  ) => {
    const proof =
      status === "PASSED"
        ? ciProof("SUCCESS", "SATISFIED")
        : status === "FAILED"
          ? ciProof("FAILURE", "NO_EVIDENCE")
          : status === "PENDING"
            ? ciProof("PENDING", "NO_EVIDENCE")
            : undefined;
    repositories.recordCiAndEnqueue(
      repository.id,
      number,
      sha,
      status,
      undefined,
      identity,
      running,
      false,
      0,
      undefined,
      undefined,
      undefined,
      false,
      names,
      proof,
    );
    database.sqlite
      .query(
        "UPDATE ci_snapshots SET observed_at = ? WHERE rowid = (SELECT MAX(rowid) FROM ci_snapshots WHERE pull_request_number = ?)",
      )
      .run(at, number);
  };
  const notices = () =>
    database.sqlite
      .query<
        {
          pull_request_number: number;
          state: string;
          comment_id: number | null;
          publisher_user_id: string | null;
          closed_reason: string | null;
        },
        []
      >(
        "SELECT pull_request_number, state, comment_id, publisher_user_id, closed_reason FROM pull_request_notices_v1 ORDER BY rowid",
      )
      .all();
  const reset = () => {
    calls.length = 0;
  };
  return { database, repositories, comments, calls, hooks, pass, request, observe, notices, reset, logs };
}

const FOOTER = "<sub>Reported by parang.</sub>";
const failedEntry = (sha: string, observed: string, checks: string) =>
  [
    "**CI failed on this pull request.** Under this repository's Parang review settings, a pull request is reviewed only once its CI passes, so the requested review waits. Please push a fix.",
    "",
    `- Head: \`${sha.slice(0, 7)}\``,
    `- Observed: ${observed}`,
    `- Failing checks: ${checks}`,
  ].join("\n");
const struckFailedEntry = (sha: string, observed: string, checks: string) =>
  [
    "<del>**CI failed on this pull request.** Under this repository's Parang review settings, a pull request is reviewed only once its CI passes, so the requested review waits. Please push a fix.</del>",
    "",
    `- <del>Head: \`${sha.slice(0, 7)}\`</del>`,
    `- <del>Observed: ${observed}</del>`,
    `- <del>Failing checks: ${checks}</del>`,
  ].join("\n");

test("a waiting request whose CI failed gets one comment, rendered from the stored row", async () => {
  const w = world();
  try {
    w.request(7, head("a"));
    w.observe(7, head("a"), "FAILED", ["Test", "Check", "Test"]);
    await w.pass();
    const [notice] = w.notices();
    expect(w.calls.map(({ kind, number }) => ({ kind, number }))).toEqual([{ kind: "post", number: 7 }]);
    const id = (
      w.database.sqlite.query("SELECT id FROM pull_request_notices_v1").get() as {
        id: string;
      }
    ).id;
    expect(w.calls[0]!.body).toBe(
      [
        failedEntry(head("a"), "2026-12-06 05:46 UTC", "<code>Check</code>, <code>Test</code>"),
        FOOTER,
        `<!-- parang:pr-notice.v1:${id} -->`,
      ].join("\n\n"),
    );
    expect(notice).toEqual({
      pull_request_number: 7,
      state: "ACTIVE",
      comment_id: FIRST_COMMENT_ID,
      publisher_user_id: PUBLISHER,
      closed_reason: null,
    });
    expect(w.database.sqlite.query("SELECT typeof(comment_id) AS type FROM pull_request_notices_v1").get()).toEqual({
      type: "integer",
    });

    // Idle and unchanged passes, and a new observation of the same failure, call nothing.
    w.reset();
    await w.pass();
    await w.pass();
    w.observe(7, head("a"), "FAILED", ["Check", "Test"], false, "2026-12-06T05:50:00.000Z");
    await w.pass();
    expect(w.calls).toEqual([]);
    expect(w.notices()).toHaveLength(1);
  } finally {
    w.database.close();
  }
});

test("a comment Parang still tracks that was written with an earlier wording is rewritten with the current text, three a pass", async () => {
  const w = world();
  try {
    for (const number of [1, 2, 3, 4]) {
      w.request(number, head(String(number)));
      w.observe(number, head(String(number)), "FAILED", ["Test"]);
    }
    await w.pass();
    await w.pass();
    expect(w.calls.filter(({ kind }) => kind === "post")).toHaveLength(4);
    // As after an upgrade that changes the wording: each comment and its stored digest hold an older body.
    for (const comment of w.comments)
      comment.body = comment.body.replace("<sub>Reported by parang.</sub>", "<sub>Older footer.</sub>");
    for (const comment of w.comments)
      w.database.sqlite
        .query("UPDATE pull_request_notices_v1 SET applied_body_digest = ? WHERE comment_id = ?")
        .run(sha256Hex(comment.body), comment.id);
    w.reset();
    await w.pass();
    expect(w.calls.map(({ kind }) => kind)).toEqual(["patch", "patch", "patch"]);
    await w.pass();
    expect(w.calls.map(({ kind }) => kind)).toEqual(["patch", "patch", "patch", "patch"]);
    for (const comment of w.comments) {
      expect(comment.body).toContain(FOOTER);
      expect(comment.body).not.toContain("Older footer");
    }
    // Rewritten once: the passes after it call nothing.
    w.reset();
    await w.pass();
    expect(w.calls).toEqual([]);
  } finally {
    w.database.close();
  }
});

test("an idle pass and waiting states make zero GitHub calls", async () => {
  const w = world();
  try {
    await w.pass();
    w.request(1, head("1"));
    w.observe(1, head("1"), "PENDING");
    w.request(2, head("2"));
    w.observe(2, head("2"), "FAILED", ["Test"], true); // still running
    w.request(3, head("3"));
    w.observe(3, head("3"), "FAILED", []); // no failing name is known
    w.observe(4, head("4"), "FAILED", ["Test"]); // no review request
    await w.pass();
    await w.pass();
    expect(w.calls).toEqual([]);
    expect(w.notices()).toEqual([]);
  } finally {
    w.database.close();
  }
});

test.each([
  ["passed CI is not required", { requirePassedCi: false }],
  ["the PR notice switch is off", { prNotices: false }],
  ["automatic reviews are off", { enabled: false }],
] as const)("nothing is posted when %s", async (_label, change) => {
  const w = world();
  try {
    w.repositories.upsertRepository({ ...repository, ...change });
    w.request(7, head("a"));
    w.observe(7, head("a"), "FAILED", ["Test"]);
    await w.pass();
    expect(w.calls).toEqual([]);
    expect(w.notices()).toEqual([]);
  } finally {
    w.database.close();
  }
});

test("a head a review asked for by hand is queued for gets no CI-failed comment", async () => {
  const w = world();
  try {
    w.request(7, head("a"));
    w.repositories.recordCiAndEnqueue(
      repository.id,
      7,
      head("a"),
      "FAILED",
      undefined,
      identity,
      false,
      false,
      0,
      undefined,
      { ...identity, displayCiObservedAt: new Date().toISOString() },
      "manual",
      false,
      ["Test"],
    );
    expect(
      w.database.sqlite
        .query<{ state: string; request_authority: string }, []>("SELECT state, request_authority FROM review_jobs")
        .all(),
    ).toEqual([{ state: "QUEUED", request_authority: "manual" }]);
    expect(w.repositories.dashboardStatus().cards.map((card) => card.kind)).toEqual(["QUEUED"]);
    // Asked again later, the request is newer than the queued review, and the dashboard shows
    // the request waiting on failed CI. The queued review still runs whatever CI says.
    w.repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: head("a"),
      source: "poll",
      requestedAt: new Date(Date.now() + 60_000).toISOString(),
    });
    const currentHead = w.repositories.captureDashboardHeadRead(repository.id, 7);
    expect(w.repositories.commitDashboardHeadRead(repository.id, 7, currentHead, head("a"))).toBeTrue();
    expect(w.repositories.dashboardStatus().cards).toMatchObject([{ kind: "CI_BLOCKED", ciStatus: "FAILED" }]);
    expect(w.repositories.pullRequestNoticeSubjects()).toEqual([]);
    await w.pass();
    expect(w.calls).toEqual([]);
    expect(w.notices()).toEqual([]);
  } finally {
    w.database.close();
  }
});

test("check names render inert inside <code>", async () => {
  const hostile = [
    "lint `rm -rf` **bold** [link](https://example.com)",
    "end --> <script>alert(1)</script>",
    "ping @octocat and #12",
    "<!-- parang:pr-notice.v1:forged -->",
    `Long ${"x".repeat(150)}`,
    "bidi‮evil​name",
  ];
  const escaped = hostile.map(escapeCheckName).join(" ");
  for (const fragment of ["`", "*", "[", "]", "(", ")", "<", ">", "@", "#1", "!", ":", "/"])
    expect(escaped).not.toContain(fragment);
  const w = world();
  try {
    w.request(7, head("a"));
    w.observe(7, head("a"), "FAILED", [
      ...hostile,
      ...Array.from({ length: 20 }, (_, index) => `zz job ${index + 10}`),
    ]);
    await w.pass();
    const body = w.calls[0]!.body!;
    const checks = body.slice(body.indexOf("- Failing checks: "), body.indexOf(FOOTER));
    expect(checks).not.toMatch(/[`*[\]@]|#12|-->|<!--|<script/);
    expect(checks.match(/<code>/g)).toHaveLength(20);
    expect(checks).toContain(", and 6 more");
    expect(checks).not.toContain("x".repeat(96));
    expect(checks).toContain("x".repeat(95));
    expect(checks).not.toMatch(/[‮​]/u);
    expect(body.match(/<!--/g)).toHaveLength(1);
    expect(
      body.endsWith(
        `${pullRequestNoticeMarker(w.database.sqlite.query<{ id: string }, []>("SELECT id FROM pull_request_notices_v1").get()!.id)}`,
      ),
    ).toBeTrue();
    expect(body).not.toContain("forged -->");
  } finally {
    w.database.close();
  }
});

test("a new failing head or a new failing set edits the same comment and keeps the last five entries", async () => {
  const w = world();
  try {
    w.request(7, head("a"));
    w.observe(7, head("a"), "FAILED", ["Test"]);
    await w.pass();
    w.observe(7, head("a"), "FAILED", ["Lint", "Test"], false, "2026-12-06T05:50:00.000Z");
    w.reset();
    await w.pass();
    expect(w.calls.map(({ kind, commentId }) => ({ kind, commentId }))).toEqual([
      { kind: "patch", commentId: FIRST_COMMENT_ID },
    ]);
    const edited = w.calls[0]!.body!;
    expect(edited.slice(0, edited.indexOf(FOOTER))).toBe(
      [
        struckFailedEntry(head("a"), "2026-12-06 05:46 UTC", "<code>Test</code>"),
        failedEntry(head("a"), "2026-12-06 05:50 UTC", "<code>Lint</code>, <code>Test</code>"),
        "",
      ].join("\n\n"),
    );
    for (const [index, digit] of ["c", "d", "e", "f", "9"].entries()) {
      w.request(7, head(digit));
      w.observe(7, head(digit), "FAILED", ["Test"], false, `2026-12-06T06:0${index}:00.000Z`);
      await w.pass();
    }
    const body = w.comments[0]!.body;
    expect(body.match(/is reviewed only once its CI passes/g)).toHaveLength(5);
    expect(body).not.toContain("05:46");
    expect(body).not.toContain("05:50");
    expect(body).toContain("- Head: `9999999`");
    expect(body.match(/<del>\*\*CI failed/g)).toHaveLength(4);
    expect(w.comments).toHaveLength(1);
    expect(w.calls.filter((call) => call.kind === "post")).toEqual([]);
  } finally {
    w.database.close();
  }
});

test("Fixed edits the same comment only once a review exists for the passing head, then stops", async () => {
  const w = world();
  try {
    w.request(7, head("a"));
    w.observe(7, head("a"), "FAILED", ["Test"]);
    await w.pass();
    // A passing head with no review yet: nothing to say.
    w.request(7, head("c"));
    w.repositories.recordCiSnapshot(repository.id, 7, head("c"), "PASSED", undefined, false, undefined, identity);
    w.reset();
    await w.pass();
    expect(w.calls).toEqual([]);
    expect(w.comments[0]!.body).not.toContain("queued");

    w.observe(7, head("c"), "PASSED", [], false, "2026-12-06T06:10:00.000Z");
    expect(w.database.sqlite.query("SELECT state FROM review_jobs").all()).toEqual([{ state: "QUEUED" }]);
    await w.pass();
    expect(w.calls.map(({ kind, commentId }) => ({ kind, commentId }))).toEqual([
      { kind: "patch", commentId: FIRST_COMMENT_ID },
    ]);
    const body = w.calls[0]!.body!;
    expect(body).toContain(
      `\n\n**Fixed.** CI passed on \`ccccccc\` (observed 2026-12-06 06:10 UTC). The review is queued.\n\n${FOOTER}`,
    );
    expect(body).toContain("<del>**CI failed on this pull request.**");
    expect(w.notices()).toMatchObject([{ state: "RESOLVED", closed_reason: "fixed" }]);

    w.reset();
    w.database.sqlite.query("UPDATE review_jobs SET state = 'RUNNING'").run();
    await w.pass();
    expect(w.calls).toEqual([]);
  } finally {
    w.database.close();
  }
});

test("Fixed names the review's state: running or done", async () => {
  for (const [state, word] of [
    ["RUNNING", "running"],
    ["COMPLETED", "done"],
  ] as const) {
    const w = world();
    try {
      w.request(7, head("a"));
      w.observe(7, head("a"), "FAILED", ["Test"]);
      await w.pass();
      w.request(7, head("c"));
      w.observe(7, head("c"), "PASSED");
      w.database.sqlite.query("UPDATE review_jobs SET state = ?").run(state);
      await w.pass();
      expect(w.comments[0]!.body).toContain(`The review is ${word}.`);
    } finally {
      w.database.close();
    }
  }
});

test("Fixed names no review state when the review of the passing head failed or was cancelled", async () => {
  for (const state of ["FAILED", "CANCELLED"] as const) {
    const w = world();
    try {
      w.request(7, head("a"));
      w.observe(7, head("a"), "FAILED", ["Test"]);
      await w.pass();
      w.request(7, head("c"));
      w.observe(7, head("c"), "PASSED", [], false, "2026-12-06T06:10:00.000Z");
      w.database.sqlite.query("UPDATE review_jobs SET state = ?").run(state);
      await w.pass();
      // CI did pass, so the comment stops saying the review waits on it.
      expect(w.comments[0]!.body).toContain(
        `\n\n**Fixed.** CI passed on \`ccccccc\` (observed 2026-12-06 06:10 UTC).\n\n${FOOTER}`,
      );
      expect(w.comments[0]!.body).not.toContain("The review is");
      expect(w.notices()).toMatchObject([{ state: "RESOLVED", closed_reason: "fixed" }]);
    } finally {
      w.database.close();
    }
  }
});

test("a Stop of the review of a head whose CI passed still writes Fixed first", async () => {
  const w = world();
  try {
    w.request(7, head("a"));
    w.observe(7, head("a"), "FAILED", ["Test"]);
    await w.pass();
    w.request(7, head("c"));
    w.observe(7, head("c"), "PASSED", [], false, "2026-12-06T06:10:00.000Z");
    const job = w.database.sqlite.query<{ id: string }, []>("SELECT id FROM review_jobs").get()!;
    expect(w.repositories.cancelReviewJobById(job.id, "cancelled_by_dashboard")).toBe("cancelled");
    w.reset();
    await w.pass();
    expect(w.calls.map(({ kind }) => kind)).toEqual(["patch"]);
    expect(w.comments[0]!.body).toContain(
      `\n\n**Fixed.** CI passed on \`ccccccc\` (observed 2026-12-06 06:10 UTC).\n\n${FOOTER}`,
    );
    expect(w.notices()).toMatchObject([{ state: "RESOLVED", closed_reason: "fixed" }]);
  } finally {
    w.database.close();
  }
});

test("a pass on an earlier head is not Fixed once the request moved to a newer head", async () => {
  const w = world();
  try {
    w.request(7, head("a"));
    w.observe(7, head("a"), "FAILED", ["Test"]);
    await w.pass();
    w.request(7, head("c"));
    w.observe(7, head("c"), "PASSED", [], false, "2026-12-06T06:10:00.000Z");
    expect(w.database.sqlite.query("SELECT count(*) AS jobs FROM review_jobs").get()).toEqual({ jobs: 1 });
    // The pull request gets another head before the pass: nothing is known about its CI yet.
    w.request(7, head("d"));
    w.reset();
    await w.pass();
    expect(w.calls).toEqual([]);
    expect(w.notices()).toMatchObject([{ state: "ACTIVE" }]);

    w.observe(7, head("d"), "PASSED", [], false, "2026-12-06T06:20:00.000Z");
    await w.pass();
    expect(w.calls.map(({ kind }) => kind)).toEqual(["patch"]);
    expect(w.comments[0]!.body).toContain(
      `\n\n**Fixed.** CI passed on \`ddddddd\` (observed 2026-12-06 06:20 UTC). The review is queued.\n\n${FOOTER}`,
    );
    expect(w.comments[0]!.body).not.toContain("ccccccc");
  } finally {
    w.database.close();
  }
});

test("Fixed needs the pass and the review to belong to the repository's current review policy", async () => {
  const earlier = "f".repeat(64);
  // A pass observed under an earlier policy says nothing about the current one.
  const stalePass = world();
  try {
    const w = stalePass;
    w.request(7, head("a"));
    // A review queued for the head, whose CI then fails on a re-run, is waiting on CI too.
    w.observe(7, head("a"), "PASSED");
    w.observe(7, head("a"), "FAILED", ["Test"]);
    await w.pass();
    expect(w.notices()).toMatchObject([{ state: "ACTIVE" }]);
    w.repositories.recordCiAndEnqueue(
      repository.id,
      7,
      head("a"),
      "PASSED",
      undefined,
      { ...identity, reviewConfigId: earlier },
      false,
      false,
      0,
    );
    expect(
      w.database.sqlite.query("SELECT status, review_config_id FROM ci_snapshots ORDER BY rowid DESC LIMIT 1").get(),
    ).toEqual({ status: "PASSED", review_config_id: earlier });
    w.reset();
    await w.pass();
    expect(w.calls).toEqual([]);
    expect(w.notices()).toMatchObject([{ state: "ACTIVE" }]);

    w.observe(7, head("a"), "PASSED", [], false, "2026-12-06T06:10:00.000Z");
    await w.pass();
    expect(w.calls.map(({ kind }) => kind)).toEqual(["patch"]);
    expect(w.comments[0]!.body).toContain("**Fixed.** CI passed on `aaaaaaa` (observed 2026-12-06 06:10 UTC).");
  } finally {
    stalePass.database.close();
  }
  // A pass and its review that both belong to a policy the repository has since left.
  const leftPolicy = world();
  try {
    const w = leftPolicy;
    w.request(7, head("a"));
    w.observe(7, head("a"), "PASSED");
    w.observe(7, head("a"), "FAILED", ["Test"]);
    await w.pass();
    w.repositories.upsertRepository({ ...repository, reviewConfigId: earlier });
    w.observe(7, head("a"), "PASSED", [], false, "2026-12-06T06:10:00.000Z");
    expect(
      w.database.sqlite
        .query(
          `SELECT (SELECT review_config_id FROM ci_snapshots ORDER BY rowid DESC LIMIT 1) AS pass,
            (SELECT status FROM ci_snapshots ORDER BY rowid DESC LIMIT 1) AS status,
            (SELECT review_config_id FROM review_jobs) AS job, (SELECT review_config_id FROM repositories) AS current`,
        )
        .get(),
    ).toEqual({ pass: reviewConfigId, status: "PASSED", job: reviewConfigId, current: earlier });
    w.reset();
    await w.pass();
    expect(w.calls).toEqual([]);
    expect(w.notices()).toMatchObject([{ state: "ACTIVE" }]);

    w.repositories.upsertRepository(repository);
    await w.pass();
    expect(w.calls.map(({ kind }) => kind)).toEqual(["patch"]);
    expect(w.comments[0]!.body).toContain("**Fixed.** CI passed on `aaaaaaa` (observed 2026-12-06 06:10 UTC).");
  } finally {
    leftPolicy.database.close();
  }
  // A review that an earlier policy queued is not the review of this pass.
  const staleJob = world();
  try {
    const w = staleJob;
    w.request(7, head("a"));
    w.observe(7, head("a"), "PASSED");
    w.observe(7, head("a"), "FAILED", ["Test"]);
    await w.pass();
    w.database.sqlite.query("UPDATE review_jobs SET review_config_id = ?").run(earlier);
    w.repositories.recordCiSnapshot(repository.id, 7, head("a"), "PASSED", undefined, false, undefined, identity);
    w.reset();
    await w.pass();
    expect(w.calls).toEqual([]);
    expect(w.notices()).toMatchObject([{ state: "ACTIVE" }]);

    w.database.sqlite.query("UPDATE review_jobs SET review_config_id = ?").run(reviewConfigId);
    await w.pass();
    expect(w.calls.map(({ kind }) => kind)).toEqual(["patch"]);
    expect(w.comments[0]!.body).toContain("**Fixed.** CI passed on `aaaaaaa`");
  } finally {
    staleJob.database.close();
  }
});

test("a pull request the pass left undecided gets no write, and no notice of it is ended, until a pass decides", async () => {
  const w = world();
  try {
    for (const [number, sha] of [
      [7, head("a")],
      [8, head("b")],
    ] as const) {
      w.request(number, sha);
      w.observe(number, sha, "FAILED", ["Test"]);
    }
    // The key is the pull request in its repository: the same number elsewhere does not count.
    await w.pass({ pullRequests: [`${repository.id}:7`, "another-repository:8"] });
    expect(w.calls.map(({ kind, number }) => ({ kind, number }))).toEqual([{ kind: "post", number: 8 }]);
    expect(w.notices().map(({ pull_request_number }) => pull_request_number)).toEqual([8]);
    await w.pass();
    expect(w.calls.map(({ kind, number }) => ({ kind, number }))).toEqual([
      { kind: "post", number: 8 },
      { kind: "post", number: 7 },
    ]);
    // An edit and an ending wait as well.
    w.observe(7, head("a"), "FAILED", ["Lint", "Test"]);
    w.repositories.clearReviewRequest(repository.id, 8, "Review request is no longer active", head("b"));
    w.reset();
    await w.pass({ pullRequests: [`${repository.id}:7`, `${repository.id}:8`] });
    expect(w.calls).toEqual([]);
    expect(w.notices().map(({ state }) => state)).toEqual(["ACTIVE", "ACTIVE"]);
    await w.pass();
    expect(w.calls.map(({ kind, number }) => ({ kind, number }))).toEqual([{ kind: "patch", number: 7 }]);
    expect(
      w
        .notices()
        .map(({ pull_request_number, state, closed_reason }) => ({ pull_request_number, state, closed_reason })),
    ).toEqual([
      { pull_request_number: 8, state: "ABANDONED", closed_reason: "ended" },
      { pull_request_number: 7, state: "ACTIVE", closed_reason: null },
    ]);
  } finally {
    w.database.close();
  }
});

test("nothing is written about a repository the pass did not read, and none of its notices is ended, until a pass has read it", async () => {
  const w = world();
  try {
    w.request(7, head("a"));
    w.observe(7, head("a"), "FAILED", ["Test"]);
    // By repository id: another repository the pass did not read holds nothing here.
    await w.pass({ repositories: [repository.id] });
    expect(w.calls).toEqual([]);
    expect(w.notices()).toEqual([]);
    await w.pass({ repositories: ["another-repository"] });
    expect(w.calls.map(({ kind, number }) => ({ kind, number }))).toEqual([{ kind: "post", number: 7 }]);
    // An edit and an ending wait as well.
    w.request(8, head("b"));
    w.observe(8, head("b"), "FAILED", ["Test"]);
    await w.pass();
    w.observe(7, head("a"), "FAILED", ["Lint", "Test"]);
    w.repositories.clearReviewRequest(repository.id, 8, "Review request is no longer active", head("b"));
    w.reset();
    await w.pass({ repositories: [repository.id] });
    expect(w.calls).toEqual([]);
    expect(w.notices().map(({ state }) => state)).toEqual(["ACTIVE", "ACTIVE"]);
    await w.pass();
    expect(w.calls.map(({ kind, number }) => ({ kind, number }))).toEqual([{ kind: "patch", number: 7 }]);
    expect(
      w
        .notices()
        .map(({ pull_request_number, state, closed_reason }) => ({ pull_request_number, state, closed_reason })),
    ).toEqual([
      { pull_request_number: 7, state: "ACTIVE", closed_reason: null },
      { pull_request_number: 8, state: "ABANDONED", closed_reason: "ended" },
    ]);
  } finally {
    w.database.close();
  }
});

test("other endings stop tracking without editing the comment", async () => {
  const endings: readonly [string, (w: ReturnType<typeof world>) => void][] = [
    ["closed, merged or draft", (w) => w.observe(7, head("a"), "CANCELLED")],
    [
      "request removed",
      (w) => w.repositories.clearReviewRequest(repository.id, 7, "Review request is no longer active", head("a")),
    ],
    ["switch off", (w) => w.repositories.upsertRepository({ ...repository, prNotices: false })],
    ["repository disabled", (w) => w.repositories.upsertRepository({ ...repository, enabled: false })],
    ["passed CI no longer required", (w) => w.repositories.upsertRepository({ ...repository, requirePassedCi: false })],
    [
      "operator stop",
      (w) => {
        const job = w.database.sqlite.query<{ id: string }, []>("SELECT id FROM review_jobs").get()!;
        expect(w.repositories.cancelReviewJobById(job.id, "cancelled_by_dashboard")).toBe("cancelled");
      },
    ],
  ];
  for (const [label, end] of endings) {
    const w = world();
    try {
      w.request(7, head("a"));
      // A review queued for the head, whose CI then fails on a re-run, is waiting on CI too.
      if (label === "operator stop") w.observe(7, head("a"), "PASSED");
      w.observe(7, head("a"), "FAILED", ["Test"]);
      await w.pass();
      expect(w.notices()).toMatchObject([{ state: "ACTIVE" }]);
      const posted = w.comments[0]!.body;
      end(w);
      w.reset();
      await w.pass();
      await w.pass();
      expect({ label, calls: w.calls }).toEqual({ label, calls: [] });
      expect(w.notices()).toMatchObject([{ state: "ABANDONED" }]);
      expect(w.comments[0]!.body).toBe(posted);
    } finally {
      w.database.close();
    }
  }
});

test("a failure observed under an earlier review policy is not the dashboard's CI failed card", async () => {
  const w = world();
  try {
    w.request(7, head("a"));
    w.repositories.recordCiAndEnqueue(
      repository.id,
      7,
      head("a"),
      "FAILED",
      undefined,
      { ...identity, reviewConfigId: "f".repeat(64) },
      false,
      false,
      0,
      undefined,
      undefined,
      undefined,
      false,
      ["Test"],
    );
    await w.pass();
    expect(w.calls).toEqual([]);
    expect(w.notices()).toEqual([]);
  } finally {
    w.database.close();
  }
});

test("a stopped head whose CI then fails gets no notice and no rows", async () => {
  const w = world();
  try {
    w.request(7, head("a"));
    w.observe(7, head("a"), "PASSED");
    const job = w.database.sqlite.query<{ id: string }, []>("SELECT id FROM review_jobs").get()!;
    expect(w.repositories.cancelReviewJobById(job.id, "cancelled_by_dashboard")).toBe("cancelled");
    w.observe(7, head("a"), "FAILED", ["Test"]);
    for (let index = 0; index < 3; index += 1) await w.pass();
    expect(w.calls).toEqual([]);
    expect(w.notices()).toEqual([]);
  } finally {
    w.database.close();
  }
});

test("a crash after the POST adopts the comment by its marker; otherwise it posts again", async () => {
  for (const remote of ["posted", "foreign", "lost"] as const) {
    const w = world();
    try {
      w.request(7, head("a"));
      w.observe(7, head("a"), "FAILED", ["Test"]);
      w.hooks.post = (body) => {
        w.hooks.post = undefined;
        if (remote !== "lost") w.comments.push({ id: 42, body, userId: remote === "posted" ? PUBLISHER : "999" });
        throw new Error("connection reset after the POST");
      };
      await w.pass();
      expect(w.notices()).toMatchObject([{ state: "POSTING", comment_id: null }]);
      w.reset();
      await w.pass();
      if (remote === "posted") {
        expect(w.calls.map(({ kind }) => kind)).toEqual(["list"]);
        expect(w.notices()).toMatchObject([{ state: "ACTIVE", comment_id: 42 }]);
      } else {
        expect(w.calls.map(({ kind }) => kind)).toEqual(["list", "post"]);
        expect(w.notices()).toMatchObject([{ state: "ACTIVE", comment_id: FIRST_COMMENT_ID }]);
      }
      w.reset();
      await w.pass();
      expect(w.calls).toEqual([]);
    } finally {
      w.database.close();
    }
  }
});

test("a PATCH that returns 404 stops tracking and the deleted comment is not posted again", async () => {
  const w = world();
  try {
    w.request(7, head("a"));
    w.observe(7, head("a"), "FAILED", ["Test"]);
    await w.pass();
    w.comments.length = 0; // deleted on GitHub
    w.observe(7, head("a"), "FAILED", ["Lint"]);
    w.reset();
    await w.pass();
    expect(w.calls.map(({ kind }) => kind)).toEqual(["patch"]);
    expect(w.notices()).toMatchObject([{ state: "ABANDONED", closed_reason: "comment_deleted" }]);
    expect(w.logs).toEqual([]);
    w.reset();
    await w.pass();
    w.observe(7, head("a"), "FAILED", ["Build"]);
    await w.pass();
    expect(w.calls).toEqual([]);
    // A new failing head is a new statement.
    w.request(7, head("c"));
    w.observe(7, head("c"), "FAILED", ["Test"]);
    await w.pass();
    expect(w.calls.map(({ kind }) => kind)).toEqual(["post"]);
  } finally {
    w.database.close();
  }
});

test("a CI observation that lands during a pass keeps the write it contradicts from being made", async () => {
  const w = world();
  try {
    w.request(7, head("a"));
    w.observe(7, head("a"), "FAILED", ["Test"]);
    // CI is observed again while the pass waits for the publisher id: the POST is skipped.
    w.hooks.publisher = () => {
      w.hooks.publisher = undefined;
      w.observe(7, head("a"), "PENDING");
    };
    await w.pass();
    expect(w.calls).toEqual([]);
    expect(w.notices()).toMatchObject([{ state: "PENDING" }]);
    // The next pass abandons it: nothing on GitHub, nothing due.
    await w.pass();
    expect(w.calls).toEqual([]);
    expect(w.notices()).toMatchObject([{ state: "ABANDONED", closed_reason: "not_due" }]);

    // Two active notices: the first edit races a new observation of the second PR.
    w.observe(7, head("a"), "FAILED", ["Test"]);
    w.request(8, head("8"));
    w.observe(8, head("8"), "FAILED", ["Test"]);
    await w.pass();
    expect(w.notices().filter((notice) => notice.state === "ACTIVE")).toHaveLength(2);
    w.observe(7, head("a"), "FAILED", ["Lint"]);
    w.observe(8, head("8"), "FAILED", ["Lint"]);
    w.reset();
    // Whichever PR is edited first, the other one's CI is observed again meanwhile.
    const other = (number: number) => (number === 7 ? 8 : 7);
    const sha = (number: number) => (number === 7 ? head("a") : head("8"));
    w.hooks.patch = () => {
      w.hooks.patch = undefined;
      const raced = other(w.calls[0]!.number);
      w.observe(raced, sha(raced), "FAILED", ["Build"]);
    };
    await w.pass();
    expect(w.calls).toHaveLength(1);
    const raced = other(w.calls[0]!.number);
    w.reset();
    await w.pass();
    expect(w.calls.map(({ kind, number }) => ({ kind, number }))).toEqual([{ kind: "patch", number: raced }]);
    expect(w.calls[0]!.body).toContain("<code>Build</code>");
  } finally {
    w.database.close();
  }
});

const committedStateChanges: readonly [string, (w: ReturnType<typeof world>, number: number, sha: string) => void][] = [
  ["repository disabled", (w) => w.repositories.upsertRepository({ ...repository, enabled: false })],
  ["repository removed", (w) => expect(w.repositories.removeRepository(repository.id)).toBe(true)],
  ["passed CI no longer required", (w) => w.repositories.upsertRepository({ ...repository, requirePassedCi: false })],
  ["switch off", (w) => w.repositories.upsertRepository({ ...repository, prNotices: false })],
  [
    "request removed",
    (w, number, sha) =>
      w.repositories.clearReviewRequest(repository.id, number, "Review request is no longer active", sha),
  ],
  ["a newer head", (w, number) => w.request(number, head("e"))],
];
for (const [label, change] of committedStateChanges) {
  test(`a write is reserved only while its reason still holds in committed state: ${label}`, async () => {
    // The POST: the state changes while the pass waits for the publisher id.
    const posting = world();
    try {
      const w = posting;
      w.request(7, head("a"));
      w.observe(7, head("a"), "FAILED", ["Test"]);
      w.hooks.publisher = () => {
        w.hooks.publisher = undefined;
        change(w, 7, head("a"));
      };
      await w.pass();
      await w.pass();
      expect({ label, calls: w.calls }).toEqual({ label, calls: [] });
      expect(w.notices()).toMatchObject([{ state: "ABANDONED", comment_id: null }]);
    } finally {
      posting.database.close();
    }
    // The PATCH: two edits are due, and the state changes while the first one is on its way.
    for (const due of ["a new failing set", "Fixed"] as const) {
      const patching = world();
      try {
        const w = patching;
        const sha = (number: number) => (number === 7 ? head("a") : head("8"));
        for (const number of [7, 8]) {
          w.request(number, sha(number));
          w.observe(number, sha(number), "FAILED", ["Test"]);
        }
        await w.pass();
        expect(w.notices().filter((notice) => notice.state === "ACTIVE")).toHaveLength(2);
        for (const number of [7, 8])
          if (due === "Fixed") w.observe(number, sha(number), "PASSED", [], false, "2026-12-06T06:10:00.000Z");
          else w.observe(number, sha(number), "FAILED", ["Lint"]);
        const bodies = new Map(w.comments.map((comment) => [comment.id, comment.body]));
        w.reset();
        w.hooks.patch = () => {
          w.hooks.patch = undefined;
          const raced = w.calls[0]!.number === 7 ? 8 : 7;
          change(w, raced, sha(raced));
        };
        await w.pass();
        await w.pass();
        const other = w.comments.find((comment) => comment.id !== w.calls[0]!.commentId)!;
        if (due === "Fixed" && label === "request removed") {
          // Fixed outranks the pull request's own endings: the head already qualifies.
          expect(w.calls.map(({ kind }) => kind)).toEqual(["patch", "patch"]);
          expect(other.body).toContain("**Fixed.** CI passed on");
          continue;
        }
        // Only the first edit is made; the other comment stays as it was.
        expect({ label, due, calls: w.calls.map(({ kind }) => kind) }).toEqual({ label, due, calls: ["patch"] });
        expect(other.body).toBe(bodies.get(other.id)!);
      } finally {
        patching.database.close();
      }
    }
  });
}

test("a pass makes at most three writes and leaves the rest for the next pass", async () => {
  const w = world();
  try {
    for (const number of [1, 2, 3, 4]) {
      w.request(number, head(String(number)));
      w.observe(number, head(String(number)), "FAILED", ["Test"]);
    }
    await w.pass();
    expect(w.calls.map(({ kind }) => kind)).toEqual(["post", "post", "post"]);
    const first = w.calls.map(({ number }) => number);
    w.reset();
    await w.pass();
    expect(w.calls.map(({ kind, number }) => ({ kind, number }))).toEqual([
      { kind: "post", number: [1, 2, 3, 4].find((number) => !first.includes(number))! },
    ]);
    w.reset();
    await w.pass();
    expect(w.calls).toEqual([]);
  } finally {
    w.database.close();
  }
});

test("every waiting request is a candidate, however many the dashboard would list", async () => {
  const w = world();
  try {
    // More than one dashboard page of requests, all waiting on failed CI.
    const numbers = Array.from({ length: 203 }, (_, index) => index + 1);
    for (const number of numbers) {
      const sha = number.toString(16).padStart(40, "0");
      w.request(number, sha);
      w.observe(number, sha, "FAILED", ["Test"]);
    }
    expect(w.repositories.pullRequestNoticeSubjects().filter((subject) => subject.failing)).toHaveLength(203);
    await w.pass();
    expect(w.calls.map(({ kind }) => kind)).toEqual(["post", "post", "post"]);
    expect(
      w
        .notices()
        .map((notice) => notice.pull_request_number)
        .sort((left, right) => left - right),
    ).toEqual(numbers);
  } finally {
    w.database.close();
  }
});

test("a notice that never reached GitHub is posted after the switch is turned off and on again", async () => {
  const w = world();
  try {
    for (const number of [1, 2, 3, 4]) {
      w.request(number, head(String(number)));
      w.observe(number, head(String(number)), "FAILED", ["Test"]);
    }
    await w.pass();
    const posted = w.calls.map(({ number }) => number);
    expect(posted).toHaveLength(3);
    const waiting = [1, 2, 3, 4].find((number) => !posted.includes(number))!;
    expect(w.notices().find((notice) => notice.pull_request_number === waiting)).toMatchObject({
      state: "PENDING",
      publisher_user_id: null,
    });

    w.repositories.upsertRepository({ ...repository, prNotices: false });
    w.reset();
    await w.pass();
    expect(w.calls).toEqual([]);
    expect(w.notices().map(({ state }) => state)).toEqual(["ABANDONED", "ABANDONED", "ABANDONED", "ABANDONED"]);

    // The three comments that exist are not posted again; the one that never existed is.
    w.repositories.upsertRepository({ ...repository, prNotices: true });
    await w.pass();
    await w.pass();
    expect(w.calls.map(({ kind, number }) => ({ kind, number }))).toEqual([{ kind: "post", number: waiting }]);
    expect(w.comments).toHaveLength(4);
  } finally {
    w.database.close();
  }
});

test("a POST reserved before the repository went off is settled by its marker once it is back on", async () => {
  for (const [remote, off] of [
    ["posted", { prNotices: false }],
    ["lost", { prNotices: false }],
    ["posted", { enabled: false }],
    ["lost", { enabled: false }],
  ] as const) {
    const w = world();
    try {
      w.request(7, head("a"));
      w.observe(7, head("a"), "FAILED", ["Test"]);
      w.hooks.post = (body) => {
        w.hooks.post = undefined;
        if (remote === "posted") w.comments.push({ id: 42, body, userId: PUBLISHER });
        throw new Error("connection reset after the POST");
      };
      await w.pass();
      expect(w.notices()).toMatchObject([{ state: "POSTING", comment_id: null }]);

      // Whether the POST landed is unknown, so the reservation stays open and nothing is called.
      w.repositories.upsertRepository({ ...repository, ...off });
      w.reset();
      await w.pass();
      await w.pass();
      expect(w.calls).toEqual([]);
      expect(w.notices()).toMatchObject([{ state: "POSTING", comment_id: null, closed_reason: null }]);

      w.repositories.upsertRepository({ ...repository, prNotices: true });
      await w.pass();
      expect(w.calls.map(({ kind }) => kind)).toEqual(remote === "posted" ? ["list"] : ["list", "post"]);
      expect(w.notices()).toMatchObject([{ state: "ACTIVE", comment_id: remote === "posted" ? 42 : FIRST_COMMENT_ID }]);
      expect(w.comments).toHaveLength(1);

      // The adopted or posted comment is the one later edits go to.
      w.observe(7, head("a"), "PASSED");
      w.reset();
      await w.pass();
      expect(w.calls.map(({ kind, commentId }) => ({ kind, commentId }))).toEqual([
        { kind: "patch", commentId: remote === "posted" ? 42 : FIRST_COMMENT_ID },
      ]);
      expect(w.comments[0]!.body).toContain("**Fixed.**");
    } finally {
      w.database.close();
    }
  }
});

test("a reserved POST that did not land and is no longer due after a switch-off leaves the head unreported", async () => {
  const w = world();
  try {
    w.request(7, head("a"));
    w.observe(7, head("a"), "FAILED", ["Test"]);
    w.hooks.post = () => {
      w.hooks.post = undefined;
      throw new Error("connection reset before the POST");
    };
    await w.pass();
    w.repositories.upsertRepository({ ...repository, prNotices: false });
    await w.pass();
    // CI is running again when notices return: nothing is due, and the listing shows no comment.
    w.observe(7, head("a"), "PENDING", [], true);
    w.repositories.upsertRepository({ ...repository, prNotices: true });
    w.reset();
    await w.pass();
    expect(w.calls.map(({ kind }) => kind)).toEqual(["list"]);
    expect(w.notices()).toMatchObject([{ state: "ABANDONED", closed_reason: "not_due", comment_id: null }]);
    // The same head failing again was never reported, so it is.
    w.observe(7, head("a"), "FAILED", ["Test"]);
    w.reset();
    await w.pass();
    expect(w.calls.map(({ kind }) => kind)).toEqual(["post"]);
    expect(w.comments).toHaveLength(1);
  } finally {
    w.database.close();
  }
});

test("a write GitHub refuses stops tracking; a rejected credential waits for the next pass", async () => {
  for (const [stderr, state] of [
    ["gh: Unprocessable Entity (HTTP 422)", "ABANDONED"],
    // A 404 on the POST is the pull request or repository, so it is logged like any refusal.
    ["gh: Not Found (HTTP 404)", "ABANDONED"],
    ["gh: Bad credentials (HTTP 401)", "POSTING"],
    ["gh: Server Error (HTTP 502)", "POSTING"],
  ] as const) {
    const w = world();
    try {
      w.request(7, head("a"));
      w.observe(7, head("a"), "FAILED", ["Test"]);
      w.hooks.post = () => {
        throw new GhApiError(1, stderr);
      };
      await w.pass();
      expect({ stderr, notices: w.notices() }).toMatchObject({ stderr, notices: [{ state }] });
      expect(w.logs.some((entry) => entry.includes("refused by GitHub"))).toBe(state === "ABANDONED");
    } finally {
      w.database.close();
    }
  }
});

test("renderPullRequestNotice renders only what the row stores", () => {
  const body = renderPullRequestNotice({
    id: "n-1",
    entries: [
      {
        kind: "ci_failed",
        headSha: head("a"),
        snapshotId: "s-1",
        observedAt: "2026-12-06T05:46:59.999Z",
        checks: { names: ["Check", "Test"], total: 2 },
      },
      {
        kind: "fixed",
        headSha: head("d"),
        snapshotId: "s-2",
        observedAt: "2026-12-06T06:10:00.000Z",
        review: "queued",
      },
    ],
  });
  expect(body).toBe(
    [
      struckFailedEntry(head("a"), "2026-12-06 05:46 UTC", "<code>Check</code>, <code>Test</code>"),
      "**Fixed.** CI passed on `ddddddd` (observed 2026-12-06 06:10 UTC). The review is queued.",
      FOOTER,
      "<!-- parang:pr-notice.v1:n-1 -->",
    ].join("\n\n"),
  );
});

test("failing check names are stored with the snapshot under the same cursor check", () => {
  const w = world();
  try {
    const observation = {
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: head("a"),
      status: "FAILED" as const,
      failedChecks: [
        { name: "Test", state: "FAILURE", bucket: "fail" as const },
        { name: "Lint", state: "FAILURE", bucket: "fail" as const },
      ],
      ciSnapshotCursor: null,
    };
    expect(persistCiObservationSnapshot(w.repositories, observation)).toBeDefined();
    expect(w.database.sqlite.query("SELECT failed_checks_json FROM ci_snapshots").all()).toEqual([
      { failed_checks_json: JSON.stringify({ names: ["Lint", "Test"], total: 2 }) },
    ]);
    // A stale observation drops its names with its snapshot.
    expect(persistCiObservationSnapshot(w.repositories, observation)).toBeUndefined();
    expect(w.database.sqlite.query("SELECT COUNT(*) AS rows FROM ci_snapshots").get()).toEqual({ rows: 1 });
  } finally {
    w.database.close();
  }
});

test("failing checks are counted before their names are clipped for display", async () => {
  const shared = "x".repeat(NOTICE_CHECK_NAME_MAX_LENGTH);
  expect(boundedFailedCheckNames([`${shared} unit`, `${shared} lint`, "Build", "Build"])).toEqual({
    names: ["Build", shared],
    total: 3,
  });
  const w = world();
  try {
    w.request(7, head("a"));
    w.observe(7, head("a"), "FAILED", [`${shared} unit`, `${shared} lint`]);
    await w.pass();
    expect(w.comments[0]!.body).toContain(`- Failing checks: <code>${shared}</code>, and 1 more`);
    // One of the two is fixed: the count changes although the one displayed name does not.
    w.observe(7, head("a"), "FAILED", [`${shared} lint`], false, "2026-12-06T05:50:00.000Z");
    w.reset();
    await w.pass();
    expect(w.calls.map(({ kind }) => kind)).toEqual(["patch"]);
    expect(w.comments[0]!.body).toContain(`- Failing checks: <code>${shared}</code>\n`);
  } finally {
    w.database.close();
  }
});

test("the PR notice switch defaults on, persists, and is kept by updates that omit it", () => {
  const w = world();
  try {
    expect(w.repositories.getRepository(repository.id)?.prNotices).toBeTrue();
    w.repositories.upsertRepository({ ...repository, prNotices: false });
    expect(w.repositories.getRepository(repository.id)?.prNotices).toBeFalse();
    w.repositories.upsertRepository(repository);
    expect(w.repositories.getRepository(repository.id)?.prNotices).toBeFalse();
    expect(policyReviewConfigId({ ...policy, prNotices: false } as typeof policy, "github.com")).toBe(reviewConfigId);
  } finally {
    w.database.close();
  }
});

test("the gateway posts, edits and lists issue comments through gh api", async () => {
  const seen: { args: readonly string[]; stdin?: string }[] = [];
  const runner: CommandRunner = async ({ args, stdin }) => {
    seen.push({ args, ...(typeof stdin === "string" ? { stdin } : {}) });
    if (args[3] === "POST") return { exitCode: 0, stdout: JSON.stringify({ id: FIRST_COMMENT_ID }), stderr: "" };
    if (args[3] === "PATCH") return { exitCode: 0, stdout: "{}", stderr: "" };
    return {
      exitCode: 0,
      stdout: JSON.stringify([
        [{ id: FIRST_COMMENT_ID, body: "one", user: { login: "reviewer", id: 101 } }],
        [{ id: FIRST_COMMENT_ID + 1, body: "two", user: { login: "ghost", id: "bad" } }],
      ]),
      stderr: "",
    };
  };
  const gateway = createGhGateway({ kind: "github_user", token: "token" }, runner);
  const pr = { owner: "acme", repo: "widget", number: 7 };
  expect(await gateway.createIssueComment!(pr, "hello")).toBe(FIRST_COMMENT_ID);
  await gateway.updateIssueComment!(pr, FIRST_COMMENT_ID, "edited");
  expect(await gateway.listIssueComments!(pr)).toEqual([
    { id: FIRST_COMMENT_ID, body: "one", userId: "101" },
    { id: FIRST_COMMENT_ID + 1, body: "two", userId: null },
  ]);
  expect(seen).toEqual([
    {
      args: ["api", "repos/acme/widget/issues/7/comments", "--method", "POST", "--input", "-"],
      stdin: JSON.stringify({ body: "hello" }),
    },
    {
      args: ["api", "repos/acme/widget/issues/comments/3000000001", "--method", "PATCH", "--input", "-"],
      stdin: JSON.stringify({ body: "edited" }),
    },
    {
      args: ["api", "repos/acme/widget/issues/7/comments?per_page=100", "--method", "GET", "--paginate", "--slurp"],
    },
  ]);
});

test("a rate-limited notice write waits for its own gate and never blocks discovery", async () => {
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  repositories.upsertRepository(repository);
  const calls: string[] = [];
  const runner: CommandRunner = async ({ args }) => {
    const ok = (value: unknown) => ({ exitCode: 0, stdout: JSON.stringify(value), stderr: "" });
    if (args[1] === "user") return ok({ id: 101, login: "reviewer" });
    if (args[1]?.startsWith("repos/acme/widget/pulls?state=open")) {
      calls.push("list");
      return ok([]);
    }
    if (args[1] === "repos/acme/widget/issues/7/comments" && args[3] === "POST") {
      calls.push("post");
      return {
        exitCode: 1,
        stdout: "",
        stderr:
          "gh: You have exceeded a secondary rate limit. Please wait a few minutes before you try again. (HTTP 403)",
      };
    }
    if (args[1] === "rate_limit") return ok({ resources: { core: { reset: Math.floor(Date.now() / 1000) + 60 } } });
    throw new Error(`unexpected gh command: ${args.join(" ")}`);
  };
  try {
    const runtime = await createProductionControlRuntime({
      config: { providers: { github: {} } },
      repositories,
      runner,
      environment: { PARANG_GITHUB_USER_TOKEN: "token" },
    });
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: head("a"),
      source: "poll",
    });
    repositories.recordCiAndEnqueue(
      repository.id,
      7,
      head("a"),
      "FAILED",
      undefined,
      identity,
      false,
      false,
      0,
      undefined,
      undefined,
      undefined,
      false,
      ["Test"],
    );
    const signal = new AbortController().signal;
    await runtime.processPullRequestNotices!(signal, new Date().toISOString(), {
      repositories: new Set(),
      pullRequests: new Set(),
    });
    expect(calls).toEqual(["post"]);
    expect(runtime.rateLimitGate?.isBlocked()).toBeFalse();
    // The notice gate holds the next notice pass; discovery still lists.
    await runtime.processPullRequestNotices!(signal, new Date().toISOString(), {
      repositories: new Set(),
      pullRequests: new Set(),
    });
    await runtime.discoverOpenPullRequests!(repository);
    expect(calls).toEqual(["post", "list"]);
    expect(database.sqlite.query("SELECT state FROM pull_request_notices_v1").all()).toEqual([{ state: "POSTING" }]);
  } finally {
    database.close();
  }
});

test("a PR already failing at the upgrade is commented on once a poll pass reads its CI again", async () => {
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  repositories.upsertRepository(repository);
  const requestEpoch = "2026-12-01T00:00:00.000Z";
  const pullRequest = {
    number: 7,
    headRefOid: head("a"),
    baseRefOid: baseSha,
    baseRefName: "main",
    title: "Failing fixture",
    body: "Failing fixture body",
    authorLogin: "contributor",
    requestedReviewers: ["reviewer"],
    state: "OPEN" as const,
    isDraft: false,
    mergeable: "MERGEABLE" as const,
  };
  const posts: string[] = [];
  let ciReads = 0;
  const gateway = {
    verifyUser: async () => ({ id: PUBLISHER, login: "reviewer" }),
    getPullRequest: async () => pullRequest,
    getPullRequestReviewRequests: async () => [{ login: "reviewer", requestedAt: requestEpoch }],
    getPullRequestReviews: async () => [],
    getCoherentPullRequestObservation: async () => {
      ciReads += 1;
      return {
        pullRequest,
        checks: ciRollupChecks("FAILURE", [
          { name: "Test", state: "FAILURE", bucket: "fail", running: false, link: null },
        ]),
        description: createDescriptionObservationV1(pullRequest),
        mergeabilityObservedAt: new Date().toISOString(),
      };
    },
    createIssueComment: async (_pr: unknown, body: string) => {
      posts.push(body);
      return FIRST_COMMENT_ID;
    },
    updateIssueComment: async () => {
      throw new Error("the first comment needs no edit");
    },
    listIssueComments: async () => [],
  } as unknown as GhGateway;
  try {
    const runtime = await createProductionControlRuntime({
      config: { providers: { github: {} } },
      repositories,
      environment: { PARANG_GITHUB_USER_TOKEN: "token" },
      seams: { gateway },
    });
    // What a daemon from before schema 103 leaves: a waiting request whose settled FAILED
    // snapshot carries no check names.
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: head("a"),
      source: "poll",
      requestedAt: requestEpoch,
      requestEpoch,
    });
    repositories.recordCiAndEnqueue(repository.id, 7, head("a"), "FAILED", undefined, identity, false, false, 0);
    expect(database.sqlite.query("SELECT status, failed_checks_json FROM ci_snapshots").all()).toEqual([
      { status: "FAILED", failed_checks_json: null },
    ]);
    // Without names there is nothing true to say yet.
    await runtime.processPullRequestNotices!(new AbortController().signal, new Date().toISOString(), {
      repositories: new Set(),
      pullRequests: new Set(),
    });
    expect(posts).toEqual([]);
    expect(database.sqlite.query("SELECT id FROM pull_request_notices_v1").all()).toEqual([]);

    // The daemon's own passes: an unchanged failing head is read again, its names are stored
    // with the new snapshot, and the notice step of that same pass comments.
    const lifecycle = startDaemonLifecycle(repositories, {
      reconciliationIntervalMs: 120_000,
      refreshCi: runtime.refreshCi,
      refreshCiBatch: runtime.refreshCiBatch!,
      refreshWaitingMergeability: runtime.refreshWaitingMergeability!,
      processPullRequestNotices: runtime.processPullRequestNotices!,
    });
    try {
      await lifecycle.startupReady;
      let passes = 0;
      while (posts.length === 0 && passes < 8) {
        passes += 1;
        await lifecycle.refresh();
      }
      expect({ passes, ciReads, posts: posts.length }).toEqual({ passes: 0, ciReads: 1, posts: 1 });
      expect(posts[0]).toContain("- Failing checks: <code>Test</code>");
      expect(posts[0]).toContain("- Head: `aaaaaaa`");
      expect(
        database.sqlite.query("SELECT failed_checks_json FROM ci_snapshots ORDER BY rowid DESC LIMIT 1").get(),
      ).toEqual({ failed_checks_json: JSON.stringify({ names: ["Test"], total: 1 }) });
      // Later passes read the head again and say nothing new.
      await lifecycle.refresh();
      await lifecycle.refresh();
      expect(posts).toHaveLength(1);
    } finally {
      await lifecycle();
    }
  } finally {
    database.close();
  }
});
