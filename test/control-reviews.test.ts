import { expect, spyOn, test } from "bun:test";
import { createDashboardControls } from "../src/cli/daemon/run.js";
import type { RepositoryCliApi } from "../src/cli/repository-api.js";
import { canonicalizeJson, sha256Hex } from "../src/contracts/canonical.js";
import { createControlService } from "../src/control/service.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import type { DashboardControl } from "../src/http/dashboard.js";
import { ComputeEnvironmentStore } from "../src/storage/compute-environments.js";
import { createControlReviewReader } from "../src/storage/control-reviews.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import {
  type DashboardReviewExecution,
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
const passingCiProof = {
  ciEvaluatorVersion: 1 as const,
  rollupState: "SUCCESS" as const,
  ciPolicyResult: "SATISFIED" as const,
};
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
  const created = repositories.recordCiAndEnqueue(
    repositoryId,
    pullRequestNumber,
    head,
    "PASSED",
    undefined,
    {
      baseSha,
      reviewConfigId,
      policyDigest,
      observedDescriptionDigest: basicDescription.observedDescriptionDigest,
      projectionDigest: basicDescription.projection.projectionDigest,
    },
    false,
    false,
    0,
    undefined,
    { reviewConfigId, policyDigest, ...passingCiProof },
  );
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
    { reviewConfigId, policyDigest, ...passingCiProof },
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
    expect(reader.get(old.id)?.latestAttempt).toEqual({
      number: 1,
      state: "FAILED",
      verdict: null,
      environmentId: "local",
      environmentLabel: "Local",
    });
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
    expect(reader.get(old.id)?.latestAttempt).toEqual({
      number: 2,
      state: "RUNNING",
      verdict: null,
      environmentId: "local",
      environmentLabel: "Local",
    });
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

test("#370 review show and status omit waitReason for a failed required CI wait", async () => {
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
    const failedCopy = "CI failed.";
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
        {
          ...policy,
          ...(ciStatus === "PASSED" ? passingCiProof : {}),
          displayCiObservedAt: new Date().toISOString(),
        },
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
    const expectFailed = async () => {
      expect(card()).toMatchObject({
        kind: "QUEUED",
        lane: "Inactive",
        jobId: job.id,
        gate: { kind: "CI_FAILED", tag: "CI FAILED", copy: failedCopy },
        copy: failedCopy,
      });
      expect(card()).not.toHaveProperty("waitReason");
      const before = database.sqlite.query("SELECT total_changes() AS count").get();
      const shown = await show();
      expect(shown).toMatchObject({
        id: job.id,
        state: "QUEUED",
        cancellable: true,
        cancellation: { kind: "queued" },
      });
      expect(shown).not.toHaveProperty("waitReason");
      const current = await status();
      expect(current).toMatchObject({
        disposition: "queued",
        currentJob: { id: job.id, state: "QUEUED", cancellable: true },
      });
      expect(current.currentJob).not.toHaveProperty("waitReason");
      expect(database.sqlite.query("SELECT total_changes() AS count").get()).toEqual(before);
    };

    await expectNoReason();
    record("FAILED");
    confirm(headSha);
    await expectFailed();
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
      elapsed: [undefined, undefined, undefined],
    });
    await expectFailed();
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
    await expectFailed();
    record("PASSED");
    await expectNoReason();
    record("FAILED");
    await expectFailed();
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

test("#440 a settled failed required CI CLI read skips environment projection and keeps the actual error", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = { ...repository("ci-wait-projection", "acme", "ci-wait-projection"), requirePassedCi: true };
    repositories.upsertRepository(configured);
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: configured.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
    });
    const job = enqueue(repositories, configured.id, 7);
    markLocalReady(repositories);
    repositories.recordCiSnapshot(configured.id, 7, headSha, "FAILED", undefined, false, undefined, {
      reviewConfigId,
      policyDigest,
      displayCiObservedAt: new Date().toISOString(),
    });
    const headRead = repositories.captureDashboardHeadRead(configured.id, 7);
    expect(repositories.commitDashboardHeadRead(configured.id, 7, headRead, headSha)).toBe(true);
    const actualError = "actual review failure detail";
    database.sqlite.query("UPDATE review_jobs SET error = ? WHERE id = ?").run(actualError, job.id);
    const failedRun = `failed-run-${job.id}`;
    database.sqlite
      .query(
        `INSERT INTO review_runs (id, job_id, attempt, state, started_at, finished_at, error, evidence_epoch, request_epoch)
        SELECT ?, id, 1, 'FAILED', requested_at, requested_at, ?, evidence_epoch, request_epoch FROM review_jobs WHERE id = ?`,
      )
      .run(failedRun, actualError, job.id);
    database.sqlite
      .query(
        "INSERT INTO remote_attempt_first_failures (run_id, stage, reason, recorded_at) VALUES (?, 'inventory', 'source_response_timeout', ?)",
      )
      .run(failedRun, new Date().toISOString());
    const forbidden = () => {
      throw new Error("Review reads must not invoke controls or mutations");
    };
    const service = createControlService(
      new Proxy({} as DashboardControl, { get: forbidden }),
      { list: () => [configured], add: forbidden, remove: forbidden, status: forbidden },
      createControlReviewReader(database),
    );
    const card = repositories
      .dashboardStatus()
      .cards.find((item) => item.repositoryId === configured.id && item.pullRequestNumber === 7);
    expect(card).toMatchObject({
      kind: "QUEUED",
      lane: "Inactive",
      jobId: job.id,
      gate: { kind: "CI_FAILED", tag: "CI FAILED", copy: "CI failed." },
      tag: "CI FAILED",
      copy: "CI failed.",
      error: actualError,
      firstFailure: { stage: "inventory", reason: "source_response_timeout" },
    });
    expect(card).not.toHaveProperty("waitReason");

    const listEligible = spyOn(ComputeEnvironmentStore.prototype, "listEligible");
    const remotePreparations = spyOn(ComputeEnvironmentStore.prototype, "remotePreparations");
    const queries = spyOn(database.sqlite, "query");
    try {
      const shown = (await service.execute("review.show", { jobId: job.id })) as Record<string, unknown>;
      expect(shown).toMatchObject({ id: job.id, state: "QUEUED" });
      expect(shown).not.toHaveProperty("waitReason");
      const listed = (await service.execute("review.list", { repositoryId: configured.id })) as Record<
        string,
        unknown
      >[];
      expect(listed).toHaveLength(1);
      expect(listed[0]).toMatchObject({ id: job.id, state: "QUEUED" });
      expect(listed[0]).not.toHaveProperty("waitReason");
      const current = (await service.execute("review.status", {
        url: "https://github.com/acme/ci-wait-projection/pull/7",
      })) as { disposition: string; currentJob: Record<string, unknown> | null };
      expect(current).toMatchObject({
        disposition: "queued",
        currentJob: { id: job.id, state: "QUEUED" },
      });
      expect(current.currentJob).not.toHaveProperty("waitReason");

      expect(listEligible).not.toHaveBeenCalled();
      expect(remotePreparations).not.toHaveBeenCalled();
      const projectionSql = queries.mock.calls
        .map(([sql]) => sql)
        .filter((sql) =>
          /compute_environment_observations|compute_environment_reservations|compute_environment_host_key_candidates|compute_environment_probe_requests|remote_worktree_custody/.test(
            sql,
          ),
        );
      expect(projectionSql).toEqual([]);
    } finally {
      queries.mockRestore();
      remotePreparations.mockRestore();
      listEligible.mockRestore();
    }
  } finally {
    database.close();
  }
});

