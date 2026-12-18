// Merge-conflict PR notices (#216, Part 2): the second kind of notice in the machinery of
// test/pull-request-notice.test.ts. A waiting request whose head conflicts with its base, and
// for which CI has not run, gets one editable issue comment; an explicit MERGEABLE read or a
// review of the passing head writes Fixed.
import { Database } from "bun:sqlite";
import { afterEach, expect, setSystemTime, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDaemonLifecycle } from "../src/cli/daemon/lifecycle.js";
import { policyReviewConfigId } from "../src/cli/policy-identity.js";
import { sha256Hex } from "../src/contracts/canonical.js";
import type { GhGateway } from "../src/github-user/gh-gateway.js";
import { getPullRequestGraphQlChecks } from "../src/github-user/gh-gateway-pr.js";
import { GhApiError } from "../src/github-user/gh-gateway-repository.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import type { CommandRunner } from "../src/github-user/types.js";
import { StructuredLogger } from "../src/observability/logger.js";
import { gjcReviewPolicyDigest } from "../src/runtime/gjc-review-session.js";
import { createProductionControlRuntime } from "../src/runtime/production.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import { WAITING_MERGEABILITY_MAX_AGE_MS, waitingMergeabilityLifetimeMs } from "../src/storage/repository-types.js";
import { migrations, SCHEMA_VERSION } from "../src/storage/schema.js";
import { persistCiObservationSnapshot, processCiObservation } from "../src/workers/ci-gate.js";
import {
  conflictNoticesAwaitingRead,
  type PullRequestNoticeOptions,
  processPullRequestNotices,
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
/** When each world starts; the clock stands still unless a test moves it. */
const START = "2026-12-06T05:46:30.000Z";
/** The lifetime a daemon at the default poll interval stamps on a display observation. */
const LIFETIME_MS = waitingMergeabilityLifetimeMs(120_000);

afterEach(() => setSystemTime());

interface Comment {
  id: number;
  body: string;
  userId: string | null;
}

function world() {
  setSystemTime(new Date(START));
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
  /** One notice pass; `since` is when the daemon pass that runs it began. */
  const pass = (since?: string) =>
    processPullRequestNotices({
      repositories,
      gateway,
      publisherUserId: async () => {
        hooks.publisher?.();
        return PUBLISHER;
      },
      signal: new AbortController().signal,
      ...(since === undefined ? {} : { conflictReadSince: since }),
      logger: new StructuredLogger({ write: (entry) => logs.push(entry) }),
    });
  const request = (number: number, sha: string) =>
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: number,
      headSha: sha,
      source: "poll",
    });
  /** One CI observation of the head, stored now. */
  const observe = (
    number: number,
    sha: string,
    status: "FAILED" | "PASSED" | "PENDING" | "CANCELLED",
    names: readonly string[] = [],
    running = false,
  ) => {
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
      {
        ...identity,
        displayCiObservedAt: new Date().toISOString(),
        ...(status === "PASSED" ? ciProof("SUCCESS", "SATISFIED") : {}),
      },
      undefined,
      false,
      names,
    );
    database.sqlite
      .query(
        "UPDATE ci_snapshots SET observed_at = ? WHERE rowid = (SELECT MAX(rowid) FROM ci_snapshots WHERE pull_request_number = ?)",
      )
      .run(new Date().toISOString(), number);
  };
  /** A review of the head asked for by hand is queued, whatever its CI says. */
  const queueManualReview = (number: number, sha: string, status: "PENDING" | "PASSED") => {
    repositories.recordCiAndEnqueue(
      repository.id,
      number,
      sha,
      status,
      undefined,
      identity,
      false,
      false,
      0,
      undefined,
      undefined,
      "manual",
    );
    expect(
      database.sqlite
        .query<{ state: string; request_authority: string; head_sha: string }, [number]>(
          "SELECT state, request_authority, head_sha FROM review_jobs WHERE pull_request_number = ?",
        )
        .all(number),
    ).toEqual([{ state: "QUEUED", request_authority: "manual", head_sha: sha }]);
  };
  /** The request is gone, and a review of the head asked for by hand is queued: its card is the waiting one. */
  const manualReviewOnly = (number: number, sha: string, status: "PENDING" | "PASSED") => {
    repositories.clearReviewRequest(repository.id, number, "Review request is no longer active");
    queueManualReview(number, sha, status);
  };
  /** The waiting card of the head, as a read captures it before it asks GitHub. */
  const authority = (number: number, sha: string) => {
    const captured = repositories.captureWaitingMergeabilityAuthority(repository.id, number, sha);
    if (!captured) throw new Error(`expected pull request ${number} to be waiting on ${sha.slice(0, 7)}`);
    return captured;
  };
  /**
   * A read, made now, that reports the head CONFLICTING with `base`. Without `noChecks` it is
   * the conflict as most reads store it: a read of the pull request alone (the display pass),
   * or a read that found checks on the head, whose CI state `observe` stores.
   */
  const tag = (number: number, sha: string, base = baseSha, noChecks = false) =>
    expect(
      repositories.commitWaitingMergeabilityIfCurrent(
        authority(number, sha),
        {
          headSha: sha,
          baseSha: base,
          mergeability: "CONFLICTING",
          observedAt: new Date().toISOString(),
          ...(noChecks ? { noChecks: true } : {}),
        },
        LIFETIME_MS,
      ),
    ).toBe("applied");
  /**
   * One read, made now, that found no check at all on the head and reports it CONFLICTING
   * with `base`: it stores its CI state, then the conflict. This is the production sample.
   */
  const conflict = (number: number, sha: string, base = baseSha) => {
    observe(number, sha, "PENDING");
    tag(number, sha, base, true);
  };
  /** A read that explicitly reports the head MERGEABLE, made now unless `observedAt` says otherwise. */
  const mergeable = (number: number, sha: string, observedAt = new Date().toISOString()) =>
    expect(repositories.clearWaitingMergeabilityIfCurrent(authority(number, sha), LIFETIME_MS, observedAt)).toBe(
      "applied",
    );
  /** What every other read leaves: UNKNOWN, a failed or incoherent read, a closed or draft pull request. */
  const clear = (number: number, sha: string) =>
    expect(repositories.clearWaitingMergeabilityIfCurrent(authority(number, sha), LIFETIME_MS)).toBe("applied");
  const display = (number: number) =>
    database.sqlite
      .query<
        {
          head_sha: string | null;
          base_sha: string | null;
          mergeability: string | null;
          mergeable: number;
          no_checks: number;
          observed_at: string | null;
          committed_at: string | null;
        },
        [number]
      >(
        "SELECT head_sha, base_sha, mergeability, mergeable, no_checks, observed_at, committed_at FROM pull_request_mergeability_display_v1 WHERE pull_request_number = ?",
      )
      .get(number);
  const cardKind = (number: number) =>
    repositories.dashboardStatus().cards.find((card) => card.pullRequestNumber === number)?.kind;
  const notices = () =>
    database.sqlite
      .query<
        {
          pull_request_number: number;
          kind: string;
          state: string;
          comment_id: number | null;
          closed_reason: string | null;
        },
        []
      >(
        "SELECT pull_request_number, kind, state, comment_id, closed_reason FROM pull_request_notices_v1 ORDER BY rowid",
      )
      .all();
  const noticeId = (commentId: number) =>
    database.sqlite
      .query<{ id: string }, [number]>("SELECT id FROM pull_request_notices_v1 WHERE comment_id = ?")
      .get(commentId)!.id;
  const reset = () => {
    calls.length = 0;
  };
  /** Moves the clock; `at("06:10")` is 06:10:00 UTC of the same day. */
  const at = (time: string) => setSystemTime(new Date(`2026-12-06T${time}:00.000Z`));
  return {
    database,
    repositories,
    comments,
    calls,
    hooks,
    pass,
    request,
    observe,
    queueManualReview,
    manualReviewOnly,
    authority,
    conflict,
    tag,
    mergeable,
    clear,
    display,
    cardKind,
    notices,
    noticeId,
    reset,
    at,
    logs,
  };
}

const FOOTER = "<sub>Reported by parang.</sub>";
const LEAD =
  "**This pull request has a merge conflict with its base branch.** GitHub runs no pull request workflows while it does, so CI and the requested review wait. Please resolve the conflict.";
const conflictEntry = (sha: string, base: string, observed: string) =>
  [LEAD, "", `- Head: \`${sha.slice(0, 7)}\``, `- Base: \`${base.slice(0, 7)}\``, `- Observed: ${observed}`].join("\n");
const struckConflictEntry = (sha: string, base: string, observed: string) =>
  [
    `<del>${LEAD}</del>`,
    "",
    `- <del>Head: \`${sha.slice(0, 7)}\`</del>`,
    `- <del>Base: \`${base.slice(0, 7)}\`</del>`,
    `- <del>Observed: ${observed}</del>`,
  ].join("\n");
const body = (id: string, ...entries: string[]) =>
  [...entries, FOOTER, `<!-- parang:pr-notice.v1:${id} -->`].join("\n\n");

test("a waiting request whose head conflicts, and for which CI has not run, gets one comment", async () => {
  const w = world();
  try {
    // The production sample: the latest snapshot is PENDING with running 0, the display row CONFLICTING.
    w.request(7, head("a"));
    w.conflict(7, head("a"));
    // The pass runs a few minutes after the read: the entry is dated by the read.
    w.at("05:50");
    const currentHead = w.repositories.captureDashboardHeadRead(repository.id, 7);
    expect(w.repositories.commitDashboardHeadRead(repository.id, 7, currentHead, head("a"))).toBe(true);
    expect(w.cardKind(7)).toBe("CONFLICTING");
    expect(w.repositories.pullRequestNoticeSubjects()).toEqual([
      {
        repositoryId: repository.id,
        owner: "acme",
        name: "widget",
        pullRequestNumber: 7,
        kind: "merge_conflict",
        conflicting: { kind: "merge_conflict", headSha: head("a"), baseSha, observedAt: START },
      },
    ]);
    await w.pass();
    expect(w.calls.map(({ kind, number }) => ({ kind, number }))).toEqual([{ kind: "post", number: 7 }]);
    expect(w.calls[0]!.body).toBe(
      body(w.noticeId(FIRST_COMMENT_ID), conflictEntry(head("a"), baseSha, "2026-12-06 05:46 UTC")),
    );
    expect(w.notices()).toEqual([
      {
        pull_request_number: 7,
        kind: "merge_conflict",
        state: "ACTIVE",
        comment_id: FIRST_COMMENT_ID,
        closed_reason: null,
      },
    ]);

    // Idle and repeated passes call nothing.
    w.reset();
    await w.pass();
    await w.pass();
    expect(w.calls).toEqual([]);
    expect(w.notices()).toHaveLength(1);
  } finally {
    w.database.close();
  }
});

test("a conflict comment written with an earlier wording is rewritten with the current text, also in a pass that read no conflict", async () => {
  const w = world();
  try {
    w.request(7, head("a"));
    w.conflict(7, head("a"));
    w.at("05:50");
    await w.pass();
    expect(w.calls.map(({ kind }) => kind)).toEqual(["post"]);
    const current = w.calls[0]!.body!;
    // As after an upgrade that changes the wording: the comment and its stored digest hold an older body.
    const comment = w.comments[0]!;
    comment.body = comment.body.replace("<sub>Reported by parang.</sub>", "<sub>Older footer.</sub>");
    w.database.sqlite
      .query("UPDATE pull_request_notices_v1 SET applied_body_digest = ? WHERE comment_id = ?")
      .run(sha256Hex(comment.body), comment.id);
    w.reset();
    // The pass began after the conflict was read, so it read none.
    await w.pass("2026-12-06T05:49:00.000Z");
    expect(w.calls.map(({ kind, number }) => ({ kind, number }))).toEqual([{ kind: "patch", number: 7 }]);
    expect(comment.body).toBe(current);
    w.reset();
    await w.pass("2026-12-06T05:49:00.000Z");
    expect(w.calls).toEqual([]);
  } finally {
    w.database.close();
  }
});

test("a conflict stored by a read of the pull request alone gets no comment until one read finds the conflict and no checks", async () => {
  const w = world();
  try {
    // The display pass reads the pull request alone: it stores the conflict and says nothing
    // about the head's checks.
    w.request(7, head("a"));
    w.tag(7, head("a"));
    // The same next to an earlier read of the checks that found none: that read saw no
    // conflict, and checks may have started since.
    w.request(8, head("1"));
    w.observe(8, head("1"), "PENDING");
    w.at("05:48");
    w.tag(8, head("1"));
    for (const [number, sha] of [
      [7, head("a")],
      [8, head("1")],
    ] as const) {
      const currentHead = w.repositories.captureDashboardHeadRead(repository.id, number);
      expect(w.repositories.commitDashboardHeadRead(repository.id, number, currentHead, sha)).toBe(true);
    }
    expect([7, 8].map(w.cardKind)).toEqual(["CONFLICTING", "CONFLICTING"]);
    expect(w.repositories.pullRequestNoticeSubjects()).toEqual([]);
    await w.pass();
    await w.pass();
    expect(w.calls).toEqual([]);
    expect(w.notices()).toEqual([]);

    // One read finds both on #7: the comment is due, dated by that read.
    w.at("05:50");
    w.conflict(7, head("a"));
    expect(w.repositories.pullRequestNoticeSubjects().map(({ pullRequestNumber }) => pullRequestNumber)).toEqual([7]);
    await w.pass();
    expect(w.calls.map(({ kind, number }) => ({ kind, number }))).toEqual([{ kind: "post", number: 7 }]);
    expect(w.calls[0]!.body).toBe(
      body(w.noticeId(FIRST_COMMENT_ID), conflictEntry(head("a"), baseSha, "2026-12-06 05:50 UTC")),
    );

    // The display pass commits the same conflict again: the comment stays as it is.
    w.at("05:52");
    w.tag(7, head("a"));
    w.reset();
    await w.pass();
    expect(w.calls).toEqual([]);
    expect(w.notices()).toMatchObject([{ pull_request_number: 7, state: "ACTIVE" }]);
  } finally {
    w.database.close();
  }
});

