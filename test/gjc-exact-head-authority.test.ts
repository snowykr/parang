import { expect, test } from "bun:test";
import { createGhGateway } from "../src/github-user/gh-gateway.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { ControlPlaneMetrics, PrometheusMetrics } from "../src/observability/metrics.js";
import { gjcReviewPolicyDigest } from "../src/runtime/gjc-review-session.js";
import { createProductionReviewWorkerRuntime, resolveReviewRequestAuthority } from "../src/runtime/production.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import { ciProof } from "./fixtures/ci-rollup.js";
import { markLocalReady } from "./fixtures/compute-environment.js";

const head = "a".repeat(40);
const otherHead = "b".repeat(40);
const requestAt = "2026-08-24T22:00:00Z";
const assigned = [{ number: 7, headSha: head, baseSha: "c".repeat(40), requestedReviewers: ["snowykr"] }];
const requests = [{ login: "snowykr", requestedAt: requestAt }];
const review = (id: number, state: string, commitId: string, submittedAt: string) => ({
  id,
  state,
  commitId,
  login: "snowykr",
  submittedAt,
});
const resolve = (reviews: ReturnType<typeof review>[], requestEvents = requests) =>
  resolveReviewRequestAuthority({
    repositoryIdentity: "acme/widget",
    viewerLogin: "snowykr",
    pullRequestNumber: 7,
    headSha: head,
    requestedPullRequests: assigned,
    requests: requestEvents,
    reviews,
  });

test("exact-head authority ignores old-head reviews and handles H-G-H history by review id", () => {
  expect(resolve([review(1, "APPROVED", otherHead, "2026-08-24T23:00:00Z")])).toEqual({
    kind: "requested",
    requestEpoch: requestAt,
    reason: "no_current_head_review",
  });
  expect(
    resolve([
      review(1, "APPROVED", head, "2026-08-24T21:00:00Z"),
      review(2, "CHANGES_REQUESTED", otherHead, "2026-08-24T23:00:00Z"),
      review(3, "DISMISSED", head, "2026-08-24T20:00:00Z"),
    ]),
  ).toEqual({ kind: "requested", requestEpoch: requestAt, reason: "current_head_review_dismissed" });
});

test("latest exact-head review state does not consume a request by timestamp", () => {
  expect(
    resolve([
      review(1, "DISMISSED", head, "2026-08-24T23:00:00Z"),
      review(2, "APPROVED", head, "2026-08-24T22:30:00Z"),
    ]),
  ).toEqual({ kind: "requested", requestEpoch: requestAt, reason: "current_head_review_unmatched" });
  expect(
    resolve([
      review(10, "DISMISSED", head, "2026-08-24T23:00:00Z"),
      review(11, "CHANGES_REQUESTED", head, "2026-08-24T21:30:00Z"),
    ]),
  ).toEqual({ kind: "requested", requestEpoch: requestAt, reason: "current_head_review_unmatched" });
});

test("a remote advanced-head review never consumes the admitted old-head authority", () => {
  const reviews = [review(91, "APPROVED", otherHead, "2026-08-24T23:00:00Z")];
  expect(
    resolveReviewRequestAuthority({
      repositoryIdentity: "acme/widget",
      viewerLogin: "snowykr",
      pullRequestNumber: 7,
      headSha: otherHead,
      requestedPullRequests: [{ ...assigned[0]!, headSha: otherHead }],
      requests,
      reviews,
    }),
  ).toEqual({ kind: "requested", requestEpoch: requestAt, reason: "current_head_review_unmatched" });
  // Native session completion is host-owned and exact-head. A remote review
  // on another head is not evidence that the admitted old-head job completed.
  expect(resolve(reviews)).toEqual({ kind: "requested", requestEpoch: requestAt, reason: "no_current_head_review" });
});

test("review timestamps do not consume requests and malformed request epochs fail closed", () => {
  expect(resolve([review(1, "APPROVED", head, requestAt)])).toEqual({
    kind: "requested",
    requestEpoch: requestAt,
    reason: "current_head_review_unmatched",
  });
  expect(resolve([review(1, "DISMISSED", head, "invalid")])).toEqual({
    kind: "requested",
    requestEpoch: requestAt,
    reason: "current_head_review_dismissed",
  });
  expect(resolve([], [{ login: "snowykr", requestedAt: "invalid" }])).toEqual({
    kind: "not_requested",
    reason: "invalid_timestamp",
  });
});