function readOnlyService(database: ParangDatabase, configured: ReturnType<typeof repository>) {
  const forbidden = () => {
    throw new Error("Read only");
  };
  return createControlService(
    new Proxy({} as DashboardControl, { get: forbidden }),
    { list: () => [configured], add: forbidden, remove: forbidden, status: forbidden },
    createControlReviewReader(database),
  );
}

function totalChanges(database: ParangDatabase) {
  return database.sqlite.query("SELECT total_changes() AS count").get();
}

test("#329 review show, list and status carry the latest attempt's environment like the Reviews projection", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = repository("placed", "acme", "placed");
    repositories.upsertRepository(configured);
    const job = enqueue(repositories, configured.id, 7);
    markLocalReady(repositories);
    const claim = repositories.claimNextReviewJob();
    if (claim?.id !== job.id || !claim.claimToken) throw new Error("Expected claim for placed review fixture");
    repositories.completeReviewJob(job.id, claim.claimToken, "APPROVED", { code: "review_completed" });
    database.sqlite.query("UPDATE review_runs SET environment_id = 'local' WHERE job_id = ?").run(job.id);
    // The label is read from the environment, not copied onto the attempt.
    database.sqlite.query("UPDATE compute_environments SET label = 'Laptop lane' WHERE id = 'local'").run();
    const service = readOnlyService(database, configured);

    // The dashboard Reviews feed already names the environment of this attempt.
    expect(repositories.dashboardReviewExecutions().find((execution) => execution.jobId === job.id)).toMatchObject({
      attempt: 1,
      environmentId: "local",
      environmentLabel: "Laptop lane",
    });
    const latestAttempt = {
      number: 1,
      state: "COMPLETED",
      verdict: "APPROVED",
      environmentId: "local",
      environmentLabel: "Laptop lane",
    };
    const before = totalChanges(database);
    expect(
      ((await service.execute("review.show", { jobId: job.id })) as { latestAttempt?: unknown }).latestAttempt,
    ).toEqual(latestAttempt);
    expect(await service.execute("review.list", { repositoryId: configured.id })).toMatchObject([
      { id: job.id, latestAttempt },
    ]);
    expect(await service.execute("review.status", { url: "https://github.com/acme/placed/pull/7" })).toMatchObject({
      latestJob: { id: job.id, latestAttempt },
      history: { jobs: [{ id: job.id, latestAttempt }] },
    });
    expect(totalChanges(database)).toEqual(before);

    // An attempt without a recorded environment does not borrow one.
    database.sqlite.query("UPDATE review_runs SET environment_id = NULL WHERE job_id = ?").run(job.id);
    const unplaced = (
      (await service.execute("review.show", { jobId: job.id })) as {
        latestAttempt?: { number: number; environmentId?: string | null; environmentLabel?: string | null };
      }
    ).latestAttempt;
    expect(unplaced).toMatchObject({ number: 1, state: "COMPLETED", verdict: "APPROVED" });
    expect(unplaced?.environmentId ?? null).toBeNull();
    expect(unplaced?.environmentLabel ?? null).toBeNull();
  } finally {
    database.close();
  }
});