test("every waiting request can get a conflict comment, however many the dashboard would list", async () => {
  const w = world();
  try {
    // More open requests than the dashboard's page; the display pass and a CI read reach each of them.
    const numbers = Array.from({ length: 203 }, (_, index) => index + 1);
    for (const number of numbers) w.request(number, number.toString(16).padStart(40, "0"));
    expect(
      w.repositories
        .listWaitingMergeabilityCandidates(500)
        .map((candidate) => candidate.pullRequestNumber)
        .sort((left, right) => left - right),
    ).toEqual(numbers);
    for (const number of numbers) w.conflict(number, number.toString(16).padStart(40, "0"));
    expect(w.repositories.pullRequestNoticeSubjects().filter((subject) => subject.conflicting)).toHaveLength(203);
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

test("a head that carries any check, or whose latest snapshot says otherwise, gets no conflict comment", async () => {
  const w = world();
  try {
    await w.pass();
    // One read found the conflict and checks on the head. Running:
    w.request(1, head("1"));
    w.observe(1, head("1"), "PENDING", [], true);
    w.tag(1, head("1"));
    // passed, and the review is queued:
    w.request(2, head("2"));
    w.observe(2, head("2"), "PASSED");
    w.tag(2, head("2"));
    // or neither passed, failed nor running, as a cancelled run or a missing required check
    // reads. Workflows did run for this head.
    w.request(3, head("3"));
    w.observe(3, head("3"), "PENDING");
    w.tag(3, head("3"));
    // One read found no checks and no conflict.
    w.request(6, head("8"));
    w.observe(6, head("8"), "PENDING");
    w.clear(6, head("8"));
    // One read found the conflict and no checks, and the latest snapshot is of another head since.
    w.request(4, head("4"));
    w.conflict(4, head("4"));
    w.observe(4, head("5"), "PENDING");
    // The request was removed: the conflict is on the card of a review asked for by hand, which is no request.
    w.request(5, head("7"));
    w.manualReviewOnly(5, head("7"), "PENDING");
    w.conflict(5, head("7"));
    for (const [number, sha] of [
      [1, head("1")],
      [2, head("2")],
      [3, head("3")],
      [4, head("4")],
      [5, head("7")],
    ] as const) {
      const currentHead = w.repositories.captureDashboardHeadRead(repository.id, number);
      expect(w.repositories.commitDashboardHeadRead(repository.id, number, currentHead, sha)).toBe(true);
    }
    expect([1, 2, 3, 4, 5].map(w.cardKind)).toEqual([
      "CONFLICTING",
      "CONFLICTING",
      "CONFLICTING",
      "CONFLICTING",
      "CONFLICTING",
    ]);
    expect(w.repositories.pullRequestNoticeSubjects()).toEqual([]);
    await w.pass();
    await w.pass();
    expect(w.calls).toEqual([]);
    expect(w.notices()).toEqual([]);

    // A new head on which one read finds the conflict and no checks is reported, whatever
    // the earlier heads' snapshots say.
    w.request(4, head("6"));
    w.conflict(4, head("6"));
    await w.pass();
    expect(w.calls.map(({ kind, number }) => ({ kind, number }))).toEqual([{ kind: "post", number: 4 }]);
    expect(w.calls[0]!.body).toContain("- Head: `6666666`");
  } finally {
    w.database.close();
  }
});

test("a head whose 51st suite waits for a maintainer's approval gets no conflict comment", async () => {
  const w = world();
  const sha = head("a");
  const pr = { owner: repository.owner, repo: repository.name, number: 7 };
  const refs = { headRefOid: sha, baseRefOid: baseSha };
  const queuedSuite = { status: "QUEUED", conclusion: null, checkRuns: { totalCount: 0 } };
  const heldSuite = { status: "COMPLETED", conclusion: "ACTION_REQUIRED", checkRuns: { totalCount: 0 } };
  const commit = {
    id: "commit-id",
    oid: sha,
    statusCheckRollup: null,
    checkSuites: { nodes: Array(50).fill(queuedSuite), pageInfo: { hasNextPage: true, endCursor: "suite-50" } },
  };
  const response = (value: unknown) => ({ exitCode: 0, stdout: JSON.stringify(value), stderr: "" });
  const observeChecks = (approvalWaiting: boolean) =>
    getPullRequestGraphQlChecks(
      async (args) => {
        if (args[0] === "pr") {
          return response({
            ...refs,
            number: pr.number,
            author: { login: "contributor" },
            reviewRequests: [],
            baseRefName: "main",
            title: "PR",
            body: "",
            state: "OPEN",
            isDraft: false,
            mergeable: "CONFLICTING",
          });
        }
        if (args.includes("after=suite-50")) {
          const checkSuites = {
            nodes: [approvalWaiting ? heldSuite : queuedSuite],
            pageInfo: { hasNextPage: false, endCursor: null },
          };
          return response({ data: { node: { oid: sha, checkSuites } } });
        }
        return response({ data: { repository: { pullRequest: { ...refs, commits: { nodes: [{ commit }] } } } } });
      },
      pr,
      sha,
    );
  try {
    w.request(7, sha);
    // One read found the conflict and no checks, because GitHub holds the workflows: CI waits
    // for the approval.
    const held = async (approvalWaiting: boolean) => {
      const checks = await observeChecks(approvalWaiting);
      expect(checks).toHaveLength(0);
      expect(checks.ciApprovalWaiting).toBe(approvalWaiting ? true : undefined);
      w.repositories.recordCiAndEnqueue(
        repository.id,
        7,
        sha,
        "PENDING",
        undefined,
        identity,
        false,
        false,
        0,
        undefined,
        undefined,
        undefined,
        checks.ciApprovalWaiting === true,
      );
    };
    await held(true);
    w.tag(7, sha, baseSha, true);
    const currentHead = w.repositories.captureDashboardHeadRead(repository.id, 7);
    expect(w.repositories.commitDashboardHeadRead(repository.id, 7, currentHead, sha)).toBe(true);
    expect(w.cardKind(7)).toBe("CONFLICTING");
    expect(w.repositories.pullRequestNoticeSubjects()).toEqual([]);
    await w.pass();
    expect(w.calls).toEqual([]);
    expect(w.notices()).toEqual([]);

    // The same head and conflict with no workflow held is reported.
    await held(false);
    w.tag(7, sha, baseSha, true);
    await w.pass();
    expect(w.calls.map(({ kind, number }) => ({ kind, number }))).toEqual([{ kind: "post", number: 7 }]);
  } finally {
    w.database.close();
  }
});

test("a review asked for by hand and queued for the request's head does not wait for CI, so it gets no conflict comment", async () => {
  const w = world();
  try {
    w.request(7, head("a"));
    w.queueManualReview(7, head("a"), "PENDING");
    w.conflict(7, head("a"));
    const currentHead = w.repositories.captureDashboardHeadRead(repository.id, 7);
    expect(w.repositories.commitDashboardHeadRead(repository.id, 7, currentHead, head("a"))).toBe(true);
    expect(w.repositories.dashboardStatus().cards.find((card) => card.pullRequestNumber === 7)).toMatchObject({
      kind: "CONFLICTING",
      headSha: head("a"),
    });
    expect(w.repositories.pullRequestNoticeSubjects()).toEqual([]);
    await w.pass();
    expect(w.calls).toEqual([]);
    expect(w.notices()).toEqual([]);
  } finally {
    w.database.close();
  }
});

test("a review asked for by hand before the reviewer was asked again gets no conflict comment either", async () => {
  const w = world();
  try {
    w.request(7, head("a"));
    w.queueManualReview(7, head("a"), "PENDING");
    expect(w.cardKind(7)).toBe("QUEUED");
    // Asked again later, the request is newer than the queued review, and the dashboard shows
    // the request waiting for CI. The queued review still runs whatever CI says.
    w.at("06:10");
    w.repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: head("a"),
      source: "poll",
      requestedAt: new Date().toISOString(),
    });
    expect(w.cardKind(7)).toBe("REQUESTED_AWAITING_CI");
    // A read finds the conflict and no checks. The CI state it finds is the one already stored.
    w.tag(7, head("a"), baseSha, true);
    const currentHead = w.repositories.captureDashboardHeadRead(repository.id, 7);
    expect(w.repositories.commitDashboardHeadRead(repository.id, 7, currentHead, head("a"))).toBe(true);
    // The tag is on the request's card, not on the queued review's.
    const card = w.repositories.dashboardStatus().cards.find(({ pullRequestNumber }) => pullRequestNumber === 7);
    expect(card).toMatchObject({ kind: "CONFLICTING", ciStatus: "PENDING" });
    expect(card).not.toHaveProperty("jobId");
    expect(w.repositories.pullRequestNoticeSubjects()).toEqual([]);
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
] as const)("no conflict comment is posted when %s", async (_label, change) => {
  const w = world();
  try {
    w.repositories.upsertRepository({ ...repository, ...change });
    w.request(7, head("a"));
    w.conflict(7, head("a"));
    const currentHead = w.repositories.captureDashboardHeadRead(repository.id, 7);
    expect(w.repositories.commitDashboardHeadRead(repository.id, 7, currentHead, head("a"))).toBe(true);
    expect(w.cardKind(7)).toBe("CONFLICTING");
    expect(w.repositories.pullRequestNoticeSubjects()).toEqual([]);
    await w.pass();
    expect(w.calls).toEqual([]);
    expect(w.notices()).toEqual([]);
  } finally {
    w.database.close();
  }
});

test("settled FAILED CI and a conflict on the same head get the CI-failed comment only", async () => {
  const w = world();
  try {
    // One read found the failing check and the conflict.
    w.request(7, head("a"));
    w.observe(7, head("a"), "FAILED", ["Test"]);
    w.tag(7, head("a"));
    const currentHead = w.repositories.captureDashboardHeadRead(repository.id, 7);
    expect(w.repositories.commitDashboardHeadRead(repository.id, 7, currentHead, head("a"))).toBe(true);
    expect(w.cardKind(7)).toBe("CONFLICTING");
    expect(w.repositories.pullRequestNoticeSubjects()).toMatchObject([
      { pullRequestNumber: 7, kind: "ci_failed", failing: { kind: "ci_failed", headSha: head("a") } },
    ]);
    expect(w.repositories.pullRequestNoticeSubjects()).toHaveLength(1);
    await w.pass();
    await w.pass();
    expect(w.calls.map(({ kind }) => kind)).toEqual(["post"]);
    expect(w.calls[0]!.body).toContain("**CI failed on this pull request.**");
    expect(w.calls[0]!.body).not.toContain("merge conflict");
    expect(w.notices()).toMatchObject([{ kind: "ci_failed", state: "ACTIVE" }]);
  } finally {
    w.database.close();
  }
});

test("the same head and base make no GitHub call, whatever else happens to the display row", async () => {
  const w = world();
  try {
    w.request(7, head("a"));
    w.conflict(7, head("a"));
    await w.pass();
    const posted = w.comments[0]!.body;
    w.reset();
    const steps: readonly [string, () => void][] = [
      [
        "the same conflict is committed again by a later read",
        () => {
          w.at("05:50");
          w.conflict(7, head("a"));
          expect(w.display(7)).toMatchObject({ mergeability: "CONFLICTING", observed_at: "2026-12-06T05:50:00.000Z" });
        },
      ],
      [
        "an identity change invalidates the row",
        () => {
          w.repositories.recordCompletedReviewSnapshot({
            repositoryId: repository.id,
            pullRequestNumber: 7,
            headSha: head("a"),
            status: "STALE",
            staleReason: "not_resolved",
          });
          expect(w.display(7)).toMatchObject({ head_sha: null, mergeability: null, committed_at: null });
        },
      ],
      [
        "the conflict is committed again and then expires",
        () => {
          w.conflict(7, head("a"));
          setSystemTime(new Date(Date.parse("2026-12-06T05:50:00.000Z") + LIFETIME_MS));
          expect(w.display(7)).toMatchObject({ mergeability: "CONFLICTING" });
          expect(w.cardKind(7)).toBe("REQUESTED_AWAITING_CI");
        },
      ],
      [
        "a read that learns nothing (UNKNOWN, or a failed read) clears the row",
        () => {
          w.clear(7, head("a"));
          expect(w.display(7)).toMatchObject({ head_sha: head("a"), mergeability: null, mergeable: 0 });
        },
      ],
      [
        "an UNKNOWN observation is committed",
        () =>
          expect(
            w.repositories.commitWaitingMergeabilityIfCurrent(
              w.authority(7, head("a")),
              { headSha: head("a"), baseSha, mergeability: "UNKNOWN", observedAt: new Date().toISOString() },
              LIFETIME_MS,
            ),
          ).toBe("applied"),
      ],
      ["the conflict comes back for the same head and base", () => w.conflict(7, head("a"))],
    ];
    for (const [label, step] of steps) {
      step();
      await w.pass();
      await w.pass();
      expect({ label, calls: w.calls }).toEqual({ label, calls: [] });
      expect({ label, notices: w.notices() }).toMatchObject({ label, notices: [{ state: "ACTIVE" }] });
    }
    expect(w.comments[0]!.body).toBe(posted);
    expect(w.notices()).toHaveLength(1);
  } finally {
    w.database.close();
  }
});

test("a new conflicting head, and the same head against a new base, edit the same comment", async () => {
  const w = world();
  try {
    w.request(7, head("a"));
    w.conflict(7, head("a"));
    await w.pass();
    const id = w.noticeId(FIRST_COMMENT_ID);

    w.at("05:50");
    w.request(7, head("c"));
    w.conflict(7, head("c"));
    w.reset();
    await w.pass();
    expect(w.calls.map(({ kind, commentId }) => ({ kind, commentId }))).toEqual([
      { kind: "patch", commentId: FIRST_COMMENT_ID },
    ]);
    expect(w.calls[0]!.body).toBe(
      body(
        id,
        struckConflictEntry(head("a"), baseSha, "2026-12-06 05:46 UTC"),
        conflictEntry(head("c"), baseSha, "2026-12-06 05:50 UTC"),
      ),
    );

    // The base GitHub reports changed and the same head conflicts with it too.
    w.at("05:55");
    w.conflict(7, head("c"), head("d"));
    w.reset();
    await w.pass();
    await w.pass();
    expect(w.calls.map(({ kind, commentId }) => ({ kind, commentId }))).toEqual([
      { kind: "patch", commentId: FIRST_COMMENT_ID },
    ]);
    expect(w.calls[0]!.body).toBe(
      body(
        id,
        struckConflictEntry(head("a"), baseSha, "2026-12-06 05:46 UTC"),
        struckConflictEntry(head("c"), baseSha, "2026-12-06 05:50 UTC"),
        conflictEntry(head("c"), head("d"), "2026-12-06 05:55 UTC"),
      ),
    );
    expect(w.comments).toHaveLength(1);
    expect(w.notices()).toMatchObject([{ kind: "merge_conflict", state: "ACTIVE" }]);
  } finally {
    w.database.close();
  }
});

test("an explicit MERGEABLE read writes Fixed and resolves the notice", async () => {
  const w = world();
  try {
    w.request(7, head("a"));
    w.conflict(7, head("a"));
    await w.pass();
    // The read was made a little before its result is committed: the entry is dated by the read.
    w.at("06:10");
    w.mergeable(7, head("a"), "2026-12-06T06:09:10.000Z");
    expect(w.display(7)).toMatchObject({
      head_sha: head("a"),
      mergeability: null,
      mergeable: 1,
      observed_at: "2026-12-06T06:09:10.000Z",
    });
    w.reset();
    await w.pass();
    expect(w.calls.map(({ kind, commentId }) => ({ kind, commentId }))).toEqual([
      { kind: "patch", commentId: FIRST_COMMENT_ID },
    ]);
    expect(w.calls[0]!.body).toBe(
      body(
        w.noticeId(FIRST_COMMENT_ID),
        struckConflictEntry(head("a"), baseSha, "2026-12-06 05:46 UTC"),
        "**Fixed.** GitHub reports no merge conflict on `aaaaaaa` (observed 2026-12-06 06:09 UTC).",
      ),
    );
    expect(w.notices()).toMatchObject([{ kind: "merge_conflict", state: "RESOLVED", closed_reason: "fixed" }]);

    w.reset();
    await w.pass();
    w.at("06:20");
    w.mergeable(7, head("a"));
    await w.pass();
    expect(w.calls).toEqual([]);
  } finally {
    w.database.close();
  }
});

test("a review of the passing head writes Part 1's Fixed, also when GitHub reports no conflict as well", async () => {
  for (const both of [false, true]) {
    const w = world();
    try {
      w.request(7, head("a"));
      w.conflict(7, head("a"));
      await w.pass();
      // A passing head with no review yet says nothing.
      w.at("06:10");
      w.repositories.recordCiSnapshot(repository.id, 7, head("a"), "PASSED", undefined, false, undefined, identity);
      w.reset();
      await w.pass();
      expect(w.calls).toEqual([]);

      w.observe(7, head("a"), "PASSED");
      expect(w.database.sqlite.query("SELECT state FROM review_jobs").all()).toEqual([{ state: "QUEUED" }]);
      if (both) {
        w.at("06:12");
        w.mergeable(7, head("a"));
        expect(w.display(7)).toMatchObject({ head_sha: head("a"), mergeable: 1 });
      }
      await w.pass();
      expect(w.calls.map(({ kind, commentId }) => ({ kind, commentId }))).toEqual([
        { kind: "patch", commentId: FIRST_COMMENT_ID },
      ]);
      expect(w.calls[0]!.body).toBe(
        body(
          w.noticeId(FIRST_COMMENT_ID),
          struckConflictEntry(head("a"), baseSha, "2026-12-06 05:46 UTC"),
          "**Fixed.** CI passed on `aaaaaaa` (observed 2026-12-06 06:10 UTC). The review is queued.",
        ),
      );
      expect(w.notices()).toMatchObject([{ kind: "merge_conflict", state: "RESOLVED", closed_reason: "fixed" }]);
      w.reset();
      await w.pass();
      expect(w.calls).toEqual([]);
    } finally {
      w.database.close();
    }
  }
});

test("only an explicit, fresh MERGEABLE read of the head last asked for resolves", async () => {
  const absences: readonly [string, (w: ReturnType<typeof world>) => void][] = [
    ["a clear that is not a MERGEABLE read", (w) => w.clear(7, head("a"))],
    [
      "a MERGEABLE read that is stale when it is committed",
      (w) => w.mergeable(7, head("a"), new Date(Date.now() - WAITING_MERGEABILITY_MAX_AGE_MS).toISOString()),
    ],
    [
      "a MERGEABLE read dated after its commit",
      (w) => w.mergeable(7, head("a"), new Date(Date.now() + 1).toISOString()),
    ],
    [
      "a stale MERGEABLE observation committed as one",
      (w) =>
        expect(
          w.repositories.commitWaitingMergeabilityIfCurrent(
            w.authority(7, head("a")),
            {
              headSha: head("a"),
              baseSha,
              mergeability: "MERGEABLE",
              observedAt: new Date(Date.now() - WAITING_MERGEABILITY_MAX_AGE_MS).toISOString(),
            },
            LIFETIME_MS,
          ),
        ).toBe("applied"),
    ],
    [
      "an UNKNOWN observation",
      (w) =>
        expect(
          w.repositories.commitWaitingMergeabilityIfCurrent(
            w.authority(7, head("a")),
            { headSha: head("a"), baseSha, mergeability: "UNKNOWN", observedAt: new Date().toISOString() },
            LIFETIME_MS,
          ),
        ).toBe("applied"),
    ],
    [
      "a MERGEABLE read that an identity change then invalidated",
      (w) => {
        w.mergeable(7, head("a"));
        w.repositories.recordCompletedReviewSnapshot({
          repositoryId: repository.id,
          pullRequestNumber: 7,
          headSha: head("a"),
          status: "STALE",
          staleReason: "not_resolved",
        });
        // The invalidation does not know the flag and leaves it on the tombstone.
        expect(w.display(7)).toMatchObject({ head_sha: null, committed_at: null, mergeable: 1 });
      },
    ],
    [
      "a conflict committed over the flag an invalidation left behind",
      (w) => {
        w.mergeable(7, head("a"));
        w.repositories.recordCompletedReviewSnapshot({
          repositoryId: repository.id,
          pullRequestNumber: 7,
          headSha: head("a"),
          status: "STALE",
          staleReason: "not_resolved",
        });
        w.conflict(7, head("a"));
        expect(w.display(7)).toMatchObject({ head_sha: head("a"), mergeability: "CONFLICTING", mergeable: 0 });
      },
    ],
    [
      "a MERGEABLE read whose lifetime has ended",
      (w) => {
        w.mergeable(7, head("a"));
        setSystemTime(new Date(Date.now() + LIFETIME_MS));
      },
    ],
    [
      "a plain clear after a MERGEABLE read",
      (w) => {
        w.mergeable(7, head("a"));
        w.clear(7, head("a"));
        expect(w.display(7)).toMatchObject({ head_sha: head("a"), mergeable: 0 });
      },
    ],
    [
      "a MERGEABLE read of the old head, once the request moved on",
      (w) => {
        w.mergeable(7, head("a"));
        w.request(7, head("c"));
      },
    ],
    [
      "a MERGEABLE read of another head, the one a queued manual review targets",
      (w) => {
        w.manualReviewOnly(7, head("c"), "PASSED");
        w.mergeable(7, head("c"));
        expect(w.display(7)).toMatchObject({ head_sha: head("c"), mergeable: 1 });
      },
    ],
  ];
  for (const [label, absence] of absences) {
    const w = world();
    try {
      w.request(7, head("a"));
      w.conflict(7, head("a"));
      await w.pass();
      const posted = w.comments[0]!.body;
      w.at("06:10");
      absence(w);
      w.reset();
      await w.pass();
      await w.pass();
      expect({ label, calls: w.calls }).toEqual({ label, calls: [] });
      expect({ label, states: w.notices().map(({ state }) => state) }).not.toEqual({ label, states: ["RESOLVED"] });
      expect(w.comments[0]!.body).toBe(posted);
    } finally {
      w.database.close();
    }
  }
  // Committed through either method, a fresh explicit MERGEABLE observation does resolve.
  const w = world();
  try {
    w.request(7, head("a"));
    w.conflict(7, head("a"));
    await w.pass();
    w.at("06:10");
    expect(
      w.repositories.commitWaitingMergeabilityIfCurrent(
        w.authority(7, head("a")),
        { headSha: head("a"), baseSha, mergeability: "MERGEABLE", observedAt: "2026-12-06T06:09:00.000Z" },
        LIFETIME_MS,
      ),
    ).toBe("applied");
    await w.pass();
    expect(w.comments[0]!.body).toContain(
      "**Fixed.** GitHub reports no merge conflict on `aaaaaaa` (observed 2026-12-06 06:09 UTC).",
    );
    expect(w.notices()).toMatchObject([{ state: "RESOLVED", closed_reason: "fixed" }]);
  } finally {
    w.database.close();
  }
});

test("other endings stop tracking a conflict notice without editing the comment", async () => {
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
      // A review asked for by hand after the comment, then stopped from the dashboard.
      "operator stop",
      (w) => {
        w.queueManualReview(7, head("a"), "PENDING");
        const job = w.database.sqlite.query<{ id: string }, []>("SELECT id FROM review_jobs").get()!;
        expect(w.repositories.cancelReviewJobById(job.id, "cancelled_by_dashboard")).toBe("cancelled");
        expect(w.cardKind(7)).toBe("INACTIVE");
      },
    ],
  ];
  for (const [label, end] of endings) {
    const w = world();
    try {
      w.request(7, head("a"));
      w.conflict(7, head("a"));
      await w.pass();
      expect({ label, notices: w.notices() }).toMatchObject({ label, notices: [{ state: "ACTIVE" }] });
      const posted = w.comments[0]!.body;
      end(w);
      w.reset();
      await w.pass();
      await w.pass();
      expect({ label, calls: w.calls }).toEqual({ label, calls: [] });
      expect(w.notices()).toMatchObject([{ kind: "merge_conflict", state: "ABANDONED" }]);
      expect(w.comments[0]!.body).toBe(posted);
    } finally {
      w.database.close();
    }
  }
});

