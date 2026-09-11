import { expect, test } from "bun:test";
import { policyReviewConfigId } from "../src/cli/policy-identity.js";
import { createGhGateway } from "../src/github-user/gh-gateway.js";
import { ControlPlaneMetrics, PrometheusMetrics } from "../src/observability/metrics.js";
import {
  createProductionReviewWorkerRuntime,
  resolveReviewRequestAuthority,
  reviewRequestEpochsConverge,
} from "../src/runtime/production.js";
import { gjcReviewPolicyDigest } from "../src/runtime/gjc-review-session.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";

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

test("latest exact-head review id wins over state and timestamp ordering", () => {
  expect(
    resolve([
      review(1, "DISMISSED", head, "2026-08-24T23:00:00Z"),
      review(2, "APPROVED", head, "2026-08-24T22:30:00Z"),
    ]),
  ).toEqual({ kind: "not_requested", reason: "current_head_review_effective" });
  expect(
    resolve([
      review(10, "DISMISSED", head, "2026-08-24T23:00:00Z"),
      review(11, "CHANGES_REQUESTED", head, "2026-08-24T21:30:00Z"),
    ]),
  ).toEqual({ kind: "requested", requestEpoch: requestAt, reason: "requested_after_current_head_review" });
});

test("an advanced-head publication consumes authority only on its published current head", () => {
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
  ).toEqual({ kind: "not_requested", reason: "current_head_review_effective" });
  // Session completion reconciles the old claimed job; global authority must
  // not infer that an arbitrary different-head review answered that old head.
  expect(resolve(reviews)).toEqual({ kind: "requested", requestEpoch: requestAt, reason: "no_current_head_review" });
});

test("same-time request is not newer and malformed selected reviews fail closed", () => {
  expect(resolve([review(1, "APPROVED", head, requestAt)])).toEqual({
    kind: "not_requested",
    reason: "current_head_review_effective",
  });
  expect(resolve([review(1, "DISMISSED", head, "invalid")])).toEqual({
    kind: "not_requested",
    reason: "invalid_timestamp",
  });
  expect(resolve([], [{ login: "snowykr", requestedAt: "invalid" }])).toEqual({
    kind: "not_requested",
    reason: "invalid_timestamp",
  });
});

test("sealed epoch convergence rejects live-ahead, durable-ahead, and missing durable authority", () => {
  expect(reviewRequestEpochsConverge("T1", "T1", "T1")).toBeTrue();
  expect(reviewRequestEpochsConverge("T3", "T1", "T1")).toBeFalse();
  expect(reviewRequestEpochsConverge("T1", "T3", "T1")).toBeFalse();
  expect(reviewRequestEpochsConverge("T1", undefined, "T1")).toBeFalse();
  expect(reviewRequestEpochsConverge("T3", undefined, undefined)).toBeTrue();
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

test("review admission rejects durable epoch divergence before creating a worktree", async () => {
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
    repository.reviewConfigId = policyReviewConfigId(repository, { github: {} });
    const staleEpoch = "2026-08-24T22:00:00Z";
    const durableEpoch = "2026-08-24T23:00:00Z";
    const description = createDescriptionObservationV1({ title: "Fixture", body: "Body" });
    repositories.upsertRepository(repository);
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
    });
    expect(queued).not.toBeNull();
    const claimed = repositories.claimNextReviewJob();
    expect(claimed).not.toBeNull();
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: head,
      requestedAt: durableEpoch,
      requestEpoch: durableEpoch,
      source: "poll",
    });
    let worktrees = 0;
    const runtime = await createProductionReviewWorkerRuntime({
      config: { providers: { github: {} }, repositories: [repository] },
      verifiedRuntimeDigest: "d".repeat(64),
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
      },
      runner: async ({ args }) => {
        const target = args[1] ?? "";
        if (target === "user") return { exitCode: 0, stdout: JSON.stringify({ login: "snowykr" }), stderr: "" };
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
        if (target.includes("/reviews?")) return { exitCode: 0, stdout: "[[]]", stderr: "" };
        if (target.includes("/timeline?"))
          return {
            exitCode: 0,
            stdout: JSON.stringify([
              [{ event: "review_requested", created_at: staleEpoch, requested_reviewer: { login: "snowykr" } }],
            ]),
            stderr: "",
          };
        if (target.includes("/check-runs"))
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              total_count: 1,
              check_runs: [
                {
                  id: 1,
                  name: "ci",
                  started_at: "2026-08-24T22:00:00Z",
                  status: "completed",
                  conclusion: "success",
                  details_url: "https://github.com/acme/widget/actions/runs/1",
                  html_url: "https://github.com/acme/widget/actions/runs/1",
                  app: null,
                },
              ],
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

    const { requestEpoch: _sealedEpoch, ...legacyBase } = claimed!;
    const legacy = { ...legacyBase, id: "legacy-authority-probe", observedDescriptionDigest: "0".repeat(64) };
    const legacyResult = await runtime.executeReview(legacy);
    expect(legacyResult.completion?.code).not.toBe("request_not_active");
    expect(legacyResult).toMatchObject({ completion: { code: "quality_runtime_failed" } });
    expect(await runtime.executeReview(claimed!)).toMatchObject({
      completion: { kind: "runtime_failure", code: "quality_runtime_failed", phase: "controller", retry: "none" },
    });
    expect(worktrees).toBe(0);
  } finally {
    database.close();
  }
});