test("#329 review attempts pages every durable attempt through the sanitized Reviews projection", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const alpha = repository("repo-a", "acme", "alpha");
    const beta = repository("repo-b", "acme", "beta");
    repositories.upsertRepository(alpha);
    repositories.upsertRepository(beta);
    const many = enqueue(repositories, alpha.id, 1);
    const pair = enqueue(repositories, beta.id, 2);
    const secret = "credential=private-token";
    const base = Date.UTC(2026, 9, 13);
    const at = (milliseconds: number) => new Date(base + milliseconds).toISOString();
    const insert = database.sqlite.query(`INSERT INTO review_runs
      (id, job_id, attempt, state, started_at, finished_at, error, evidence_epoch, environment_id)
      SELECT ?, id, ?, ?, ?, ?, ?, evidence_epoch, ? FROM review_jobs WHERE id = ?`);
    // More attempts than the dashboard's latest-200 feed holds, all retained by one job.
    for (let attempt = 1; attempt <= 205; attempt += 1)
      insert.run(
        `many-${attempt}`,
        attempt,
        attempt % 2 === 0 ? "CANCELLED" : "FAILED",
        at(attempt * 10),
        at(attempt * 10 + 5),
        secret,
        attempt % 2 === 0 ? null : "local",
        many.id,
      );
    // Two attempts of one job, interleaved with the other job's attempts.
    insert.run("pair-1", 1, "FAILED", at(1_005), at(1_006), secret, "local", pair.id);
    insert.run("pair-2", 2, "COMPLETED", at(3_000), at(3_001), null, null, pair.id);
    const localLabel = repositories.computeEnvironments.get("local")?.label;
    if (localLabel === undefined) throw new Error("Expected the local compute environment");

    const service = readOnlyService(database, alpha);
    const attempts = async (input: Readonly<Record<string, unknown>>) =>
      (await service.execute("review.attempts", input)) as DashboardReviewExecution[];
    const key = (row: { readonly jobId: string; readonly attempt: number }) => `${row.jobId}#${row.attempt}`;
    const range = (from: number, to: number) =>
      Array.from({ length: from - to + 1 }, (_, index) => `${many.id}#${from - index}`);
    // Newest start first; job id and attempt order ties.
    const expected = [`${pair.id}#2`, ...range(205, 101), `${pair.id}#1`, ...range(100, 1)];
    const before = totalChanges(database);

    const all = await attempts({ limit: 500 });
    expect(all.map(key)).toEqual(expected);
    const pages = [
      ...(await attempts({ limit: 100 })),
      ...(await attempts({ limit: 100, offset: 100 })),
      ...(await attempts({ limit: 100, offset: 200 })),
    ];
    expect(pages).toEqual(all);
    expect((await attempts({ limit: 100, offset: 200 })).map(key)).toEqual(expected.slice(200));
    expect(await attempts({ limit: 10, offset: 207 })).toEqual([]);
    expect((await attempts({ jobId: many.id, limit: 500 })).map(key)).toEqual([...range(205, 1)]);
    expect((await attempts({ jobId: many.id, limit: 2, offset: 203 })).map(key)).toEqual([
      `${many.id}#2`,
      `${many.id}#1`,
    ]);
    expect((await attempts({ repositoryId: beta.id })).map(key)).toEqual([`${pair.id}#2`, `${pair.id}#1`]);
    expect((await attempts({ repositoryId: alpha.id, limit: 3 })).map(key)).toEqual(range(205, 203));
    expect(await attempts({ repositoryId: beta.id, jobId: many.id })).toEqual([]);

    // The same shared per-attempt projection as dashboard Reviews, without its latest-200 cap.
    const feed = repositories.dashboardReviewExecutions();
    expect(feed).toHaveLength(200);
    const dashboard = new Map(feed.map((execution) => [key(execution), execution]));
    const windowed = all.slice(0, 200);
    expect(windowed).toEqual(windowed.map((row) => dashboard.get(key(row))!));
    expect(all.find((row) => key(row) === `${pair.id}#1`)).toEqual({
      jobId: pair.id,
      repositoryId: beta.id,
      repositoryLabel: "acme/beta",
      environmentId: "local",
      environmentLabel: localLabel,
      pullRequestNumber: 2,
      pullRequestUrl: "https://github.com/acme/beta/pull/2",
      headSha,
      attempt: 1,
      state: "FAILED",
      startedAt: at(1_005),
      finishedAt: at(1_006),
      cancellable: false,
      summary: "Review execution failed.",
    });
    expect(all.find((row) => key(row) === `${pair.id}#2`)).not.toHaveProperty("environmentId");
    expect(all.find((row) => key(row) === `${many.id}#2`)).not.toHaveProperty("environmentLabel");

    // Retained rows carry no author until metadata is observed, then the latest observed author.
    expect(all.some((row) => Object.hasOwn(row, "authorLogin"))).toBeFalse();
    database.sqlite
      .query(
        "INSERT INTO pull_request_metadata (repository_id, pull_request_number, author_login, observed_at) VALUES (?, 2, 'octocat', ?)",
      )
      .run(beta.id, at(4_000));
    expect((await attempts({ repositoryId: beta.id })).map((row) => row.authorLogin)).toEqual(["octocat", "octocat"]);
    expect((await attempts({ jobId: many.id, limit: 1 }))[0]).not.toHaveProperty("authorLogin");

    const allowed = new Set([
      "jobId",
      "environmentId",
      "environmentLabel",
      "repositoryId",
      "repositoryLabel",
      "authorLogin",
      "pullRequestNumber",
      "pullRequestUrl",
      "headSha",
      "attempt",
      "state",
      "startedAt",
      "finishedAt",
      "cancellable",
      "summary",
      "outcomeCode",
      "firstFailure",
      "result",
    ]);
    for (const row of all) expect(Object.keys(row).filter((name) => !allowed.has(name))).toEqual([]);
    const encoded = JSON.stringify(all);
    expect(encoded).not.toContain(secret);
    expect(encoded).not.toContain("claimToken");
    expect(encoded).not.toContain("many-1");

    for (const input of [
      { limit: 0 },
      { limit: 501 },
      { limit: 1.5 },
      { limit: "10" },
      { offset: -1 },
      { offset: 1.5 },
      { repositoryId: "" },
      { repositoryId: " repo-a" },
      { jobId: "" },
      { jobId: 7 },
      { state: "FAILED" },
      { pullRequestNumber: 2 },
    ])
      await expect(attempts(input)).rejects.toMatchObject({ code: "USAGE" });
    // Reads do not write; only the metadata fixture above changed the database.
    expect((totalChanges(database) as { count: number }).count).toBe((before as { count: number }).count + 1);
  } finally {
    database.close();
  }
});