test("Fixed by a MERGEABLE read outranks the pull request's own ending, never the repository's", async () => {
  const scenarios: readonly [string, (w: ReturnType<typeof world>) => void, boolean][] = [
    [
      "closed",
      (w) => {
        w.mergeable(7, head("a"));
        w.observe(7, head("a"), "CANCELLED");
      },
      true,
    ],
    [
      "request removed while a manual review of the head is queued",
      (w) => {
        w.manualReviewOnly(7, head("a"), "PENDING");
        w.mergeable(7, head("a"));
      },
      true,
    ],
    [
      "switch off",
      (w) => {
        w.mergeable(7, head("a"));
        w.repositories.upsertRepository({ ...repository, prNotices: false });
      },
      false,
    ],
  ];
  for (const [label, end, fixed] of scenarios) {
    const w = world();
    try {
      w.request(7, head("a"));
      w.conflict(7, head("a"));
      await w.pass();
      const posted = w.comments[0]!.body;
      w.at("06:10");
      end(w);
      expect(w.display(7)).toMatchObject({ head_sha: head("a"), mergeable: 1 });
      w.reset();
      await w.pass();
      await w.pass();
      if (fixed) {
        expect({ label, calls: w.calls.map(({ kind }) => kind) }).toEqual({ label, calls: ["patch"] });
        expect(w.comments[0]!.body).toContain(
          `\n\n**Fixed.** GitHub reports no merge conflict on \`aaaaaaa\` (observed 2026-12-06 06:10 UTC).\n\n${FOOTER}`,
        );
        expect(w.notices()).toMatchObject([{ state: "RESOLVED", closed_reason: "fixed" }]);
      } else {
        expect({ label, calls: w.calls }).toEqual({ label, calls: [] });
        expect(w.notices()).toMatchObject([{ state: "ABANDONED", closed_reason: "switched_off" }]);
        expect(w.comments[0]!.body).toBe(posted);
      }
    } finally {
      w.database.close();
    }
  }
});

