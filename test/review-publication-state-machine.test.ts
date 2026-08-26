import { describe, expect, test } from "bun:test";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import { runOneReview } from "../src/workers/scheduler.js";
import { LEGACY_PUBLICATION_STALE_ERROR, makeDescriptionSnapshotKey } from "../src/storage/repository-types.js";
import type { ReviewCompletion } from "../src/storage/repository-types.js";

const headSha = "a".repeat(40);
const baseSha = "b".repeat(40);
const reviewConfigId = "c".repeat(64);
const reviewIdentity = { baseSha, reviewConfigId, observedDescriptionDigest: "d".repeat(64), projectionDigest: "e".repeat(64) };
const descriptionIdentity = {
  snapshotKey: makeDescriptionSnapshotKey({ repositoryId: "outcomes-repo", pullRequestNumber: 7, headSha, baseSha, observedDescriptionDigest: reviewIdentity.observedDescriptionDigest }),
  observedDescriptionDigest: reviewIdentity.observedDescriptionDigest,
  projectionDigest: reviewIdentity.projectionDigest,
};
const repository = {
  id: "outcomes-repo", provider: "github" as const, externalId: "acme/outcomes", owner: "acme", name: "outcomes", defaultBranch: "main",
  requirePassedCi: false, reviewConfigId,
};

function completion(kind: ReviewCompletion["kind"], code: string, retry: ReviewCompletion["retry"] = "none", phase: ReviewCompletion["phase"] = "controller"): ReviewCompletion {
  return { kind, code, retry, phase, detail: { phase, code, evidenceEpoch: "epoch-1" }, evidenceEpoch: "epoch-1" };
}

function fixture(): { database: ParangDatabase; repositories: Repositories; jobId: string } {
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  repositories.upsertRepository(repository);
  const job = repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED", undefined, reviewIdentity);
  if (!job) throw new Error("expected review job");
  return { database, repositories, jobId: job.id };
}