test("#329 review dismiss hides exactly one captured card identity per kind without lifecycle changes", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = repository("dismiss", "acme", "dismiss");
    repositories.upsertRepository(configured);
    const lifecycle = { list: async () => [configured] } as unknown as RepositoryCliApi;
    const controls = createDashboardControls(
      repositories,
      lifecycle,
      {} as Parameters<typeof createDashboardControls>[2],
    );
    const reader = createControlReviewReader(database);
    const service = createControlService(controls, lifecycle, reader);
    const dismiss = (input: Readonly<Record<string, unknown>>) => service.execute("review.dismiss", input);

    // Stopped: an operator stop of a running review.
    const stoppedJob = enqueue(repositories, configured.id, 12);
    markLocalReady(repositories);
    const claim = repositories.claimNextReviewJob();
    if (claim?.id !== stoppedJob.id) throw new Error("Expected claim for stopped card fixture");
    expect(repositories.cancelDashboardJob(stoppedJob.id, "cancelled_by_dashboard").outcome).toBe("cancelled");
    // Completed: a verified review of the current head.
    const completedHead = "1".repeat(40);
    const completedAt = new Date().toISOString();
    repositories.recordCompletedReviewSnapshot({
      repositoryId: configured.id,
      pullRequestNumber: 11,
      headSha: completedHead,
      status: "RESOLVED",
      reviewState: "CHANGES_REQUESTED",
      submittedAt: completedAt,
    });
    // Merged without a fix.
    const mergedHead = "3".repeat(40);
    repositories.recordCompletedReviewSnapshot({
      repositoryId: configured.id,
      pullRequestNumber: 13,
      headSha: mergedHead,
      status: "MERGED",
      reviewState: "CHANGES_REQUESTED",
      submittedAt: "2026-08-20T00:00:00.000Z",
    });

    type Card = Readonly<Record<string, unknown>> & { readonly kind: string; readonly pullRequestNumber: number };
    const card = async (pullRequestNumber: number) =>
      ((await service.execute("status", {})) as { cards: Card[] }).cards.find(
        (item) => item.repositoryId === configured.id && item.pullRequestNumber === pullRequestNumber,
      );
    // Identities are captured from status, exactly as the dashboard card carries them.
    const completedCard = await card(11);
    const stoppedCard = await card(12);
    expect(completedCard).toMatchObject({ kind: "COMPLETED", headSha: completedHead, submittedAt: completedAt });
    expect(stoppedCard).toMatchObject({ kind: "INACTIVE", jobId: stoppedJob.id });
    const mergedAt = "2026-08-20T00:00:00.000Z";
    expect(await card(13)).toMatchObject({ kind: "COMPLETED", headSha: mergedHead, submittedAt: mergedAt });
    if (typeof completedCard?.dismissalEpoch !== "string" || typeof stoppedCard?.stopToken !== "string")
      throw new Error("Expected status to expose dismissal identities");
    const completed = {
      repositoryId: configured.id,
      pullRequestNumber: 11,
      headSha: completedHead,
      submittedAt: completedAt,
      dismissalEpoch: completedCard.dismissalEpoch,
    };
    const stopped = { jobId: stoppedJob.id, stopToken: stoppedCard.stopToken };
    const merged = { repositoryId: configured.id, pullRequestNumber: 13, headSha: mergedHead, submittedAt: mergedAt };
    const lifecycleRows = () => ({
      jobs: database.sqlite.query("SELECT * FROM review_jobs ORDER BY id").all(),
      runs: database.sqlite.query("SELECT * FROM review_runs ORDER BY id").all(),
      requests: database.sqlite.query("SELECT * FROM review_requests ORDER BY rowid").all(),
    });
    const history = lifecycleRows();

    // Strict per-kind validation; nothing is resolved behind the operator's back.
    const before = totalChanges(database);
    for (const input of [
      {},
      { kind: "stopped" },
      { target: stopped },
      { kind: "queued", target: stopped },
      { kind: "STOPPED", target: stopped },
      { kind: "stopped", target: stopped, confirm: true },
      { kind: "stopped", target: [stopped] },
      { kind: "stopped", target: JSON.stringify(stopped) },
      { kind: "stopped", target: { ...stopped, repositoryId: configured.id } },
      { kind: "stopped", target: { jobId: stoppedJob.id } },
      { kind: "stopped", target: completed },
      { kind: "completed", target: merged },
      { kind: "merged", target: completed },
      { kind: "completed", target: { ...completed, pullRequestNumber: "11" } },
      { kind: "completed", target: { ...completed, pullRequestNumber: 0 } },
      { kind: "completed", target: { ...completed, dismissalEpoch: "" } },
      { kind: "merged", target: { ...merged, headSha: "not-a-sha" } },
      { kind: "merged", target: { repositoryId: configured.id, pullRequestNumber: 13 } },
      { kind: "merged", target: { repositoryId: configured.id, pullRequestNumber: 13, headSha: mergedHead } },
      { kind: "merged", target: { ...merged, submittedAt: "" } },
      { kind: "merged", target: { ...merged, submittedAt: 20260820 } },
      { kind: "merged", target: { ...merged, submittedAt: ` ${mergedAt}` } },
      // #329: a malformed generation is invalid input, never a stale card.
      { kind: "merged", target: { ...merged, submittedAt: "not-a-time" } },
      { kind: "merged", target: { ...merged, submittedAt: "2026-13-01T00:00:00.000Z" } },
    ])
      await expect(dismiss(input)).rejects.toMatchObject({ code: "USAGE" });
    expect(totalChanges(database)).toEqual(before);

    // An adapter that is not wired is unavailable, not silently handled.
    const { dismissCompleted: _completed, dismissStopped: _stopped, ...partial } = controls;
    const limited = createControlService(partial as DashboardControl, lifecycle, reader);
    for (const input of [
      { kind: "completed", target: completed },
      { kind: "stopped", target: stopped },
    ])
      await expect(limited.execute("review.dismiss", input)).rejects.toMatchObject({ code: "UNAVAILABLE" });

    // Stopped: a stale stop token conflicts; the exact one hides only the card.
    await expect(dismiss({ kind: "stopped", target: { ...stopped, stopToken: "stale-stop" } })).rejects.toMatchObject({
      code: "CONFLICT",
    });
    await expect(dismiss({ kind: "stopped", target: { ...stopped, jobId: "missing-job" } })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expect(await dismiss({ kind: "stopped", target: stopped })).toEqual({
      status: "dismissed",
      kind: "stopped",
      target: stopped,
    });
    // A repeat submission is already handled: a distinct outcome, no second record.
    expect(await dismiss({ kind: "stopped", target: stopped })).toEqual({
      status: "already_dismissed",
      kind: "stopped",
      target: stopped,
    });
    expect(
      database.sqlite
        .query("SELECT COUNT(*) AS count FROM audit_log WHERE event_type = 'dashboard.stopped_card_dismissed'")
        .get(),
    ).toEqual({ count: 1 });
    expect(await card(12)).toBeUndefined();
    expect(reader.get(stoppedJob.id)).toMatchObject({ state: "CANCELLED" });

    // Completed: stale submission time or request epoch conflicts; a missing repository is not found.
    await expect(
      dismiss({ kind: "completed", target: { ...completed, submittedAt: "2000-01-01T00:00:00.000Z" } }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      dismiss({ kind: "completed", target: { ...completed, dismissalEpoch: "2000-01-01T00:00:00.000Z" } }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      dismiss({ kind: "completed", target: { ...completed, repositoryId: "missing" } }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(await dismiss({ kind: "completed", target: completed })).toEqual({
      status: "dismissed",
      kind: "completed",
      target: completed,
    });
    expect(await dismiss({ kind: "completed", target: completed })).toEqual({
      status: "already_dismissed",
      kind: "completed",
      target: completed,
    });
    expect(await card(11)).toBeUndefined();

    expect(lifecycleRows()).toEqual(history);

    // #298: a later merge without a fix of the hidden head is merged evidence, not the completed card.
    repositories.recordCompletedReviewSnapshot({
      repositoryId: configured.id,
      pullRequestNumber: 11,
      headSha: completedHead,
      status: "MERGED",
      reviewState: "CHANGES_REQUESTED",
      submittedAt: completedAt,
    });
    const observed = lifecycleRows();
    await expect(dismiss({ kind: "completed", target: completed })).rejects.toMatchObject({ code: "CONFLICT" });
    const mergedLater = {
      repositoryId: configured.id,
      pullRequestNumber: 11,
      headSha: completedHead,
      submittedAt: completedAt,
    };
    expect(await dismiss({ kind: "merged", target: mergedLater })).toEqual({
      status: "dismissed",
      kind: "merged",
      target: mergedLater,
    });

    // Merged: another head or a stale submission time conflicts; an unknown pull request is not found.
    await expect(dismiss({ kind: "merged", target: { ...merged, headSha: "4".repeat(40) } })).rejects.toMatchObject({
      code: "CONFLICT",
    });
    await expect(
      dismiss({ kind: "merged", target: { ...merged, submittedAt: "2000-01-01T00:00:00.000Z" } }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await card(13)).toMatchObject({ kind: "COMPLETED", headSha: mergedHead, submittedAt: mergedAt });
    await expect(dismiss({ kind: "merged", target: { ...merged, pullRequestNumber: 99 } })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expect(await dismiss({ kind: "merged", target: merged })).toEqual({
      status: "dismissed",
      kind: "merged",
      target: merged,
    });
    expect(await dismiss({ kind: "merged", target: merged })).toEqual({
      status: "already_dismissed",
      kind: "merged",
      target: merged,
    });
    expect(
      database.sqlite
        .query(
          "SELECT COUNT(*) AS count FROM audit_log WHERE event_type = 'dashboard.merged_review_dismissed' AND subject = ?",
        )
        .get(`13:${mergedHead}`),
    ).toEqual({ count: 1 });
    expect(await card(13)).toBeUndefined();

    // Hiding cards never cancels, retries, deletes or rewrites review history.
    expect(lifecycleRows()).toEqual(observed);
  } finally {
    database.close();
  }
});

test("#057reg merged dismissal binds the card's submittedAt so a same-head stale replay conflicts", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = repository("merged-replay", "acme", "merged-replay");
    repositories.upsertRepository(configured);
    const lifecycle = { list: async () => [configured] } as unknown as RepositoryCliApi;
    const controls = createDashboardControls(
      repositories,
      lifecycle,
      {} as Parameters<typeof createDashboardControls>[2],
    );
    const service = createControlService(controls, lifecycle, createControlReviewReader(database));
    const dismiss = (input: Readonly<Record<string, unknown>>) => service.execute("review.dismiss", input);
    const head = "3".repeat(40);
    const merge = (submittedAt: string) =>
      repositories.recordCompletedReviewSnapshot({
        repositoryId: configured.id,
        pullRequestNumber: 13,
        headSha: head,
        status: "MERGED",
        reviewState: "CHANGES_REQUESTED",
        submittedAt,
      });
    type Card = Readonly<Record<string, unknown>> & { readonly pullRequestNumber: number };
    const card = async () =>
      ((await service.execute("status", {})) as { cards: Card[] }).cards.find(
        (item) => item.repositoryId === configured.id && item.pullRequestNumber === 13,
      );
    const dismissals = () =>
      database.sqlite
        .query("SELECT head_sha, submitted_at FROM merged_review_dismissals WHERE repository_id = ?")
        .all(configured.id);
    const audits = () =>
      database.sqlite
        .query("SELECT COUNT(*) AS count FROM audit_log WHERE event_type = 'dashboard.merged_review_dismissed'")
        .get();

    // The first merged review of this head; its card names its generation.
    const firstAt = "2026-08-20T00:00:00.000Z";
    merge(firstAt);
    expect(await card()).toMatchObject({ mergedWithoutFix: true, headSha: head, submittedAt: firstAt });
    const saved = { repositoryId: configured.id, pullRequestNumber: 13, headSha: head, submittedAt: firstAt };
    expect(await dismiss({ kind: "merged", target: saved })).toEqual({
      status: "dismissed",
      kind: "merged",
      target: saved,
    });
    // An identical retransmission is idempotent and reported as already handled.
    expect(await dismiss({ kind: "merged", target: saved })).toEqual({
      status: "already_dismissed",
      kind: "merged",
      target: saved,
    });
    expect(await card()).toBeUndefined();
    expect(audits()).toEqual({ count: 1 });

    // A newer merged review of the same head is a new card.
    const secondAt = "2026-08-21T00:00:00.000Z";
    merge(secondAt);
    expect(await card()).toMatchObject({ mergedWithoutFix: true, headSha: head, submittedAt: secondAt });
    const recorded = dismissals();
    const before = totalChanges(database);

    // Replaying the saved first-generation target must not hide the new card.
    await expect(dismiss({ kind: "merged", target: saved })).rejects.toMatchObject({ code: "CONFLICT" });
    // A target without any generation (the pre-fix field set) is refused before storage.
    const { submittedAt: _generation, ...legacy } = saved;
    await expect(dismiss({ kind: "merged", target: legacy })).rejects.toMatchObject({ code: "USAGE" });
    expect(totalChanges(database)).toEqual(before);
    expect(dismissals()).toEqual(recorded);
    expect(audits()).toEqual({ count: 1 });
    expect(await card()).toMatchObject({ submittedAt: secondAt });

    // The identity status reports now hides it, once.
    const current = { ...saved, submittedAt: secondAt };
    expect(await dismiss({ kind: "merged", target: current })).toEqual({
      status: "dismissed",
      kind: "merged",
      target: current,
    });
    expect(await dismiss({ kind: "merged", target: current })).toEqual({
      status: "already_dismissed",
      kind: "merged",
      target: current,
    });
    expect(await card()).toBeUndefined();
    expect(dismissals()).toEqual([{ head_sha: head, submitted_at: secondAt }]);
    expect(audits()).toEqual({ count: 2 });
    // After the newer dismissal, the older target is still stale, not an alias of the current one.
    await expect(dismiss({ kind: "merged", target: saved })).rejects.toMatchObject({ code: "CONFLICT" });
  } finally {
    database.close();
  }
});

test("#057reg review attempts does not offer Stop for a publication-fenced live attempt", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const open = requestPublication(repositories, database, 110, false);
    const fenced = requestPublication(repositories, database, 111, true);
    const lifecycle = { list: async () => [] } as unknown as RepositoryCliApi;
    const controls = createDashboardControls(
      repositories,
      lifecycle,
      {} as Parameters<typeof createDashboardControls>[2],
    );
    const service = createControlService(controls, lifecycle, createControlReviewReader(database));
    const attempt = async (jobId: string) =>
      ((await service.execute("review.attempts", { jobId })) as DashboardReviewExecution[]).map(
        ({ jobId: id, attempt: attemptNumber, state, cancellable, summary }) => ({
          id,
          attempt: attemptNumber,
          state,
          cancellable,
          summary,
        }),
      );
    const stale = "Running attempt no longer owns a live claim.";

    // An unfenced live claim is Stop-able on every surface.
    expect(await attempt(open.id)).toEqual([
      { id: open.id, attempt: 1, state: "RUNNING", cancellable: true, summary: "Review is running." },
    ]);
    expect(await service.execute("review.show", { jobId: open.id })).toMatchObject({
      cancellable: true,
      cancellation: { kind: "execution", attempt: 1 },
    });

    // A fenced live claim: review show refuses Stop, and so does Stop itself.
    expect(await service.execute("review.show", { jobId: fenced.id })).toMatchObject({
      state: "RUNNING",
      cancellable: false,
      cancellation: null,
    });
    await expect(service.execute("review.cancel", { jobId: fenced.id, attempt: 1 })).rejects.toMatchObject({
      code: "CONFLICT",
    });
    expect(database.sqlite.query("SELECT state, claim_token FROM review_jobs WHERE id = ?").get(fenced.id)).toEqual({
      state: "RUNNING",
      claim_token: fenced.claimToken,
    });
    // The attempt history agrees with show and Stop, without calling the still-live claim stale.
    const [row] = await attempt(fenced.id);
    expect(row).toMatchObject({ id: fenced.id, attempt: 1, state: "RUNNING", cancellable: false });
    expect(row?.summary).not.toBe(stale);
    const feed = repositories.dashboardReviewExecutions().find((execution) => execution.jobId === fenced.id);
    expect(feed).toMatchObject({ attempt: 1, state: "RUNNING", cancellable: false });
    expect(feed?.summary).not.toBe(stale);
  } finally {
    database.close();
  }
});

test("#396 review status inspectCi is explicit, read-only and preserves the ordinary result", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = repository("inspect-ci", "acme", "inspect-ci");
    repositories.upsertRepository(configured);
    const job = enqueue(repositories, configured.id, 7);
    const reader = createControlReviewReader(database);
    const forbidden = () => {
      throw new Error("Status is read only");
    };
    const requests: unknown[] = [];
    const confirmed = {
      status: "confirmed" as const,
      reason: "queued_check_in_successful_actions_attempt" as const,
      check: {
        name: "Affected path validation / test:packages/coding-agent/test/sdk-downgrade-rollback.test.ts",
        link: "https://github.com/acme/inspect-ci/runs/153608939094",
      },
      workflowRunLink: "https://github.com/acme/inspect-ci/actions/runs/49836882299",
      observedAt: "2026-12-18T01:02:03.000Z",
      message: "GitHub still reports a queued check for a completed workflow. Required CI is still pending.",
    };
    const service = createControlService(
      new Proxy({} as DashboardControl, { get: forbidden }),
      { list: () => [configured], add: forbidden, remove: forbidden, status: forbidden },
      reader,
      async (request: unknown) => {
        requests.push(request);
        return confirmed;
      },
    );
    const url = "https://github.com/acme/inspect-ci/pull/7";
    const before = totalChanges(database);

    // Without the explicit flag the result is unchanged and no inspection is attempted.
    const ordinary = await service.execute("review.status", { url, limit: 1, offset: 0 });
    expect(ordinary).not.toHaveProperty("ciInspection");
    expect(requests).toEqual([]);
    expect(totalChanges(database)).toEqual(before);

    const inspected = await service.execute("review.status", { url, inspectCi: true });
    expect(inspected).toMatchObject({ currentJob: { id: job.id }, ciInspection: confirmed });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      repository: { id: configured.id, host: "github.com", owner: "acme", name: "inspect-ci" },
      pullRequestNumber: 7,
      headSha,
      baseSha,
    });
    // Inspection never writes, mutates scheduling, or changes the stored job.
    expect(totalChanges(database)).toEqual(before);
  } finally {
    database.close();
  }
});