test("a Fixed write that fails is written again as it was reserved", async () => {
  const w = world();
  try {
    w.request(7, head("a"));
    w.conflict(7, head("a"));
    await w.pass();
    w.at("06:10");
    w.mergeable(7, head("a"));
    w.reset();
    w.hooks.patch = () => {
      w.hooks.patch = undefined;
      throw new GhApiError(1, "gh: Server Error (HTTP 502)");
    };
    await w.pass();
    expect(w.calls.map(({ kind }) => kind)).toEqual(["patch"]);
    expect(w.notices()).toMatchObject([{ state: "ACTIVE" }]);
    expect(w.comments[0]!.body).not.toContain("**Fixed.**");

    // A later read says the same; the entry that was reserved is the one written.
    w.at("06:12");
    w.mergeable(7, head("a"));
    w.reset();
    await w.pass();
    expect(w.calls.map(({ kind }) => kind)).toEqual(["patch"]);
    expect(w.comments[0]!.body).toBe(
      body(
        w.noticeId(FIRST_COMMENT_ID),
        struckConflictEntry(head("a"), baseSha, "2026-12-06 05:46 UTC"),
        "**Fixed.** GitHub reports no merge conflict on `aaaaaaa` (observed 2026-12-06 06:10 UTC).",
      ),
    );
    expect(w.notices()).toMatchObject([{ state: "RESOLVED", closed_reason: "fixed" }]);
  } finally {
    w.database.close();
  }
});

test("a conflict write is reserved only while its reason still holds in committed state", async () => {
  const changes: readonly [string, (w: ReturnType<typeof world>, number: number, sha: string) => void][] = [
    ["an explicit MERGEABLE read", (w, number, sha) => w.mergeable(number, sha)],
    ["a newer head", (w, number) => w.request(number, head("e"))],
    ["switch off", (w) => w.repositories.upsertRepository({ ...repository, prNotices: false })],
  ];
  for (const [label, change] of changes) {
    // The POST: the state changes while the pass waits for the publisher id.
    const posting = world();
    try {
      const w = posting;
      w.request(7, head("a"));
      w.conflict(7, head("a"));
      w.hooks.publisher = () => {
        w.hooks.publisher = undefined;
        change(w, 7, head("a"));
      };
      await w.pass();
      expect({ label, calls: w.calls }).toEqual({ label, calls: [] });
      expect(w.notices()).toMatchObject([{ state: "PENDING", comment_id: null }]);
      await w.pass();
      expect({ label, calls: w.calls }).toEqual({ label, calls: [] });
      expect(w.notices()).toMatchObject([{ state: "ABANDONED", comment_id: null }]);
    } finally {
      posting.database.close();
    }
    // The PATCH: two edits are due, and the state changes while the first one is on its way.
    const patching = world();
    try {
      const w = patching;
      const sha = (number: number) => (number === 7 ? head("a") : head("8"));
      for (const number of [7, 8]) {
        w.request(number, sha(number));
        w.conflict(number, sha(number));
      }
      await w.pass();
      expect(w.notices().filter((notice) => notice.state === "ACTIVE")).toHaveLength(2);
      w.at("05:50");
      for (const number of [7, 8]) w.conflict(number, sha(number), head("d"));
      const bodies = new Map(w.comments.map((comment) => [comment.id, comment.body]));
      w.reset();
      w.hooks.patch = () => {
        w.hooks.patch = undefined;
        const raced = w.calls[0]!.number === 7 ? 8 : 7;
        change(w, raced, sha(raced));
      };
      await w.pass();
      // Only the first edit is made; the other comment stays as it was.
      expect({ label, calls: w.calls.map(({ kind }) => kind) }).toEqual({ label, calls: ["patch"] });
      const other = w.comments.find((comment) => comment.id !== w.calls[0]!.commentId)!;
      expect(other.body).toBe(bodies.get(other.id)!);
      expect(other.body).not.toContain("ddddddd");
      // The next pass decides anew: Fixed for the explicit read, nothing for the others.
      w.reset();
      await w.pass();
      if (label === "an explicit MERGEABLE read") {
        expect(w.calls.map(({ kind, commentId }) => ({ kind, commentId }))).toEqual([
          { kind: "patch", commentId: other.id },
        ]);
        expect(other.body).toContain("**Fixed.** GitHub reports no merge conflict on");
        expect(other.body).not.toContain("ddddddd");
      } else {
        expect({ label, calls: w.calls }).toEqual({ label, calls: [] });
        expect(other.body).toBe(bodies.get(other.id)!);
      }
    } finally {
      patching.database.close();
    }
  }
});

test("a conflict comment that is not on GitHub yet is dropped when the pull request ends first", async () => {
  const w = world();
  try {
    for (const number of [1, 2, 3, 4]) {
      w.request(number, head(String(number)));
      w.conflict(number, head(String(number)));
    }
    await w.pass();
    // Three writes a pass: the fourth notice exists and has not been posted.
    const waiting = w.notices().find(({ state }) => state === "PENDING")!.pull_request_number;
    // The pull request's latest CI observation, of an earlier head, says it is closed.
    w.observe(waiting, head("f"), "CANCELLED");
    const currentHead = w.repositories.captureDashboardHeadRead(repository.id, waiting);
    expect(w.repositories.commitDashboardHeadRead(repository.id, waiting, currentHead, head(String(waiting)))).toBe(
      true,
    );
    expect(w.cardKind(waiting)).toBe("CONFLICTING");
    w.reset();
    await w.pass();
    expect(w.calls).toEqual([]);
    expect(w.notices().find(({ pull_request_number }) => pull_request_number === waiting)).toMatchObject({
      state: "ABANDONED",
      closed_reason: "not_due",
    });
  } finally {
    w.database.close();
  }
});

test("both kinds on one pull request over time, and one write budget for both", async () => {
  const w = world();
  try {
    // Two pull requests waiting on failed CI and two on a conflict: three writes a pass in all.
    for (const number of [1, 2]) {
      w.request(number, head(String(number)));
      w.observe(number, head(String(number)), "FAILED", ["Test"]);
    }
    for (const number of [3, 4]) {
      w.request(number, head(String(number)));
      w.conflict(number, head(String(number)));
    }
    await w.pass();
    expect(w.calls.map(({ kind }) => kind)).toEqual(["post", "post", "post"]);
    const first = w.calls.map(({ number }) => number);
    w.reset();
    await w.pass();
    expect(w.calls.map(({ kind, number }) => ({ kind, number }))).toEqual([
      { kind: "post", number: [1, 2, 3, 4].find((number) => !first.includes(number))! },
    ]);
    expect(
      w
        .notices()
        .map(({ pull_request_number, kind, state }) => `${pull_request_number} ${kind} ${state}`)
        .sort(),
    ).toEqual(["1 ci_failed ACTIVE", "2 ci_failed ACTIVE", "3 merge_conflict ACTIVE", "4 merge_conflict ACTIVE"]);
    w.reset();
    await w.pass();
    expect(w.calls).toEqual([]);

    // The conflict of pull request 3 is resolved; its checks then run and fail.
    const conflictComment = w.comments.find((comment) => comment.body.includes("- Head: `3333333`"))!;
    w.at("06:10");
    w.mergeable(3, head("3"));
    await w.pass();
    expect(w.calls.map(({ kind, commentId }) => ({ kind, commentId }))).toEqual([
      { kind: "patch", commentId: conflictComment.id },
    ]);
    const resolved = conflictComment.body;
    expect(resolved).toContain("**Fixed.** GitHub reports no merge conflict on `3333333`");
    w.at("06:20");
    w.observe(3, head("3"), "FAILED", ["Lint"]);
    w.reset();
    await w.pass();
    await w.pass();
    // A second, separate comment of the other kind; the resolved one is left alone.
    expect(w.calls.map(({ kind, number }) => ({ kind, number }))).toEqual([{ kind: "post", number: 3 }]);
    expect(w.calls[0]!.body).toContain("**CI failed on this pull request.**");
    expect(w.calls[0]!.body).toContain("- Failing checks: <code>Lint</code>");
    expect(conflictComment.body).toBe(resolved);
    expect(
      w
        .notices()
        .filter((notice) => notice.pull_request_number === 3)
        .map(({ kind, state }) => `${kind} ${state}`),
    ).toEqual(["merge_conflict RESOLVED", "ci_failed ACTIVE"]);
    expect(w.comments).toHaveLength(5);
  } finally {
    w.database.close();
  }
});

/**
 * One pull request with a notice of each kind open, an edit due on both in the same pass. The
 * CI-failed notice is the older row in one world and the newer one in the other.
 */
function bothKindsOpen(older: "ci_failed" | "merge_conflict") {
  const w = world();
  if (older === "ci_failed") {
    // CI fails on the first head; the pushed head conflicts and gets no CI.
    w.request(7, head("a"));
    w.observe(7, head("a"), "FAILED", ["Test"]);
    return {
      w,
      sha: head("c"),
      open: async () => {
        await w.pass();
        w.at("05:50");
        w.request(7, head("c"));
        w.conflict(7, head("c"));
        await w.pass();
      },
    };
  }
  // The head conflicts and gets no CI; a check that needs no merge then fails on it.
  w.request(7, head("a"));
  w.conflict(7, head("a"));
  return {
    w,
    sha: head("a"),
    open: async () => {
      await w.pass();
      w.at("05:50");
      w.observe(7, head("a"), "FAILED", ["Test"]);
      await w.pass();
    },
  };
}

test("both kinds open at once on one pull request: each comment gets its own edit", async () => {
  for (const older of ["ci_failed", "merge_conflict"] as const) {
    const { w, sha, open } = bothKindsOpen(older);
    try {
      await open();
      expect(w.calls.map(({ kind }) => kind)).toEqual(["post", "post"]);
      expect(w.notices().map(({ kind, state }) => `${kind} ${state}`)).toEqual(
        older === "ci_failed"
          ? ["ci_failed ACTIVE", "merge_conflict ACTIVE"]
          : ["merge_conflict ACTIVE", "ci_failed ACTIVE"],
      );
      const failed = w.comments.find((comment) => comment.body.includes("**CI failed"))!;
      const conflicted = w.comments.find((comment) => comment.body.includes("merge conflict with its base"))!;
      expect(failed.id).not.toBe(conflicted.id);
      // An idle pass with both open calls nothing.
      w.reset();
      await w.pass();
      expect(w.calls).toEqual([]);

      // The failing set changes, and GitHub reports the conflict gone: one edit is due on each.
      w.at("06:10");
      w.observe(7, sha, "FAILED", ["Lint"]);
      w.mergeable(7, sha);
      await w.pass();
      expect(w.calls.map(({ kind, commentId }) => ({ kind, commentId }))).toEqual(
        (older === "ci_failed" ? [failed, conflicted] : [conflicted, failed]).map(({ id }) => ({
          kind: "patch",
          commentId: id,
        })),
      );
      const short = sha.slice(0, 7);
      expect(conflicted.body).toBe(
        body(
          w.noticeId(conflicted.id),
          struckConflictEntry(sha, baseSha, `2026-12-06 05:${older === "ci_failed" ? "50" : "46"} UTC`),
          `**Fixed.** GitHub reports no merge conflict on \`${short}\` (observed 2026-12-06 06:10 UTC).`,
        ),
      );
      expect(failed.body).toContain(
        `- Head: \`${short}\`\n- Observed: 2026-12-06 06:10 UTC\n- Failing checks: <code>Lint</code>`,
      );
      expect(failed.body).toContain("<del>**CI failed on this pull request.**");
      // A MERGEABLE read says nothing about CI: the CI-failed notice is not Fixed by it.
      expect(failed.body).not.toContain("**Fixed.**");
      expect(failed.body).not.toContain("merge conflict");
      expect(
        w
          .notices()
          .map(({ kind, state }) => `${kind} ${state}`)
          .sort(),
      ).toEqual(["ci_failed ACTIVE", "merge_conflict RESOLVED"]);
      w.reset();
      await w.pass();
      expect(w.calls).toEqual([]);
    } finally {
      w.database.close();
    }
  }
});

test("both kinds open at once: a change during the pass withholds only the write it contradicts", async () => {
  for (const older of ["ci_failed", "merge_conflict"] as const) {
    const { w, sha, open } = bothKindsOpen(older);
    try {
      await open();
      const failed = w.comments.find((comment) => comment.body.includes("**CI failed"))!;
      const conflicted = w.comments.find((comment) => comment.body.includes("merge conflict with its base"))!;
      const [first, second] = older === "ci_failed" ? [failed, conflicted] : [conflicted, failed];
      w.at("06:10");
      w.observe(7, sha, "FAILED", ["Lint"]);
      w.mergeable(7, sha);
      const untouched = second!.body;
      w.reset();
      // While the older notice is edited, the newer one's reason goes away.
      w.hooks.patch = () => {
        w.hooks.patch = undefined;
        if (older === "ci_failed") w.clear(7, sha);
        else w.observe(7, sha, "PENDING");
      };
      await w.pass();
      expect(w.calls.map(({ kind, commentId }) => ({ kind, commentId }))).toEqual([
        { kind: "patch", commentId: first!.id },
      ]);
      expect(second!.body).toBe(untouched);
      expect(first!.body).toContain(older === "ci_failed" ? "<code>Lint</code>" : "**Fixed.** GitHub reports");
      expect(
        w
          .notices()
          .map(({ kind, state }) => `${kind} ${state}`)
          .sort(),
      ).toEqual(
        older === "ci_failed"
          ? ["ci_failed ACTIVE", "merge_conflict ACTIVE"]
          : ["ci_failed ACTIVE", "merge_conflict RESOLVED"],
      );
    } finally {
      w.database.close();
    }
  }
});