describe("typed review execution outcomes", () => {
  test("persists terminal stale, request removal, lane exhaustion, and publication reconciliation detail", async () => {
    const cases: readonly [ReviewCompletion, "CANCELLED" | "FAILED"][] = [
      [completion("stale_head", "head_changed", "none", "admission"), "CANCELLED"],
      [completion("stale_request", "self_review_unpublishable", "none", "publication"), "CANCELLED"],
      [completion("review_request_removed", "request_not_active", "none", "admission"), "CANCELLED"],
      [completion("lane_exhausted", "controller_lanes_exhausted"), "FAILED"],
      [completion("publication_reconciliation", "publication_ambiguous", "publication", "reconciliation"), "FAILED"],
      [completion("publication_duplicate", "publication_duplicate_active", "publication", "reconciliation"), "FAILED"],
      [completion("operator_stopped", "operator_stopped", "none", "operator"), "CANCELLED"],
    ];
    for (const [outcome, expectedState] of cases) {
      const { database, repositories, jobId } = fixture();
      try {
        expect(await runOneReview(repositories, async () => ({ verdict: "OWNER_CONFIRMATION_REQUIRED", detail: outcome.detail, completion: outcome }))).toBeTrue();
        const job = repositories.dashboardStatus().jobs.find((candidate) => candidate.id === jobId);
        const row = database.sqlite.query<{ state: string; error: string | null; completion_code: string | null; detail_json: string | null }, [string]>("SELECT jobs.state, jobs.error, jobs.completion_code, runs.detail_json FROM review_jobs jobs JOIN review_runs runs ON runs.job_id = jobs.id WHERE jobs.id = ? ORDER BY runs.attempt DESC LIMIT 1").get(jobId);
        expect(row?.state).toBe(expectedState);
        expect(row?.completion_code).toBe(outcome.code);
        expect(row?.detail_json).toContain(outcome.code);
        if (outcome.code === "self_review_unpublishable") {
          expect(job).toMatchObject({ id: jobId, state: "CANCELLED", completionCode: "self_review_unpublishable" });
          expect(job).not.toHaveProperty("retryable");
        }
      } finally {
        database.close();
      }
    }
  });

  test("completed publication is durable and same-epoch CI replay cannot requeue it", async () => {
    const { database, repositories, jobId } = fixture();
    try {
      const outcome = completion("completed_publication", "publication_confirmed", "none", "publication");
      expect(await runOneReview(repositories, async () => ({ verdict: "APPROVED", detail: { publicationBody: "<!-- parang:epoch-1 -->" }, completion: outcome }))).toBeTrue();
      expect(database.sqlite.query<{ state: string; completion_code: string | null }, [string]>("SELECT state, completion_code FROM review_jobs WHERE id = ?").get(jobId)).toEqual({ state: "COMPLETED", completion_code: "publication_confirmed" });
      expect(repositories.dashboardStatus().cards).toMatchObject([{ pullRequestNumber: 7, kind: "COMPLETED", tag: "APPROVED", completionSource: "LOCAL_PROVISIONAL", headSha }]);
      repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED", undefined, reviewIdentity);
      expect(repositories.claimNextReviewJob()).toBeNull();
    } finally {
      database.close();
    }
  });

  test("completed exact-head review rearms only for a genuinely newer request", async () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      repositories.upsertRepository(repository);
      repositories.upsertReviewRequest({ repositoryId: repository.id, pullRequestNumber: 8, headSha, source: "poll", requestedAt: "2026-08-22T00:00:00.000Z" });
      const job = repositories.recordCiAndEnqueue(repository.id, 8, headSha, "PASSED", undefined, reviewIdentity);
      if (!job) throw new Error("expected completed replay fixture");
      const claimed = repositories.claimNextReviewJob();
      if (!claimed?.claimToken) throw new Error("expected completed replay claim");
      repositories.completeReviewJob(claimed.id, claimed.claimToken, "APPROVED", { publicationBody: "<!-- parang:completed-replay -->" }, completion("completed_publication", "publication_confirmed", "none", "publication"));
      repositories.recordCiAndEnqueue(repository.id, 8, headSha, "FAILED", undefined, { ...reviewIdentity, ciFingerprint: "1".repeat(64) });
      expect(repositories.claimNextReviewJob()).toBeNull();
      expect(database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(job.id)).toEqual({ state: "COMPLETED" });
      repositories.upsertReviewRequest({ repositoryId: repository.id, pullRequestNumber: 8, headSha, source: "poll", requestedAt: "2999-01-01T00:00:00.000Z" });
      repositories.recordCiAndEnqueue(repository.id, 8, headSha, "FAILED", undefined, { ...reviewIdentity, ciFingerprint: "2".repeat(64) });
      expect(repositories.claimNextReviewJob()).toMatchObject({ id: job.id, state: "RUNNING" });
    } finally { database.close(); }
  });

  test("CI defer remains queued without claiming a controller lane", async () => {
    const { database, repositories, jobId } = fixture();
    try {
      const outcome = completion("ci_running", "ci_running", "defer", "admission");
      expect(await runOneReview(repositories, async () => ({ verdict: "OWNER_CONFIRMATION_REQUIRED", detail: outcome.detail, completion: outcome }))).toBeTrue();
      expect(database.sqlite.query<{ state: string; error: string | null }, [string]>("SELECT state, error FROM review_jobs WHERE id = ?").get(jobId)).toEqual({ state: "QUEUED", error: "ci_running" });
      expect(repositories.claimNextReviewJob()).toBeNull();
    } finally {
      database.close();
    }
  });

  test("same-epoch admission suppression does not make a normal queued job unclaimable", () => {
    const { database, repositories, jobId } = fixture();
    try {
      const claimed = repositories.claimNextReviewJob();
      expect(claimed?.id).toBe(jobId);
    } finally {
      database.close();
    }
  });

  test("CI polling without a durable request epoch remains claimable across PENDING to PASSED", () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      repositories.upsertRepository({ ...repository, requirePassedCi: true });
      expect(repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PENDING", undefined, reviewIdentity)).toBeNull();
      const queued = repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED", undefined, reviewIdentity);
      expect(queued?.state).toBe("QUEUED");
      expect(repositories.claimNextReviewJob()?.id).toBe(queued?.id);
    } finally {
      database.close();
    }
  });

  test("CI FAILED revocation followed by PASSED re-arm claims the same exact-head job", () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      repositories.upsertRepository({ ...repository, requirePassedCi: true });
      const first = repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED", undefined, reviewIdentity);
      const running = repositories.claimNextReviewJob();
      if (!running?.claimToken) throw new Error("expected running job");
      expect(repositories.recordCiAndEnqueue(repository.id, 7, headSha, "FAILED", undefined, reviewIdentity)).toBeNull();
      expect(repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED", undefined, reviewIdentity)?.id).toBe(first?.id);
      expect(repositories.claimNextReviewJob()?.id).toBe(first?.id);
    } finally {
      database.close();
    }
  });

  test("a repeated FAILED observation creates a fresh PASSED authorization epoch", () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      repositories.upsertRepository({ ...repository, requirePassedCi: true });
      const first = repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED", undefined, reviewIdentity);
      const running = repositories.claimNextReviewJob();
      if (!running?.claimToken) throw new Error("expected running job");
      repositories.recordCiAndEnqueue(repository.id, 7, headSha, "FAILED", undefined, reviewIdentity);
      const firstRearm = repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED", undefined, reviewIdentity);
      const firstEpoch = firstRearm?.evidenceEpoch;
      const rearmed = repositories.claimNextReviewJob();
      if (!rearmed?.claimToken) throw new Error("expected first rearm claim");
      repositories.recordCiAndEnqueue(repository.id, 7, headSha, "FAILED", undefined, reviewIdentity);
      const secondRearm = repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED", undefined, reviewIdentity);
      expect(secondRearm?.id).toBe(first?.id);
      expect(secondRearm?.evidenceEpoch).not.toBe(firstEpoch);
      expect(repositories.claimNextReviewJob()?.id).toBe(first?.id);
    } finally {
      database.close();
    }
  });

  test("materially changed CI authorization fingerprint advances one epoch", () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      repositories.upsertRepository(repository);
      const first = repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED", undefined, reviewIdentity, false, false, 0, "1".repeat(64));
      const same = repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED", undefined, reviewIdentity, false, false, 0, "1".repeat(64));
      const changed = repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED", undefined, reviewIdentity, false, false, 0, "2".repeat(64));
      expect(first?.id).toBe(same?.id);
      expect(changed?.id).toBe(first?.id);
      expect(changed?.evidenceEpoch).not.toBe(first?.evidenceEpoch);
      expect(repositories.claimNextReviewJob()?.id).toBe(first?.id);
    } finally {
      database.close();
    }
  });

  test("publication retry has durable not-before and terminal budget", () => {
    const { database, repositories, jobId } = fixture();
    try {
      const claimed = repositories.claimNextReviewJob();
      if (!claimed?.claimToken) throw new Error("expected claim");
      const intent = repositories.upsertReviewPublicationIntent({
        repositoryId: repository.id, pullRequestNumber: 7, headSha, baseSha, reviewConfigId,
        evidenceEpoch: claimed.evidenceEpoch ?? "epoch-1", actionKey: "publish:APPROVED:epoch-1", verdict: "APPROVED", body: "<!-- parang:retry -->", jobId: jobId,
      });
      const deferred = completion("retryable_lane_runtime_failure", "publication_prepost_transient", "publication", "publication");
      repositories.updateReviewPublicationIntent(intent.id, "DEFERRED", deferred.detail);
      expect(repositories.deferReviewJob(jobId, claimed.claimToken, deferred)).toBeTrue();
      expect(database.sqlite.query<{ retry_not_before: string | null }, [string]>("SELECT retry_not_before FROM review_jobs WHERE id = ?").get(jobId)?.retry_not_before).toBeTruthy();
      expect(repositories.claimNextReviewJob()).toBeNull();
    } finally {
      database.close();
    }
  });

  test("dashboard exposes typed terminal and publication states", async () => {
    const { database, repositories, jobId } = fixture();
    try {
      const outcome = completion("publication_reconciliation", "publication_ambiguous", "publication", "reconciliation");
      expect(await runOneReview(repositories, async () => ({ verdict: "APPROVED", detail: outcome.detail, completion: outcome }))).toBeTrue();
      const job = repositories.dashboardStatus().jobs.find((candidate) => candidate.id === jobId);
      expect(job).toMatchObject({ state: "FAILED", completionCode: "publication_ambiguous" });
    } finally {
      database.close();
    }
  });

  test("reserved duplicate owner remains reconciliation-owned until action completion", () => {
    const { database, repositories, jobId } = fixture();
    try {
      const claimed = repositories.claimNextReviewJob();
      if (!claimed?.claimToken) throw new Error("expected claim");
      const actionKey = "publish:APPROVED:epoch-1";
      const reservation = repositories.reserveAction(repository.id, 7, headSha, actionKey, { body: "<!-- parang:owner -->", ...descriptionIdentity }, undefined, jobId, claimed.evidenceEpoch, descriptionIdentity);
      if (!reservation) throw new Error("expected owner reservation");
      const intent = repositories.upsertReviewPublicationIntent({
        repositoryId: repository.id, pullRequestNumber: 7, headSha, baseSha, reviewConfigId,
        evidenceEpoch: claimed.evidenceEpoch ?? "epoch-1", actionKey, verdict: "APPROVED", body: "<!-- parang:owner -->", jobId,
        observedDescriptionDigest: descriptionIdentity.observedDescriptionDigest, projectionDigest: descriptionIdentity.projectionDigest, descriptionSnapshotKey: descriptionIdentity.snapshotKey,
      });
      repositories.updateReviewPublicationIntent(intent.id, "RECONCILING", { phase: "reconciliation", code: "publication_duplicate_active" });
      expect(repositories.listPublicationReconciliationActions()).toMatchObject([{ state: "RESERVED", jobId }]);
      repositories.completeActionReservation(repository.id, 7, headSha, actionKey, reservation.claimToken);
      expect(repositories.listPublicationReconciliationActions()).toMatchObject([{ state: "COMPLETED", jobId }]);
    } finally {
      database.close();
    }
  });

  test("released confirmed-absent action remains reconciliation-visible while its intent is ambiguous", () => {
    const { database, repositories, jobId } = fixture();
    try {
      const claimed = repositories.claimNextReviewJob();
      if (!claimed?.claimToken) throw new Error("expected claim");
      const actionKey = "publish:APPROVED:released-absent";
      const reservation = repositories.reserveAction(repository.id, 7, headSha, actionKey, { body: "<!-- parang:released-absent -->", ...descriptionIdentity }, undefined, jobId, claimed.evidenceEpoch, descriptionIdentity);
      if (!reservation) throw new Error("expected reservation");
      repositories.markActionAmbiguous(repository.id, 7, headSha, actionKey, reservation.claimToken, { phase: "reconciliation", code: "publication_ambiguous" });
      expect(repositories.confirmAmbiguousActionAbsent(repository.id, 7, headSha, actionKey)).toBeTrue();
      const intent = repositories.upsertReviewPublicationIntent({ repositoryId: repository.id, pullRequestNumber: 7, headSha, baseSha, reviewConfigId, evidenceEpoch: claimed.evidenceEpoch ?? "released-absent", actionKey, verdict: "APPROVED", body: "<!-- parang:released-absent -->", jobId, observedDescriptionDigest: descriptionIdentity.observedDescriptionDigest, projectionDigest: descriptionIdentity.projectionDigest, descriptionSnapshotKey: descriptionIdentity.snapshotKey });
      repositories.updateReviewPublicationIntent(intent.id, "AMBIGUOUS", { phase: "reconciliation", code: "publication_duplicate_active" });
      expect(repositories.listPublicationReconciliationActions()).toContainEqual(expect.objectContaining({ state: "RELEASED", intentState: "AMBIGUOUS", jobId }));
    } finally {
      database.close();
    }
  });

  test("owner marker confirmation completes a dependent duplicate without controller rerun", () => {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      repositories.upsertRepository(repository);
      const owner = repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED", undefined, reviewIdentity);
      if (!owner) throw new Error("expected owner job");
      const ownerClaim = repositories.claimNextReviewJob();
      if (!ownerClaim?.claimToken) throw new Error("expected owner claim");
      const dependentBase = "d".repeat(40);
      const dependent = repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED", undefined, { ...reviewIdentity, baseSha: dependentBase });
      if (!dependent) throw new Error("expected dependent job");
      const dependentClaim = repositories.claimNextReviewJob();
      if (!dependentClaim?.claimToken) throw new Error("expected dependent claim");
      const actionKey = "publish:APPROVED:owner-epoch";
      const ownerReservation = repositories.reserveAction(repository.id, 7, headSha, actionKey, { body: "<!-- parang:owner-marker -->" }, undefined, ownerClaim.id, ownerClaim.evidenceEpoch);
      if (!ownerReservation) throw new Error("expected owner reservation");
      const ownerIntent = repositories.upsertReviewPublicationIntent({ repositoryId: repository.id, pullRequestNumber: 7, headSha, baseSha, reviewConfigId, evidenceEpoch: ownerClaim.evidenceEpoch ?? "owner-epoch", actionKey, verdict: "APPROVED", body: "<!-- parang:owner-marker -->", jobId: ownerClaim.id });
      repositories.upsertReviewPublicationIntent({ repositoryId: repository.id, pullRequestNumber: 7, headSha, baseSha: dependentBase, reviewConfigId, evidenceEpoch: dependentClaim.evidenceEpoch ?? "dependent-epoch", actionKey, verdict: "APPROVED", body: "<!-- parang:owner-marker -->", jobId: dependentClaim.id });
      const dependentIntent = repositories.getReviewPublicationIntent(repository.id, 7, headSha, actionKey, dependentClaim.evidenceEpoch);
      if (!dependentIntent) throw new Error("expected dependent intent");
      repositories.updateReviewPublicationIntent(dependentIntent.id, "RECONCILING", { phase: "reconciliation", code: "publication_duplicate_active" });
      repositories.completeActionReservation(repository.id, 7, headSha, actionKey, ownerReservation.claimToken);
      repositories.updateReviewPublicationIntent(ownerIntent.id, "COMPLETED", { phase: "publication", code: "publication_confirmed" });
      repositories.failReviewJob(dependentClaim.id, dependentClaim.claimToken, "publication_duplicate_active");
      repositories.updateReviewPublicationIntent(dependentIntent.id, "COMPLETED", { phase: "reconciliation", code: "publication_reconciled" });
      expect(repositories.resolvePublicationReconciledJob(dependentClaim.id)).toBe("resolved");
      expect(database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(dependentClaim.id)).toEqual({ state: "COMPLETED" });
      expect(repositories.dashboardStatus().cards.filter((card) => card.pullRequestNumber === 7)).toMatchObject([{ kind: "COMPLETED", tag: "APPROVED", completionSource: "LOCAL_VERIFIED", headSha }]);
    } finally {
      database.close();
    }
  });
});