test("#396 review status inspectCi reports unknown when no local head exists without calling inspection", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = repository("inspect-missing", "acme", "inspect-missing");
    repositories.upsertRepository(configured);
    const reader = createControlReviewReader(database);
    const forbidden = () => {
      throw new Error("Status is read only");
    };
    let calls = 0;
    const unusedConfirmed = {
      status: "confirmed" as const,
      reason: "queued_check_in_successful_actions_attempt" as const,
      check: { name: "unused", link: null },
      workflowRunLink: null,
      observedAt: "2026-12-18T01:02:03.000Z",
      message: "GitHub still reports a queued check for a completed workflow. Required CI is still pending.",
    };
    const service = createControlService(
      new Proxy({} as DashboardControl, { get: forbidden }),
      { list: () => [configured], add: forbidden, remove: forbidden, status: forbidden },
      reader,
      async () => {
        calls += 1;
        return unusedConfirmed;
      },
    );
    const unknown = {
      status: "unknown",
      reason: null,
      check: null,
      workflowRunLink: null,
      message: null,
      observedAt: expect.any(String),
    };
    const unregistered = await service.execute("review.status", {
      url: "https://github.com/acme/unregistered/pull/7",
      inspectCi: true,
    });
    expect(unregistered).toMatchObject({ registration: "not_registered", ciInspection: unknown });
    const missingHead = await service.execute("review.status", {
      url: "https://github.com/acme/inspect-missing/pull/7",
      inspectCi: true,
    });
    expect(missingHead).toMatchObject({ registration: "registered", ciInspection: unknown });
    expect(calls).toBe(0);
  } finally {
    database.close();
  }
});

