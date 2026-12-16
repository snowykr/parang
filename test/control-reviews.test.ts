import { expect, spyOn, test } from "bun:test";
import { canonicalizeJson, sha256Hex } from "../src/contracts/canonical.js";
import { createControlService } from "../src/control/service.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import type { DashboardControl } from "../src/http/dashboard.js";
import { ComputeEnvironmentStore } from "../src/storage/compute-environments.js";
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
import { markLocalReady } from "./fixtures/compute-environment.js";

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

function enqueue(repositories: Repositories, repositoryId: string, pullRequestNumber: number, head = headSha) {
  repositories.insertOrGetReviewDescriptionSnapshot({
    repositoryId,
    pullRequestNumber,
    headSha: head,
    baseSha,
    observedDescriptionDigest: basicDescription.observedDescriptionDigest,
    projectionDigest: basicDescription.projection.projectionDigest,
    projection: basicDescription.projection,
  });
  const created = repositories.recordCiAndEnqueue(repositoryId, pullRequestNumber, head, "PASSED", undefined, {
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
    requestAuthority: "assignment",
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
  markLocalReady(repositories);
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
    markLocalReady(repositories);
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
      latestAttempt: { number: 1, state: "COMPLETED", verdict: "APPROVED" },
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
    markLocalReady(repositories);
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

test("review show and status expose only fixed remote pre-start codes, not diagnostics", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = repository("remote-retry", "acme", "remote-retry");
    repositories.upsertRepository(configured);
    const job = enqueue(repositories, configured.id, 7);
    const reader = createControlReviewReader(database);
    const forbidden = () => {
      throw new Error("Unexpected mutation");
    };
    const service = createControlService(
      new Proxy({} as DashboardControl, { get: forbidden }),
      { list: () => [configured], add: forbidden, remove: forbidden, status: forbidden },
      reader,
    );
    const secret = "credential=private-token";
    for (const code of [
      "remote_not_started",
      "remote_drained_without_result",
      "remote_prestart_retry_exhausted",
      "remote_source_unreadable",
    ]) {
      database.sqlite
        .query("UPDATE review_jobs SET completion_code = ?, error = ? WHERE id = ?")
        .run(code, secret, job.id);
      const show = await service.execute("review.show", { jobId: job.id });
      const status = await service.execute("review.status", { url: "https://github.com/acme/remote-retry/pull/7" });
      expect(show).toMatchObject({ id: job.id, completionCode: code });
      expect(status).toMatchObject({ currentJob: { id: job.id, completionCode: code } });
      expect(JSON.stringify({ show, status })).not.toContain(secret);
    }
    database.sqlite.query("UPDATE review_jobs SET completion_code = ? WHERE id = ?").run(secret, job.id);
    const show = await service.execute("review.show", { jobId: job.id });
    const status = await service.execute("review.status", { url: "https://github.com/acme/remote-retry/pull/7" });
    expect(show).not.toHaveProperty("completionCode");
    expect(JSON.stringify({ show, status })).not.toContain(secret);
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

test("manual readmission projects only the current evidence epoch without changing settled history", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const old = requestPublication(repositories, database, 102, false);
    expect(
      repositories.releasePublicationReservationV2(old.intentId, old.actionId, old.reservationClaimToken),
    ).toBeTrue();
    repositories.failReviewJob(old.id, old.claimToken, "settled attempt failed");
    const run = database.sqlite.query("SELECT * FROM review_runs WHERE id = ?").get(old.claimToken);
    const oldEpoch = database.sqlite
      .query<{ evidence_epoch: string }, [string]>("SELECT evidence_epoch FROM review_runs WHERE id = ?")
      .get(old.claimToken)?.evidence_epoch;
    if (!oldEpoch) throw new Error("Expected old evidence epoch");
    const action = database.sqlite.query("SELECT * FROM action_reservations WHERE id = ?").get(old.actionId);
    const reader = createControlReviewReader(database);
    expect(reader.get(old.id)?.latestAttempt).toEqual({ number: 1, state: "FAILED", verdict: null });
    const description = createDescriptionObservationV1({ title: "Publication", body: "Review publication fence" });
    const fingerprint = sha256Hex(canonicalizeJson({ headSha, status: "PASSED", running: false }));
    const admitted = repositories.admitReviewIngress("manual", "fresh-projection", "fresh-projection-payload", () =>
      repositories.enqueueReviewForPassedHead(
        "fenced-102",
        102,
        headSha,
        {
          baseSha,
          reviewConfigId,
          policyDigest,
          requestEpoch: "2026-10-14T00:00:00.000Z",
          ciFingerprint: fingerprint,
          observedDescriptionDigest: description.observedDescriptionDigest,
          projectionDigest: description.projection.projectionDigest,
        },
        undefined,
        true,
        0,
        "manual",
      ),
    );
    expect(admitted).toMatchObject({ id: old.id, state: "QUEUED", requestAuthority: "manual" });
    expect(admitted?.evidenceEpoch).not.toBe(oldEpoch);
    const queued = reader.get(old.id);
    if (!queued) throw new Error("Expected readmitted review");
    expect(queued).not.toHaveProperty("latestAttempt");
    expect(queued).not.toHaveProperty("publication");
    expect(queued).not.toHaveProperty("publicationState");
    expect(queued.cancellation).toEqual({ kind: "queued", queuedAt: queued.requestedAt, afterAttempt: 1 });
    expect(reader.list({ repositoryId: "fenced-102" })).toEqual([queued]);
    // Isolate the current-epoch predicate from capacity: only preparation is unavailable.
    const eligibility = spyOn(ComputeEnvironmentStore.prototype, "listEligible").mockReturnValue([
      { ...repositories.computeEnvironments.get("local")!, id: "remote" },
    ]);
    const preparations = spyOn(ComputeEnvironmentStore.prototype, "remotePreparations").mockReturnValue({
      repositoryIds: ["fenced-102"],
      hasRoom: () => false,
    });
    try {
      expect(reader.get(old.id)?.waitReason).toBe("Waiting for repository source preparation.");
    } finally {
      preparations.mockRestore();
      eligibility.mockRestore();
    }
    const forbidden = () => {
      throw new Error("Read only");
    };
    const configured = repository("fenced-102", "acme", "fenced-102");
    const service = createControlService(
      new Proxy({} as DashboardControl, { get: forbidden }),
      { list: () => [configured], add: forbidden, remove: forbidden, status: forbidden },
      reader,
    );
    expect(await service.execute("review.show", { jobId: old.id })).toEqual(queued);
    const status = await service.execute("review.status", { url: "https://github.com/acme/fenced-102/pull/102" });
    expect(status).toMatchObject({ currentJob: queued });
    expect((status as { currentJob: object }).currentJob).not.toHaveProperty("latestAttempt");
    const current = repositories.claimNextReviewJob();
    expect(current).toMatchObject({ id: old.id, state: "RUNNING" });
    expect(reader.get(old.id)?.latestAttempt).toEqual({ number: 2, state: "RUNNING", verdict: null });
    expect(database.sqlite.query("SELECT * FROM review_runs WHERE id = ?").get(old.claimToken)).toEqual(run);
    expect(database.sqlite.query("SELECT * FROM action_reservations WHERE id = ?").get(old.actionId)).toEqual(action);
  } finally {
    database.close();
  }
});

test("legacy null epochs fail closed rather than identifying a current attempt", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository("legacy-epoch", "acme", "legacy-epoch"));
    const job = enqueue(repositories, "legacy-epoch", 7);
    database.sqlite.query("UPDATE review_jobs SET evidence_epoch = NULL WHERE id = ?").run(job.id);
    database.sqlite
      .query(`INSERT INTO review_runs (id, job_id, attempt, state, started_at, verdict, evidence_epoch)
      VALUES ('legacy-run', ?, 1, 'COMPLETED', '2026-10-01T00:00:00.000Z', 'APPROVED', NULL)`)
      .run(job.id);
    const reader = createControlReviewReader(database);
    const legacy = reader.get(job.id);
    expect(legacy).not.toHaveProperty("latestAttempt");
    expect(legacy?.cancellation).toMatchObject({ kind: "queued", afterAttempt: 1 });
    database.sqlite.query("UPDATE review_jobs SET evidence_epoch = ? WHERE id = ?").run("new-epoch", job.id);
    expect(reader.get(job.id)).not.toHaveProperty("latestAttempt");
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
    markLocalReady(repositories);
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
    markLocalReady(repositories);
    const liveClaim = repositories.claimNextReviewJob();
    if (!liveClaim?.claimToken) throw new Error("Expected running review claim");
    const stale = enqueue(repositories, "cancellation", 3);
    database.sqlite.query("UPDATE review_jobs SET priority = 10 WHERE id = ?").run(stale.id);
    const staleClaim = repositories.claimNextReviewJob();
    if (!staleClaim?.claimToken) throw new Error("Expected second running review claim");
    const terminal = enqueue(repositories, "cancellation", 4);
    database.sqlite
      .query("UPDATE review_jobs SET state = 'COMPLETED', finished_at = ? WHERE id = ?")
      .run("2026-10-13T00:00:10.000Z", terminal.id);
    const fenced = requestPublication(repositories, database, 99, true);
    // Corrupt the old claim only after live admission: an unmatched claim correctly blocks new starts.
    database.sqlite.query("UPDATE review_jobs SET claim_token = 'stale-claim-token' WHERE id = ?").run(stale.id);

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

test("same-millisecond CI heads follow durable append order rather than lexical SHA", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = repository("same-ms", "Acme", "Widget");
    repositories.upsertRepository(configured);
    const older = enqueue(repositories, configured.id, 7, "a".repeat(40));
    database.sqlite.query("UPDATE review_jobs SET state = 'COMPLETED' WHERE id = ?").run(older.id);
    const current = enqueue(repositories, configured.id, 7, "f".repeat(40));
    database.sqlite
      .query("UPDATE ci_snapshots SET observed_at = '2026-10-24T00:00:00.000Z' WHERE repository_id = ?")
      .run(configured.id);
    const reader = createControlReviewReader(database);
    expect(reader.observedHead(configured.id, 7)).toMatchObject({ sha: current.headSha, source: "ci_observation" });
    const forbidden = () => {
      throw new Error("Status is read only");
    };
    const service = createControlService(
      new Proxy({} as DashboardControl, { get: forbidden }),
      { list: () => [configured], add: forbidden, remove: forbidden, status: forbidden },
      reader,
    );
    expect(
      await service.execute("review.status", { url: "https://github.com/acme/widget/pull/7", limit: 1, offset: 1 }),
    ).toMatchObject({
      disposition: "queued",
      observedHead: { sha: current.headSha },
      currentJob: { id: current.id },
      history: { jobs: [{ id: older.id }] },
    });
    markLocalReady(repositories);
    const claim = repositories.claimNextReviewJob();
    expect(claim?.id).toBe(current.id);
    expect(await service.execute("review.status", { url: "https://github.com/acme/widget/pull/7" })).toMatchObject({
      disposition: "active",
      currentJob: { id: current.id },
    });
  } finally {
    database.close();
  }
});