test("R1 submitted after R2 cannot consume the exact same-head R2 request", () => {
  const requestR2 = new Date(Date.parse(requestAt) + 1_000).toISOString();
  const reviewR1 = new Date(Date.parse(requestR2) + 1_000).toISOString();
  expect(
    resolve(
      [review(1, "APPROVED", head, reviewR1)],
      [
        { login: "snowykr", requestedAt: requestAt },
        { login: "snowykr", requestedAt: requestR2 },
      ],
    ),
  ).toEqual({ kind: "requested", requestEpoch: requestR2, reason: "current_head_review_unmatched" });
});

test("epoch mismatch telemetry uses a bounded outcome", () => {
  const registry = new PrometheusMetrics();
  new ControlPlaneMetrics(registry).reviewRequestAuthority("epoch_mismatch");
  expect(registry.render()).toContain('parang_review_request_authority_total{outcome="epoch_mismatch"} 1');
});

test("GitHub authority history fails closed above its supported bound", async () => {
  const reviews = Array.from({ length: 1_001 }, (_, id) => ({
    id: id + 1,
    state: "APPROVED",
    commit_id: head,
    submitted_at: requestAt,
    user: { login: "snowykr" },
  }));
  const gateway = createGhGateway({ kind: "github_user", token: "token" }, async () => ({
    exitCode: 0,
    stdout: JSON.stringify([reviews]),
    stderr: "",
  }));
  await expect(gateway.getPullRequestReviews!({ owner: "acme", repo: "widget", number: 7 })).rejects.toThrow(
    "review history exceeds the supported limit",
  );
});