test("#396 review status inspectCi invalidates evidence when the review request is cleared during inspection", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = repository("inspect-clear", "acme", "inspect-clear");
    repositories.upsertRepository(configured);
    const job = enqueue(repositories, configured.id, 7);
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: configured.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
    });
    // Make the request the observed head source deterministically, not by clock order.
    database.sqlite
      .query("UPDATE review_requests SET observed_at = ? WHERE repository_id = ? AND pull_request_number = ?")
      .run(new Date(Date.now() + 60_000).toISOString(), configured.id, 7);
    const reader = createControlReviewReader(database);
    const forbidden = () => {
      throw new Error("Status is read only");
    };
    const confirmed = {
      status: "confirmed" as const,
      reason: "queued_check_in_successful_actions_attempt" as const,
      check: {
        name: "Affected path validation / test:packages/coding-agent/test/sdk-downgrade-rollback.test.ts",
        link: "https://github.com/acme/inspect-clear/runs/153608939094",
      },
      workflowRunLink: "https://github.com/acme/inspect-clear/actions/runs/49836882299",
      observedAt: "2026-12-18T01:02:03.000Z",
      message: "GitHub still reports a queued check for a completed workflow. Required CI is still pending.",
    };
    let inspections = 0;
    const service = createControlService(
      new Proxy({} as DashboardControl, { get: forbidden }),
      { list: () => [configured], add: forbidden, remove: forbidden, status: forbidden },
      reader,
      async (request: unknown) => {
        inspections += 1;
        expect(request).toMatchObject({
          repository: { id: configured.id, host: "github.com", owner: "acme", name: "inspect-clear" },
          pullRequestNumber: 7,
          headSha,
          baseSha,
        });
        repositories.clearReviewRequest(configured.id, 7, "review_request_removed", headSha, "assignment");
        return confirmed;
      },
    );
    const url = "https://github.com/acme/inspect-clear/pull/7";
    expect(await service.execute("review.status", { url })).toMatchObject({
      disposition: "queued",
      observedHead: { sha: headSha, source: "request_observation" },
      currentJob: { id: job.id },
    });
    const storedJob = reader.get(job.id);
    const inspected = await service.execute("review.status", { url, inspectCi: true });
    expect(inspections).toBe(1);
    expect(
      database.sqlite
        .query(
          "SELECT cleared_at, cleared_reason FROM review_requests WHERE repository_id = ? AND pull_request_number = ?",
        )
        .get(configured.id, 7),
    ).toMatchObject({ cleared_at: expect.any(String), cleared_reason: "review_request_removed" });
    expect(inspected).toMatchObject({
      currentJob: { id: job.id },
      ciInspection: {
        status: "unknown",
        reason: null,
        check: null,
        workflowRunLink: null,
        message: null,
        observedAt: expect.any(String),
      },
    });
    // Ordinary status and the stored job are untouched by the inspection-only fence.
    const ordinary = await service.execute("review.status", { url });
    expect(ordinary).not.toHaveProperty("ciInspection");
    expect(ordinary).toMatchObject({
      disposition: "queued",
      observedHead: { sha: headSha, source: "request_observation" },
      currentJob: { id: job.id },
    });
    expect(reader.get(job.id)).toEqual(storedJob);
  } finally {
    database.close();
  }
});

