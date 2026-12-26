import { expect, test } from "bun:test";
import { canonicalizeJson, sha256Hex } from "../src/contracts/canonical.js";
import type { GhGateway } from "../src/github-user/gh-gateway.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import * as checkoutPolicyPublisher from "../src/github-user/publisher.js";
import { PublicationFailure, publishVerdict, reconcilePublishedVerdict } from "../src/github-user/publisher.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import {
  makeAutoSelfReviewEpoch,
  makeDescriptionSnapshotKey,
  publicationActionKeyV2,
  publicationBodyDigestV2,
  publicationMarkerV2,
} from "../src/storage/repository-types.js";
import { processCiObservation } from "../src/workers/ci-gate.js";
import { publishReview } from "../src/workers/publication.js";
import { ciProof } from "./fixtures/ci-rollup.js";
import { markLocalReady } from "./fixtures/compute-environment.js";

const headSha = "a".repeat(40);
const baseSha = "b".repeat(40);
const policyDigest = "c".repeat(64);
const reviewConfigId = "d".repeat(64);
const requestEpoch = "2026-08-29T00:00:00.000Z";
const repository = {
  id: "repo-1",
  provider: "github" as const,
  externalId: "123",
  owner: "acme",
  name: "widget",
  defaultBranch: "main",
  githubHost: "github.com",
  enabled: true,
  requirePassedCi: true,
  reviewConfigId,
  policyDigest,
};
const pr = { owner: "acme", repo: "widget", number: 7, headSha };
const description = createDescriptionObservationV1({ title: "Publication fence", body: "Exact publication authority" });
const ciFingerprint = sha256Hex(canonicalizeJson({ headSha: headSha.toLowerCase(), status: "PASSED", running: false }));

function descriptionIdentity() {
  return {
    observedDescriptionDigest: description.observedDescriptionDigest,
    projectionDigest: description.projection.projectionDigest,
    snapshotKey: makeDescriptionSnapshotKey({
      repositoryId: repository.id,
      pullRequestNumber: pr.number,
      headSha,
      baseSha,
      observedDescriptionDigest: description.observedDescriptionDigest,
    }),
  };
}

function setupPublicationAuthority(repositories: Repositories, authority: "assignment" | "auto_self" = "assignment") {
  repositories.upsertRepository({ ...repository, autoSelfReview: authority === "auto_self" });
  const epoch =
    authority === "auto_self"
      ? makeAutoSelfReviewEpoch({
          host: "github.com",
          userId: "123",
          repositoryId: repository.id,
          pullRequestNumber: pr.number,
          headSha,
        })
      : requestEpoch;
  const principal = authority === "auto_self" ? { autoSelfReviewUserId: "123", autoSelfReviewHost: "github.com" } : {};
  repositories.upsertReviewRequest({
    requestAuthority: authority,
    repositoryId: repository.id,
    pullRequestNumber: pr.number,
    headSha,
    source: "poll",
    requestedAt: requestEpoch,
    requestEpoch: epoch,
    ...principal,
  });
  repositories.insertOrGetReviewDescriptionSnapshot({
    repositoryId: repository.id,
    pullRequestNumber: pr.number,
    headSha,
    baseSha,
    observedDescriptionDigest: description.observedDescriptionDigest,
    projectionDigest: description.projection.projectionDigest,
    projection: description.projection,
  });
  const queued = repositories.recordCiAndEnqueue(
    repository.id,
    pr.number,
    headSha,
    "PASSED",
    undefined,
    {
      baseSha,
      reviewConfigId,
      policyDigest,
      requestEpoch: epoch,
      ...principal,
      ciFingerprint,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      ...ciProof("SUCCESS", "SATISFIED"),
    },
    false,
    false,
    0,
    ciFingerprint,
    undefined,
    authority,
  );
  if (!queued) throw new Error("expected publication job to be queued");
  markLocalReady(repositories);
  const job = repositories.claimNextReviewJob();
  if (!job?.claimToken || !job.evidenceEpoch || !job.requestEpoch || !job.ciFingerprint)
    throw new Error("expected publication job with exact durable authority");
  return job;
}

function v2Body(job: ReturnType<typeof setupPublicationAuthority>, verdict: "APPROVED" | "CHANGES_REQUESTED") {
  const description = descriptionIdentity();
  return `CI publication body\n${publicationMarkerV2({ channel: "ci_failure", repositoryId: repository.id, pullRequestNumber: pr.number, headSha, baseSha, verdict, evidenceEpoch: job.evidenceEpoch!, requestEpoch: job.requestEpoch!, ciFingerprint: job.ciFingerprint!, reviewConfigId, policyDigest, observedDescriptionDigest: description.observedDescriptionDigest, projectionDigest: description.projectionDigest, descriptionSnapshotKey: description.snapshotKey })}`;
}

function gateway(run: GhGateway["run"]): GhGateway {
  return {
    verifyUser: async () => ({ id: "123", login: "owner" }),
    getPullRequest: async () => ({
      number: pr.number,
      authorLogin: "another-user",
      requestedReviewers: ["owner"],
      headRefOid: headSha,
      baseRefOid: baseSha,
      state: "OPEN",
      isDraft: false,
      mergeable: "MERGEABLE",
    }),
    getPullRequestChecks: async () => [],
    run,
  };
}

function dependencies(
  repositories: Repositories,
  job: ReturnType<typeof setupPublicationAuthority>,
  body: string,
  gatewayInstance: GhGateway,
  target: "formal_review" | "pr_comment" = "formal_review",
) {
  return {
    repositories,
    repositoryId: repository.id,
    gateway: gatewayInstance,
    publisherUserId: "123",
    publisherHost: "github.com",
    isCurrent: async () => true,
    pr,
    baseSha,
    body,
    descriptionIdentity: descriptionIdentity(),
    jobId: job.id,
    jobClaimToken: job.claimToken!,
    evidenceEpoch: job.evidenceEpoch!,
    requestEpoch: job.requestEpoch!,
    ciFingerprint: job.ciFingerprint!,
    reviewConfigId,
    policyDigest,
    channel: "ci_failure" as const,
    verifyMutationTarget: async () => target,
  } as const;
}

test("both publisher targets synchronously fence immediately before exactly one POST", async () => {
  for (const [target, verdict, event] of [
    ["formal_review", "APPROVED", "APPROVE"],
    ["formal_review", "CHANGES_REQUESTED", "REQUEST_CHANGES"],
    ["pr_comment", "APPROVED", "COMMENT"],
    ["pr_comment", "CHANGES_REQUESTED", "COMMENT"],
  ] as const) {
    const events: string[] = [];
    const body = `body\n<!-- parang:publisher-fence:${target} -->`;
    const api = gateway(async (args, stdin) => {
      events.push(args.includes("POST") ? "post" : "read");
      expect(args).toEqual(["api", "repos/acme/widget/pulls/7/reviews", "--method", "POST", "--input", "-"]);
      expect(args.some((argument) => argument.includes(body))).toBeFalse();
      expect(JSON.parse(String(stdin))).toEqual({ event, body, commit_id: headSha });
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          id: 555,
          commit_id: headSha,
          state: target === "pr_comment" ? "COMMENTED" : verdict,
          submitted_at: requestEpoch,
        }),
        stderr: "",
      };
    });
    const published = await publishVerdict(
      api,
      verdict,
      pr,
      body,
      target === "pr_comment",
      async () => {
        events.push("select");
        return target;
      },
      (selected) => {
        events.push(`fence:${selected}`);
      },
    );
    expect(events).toEqual(["select", `fence:${target}`, "post"]);
    expect(published).toEqual({
      verdict,
      body,
      publication: target,
      submittedAt: requestEpoch,
      reviewId: 555,
      reviewHeadSha: headSha,
      reviewState: target === "pr_comment" ? "COMMENTED" : verdict,
    });
  }
});

test("missing or malformed POST submission time remains ambiguous after exactly one mutation", async () => {
  for (const stdout of [
    "{}",
    "not json",
    JSON.stringify({ submitted_at: null }),
    JSON.stringify({ submitted_at: "invalid" }),
  ]) {
    let posts = 0;
    const api = gateway(async () => {
      posts += 1;
      return { exitCode: 0, stdout, stderr: "" };
    });
    await expect(
      publishVerdict(
        api,
        "APPROVED",
        pr,
        "body\n<!-- parang:missing-time -->",
        false,
        async () => "formal_review",
        () => {},
      ),
    ).rejects.toMatchObject({ phase: "post" });
    expect(posts).toBe(1);
  }
});

test("failed fence makes zero POST invocations", async () => {
  let posts = 0;
  const api = gateway(async (args) => {
    if (args.includes("POST")) posts += 1;
    return { exitCode: 0, stdout: "{}", stderr: "" };
  });
  await expect(
    publishVerdict(
      api,
      "APPROVED",
      pr,
      "body\n<!-- parang:fence-failure -->",
      false,
      async () => "formal_review",
      () => {
        throw new Error("CAS lost");
      },
    ),
  ).rejects.toMatchObject({ phase: "preflight" });
  expect(posts).toBe(0);
});

test("both sealed targets reconcile paginated native reviews without posting", async () => {
  for (const [target, state] of [
    ["formal_review", "APPROVED"],
    ["pr_comment", "COMMENTED"],
  ] as const) {
    const endpoints: string[] = [];
    const body = "body\n<!-- parang:sealed-target -->";
    const api = gateway(async (args) => {
      endpoints.push(args[1] ?? "");
      expect(args).toEqual(["api", "repos/acme/widget/pulls/7/reviews", "--method", "GET", "--paginate", "--slurp"]);
      return {
        exitCode: 0,
        stdout: JSON.stringify([
          [],
          [
            {
              id: 555,
              body,
              user: { id: 123, login: "renamed-review-owner" },
              state,
              commit_id: headSha.toUpperCase(),
              submitted_at: requestEpoch,
            },
          ],
        ]),
        stderr: "",
      };
    });
    api.verifyUser = async (expectedLogin) => {
      expect(expectedLogin).toBeUndefined();
      return { id: "123", login: "renamed-authenticated-owner" };
    };
    await expect(reconcilePublishedVerdict(api, target, "APPROVED", pr, body, "123")).resolves.toEqual({
      kind: "MATCH",
      publication: {
        verdict: "APPROVED",
        body,
        publication: target,
        submittedAt: requestEpoch,
        reviewId: 555,
        reviewHeadSha: headSha,
        reviewState: state,
      },
    });
    expect(endpoints).toEqual(["repos/acme/widget/pulls/7/reviews"]);
  }
});

test("reconciliation refuses a different authenticated publisher before reading reviews", async () => {
  let reads = 0;
  const api = gateway(async () => {
    reads += 1;
    return { exitCode: 0, stdout: "[[]]", stderr: "" };
  });
  api.verifyUser = async (expectedLogin) => {
    expect(expectedLogin).toBeUndefined();
    return { id: "124", login: "owner" };
  };
  await expect(
    reconcilePublishedVerdict(api, "formal_review", "APPROVED", pr, "body\n<!-- parang:publisher -->", "123"),
  ).resolves.toMatchObject({ kind: "INCONCLUSIVE" });
  expect(reads).toBe(0);
});