test("cross-source same-millisecond heads are ambiguous regardless of insertion order", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = repository("ambiguous", "Acme", "Widget");
    repositories.upsertRepository(configured);
    const timestamp = "2026-10-24T00:00:00.000Z";
    const requestHead = "a".repeat(40);
    const ciHead = "f".repeat(40);
    const reader = createControlReviewReader(database);
    const forbidden = () => {
      throw new Error("Status is read only");
    };
    const service = createControlService(
      new Proxy({} as DashboardControl, { get: forbidden }),
      { list: () => [configured], add: forbidden, remove: forbidden, status: forbidden },
      reader,
    );
    const insertRequest = (number: number, head: string) =>
      database.sqlite
        .query(
          "INSERT INTO review_requests (repository_id, pull_request_number, head_sha, source, observed_at) VALUES (?, ?, ?, 'poll', ?)",
        )
        .run(configured.id, number, head, timestamp);
    const insertCi = (number: number, head: string) =>
      database.sqlite
        .query(
          "INSERT INTO ci_snapshots (id, repository_id, pull_request_number, head_sha, status, observed_at) VALUES (?, ?, ?, ?, 'PASSED', ?)",
        )
        .run(`${number}-${head}`, configured.id, number, head, timestamp);
    for (const number of [7, 8]) {
      const job = enqueue(repositories, configured.id, number, ciHead);
      database.sqlite.query("UPDATE review_jobs SET ci_snapshot_id = NULL WHERE id = ?").run(job.id);
      database.sqlite
        .query("DELETE FROM ci_snapshots WHERE repository_id = ? AND pull_request_number = ?")
        .run(configured.id, number);
      database.sqlite
        .query("UPDATE review_jobs SET requested_at = '2099-01-01T00:00:00.000Z' WHERE id = ?")
        .run(job.id);
      if (number === 7) {
        insertRequest(number, requestHead);
        insertCi(number, ciHead);
      } else {
        insertCi(number, ciHead);
        insertRequest(number, requestHead);
      }
      const before = database.sqlite.query("SELECT total_changes() AS count").get();
      expect(reader.observedHead(configured.id, number)).toEqual({
        sha: null,
        observedAt: timestamp,
        source: "ambiguous",
      });
      expect(
        await service.execute("review.status", { url: `https://github.com/acme/widget/pull/${number}`, limit: 1 }),
      ).toMatchObject({
        disposition: "ambiguous_head",
        observedHead: { sha: null, observedAt: timestamp, source: "ambiguous" },
        currentJob: null,
        latestJob: { id: job.id },
        history: { jobs: [{ id: job.id }], hasMore: false },
      });
      expect(database.sqlite.query("SELECT total_changes() AS count").get()).toEqual(before);
    }

    const equalJob = enqueue(repositories, configured.id, 9, ciHead);
    database.sqlite
      .query("UPDATE ci_snapshots SET observed_at = ? WHERE repository_id = ? AND pull_request_number = 9")
      .run(timestamp, configured.id);
    insertRequest(9, ciHead.toUpperCase());
    expect(await service.execute("review.status", { url: "https://github.com/acme/widget/pull/9" })).toMatchObject({
      disposition: "queued",
      observedHead: { sha: ciHead.toUpperCase(), source: "request_observation" },
      currentJob: { id: equalJob.id },
    });

    insertRequest(11, requestHead);
    insertCi(11, ciHead);
    insertCi(11, requestHead);
    expect(reader.observedHead(configured.id, 11)).toEqual({
      sha: requestHead,
      observedAt: timestamp,
      source: "request_observation",
    });
    expect(await service.execute("review.status", { url: "https://github.com/acme/widget/pull/11" })).toMatchObject({
      disposition: "registered_no_review",
      currentJob: null,
    });

    const previous = enqueue(repositories, configured.id, 10, requestHead);
    database.sqlite.query("UPDATE review_jobs SET state = 'COMPLETED' WHERE id = ?").run(previous.id);
    const fallback = enqueue(repositories, configured.id, 10, ciHead);
    database.sqlite
      .query("UPDATE review_jobs SET requested_at = ? WHERE repository_id = ? AND pull_request_number = 10")
      .run(timestamp, configured.id);
    database.sqlite
      .query("UPDATE review_jobs SET ci_snapshot_id = NULL WHERE repository_id = ? AND pull_request_number = 10")
      .run(configured.id);
    database.sqlite
      .query("DELETE FROM ci_snapshots WHERE repository_id = ? AND pull_request_number = 10")
      .run(configured.id);
    expect(reader.observedHead(configured.id, 10)).toMatchObject({ sha: ciHead, source: "accepted_job" });
    expect(await service.execute("review.status", { url: "https://github.com/acme/widget/pull/10" })).toMatchObject({
      disposition: "queued",
      currentJob: { id: fallback.id },
    });
  } finally {
    database.close();
  }
});

