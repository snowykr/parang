import { expect, test } from "bun:test";
import type { GhGateway, PullRequestData, PullRequestReview } from "../src/github-user/gh-gateway.js";
import type { CommandResult } from "../src/github-user/types.js";
import { renderFormalReview } from "../src/review/renderer.js";
import { createProductionControlRuntime } from "../src/runtime/production.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";

const head = (digit: string): string => digit.repeat(40);
const repository = {
  id: "repo-discovery",
  provider: "github" as const,
  externalId: "acme/widget",
  owner: "acme",
  name: "widget",
  defaultBranch: "main",
  enabled: true,
  requirePassedCi: false,
  reviewConfigId: "c".repeat(64),
};
const config = { providers: { github: {} } };
const reviewAt = "2026-08-20T00:01:00.000Z";
const requestAt = "2026-08-19T00:01:00.000Z";

function pullRequest(number: number, state: string, headRefOid = head(String(number % 10))): PullRequestData {
  return {
    number,
    authorLogin: "author",
    requestedReviewers: ["reviewer"],
    headRefOid,
    baseRefOid: head("b"),
    baseRefName: "main",
    title: "PR",
    body: "",
    state,
    isDraft: false,
    mergeable: "MERGEABLE",
  };
}

function review(state: string, commitId: string, submittedAt = reviewAt): PullRequestReview {
  return { id: Date.parse(submittedAt), state, commitId, login: "reviewer", submittedAt };
}

function canonicalBody(headSha: string): string {
  return renderFormalReview({
    verdict: "APPROVED",
    summary: "Read-only analysis completed.",
    findings: [],
    verification: ["Inspected admitted revisions."],
    limitations: [],
    axisCoverage: { A1: "Inspected", A2: "Inspected", A3: "Inspected", A4: "Inspected", A5: "Inspected" },
    axisVerdicts: { A1: "APPROVED", A2: "APPROVED", A3: "APPROVED", A4: "APPROVED", A5: "APPROVED" },
    reviewedHeadSha: headSha,
    baseSha: head("b"),
    evidenceDigest: "e".repeat(64),
    marker: `<!-- parang:pub.v2:${"c".repeat(64)} -->`,
  });
}

function gatewayFor(
  pullRequests: ReadonlyMap<number, PullRequestData>,
  reviews: ReadonlyMap<number, readonly PullRequestReview[]>,
  commits: ReadonlyMap<number, readonly string[]> = new Map(),
  requestTimes: ReadonlyMap<number, string | undefined> = new Map(),
): GhGateway {
  const requested = [...pullRequests.values()].map((pull) => ({
    number: pull.number,
    headSha: pull.headRefOid,
    baseSha: pull.baseRefOid,
  }));
  return {
    verifyUser: async () => ({ id: "123", login: "reviewer" }),
    listReviewRequestedPullRequests: async () => requested,
    listReviewedByMePullRequests: async () => [],
    getPullRequest: async (pr) => {
      const value = pullRequests.get(pr.number);
      if (!value) throw new Error(`missing PR ${pr.number}`);
      return value;
    },
    getPullRequestChecks: async () => [],
    getPullRequestReviews: async (pr) => reviews.get(pr.number) ?? [],
    getPullRequestReviewRequests: async (pr) => {
      if (requestTimes.has(pr.number)) {
        const requestedAt = requestTimes.get(pr.number);
        return requestedAt === undefined ? [] : [{ login: "reviewer", requestedAt }];
      }
      if (pr.number >= 3) throw new Error("merged PR review-request timing must not be consulted");
      return [{ login: "reviewer", requestedAt: requestAt }];
    },
    getPullRequestCommitShas: async (pr) => {
      const value = commits.get(pr.number);
      if (!value) throw new Error(`missing commit history ${pr.number}`);
      return value;
    },
    run: async (): Promise<CommandResult> => ({ exitCode: 0, stdout: "", stderr: "" }),
  };
}