test("a deleted conflict comment is not posted again for the same head and base; a new base or head is", async () => {
  for (const [label, sha, base] of [
    ["the same head against another base", head("a"), head("e")],
    ["another head against the same base", head("c"), head("d")],
  ] as const) {
    const w = world();
    try {
      w.request(7, head("a"));
      w.conflict(7, head("a"));
      await w.pass();
      w.comments.length = 0; // deleted on GitHub
      w.at("05:50");
      w.conflict(7, head("a"), head("d"));
      w.reset();
      await w.pass();
      expect(w.calls.map(({ kind }) => kind)).toEqual(["patch"]);
      expect(w.notices()).toMatchObject([{ state: "ABANDONED", closed_reason: "comment_deleted" }]);
      expect(w.logs).toEqual([]);

      // The pair the deleted comment last reported stays unposted, also when it is observed again.
      w.reset();
      await w.pass();
      w.at("05:55");
      w.conflict(7, head("a"), head("d"));
      await w.pass();
      expect(w.calls).toEqual([]);
      expect(w.notices()).toHaveLength(1);

      // Another pair is a new statement.
      w.at("06:00");
      w.request(7, sha);
      w.conflict(7, sha, base);
      await w.pass();
      expect({ label, calls: w.calls.map(({ kind }) => kind) }).toEqual({ label, calls: ["post"] });
      expect(w.calls[0]!.body).toBe(
        body(w.noticeId(FIRST_COMMENT_ID + 1), conflictEntry(sha, base, "2026-12-06 06:00 UTC")),
      );
      expect(w.notices().map(({ kind, state }) => `${kind} ${state}`)).toEqual([
        "merge_conflict ABANDONED",
        "merge_conflict ACTIVE",
      ]);
    } finally {
      w.database.close();
    }
  }
});

test("after Fixed, the same head failing or conflicting again is reported in a new comment", async () => {
  const w = world();
  try {
    // CI failed, passed with the review queued, and fails again on the same head.
    w.request(1, head("1"));
    w.observe(1, head("1"), "FAILED", ["Test"]);
    // The head conflicted, GitHub reported it mergeable, and it conflicts with the same base again.
    w.request(2, head("2"));
    w.conflict(2, head("2"));
    await w.pass();
    w.at("05:50");
    w.observe(1, head("1"), "PASSED");
    w.mergeable(2, head("2"));
    await w.pass();
    expect(w.notices().map(({ kind, state }) => `${kind} ${state}`)).toEqual([
      "ci_failed RESOLVED",
      "merge_conflict RESOLVED",
    ]);

    w.at("05:55");
    w.observe(1, head("1"), "FAILED", ["Test"]);
    w.conflict(2, head("2"));
    w.reset();
    await w.pass();
    await w.pass();
    expect(w.calls.map(({ kind, number }) => `${kind} ${number}`).sort()).toEqual(["post 1", "post 2"]);
    expect(w.comments).toHaveLength(4);
    const again = w.comments.slice(2).find((comment) => comment.body.includes("merge conflict"))!;
    expect(again.body).toBe(body(w.noticeId(again.id), conflictEntry(head("2"), baseSha, "2026-12-06 05:55 UTC")));
    expect(w.comments.slice(2).find((comment) => comment !== again)!.body).toContain(
      "**CI failed on this pull request.**",
    );
  } finally {
    w.database.close();
  }
});

test("a conflict notice that never reached GitHub does not keep the conflict from being posted", async () => {
  const w = world();
  try {
    w.request(7, head("a"));
    w.conflict(7, head("a"));
    // The conflict is not shown any more by the time the POST is reserved.
    w.hooks.publisher = () => {
      w.hooks.publisher = undefined;
      w.clear(7, head("a"));
    };
    await w.pass();
    await w.pass();
    expect(w.calls).toEqual([]);
    expect(w.notices()).toMatchObject([{ state: "ABANDONED", closed_reason: "not_due" }]);
    w.conflict(7, head("a"));
    await w.pass();
    expect(w.calls.map(({ kind }) => kind)).toEqual(["post"]);
  } finally {
    w.database.close();
  }
});

test("renderPullRequestNotice renders conflict entries only from what the row stores", () => {
  expect(
    renderPullRequestNotice({
      id: "n-1",
      entries: [
        {
          kind: "merge_conflict",
          headSha: `abc1234${"0".repeat(33)}`,
          baseSha: `def5678${"0".repeat(33)}`,
          observedAt: "2026-12-06T05:46:59.999Z",
        },
        { kind: "mergeable", headSha: `abc1234${"0".repeat(33)}`, observedAt: "2026-12-06T06:10:00.000Z" },
      ],
    }),
  ).toBe(
    [
      `<del>${LEAD}</del>`,
      "",
      "- <del>Head: `abc1234`</del>",
      "- <del>Base: `def5678`</del>",
      "- <del>Observed: 2026-12-06 05:46 UTC</del>",
      "",
      "**Fixed.** GitHub reports no merge conflict on `abc1234` (observed 2026-12-06 06:10 UTC).",
      "",
      FOOTER,
      "",
      "<!-- parang:pr-notice.v1:n-1 -->",
    ].join("\n"),
  );
  // A struck Fixed entry: the notice went on after a write that did not reach GitHub.
  expect(
    renderPullRequestNotice({
      id: "n-2",
      entries: [
        { kind: "mergeable", headSha: head("a"), observedAt: "2026-12-06T06:10:00.000Z" },
        { kind: "merge_conflict", headSha: head("a"), baseSha: head("d"), observedAt: "2026-12-06T06:20:00.000Z" },
      ],
    }),
  ).toBe(
    body(
      "n-2",
      "<del>**Fixed.** GitHub reports no merge conflict on `aaaaaaa` (observed 2026-12-06 06:10 UTC).</del>",
      conflictEntry(head("a"), head("d"), "2026-12-06 06:20 UTC"),
    ),
  );
});

const requestEpoch = "2026-12-01T00:00:00.000Z";
type Mergeable = "CONFLICTING" | "MERGEABLE" | "UNKNOWN";

/**
 * An open, requested pull request read through the production runtime. Its required check
 * never starts; `github.mergeable` is what GitHub reports on the next read.
 */
async function runtimeWorld() {
  setSystemTime(new Date(START));
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  repositories.upsertRepository(repository);
  repositories.upsertReviewRequest({
    repositoryId: repository.id,
    pullRequestNumber: 7,
    headSha: head("a"),
    source: "poll",
    requestedAt: requestEpoch,
    requestEpoch,
    requestAuthority: "assignment",
  });
  const github: {
    mergeable: Mergeable;
    headRefOid: string;
    fail: boolean;
    failChecks: boolean;
    checks: { state: string; bucket: string; running: boolean; needsHuman?: boolean }[];
  } = {
    mergeable: "CONFLICTING",
    headRefOid: head("a"),
    fail: false,
    // Only the read that also asks for the head's checks fails; the pull request alone is readable.
    failChecks: false,
    // No check at all: what GitHub reports for the head while the pull request conflicts.
    checks: [],
  };
  const pullRequest = () => {
    if (github.fail) throw new Error("fixture read unavailable");
    return {
      number: 7,
      headRefOid: github.headRefOid,
      baseRefOid: baseSha,
      baseRefName: "main",
      title: "Conflicting fixture",
      body: "Conflicting fixture body",
      authorLogin: "contributor",
      requestedReviewers: ["reviewer"],
      state: "OPEN" as const,
      isDraft: false,
      mergeable: github.mergeable,
    };
  };
  const comments: Comment[] = [];
  const calls: { kind: "post" | "patch"; commentId: number; body: string }[] = [];
  const gateway = {
    verifyUser: async () => ({ id: PUBLISHER, login: "reviewer" }),
    getPullRequest: async () => pullRequest(),
    getPullRequestReviewRequests: async () => [{ login: "reviewer", requestedAt: requestEpoch }],
    getPullRequestReviews: async () => [],
    getCoherentPullRequestObservation: async () => {
      if (github.failChecks) throw new Error("fixture checks read unavailable");
      const observed = pullRequest();
      const observedChecks = github.checks.map((check) => ({ name: "CI", link: null, ...check }));
      const checks =
        observedChecks.length === 0
          ? ciRollupChecks(null, observedChecks)
          : ciRollupChecks(
              observedChecks.some((check) => check.bucket === "fail" || check.state === "CANCELLED")
                ? "FAILURE"
                : observedChecks.some((check) => check.bucket === "pending" || check.running)
                  ? "PENDING"
                  : "SUCCESS",
              observedChecks,
            );
      return {
        pullRequest: observed,
        checks,
        description: createDescriptionObservationV1(observed),
        mergeabilityObservedAt: new Date().toISOString(),
      };
    },
    createIssueComment: async (_pr: unknown, text: string) => {
      const id = FIRST_COMMENT_ID + comments.length;
      comments.push({ id, body: text, userId: PUBLISHER });
      calls.push({ kind: "post", commentId: id, body: text });
      return id;
    },
    updateIssueComment: async (_pr: unknown, commentId: number, text: string) => {
      comments.find((comment) => comment.id === commentId)!.body = text;
      calls.push({ kind: "patch", commentId, body: text });
    },
    listIssueComments: async () => comments.map((comment) => ({ ...comment })),
  } as unknown as GhGateway;
  const runtime = await createProductionControlRuntime({
    config: { providers: { github: {} } },
    repositories,
    environment: { PARANG_GITHUB_USER_TOKEN: "token" },
    seams: { gateway },
  });
  const stored = () =>
    database.sqlite
      .query<
        {
          head_sha: string | null;
          mergeability: string | null;
          mergeable: number;
          no_checks: number;
          observed_at: string;
        },
        []
      >(
        "SELECT head_sha, mergeability, mergeable, no_checks, observed_at FROM pull_request_mergeability_display_v1 WHERE pull_request_number = 7",
      )
      .get();
  /** Each way the runtime reads a waiting head's mergeability. */
  const reads = {
    "the display pass": async () =>
      runtime.refreshWaitingMergeability!(
        repository,
        repositories.captureWaitingMergeabilityAuthority(repository.id, 7, head("a"))!,
        LIFETIME_MS,
      ),
    "a CI read": async () => {
      const observation = await runtime.refreshCi(repository, 7, head("a"), false, {
        waitingMergeabilityLifetimeMs: LIFETIME_MS,
      });
      if (observation) processCiObservation(repositories, observation);
    },
    "a batched CI read": async () => {
      const observation = (
        await runtime.refreshCiBatch!(repository, [{ pullRequestNumber: 7, headSha: head("a") }], {
          waitingMergeabilityLifetimeMs: LIFETIME_MS,
        })
      ).get(`7:${head("a")}`);
      if (observation) processCiObservation(repositories, observation);
    },
  } as const;
  /** The daemon as it runs in production: discovery lists the request, so each pass reads the head's checks. */
  const startDaemon = () =>
    startDaemonLifecycle(repositories, {
      reconciliationIntervalMs: 120_000,
      refreshCi: runtime.refreshCi,
      refreshCiBatch: runtime.refreshCiBatch!,
      refreshWaitingMergeability: runtime.refreshWaitingMergeability!,
      processPullRequestNotices: runtime.processPullRequestNotices!,
      discoverOpenPullRequests: async () => [
        {
          repositoryId: repository.id,
          pullRequestNumber: 7,
          headSha: github.headRefOid,
          status: "PENDING" as const,
          requestEpoch,
          reviewRequestAt: requestEpoch,
          requestAuthority: "assignment" as const,
        },
      ],
    });
  const snapshots = () =>
    database.sqlite
      .query<{ status: string; running: number }, []>("SELECT status, running FROM ci_snapshots ORDER BY rowid")
      .all();
  return { database, repositories, runtime, github, stored, reads, comments, calls, startDaemon, snapshots };
}

test("a read that returns MERGEABLE is stored as an explicit one; UNKNOWN, a failed read and a conflict are not; no flag says the head has no checks then", async () => {
  for (const path of ["the display pass", "a CI read", "a batched CI read"] as const) {
    const w = await runtimeWorld();
    try {
      const read = w.reads[path];
      await read();
      // GitHub reports no check for the head. Only a read that asked for them can say so.
      expect({ path, row: w.stored() }).toEqual({
        path,
        row: {
          head_sha: head("a"),
          mergeability: "CONFLICTING",
          mergeable: 0,
          no_checks: path === "the display pass" ? 0 : 1,
          observed_at: START,
        },
      });

      setSystemTime(new Date("2026-12-06T05:50:00.000Z"));
      w.github.mergeable = "MERGEABLE";
      await read();
      expect({ path, row: w.stored() }).toEqual({
        path,
        row: {
          head_sha: head("a"),
          mergeability: null,
          mergeable: 1,
          no_checks: 0,
          observed_at: "2026-12-06T05:50:00.000Z",
        },
      });

      // GitHub is computing again: the row keeps the head and says nothing.
      w.github.mergeable = "UNKNOWN";
      await read();
      expect({ path, row: w.stored() }).toMatchObject({
        path,
        row: { head_sha: head("a"), mergeability: null, mergeable: 0 },
      });

      w.github.mergeable = "MERGEABLE";
      await read();
      expect({ path, row: w.stored() }).toMatchObject({ path, row: { mergeable: 1 } });
      w.github.fail = true;
      await read().catch(() => {});
      expect({ path, row: w.stored() }).toMatchObject({
        path,
        row: { head_sha: head("a"), mergeability: null, mergeable: 0 },
      });

      // A MERGEABLE answer about another head than the one the request names.
      w.github.fail = false;
      await read();
      expect({ path, row: w.stored() }).toMatchObject({ path, row: { mergeable: 1 } });
      w.github.headRefOid = head("c");
      await read().catch(() => {});
      expect({ path, row: w.stored() }).toMatchObject({
        path,
        row: { head_sha: head("a"), mergeability: null, mergeable: 0 },
      });
    } finally {
      w.database.close();
    }
  }
});

