import { expect, test } from "bun:test";
import { canonicalizeJson, sha256Hex } from "../src/contracts/canonical.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { createControlReviewReader } from "../src/storage/control-reviews.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import {
  makeDescriptionSnapshotKey,
  publicationActionKeyV2,
  publicationBodyDigestV2,
  publicationMarkerV2,
} from "../src/storage/repository-types.js";
import { runOneReview } from "../src/workers/scheduler.js";

const headSha = "a".repeat(40);
const baseSha = "b".repeat(40);
const reviewConfigId = "c".repeat(64);
const policyDigest = "d".repeat(64);
const basicDescription = createDescriptionObservationV1({
  title: "Control review",
  body: "Safe read projection fixture",
});

function repository(id: string, owner: string, name: string) {
  return {
    id,
    provider: "github" as const,
    externalId: `${owner}/${name}`,
    owner,
    name,
    defaultBranch: "main",
    enabled: true,
    githubHost: "github.com",
    reviewConfigId,
    policyDigest,
    requirePassedCi: false,
  };
}

function enqueue(repositories: Repositories, repositoryId: string, pullRequestNumber: number) {
  repositories.insertOrGetReviewDescriptionSnapshot({
    repositoryId,
    pullRequestNumber,
    headSha,
    baseSha,
    observedDescriptionDigest: basicDescription.observedDescriptionDigest,
    projectionDigest: basicDescription.projection.projectionDigest,
    projection: basicDescription.projection,
  });
  const created = repositories.recordCiAndEnqueue(repositoryId, pullRequestNumber, headSha, "PASSED", undefined, {
    baseSha,
    reviewConfigId,
    policyDigest,
    observedDescriptionDigest: basicDescription.observedDescriptionDigest,
    projectionDigest: basicDescription.projection.projectionDigest,
  });
  if (!created) throw new Error("Expected review job to be queued");
  return created;
}