test("review admission preserves the effective-review guard despite epoch divergence", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const policyDigest = gjcReviewPolicyDigest();
    const repository = {
      id: "repo",
      provider: "github" as const,
      externalId: "acme/widget",
      owner: "acme",
      name: "widget",
      defaultBranch: "main",
      enabled: true,
      reviewConfigId: "c".repeat(64),
      policyDigest,
      requirePassedCi: true,
    };
    const baseSha = "c".repeat(40);
    const staleEpoch = "2026-08-24T22:00:00Z";
    const durableEpoch = "2026-08-24T23:00:00Z";
    const description = createDescriptionObservationV1({ title: "Fixture", body: "Body" });
    repositories.upsertRepository({ ...repository, githubHost: "github.com" });
    repositories.insertOrGetReviewDescriptionSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: head,
      baseSha,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      projection: description.projection,
    });
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: head,
      requestAuthority: "assignment",
      requestedAt: staleEpoch,
      requestEpoch: staleEpoch,
      source: "poll",
    });
    const queued = repositories.recordCiAndEnqueue(repository.id, 7, head, "PASSED", undefined, {
      baseSha,
      reviewConfigId: repository.reviewConfigId,
      policyDigest,
      requestEpoch: staleEpoch,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      ...ciProof("SUCCESS", "SATISFIED"),
    });
    expect(queued).not.toBeNull();
    markLocalReady(repositories);
    const claimed = repositories.claimNextReviewJob();
    expect(claimed).not.toBeNull();
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: head,
      requestAuthority: "assignment",
      requestedAt: durableEpoch,
      requestEpoch: durableEpoch,
      source: "poll",
    });
    let worktrees = 0;
    let requestEvents = [
      { event: "review_requested", created_at: staleEpoch, requested_reviewer: { login: "snowykr" } },
    ];
    let remoteReviews: {
      readonly id: number;
      readonly state: string;
      readonly commit_id: string;
      readonly submitted_at: string;
      readonly user: { readonly login: string };
    }[] = [];
    const runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} } },
      repositories,
      environment: {
        PARANG_GITHUB_USER_TOKEN: "token",
        PARANG_WORKSPACE_ROOT: "/tmp/parang-authority-test",
        PARANG_GJC_AGENT_DIR: "/tmp/parang-gjc-agent",
      },
      seams: {
        createWorktree: async () => {
          worktrees += 1;
          throw new Error("worktree must not be created");
        },
      } as never,
      runner: async ({ args }) => {
        const target = args[1] ?? "";
        if (target === "user")
          return { exitCode: 0, stdout: JSON.stringify({ id: 123, login: "snowykr" }), stderr: "" };
        if (target.includes("pulls?state=open"))
          return {
            exitCode: 0,
            stdout: JSON.stringify([
              {
                number: 7,
                head: { sha: head },
                base: { sha: baseSha },
                requested_reviewers: [{ login: "snowykr" }],
                requested_teams: [],
              },
            ]),
            stderr: "",
          };
        if (target.includes("/reviews?")) return { exitCode: 0, stdout: JSON.stringify([remoteReviews]), stderr: "" };
        if (target.includes("/timeline?"))
          return {
            exitCode: 0,
            stdout: JSON.stringify([requestEvents]),
            stderr: "",
          };
        if (target === "graphql")
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              data: {
                repository: {
                  pullRequest: {
                    headRefOid: head,
                    baseRefOid: baseSha,
                    commits: {
                      nodes: [
                        {
                          commit: {
                            id: "head-commit",
                            oid: head,
                            statusCheckRollup: {
                              state: "SUCCESS",
                              contexts: {
                                pageInfo: { hasNextPage: false, endCursor: null },
                                nodes: [
                                  {
                                    __typename: "CheckRun",
                                    id: "check-run-1",
                                    databaseId: 1,
                                    name: "ci",
                                    status: "COMPLETED",
                                    conclusion: "SUCCESS",
                                    startedAt: "2026-08-24T22:00:00Z",
                                    completedAt: "2026-08-24T22:01:00Z",
                                    detailsUrl: "https://github.com/acme/widget/actions/runs/1",
                                    checkSuite: {
                                      app: { id: "app-id" },
                                      workflowRun: {
                                        event: "pull_request",
                                        workflow: { id: "workflow-ci", name: "CI" },
                                      },
                                    },
                                  },
                                ],
                              },
                            },
                          },
                        },
                      ],
                    },
                  },
                },
              },
            }),
            stderr: "",
          };
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            number: 7,
            headRefOid: head,
            baseRefOid: baseSha,
            baseRefName: "main",
            title: "Fixture",
            body: "Body",
            author: { login: "contributor" },
            reviewRequests: [{ __typename: "User", login: "snowykr" }],
            state: "OPEN",
            isDraft: false,
            mergeable: "MERGEABLE",
          }),
          stderr: "",
        };
      },
    });

    // A job without a request epoch is not refused by the request guard: it reaches the analysis.
    const { requestEpoch: _sealedEpoch, ...legacyBase } = claimed!;
    const legacy = { ...legacyBase, id: "legacy-authority-probe" };
    await expect(runtime.executeReview(legacy)).rejects.toThrow("worktree must not be created");
    expect(worktrees).toBe(1);
    const r1SubmittedAt = new Date(Date.parse(durableEpoch) + 1_000).toISOString();
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: head,
      requestEpoch: staleEpoch,
      status: "RESOLVED",
      reviewState: "APPROVED",
      submittedAt: r1SubmittedAt,
    });
    expect(repositories.hasEffectiveFormalReview(repository.id, 7, head, staleEpoch)).toBeTrue();
    expect(repositories.hasEffectiveFormalReview(repository.id, 7, head, durableEpoch)).toBeFalse();
    expect(await runtime.executeReview(claimed!)).toMatchObject({
      completion: { code: "request_not_active", phase: "controller" },
    });
    repositories.cancelReviewJobById(claimed!.id, "request_not_active");
    const r2Queued = repositories.recordCiAndEnqueue(repository.id, 7, head, "PASSED", undefined, {
      baseSha,
      reviewConfigId: repository.reviewConfigId,
      policyDigest,
      requestEpoch: durableEpoch,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      ...ciProof("SUCCESS", "SATISFIED"),
    });
    expect(r2Queued).not.toBeNull();
    const r2Claimed = repositories.claimNextReviewJob();
    expect(r2Claimed?.requestEpoch).toBe(durableEpoch);
    requestEvents = [
      { event: "review_requested", created_at: staleEpoch, requested_reviewer: { login: "snowykr" } },
      { event: "review_requested", created_at: durableEpoch, requested_reviewer: { login: "snowykr" } },
    ];
    remoteReviews = [
      {
        id: 1,
        state: "APPROVED",
        commit_id: head,
        submitted_at: r1SubmittedAt,
        user: { login: "snowykr" },
      },
    ];
    // R1 answered the stale request only: R2 is not refused and reaches the analysis.
    await expect(runtime.executeReview(r2Claimed!)).rejects.toThrow("worktree must not be created");
    expect(worktrees).toBe(2);
  } finally {
    database.close();
  }
});