test("#396 review status inspectCi rejects a cleared request behind a newer same-head CI observation", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = repository("inspect-ci-cleared-ci", "acme", "inspect-ci-cleared-ci");
    repositories.upsertRepository(configured);
    const job = enqueue(repositories, configured.id, 7);
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: configured.id,
      pullRequestNumber: 7,
      headSha,
      source: "poll",
    });
    repositories.clearReviewRequest(configured.id, 7, "review_request_removed", headSha, "assignment");
    // CI is newer than the already-cleared request without forcing request time into the future.
    database.sqlite
      .query("UPDATE review_requests SET observed_at = ? WHERE repository_id = ? AND pull_request_number = ?")
      .run("2026-12-18T00:00:00.000Z", configured.id, 7);
    database.sqlite
      .query("UPDATE ci_snapshots SET observed_at = ? WHERE repository_id = ? AND pull_request_number = ?")
      .run("2026-12-18T00:00:01.000Z", configured.id, 7);
    const reader = createControlReviewReader(database);
    expect(reader.observedHead(configured.id, 7)).toEqual({
      sha: headSha,
      observedAt: "2026-12-18T00:00:01.000Z",
      source: "ci_observation",
    });
    const forbidden = () => {
      throw new Error("Status is read only");
    };
    const confirmed = {
      status: "confirmed" as const,
      reason: "queued_check_in_successful_actions_attempt" as const,
      check: {
        name: "Affected path validation / test:packages/coding-agent/test/sdk-downgrade-rollback.test.ts",
        link: "https://github.com/acme/inspect-ci-cleared-ci/runs/153608939094",
      },
      workflowRunLink: "https://github.com/acme/inspect-ci-cleared-ci/actions/runs/49836882299",
      observedAt: "2026-12-18T01:02:03.000Z",
      message: "GitHub still reports a queued check for a completed workflow. Required CI is still pending.",
    };
    const service = createControlService(
      new Proxy({} as DashboardControl, { get: forbidden }),
      { list: () => [configured], add: forbidden, remove: forbidden, status: forbidden },
      reader,
      async () => confirmed,
    );
    const url = "https://github.com/acme/inspect-ci-cleared-ci/pull/7";
    const before = totalChanges(database);
    expect(await service.execute("review.status", { url })).toMatchObject({
      disposition: "queued",
      observedHead: { sha: headSha, source: "ci_observation" },
      currentJob: { id: job.id },
    });
    const inspected = await service.execute("review.status", { url, inspectCi: true });
    expect(inspected).toMatchObject({
      ciInspection: {
        status: "unknown",
        reason: null,
        check: null,
        workflowRunLink: null,
        message: null,
        observedAt: expect.any(String),
      },
    });
    expect(totalChanges(database)).toEqual(before);
  } finally {
    database.close();
  }
});