function requestPublication(
  repositories: Repositories,
  database: ParangDatabase,
  pullRequestNumber: number,
  fenced: boolean,
) {
  const configured = repository(`fenced-${pullRequestNumber}`, "acme", `fenced-${pullRequestNumber}`);
  repositories.upsertRepository(configured);
  const requestEpoch = "2026-10-13T00:00:00.000Z";
  const description = createDescriptionObservationV1({ title: "Publication", body: "Review publication fence" });
  repositories.upsertReviewRequest({
    repositoryId: configured.id,
    pullRequestNumber,
    headSha,
    source: "poll",
    requestedAt: requestEpoch,
    requestEpoch,
  });
  const descriptionSnapshotKey = makeDescriptionSnapshotKey({
    repositoryId: configured.id,
    pullRequestNumber,
    headSha,
    baseSha,
    observedDescriptionDigest: description.observedDescriptionDigest,
  });
  repositories.insertOrGetReviewDescriptionSnapshot({
    repositoryId: configured.id,
    pullRequestNumber,
    headSha,
    baseSha,
    observedDescriptionDigest: description.observedDescriptionDigest,
    projectionDigest: description.projection.projectionDigest,
    projection: description.projection,
  });
  const ciFingerprint = sha256Hex(canonicalizeJson({ headSha, status: "PASSED", running: false }));
  const queued = repositories.recordCiAndEnqueue(
    configured.id,
    pullRequestNumber,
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
  if (!queued) throw new Error("Expected publication review job to be queued");
  database.sqlite.query("UPDATE review_jobs SET priority = 50 WHERE id = ?").run(queued.id);
  const job = repositories.claimNextReviewJob();
  if (!job?.claimToken || !job.evidenceEpoch || !job.requestEpoch || !job.ciFingerprint) {
    throw new Error("Expected exact live claim for publication fence");
  }
  const identity = {
    channel: "ci_failure" as const,
    repositoryId: configured.id,
    pullRequestNumber,
    headSha,
    baseSha,
    verdict: "APPROVED" as const,
    evidenceEpoch: job.evidenceEpoch,
    requestEpoch: job.requestEpoch,
    ciFingerprint: job.ciFingerprint,
    reviewConfigId,
    policyDigest,
    observedDescriptionDigest: description.observedDescriptionDigest,
    projectionDigest: description.projection.projectionDigest,
    descriptionSnapshotKey,
  };
  const body = `Review\n${publicationMarkerV2(identity)}`;
  const action = repositories.materializePublicationIntentV2({
    ...identity,
    body,
    publisherUserId: "12345",
    publisherLogin: "reviewer",
    publisherHost: configured.githubHost,
  });
  const reservation = repositories.reservePublicationIntentV2(action.intentId, action.actionId, {
    jobId: job.id,
    jobEpoch: job.evidenceEpoch,
    jobClaimToken: job.claimToken,
  });
  if (!reservation) throw new Error("Expected publication reservation");
  if (
    fenced &&
    !repositories.fencePublicationV2({
      intentId: action.intentId,
      actionId: action.actionId,
      identityDigest: action.identityDigest,
      actionKey: publicationActionKeyV2(identity),
      bodyDigest: publicationBodyDigestV2(body),
      publisherUserId: "12345",
      publisherHost: configured.githubHost,
      claimToken: reservation.claimToken,
      target: "formal_review",
    })
  )
    throw new Error("Expected publication fence");
  return {
    id: job.id,
    claimToken: job.claimToken,
    intentId: action.intentId,
    actionId: action.actionId,
    reservationClaimToken: reservation.claimToken,
  };
}

test("control review reads expose completed jobs independently of dashboard feeds and redact errors", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository("acme/widget", "acme", "widget"));
    const completed = enqueue(repositories, "acme/widget", 7);
    const completionClaim = repositories.claimNextReviewJob();
    if (!completionClaim?.claimToken) throw new Error("Expected claim for completed review fixture");
    repositories.completeReviewJob(completed.id, completionClaim.claimToken, "APPROVED", { code: "review_completed" });
    database.sqlite
      .query("UPDATE review_jobs SET completion_code = 'completed_publication' WHERE id = ?")
      .run(completed.id);

    const secret = "arbitrary error containing credential=private-token";
    const failed = enqueue(repositories, "acme/widget", 8);
    const failureClaim = repositories.claimNextReviewJob();
    if (!failureClaim?.claimToken) throw new Error("Expected claim for failed review fixture");
    const unknownCode = "unreviewed_failure_category";
    const unknownDetail = { phase: "controller", code: unknownCode, error: secret } as const;
    repositories.failReviewJob(failed.id, failureClaim.claimToken, secret, unknownDetail, {
      kind: "runtime_failure",
      code: unknownCode,
      detail: unknownDetail,
      retry: "none",
      phase: "controller",
    });

    const reader = createControlReviewReader(database);
    const result = reader.get(completed.id);
    if (result === undefined) throw new Error("Expected completed review projection");
    expect(result).toMatchObject({
      id: completed.id,
      state: "COMPLETED",
      completionCode: "completed_publication",
      startedAt: expect.any(String),
      finishedAt: expect.any(String),
      cancellable: false,
      cancellation: null,
    });
    expect(reader.list({ repositoryId: "acme/widget", state: "COMPLETED" })).toEqual([result]);
    const encoded = JSON.stringify(reader.get(failed.id));
    expect(encoded).not.toContain(secret);
    expect(encoded).not.toContain("claimToken");
    expect(reader.get(failed.id)).not.toHaveProperty("completionCode");
  } finally {
    database.close();
  }
});

test("control review reads expose safe scheduler failures without their credential-bearing errors", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository("scheduler-failure", "acme", "scheduler-failure"));
    const queued = enqueue(repositories, "scheduler-failure", 9);
    const secret = "credential=private-token";
    await expect(
      runOneReview(repositories, async () => {
        throw new Error(secret);
      }),
    ).rejects.toThrow(secret);

    const reader = createControlReviewReader(database);
    expect(reader.get(queued.id)).toMatchObject({
      id: queued.id,
      state: "FAILED",
      completionCode: "runtime_failure",
    });
    expect(reader.list({ state: "FAILED" })).toMatchObject([{ id: queued.id, completionCode: "runtime_failure" }]);
    expect(JSON.stringify(reader.get(queued.id))).not.toContain(secret);
    expect(JSON.stringify(reader.list({ state: "FAILED" }))).not.toContain(secret);
  } finally {
    database.close();
  }
});