test("reconciliation refuses missing or malformed authenticated IDs before reading reviews", async () => {
  for (const id of [undefined, null, "", "0", "-1", "01", "1.5", 123]) {
    let reads = 0;
    const api = gateway(async () => {
      reads += 1;
      return { exitCode: 0, stdout: "[[]]", stderr: "" };
    });
    api.verifyUser = async () => ({ id, login: "owner" }) as never;
    await expect(
      reconcilePublishedVerdict(api, "formal_review", "APPROVED", pr, "body\n<!-- parang:missing-publisher -->", "123"),
    ).resolves.toMatchObject({ kind: "INCONCLUSIVE" });
    expect(reads).toBe(0);
  }
});

test("adjacent large publisher IDs cannot impersonate each other on either target", async () => {
  for (const [target, state] of [
    ["formal_review", "APPROVED"],
    ["pr_comment", "COMMENTED"],
  ] as const) {
    const body = "body\n<!-- parang:large-publisher -->";
    const review = { id: 555, body, state, commit_id: headSha, submitted_at: requestEpoch };
    for (const actorId of ["9007199254740992", "9007199254740993"]) {
      const api = gateway(async () => ({
        exitCode: 0,
        stdout: `[[${JSON.stringify(review).slice(0, -1)},"user":{"id":${actorId},"login":"owner"}}]]`,
        stderr: "",
      }));
      api.verifyUser = async () => ({ id: "9007199254740993", login: "owner" });
      await expect(
        reconcilePublishedVerdict(api, target, "APPROVED", pr, body, "9007199254740993"),
      ).resolves.toMatchObject({ kind: actorId === "9007199254740993" ? "MATCH" : "NOT_OBSERVED" });
    }
  }
});

test("native review result IDs remain positive safe numbers", async () => {
  const body = "body\n<!-- parang:safe-review-id -->";
  for (const id of [555, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 1, "555", 0, -1, 1.5]) {
    const review = {
      id,
      body,
      user: { id: 123, login: "owner" },
      state: "APPROVED",
      commit_id: headSha,
      submitted_at: requestEpoch,
    };
    const api = gateway(async (args) => ({
      exitCode: 0,
      stdout: JSON.stringify(args.includes("POST") ? review : [[review]]),
      stderr: "",
    }));
    const result = publishVerdict(
      api,
      "APPROVED",
      pr,
      body,
      false,
      async () => "formal_review",
      () => {},
    );
    const observation = reconcilePublishedVerdict(api, "formal_review", "APPROVED", pr, body, "123");
    if (typeof id === "number" && Number.isSafeInteger(id) && id > 0) {
      await expect(result).resolves.toMatchObject({ reviewId: id });
      await expect(observation).resolves.toMatchObject({ kind: "MATCH", publication: { reviewId: id } });
    } else {
      await expect(result).rejects.toMatchObject({ phase: "post" });
      await expect(observation).resolves.toMatchObject({ kind: "INCONCLUSIVE" });
    }
  }
});

test("comment reconciliation requires the exact body, marker, user, head, and COMMENTED state", async () => {
  const body = "Changes requested\n<!-- parang:comment-review -->";
  const review = {
    id: 555,
    body,
    user: { id: 123, login: "owner" },
    state: "COMMENTED",
    commit_id: headSha,
    submitted_at: requestEpoch,
  };
  for (const mismatch of [
    { body: `${body}\nedited` },
    { body: `${body}\n<!-- parang:second-marker -->` },
    { user: { id: 124, login: "owner" } },
    { commit_id: baseSha },
    { state: "APPROVED" },
    { state: "CHANGES_REQUESTED" },
    { state: "DISMISSED" },
    { state: "PENDING", submitted_at: null },
  ]) {
    const api = gateway(async () => ({
      exitCode: 0,
      stdout: JSON.stringify([[{ ...review, ...mismatch }]]),
      stderr: "",
    }));
    await expect(reconcilePublishedVerdict(api, "pr_comment", "CHANGES_REQUESTED", pr, body, "123")).resolves.toEqual({
      kind: "NOT_OBSERVED",
    });
  }
  const api = gateway(async () => ({ exitCode: 0, stdout: JSON.stringify([[review]]), stderr: "" }));
  await expect(reconcilePublishedVerdict(api, "pr_comment", "CHANGES_REQUESTED", pr, body, "123")).resolves.toEqual({
    kind: "MATCH",
    publication: {
      verdict: "CHANGES_REQUESTED",
      body,
      publication: "pr_comment",
      submittedAt: requestEpoch,
      reviewId: 555,
      reviewHeadSha: headSha,
      reviewState: "COMMENTED",
    },
  });
});

test("formal review reconciliation retains verdict and dismissal semantics", async () => {
  const body = "body\n<!-- parang:formal-review -->";
  for (const verdict of ["APPROVED", "CHANGES_REQUESTED"] as const) {
    for (const state of ["APPROVED", "CHANGES_REQUESTED", "DISMISSED", "COMMENTED"]) {
      const review = {
        id: 555,
        body,
        user: { id: 123, login: "owner" },
        state,
        commit_id: headSha,
        submitted_at: requestEpoch,
      };
      const api = gateway(async () => ({ exitCode: 0, stdout: JSON.stringify([[review]]), stderr: "" }));
      await expect(reconcilePublishedVerdict(api, "formal_review", verdict, pr, body, "123")).resolves.toMatchObject({
        kind: state === verdict || state === "DISMISSED" ? "MATCH" : "NOT_OBSERVED",
      });
    }
  }
});

test("unknown actors are never the publisher: they neither block absence nor mask exact published matches", async () => {
  const body = "body\n<!-- parang:nullable-review -->";
  for (const [target, state] of [
    ["formal_review", "APPROVED"],
    ["pr_comment", "COMMENTED"],
  ] as const) {
    const review = {
      id: 555,
      body,
      user: { id: 123, login: "owner" },
      state,
      commit_id: headSha,
      submitted_at: requestEpoch,
    };
    for (const nonmatch of [
      { ...review, user: null },
      ...[
        undefined,
        false,
        "owner",
        [],
        {},
        { login: null },
        { login: 1 },
        { login: "" },
        { login: "owner" },
        ...[null, false, "123", 0, -1, 1.5, {}, []].map((id) => ({ id, login: "owner" })),
      ].map((user) => ({
        ...review,
        user,
      })),
      { ...review, state: "PENDING", submitted_at: null },
      { ...review, state: "PENDING", submitted_at: undefined },
      { ...review, state: "PENDING", user: null, commit_id: null, submitted_at: undefined },
    ]) {
      for (const pages of [
        [[nonmatch]],
        [[nonmatch, review]],
        [[review, nonmatch]],
        [[nonmatch], [review]],
        [[review], [nonmatch]],
      ]) {
        const api = gateway(async () => ({ exitCode: 0, stdout: JSON.stringify(pages), stderr: "" }));
        await expect(reconcilePublishedVerdict(api, target, "APPROVED", pr, body, "123")).resolves.toMatchObject(
          pages.some((page) => page.some((record) => record === review))
            ? {
                kind: "MATCH",
                publication: {
                  verdict: "APPROVED",
                  body,
                  publication: target,
                  submittedAt: requestEpoch,
                  reviewId: 555,
                  reviewHeadSha: headSha,
                  reviewState: state,
                },
              }
            : { kind: "NOT_OBSERVED" },
        );
      }
    }
  }
});

test("malformed timestamps fail closed even alongside an exact published match", async () => {
  const body = "body\n<!-- parang:malformed-published-review -->";
  for (const [target, state] of [
    ["formal_review", "APPROVED"],
    ["pr_comment", "COMMENTED"],
  ] as const) {
    const review = {
      id: 555,
      body,
      user: { id: 123, login: "owner" },
      state,
      commit_id: headSha,
      submitted_at: requestEpoch,
    };
    for (const malformed of [
      ...[undefined, null, false, 1, {}, [], "invalid"].map((submitted_at) => ({ ...review, submitted_at })),
      ...[false, 1, {}, [], "invalid"].map((submitted_at) => ({ ...review, state: "PENDING", submitted_at })),
      { ...review, user: null, submitted_at: "invalid" },
    ]) {
      for (const pages of [
        [[malformed, review]],
        [[review, malformed]],
        [[malformed], [review]],
        [[review], [malformed]],
      ]) {
        const api = gateway(async () => ({ exitCode: 0, stdout: JSON.stringify(pages), stderr: "" }));
        await expect(reconcilePublishedVerdict(api, target, "APPROVED", pr, body, "123")).resolves.toMatchObject({
          kind: "INCONCLUSIVE",
          error: { phase: "preflight" },
        });
      }
    }
  }
});

test("unreadable native review pages or records never establish absence", async () => {
  const body = "body\n<!-- parang:malformed-review -->";
  const review = {
    body,
    user: { id: 123, login: "owner" },
    state: "COMMENTED",
    commit_id: headSha,
    submitted_at: requestEpoch,
  };
  for (const target of ["formal_review", "pr_comment"] as const) {
    for (const payload of [
      "not json",
      "null",
      "{}",
      "[]",
      JSON.stringify([review]),
      JSON.stringify([[], {}]),
      JSON.stringify([[review], [null]]),
      JSON.stringify([[review], {}]),
      ...[
        null,
        [],
        {},
        { ...review, body: undefined },
        { ...review, state: undefined },
        { ...review, commit_id: undefined },
        { ...review, commit_id: "not-a-sha" },
        { ...review, submitted_at: null },
        { ...review, submitted_at: "invalid" },
      ].map((record) => JSON.stringify([[], [record]])),
    ]) {
      const api = gateway(async () => ({ exitCode: 0, stdout: payload, stderr: "" }));
      await expect(reconcilePublishedVerdict(api, target, "APPROVED", pr, body, "123")).resolves.toMatchObject({
        kind: "INCONCLUSIVE",
        error: { phase: "preflight" },
      });
    }
    const empty = gateway(async () => ({ exitCode: 0, stdout: "[[]]", stderr: "" }));
    await expect(reconcilePublishedVerdict(empty, target, "APPROVED", pr, body, "123")).resolves.toEqual({
      kind: "NOT_OBSERVED",
    });
  }
});

test("invalid, stale, unauthorized, and rejected fences never POST for either mode", async () => {
  for (const target of ["formal_review", "pr_comment"] as const) {
    for (const failure of ["invalid", "stale", "unauthorized", "fence"] as const) {
      if (failure === "unauthorized" && target === "formal_review") continue;
      const events: string[] = [];
      const api = gateway(async () => {
        events.push("post");
        return { exitCode: 0, stdout: "{}", stderr: "" };
      });
      await expect(
        publishVerdict(
          api,
          "APPROVED",
          pr,
          "body\n<!-- parang:preflight -->",
          failure !== "unauthorized",
          async () => {
            events.push("select");
            if (failure === "stale") throw new Error("head changed");
            return failure === "invalid" ? ("invalid" as never) : target;
          },
          () => {
            events.push("fence");
            throw new Error("fence rejected");
          },
        ),
      ).rejects.toMatchObject({ phase: "preflight" });
      expect(events).toEqual(failure === "fence" ? ["select", "fence"] : ["select"]);
    }
  }
});

test("both native review modes classify uncertain POST failures without fallback", async () => {
  for (const target of ["formal_review", "pr_comment"] as const) {
    for (const error of [new Error("connection lost"), new DOMException("cancelled", "AbortError")]) {
      const events: string[] = [];
      const api = gateway(async (args) => {
        expect(args[1]).toBe("repos/acme/widget/pulls/7/reviews");
        events.push("post");
        throw error;
      });
      const result = publishVerdict(
        api,
        "CHANGES_REQUESTED",
        pr,
        "body\n<!-- parang:uncertain -->",
        true,
        async () => target,
        () => {
          events.push("fence");
        },
      );
      if (error.name === "AbortError") await expect(result).rejects.toBe(error);
      else await expect(result).rejects.toMatchObject({ phase: "post", cause: error });
      expect(events).toEqual(["fence", "post"]);
    }
  }
});