test("ambiguous legacy publication evidence remains reconciliation-owned and cannot claim a lane", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const job = repositories.recordCiAndEnqueue(repository.id, 7, headSha, "FAILED", undefined, { baseSha, reviewConfigId });
    if (!job) throw new Error("expected legacy job");
    database.sqlite.query("UPDATE review_jobs SET state = 'CANCELLED', finished_at = ?, error = ?, completion_code = NULL WHERE id = ?").run(new Date().toISOString(), LEGACY_PUBLICATION_STALE_ERROR, job.id);
    const actionKey = `publish:APPROVED:${"e".repeat(64)}`;
    repositories.upsertReviewPublicationIntent({ repositoryId: repository.id, pullRequestNumber: 7, headSha, baseSha, reviewConfigId, evidenceEpoch: "e".repeat(64), actionKey, verdict: "APPROVED", body: "legacy <!-- parang:legacy-state-machine -->", jobId: job.id, state: "AMBIGUOUS" });
    const candidate = repositories.listLegacyPublicationStaleCandidates()[0];
    if (!candidate) throw new Error("expected migration candidate");
    expect(repositories.applyLegacyPublicationStaleDecision(job.id, repositories.classifyLegacyPublicationStaleCandidate(candidate))).toBe("terminal");
    expect(repositories.claimNextReviewJob()).toBeNull();
    expect(repositories.listPublicationReconciliationActions()).toEqual([]);
  } finally { database.close(); }
});