test("publication projections report release and omit observed absence without lifting its cancellation fence", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const released = requestPublication(repositories, database, 100, false);
    expect(
      repositories.releasePublicationReservationV2(
        released.intentId,
        released.actionId,
        released.reservationClaimToken,
      ),
    ).toBeTrue();

    const reader = createControlReviewReader(database);
    expect(reader.get(released.id)).toMatchObject({ publicationState: "RELEASED" });
    expect(reader.list({}).find((job) => job.id === released.id)).toMatchObject({ publicationState: "RELEASED" });

    const absent = requestPublication(repositories, database, 101, true);
    expect(repositories.markPublicationPostAmbiguousV2(absent.intentId, absent.actionId, "formal_review")).toBeTrue();
    const firstObservation = repositories.claimPublicationReconciliationWork(1)[0];
    if (!firstObservation) throw new Error("Expected first publication reconciliation observation");
    expect(
      repositories.applyPublicationReconciliationObservation({
        ...firstObservation,
        observation: "NOT_OBSERVED",
      }),
    ).toBe("inconclusive");

    database.sqlite
      .query("UPDATE action_reservations SET updated_at = ? WHERE id = ?")
      .run("2000-01-01T00:00:00.000Z", absent.actionId);
    const secondObservation = repositories.claimPublicationReconciliationWork(1)[0];
    if (!secondObservation) throw new Error("Expected quiescent publication reconciliation observation");
    expect(
      repositories.applyPublicationReconciliationObservation({
        ...secondObservation,
        observation: "NOT_OBSERVED",
      }),
    ).toBe("absent");

    const retrievedAbsent = reader.get(absent.id);
    if (!retrievedAbsent) throw new Error("Expected absent publication review projection");
    expect(retrievedAbsent).not.toHaveProperty("publicationState");
    expect(retrievedAbsent).toMatchObject({ cancellation: null, cancellable: false });
    const listedAbsent = reader.list({}).find((job) => job.id === absent.id);
    if (!listedAbsent) throw new Error("Expected absent publication in review list");
    expect(listedAbsent).not.toHaveProperty("publicationState");
    expect(listedAbsent).toMatchObject({ cancellation: null, cancellable: false });
  } finally {
    database.close();
  }
});

test("control review filters are applied before stable pagination", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository("repo-a", "acme", "alpha"));
    repositories.upsertRepository(repository("repo-b", "acme", "beta"));
    const rows = [
      { id: "repo-a", pr: 1, state: "QUEUED", at: "2026-10-13T00:00:01.000Z" },
      { id: "repo-a", pr: 2, state: "COMPLETED", at: "2026-10-13T00:00:02.000Z" },
      { id: "repo-b", pr: 3, state: "COMPLETED", at: "2026-10-13T00:00:03.000Z" },
      { id: "repo-a", pr: 4, state: "COMPLETED", at: "2026-10-13T00:00:04.000Z" },
    ];
    for (const row of rows) {
      const created = enqueue(repositories, row.id, row.pr);
      database.sqlite
        .query("UPDATE review_jobs SET state = ?, requested_at = ? WHERE id = ?")
        .run(row.state, row.at, created.id);
    }

    const reader = createControlReviewReader(database);
    expect(reader.list({ repositoryId: "repo-a", state: "COMPLETED", limit: 1 })[0]?.pullRequestNumber).toBe(4);
    expect(reader.list({ repositoryId: "repo-a", state: "COMPLETED", limit: 1, offset: 1 })[0]?.pullRequestNumber).toBe(
      2,
    );
    expect(
      reader
        .list({ repositoryId: "repo-b", state: "COMPLETED", pullRequestNumber: 3 })
        .map((job) => job.pullRequestNumber),
    ).toEqual([3]);
  } finally {
    database.close();
  }
});