test("incomplete sealed-target reads remain inconclusive", async () => {
  const api = gateway(async () => {
    throw new Error("visibility lag");
  });
  await expect(
    reconcilePublishedVerdict(api, "pr_comment", "APPROVED", pr, "body\n<!-- parang:lag -->", "123"),
  ).resolves.toMatchObject({ kind: "INCONCLUSIVE" });
});

test("invalid sealed reconciliation targets fail closed before GitHub reads", async () => {
  let reads = 0;
  const api = gateway(async () => {
    reads += 1;
    return { exitCode: 0, stdout: "[]", stderr: "" };
  });
  await expect(
    reconcilePublishedVerdict(api, "invalid" as never, "APPROVED", pr, "body\n<!-- parang:invalid-target -->", "123"),
  ).resolves.toMatchObject({ kind: "INCONCLUSIVE", error: { phase: "preflight" } });
  expect(reads).toBe(0);
});

test("failed currentness makes zero POST invocations", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const job = setupPublicationAuthority(repositories);
    let posts = 0;
    const api = gateway(async (args) => {
      if (args.includes("POST")) posts += 1;
      return { exitCode: 0, stdout: "{}", stderr: "" };
    });
    const work = { ...dependencies(repositories, job, v2Body(job, "APPROVED"), api), isCurrent: async () => false };
    await expect(publishReview("APPROVED", work)).resolves.toMatchObject({ kind: "stale", code: "request_not_active" });
    expect(posts).toBe(0);
  } finally {
    database.close();
  }
});

test("a disallowed mutation before the synchronous fence defers with zero POST invocations", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const job = setupPublicationAuthority(repositories);
    let posts = 0;
    const api = gateway(async (args) => {
      if (args.includes("POST")) posts += 1;
      return { exitCode: 0, stdout: "{}", stderr: "" };
    });
    const work = { ...dependencies(repositories, job, v2Body(job, "APPROVED"), api), mutationAllowed: () => false };
    await expect(publishReview("APPROVED", work)).resolves.toMatchObject({
      kind: "deferred",
      code: "publication_prepost_transient",
    });
    expect(posts).toBe(0);
  } finally {
    database.close();
  }
});

for (const [visibility, ingress] of [
  ["visible", "description edit"],
  ["scheduling-hidden", "description edit"],
  ["visible", "generic CI"],
  ["scheduling-hidden", "generic CI"],
] as const) {
  for (const edit of ["changed", "unchanged"] as const) {
    test(`auto-self OFF ${ingress === "generic CI" ? "generic CI " : ""}${edit} description ${edit === "changed" ? "prevents stale native POST" : "resumes admitted native COMMENT"} (${visibility} request)`, async () => {
      const database = new ParangDatabase(":memory:");
      try {
        const repositories = new Repositories(database);
        const job = setupPublicationAuthority(repositories, "auto_self");
        const identity = {
          channel: "review" as const,
          repositoryId: repository.id,
          pullRequestNumber: pr.number,
          headSha,
          baseSha,
          verdict: "APPROVED" as const,
          evidenceEpoch: job.evidenceEpoch!,
          requestEpoch: job.requestEpoch!,
          ciFingerprint: job.ciFingerprint!,
          reviewConfigId,
          policyDigest,
          observedDescriptionDigest: description.observedDescriptionDigest,
          projectionDigest: description.projection.projectionDigest,
          descriptionSnapshotKey: descriptionIdentity().snapshotKey,
        };
        const body = `Native D0 review\n${publicationMarkerV2(identity)}`;
        const sourceSnapshotDigest = "e".repeat(64);
        const acceptedSynthesisDigest = "f".repeat(64);
        let prose = { title: "Publication fence", body: "Exact publication authority" };
        const postedBodies: string[] = [];
        const api = {
          ...gateway(async (args, stdin) => {
            expect(args).toEqual(["api", "repos/acme/widget/pulls/7/reviews", "--method", "POST", "--input", "-"]);
            const posted = JSON.parse(String(stdin)) as { body: string; event: string; commit_id: string };
            postedBodies.push(posted.body);
            expect(posted).toEqual({ body, event: "COMMENT", commit_id: headSha });
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                id: 555,
                commit_id: headSha,
                state: "COMMENTED",
                submitted_at: new Date().toISOString(),
              }),
              stderr: "",
            };
          }),
          getPullRequest: async () => ({
            number: pr.number,
            authorLogin: "owner",
            requestedReviewers: [],
            headRefOid: headSha,
            baseRefOid: baseSha,
            state: "OPEN" as const,
            isDraft: false,
            mergeable: "MERGEABLE" as const,
            ...prose,
          }),
        };
        const nativeWork = (claim: typeof job) => ({
          ...dependencies(repositories, claim, body, api, "pr_comment"),
          channel: "review" as const,
          sourceSnapshotDigest,
          acceptedSynthesisDigest,
          nativeAuthority: {
            jobId: claim.id,
            jobClaimToken: claim.claimToken!,
            sourceSnapshotDigest,
            acceptedSynthesisDigest,
            bodyDigest: publicationBodyDigestV2(body),
          },
          allowCommentTarget: true,
          isCurrent: async () => repositories.hasLiveReviewClaim(claim.id, claim.claimToken!),
          verifyMutationTarget: async () => {
            const authenticated = await api.verifyUser("owner");
            const current = await api.getPullRequest();
            expect(current.authorLogin).toBe(authenticated.login);
            expect(current).toMatchObject({ state: "OPEN", isDraft: false, headRefOid: headSha, baseRefOid: baseSha });
            return "pr_comment" as const;
          },
        });
        // Persist the real native payload, but stop strictly before the durable POST fence.
        await expect(
          publishReview("APPROVED", { ...nativeWork(job), mutationAllowed: () => false }),
        ).resolves.toMatchObject({ kind: "deferred", code: "publication_prepost_transient" });
        expect(postedBodies).toEqual([]);
        expect(database.sqlite.query("SELECT state, body FROM review_publication_intents").all()).toEqual([
          { state: "DEFERRED", body },
        ]);
        expect(
          database.sqlite.query("SELECT state, publication_target, post_fenced_at FROM action_reservations").all(),
        ).toEqual([{ state: "DEFERRED", publication_target: null, post_fenced_at: null }]);
        expect(
          repositories.deferReviewJob(
            job.id,
            job.claimToken!,
            {
              kind: "retryable_lane_runtime_failure",
              code: "publication_prepost_transient",
              detail: { phase: "publication" },
              retry: "defer",
              phase: "publication",
            },
            "2000-01-01T00:00:00.000Z",
          ),
        ).toBeTrue();
        repositories.upsertRepository({ ...repository, autoSelfReview: false });
        expect(
          database.sqlite
            .query("SELECT auto_self_review, enabled, review_config_id, policy_digest FROM repositories")
            .get(),
        ).toEqual({ auto_self_review: 0, enabled: 1, review_config_id: reviewConfigId, policy_digest: policyDigest });
        expect(database.sqlite.query("SELECT cleared_at FROM review_requests").get()).toEqual({ cleared_at: null });
        if (visibility === "scheduling-hidden") {
          repositories.clearReviewRequest(repository.id, pr.number, "projection_hidden", headSha, "auto_self");
          expect(database.sqlite.query("SELECT cleared_at FROM review_requests").get()).toEqual({
            cleared_at: expect.any(String),
          });
        }
        expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id = ?").get(job.id)).toEqual({
          state: "QUEUED",
        });
        if (edit === "changed")
          prose = { ...prose, body: "Authenticated D1 description edit at the same head and base" };
        // Match production's admitted auto-self observation authority: authenticated
        // self-author identity plus the still-open exact head/base, not an assignment.
        const authenticated = await api.verifyUser("owner");
        const current = await api.getPullRequest();
        expect(current.authorLogin).toBe(authenticated.login);
        expect(current).toMatchObject({ state: "OPEN", isDraft: false, headRefOid: headSha, baseRefOid: baseSha });
        const observed = createDescriptionObservationV1({ title: current.title, body: current.body });
        const observationInput = {
          repositoryId: repository.id,
          pullRequestNumber: pr.number,
          headSha: current.headRefOid,
          baseSha: current.baseRefOid,
          reviewConfigId,
          policyDigest,
          requestAuthority: "auto_self" as const,
          requestEpoch: job.requestEpoch!,
          autoSelfReviewUserId: authenticated.id,
          autoSelfReviewHost: "github.com",
          status: "PASSED" as const,
          ciFingerprint,
          observedDescriptionDigest: observed.observedDescriptionDigest,
          projectionDigest: observed.projection.projectionDigest,
          ...ciProof("SUCCESS", "SATISFIED"),
        };
        if (ingress === "generic CI") {
          // Poll/startup observations do not invoke the edited-webhook reconciler.
          // CI authority is deliberately identical to D0: only description changed.
          const observation = processCiObservation(repositories, {
            ...observationInput,
            snapshotKey: makeDescriptionSnapshotKey(observationInput),
            intentProjection: observed.projection,
          });
          if (edit === "changed") expect(observation).toEqual({ job: null });
        } else {
          const observation = repositories.reconcileAutomaticDescriptionEdit({
            ...observationInput,
            projection: observed.projection,
          });
          if (edit === "changed") expect(observation).toEqual({ outcome: "not_admitted" });
        }
        expect(job.ciFingerprint).toBe(ciFingerprint);
        // Exercise the worker's sealed-payload replay path before asserting storage
        // retirement, so the buggy implementation exposes its actual stale POST.
        const resumed = repositories.claimNextReviewJob();
        if (resumed?.claimToken) {
          expect(resumed).toMatchObject({
            id: job.id,
            evidenceEpoch: job.evidenceEpoch,
            requestAuthority: "auto_self",
          });
          const sealed = repositories.readSealedNativePublicationV2({
            ...identity,
            jobId: resumed.id,
            jobClaimToken: resumed.claimToken,
          });
          if (!sealed) throw new Error("expected deferred native payload for the claimed job");
          expect(sealed).toEqual({ verdict: "APPROVED", body, sourceSnapshotDigest, acceptedSynthesisDigest });
          await expect(
            publishReview(sealed.verdict, { ...nativeWork(resumed), body: sealed.body }),
          ).resolves.toMatchObject({
            kind: "published",
            publication: { publication: "pr_comment", body },
          });
        }
        expect(postedBodies).toEqual(edit === "changed" ? [] : [body]);
        expect(resumed === null).toBe(edit === "changed");
        expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id = ?").get(job.id)).toEqual({
          state: edit === "changed" ? "CANCELLED" : "COMPLETED",
        });
        expect(database.sqlite.query("SELECT state, body FROM review_publication_intents").all()).toEqual([
          { state: edit === "changed" ? "RELEASED" : "CONFIRMED", body },
        ]);
        expect(database.sqlite.query("SELECT COUNT(*) AS count FROM review_jobs").get()).toEqual({ count: 1 });
        expect(repositories.claimNextReviewJob()).toBeNull();
      } finally {
        database.close();
      }
    });
  }
}