test("a conflict read is stored only together with the CI state of the same read", async () => {
  const snapshots = (w: Awaited<ReturnType<typeof runtimeWorld>>) =>
    w.database.sqlite
      .query<{ status: string; running: number }, []>("SELECT status, running FROM ci_snapshots ORDER BY rowid")
      .all();
  const read = (w: Awaited<ReturnType<typeof runtimeWorld>>) =>
    w.runtime.refreshCi(repository, 7, head("a"), false, { waitingMergeabilityLifetimeMs: LIFETIME_MS });
  for (const [path, store] of [
    ["the CI gate", processCiObservation],
    ["a snapshot-only write", persistCiObservationSnapshot],
  ] as const) {
    for (const [seen, check] of [
      ["failed checks", { state: "FAILURE", bucket: "fail", running: false }],
      ["running checks", { state: "IN_PROGRESS", bucket: "pending", running: true }],
    ] as const) {
      const w = await runtimeWorld();
      try {
        // This read finds the conflict, and checks that did run for the head.
        w.github.checks = [check];
        const observation = await read(w);
        expect({ path, seen, conflict: observation?.waitingMergeability?.observation.mergeability }).toEqual({
          path,
          seen,
          conflict: "CONFLICTING",
        });
        // Before it is stored, another read of the pull request stores its own CI state.
        w.repositories.recordCiAndEnqueue(repository.id, 7, head("a"), "PENDING");
        store(w.repositories, observation!);
        // Its CI state is dropped as stale, and its conflict with it: the two stored together
        // would be what neither read saw.
        expect({ path, seen, snapshots: snapshots(w) }).toEqual({
          path,
          seen,
          snapshots: [{ status: "PENDING", running: 0 }],
        });
        expect({ path, seen, row: w.stored() }).toMatchObject({ path, seen, row: { mergeability: null } });
        expect({ path, seen, subjects: w.repositories.pullRequestNoticeSubjects() }).toEqual({
          path,
          seen,
          subjects: [],
        });
      } finally {
        w.database.close();
      }
    }
    // A read whose CI state is stored keeps its conflict, and the comment is due.
    const w = await runtimeWorld();
    try {
      store(w.repositories, (await read(w))!);
      expect({ path, snapshots: snapshots(w) }).toEqual({ path, snapshots: [{ status: "PENDING", running: 0 }] });
      expect({ path, row: w.stored() }).toMatchObject({
        path,
        row: { head_sha: head("a"), mergeability: "CONFLICTING" },
      });
      expect({ path, subjects: w.repositories.pullRequestNoticeSubjects() }).toMatchObject({
        path,
        subjects: [{ kind: "merge_conflict", conflicting: { headSha: head("a"), baseSha } }],
      });
    } finally {
      w.database.close();
    }
  }
});

test("only a read of the head's checks that finds none at all marks its conflict, whatever the checks it finds add up to", async () => {
  const found: readonly [string, { state: string; bucket: string; running: boolean; needsHuman?: boolean }][] = [
    // Neither passed, failed nor running: the CI state is PENDING with nothing running, as for no checks.
    ["a cancelled run", { state: "CANCELLED", bucket: "cancel", running: false }],
    // Left out of the CI state, which then reads as for no checks; the check is there all the same.
    ["a failed check that needs a human", { state: "FAILURE", bucket: "fail", running: false, needsHuman: true }],
    ["a failed check", { state: "FAILURE", bucket: "fail", running: false }],
    ["a running check", { state: "IN_PROGRESS", bucket: "pending", running: true }],
  ];
  const conflictSubjects = (w: Awaited<ReturnType<typeof runtimeWorld>>) =>
    w.repositories.pullRequestNoticeSubjects().filter(({ kind }) => kind === "merge_conflict");
  for (const path of ["a CI read", "a batched CI read"] as const) {
    for (const [seen, check] of found) {
      const w = await runtimeWorld();
      try {
        w.github.checks = [check];
        // Twice, so a card the first read's CI state changed is tagged by the second.
        await w.reads[path]();
        await w.reads[path]();
        expect({ path, seen, row: w.stored() }).toMatchObject({
          path,
          seen,
          row: { head_sha: head("a"), mergeability: "CONFLICTING", no_checks: 0 },
        });
        expect({ path, seen, subjects: conflictSubjects(w) }).toEqual({ path, seen, subjects: [] });

        // The checks are gone from the head (a new fixture state, not something GitHub does):
        // the same read path marks its conflict, and the comment is due.
        w.github.checks = [];
        await w.reads[path]();
        if (seen === "a cancelled run" || seen === "a failed check that needs a human") {
          expect({ path, seen, row: w.stored() }).toMatchObject({ path, seen, row: { no_checks: 1 } });
          expect({ path, seen, subjects: conflictSubjects(w) }).toMatchObject({
            path,
            seen,
            subjects: [{ conflicting: { headSha: head("a"), baseSha } }],
          });
        }
      } finally {
        w.database.close();
      }
    }
  }
});

test("the display pass commits the conflict again without the mark, and the next read of the checks restores it", async () => {
  const w = await runtimeWorld();
  try {
    const subjects = () =>
      w.repositories.pullRequestNoticeSubjects().map(({ conflicting }) => conflicting !== undefined);
    await w.reads["a CI read"]();
    expect(w.stored()).toMatchObject({ mergeability: "CONFLICTING", no_checks: 1 });
    expect(subjects()).toEqual([true]);

    // A pass that does not read this head's checks reads its pull request alone.
    setSystemTime(new Date("2026-12-06T05:48:30.000Z"));
    await w.reads["the display pass"]();
    expect(w.stored()).toMatchObject({
      mergeability: "CONFLICTING",
      no_checks: 0,
      observed_at: "2026-12-06T05:48:30.000Z",
    });
    expect(subjects()).toEqual([]);

    setSystemTime(new Date("2026-12-06T05:50:30.000Z"));
    await w.reads["a batched CI read"]();
    expect(w.stored()).toMatchObject({ mergeability: "CONFLICTING", no_checks: 1 });
    expect(subjects()).toEqual([true]);
  } finally {
    w.database.close();
  }
});

test("the daemon's own passes comment on a conflicting pull request and write Fixed once GitHub reports it mergeable", async () => {
  const w = await runtimeWorld();
  try {
    const lifecycle = w.startDaemon();
    try {
      await lifecycle.startupReady;
      const id = () => w.database.sqlite.query<{ id: string }, []>("SELECT id FROM pull_request_notices_v1").get()!.id;
      // The pass read the head's checks, found none started, and stored that with the conflict.
      expect(w.snapshots()).toEqual([{ status: "PENDING", running: 0 }]);
      expect(w.calls.map(({ kind }) => kind)).toEqual(["post"]);
      expect(w.comments[0]!.body).toBe(body(id(), conflictEntry(head("a"), baseSha, "2026-12-06 05:46 UTC")));

      // Later passes read the same conflict again and say nothing new.
      for (const time of ["05:48:30", "05:50:30"]) {
        setSystemTime(new Date(`2026-12-06T${time}.000Z`));
        await lifecycle.refresh();
      }
      expect(w.calls).toHaveLength(1);

      // GitHub is computing after a push to the base: the notice stays as it is, and so does
      // the conflict the 05:50:30 read found, which is still current.
      setSystemTime(new Date("2026-12-06T05:52:30.000Z"));
      w.github.mergeable = "UNKNOWN";
      await lifecycle.refresh();
      expect(w.calls).toHaveLength(1);
      expect(w.repositories.dashboardStatus().cards.map(({ kind }) => kind)).toEqual(["CONFLICTING"]);

      setSystemTime(new Date("2026-12-06T06:10:00.000Z"));
      w.github.mergeable = "MERGEABLE";
      await lifecycle.refresh();
      expect(w.calls.map(({ kind, commentId }) => ({ kind, commentId }))).toEqual([
        { kind: "post", commentId: FIRST_COMMENT_ID },
        { kind: "patch", commentId: FIRST_COMMENT_ID },
      ]);
      expect(w.comments[0]!.body).toBe(
        body(
          id(),
          struckConflictEntry(head("a"), baseSha, "2026-12-06 05:46 UTC"),
          "**Fixed.** GitHub reports no merge conflict on `aaaaaaa` (observed 2026-12-06 06:10 UTC).",
        ),
      );
      expect(w.database.sqlite.query("SELECT kind, state, closed_reason FROM pull_request_notices_v1").all()).toEqual([
        { kind: "merge_conflict", state: "RESOLVED", closed_reason: "fixed" },
      ]);
      setSystemTime(new Date("2026-12-06T06:12:00.000Z"));
      await lifecycle.refresh();
      expect(w.calls).toHaveLength(2);
    } finally {
      await lifecycle();
    }
  } finally {
    w.database.close();
  }
});

test("the daemon's passes post no conflict comment while every read of the head's checks fails, and post once one succeeds", async () => {
  const w = await runtimeWorld();
  try {
    w.github.failChecks = true;
    const lifecycle = w.startDaemon();
    try {
      await lifecycle.startupReady;
      for (const time of ["05:48:30", "05:50:30"]) {
        setSystemTime(new Date(`2026-12-06T${time}.000Z`));
        await lifecycle.refresh();
      }
      // The display pass reads the pull request alone, so the card is tagged. Nothing is
      // stored about the head's checks, and "CI has not run" is not said on no read at all.
      expect(w.repositories.dashboardStatus().cards.map(({ kind }) => kind)).toEqual(["CONFLICTING"]);
      expect(w.stored()).toMatchObject({ mergeability: "CONFLICTING", observed_at: "2026-12-06T05:50:30.000Z" });
      expect(w.snapshots()).toEqual([]);
      expect(w.repositories.pullRequestNoticeSubjects()).toEqual([]);
      expect(w.calls).toEqual([]);

      // A read of the checks succeeds and finds none started: the comment is posted in that pass.
      w.github.failChecks = false;
      setSystemTime(new Date("2026-12-06T05:52:30.000Z"));
      await lifecycle.refresh();
      expect(w.snapshots()).toEqual([{ status: "PENDING", running: 0 }]);
      expect(w.calls.map(({ kind }) => kind)).toEqual(["post"]);
      const id = w.database.sqlite.query<{ id: string }, []>("SELECT id FROM pull_request_notices_v1").get()!.id;
      expect(w.comments[0]!.body).toBe(body(id, conflictEntry(head("a"), baseSha, "2026-12-06 05:52 UTC")));
    } finally {
      await lifecycle();
    }
  } finally {
    w.database.close();
  }
});

test("a conflict POST that may have reached GitHub is settled by its marker, also in a pass in which the comment is not due", async () => {
  for (const remote of ["posted", "lost"] as const) {
    const w = world();
    try {
      w.request(7, head("a"));
      w.conflict(7, head("a"));
      w.hooks.post = (body) => {
        w.hooks.post = undefined;
        if (remote === "posted") w.comments.push({ id: 42, body, userId: PUBLISHER });
        throw new Error("connection reset after the POST");
      };
      await w.pass();
      expect({ remote, notices: w.notices() }).toMatchObject({
        remote,
        notices: [{ state: "POSTING", comment_id: null }],
      });

      // The next pass does not read the head's checks: its read of the pull request alone
      // stores the conflict again, and the comment is not due.
      w.at("05:48");
      w.tag(7, head("a"));
      expect(w.repositories.pullRequestNoticeSubjects().map(({ conflicting }) => conflicting)).toEqual([undefined]);
      w.reset();
      await w.pass();
      expect({ remote, calls: w.calls.map(({ kind }) => kind) }).toEqual({ remote, calls: ["list"] });
      expect({ remote, notices: w.notices() }).toMatchObject({
        remote,
        notices: [
          remote === "posted"
            ? { state: "ACTIVE", comment_id: 42 }
            : { state: "ABANDONED", comment_id: null, closed_reason: "not_due" },
        ],
      });

      // The next read of the head's checks: nothing for the adopted comment, one POST for the lost one.
      w.at("05:50");
      w.conflict(7, head("a"));
      w.reset();
      await w.pass();
      await w.pass();
      expect({ remote, calls: w.calls.map(({ kind }) => kind) }).toEqual({
        remote,
        calls: remote === "posted" ? [] : ["post"],
      });
      expect(w.comments).toHaveLength(1);
    } finally {
      w.database.close();
    }
  }
});

