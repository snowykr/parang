import { expect, test } from "bun:test";
import { canonicalizeJson, sha256Hex } from "../src/contracts/canonical.js";
import type { GhGateway } from "../src/github-user/gh-gateway.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { publishVerdict, reconcilePublishedVerdict } from "../src/github-user/publisher.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import { makeDescriptionSnapshotKey, publicationMarkerV2 } from "../src/storage/repository-types.js";
import { publishReview } from "../src/workers/publication.js";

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

function setupPublicationAuthority(repositories: Repositories) {
  repositories.upsertRepository(repository);
  repositories.upsertReviewRequest({
    repositoryId: repository.id,
    pullRequestNumber: pr.number,
    headSha,
    source: "poll",
    requestedAt: requestEpoch,
    requestEpoch,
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
      requestEpoch,
      ciFingerprint,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
    },
    false,
    false,
    0,
    ciFingerprint,
  );
  if (!queued) throw new Error("expected publication job to be queued");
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
    verifyUser: async () => ({ login: "owner" }),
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
  for (const [target, allowDraft, endpoint] of [
    ["formal_review", false, "/pulls/7/reviews"],
    ["pr_comment", true, "/issues/7/comments"],
  ] as const) {
    const events: string[] = [];
    const api = gateway(async (args) => {
      events.push(args.includes("POST") ? "post" : "read");
      expect(args[1]).toContain(endpoint);
      return { exitCode: 0, stdout: "{}", stderr: "" };
    });
    await publishVerdict(
      api,
      "APPROVED",
      pr,
      `body\n<!-- parang:publisher-fence:${target} -->`,
      allowDraft,
      async () => {
        events.push("select");
        return target;
      },
      (selected) => {
        events.push(`fence:${selected}`);
      },
    );
    expect(events).toEqual(["select", `fence:${target}`, "post"]);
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

test("sealed-target reconciliation reads only that endpoint and never posts", async () => {
  const endpoints: string[] = [];
  const body = "body\n<!-- parang:sealed-target -->";
  const api = gateway(async (args) => {
    endpoints.push(args[1] ?? "");
    return { exitCode: 0, stdout: JSON.stringify([{ body, user: { login: "owner" } }]), stderr: "" };
  });
  await expect(reconcilePublishedVerdict(api, "formal_review", "APPROVED", pr, body)).resolves.toEqual({
    kind: "NOT_OBSERVED",
  });
  expect(endpoints).toEqual(["repos/acme/widget/pulls/7/reviews"]);
});

test("incomplete sealed-target reads remain inconclusive", async () => {
  const api = gateway(async () => {
    throw new Error("visibility lag");
  });
  await expect(
    reconcilePublishedVerdict(api, "pr_comment", "APPROVED", pr, "body\n<!-- parang:lag -->"),
  ).resolves.toMatchObject({ kind: "INCONCLUSIVE" });
});

test("invalid sealed reconciliation targets fail closed before GitHub reads", async () => {
  let reads = 0;
  const api = gateway(async () => {
    reads += 1;
    return { exitCode: 0, stdout: "[]", stderr: "" };
  });
  await expect(
    reconcilePublishedVerdict(api, "invalid" as never, "APPROVED", pr, "body\n<!-- parang:invalid-target -->"),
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

test("safe mode before the synchronous fence defers with zero POST invocations", async () => {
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

test("native authority mismatch and owner confirmation reject before intent, action, or GitHub POST", async () => {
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
    const invalidNative = {
      ...dependencies(repositories, job, body, api),
      channel: "review" as const,
      sourceTreeId: "tree-a",
      sourceSnapshotDigest: "e".repeat(64),
      acceptedSynthesisDigest: "f".repeat(64),
      sourceAuthority: {
        schemaVersion: 1,
        treeId: "tree-a",
        sourceTreeId: "tree-b",
        sourceSnapshotDigest: "e".repeat(64),
        acceptedSynthesisDigest: "f".repeat(64),
        verdict: "OWNER_CONFIRMATION_REQUIRED",
      },
    } as any;
    await expect(publishReview("APPROVED", invalidNative)).resolves.toMatchObject({ kind: "stale" });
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