test("pre-fence AbortError makes zero POST invocations", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const job = setupPublicationAuthority(repositories);
    let posts = 0;
    const api = gateway(async (args) => {
      if (args.includes("POST")) posts += 1;
      return { exitCode: 0, stdout: "{}", stderr: "" };
    });
    const work = {
      ...dependencies(repositories, job, v2Body(job, "APPROVED"), api),
      verifyMutationTarget: async () => {
        throw new DOMException("cancelled", "AbortError");
      },
    };
    await expect(publishReview("APPROVED", work)).resolves.toMatchObject({ kind: "stale", code: "request_not_active" });
    expect(posts).toBe(0);
  } finally {
    database.close();
  }
});

test("post-fence AbortError cannot POST again or rematerialize when only request epoch drifts", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const job = setupPublicationAuthority(repositories);
    const body = v2Body(job, "APPROVED");
    let posts = 0;
    const failed = gateway(async (args) => {
      if (args.includes("POST")) {
        posts += 1;
        throw new DOMException("cancelled", "AbortError");
      }
      return { exitCode: 0, stdout: "[]", stderr: "" };
    });
    await expect(publishReview("APPROVED", dependencies(repositories, job, body, failed))).resolves.toMatchObject({
      kind: "ambiguous",
    });
    const reconciliation = repositories.claimPublicationReconciliationWork(1)[0];
    if (!reconciliation) throw new Error("expected ambiguous publication reconciliation work");
    expect(
      repositories.applyPublicationReconciliationObservation({ ...reconciliation, observation: "NOT_OBSERVED" }),
    ).toBe("inconclusive");
    database.sqlite
      .query("UPDATE action_reservations SET updated_at = '2000-01-01T00:00:00.000Z' WHERE id = ?")
      .run(reconciliation.actionId);
    const confirmedAbsence = repositories.claimPublicationReconciliationWork(1)[0];
    if (!confirmedAbsence) throw new Error("expected repeated absence reconciliation work");
    expect(
      repositories.applyPublicationReconciliationObservation({ ...confirmedAbsence, observation: "NOT_OBSERVED" }),
    ).toBe("absent");
    const retry = gateway(async (args) => {
      if (args.includes("POST")) posts += 1;
      return { exitCode: 0, stdout: "{}", stderr: "" };
    });
    await expect(
      publishReview("APPROVED", {
        ...dependencies(repositories, job, body, retry),
        requestEpoch: "2026-08-30T00:00:00.000Z",
      }),
    ).resolves.toMatchObject({ kind: "stale" });
    expect(posts).toBe(1);
    expect(
      database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM review_publication_intents").get(),
    ).toEqual({
      count: 1,
    });
    expect(
      database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM action_reservations").get(),
    ).toEqual({
      count: 1,
    });
  } finally {
    database.close();
  }
});

test("managed publisher reuse requires a valid login and the same stable identity and host", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({ ...repository, githubHost: "github.com" });
    const job = setupPublicationAuthority(repositories);
    const description = descriptionIdentity();
    const input = {
      channel: "ci_failure" as const,
      repositoryId: repository.id,
      pullRequestNumber: pr.number,
      headSha,
      baseSha,
      verdict: "APPROVED" as const,
      evidenceEpoch: job.evidenceEpoch!,
      requestEpoch: job.requestEpoch!,
      ciFingerprint: job.ciFingerprint!,
      reviewConfigId,
      policyDigest,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projectionDigest,
      descriptionSnapshotKey: description.snapshotKey,
      body: v2Body(job, "APPROVED"),
      publisherUserId: "123",
      publisherLogin: "managed_user[bot]",
      publisherHost: "github.com",
    };
    const original = repositories.materializePublicationIntentV2(input);
    for (const publisherLogin of ["managed_user/path", "managed_user[bot]extra", "managed_user[bot"]) {
      expect(() => repositories.materializePublicationIntentV2({ ...input, publisherLogin })).toThrow();
    }
    expect(() => repositories.materializePublicationIntentV2({ ...input, publisherUserId: "124" })).toThrow();
    expect(() => repositories.materializePublicationIntentV2({ ...input, publisherHost: "ghe.example" })).toThrow();
    const reused = repositories.materializePublicationIntentV2({ ...input, publisherLogin: "Managed_User[bot]" });
    expect(reused).toMatchObject({ intentId: original.intentId, actionId: original.actionId });
    expect(
      database.sqlite
        .query("SELECT publisher_user_id, publisher_login, publisher_host FROM review_publication_intents")
        .get(),
    ).toEqual({
      publisher_user_id: "123",
      publisher_login: "managed_user[bot]",
      publisher_host: "github.com",
    });
    expect(database.sqlite.query("SELECT * FROM publication_pre_post_publishers_v1").all()).toEqual([]);
  } finally {
    database.close();
  }
});

test("case-insensitive authenticated publisher resumes an exact unfenced intent with the same stable ID", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({ ...repository, githubHost: "github.com" });
    const job = setupPublicationAuthority(repositories);
    const body = v2Body(job, "APPROVED");
    const description = descriptionIdentity();
    const identity = {
      channel: "ci_failure" as const,
      repositoryId: repository.id,
      pullRequestNumber: pr.number,
      headSha,
      baseSha,
      verdict: "APPROVED" as const,
      evidenceEpoch: job.evidenceEpoch!,
      requestEpoch: job.requestEpoch!,
      ciFingerprint: job.ciFingerprint!,
      reviewConfigId,
      policyDigest,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projectionDigest,
      descriptionSnapshotKey: description.snapshotKey,
    };
    const legacy = repositories.materializePublicationIntentV2({
      ...identity,
      body,
      publisherUserId: "123",
      publisherLogin: "yeachan-heo",
      publisherHost: "github.com",
    });
    let posts = 0;
    const api = gateway(async (args) => {
      if (args.includes("POST")) posts += 1;
      return {
        exitCode: 0,
        stdout: JSON.stringify({ id: 909, commit_id: headSha, state: "APPROVED", submitted_at: requestEpoch }),
        stderr: "",
      };
    });
    api.verifyUser = async () => ({ id: "123", login: "Yeachan-Heo" });

    await expect(
      publishReview("APPROVED", {
        ...dependencies(repositories, job, body, api),
        publisherHost: "github.com",
      }),
    ).resolves.toMatchObject({ kind: "published", code: "publication_confirmed" });

    expect(posts).toBe(1);
    expect(legacy).toMatchObject({ intentId: expect.any(String), actionId: expect.any(String) });
    expect(
      database.sqlite
        .query("SELECT publisher_user_id, publisher_login, publisher_host FROM review_publication_intents")
        .get(),
    ).toEqual({
      publisher_user_id: "123",
      publisher_login: "yeachan-heo",
      publisher_host: "github.com",
    });
    expect(
      database.sqlite.query("SELECT publisher_login, publisher_host FROM publication_pre_post_publishers_v1").all(),
    ).toEqual([]);
  } finally {
    database.close();
  }
});

test("missing or mismatched native authority rejects before intent, action, or GitHub POST", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const job = setupPublicationAuthority(repositories);
    const body = `Review body\n${publicationMarkerV2({ channel: "review", repositoryId: repository.id, pullRequestNumber: pr.number, headSha, baseSha, verdict: "APPROVED", evidenceEpoch: job.evidenceEpoch!, requestEpoch: job.requestEpoch!, ciFingerprint: job.ciFingerprint!, reviewConfigId, policyDigest, observedDescriptionDigest: description.observedDescriptionDigest, projectionDigest: description.projection.projectionDigest, descriptionSnapshotKey: descriptionIdentity().snapshotKey })}`;
    expect(body).toContain("<!-- parang:pub.v2:");
    let posts = 0;
    const api = gateway(async (args) => {
      if (args.includes("POST")) posts += 1;
      return { exitCode: 0, stdout: "{}", stderr: "" };
    });
    const review = {
      ...dependencies(repositories, job, body, api),
      channel: "review" as const,
      sourceSnapshotDigest: "e".repeat(64),
      acceptedSynthesisDigest: "f".repeat(64),
    };
    await expect(publishReview("APPROVED", review)).resolves.toMatchObject({
      kind: "stale",
      code: "publication_authority_mismatch",
      detail: { code: "missing_source_authority" },
    });
    const mismatchedNative = {
      ...review,
      nativeAuthority: {
        jobId: job.id,
        jobClaimToken: job.claimToken!,
        sourceSnapshotDigest: "d".repeat(64),
        acceptedSynthesisDigest: "f".repeat(64),
        bodyDigest: publicationBodyDigestV2(body),
      },
    };
    await expect(publishReview("APPROVED", mismatchedNative)).resolves.toMatchObject({
      kind: "stale",
      code: "publication_authority_mismatch",
    });
    expect(posts).toBe(0);
    expect(
      database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM review_publication_intents").get()
        ?.count,
    ).toBe(0);
    expect(
      database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM action_reservations").get()?.count,
    ).toBe(0);
  } finally {
    database.close();
  }
});

test("the publication boundary redacts credential-shaped bodies that no renderer processed", async () => {
  const secret = `sk-proj-${"Z9y8X7w6V5".repeat(3)}`;
  const raw = `Analysis body\n${secret}\n<!-- parang:boundary-redaction -->`;
  const expected = "Analysis body\n[redacted provider key]\n<!-- parang:boundary-redaction -->";
  let posted: { body?: string } = {};
  const review = (body: string) => ({
    id: 555,
    body,
    user: { id: 123, login: "owner" },
    state: "APPROVED",
    commit_id: headSha,
    submitted_at: requestEpoch,
  });
  const api = gateway(async (args, stdin) => {
    if (args.includes("POST")) {
      posted = JSON.parse(String(stdin)) as { body?: string };
      return { exitCode: 0, stdout: JSON.stringify(review(expected)), stderr: "" };
    }
    return { exitCode: 0, stdout: JSON.stringify([[review(expected)]]), stderr: "" };
  });
  const published = await publishVerdict(
    api,
    "APPROVED",
    pr,
    raw,
    false,
    async () => "formal_review",
    () => {},
  );
  expect(posted.body).toBe(expected);
  expect(published.body).toBe(expected);
  // Reconciliation applies the same filter, so the stored raw body still matches.
  await expect(reconcilePublishedVerdict(api, "formal_review", "APPROVED", pr, raw, "123")).resolves.toMatchObject({
    kind: "MATCH",
    publication: { body: expected },
  });
});

const checkoutPolicyMarker = `<!-- parang:blocked.v1:${"e".repeat(64)} -->`;
const checkoutPolicyBody = `Checkout blocked by repository policy.\n\nReported by parang\n${checkoutPolicyMarker}`;
const checkoutPolicyEndpoint = `repos/${pr.owner}/${pr.repo}/pulls/${pr.number}/reviews`;

function checkoutPolicyRecord(overrides: Record<string, unknown> = {}) {
  return {
    id: 701,
    body: checkoutPolicyBody,
    user: { id: "123", login: "renamed-owner" },
    state: "COMMENTED",
    commit_id: headSha,
    submitted_at: requestEpoch,
    ...overrides,
  };
}

// Preserve the actual decimal token, including IDs that cannot round-trip through Number.
function checkoutPolicyJson(value: unknown): string {
  return JSON.stringify(value).replace(/"id":"([1-9][0-9]*)"/g, '"id":$1');
}