test("a daemon pass writes about a conflict only from a read made in that pass", async () => {
  const w = world();
  try {
    const due = (since: string) =>
      w.repositories.pullRequestNoticeSubjects(since).map(({ conflicting }) => conflicting !== undefined);
    w.request(7, head("a"));
    w.conflict(7, head("a"));
    // The read was made at 05:46:30. A pass that began then, or earlier, counts it.
    expect(due("2026-12-06T05:46:00.000Z")).toEqual([true]);
    expect(due(START)).toEqual([true]);
    expect(due("2026-12-06T05:46:30.001Z")).toEqual([]);

    // The next pass reads neither the head's checks nor its pull request: the row is as the
    // earlier pass left it, still current and still marked, and nothing is written from it.
    w.at("05:48");
    expect(w.display(7)).toMatchObject({ mergeability: "CONFLICTING", no_checks: 1 });
    await w.pass(new Date().toISOString());
    expect(w.calls).toEqual([]);
    expect(w.notices()).toEqual([]);

    // A pass whose own read finds the conflict and no checks writes, although an older read
    // is committed over the row between the listing and the reservation of the write.
    w.at("05:50");
    w.conflict(7, head("a"));
    w.hooks.publisher = () => {
      w.hooks.publisher = undefined;
      w.at("05:49");
      w.tag(7, head("a"), baseSha, true);
      w.at("05:50");
    };
    await w.pass("2026-12-06T05:50:00.000Z");
    expect(w.calls).toEqual([]);
    expect(w.display(7)).toMatchObject({ no_checks: 1, observed_at: "2026-12-06T05:49:00.000Z" });

    w.conflict(7, head("a"));
    await w.pass("2026-12-06T05:50:00.000Z");
    expect(w.calls.map(({ kind, number }) => ({ kind, number }))).toEqual([{ kind: "post", number: 7 }]);
    expect(w.calls[0]!.body).toContain("- Observed: 2026-12-06 05:50 UTC");

    // An edit follows the same rule: a new base read before the pass began waits for a read in a pass.
    w.at("05:52");
    w.conflict(7, head("a"), head("d"));
    w.reset();
    w.at("05:54");
    await w.pass(new Date().toISOString());
    expect(w.calls).toEqual([]);
    // The time of the read decides, not the time of its commit: a read made before the pass
    // began and committed after it did is not that pass's read.
    w.at("05:55");
    expect(
      w.repositories.commitWaitingMergeabilityIfCurrent(
        w.authority(7, head("a")),
        {
          headSha: head("a"),
          baseSha: head("d"),
          mergeability: "CONFLICTING",
          observedAt: "2026-12-06T05:54:30.000Z",
          noChecks: true,
        },
        LIFETIME_MS,
      ),
    ).toBe("applied");
    expect(w.display(7)).toMatchObject({ observed_at: "2026-12-06T05:54:30.000Z", no_checks: 1 });
    await w.pass("2026-12-06T05:54:45.000Z");
    expect(w.calls).toEqual([]);
    w.conflict(7, head("a"), head("d"));
    await w.pass("2026-12-06T05:54:45.000Z");
    expect(w.calls.map(({ kind }) => kind)).toEqual(["patch"]);
  } finally {
    w.database.close();
  }
});

test("an edit that failed is written again as reserved by a pass that has not read the head, whatever was read since", async () => {
  const w = world();
  try {
    w.request(7, head("a"));
    w.conflict(7, head("a"));
    await w.pass(START);
    // The head conflicts with a new base, and the edit that says so fails on its way to GitHub.
    w.at("05:48");
    w.conflict(7, head("a"), head("d"));
    w.reset();
    w.hooks.patch = () => {
      w.hooks.patch = undefined;
      throw new GhApiError(1, "gh: Server Error (HTTP 502)");
    };
    await w.pass(new Date().toISOString());
    expect(w.calls.map(({ kind }) => kind)).toEqual(["patch"]);
    expect(w.comments[0]!.body).not.toContain("ddddddd");

    // A later pass reads the head against another base and has no write left for it.
    w.at("05:50");
    w.conflict(7, head("a"), head("e"));

    // The pass after that does not read the head. It owes GitHub the edit it reserved, and
    // writes that one: the base read since is another pass's read, and stays out of it.
    w.at("05:52");
    w.reset();
    await w.pass(new Date().toISOString());
    expect(w.calls.map(({ kind }) => kind)).toEqual(["patch"]);
    expect(w.comments[0]!.body).toBe(
      body(
        w.noticeId(FIRST_COMMENT_ID),
        struckConflictEntry(head("a"), baseSha, "2026-12-06 05:46 UTC"),
        conflictEntry(head("a"), head("d"), "2026-12-06 05:48 UTC"),
      ),
    );

    // A pass that reads the head against that base writes about it.
    w.conflict(7, head("a"), head("e"));
    w.reset();
    await w.pass(new Date().toISOString());
    expect(w.calls.map(({ kind }) => kind)).toEqual(["patch"]);
    expect(w.comments[0]!.body).toContain("- Base: `eeeeeee`");
    expect(w.notices()).toMatchObject([{ state: "ACTIVE" }]);
  } finally {
    w.database.close();
  }
});

test("a conflict comment or entry that waits for a read is listed for one, in the order a pass writes, and nothing else is", async () => {
  const w = world();
  try {
    const awaiting = (since: string, limit?: number) =>
      conflictNoticesAwaitingRead(w.repositories, since, limit).map(({ pullRequestNumber }) => pullRequestNumber);
    // Nothing is due: nothing waits.
    w.request(7, head("a"));
    expect(awaiting("2026-12-06T05:47:00.000Z")).toEqual([]);
    // A first comment waits when its read is an earlier pass's, not when this pass made it.
    w.conflict(7, head("a"));
    expect(awaiting(START)).toEqual([]);
    expect(awaiting("2026-12-06T05:47:00.000Z")).toEqual([7]);
    // A conflict stored without the mark has no comment due, and a failed head gets the
    // other comment, which rests on no such read.
    w.request(8, head("c"));
    w.observe(8, head("c"), "PENDING");
    w.tag(8, head("c"));
    w.request(9, head("d"));
    w.observe(9, head("d"), "FAILED", ["Test"]);
    expect(awaiting("2026-12-06T05:47:00.000Z")).toEqual([7]);

    // What a comment already says does not wait.
    await w.pass(START);
    expect(w.calls.map(({ kind, number }) => `${kind} #${number}`).sort()).toEqual(["post #7", "post #9"]);
    expect(awaiting("2026-12-06T05:47:00.000Z")).toEqual([]);
    // An entry it does not have does: the same head against a new base.
    w.at("05:48");
    w.conflict(7, head("a"), head("e"));
    expect(awaiting("2026-12-06T05:48:00.000Z")).toEqual([]);
    expect(awaiting("2026-12-06T05:49:00.000Z")).toEqual([7]);

    // More wait than a pass writes: as many as it writes, and the ones it would write.
    for (const digit of ["1", "2", "3", "4"]) {
      w.request(Number(digit) + 10, head(digit));
      w.conflict(Number(digit) + 10, head(digit));
    }
    const all = awaiting("2026-12-06T05:49:00.000Z", 9);
    expect([...all].sort((left, right) => left - right)).toEqual([7, 11, 12, 13, 14]);
    const next = awaiting("2026-12-06T05:49:00.000Z");
    expect(next).toEqual(all.slice(0, 3));
    w.at("05:50");
    for (const number of all)
      w.conflict(number, head(number === 7 ? "a" : String(number - 10)), number === 7 ? head("e") : baseSha);
    w.reset();
    await w.pass(new Date().toISOString());
    expect(w.calls.map(({ number }) => number)).toEqual(next);

    // A comment found deleted is not posted again for the head and base of its last entry.
    w.at("05:52");
    w.conflict(7, head("a"), head("f"));
    w.hooks.patch = () => {
      w.hooks.patch = undefined;
      throw new GhApiError(1, "gh: Not Found (HTTP 404)");
    };
    await w.pass(new Date().toISOString());
    w.at("05:54");
    w.conflict(7, head("a"), head("f"));
    expect(awaiting("2026-12-06T05:55:00.000Z")).not.toContain(7);
  } finally {
    w.database.close();
  }
});

test("the pending CI observations asked for by pull request are those pull requests' alone, in their own repository", () => {
  const w = world();
  try {
    const otherPolicy = { ...policy, id: "other-repo", externalId: "acme/gadget", name: "gadget" };
    const otherConfig = policyReviewConfigId(otherPolicy, "github.com");
    w.repositories.upsertRepository({
      ...otherPolicy,
      reviewConfigId: otherConfig,
      policyDigest: gjcReviewPolicyDigest(),
    });
    for (const number of [7, 8]) {
      w.request(number, head("a"));
      w.observe(number, head("a"), "PENDING");
    }
    w.repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: "other-repo",
      pullRequestNumber: 7,
      headSha: head("c"),
      source: "poll",
      requestedAt: new Date().toISOString(),
    });
    w.repositories.recordCiAndEnqueue("other-repo", 7, head("c"), "PENDING", undefined, {
      ...identity,
      reviewConfigId: otherConfig,
    });
    const pending = (only?: readonly { repositoryId: string; pullRequestNumber: number }[]) =>
      w.repositories
        .listPendingCiObservations(200, true, undefined, only)
        .map(({ repositoryId, pullRequestNumber }) => `${repositoryId}#${pullRequestNumber}`)
        .sort();
    expect(pending()).toEqual(["notice-repo#7", "notice-repo#8", "other-repo#7"]);
    expect(pending([{ repositoryId: "other-repo", pullRequestNumber: 7 }])).toEqual(["other-repo#7"]);
    expect(
      pending([
        { repositoryId: repository.id, pullRequestNumber: 8 },
        { repositoryId: "other-repo", pullRequestNumber: 7 },
      ]),
    ).toEqual(["notice-repo#8", "other-repo#7"]);
    expect(pending([])).toEqual([]);
  } finally {
    w.database.close();
  }
});

test("no head is read for a conflict comment while the notice gate holds comment writes back", async () => {
  const w = world();
  const calls: string[] = [];
  const runner: CommandRunner = async ({ args }) => {
    const ok = (value: unknown) => ({ exitCode: 0, stdout: JSON.stringify(value), stderr: "" });
    if (args[1] === "user") return ok({ id: 101, login: "reviewer" });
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
      repositories: w.repositories,
      runner,
      environment: { PARANG_GITHUB_USER_TOKEN: "token" },
    });
    const awaiting = () =>
      runtime.conflictNoticesAwaitingRead!("2026-12-06T05:47:00.000Z").map(
        ({ pullRequestNumber }) => pullRequestNumber,
      );
    w.request(7, head("a"));
    w.conflict(7, head("a"));
    expect(awaiting()).toEqual([7]);
    // GitHub refuses the comment with a secondary rate limit: the notice gate closes, and
    // the gate discovery waits on stays open.
    await runtime.processPullRequestNotices!(new AbortController().signal, START, {
      repositories: new Set(),
      pullRequests: new Set(),
    });
    expect(calls).toEqual(["post"]);
    expect(runtime.rateLimitGate?.isBlocked()).toBeFalse();
    expect(awaiting()).toEqual([]);
    // Once comments can be written again, the read is owed again.
    w.at("05:52");
    expect(w.display(7)).toMatchObject({ mergeability: "CONFLICTING", no_checks: 1 });
    expect(awaiting()).toEqual([7]);
  } finally {
    w.database.close();
  }
});

test("only a commit of a conflict whose read found no checks carries the mark", () => {
  const w = world();
  try {
    w.request(7, head("a"));
    const commit = (mergeability: string | null, base: string | null, noChecks: boolean) => {
      expect(
        w.repositories.commitWaitingMergeabilityIfCurrent(
          w.authority(7, head("a")),
          {
            headSha: head("a"),
            baseSha: base,
            mergeability,
            observedAt: new Date().toISOString(),
            ...(noChecks ? { noChecks: true } : {}),
          },
          LIFETIME_MS,
        ),
      ).toBe("applied");
      return w.display(7)!.no_checks;
    };
    const marked = () => expect(commit("CONFLICTING", baseSha, true)).toBe(1);
    marked();
    // Whatever a read found of the checks, it leaves no mark without a conflict it can show.
    expect(commit("MERGEABLE", baseSha, true)).toBe(0);
    marked();
    expect(commit("UNKNOWN", baseSha, true)).toBe(0);
    marked();
    expect(commit(null, baseSha, true)).toBe(0);
    marked();
    expect(commit("CONFLICTING", null, true)).toBe(0);
    marked();
    // The same conflict from a read that did not find the head without checks.
    expect(commit("CONFLICTING", baseSha, false)).toBe(0);
    marked();
    w.clear(7, head("a"));
    expect(w.display(7)!.no_checks).toBe(0);
    marked();
    w.mergeable(7, head("a"));
    expect(w.display(7)).toMatchObject({ mergeable: 1, no_checks: 0 });
  } finally {
    w.database.close();
  }
});