test("control review history preserves unknown hosts without matching them to public or Enterprise URLs", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const legacy = repository("legacy", "Acme", "Legacy");
    const publicRepo = repository("public", "Acme", "Public");
    const enterprise = { ...repository("enterprise-port", "Acme", "Enterprise"), githubHost: "ghe.example:8443" };
    for (const configured of [legacy, publicRepo, enterprise]) repositories.upsertRepository(configured);
    const legacyJob = enqueue(repositories, legacy.id, 7);
    const publicJob = enqueue(repositories, publicRepo.id, 7);
    const enterpriseJob = enqueue(repositories, enterprise.id, 7);
    database.sqlite.query("UPDATE repositories SET github_host = NULL WHERE id = ?").run(legacy.id);

    const reader = createControlReviewReader(database);
    expect(reader.repository("github.com", "acme", "legacy")).toBeNull();
    expect(reader.repository("ghe.example:8443", "acme", "legacy")).toBeNull();
    expect(reader.repository("github.com", "acme", "public")).toMatchObject({ id: publicRepo.id });
    expect(reader.repository("ghe.example:8443", "acme", "enterprise")).toMatchObject({ id: enterprise.id });
    expect(reader.repository("ghe.example:8444", "acme", "enterprise")).toBeNull();
    expect(reader.repository("GHE.EXAMPLE:8443", "acme", "enterprise")).toBeNull();
    expect(reader.get(legacyJob.id)).toMatchObject({ id: legacyJob.id, pullRequestUrl: null });
    expect(reader.get(publicJob.id)).toMatchObject({ pullRequestUrl: "https://github.com/Acme/Public/pull/7" });
    expect(reader.get(enterpriseJob.id)).toMatchObject({
      pullRequestUrl: "https://ghe.example:8443/Acme/Enterprise/pull/7",
    });
    expect(reader.list({}).map((job) => job.id)).toEqual(
      expect.arrayContaining([legacyJob.id, publicJob.id, enterpriseJob.id]),
    );

    const controls = {
      submitReview: () => ({
        status: "accepted" as const,
        repositoryId: legacy.id,
        repositoryHost: "github.com",
        pullRequestNumber: 7,
      }),
    } as unknown as DashboardControl;
    const service = createControlService(
      controls,
      { list: () => [legacy, publicRepo, enterprise], add: () => undefined, remove: () => false, status: () => ({}) },
      reader,
    );
    expect(await service.execute("review.show", { jobId: legacyJob.id })).toMatchObject({ pullRequestUrl: null });
    expect(await service.execute("review.list", { repositoryId: legacy.id })).toMatchObject([
      { id: legacyJob.id, pullRequestUrl: null },
    ]);
    expect(await service.execute("review.status", { url: "https://github.com/acme/legacy/pull/7" })).toMatchObject({
      registration: "not_registered",
      currentJob: null,
      history: { jobs: [] },
    });
    expect(await service.execute("review.status", { url: "https://github.com/acme/public/pull/7" })).toMatchObject({
      registration: "registered",
      currentJob: { id: publicJob.id },
    });
    expect(
      await service.execute("review.status", { url: "https://ghe.example:8443/acme/enterprise/pull/7" }),
    ).toMatchObject({
      registration: "registered",
      currentJob: { id: enterpriseJob.id },
    });
    await expect(
      service.execute("review.status", { url: "https://ghe.example:8444/acme/enterprise/pull/7" }),
    ).rejects.toMatchObject({ code: "USAGE" });
    expect(await service.execute("review.request", { url: "https://github.com/acme/legacy/pull/7" })).toMatchObject({
      outcome: "accepted",
      jobs: [],
    });
  } finally {
    database.close();
  }
});

