import { expect, test } from "bun:test";
import { controllerPolicyDigestV1 } from "../contracts/review-controller-v1/contract.js";
import { DEFAULT_GJC_PRESET } from "../src/config/gjc-preset.js";
import { createGhGateway } from "../src/github-user/gh-gateway.js";
import { ControlPlaneMetrics, PrometheusMetrics } from "../src/observability/metrics.js";
import {
  createProductionRuntime,
  resolveReviewRequestAuthority,
  reviewRequestEpochsConverge,
} from "../src/runtime/production.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { ParangDatabase } from "../src/storage/database.js";
import { makeDescriptionSnapshotKey, Repositories } from "../src/storage/repositories.js";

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

test("native admission rejects durable epoch divergence before materializing a worktree", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const policyDigest = controllerPolicyDigestV1(DEFAULT_GJC_PRESET);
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
    let posts = 0;
    const runtime = await createProductionRuntime({
      config: { providers: { github: {} }, repositories: [repository] },
      repositories,
      modelTransport: { preset: "lunamaxxing", async *stream() {} },
      environment: {
        PARANG_GITHUB_USER_TOKEN: "token",
        PARANG_WORKSPACE_ROOT: "/tmp/parang-authority-test",
        PARANG_BWRAP_PATH: "/usr/bin/bwrap",
        PARANG_GJC_SECCOMP_PROFILE: "/tmp/parang-gjc-seccomp",
        PARANG_GJC_TREE_WORKER: "/tmp/parang-gjc-review-tree-worker",
        PARANG_GJC_AGENT_DIR: "/tmp/parang-gjc-agent",
      },
      seams: {
        createWorktree: async () => {
          worktrees += 1;
          throw new Error("worktree must not be created");
        },
      } as never,
      runner: async ({ args }) => {
        if (args.includes("POST")) posts += 1;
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
            state: "OPEN",
            isDraft: false,
            mergeable: "MERGEABLE",
          }),
          stderr: "",
        };
      },
    });
    expect(await runtime.isReviewRequested!(repository, 7, head)).toEqual({
      requested: true,
      requestEpoch: staleEpoch,
    });
    const { requestEpoch: _sealedEpoch, ...legacyBase } = claimed!;
    const legacy = { ...legacyBase, id: "legacy-authority-probe", observedDescriptionDigest: "0".repeat(64) };
    const legacyResult = await runtime.executeReview(legacy);
    expect(legacyResult.completion?.code).not.toBe("request_not_active");
    expect(legacyResult).toMatchObject({ completion: { code: "native_tree_runtime_failure" } });
    expect(await runtime.executeReview(claimed!)).toMatchObject({
      completion: { code: "request_not_active", phase: "controller" },
    });
    expect(worktrees).toBe(0);
    await runtime.publishCiFailure!({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: head,
      status: "FAILED",
      running: false,
      baseSha,
      reviewConfigId: repository.reviewConfigId,
      reviewRequestAt: staleEpoch,
      ciFingerprint: "f".repeat(64),
      snapshotKey: makeDescriptionSnapshotKey({
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha: head,
        baseSha,
        observedDescriptionDigest: description.observedDescriptionDigest,
      }),
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      intentProjection: description.projection,
      failedChecks: [{ name: "ci", state: "FAILURE", bucket: "fail", link: "" }],
    });
    expect(posts).toBe(0);
    expect(
      database.sqlite
        .query<{ state: string }, []>("SELECT state FROM review_publication_intents ORDER BY created_at DESC LIMIT 1")
        .get(),
    ).toBeNull();
  } finally {
    database.close();
  }
});