test.each([
  "qualified",
  "not_requested",
  "unmarked",
  "invalid_marker",
  "multiple_markers",
  "wrong_head",
  "wrong_state",
  "invalid_time",
  "other_author",
  "disabled",
] as const)("COMMENT review discovery requires self-review evidence: %s", async (scenario) => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = { ...repository, commentOnSelfReview: scenario !== "disabled" };
    repositories.upsertRepository(configured);
    const pr = {
      ...pullRequest(1, "OPEN"),
      authorLogin: scenario === "other_author" || scenario === "not_requested" ? "author" : "reviewer",
      requestedReviewers: scenario === "not_requested" ? [] : ["reviewer"],
    };
    const body = canonicalBody(pr.headRefOid);
    const published = {
      ...review("COMMENTED", pr.headRefOid),
      state: scenario === "wrong_state" ? "PENDING" : "COMMENTED",
      submittedAt: scenario === "invalid_time" ? "not-a-date" : reviewAt,
      body:
        scenario === "unmarked"
          ? "A question"
          : scenario === "invalid_marker"
            ? body.replace("pub.v2:", "pub.v2:INVALID")
            : scenario === "multiple_markers"
              ? `${body}\n${body}`
              : scenario === "wrong_head"
                ? canonicalBody(head("f"))
                : body,
    };
    const runtime = await createProductionControlRuntime({
      config: { ...config },
      repositories,
      environment: { PARANG_GITHUB_USER_TOKEN: "token" },
      seams: { gateway: gatewayFor(new Map([[1, pr]]), new Map([[1, [published]]])) },
    });
    const observed = await runtime.discoverCompletedReviews!(configured);
    expect(observed).toContainEqual(
      expect.objectContaining(
        scenario === "qualified" || scenario === "not_requested"
          ? { status: "RESOLVED", reviewState: "COMMENTED", headSha: pr.headRefOid, verifiedCommentReview: true }
          : { status: "STALE", staleReason: "not_resolved" },
      ),
    );
  } finally {
    database.close();
  }
});