test("PR status selects observed head independently of bounded historic pages without mutations", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = repository("status", "Acme", "Widget");
    repositories.upsertRepository(configured);
    const reader = createControlReviewReader(database);
    const forbidden = () => {
      throw new Error("Status must not invoke controls or mutations");
    };
    const controls = new Proxy({} as DashboardControl, { get: forbidden });
    const service = createControlService(
      controls,
      { list: () => [configured], add: forbidden, remove: forbidden, status: forbidden },
      reader,
    );
    const status = (limit = 1, offset = 0) =>
      service.execute("review.status", { url: "https://github.com/acme/widget/pull/7/", limit, offset }) as Promise<{
        disposition: string;
        observedHead: { sha: string; source: string } | null;
        currentJob: { id: string; state: string } | null;
        latestJob: { id: string } | null;
        history: { jobs: { id: string }[]; hasMore: boolean };
        repository: string;
      }>;
    expect((await status()).disposition).toBe("never_seen");
    const enterprise = { ...repository("enterprise", "Acme", "Enterprise"), githubHost: "github.example.com" };
    repositories.upsertRepository(enterprise);
    enqueue(repositories, enterprise.id, 7);
    database.sqlite.query("UPDATE review_jobs SET state = 'COMPLETED' WHERE repository_id = ?").run(enterprise.id);
    expect(await service.execute("review.status", { url: "https://github.com/acme/enterprise/pull/7" })).toMatchObject({
      registration: "not_registered",
      disposition: "never_seen",
      currentJob: null,
    });
    expect(
      await service.execute("review.status", { url: "https://github.example.com/acme/enterprise/pull/7" }),
    ).toMatchObject({ registration: "registered", disposition: "completed", repositoryId: enterprise.id });
    const heads = ["a".repeat(40), "c".repeat(40), "d".repeat(40)];
    const ids: string[] = [];
    for (const [index, head] of heads.entries()) {
      const created = enqueue(repositories, configured.id, 7, head);
      ids.push(created.id);
      database.sqlite
        .query("UPDATE review_jobs SET state = 'COMPLETED', requested_at = ? WHERE id = ?")
        .run(`2026-10-13T00:00:0${index}.000Z`, created.id);
      database.sqlite
        .query("UPDATE ci_snapshots SET observed_at = ? WHERE repository_id = ? AND head_sha = ?")
        .run(`2026-10-13T00:00:0${index}.000Z`, configured.id, head);
    }
    // A later retry/queue timestamp is not an observation of a historic head.
    database.sqlite.query("UPDATE review_jobs SET requested_at = '2099-01-01T00:00:00Z' WHERE id = ?").run(ids[0]!);
    expect(await status()).toMatchObject({
      repository: "Acme/Widget",
      disposition: "completed",
      observedHead: { sha: heads[2], source: "ci_observation" },
      currentJob: { id: ids[2] },
      latestJob: { id: ids[0] },
      history: { jobs: [{ id: ids[0] }], hasMore: true },
    });
    expect(await status(1, 2)).toMatchObject({
      currentJob: { id: ids[2] },
      history: { jobs: [{ id: ids[1] }], hasMore: false },
    });
    expect(await status(1, 500)).toMatchObject({ currentJob: { id: ids[2] }, history: { jobs: [], hasMore: false } });
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: configured.id,
      pullRequestNumber: 7,
      headSha: "f".repeat(40),
      source: "poll",
      requestedAt: "2026-10-14T00:00:00Z",
    });
    database.sqlite.query("UPDATE review_requests SET observed_at = '2026-10-14T00:00:00Z'").run();
    expect(await status()).toMatchObject({
      disposition: "stale_head",
      currentJob: null,
      observedHead: { sha: "f".repeat(40) },
    });
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: configured.id,
      pullRequestNumber: 9,
      headSha: heads[2]!,
      source: "poll",
    });
    expect(await service.execute("review.status", { url: "https://github.com/acme/widget/pull/9" })).toMatchObject({
      registration: "registered",
      disposition: "registered_no_review",
      currentJob: null,
    });
    database.sqlite
      .query("UPDATE ci_snapshots SET observed_at = '2099-01-02T00:00:00Z' WHERE repository_id = ? AND head_sha = ?")
      .run(configured.id, heads[2]!);
    for (const [state, disposition] of [
      ["RUNNING", "active"],
      ["QUEUED", "queued"],
      ["FAILED", "failed"],
      ["CANCELLED", "stopped"],
      ["COMPLETED", "completed"],
    ] as const) {
      database.sqlite.query("UPDATE review_jobs SET state = ? WHERE id = ?").run(state, ids[2]!);
      expect((await status()).disposition).toBe(disposition);
    }
    const before = database.sqlite.query("SELECT total_changes() AS count").get();
    await status();
    expect(database.sqlite.query("SELECT total_changes() AS count").get()).toEqual(before);
    for (const input of [
      { url: "https://github.com/acme/widget/pull/7", limit: 0 },
      { url: "https://github.com/acme/widget/pull/7", offset: -1 },
      { url: "https://evil.test/acme/widget/pull/7" },
      { url: "https://github.com/acme/widget/pull/-7" },
    ]) {
      await expect(service.execute("review.status", input)).rejects.toMatchObject({ code: "USAGE" });
    }
  } finally {
    database.close();
  }
});