function checkoutPolicyFixture(
  options: {
    pages?: string;
    readback?: string;
    postResponse?: string;
    identity?: { id: string; login: string } | null;
    identityError?: unknown;
    discoveryError?: unknown;
    postError?: unknown;
    readbackError?: unknown;
  } = {},
) {
  const calls: string[] = [];
  const posts: string[] = [];
  const result = (stdout: string) => ({ exitCode: 0, stdout, stderr: "" });
  const api = gateway(async (args, stdin) => {
    if (args.includes("POST")) {
      calls.push("POST");
      posts.push(String(stdin));
      expect(args).toEqual(["api", checkoutPolicyEndpoint, "--method", "POST", "--input", "-"]);
      if (options.postError) throw options.postError;
      return result(options.postResponse ?? checkoutPolicyJson(checkoutPolicyRecord()));
    }
    if (args[1] === checkoutPolicyEndpoint) {
      calls.push("discovery");
      expect(args).toEqual(["api", checkoutPolicyEndpoint, "--method", "GET", "--paginate", "--slurp"]);
      if (options.discoveryError) throw options.discoveryError;
      return result(options.pages ?? "[[]]");
    }
    calls.push("readback");
    expect(args).toEqual(["api", `${checkoutPolicyEndpoint}/701`, "--method", "GET"]);
    if (options.readbackError) throw options.readbackError;
    return result(options.readback ?? checkoutPolicyJson(checkoutPolicyRecord()));
  });
  api.verifyUser = async () => {
    calls.push("identity");
    if (options.identityError) throw options.identityError;
    // Deliberately allow a malformed runtime identity to exercise fail-closed discovery.
    return (options.identity === undefined ? { id: "123", login: "owner" } : options.identity)!;
  };
  return { api, calls, posts };
}

test("checkout policy COMMENT authenticates complete discovery, fences once, and reads back the exact native review", async () => {
  const fixture = checkoutPolicyFixture({
    pages: checkoutPolicyJson([[checkoutPolicyRecord({ body: "Unrelated review" })], []]),
  });
  const result = await checkoutPolicyPublisher.publishCheckoutPolicyComment(
    fixture.api,
    pr,
    checkoutPolicyBody,
    "123",
    async (...args: unknown[]) => {
      expect(args).toEqual([]);
      fixture.calls.push("authority");
      await Promise.resolve();
      fixture.calls.push("authority-complete");
    },
    (...args: unknown[]) => {
      expect(args).toEqual([]);
      fixture.calls.push("fence");
      queueMicrotask(() => fixture.calls.push("fence-microtask"));
    },
  );
  expect(result).toEqual({
    kind: "published",
    publication: {
      body: checkoutPolicyBody,
      publication: "pr_comment",
      reviewId: 701,
      reviewHeadSha: headSha,
      reviewState: "COMMENTED",
      submittedAt: requestEpoch,
    },
  });
  expect(fixture.posts).toEqual([JSON.stringify({ event: "COMMENT", body: checkoutPolicyBody, commit_id: headSha })]);
  expect(fixture.calls).toEqual([
    "identity",
    "discovery",
    "authority",
    "authority-complete",
    "fence",
    "POST",
    "fence-microtask",
    "readback",
  ]);
  // No verdict, analysis, issue-comment endpoint, or formal-review selection is part of this API.
  expect("verdict" in (result as { publication: object }).publication).toBe(false);
});

test("checkout policy recovery uses the stable lossless publisher ID across login renames without a local fence", async () => {
  for (const publisherId of ["123", "900719925474099312345"]) {
    const record = checkoutPolicyRecord({ user: { id: publisherId, login: "old-login" } });
    const fixture = checkoutPolicyFixture({
      identity: { id: publisherId, login: "new-login" },
      pages: checkoutPolicyJson([[], [record]]),
    });
    await expect(
      checkoutPolicyPublisher.reconcileCheckoutPolicyComment(fixture.api, pr, checkoutPolicyBody, publisherId),
    ).resolves.toMatchObject({
      kind: "MATCH",
      publication: { reviewId: 701, reviewState: "COMMENTED", body: checkoutPolicyBody, publication: "pr_comment" },
    });
    fixture.calls.length = 0;
    const forbidden = () => {
      throw new Error("Recovery must not fabricate local authority or a POST fence");
    };
    await expect(
      checkoutPolicyPublisher.publishCheckoutPolicyComment(
        fixture.api,
        pr,
        checkoutPolicyBody,
        publisherId,
        async () => forbidden(),
        forbidden,
      ),
    ).resolves.toMatchObject({ kind: "recovered", publication: { reviewId: 701, reviewState: "COMMENTED" } });
    expect(fixture.calls).toEqual(["identity", "discovery"]);
    expect(fixture.posts).toEqual([]);
  }
});

test("checkout policy fresh publication confirms a lossless large publisher ID in native GET readback", async () => {
  const publisherId = "900719925474099312345";
  const fixture = checkoutPolicyFixture({
    identity: { id: publisherId, login: "new-login" },
    readback: checkoutPolicyJson(checkoutPolicyRecord({ user: { id: publisherId, login: "old-login" } })),
  });
  await expect(
    checkoutPolicyPublisher.publishCheckoutPolicyComment(
      fixture.api,
      pr,
      checkoutPolicyBody,
      publisherId,
      async () => {},
      () => {},
    ),
  ).resolves.toMatchObject({ kind: "published", publication: { reviewId: 701, reviewState: "COMMENTED" } });
  expect(fixture.posts).toHaveLength(1);
  expect(fixture.calls.at(-1)).toBe("readback");
});

test("checkout policy only complete authenticated validated absence is NOT_OBSERVED", async () => {
  for (const pages of ["[[]]", checkoutPolicyJson([[checkoutPolicyRecord({ body: "Unrelated review" })], []])]) {
    const fixture = checkoutPolicyFixture({ pages });
    await expect(
      checkoutPolicyPublisher.reconcileCheckoutPolicyComment(fixture.api, pr, checkoutPolicyBody, "123"),
    ).resolves.toEqual({ kind: "NOT_OBSERVED" });
    expect(fixture.calls).toEqual(["identity", "discovery"]);
    expect(fixture.posts).toEqual([]);
  }
});

test("checkout policy conflicting same-marker history and incomplete pages are inconclusive, never absence or a POST", async () => {
  const exact = checkoutPolicyRecord();
  const cases: Record<string, string> = {
    duplicates: checkoutPolicyJson([[exact], [checkoutPolicyRecord({ id: 702 })]]),
    "wrong body": checkoutPolicyJson([
      [checkoutPolicyRecord({ body: checkoutPolicyBody.replace("Checkout blocked", "Changed template") })],
    ]),
    "old template": checkoutPolicyJson([
      [checkoutPolicyRecord({ body: `Old notice template\n${checkoutPolicyMarker}` })],
    ]),
    "wrong head": checkoutPolicyJson([[checkoutPolicyRecord({ commit_id: "f".repeat(40) })]]),
    "wrong principal": checkoutPolicyJson([[checkoutPolicyRecord({ user: { id: "456", login: "owner" } })]]),
    "unknown actor": checkoutPolicyJson([[checkoutPolicyRecord({ user: null })]]),
    "missing actor ID": checkoutPolicyJson([[checkoutPolicyRecord({ user: { login: "owner" } })]]),
    "string actor ID": JSON.stringify([[exact]]),
    "multiple markers": checkoutPolicyJson([
      [checkoutPolicyRecord({ body: `${checkoutPolicyBody}\n<!-- parang:blocked.v1:${"f".repeat(64)} -->` })],
    ]),
    "wrong state": checkoutPolicyJson([[checkoutPolicyRecord({ state: "APPROVED" })]]),
    dismissed: checkoutPolicyJson([[checkoutPolicyRecord({ state: "DISMISSED" })]]),
    "invalid ID": checkoutPolicyJson([[checkoutPolicyRecord({ id: 0 })]]),
    "invalid time": checkoutPolicyJson([[checkoutPolicyRecord({ submitted_at: "not-a-time" })]]),
    "match plus wrong principal": checkoutPolicyJson([[exact], [checkoutPolicyRecord({ id: 702, user: null })]]),
    "missing pages": "[]",
    "flat response": checkoutPolicyJson([exact]),
    "partial page": checkoutPolicyJson([[exact], null]),
    "unreadable record": "[[null]]",
    "truncated JSON": "[[",
  };
  for (const [name, pages] of Object.entries(cases)) {
    const fixture = checkoutPolicyFixture({ pages });
    const reconciled = await checkoutPolicyPublisher.reconcileCheckoutPolicyComment(
      fixture.api,
      pr,
      checkoutPolicyBody,
      "123",
    );
    expect({ name, kind: reconciled.kind }).toEqual({ name, kind: "INCONCLUSIVE" });
    let authority = 0;
    let fences = 0;
    const published = await checkoutPolicyPublisher.publishCheckoutPolicyComment(
      fixture.api,
      pr,
      checkoutPolicyBody,
      "123",
      async () => {
        authority += 1;
      },
      () => {
        fences += 1;
      },
    );
    expect({ name, kind: published.kind, authority, fences, posts: fixture.posts }).toEqual({
      name,
      kind: "inconclusive",
      authority: 0,
      fences: 0,
      posts: [],
    });
  }
});

test("checkout policy unverified identity or failed discovery cannot authorize a first POST", async () => {
  for (const options of [
    { identity: null },
    { identity: { id: "456", login: "owner" } },
    { identity: { id: "123", login: "" } },
    { identityError: new Error("authentication failed") },
    { discoveryError: new Error("pagination failed") },
    { discoveryError: new DOMException("cancelled", "AbortError") },
  ]) {
    const fixture = checkoutPolicyFixture(options);
    await expect(
      checkoutPolicyPublisher.reconcileCheckoutPolicyComment(fixture.api, pr, checkoutPolicyBody, "123"),
    ).resolves.toMatchObject({ kind: "INCONCLUSIVE" });
    await expect(
      checkoutPolicyPublisher.publishCheckoutPolicyComment(
        fixture.api,
        pr,
        checkoutPolicyBody,
        "123",
        async () => {
          throw new Error("Authority must not run without verified absence");
        },
        () => {
          throw new Error("Fence must not run without verified absence");
        },
      ),
    ).resolves.toMatchObject({ kind: "inconclusive" });
    expect(fixture.posts).toEqual([]);
  }
  for (const publisherId of ["", "0", "01", "1e2"]) {
    const fixture = checkoutPolicyFixture();
    await expect(
      checkoutPolicyPublisher.reconcileCheckoutPolicyComment(fixture.api, pr, checkoutPolicyBody, publisherId),
    ).resolves.toMatchObject({ kind: "INCONCLUSIVE" });
    expect(fixture.posts).toEqual([]);
  }
});

test("checkout policy mandatory authority and synchronous final fence failures prevent all POSTs", async () => {
  for (const failure of ["authority", "fence"] as const) {
    const fixture = checkoutPolicyFixture();
    await expect(
      checkoutPolicyPublisher.publishCheckoutPolicyComment(
        fixture.api,
        pr,
        checkoutPolicyBody,
        "123",
        async () => {
          fixture.calls.push("authority");
          if (failure === "authority") throw new Error("Authority changed");
        },
        () => {
          fixture.calls.push("fence");
          throw new Error("Notice final CAS rejected");
        },
      ),
    ).resolves.toMatchObject({ kind: "inconclusive", error: { phase: "preflight" } });
    expect(fixture.posts).toEqual([]);
    expect(fixture.calls).toEqual(
      failure === "authority"
        ? ["identity", "discovery", "authority"]
        : ["identity", "discovery", "authority", "fence"],
    );
  }
});