test("completed-review discovery is open-only except for exact-SHA merged without fix", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const pullRequests = new Map<number, PullRequestData>([
      [1, pullRequest(1, "OPEN")],
      [2, pullRequest(2, "CLOSED")],
      [3, pullRequest(3, "MERGED")],
      [4, pullRequest(4, "MERGED")],
      [5, pullRequest(5, "MERGED")],
      [6, pullRequest(6, "MERGED")],
      [7, pullRequest(7, "MERGED")],
      [8, pullRequest(8, "MERGED")],
      [9, pullRequest(9, "MERGED")],
    ]);
    const reviews = new Map<number, readonly PullRequestReview[]>([
      [1, [review("CHANGES_REQUESTED", head("1"))]],
      [3, [review("CHANGES_REQUESTED", head("3"))]],
      [4, [review("CHANGES_REQUESTED", head("4"))]],
      [
        5,
        [
          review("CHANGES_REQUESTED", head("5"), "2026-08-20T00:01:00.000Z"),
          review("APPROVED", head("5"), "2026-08-21T00:01:00.000Z"),
        ],
      ],
      [6, [review("CHANGES_REQUESTED", head("6")), review("DISMISSED", head("6"), "2026-08-21T00:01:00.000Z")]],
      [7, [review("CHANGES_REQUESTED", head("7"))]],
      [8, [review("CHANGES_REQUESTED", head("8"))]],
      [9, [review("CHANGES_REQUESTED", head("9")), review("COMMENTED", head("9"), "2026-08-21T00:01:00.000Z")]],
    ]);
    const commits = new Map<number, readonly string[]>([
      [3, [head("3")]],
      [4, [head("9")]],
      [5, [head("5")]],
      [6, [head("6")]],
      [7, [head("7")]],
      [9, [head("9")]],
    ]);
    const runtime = await createProductionControlRuntime({
      config,
      repositories,
      environment: { PARANG_GITHUB_USER_TOKEN: "test-token", PARANG_WORKSPACE_ROOT: "/tmp/parang-discovery-test" },
      seams: {
        gateway: gatewayFor(pullRequests, reviews, commits),
        runReviewSession: async () => {
          throw new Error("discovery test must not launch review sessions");
        },
      },
    });

    const observations = await runtime.discoverCompletedReviews?.(repository);
    expect(observations).toEqual(
      expect.arrayContaining([
        {
          repositoryId: repository.id,
          pullRequestNumber: 1,
          headSha: head("1"),
          status: "RESOLVED",
          reviewState: "CHANGES_REQUESTED",
          submittedAt: reviewAt,
        },
        {
          repositoryId: repository.id,
          pullRequestNumber: 2,
          headSha: head("2"),
          status: "STALE",
          staleReason: "closed",
        },
        {
          repositoryId: repository.id,
          pullRequestNumber: 3,
          headSha: head("3"),
          status: "MERGED",
          reviewState: "CHANGES_REQUESTED",
          submittedAt: reviewAt,
        },
        {
          repositoryId: repository.id,
          pullRequestNumber: 4,
          headSha: head("4"),
          status: "STALE",
          staleReason: "merged_with_fix",
        },
        {
          repositoryId: repository.id,
          pullRequestNumber: 5,
          headSha: head("5"),
          status: "STALE",
          staleReason: "merged",
        },
        {
          repositoryId: repository.id,
          pullRequestNumber: 6,
          headSha: head("6"),
          status: "STALE",
          staleReason: "merged",
        },
        {
          repositoryId: repository.id,
          pullRequestNumber: 7,
          headSha: head("7"),
          status: "MERGED",
          reviewState: "CHANGES_REQUESTED",
          submittedAt: reviewAt,
        },
        // A later COMMENT by the account does not clear its requested changes on GitHub.
        {
          repositoryId: repository.id,
          pullRequestNumber: 9,
          headSha: head("9"),
          status: "MERGED",
          reviewState: "CHANGES_REQUESTED",
          submittedAt: reviewAt,
        },
      ]),
    );
    expect(observations?.some((observation) => observation.pullRequestNumber === 8)).toBeFalse();

    for (const observation of observations ?? []) repositories.recordCompletedReviewSnapshot(observation);
    expect(repositories.dashboardStatus().completedReviews).toEqual(
      expect.arrayContaining([
        {
          repositoryId: repository.id,
          pullRequestNumber: 1,
          pullRequestUrl: "https://github.com/acme/widget/pull/1",
          headSha: head("1"),
          reviewState: "CHANGES_REQUESTED",
          submittedAt: reviewAt,
        },
        {
          repositoryId: repository.id,
          pullRequestNumber: 3,
          pullRequestUrl: "https://github.com/acme/widget/pull/3",
          headSha: head("3"),
          reviewState: "CHANGES_REQUESTED",
          submittedAt: reviewAt,
          tag: "MERGED WITHOUT FIX",
        },
      ]),
    );
    expect(repositories.dashboardStatus().completedReviews?.some((item) => item.pullRequestNumber === 4)).toBeFalse();
  } finally {
    database.close();
  }
});

test("consumed exact-head request remains RESOLVED without a newer request", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const pullRequests = new Map<number, PullRequestData>([[11, pullRequest(11, "OPEN", head("1"))]]);
    const reviews = new Map<number, readonly PullRequestReview[]>([[11, [review("APPROVED", head("1"))]]]);
    const runtime = await createProductionControlRuntime({
      config,
      repositories,
      environment: {
        PARANG_GITHUB_USER_TOKEN: "test-token",
        PARANG_WORKSPACE_ROOT: "/tmp/parang-discovery-consumed-test",
      },
      seams: {
        gateway: gatewayFor(pullRequests, reviews, new Map(), new Map([[11, undefined]])),
        runReviewSession: async () => {
          throw new Error("discovery test must not launch review sessions");
        },
      },
    });
    await expect(runtime.discoverCompletedReviews?.(repository)).resolves.toEqual(
      expect.arrayContaining([
        {
          repositoryId: repository.id,
          pullRequestNumber: 11,
          headSha: head("1"),
          status: "RESOLVED",
          reviewState: "APPROVED",
          submittedAt: reviewAt,
        },
      ]),
    );
  } finally {
    database.close();
  }
});