test("#370 review show and status name a failed required CI wait with the card's copy", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = { ...repository("ci-wait", "acme", "ci-wait"), requirePassedCi: true };
    repositories.upsertRepository(configured);
    // The Overview projects an automatic queued job only beside its active review request.
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: configured.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
    });
    const job = enqueue(repositories, configured.id, 7);
    const forbidden = () => {
      throw new Error("Review reads must not invoke controls or mutations");
    };
    const service = createControlService(
      new Proxy({} as DashboardControl, { get: forbidden }),
      { list: () => [configured], add: forbidden, remove: forbidden, status: forbidden },
      createControlReviewReader(database),
    );
    const waitReason = "Waiting for required CI to pass; the review starts when it does.";
    const show = () => service.execute("review.show", { jobId: job.id }) as Promise<Record<string, unknown>>;
    const status = () =>
      service.execute("review.status", { url: "https://github.com/acme/ci-wait/pull/7" }) as Promise<{
        disposition: string;
        currentJob: Record<string, unknown> | null;
      }>;
    const record = (
      ciStatus: "PENDING" | "PASSED" | "FAILED",
      running = false,
      approvalWaiting = false,
      policy = { reviewConfigId, policyDigest },
    ) =>
      repositories.recordCiSnapshot(
        configured.id,
        7,
        headSha,
        ciStatus,
        undefined,
        running,
        undefined,
        { ...policy, displayCiObservedAt: new Date().toISOString() },
        approvalWaiting,
      );
    const confirm = (sha: string) => {
      const read = repositories.captureDashboardHeadRead(configured.id, 7);
      expect(repositories.commitDashboardHeadRead(configured.id, 7, read, sha)).toBe(true);
    };
    const card = () =>
      repositories
        .dashboardStatus()
        .cards.find((item) => item.repositoryId === configured.id && item.pullRequestNumber === 7);
    const expectNoReason = async () => {
      expect(await show()).toMatchObject({ id: job.id, state: "QUEUED" });
      expect(await show()).not.toHaveProperty("waitReason");
      const current = await status();
      expect(current.disposition).toBe("queued");
      expect(current.currentJob).toMatchObject({ id: job.id, state: "QUEUED" });
      expect(current.currentJob).not.toHaveProperty("waitReason");
    };
    const expectReason = async () => {
      expect(card()).toMatchObject({
        kind: "QUEUED",
        lane: "Inactive",
        jobId: job.id,
        gate: { kind: "CI_FAILED", tag: "CI FAILED", copy: waitReason },
        copy: waitReason,
      });
      const before = database.sqlite.query("SELECT total_changes() AS count").get();
      const shown = await show();
      expect(shown).toMatchObject({
        id: job.id,
        state: "QUEUED",
        cancellable: true,
        cancellation: { kind: "queued" },
        waitReason,
      });
      expect(await status()).toMatchObject({
        disposition: "queued",
        currentJob: { id: job.id, state: "QUEUED", cancellable: true, waitReason },
      });
      expect(database.sqlite.query("SELECT total_changes() AS count").get()).toEqual(before);
      // The CLI row repeats the card's human description rather than a code of its own.
      expect(shown.waitReason).toBe((card() as { copy?: string } | undefined)?.copy);
    };

    await expectNoReason();
    record("FAILED");
    confirm(headSha);
    await expectReason();
    const reasons = async () => {
      const current = card();
      if (current?.kind !== "QUEUED") throw new Error("expected queued review");
      return [current.waitReason, (await show()).waitReason, (await status()).currentJob?.waitReason];
    };
    database.sqlite.query("UPDATE repositories SET managed = 0 WHERE id = ?").run(configured.id);
    const paused = await reasons();
    database.sqlite.query("UPDATE repositories SET managed = 1 WHERE id = ?").run(configured.id);
    database.sqlite.exec("SAVEPOINT legacy");
    database.sqlite.query("UPDATE review_jobs SET projection_digest = NULL WHERE id = ?").run(job.id);
    await expectNoReason();
    database.sqlite.exec("ROLLBACK TO legacy; RELEASE legacy");
    repositories.computeEnvironments.setAdmissionHold("operator_pause", true);
    expect(await reasons()).toEqual([undefined, undefined, undefined]);
    repositories.computeEnvironments.setAdmissionHold("operator_pause", false);
    database.sqlite
      .query("UPDATE review_jobs SET retry_not_before = '2000-01-01T00:00:00.000Z' WHERE id = ?")
      .run(job.id);
    const elapsed = await reasons();
    expect({ paused, elapsed }).toEqual({
      paused: [undefined, undefined, undefined],
      elapsed: [waitReason, waitReason, waitReason],
    });
    await expectReason();
    expect(card()).not.toHaveProperty("retryNotBefore");
    database.sqlite.query("UPDATE review_jobs SET retry_not_before = NULL WHERE id = ?").run(job.id);
    // Checks that are still running are not a settled failure.
    record("FAILED", true);
    await expectNoReason();
    // An approval hold is named by its badge only; it has no separate wait reason.
    record("PENDING", false, true);
    await expectNoReason();
    // Another policy's observation is not current evidence.
    record("FAILED", false, false, { reviewConfigId: "1".repeat(64), policyDigest });
    await expectNoReason();
    record("FAILED");
    await expectReason();
    record("PASSED");
    await expectNoReason();
    record("FAILED");
    await expectReason();
    // A force-push confirmed by a newer read leaves the still-queued old job without a current reason.
    const newerHead = "e".repeat(40);
    const late = repositories.captureDashboardHeadRead(configured.id, 7);
    confirm(newerHead);
    expect(repositories.commitDashboardHeadRead(configured.id, 7, late, headSha)).toBe(false);
    await expectNoReason();
    // The newer head's request then supersedes the old job itself; it is no longer current.
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: configured.id,
      pullRequestNumber: 7,
      headSha: newerHead,
      source: "poll",
    });
    expect(await show()).toMatchObject({ id: job.id, state: "CANCELLED", completionCode: "head_changed" });
    expect(await show()).not.toHaveProperty("waitReason");
    expect(await status()).toMatchObject({ currentJob: null });
  } finally {
    database.close();
  }
});