test("checkout policy POST or authenticated readback ambiguity never automatically resends", async () => {
  const cases = [
    { postError: new Error("connection lost after send") },
    { postError: new DOMException("cancelled after send", "AbortError") },
    { postResponse: "not JSON" },
    { postResponse: checkoutPolicyJson(checkoutPolicyRecord({ id: 0 })) },
    { readbackError: new Error("readback failed") },
    { readback: "not JSON" },
    { readback: checkoutPolicyJson(checkoutPolicyRecord({ id: 702 })) },
    { readback: checkoutPolicyJson(checkoutPolicyRecord({ body: `${checkoutPolicyBody}\nchanged` })) },
    {
      readback: checkoutPolicyJson(
        checkoutPolicyRecord({ body: checkoutPolicyBody.replace("e".repeat(64), "f".repeat(64)) }),
      ),
    },
    { readback: checkoutPolicyJson(checkoutPolicyRecord({ user: { id: "456", login: "owner" } })) },
    { readback: checkoutPolicyJson(checkoutPolicyRecord({ user: null })) },
    { readback: JSON.stringify(checkoutPolicyRecord()) },
    { readback: checkoutPolicyJson(checkoutPolicyRecord({ commit_id: "f".repeat(40) })) },
    { readback: checkoutPolicyJson(checkoutPolicyRecord({ state: "APPROVED" })) },
    { readback: checkoutPolicyJson(checkoutPolicyRecord({ state: "DISMISSED" })) },
    { readback: checkoutPolicyJson(checkoutPolicyRecord({ submitted_at: null })) },
  ];
  for (const options of cases) {
    const fixture = checkoutPolicyFixture(options);
    let fences = 0;
    await expect(
      checkoutPolicyPublisher.publishCheckoutPolicyComment(
        fixture.api,
        pr,
        checkoutPolicyBody,
        "123",
        async () => {},
        () => {
          fences += 1;
        },
      ),
    ).resolves.toMatchObject({ kind: "inconclusive", error: { phase: "post" } });
    expect(fences).toBe(1);
    expect(fixture.posts).toHaveLength(1);
    expect(fixture.calls.filter((call) => call === "discovery")).toHaveLength(1);
  }
});

test("checkout policy rejects unsealed, oversized, credential-bearing, or normal-review bodies without rewriting them", async () => {
  const secret = `sk-proj-${"Z9y8X7w6V5".repeat(3)}`;
  const invalidBodies = [
    checkoutPolicyBody.replace("blocked.v1", "pub.v2"),
    checkoutPolicyBody.replace("Reported by parang\n", ""),
    checkoutPolicyBody.replace("Reported by parang", "Reviewed by parang"),
    checkoutPolicyBody.replace("Reported by parang", "Reported by parang\nNot the final visible footer"),
    `Reviewed the exact remote head: ${headSha}\n${checkoutPolicyBody}`,
    `${secret}\n${checkoutPolicyBody}`,
    checkoutPolicyBody.replace("e".repeat(64), "E".repeat(64)),
    checkoutPolicyBody.replace("e".repeat(64), "e".repeat(63)),
    checkoutPolicyBody.replace(checkoutPolicyMarker, ""),
    `${checkoutPolicyBody}\n${checkoutPolicyMarker}`,
    `${"한".repeat(1400)}\n${checkoutPolicyBody}`,
  ];
  for (const rawBody of invalidBodies) {
    const fixture = checkoutPolicyFixture();
    await expect(
      checkoutPolicyPublisher.reconcileCheckoutPolicyComment(fixture.api, pr, rawBody, "123"),
    ).resolves.toMatchObject({ kind: "INCONCLUSIVE" });
    await expect(
      checkoutPolicyPublisher.publishCheckoutPolicyComment(
        fixture.api,
        pr,
        rawBody,
        "123",
        async () => {},
        () => {},
      ),
    ).resolves.toMatchObject({ kind: "inconclusive", error: { phase: "preflight" } });
    expect(fixture.posts).toEqual([]);
  }
});

test("checkout policy preserves a sealed body at the exact 4096 UTF-8 byte limit", async () => {
  const paddingBytes = 4096 - Buffer.byteLength(checkoutPolicyBody, "utf8") - 1;
  const body = `${"x".repeat(paddingBytes)}\n${checkoutPolicyBody}`;
  expect(Buffer.byteLength(body, "utf8")).toBe(4096);
  const fixture = checkoutPolicyFixture({ readback: checkoutPolicyJson(checkoutPolicyRecord({ body })) });
  await expect(
    checkoutPolicyPublisher.publishCheckoutPolicyComment(
      fixture.api,
      pr,
      body,
      "123",
      async () => {},
      () => {},
    ),
  ).resolves.toMatchObject({ kind: "published", publication: { body } });
  expect(JSON.parse(fixture.posts[0]!).body).toBe(body);
  const tooLarge = checkoutPolicyFixture();
  await expect(
    checkoutPolicyPublisher.publishCheckoutPolicyComment(
      tooLarge.api,
      pr,
      `x${body}`,
      "123",
      async () => {},
      () => {},
    ),
  ).resolves.toMatchObject({ kind: "inconclusive", error: { phase: "preflight" } });
  expect(tooLarge.posts).toEqual([]);
});

type CiOffAuthority = "assignment" | "auto_self";

function previousHeadCiOffFixture(options: {
  readonly authority: CiOffAuthority;
  readonly title: string;
  readonly reviewBodyPrefix: string;
  readonly event: "APPROVE" | "COMMENT";
  readonly reviewId: number;
  readonly reviewState: "APPROVED" | "COMMENTED";
  readonly authorLogin: string;
  readonly requestedReviewers: readonly string[];
  readonly target: "formal_review" | "pr_comment";
  readonly allowCommentTarget?: boolean;
  readonly authenticatedAuthor?: boolean;
  readonly previousSnapshot?: boolean;
}) {
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  markLocalReady(repositories);
  const previousHead = headSha;
  const currentHead = "e".repeat(40);
  const epoch =
    options.authority === "auto_self"
      ? makeAutoSelfReviewEpoch({
          host: "github.com",
          userId: "123",
          repositoryId: repository.id,
          pullRequestNumber: pr.number,
          headSha: currentHead,
        })
      : requestEpoch;
  const principal =
    options.authority === "auto_self" ? { autoSelfReviewUserId: "123", autoSelfReviewHost: "github.com" } : {};
  const previousSnapshot = options.previousSnapshot ?? true;
  repositories.upsertRepository({
    ...repository,
    requirePassedCi: false,
    ...(options.authority === "auto_self" ? { autoSelfReview: true } : {}),
  });
  if (previousSnapshot)
    repositories.recordCiSnapshot(repository.id, pr.number, previousHead, "PASSED", undefined, false, ciFingerprint, {
      reviewConfigId,
      policyDigest,
      ...ciProof("SUCCESS", "SATISFIED"),
    });
  repositories.upsertReviewRequest({
    requestAuthority: options.authority,
    repositoryId: repository.id,
    pullRequestNumber: pr.number,
    headSha: currentHead,
    source: "poll",
    requestedAt: requestEpoch,
    requestEpoch: epoch,
    ...principal,
  });
  const currentDescription = createDescriptionObservationV1({
    title: options.title,
    body: "CI off with only a previous-head snapshot",
  });
  const snapshotKey = makeDescriptionSnapshotKey({
    repositoryId: repository.id,
    pullRequestNumber: pr.number,
    headSha: currentHead,
    baseSha,
    observedDescriptionDigest: currentDescription.observedDescriptionDigest,
  });
  const admitted = processCiObservation(repositories, {
    repositoryId: repository.id,
    pullRequestNumber: pr.number,
    headSha: currentHead,
    status: "PENDING",
    running: false,
    ciObservationKind: "pr-only",
    baseSha,
    reviewConfigId,
    policyDigest,
    requestAuthority: options.authority,
    requestEpoch: epoch,
    ...principal,
    observedDescriptionDigest: currentDescription.observedDescriptionDigest,
    projectionDigest: currentDescription.projection.projectionDigest,
    intentProjection: currentDescription.projection,
    snapshotKey,
  });
  if (!admitted.job) throw new Error(`expected current-head ${options.authority} CI-off admission`);
  if (options.authority === "auto_self")
    expect(admitted.job).toMatchObject({ requestAuthority: "auto_self", requestEpoch: epoch });
  expect(database.sqlite.query("SELECT head_sha FROM ci_snapshots ORDER BY rowid").all()).toEqual(
    previousSnapshot ? [{ head_sha: previousHead }] : [],
  );
  expect(database.sqlite.query("SELECT ci_snapshot_id FROM review_jobs WHERE id = ?").get(admitted.job.id)).toEqual({
    ci_snapshot_id: null,
  });
  const job = repositories.claimNextReviewJob();
  if (!job?.claimToken || !job.evidenceEpoch || !job.requestEpoch || !job.ciFingerprint)
    throw new Error(`expected current-head ${options.authority} CI-off review claim`);
  expect(job.headSha).toBe(currentHead);
  expect(database.sqlite.query("SELECT COUNT(*) AS count FROM ci_snapshots").get()).toEqual({
    count: previousSnapshot ? 1 : 0,
  });
  const identity = {
    channel: "review" as const,
    repositoryId: repository.id,
    pullRequestNumber: pr.number,
    headSha: currentHead,
    baseSha,
    verdict: "APPROVED" as const,
    evidenceEpoch: job.evidenceEpoch,
    requestEpoch: job.requestEpoch,
    ciFingerprint: job.ciFingerprint,
    reviewConfigId,
    policyDigest,
    observedDescriptionDigest: currentDescription.observedDescriptionDigest,
    projectionDigest: currentDescription.projection.projectionDigest,
    descriptionSnapshotKey: snapshotKey,
  };
  const body = `${options.reviewBodyPrefix}\n${publicationMarkerV2(identity)}`;
  const sourceSnapshotDigest = "e".repeat(64);
  const acceptedSynthesisDigest = "f".repeat(64);
  const github = { headRefOid: currentHead };
  let posts = 0;
  const api: GhGateway = {
    ...gateway(async (args, stdin) => {
      expect(args).toEqual(["api", "repos/acme/widget/pulls/7/reviews", "--method", "POST", "--input", "-"]);
      posts += 1;
      expect(JSON.parse(String(stdin))).toEqual({ event: options.event, body, commit_id: currentHead });
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          id: options.reviewId,
          commit_id: currentHead,
          state: options.reviewState,
          submitted_at: new Date().toISOString(),
        }),
        stderr: "",
      };
    }),
    getPullRequest: async () => ({
      number: pr.number,
      authorLogin: options.authorLogin,
      requestedReviewers: [...options.requestedReviewers],
      headRefOid: github.headRefOid,
      baseRefOid: baseSha,
      state: "OPEN" as const,
      isDraft: false,
      mergeable: "MERGEABLE" as const,
    }),
  };
  const publish = async (
    claim: NonNullable<ReturnType<Repositories["claimNextReviewJob"]>> = job,
    overrides: {
      readonly mutationAllowed?: () => boolean;
      readonly isCurrent?: () => Promise<boolean>;
      readonly verifyMutationTarget?: () => Promise<"formal_review" | "pr_comment">;
    } = {},
  ) => {
    if (!claim.claimToken || !claim.evidenceEpoch || !claim.requestEpoch || !claim.ciFingerprint)
      throw new Error("expected current-head CI-off review claim");
    return publishReview("APPROVED", {
      repositories,
      repositoryId: repository.id,
      gateway: api,
      publisherUserId: "123",
      publisherHost: "github.com",
      isCurrent: overrides.isCurrent ?? (async () => repositories.hasLiveReviewClaim(claim.id, claim.claimToken!)),
      pr: { ...pr, headSha: currentHead },
      baseSha,
      body,
      ...(options.allowCommentTarget === undefined ? {} : { allowCommentTarget: options.allowCommentTarget }),
      descriptionIdentity: {
        observedDescriptionDigest: currentDescription.observedDescriptionDigest,
        projectionDigest: currentDescription.projection.projectionDigest,
        snapshotKey,
      },
      verifyMutationTarget:
        overrides.verifyMutationTarget ??
        (async () => {
          if (options.authenticatedAuthor) {
            const authenticated = await api.verifyUser();
            const current = await api.getPullRequest(pr);
            expect(current.authorLogin).toBe(authenticated.login);
            expect(current).toMatchObject({
              state: "OPEN",
              isDraft: false,
              headRefOid: currentHead,
              baseRefOid: baseSha,
            });
            return options.target;
          }
          const current = await api.getPullRequest(pr);
          if (current.headRefOid !== currentHead) throw new PublicationFailure("preflight", "head changed");
          expect(current).toMatchObject({
            state: "OPEN",
            isDraft: false,
            headRefOid: currentHead,
            baseRefOid: baseSha,
          });
          return options.target;
        }),
      mutationAllowed: overrides.mutationAllowed ?? (() => true),
      jobId: claim.id,
      jobClaimToken: claim.claimToken,
      evidenceEpoch: claim.evidenceEpoch,
      requestEpoch: claim.requestEpoch,
      ciFingerprint: claim.ciFingerprint,
      reviewConfigId,
      policyDigest,
      channel: "review",
      sourceSnapshotDigest,
      acceptedSynthesisDigest,
      nativeAuthority: {
        jobId: claim.id,
        jobClaimToken: claim.claimToken,
        sourceSnapshotDigest,
        acceptedSynthesisDigest,
        bodyDigest: publicationBodyDigestV2(body),
      },
    });
  };
  return {
    database,
    repositories,
    currentHead,
    previousHead,
    job,
    identity,
    body,
    api,
    github,
    previousSnapshot,
    get posts() {
      return posts;
    },
    publish,
  };
}