test("terminal dashboard discovery seeding does not admit queued work or alter queue depth", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const queued = repositories.recordCiAndEnqueue(repository.id, 12, head("2"), "PASSED", undefined, {
      baseSha: head("b"),
      reviewConfigId: repository.reviewConfigId,
    });
    expect(queued?.state).toBe("QUEUED");
    expect(repositories.queuedReviewDepth()).toBe(1);
    expect(repositories.listTerminalReviewCandidates(repository.id)).toEqual([]);
    expect(repositories.queuedReviewDepth()).toBe(1);
  } finally {
    database.close();
  }
});

test("a reopened PR is eligible for terminal discovery after an older closed observation", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const oldHead = head("2");
    const newHead = head("3");
    const queued = repositories.recordCiAndEnqueue(repository.id, 12, oldHead, "PASSED", undefined, {
      baseSha: head("b"),
      reviewConfigId: repository.reviewConfigId,
    });
    if (!queued) throw new Error("expected a queued review job");
    expect(repositories.cancelDashboardJob(queued.id, "cancelled_by_dashboard").outcome).toBe("cancelled");
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 12,
      headSha: oldHead,
      status: "STALE",
      staleReason: "closed",
    });
    expect(repositories.listTerminalReviewCandidates(repository.id)).toEqual([]);

    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 12,
      headSha: newHead,
      status: "STALE",
      staleReason: "new_request",
    });
    expect(repositories.listTerminalReviewCandidates(repository.id)).toContainEqual({
      repositoryId: repository.id,
      pullRequestNumber: 12,
      headSha: oldHead,
    });
  } finally {
    database.close();
  }
});

test("terminal completed reviews leave revalidation while new open evidence remains visible", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const mergedHead = head("3");
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 30,
      headSha: mergedHead,
      status: "MERGED",
      reviewState: "CHANGES_REQUESTED",
      submittedAt: reviewAt,
    });
    expect(repositories.dismissMergedCompletedReview(repository.id, 30, mergedHead)).toBe("dismissed");
    expect(repositories.listOpenCompletedReviewSnapshots()).toEqual([]);
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 30,
      headSha: head("4"),
      status: "STALE",
      staleReason: "closed",
    });
    expect(repositories.listOpenCompletedReviewSnapshots()).toEqual([]);
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 30,
      headSha: head("5"),
      status: "RESOLVED",
      reviewState: "APPROVED",
      submittedAt: "2026-08-21T00:01:00.000Z",
    });
    expect(repositories.listOpenCompletedReviewSnapshots()).toMatchObject([
      { pullRequestNumber: 30, status: "RESOLVED", headSha: head("5") },
    ]);
    expect(repositories.dashboardStatus().completedReviews).toMatchObject([
      { pullRequestNumber: 30, headSha: head("5") },
    ]);
  } finally {
    database.close();
  }
});

test("retained completed reviews are revalidated before the open-PR discovery cap", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const closedNumber = 4946;
    const closedHead = head("f");
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: closedNumber,
      headSha: closedHead,
      status: "RESOLVED",
      reviewState: "APPROVED",
      submittedAt: reviewAt,
    });
    const pullRequests = new Map<number, PullRequestData>();
    for (let number = 1; number <= 100; number += 1) pullRequests.set(number, pullRequest(number, "OPEN"));
    pullRequests.set(closedNumber, pullRequest(closedNumber, "CLOSED", closedHead));
    const runtime = await createProductionControlRuntime({
      config,
      repositories,
      environment: {
        PARANG_GITHUB_USER_TOKEN: "test-token",
        PARANG_WORKSPACE_ROOT: "/tmp/parang-discovery-priority-test",
      },
      seams: {
        gateway: gatewayFor(pullRequests, new Map()),
        runReviewSession: async () => {
          throw new Error("discovery test must not launch review sessions");
        },
      },
    });

    await expect(runtime.discoverCompletedReviews?.(repository)).resolves.toEqual(
      expect.arrayContaining([
        {
          repositoryId: repository.id,
          pullRequestNumber: closedNumber,
          headSha: closedHead,
          status: "STALE",
          staleReason: "closed",
        },
      ]),
    );
  } finally {
    database.close();
  }
}, 15_000);