test("migration 105 adds the two notice flags, 0 on existing rows, and leaves migrations 100 to 104 as they were", async () => {
  expect(migrations.filter(({ version }) => version >= 100 && version <= 105).map(({ version }) => version)).toEqual([
    100, 101, 102, 103, 104, 105,
  ]);
  expect(
    Object.fromEntries(
      migrations
        .filter(({ version }) => version >= 100 && version <= 104)
        .map(({ version, sql }) => [version, sha256Hex(sql)]),
    ),
  ).toEqual({
    100: "22e6f8e6cf1d45c61e82a7c9dcfd2db7b5060fd1860bd4a2a0e4b5b47724ad62",
    101: "13529e1c8ec94e7add6c5bf1d468e22b4ee4b3c6133cec0eaee14c718b3934c3",
    102: "33d60851ba4b78750f41439a12022a5dfb9ef34eaffffa042869c1ede8fd5f0a",
    103: "883b70bfad68aaea4e735e978ee0110a334feab8e51d3554d5f1a0e1f571d52b",
    104: "336293c6c52d7654533cbb4db7ea997ca8dacf70933c4b6b2ddd139d3d2c8eb8",
  });
  expect(
    migrations
      .find(({ version }) => version === 105)!
      .sql.split("\n")
      .filter((line) => line !== ""),
  ).toEqual([
    "ALTER TABLE pull_request_mergeability_display_v1 ADD COLUMN mergeable INTEGER NOT NULL DEFAULT 0 CHECK (mergeable IN (0, 1));",
    "ALTER TABLE pull_request_mergeability_display_v1 ADD COLUMN no_checks INTEGER NOT NULL DEFAULT 0 CHECK (no_checks IN (0, 1));",
  ]);

  const root = await mkdtemp(join(tmpdir(), "parang-v105-mergeable-flag-migration-"));
  const path = join(root, "parang.sqlite");
  const timestamp = "2026-12-05T00:00:00.000Z";
  const columns = (sqlite: Database) =>
    sqlite
      .query<{ name: string }, []>("PRAGMA table_info(pull_request_mergeability_display_v1)")
      .all()
      .map(({ name }) => name);
  const rows = (sqlite: Database) =>
    sqlite
      .query<Record<string, unknown>, []>(
        "SELECT * FROM pull_request_mergeability_display_v1 ORDER BY pull_request_number",
      )
      .all();
  const schemaObjects = (sqlite: Database) =>
    sqlite
      .query<{ type: string; name: string; sql: string | null }, []>(
        "SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name <> 'pull_request_mergeability_display_v1' ORDER BY type, name",
      )
      .all();
  try {
    // A database as a schema 104 daemon leaves it: a committed conflict, a committed clear and a tombstone.
    const legacy = new Database(path, { create: true, strict: true });
    let before: Record<string, unknown>[] = [];
    let columnsBefore: string[] = [];
    let objectsBefore: ReturnType<typeof schemaObjects> = [];
    try {
      legacy.exec("BEGIN IMMEDIATE");
      legacy.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);");
      for (const migration of migrations.filter((candidate) => candidate.version <= 104)) {
        if (migration.version === 72) legacy.exec("PRAGMA legacy_alter_table = ON");
        legacy.exec(migration.sql);
        if (migration.version === 72) legacy.exec("PRAGMA legacy_alter_table = OFF");
        legacy
          .query("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)")
          .run(migration.version, timestamp);
      }
      legacy
        .query(
          "INSERT INTO repositories (id, provider, external_id, owner, name, default_branch, enabled, require_passed_ci, review_config_id, policy_digest, github_host, created_at, updated_at) VALUES (?, 'github', 'acme/widget', 'acme', 'widget', 'main', 1, 1, ?, ?, 'github.com', ?, ?)",
        )
        .run(repository.id, reviewConfigId, repository.policyDigest, timestamp, timestamp);
      for (const number of [7, 8, 9])
        legacy
          .query(
            "INSERT INTO review_requests (repository_id, pull_request_number, head_sha, requested_at, source, observed_at, request_epoch, request_authority) VALUES (?, ?, ?, ?, 'poll', ?, ?, 'assignment')",
          )
          .run(repository.id, number, head("a"), timestamp, timestamp, timestamp);
      const commit =
        legacy.query(`UPDATE pull_request_mergeability_display_v1 SET display_cursor = ?, authority_digest = ?,
          head_sha = ?, base_sha = ?, mergeability = ?, observed_at = ?, committed_at = ?, changed_at = ?, expires_at = ?,
          commit_order = ? WHERE pull_request_number = ?`);
      commit.run(
        "1".repeat(32),
        "f".repeat(64),
        head("a"),
        baseSha,
        "CONFLICTING",
        timestamp,
        timestamp,
        timestamp,
        "2026-12-05T00:08:00.000Z",
        1,
        7,
      );
      commit.run("2".repeat(32), "f".repeat(64), head("a"), null, null, timestamp, timestamp, null, null, 2, 8);
      before = rows(legacy);
      expect(before).toMatchObject([
        { pull_request_number: 7, mergeability: "CONFLICTING" },
        { pull_request_number: 8, mergeability: null, committed_at: timestamp },
        { pull_request_number: 9, committed_at: null },
      ]);
      columnsBefore = columns(legacy);
      objectsBefore = schemaObjects(legacy);
      expect(columnsBefore).not.toContain("mergeable");
      expect(columnsBefore).not.toContain("no_checks");
      legacy.exec(migrations.find(({ version }) => version === 105)!.sql);
      legacy.query("INSERT INTO schema_migrations(version, applied_at) VALUES (105, ?)").run(timestamp);
      expect(columns(legacy)).toEqual([...columnsBefore, "mergeable", "no_checks"]);
      expect(rows(legacy)).toEqual(before.map((row) => ({ ...row, mergeable: 0, no_checks: 0 })));
      expect(schemaObjects(legacy)).toEqual(objectsBefore);
      legacy.exec("COMMIT");
    } finally {
      legacy.close();
    }

    const migrated = new ParangDatabase(path);
    try {
      const sqlite = migrated.sqlite;
      expect(sqlite.query("SELECT MAX(version) AS version FROM schema_migrations").get()).toEqual({
        version: SCHEMA_VERSION,
      });
      // Later migrations preserve the migrated display rows and constraints.
      expect(columns(sqlite)).toEqual([...columnsBefore, "mergeable", "no_checks"]);
      expect(rows(sqlite)).toEqual(before.map((row) => ({ ...row, mergeable: 0, no_checks: 0 })));
      expect(
        sqlite
          .query<{ name: string; notnull: number; dflt_value: string | null; type: string }, []>(
            "SELECT name, \"notnull\", dflt_value, type FROM pragma_table_info('pull_request_mergeability_display_v1') WHERE name IN ('mergeable', 'no_checks') ORDER BY cid",
          )
          .all(),
      ).toEqual([
        { name: "mergeable", notnull: 1, dflt_value: "0", type: "INTEGER" },
        { name: "no_checks", notnull: 1, dflt_value: "0", type: "INTEGER" },
      ]);

      // Each flag is 0 or 1; every write of the row still needs a new cursor.
      for (const column of ["mergeable", "no_checks"] as const) {
        const flag = (value: number | null) =>
          sqlite
            .query(
              `UPDATE pull_request_mergeability_display_v1 SET display_cursor = lower(hex(randomblob(16))), ${column} = ? WHERE pull_request_number = 8`,
            )
            .run(value);
        expect(() => flag(2)).toThrow(/CHECK constraint failed/);
        expect(() => flag(null)).toThrow(/NOT NULL constraint failed/);
        expect(() => sqlite.exec(`UPDATE pull_request_mergeability_display_v1 SET ${column} = 1`)).toThrow(
          /mergeability display writes require a new committed cursor/,
        );
        flag(1);
        expect(rows(sqlite)).toMatchObject([{ [column]: 0 }, { [column]: 1 }, { [column]: 0 }]);
      }
      // Today's code commits onto the migrated rows: the tombstone of pull request 9 takes an explicit read.
      setSystemTime(new Date(timestamp));
      const repositories = new Repositories(migrated);
      const waiting = repositories.captureWaitingMergeabilityAuthority(repository.id, 9, head("a"));
      if (!waiting) throw new Error("expected the migrated request to be a waiting display candidate");
      expect(repositories.clearWaitingMergeabilityIfCurrent(waiting, LIFETIME_MS, timestamp)).toBe("applied");
      expect(rows(sqlite)[2]).toMatchObject({
        head_sha: head("a"),
        mergeable: 1,
        no_checks: 0,
        observed_at: timestamp,
      });
      // And a read that finds the conflict and no checks on it.
      const conflicted = repositories.captureWaitingMergeabilityAuthority(repository.id, 9, head("a"));
      if (!conflicted) throw new Error("expected the migrated request to stay a waiting display candidate");
      expect(
        repositories.commitWaitingMergeabilityIfCurrent(
          conflicted,
          { headSha: head("a"), baseSha, mergeability: "CONFLICTING", observedAt: timestamp, noChecks: true },
          LIFETIME_MS,
        ),
      ).toBe("applied");
      expect(rows(sqlite)[2]).toMatchObject({ mergeability: "CONFLICTING", mergeable: 0, no_checks: 1 });
      expect(sqlite.query("PRAGMA foreign_key_check").all()).toEqual([]);
      expect(sqlite.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });

      // What the fixtures of older schemas do to undo it.
      sqlite.exec("ALTER TABLE pull_request_mergeability_display_v1 DROP COLUMN no_checks");
      sqlite.exec("ALTER TABLE pull_request_mergeability_display_v1 DROP COLUMN mergeable");
      expect(columns(sqlite)).toEqual(columnsBefore);
    } finally {
      migrated.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("the dashboard card and the display polling order do not read the flags", () => {
  // Two worlds that differ only in the flags: whether pull request 2's clear was an explicit
  // MERGEABLE read, and whether the read of pull request 1's conflict found no checks.
  const snapshot = (explicit: boolean) => {
    const w = world();
    try {
      for (const number of [1, 2, 3, 4]) w.request(number, head(String(number)));
      w.observe(3, head("3"), "FAILED", ["Test"]);
      w.clear(3, head("3"));
      w.at("05:47");
      w.observe(1, head("1"), "PENDING");
      w.tag(1, head("1"), baseSha, explicit);
      expect(w.display(1)).toMatchObject({ mergeability: "CONFLICTING", no_checks: explicit ? 1 : 0 });
      // The last commit, with the shortest lifetime: it moves up the polling order once it expires.
      w.at("05:48");
      expect(
        w.repositories.clearWaitingMergeabilityIfCurrent(
          w.authority(2, head("2")),
          60_000,
          explicit ? new Date().toISOString() : undefined,
        ),
      ).toBe("applied");
      expect(w.display(2)).toMatchObject({ mergeable: explicit ? 1 : 0, observed_at: "2026-12-06T05:48:00.000Z" });
      const currentHead = w.repositories.captureDashboardHeadRead(repository.id, 1);
      expect(w.repositories.commitDashboardHeadRead(repository.id, 1, currentHead, head("1"))).toBe(true);
      const failedHead = w.repositories.captureDashboardHeadRead(repository.id, 3);
      expect(w.repositories.commitDashboardHeadRead(repository.id, 3, failedHead, head("3"))).toBeTrue();
      const view = () => ({
        cards: w.repositories.dashboardStatus().cards,
        order: w.repositories.listWaitingMergeabilityCandidates().map(({ pullRequestNumber }) => pullRequestNumber),
        rows: w.database.sqlite
          .query(
            "SELECT pull_request_number, head_sha, base_sha, mergeability, observed_at, committed_at, changed_at, expires_at, commit_order FROM pull_request_mergeability_display_v1 ORDER BY pull_request_number",
          )
          .all(),
      });
      const current = view();
      w.at("05:49");
      return { current, expired: view() };
    } finally {
      w.database.close();
    }
  };
  const plain = snapshot(false);
  expect(snapshot(true)).toEqual(plain);
  expect(plain.current.cards.map(({ pullRequestNumber, kind }) => `${pullRequestNumber} ${kind}`).sort()).toEqual([
    "1 CONFLICTING",
    "2 REQUESTED_AWAITING_CI",
    "3 CI_BLOCKED",
    "4 REQUESTED_AWAITING_CI",
  ]);
  // Never read first, then expired, then by commit order.
  expect(plain.current.order).toEqual([4, 3, 1, 2]);
  expect(plain.expired.order).toEqual([4, 2, 3, 1]);
});

// On develop a read that said nothing about the conflict cleared the row, and with it the
// mark that a read found no check on the head. Keeping the conflict on the card must not
// change what that did to the notices: the comment waits for a read that finds the conflict again.
const silentAfterNoChecks = [
  [
    "UNKNOWN, with no check on the head",
    (w: Awaited<ReturnType<typeof runtimeWorld>>) => {
      w.github.mergeable = "UNKNOWN";
    },
  ],
  [
    "UNKNOWN, with a cancelled run on the head",
    (w: Awaited<ReturnType<typeof runtimeWorld>>) => {
      w.github.mergeable = "UNKNOWN";
      w.github.checks = [{ state: "CANCELLED", bucket: "cancel", running: false }];
    },
  ],
  [
    "UNKNOWN, with a failed check that needs a human",
    (w: Awaited<ReturnType<typeof runtimeWorld>>) => {
      w.github.mergeable = "UNKNOWN";
      w.github.checks = [{ state: "FAILURE", bucket: "fail", running: false, needsHuman: true }];
    },
  ],
  [
    "a failed read",
    (w: Awaited<ReturnType<typeof runtimeWorld>>) => {
      w.github.fail = true;
    },
  ],
] as const;
for (const first of ["a CI read", "a batched CI read"] as const)
  for (const later of ["the display pass", "a CI read", "a batched CI read"] as const)
    for (const [answer, silence] of silentAfterNoChecks)
      test(`a later read that says nothing about the conflict withdraws the no-checks mark, as clearing the row did: ${first}, then ${later} answering ${answer}`, async () => {
        const w = await runtimeWorld();
        try {
          const passStartedAt = new Date(Date.now() - 1_000).toISOString();
          // The first read in the pass: the conflict, with no check at all on the head.
          await w.reads[first]();
          expect(w.stored()).toMatchObject({ mergeability: "CONFLICTING", no_checks: 1 });
          // A later read in the same pass says nothing about it.
          silence(w);
          setSystemTime(new Date(Date.parse(START) + 20_000));
          await w.reads[later]().catch(() => undefined);
          // The conflict stays on the card with its read time, but no longer says the head has no checks.
          expect(w.stored()).toMatchObject({ mergeability: "CONFLICTING", no_checks: 0, observed_at: START });
          expect(
            w.repositories
              .pullRequestNoticeSubjects(passStartedAt)
              .filter(({ conflicting }) => conflicting !== undefined),
          ).toEqual([]);
          await w.runtime.processPullRequestNotices!(new AbortController().signal, passStartedAt, {
            repositories: new Set(),
            pullRequests: new Set(),
          });
          expect(w.calls).toEqual([]);
        } finally {
          w.database.close();
        }
      });