test("control review direct lookup reaches beyond default list window and pagination advances", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository("many", "acme", "many"));
    let firstId = "";
    let lastId = "";
    for (let pullRequestNumber = 1; pullRequestNumber <= 205; pullRequestNumber += 1) {
      const created = enqueue(repositories, "many", pullRequestNumber);
      if (pullRequestNumber === 1) firstId = created.id;
      lastId = created.id;
      database.sqlite
        .query("UPDATE review_jobs SET requested_at = ? WHERE id = ?")
        .run(new Date(Date.UTC(2026, 9, 13, 0, 0, 0, pullRequestNumber)).toISOString(), created.id);
    }
    const firstClaim = repositories.claimNextReviewJob();
    if (!firstClaim?.claimToken || firstClaim.id !== firstId) throw new Error("Expected oldest review to be claimed");
    repositories.completeReviewJob(firstId, firstClaim.claimToken, "APPROVED", { code: "review_completed" });

    const reader = createControlReviewReader(database);
    expect(reader.list({}).length).toBe(200);
    expect(reader.list({}).some((job) => job.id === firstId)).toBe(false);
    expect(reader.list({ limit: 500 }).length).toBe(205);
    expect(reader.list({ limit: 10, offset: 10 })[0]?.pullRequestNumber).toBe(195);
    expect(reader.get(firstId)?.state).toBe("COMPLETED");
    expect(reader.get(lastId)?.pullRequestNumber).toBe(205);
  } finally {
    database.close();
  }
});

test("cancellation identities require live exact claims or pristine queues and stop at publication fences", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository("cancellation", "acme", "cancel"));
    const queued = enqueue(repositories, "cancellation", 1);
    const live = enqueue(repositories, "cancellation", 2);
    database.sqlite.query("UPDATE review_jobs SET priority = 10 WHERE id = ?").run(live.id);
    const liveClaim = repositories.claimNextReviewJob();
    if (!liveClaim?.claimToken) throw new Error("Expected running review claim");
    const stale = enqueue(repositories, "cancellation", 3);
    database.sqlite.query("UPDATE review_jobs SET priority = 10 WHERE id = ?").run(stale.id);
    const staleClaim = repositories.claimNextReviewJob();
    if (!staleClaim?.claimToken) throw new Error("Expected second running review claim");
    database.sqlite.query("UPDATE review_jobs SET claim_token = 'stale-claim-token' WHERE id = ?").run(stale.id);
    const terminal = enqueue(repositories, "cancellation", 4);
    database.sqlite
      .query("UPDATE review_jobs SET state = 'COMPLETED', finished_at = ? WHERE id = ?")
      .run("2026-10-13T00:00:10.000Z", terminal.id);
    const fenced = requestPublication(repositories, database, 99, true);

    const reader = createControlReviewReader(database);
    const queuedProjection = reader.get(queued.id);
    if (queuedProjection === undefined) throw new Error("Expected queued review projection");
    expect(queuedProjection.cancellation).toEqual({
      kind: "queued",
      queuedAt: queuedProjection.requestedAt,
      afterAttempt: 0,
    });
    expect(reader.get(live.id)?.cancellation).toEqual({ kind: "execution", attempt: 1 });
    expect(reader.get(stale.id)?.cancellation).toBeNull();
    expect(reader.get(terminal.id)?.cancellation).toBeNull();
    expect(reader.get(fenced.id)).toMatchObject({
      publicationState: "AMBIGUOUS",
      cancellation: null,
      cancellable: false,
    });
    const encoded = JSON.stringify(reader.get(live.id));
    expect(encoded).not.toContain(liveClaim.claimToken);
    expect(encoded).not.toContain(staleClaim.claimToken);
    expect(encoded).not.toContain(fenced.claimToken);
    expect(encoded).not.toContain("claim_token");
  } finally {
    database.close();
  }
});