function expectConfirmedCiOffPublication(
  fixture: ReturnType<typeof previousHeadCiOffFixture>,
  outcome: Awaited<ReturnType<typeof publishReview>>,
  publication: "formal_review" | "pr_comment",
) {
  expect(outcome).toMatchObject({
    kind: "published",
    code: "publication_confirmed",
    publication: { publication },
  });
  expect(fixture.posts).toBe(1);
  expect(
    fixture.database.sqlite.query("SELECT state, post_fenced_at IS NOT NULL AS fenced FROM action_reservations").get(),
  ).toEqual({ state: "CONFIRMED", fenced: 1 });
  expect(fixture.database.sqlite.query("SELECT COUNT(*) AS count FROM ci_snapshots").get()).toEqual({
    count: fixture.previousSnapshot ? 1 : 0,
  });
}

test("CI-off assignment publication is not blocked by a CI snapshot from the previous head", async () => {
  const fixture = previousHeadCiOffFixture({
    authority: "assignment",
    title: "Current head",
    reviewBodyPrefix: "Current-head native review",
    event: "APPROVE",
    reviewId: 555,
    reviewState: "APPROVED",
    authorLogin: "another-user",
    requestedReviewers: ["owner"],
    target: "formal_review",
  });
  try {
    const outcome = await fixture.publish();
    expectConfirmedCiOffPublication(fixture, outcome, "formal_review");
  } finally {
    fixture.database.close();
  }
});

test("CI-off auto-self publication is not blocked by a CI snapshot from the previous head", async () => {
  const fixture = previousHeadCiOffFixture({
    authority: "auto_self",
    title: "Current auto-self head",
    reviewBodyPrefix: "Current-head auto-self native review",
    event: "COMMENT",
    reviewId: 556,
    reviewState: "COMMENTED",
    authorLogin: "owner",
    requestedReviewers: [],
    target: "pr_comment",
    allowCommentTarget: true,
    authenticatedAuthor: true,
  });
  try {
    const outcome = await fixture.publish();
    expectConfirmedCiOffPublication(fixture, outcome, "pr_comment");
  } finally {
    fixture.database.close();
  }
});

test("CI-off publication without any previous CI snapshot publishes the current head once", async () => {
  const fixture = previousHeadCiOffFixture({
    authority: "assignment",
    title: "No prior snapshot",
    reviewBodyPrefix: "Current-head native review",
    event: "APPROVE",
    reviewId: 557,
    reviewState: "APPROVED",
    authorLogin: "another-user",
    requestedReviewers: ["owner"],
    target: "formal_review",
    previousSnapshot: false,
  });
  try {
    const outcome = await fixture.publish();
    expectConfirmedCiOffPublication(fixture, outcome, "formal_review");
  } finally {
    fixture.database.close();
  }
});

test("CI-off publication-only retry after a previous-head snapshot publishes once without a CI refresh", async () => {
  const fixture = previousHeadCiOffFixture({
    authority: "assignment",
    title: "Retry head",
    reviewBodyPrefix: "Current-head native review",
    event: "APPROVE",
    reviewId: 558,
    reviewState: "APPROVED",
    authorLogin: "another-user",
    requestedReviewers: ["owner"],
    target: "formal_review",
  });
  try {
    const deferred = await fixture.publish(fixture.job, { mutationAllowed: () => false });
    expect(deferred).toMatchObject({ kind: "deferred", code: "publication_prepost_transient" });
    expect(fixture.posts).toBe(0);
    expect(fixture.database.sqlite.query("SELECT state FROM review_publication_intents").get()).toEqual({
      state: "DEFERRED",
    });
    expect(
      fixture.database.sqlite.query("SELECT state, publication_target, post_fenced_at FROM action_reservations").get(),
    ).toEqual({ state: "DEFERRED", publication_target: null, post_fenced_at: null });
    expect(
      fixture.repositories.deferReviewJob(
        fixture.job.id,
        fixture.job.claimToken!,
        {
          kind: "retryable_lane_runtime_failure",
          code: "publication_prepost_transient",
          detail: { phase: "publication" },
          retry: "defer",
          phase: "publication",
        },
        "2000-01-01T00:00:00.000Z",
      ),
    ).toBeTrue();
    const retried = fixture.repositories.claimNextReviewJob();
    if (!retried?.claimToken) throw new Error("expected publication-only retry claim");
    expect(retried).toMatchObject({
      id: fixture.job.id,
      state: "RUNNING",
      evidenceEpoch: fixture.job.evidenceEpoch,
      requestEpoch: fixture.job.requestEpoch,
      ciFingerprint: fixture.job.ciFingerprint,
    });
    expect(fixture.database.sqlite.query("SELECT COUNT(*) AS count FROM ci_snapshots").get()).toEqual({ count: 1 });
    const outcome = await fixture.publish(retried);
    expectConfirmedCiOffPublication(fixture, outcome, "formal_review");
    expect(fixture.database.sqlite.query("SELECT COUNT(*) AS count FROM review_jobs").get()).toEqual({ count: 1 });
  } finally {
    fixture.database.close();
  }
});

test("CI-off publication rejects a genuine head change observed during preflight", async () => {
  const fixture = previousHeadCiOffFixture({
    authority: "assignment",
    title: "Preflight head change",
    reviewBodyPrefix: "Current-head native review",
    event: "APPROVE",
    reviewId: 559,
    reviewState: "APPROVED",
    authorLogin: "another-user",
    requestedReviewers: ["owner"],
    target: "formal_review",
  });
  try {
    fixture.github.headRefOid = "f".repeat(40);
    const outcome = await fixture.publish();
    expect(outcome).toMatchObject({ kind: "stale", code: "head_changed" });
    expect(fixture.posts).toBe(0);
    expect(
      fixture.database.sqlite.query("SELECT state, publication_target, post_fenced_at FROM action_reservations").get(),
    ).toEqual({ state: "RELEASED", publication_target: null, post_fenced_at: null });
    expect(fixture.database.sqlite.query("SELECT COUNT(*) AS count FROM ci_snapshots").get()).toEqual({ count: 1 });
  } finally {
    fixture.database.close();
  }
});

test("CI-off publication fence rejects a different-head request that arrives during preflight with a bounded reason", async () => {
  const fixture = previousHeadCiOffFixture({
    authority: "assignment",
    title: "Fence head change",
    reviewBodyPrefix: "Current-head native review",
    event: "APPROVE",
    reviewId: 560,
    reviewState: "APPROVED",
    authorLogin: "another-user",
    requestedReviewers: ["owner"],
    target: "formal_review",
  });
  try {
    const nextHead = "f".repeat(40);
    const outcome = await fixture.publish(fixture.job, {
      verifyMutationTarget: async () => {
        fixture.repositories.upsertReviewRequest({
          requestAuthority: "assignment",
          repositoryId: repository.id,
          pullRequestNumber: pr.number,
          headSha: nextHead,
          source: "poll",
          requestedAt: "2026-08-30T00:00:00.000Z",
          requestEpoch: "2026-08-30T00:00:00.000Z",
        });
        return "formal_review";
      },
    });
    expect(outcome).toMatchObject({
      kind: "stale",
      code: "head_changed",
      detail: { phase: "publication", code: "head_changed", error: "head changed" },
    });
    expect(fixture.posts).toBe(0);
    expect(
      fixture.database.sqlite.query("SELECT state, publication_target, post_fenced_at FROM action_reservations").get(),
    ).toEqual({ state: "RELEASED", publication_target: null, post_fenced_at: null });
    expect(fixture.database.sqlite.query("SELECT COUNT(*) AS count FROM ci_snapshots").get()).toEqual({ count: 1 });
  } finally {
    fixture.database.close();
  }
});

function withdrawnAssignmentCiOffFixture() {
  const fixture = previousHeadCiOffFixture({
    authority: "assignment",
    title: "Withdrawn assignment",
    reviewBodyPrefix: "Current-head native review",
    event: "COMMENT",
    reviewId: 570,
    reviewState: "COMMENTED",
    authorLogin: "another-user",
    requestedReviewers: [],
    target: "pr_comment",
    allowCommentTarget: true,
  });
  fixture.repositories.clearReviewRequest(
    repository.id,
    pr.number,
    "Review request is no longer active",
    fixture.currentHead,
    "assignment",
  );
  return fixture;
}

test("#460 #73 CI-off withdrawn assignment posts one COMMENT despite previous-head CI", async () => {
  const fixture = withdrawnAssignmentCiOffFixture();
  try {
    expect(fixture.database.sqlite.query("SELECT head_sha, cleared_at FROM review_requests").get()).toEqual({
      head_sha: fixture.currentHead,
      cleared_at: expect.any(String),
    });
    expectConfirmedCiOffPublication(fixture, await fixture.publish(), "pr_comment");
  } finally {
    fixture.database.close();
  }
});

test("#460 #73 CI-off withdrawn assignment rejects different-head CI during final preflight", async () => {
  await expectDifferentHeadCiDuringPreflightRejected(withdrawnAssignmentCiOffFixture(), "pr_comment");
});