test("#396 review status inspectCi rejects a request-backed observation at a different active request head", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = repository("inspect-ci-wrong-head", "acme", "inspect-ci-wrong-head");
    repositories.upsertRepository(configured);
    const requestHead = "e".repeat(40);
    const newerCiHead = "f".repeat(40);
    const job = enqueue(repositories, configured.id, 8, requestHead);
    repositories.upsertReviewRequest({
      requestAuthority: "assignment",
      repositoryId: configured.id,
      pullRequestNumber: 8,
      headSha: requestHead,
      source: "poll",
    });
    database.sqlite
      .query("UPDATE review_requests SET observed_at = ? WHERE repository_id = ? AND pull_request_number = ?")
      .run("2026-12-18T00:00:00.000Z", configured.id, 8);
    database.sqlite
      .query("UPDATE ci_snapshots SET observed_at = ? WHERE repository_id = ? AND pull_request_number = ?")
      .run("2026-12-18T00:00:00.000Z", configured.id, 8);
    database.sqlite
      .query(
        "INSERT INTO ci_snapshots (id, repository_id, pull_request_number, head_sha, status, observed_at) VALUES (?, ?, ?, ?, 'PASSED', ?)",
      )
      .run("inspect-ci-wrong-head-newest", configured.id, 8, newerCiHead, "2026-12-18T00:00:01.000Z");
    const reader = createControlReviewReader(database);
    expect(reader.observedHead(configured.id, 8)).toEqual({
      sha: newerCiHead,
      observedAt: "2026-12-18T00:00:01.000Z",
      source: "ci_observation",
    });
    const forbidden = () => {
      throw new Error("Status is read only");
    };
    const confirmed = {
      status: "confirmed" as const,
      reason: "queued_check_in_successful_actions_attempt" as const,
      check: {
        name: "Affected path validation / test:packages/coding-agent/test/sdk-downgrade-rollback.test.ts",
        link: "https://github.com/acme/inspect-ci-wrong-head/runs/153608939094",
      },
      workflowRunLink: "https://github.com/acme/inspect-ci-wrong-head/actions/runs/49836882299",
      observedAt: "2026-12-18T01:02:03.000Z",
      message: "GitHub still reports a queued check for a completed workflow. Required CI is still pending.",
    };
    const service = createControlService(
      new Proxy({} as DashboardControl, { get: forbidden }),
      { list: () => [configured], add: forbidden, remove: forbidden, status: forbidden },
      reader,
      async () => confirmed,
    );
    const url = "https://github.com/acme/inspect-ci-wrong-head/pull/8";
    const before = totalChanges(database);
    expect(await service.execute("review.status", { url })).toMatchObject({
      disposition: "stale_head",
      observedHead: { sha: newerCiHead, source: "ci_observation" },
      currentJob: null,
      latestJob: { id: job.id },
    });
    const inspected = await service.execute("review.status", { url, inspectCi: true });
    expect(inspected).toMatchObject({
      ciInspection: {
        status: "unknown",
        reason: null,
        check: null,
        workflowRunLink: null,
        message: null,
        observedAt: expect.any(String),
      },
    });
    expect(totalChanges(database)).toEqual(before);
  } finally {
    database.close();
  }
});

test("#396 review status inspectCi keeps requestless manual work valid behind a newer CI observation", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = repository("inspect-ci-manual", "acme", "inspect-ci-manual");
    repositories.upsertRepository(configured);
    const job = enqueue(repositories, configured.id, 9);
    database.sqlite
      .query("UPDATE ci_snapshots SET observed_at = ? WHERE repository_id = ? AND pull_request_number = ?")
      .run("2026-12-18T00:00:01.000Z", configured.id, 9);
    const reader = createControlReviewReader(database);
    expect(
      database.sqlite
        .query("SELECT COUNT(*) AS count FROM review_requests WHERE repository_id = ? AND pull_request_number = ?")
        .get(configured.id, 9),
    ).toEqual({ count: 0 });
    expect(reader.observedHead(configured.id, 9)).toEqual({
      sha: headSha,
      observedAt: "2026-12-18T00:00:01.000Z",
      source: "ci_observation",
    });
    const forbidden = () => {
      throw new Error("Status is read only");
    };
    const confirmed = {
      status: "confirmed" as const,
      reason: "queued_check_in_successful_actions_attempt" as const,
      check: {
        name: "Affected path validation / test:packages/coding-agent/test/sdk-downgrade-rollback.test.ts",
        link: "https://github.com/acme/inspect-ci-manual/runs/153608939094",
      },
      workflowRunLink: "https://github.com/acme/inspect-ci-manual/actions/runs/49836882299",
      observedAt: "2026-12-18T01:02:03.000Z",
      message: "GitHub still reports a queued check for a completed workflow. Required CI is still pending.",
    };
    const service = createControlService(
      new Proxy({} as DashboardControl, { get: forbidden }),
      { list: () => [configured], add: forbidden, remove: forbidden, status: forbidden },
      reader,
      async () => confirmed,
    );
    const url = "https://github.com/acme/inspect-ci-manual/pull/9";
    const before = totalChanges(database);
    const inspected = await service.execute("review.status", { url, inspectCi: true });
    expect(inspected).toMatchObject({ currentJob: { id: job.id }, ciInspection: confirmed });
    expect(totalChanges(database)).toEqual(before);
  } finally {
    database.close();
  }
});