test("CI-off publication rejects a newer different-head CI snapshot recorded during preflight", async () => {
  const fixture = previousHeadCiOffFixture({
    authority: "assignment",
    title: "CI cursor change",
    reviewBodyPrefix: "Current-head native review",
    event: "APPROVE",
    reviewId: 562,
    reviewState: "APPROVED",
    authorLogin: "another-user",
    requestedReviewers: ["owner"],
    target: "formal_review",
  });
  await expectDifferentHeadCiDuringPreflightRejected(fixture, "formal_review");
});

async function expectDifferentHeadCiDuringPreflightRejected(
  fixture: ReturnType<typeof previousHeadCiOffFixture>,
  target: "formal_review" | "pr_comment",
) {
  try {
    const outcome = await fixture.publish(fixture.job, {
      verifyMutationTarget: async () => {
        fixture.repositories.recordCiSnapshot(
          repository.id,
          pr.number,
          "f".repeat(40),
          "PASSED",
          undefined,
          false,
          ciFingerprint,
          {
            reviewConfigId,
            policyDigest,
            ...ciProof("SUCCESS", "SATISFIED"),
          },
        );
        return target;
      },
    });
    expect(outcome).toMatchObject({
      kind: "stale",
      code: "head_changed",
      detail: { phase: "publication", code: "head_changed", error: "head changed" },
    });
    expect(fixture.posts).toBe(0);
    expect(
      fixture.database.sqlite.query("SELECT state, publication_target, post_fenced_at FROM action_reservations").get(),
    ).toEqual({ state: "RELEASED", publication_target: null, post_fenced_at: null });
    expect(fixture.database.sqlite.query("SELECT COUNT(*) AS count FROM ci_snapshots").get()).toEqual({ count: 2 });
  } finally {
    fixture.database.close();
  }
}

test("CI-off publication preflight CI ordering publishes once when delayed previous-head and current-head snapshots arrive", async () => {
  const fixture = previousHeadCiOffFixture({
    authority: "assignment",
    title: "Preflight snapshot ordering",
    reviewBodyPrefix: "Current-head native review",
    event: "APPROVE",
    reviewId: 565,
    reviewState: "APPROVED",
    authorLogin: "another-user",
    requestedReviewers: ["owner"],
    target: "formal_review",
  });
  try {
    const outcome = await fixture.publish(fixture.job, {
      verifyMutationTarget: async () => {
        for (const observedHead of [fixture.previousHead, fixture.currentHead]) {
          fixture.repositories.recordCiSnapshot(
            repository.id,
            pr.number,
            observedHead,
            "PASSED",
            undefined,
            false,
            ciFingerprint,
            {
              reviewConfigId,
              policyDigest,
              ...ciProof("SUCCESS", "SATISFIED"),
            },
          );
        }
        expect(
          fixture.database.sqlite.query("SELECT head_sha FROM ci_snapshots ORDER BY rowid DESC LIMIT 1").get(),
        ).toEqual({ head_sha: fixture.currentHead });
        expect(
          fixture.database.sqlite.query("SELECT head_sha FROM review_requests WHERE cleared_at IS NULL").get(),
        ).toEqual({ head_sha: fixture.currentHead });
        const current = await fixture.api.getPullRequest(pr);
        expect(current.headRefOid).toBe(fixture.currentHead);
        return "formal_review";
      },
    });
    expect(outcome).toMatchObject({
      kind: "published",
      code: "publication_confirmed",
      publication: { publication: "formal_review" },
    });
    expect(fixture.posts).toBe(1);
    expect(
      fixture.database.sqlite
        .query("SELECT state, post_fenced_at IS NOT NULL AS fenced FROM action_reservations")
        .get(),
    ).toEqual({ state: "CONFIRMED", fenced: 1 });
    expect(fixture.database.sqlite.query("SELECT COUNT(*) AS count FROM ci_snapshots").get()).toEqual({ count: 3 });
  } finally {
    fixture.database.close();
  }
});

test("CI-off publication preflight CI ordering rejects a flip back to the previous head with no POST", async () => {
  const fixture = previousHeadCiOffFixture({
    authority: "assignment",
    title: "Preflight snapshot flip",
    reviewBodyPrefix: "Current-head native review",
    event: "APPROVE",
    reviewId: 566,
    reviewState: "APPROVED",
    authorLogin: "another-user",
    requestedReviewers: ["owner"],
    target: "formal_review",
  });
  try {
    const outcome = await fixture.publish(fixture.job, {
      verifyMutationTarget: async () => {
        for (const observedHead of [fixture.currentHead, fixture.previousHead]) {
          fixture.repositories.recordCiSnapshot(
            repository.id,
            pr.number,
            observedHead,
            "PASSED",
            undefined,
            false,
            ciFingerprint,
            {
              reviewConfigId,
              policyDigest,
              ...ciProof("SUCCESS", "SATISFIED"),
            },
          );
        }
        expect(
          fixture.database.sqlite.query("SELECT head_sha FROM ci_snapshots ORDER BY rowid DESC LIMIT 1").get(),
        ).toEqual({ head_sha: fixture.previousHead });
        const current = await fixture.api.getPullRequest(pr);
        expect(current.headRefOid).toBe(fixture.currentHead);
        return "formal_review";
      },
    });
    expect(outcome).toMatchObject({
      kind: "stale",
      code: "head_changed",
      detail: { phase: "publication", code: "head_changed", error: "head changed" },
    });
    expect(fixture.posts).toBe(0);
    expect(
      fixture.database.sqlite.query("SELECT state, publication_target, post_fenced_at FROM action_reservations").get(),
    ).toEqual({ state: "RELEASED", publication_target: null, post_fenced_at: null });
    expect(fixture.database.sqlite.query("SELECT COUNT(*) AS count FROM ci_snapshots").get()).toEqual({ count: 3 });
  } finally {
    fixture.database.close();
  }
});

test("CI-off publication fence reports a revoked claim with a bounded reason and no POST", async () => {
  const fixture = previousHeadCiOffFixture({
    authority: "assignment",
    title: "Revoked claim",
    reviewBodyPrefix: "Current-head native review",
    event: "APPROVE",
    reviewId: 561,
    reviewState: "APPROVED",
    authorLogin: "another-user",
    requestedReviewers: ["owner"],
    target: "formal_review",
  });
  try {
    const outcome = await fixture.publish(fixture.job, {
      verifyMutationTarget: async () => {
        fixture.database.sqlite
          .query("UPDATE review_jobs SET claim_token = ? WHERE id = ?")
          .run("reclaimed-worker-token", fixture.job.id);
        return "formal_review";
      },
    });
    expect(outcome).toMatchObject({
      kind: "stale",
      code: "request_not_active",
      detail: { phase: "publication", code: "request_not_active", error: "publication claim is no longer live" },
    });
    expect(fixture.posts).toBe(0);
    expect(
      fixture.database.sqlite.query("SELECT state, publication_target, post_fenced_at FROM action_reservations").get(),
    ).toEqual({ state: "RELEASED", publication_target: null, post_fenced_at: null });
  } finally {
    fixture.database.close();
  }
});

test("CI-on strict publication still rejects a newer compatible CI snapshot from a different head", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const job = setupPublicationAuthority(repositories);
    repositories.recordCiSnapshot(repository.id, pr.number, "f".repeat(40), "PASSED", undefined, false, ciFingerprint, {
      reviewConfigId,
      policyDigest,
      ...ciProof("SUCCESS", "SATISFIED"),
    });
    let posts = 0;
    const api = gateway(async (args) => {
      if (args.includes("POST")) posts += 1;
      return { exitCode: 0, stdout: "{}", stderr: "" };
    });
    const outcome = await publishReview("APPROVED", dependencies(repositories, job, v2Body(job, "APPROVED"), api));
    expect(outcome).toMatchObject({
      kind: "deferred",
      code: "publication_prepost_transient",
      detail: {
        phase: "publication",
        code: "publication_prepost_transient",
        error: "required CI evidence is no longer current",
      },
    });
    expect(posts).toBe(0);
  } finally {
    database.close();
  }
});

test("CI-off publication fence does not classify a duplicate same-head publication as head_changed", async () => {
  const fixture = previousHeadCiOffFixture({
    authority: "assignment",
    title: "Duplicate same-head",
    reviewBodyPrefix: "Current-head native review",
    event: "APPROVE",
    reviewId: 563,
    reviewState: "APPROVED",
    authorLogin: "another-user",
    requestedReviewers: ["owner"],
    target: "formal_review",
  });
  try {
    const priorMarker = "prior same-head publication free text";
    const priorIdentity = { ...fixture.identity, verdict: "CHANGES_REQUESTED" as const };
    const priorBody = `${priorMarker}\n${publicationMarkerV2(priorIdentity)}`;
    const sourceSnapshotDigest = "e".repeat(64);
    const acceptedSynthesisDigest = "f".repeat(64);
    const prior = fixture.repositories.materializePublicationIntentV2({
      ...priorIdentity,
      body: priorBody,
      publisherUserId: "123",
      publisherHost: "github.com",
      sourceSnapshotDigest,
      acceptedSynthesisDigest,
      nativeAuthority: {
        jobId: fixture.job.id,
        jobClaimToken: fixture.job.claimToken!,
        sourceSnapshotDigest,
        acceptedSynthesisDigest,
        bodyDigest: publicationBodyDigestV2(priorBody),
      },
    });
    const reservation = fixture.repositories.reservePublicationIntentV2(prior.intentId, prior.actionId, {
      jobId: fixture.job.id,
      jobEpoch: fixture.job.evidenceEpoch!,
      jobClaimToken: fixture.job.claimToken!,
    });
    if (!reservation) throw new Error("expected prior same-head publication reservation");
    expect(
      fixture.repositories.fencePublicationV2({
        intentId: prior.intentId,
        actionId: prior.actionId,
        identityDigest: prior.identityDigest,
        actionKey: publicationActionKeyV2(priorIdentity),
        bodyDigest: publicationBodyDigestV2(priorBody),
        claimToken: reservation.claimToken,
        target: "formal_review",
        publisherUserId: "123",
        publisherHost: "github.com",
      }),
    ).toBeTrue();
    const outcome = await fixture.publish();
    expect(outcome).not.toMatchObject({ code: "head_changed" });
    expect(JSON.stringify(outcome)).not.toContain("head_changed");
    expect(JSON.stringify(outcome)).not.toContain(priorMarker);
    expect(fixture.posts).toBe(0);
  } finally {
    fixture.database.close();
  }
});

test("CI-off publication fence does not expose an external exception message in its bounded error", async () => {
  const fixture = previousHeadCiOffFixture({
    authority: "assignment",
    title: "External publication exception",
    reviewBodyPrefix: "Current-head native review",
    event: "APPROVE",
    reviewId: 564,
    reviewState: "APPROVED",
    authorLogin: "another-user",
    requestedReviewers: ["owner"],
    target: "formal_review",
  });
  try {
    const raw = "raw external diagnostic: /tmp/private-secret";
    const outcome = await fixture.publish(fixture.job, {
      mutationAllowed: () => {
        throw new Error(raw);
      },
    });
    expect(outcome).toMatchObject({ kind: "deferred", code: "publication_prepost_transient" });
    expect(JSON.stringify(outcome)).not.toContain(raw);
    expect(JSON.stringify(outcome)).not.toContain("/tmp/private-secret");
    expect(fixture.posts).toBe(0);
  } finally {
    fixture.database.close();
  }
});
