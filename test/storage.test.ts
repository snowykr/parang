import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ParangDatabase } from "../src/storage/database.js";
import { DeliverySecurityError, Repositories } from "../src/storage/repositories.js";
import { RepositoryIdentityConflictError } from "../src/storage/repository-lifecycle.js";
import { migrations } from "../src/storage/schema.js";
import { classifyLanesExhaustion, descriptionIdentityIsCurrent, isControllerLanesExhaustedFailure, LEGACY_LANE_CONTEXT_UNDEFINED_FIELD_SIGNATURE, LEGACY_PUBLICATION_STALE_ERROR, makeDescriptionSnapshotKey, publicationDescriptionIdentityIsCurrent } from "../src/storage/repository-types.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";

const repository = { id: "repo-1", provider: "github" as const, externalId: "123", owner: "acme", name: "widget", defaultBranch: "main" };
const reviewIdentity = {
  baseSha: "b".repeat(40),
  reviewConfigId: "c".repeat(64),
  observedDescriptionDigest: "d".repeat(64),
  projectionDigest: "e".repeat(64),
};
const legacyReviewIdentity = { baseSha: reviewIdentity.baseSha, reviewConfigId: reviewIdentity.reviewConfigId };

test("controller lane exhaustion classifier is closed and precedence ordered", () => {
  expect(isControllerLanesExhaustedFailure("controller_lanes_exhausted")).toBeTrue();
  expect(classifyLanesExhaustion([
    { lane: "A1", category: "timeout", retryable: true },
    { lane: "A2", category: "transport_error", retryable: true },
  ])).toMatchObject({ kind: "restartable", reason: "transient" });
  expect(classifyLanesExhaustion([{ lane: "A1", category: "transport_error", legacySignature: "lane_context_undefined_field_v1", rootError: "lane context is not JSON data", retryable: false }])).toMatchObject({ kind: "restartable", reason: "known_fixed_harness_defect" });
  expect(classifyLanesExhaustion([{ lane: "A1", category: "transport_error", legacySignature: "lane_context_undefined_field_v1", rootError: "lane context contains a non-JSON value", retryable: false }])).toMatchObject({ kind: "restartable", reason: "known_fixed_harness_defect" });
  for (const rootError of ["lane context contains a non-JSON value", "lane context contains a non-finite number", "lane context contains a function", "lane context contains a symbol", "lane context contains a bigint"]) {
    expect(classifyLanesExhaustion([{ lane: "A1", category: "transport_error", rootError, retryable: false }])).toMatchObject({ kind: "rejected", outcome: "restart_rejected_deterministic" });
  }
  expect(classifyLanesExhaustion([{ lane: "A1", category: "completion_schema", retryable: true }])).toMatchObject({ kind: "rejected", outcome: "restart_rejected_schema" });
  expect(classifyLanesExhaustion([{ lane: "A1", category: "timeout", rootCause: "HTTP 401 from provider", retryable: true }])).toMatchObject({ kind: "rejected", outcome: "restart_rejected_auth" });
  expect(classifyLanesExhaustion([{ lane: "A1", category: "assistant_error", retryable: false }])).toMatchObject({ kind: "rejected", outcome: "restart_rejected_deterministic" });
  expect(classifyLanesExhaustion([{ lane: "A1" }])).toMatchObject({ kind: "rejected", outcome: "restart_rejected_unclassified" });
  expect(classifyLanesExhaustion([{ lane: "A1", category: "timeout", retryable: true }, { lane: "A2", category: "protocol_violation", retryable: true }])).toMatchObject({ kind: "rejected", outcome: "restart_rejected_schema" });
  expect(classifyLanesExhaustion([{ lane: "A1", category: "timeout", retryable: true }, { lane: "A2", category: "transport_error", legacySignature: "lane_context_undefined_field_v1", rootError: "lane context is not JSON data", retryable: false }])).toMatchObject({ kind: "rejected", outcome: "restart_rejected_deterministic" });
  expect(classifyLanesExhaustion([{ lane: "A1", category: "timeout", retryable: true }])).toMatchObject({ kind: "restartable", reason: "transient" });
  expect(classifyLanesExhaustion([{ lane: "A1", category: "assistant_error", rootError: "HTTP 401 invalid API key", retryable: false }])).toMatchObject({ kind: "rejected", outcome: "restart_rejected_auth" });
  expect(classifyLanesExhaustion([{ lane: "A1", category: "completion_schema", rootError: "schema mismatch", retryable: false }])).toMatchObject({ kind: "rejected", outcome: "restart_rejected_schema" });
});

test("current job-owned generation wins over detached legacy evidence without cross-generation lane merging", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = { ...repository, id: "generation-authority-repo", reviewConfigId: reviewIdentity.reviewConfigId, enabled: true };
    repositories.upsertRepository(configured);
    const headSha = "a".repeat(40);
    const queued = repositories.recordCiAndEnqueue(configured.id, 7001, headSha, "PASSED", undefined, reviewIdentity);
    if (!queued) throw new Error("generation authority fixture was not queued");
    const claimed = repositories.claimNextReviewJob();
    if (!claimed?.claimToken) throw new Error("generation authority fixture was not claimed");
    repositories.failReviewJob(claimed.id, claimed.claimToken, "controller_lanes_exhausted", { phase: "controller", code: "controller_lanes_exhausted" }, { kind: "lane_exhausted", code: "controller_lanes_exhausted", detail: { phase: "controller", code: "controller_lanes_exhausted" }, retry: "none", phase: "controller" });
    const timestamp = new Date().toISOString();
    const insertGeneration = (generation: number, jobId: string | null, lanes: readonly string[], diagnostic: object): void => {
      const sessionId = `generation-${generation}`;
      database.sqlite.query("INSERT INTO review_sessions (id, repository_id, pull_request_number, head_sha, base_sha, preset_id, generation, task_id, job_id, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'FAILED', ?, ?)")
        .run(sessionId, configured.id, 7001, headSha, reviewIdentity.baseSha, reviewIdentity.reviewConfigId, generation, `${sessionId}-task`, jobId, timestamp, timestamp);
      for (const lane of lanes) database.sqlite.query("INSERT INTO review_lane_allocations (id, session_id, generation, lane, attempt, max_attempts, state, terminal_json, created_at, updated_at, finished_at, protocol_session_nonce, protocol_lane_nonce, snapshot_digest) VALUES (?, ?, ?, ?, 1, 2, 'FAILED', ?, ?, ?, ?, ?, ?, ?)")
        .run(`${sessionId}-${lane}`, sessionId, generation, lane, JSON.stringify(diagnostic), timestamp, timestamp, timestamp, `${sessionId}-protocol`, `${sessionId}-${lane}-protocol`, "d".repeat(64));
    };
    insertGeneration(1, null, ["A1", "A2", "A3", "A4", "A5"], { category: "assistant_error", rootError: "HTTP 401 invalid API key", retryable: false });
    insertGeneration(2, claimed.id, ["A1", "A2", "A3", "A4", "A5"], { category: "timeout", rootError: "temporary provider timeout", retryable: true });
    expect(repositories.controllerLanesExhaustionClassification(claimed.id)).toMatchObject({ kind: "restartable", reason: "transient" });
    database.sqlite.query("UPDATE review_sessions SET job_id = NULL WHERE id = ?").run("generation-2");
    database.sqlite.query("DELETE FROM review_lane_allocations WHERE session_id IN (?, ?) AND lane IN ('A4', 'A5')").run("generation-1", "generation-2");
    expect(repositories.controllerLanesExhaustionClassification(claimed.id)).toMatchObject({ kind: "rejected", outcome: "restart_rejected_unclassified" });
    insertGeneration(3, claimed.id, ["A1", "A2", "A3", "A4", "A5"], { category: "assistant_error", rootError: "HTTP 401 invalid API key", retryable: false });
    expect(repositories.controllerLanesExhaustionClassification(claimed.id)).toMatchObject({ kind: "rejected", outcome: "restart_rejected_auth" });
    database.sqlite.query("UPDATE review_lane_allocations SET terminal_json = ? WHERE session_id = ?").run(JSON.stringify({ category: "completion_schema", rootError: "schema mismatch", retryable: false }), "generation-3");
    expect(repositories.controllerLanesExhaustionClassification(claimed.id)).toMatchObject({ kind: "rejected", outcome: "restart_rejected_schema" });
  } finally { database.close(); }
});

test("controller generation reservation and ownership evidence are durable and auditable", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const headSha = "a".repeat(40);
    repositories.recordCiAndEnqueue(repository.id, 7, headSha, "PASSED", undefined, reviewIdentity);
    const job = repositories.claimNextReviewJob();
    if (!job) throw new Error("review job was not claimed");
    const sessionId = "controller-session-1";
    const reservation = repositories.reserveControllerGeneration({
      sessionId,
      jobId: job.id,
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      baseSha: reviewIdentity.baseSha,
      presetId: "preset-1",
    });
    expect(reservation).toEqual({ generation: 1, taskId: `${job.id}:g1`, sessionId });
    expect(repositories.controllerWorktreeEvidence(repository.id, 7, 1)).toEqual({
      sessions: [{ id: sessionId, state: "ADMITTED", jobId: job.id, finishedAt: null }],
      liveJobIds: [job.id],
    });
    repositories.appendAudit(repository.id, "controller.worktree.reclaim", "acme-widget-pr7-g1", { classification: "active", outcome: "kept" });
    expect(database.sqlite.query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM audit_log WHERE event_type = ?").get("controller.worktree.reclaim")).toEqual({ count: 1 });
  } finally { database.close(); }
});

test("failed dashboard projection is scoped by resolved and newer evidence and exposes retryability", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = { ...repository, id: "retry-repo", reviewConfigId: reviewIdentity.reviewConfigId, enabled: true };
    repositories.upsertRepository(configured);
    const headSha = "a".repeat(40);
    const queued = repositories.recordCiAndEnqueue(configured.id, 7, headSha, "PASSED", undefined, reviewIdentity);
    if (!queued) throw new Error("review job was not queued");
    const claimed = repositories.claimNextReviewJob();
    if (!claimed?.claimToken) throw new Error("review job was not claimed");
    repositories.failReviewJob(claimed.id, claimed.claimToken, "transient lane failure");
    expect(repositories.dashboardStatus().jobs).toMatchObject([{ id: claimed.id, retryable: true }]);
    repositories.recordCompletedReviewSnapshot({ repositoryId: configured.id, pullRequestNumber: 7, headSha, status: "RESOLVED", reviewState: "APPROVED", submittedAt: "2026-08-21T00:00:00.000Z" });
    expect(repositories.dashboardStatus().jobs.some((job) => job.id === claimed.id)).toBeFalse();
    const secondHead = "b".repeat(40);
    repositories.recordCiAndEnqueue(configured.id, 7, secondHead, "PASSED", undefined, reviewIdentity);
    expect(repositories.dashboardStatus().jobs.some((job) => job.id === claimed.id)).toBeFalse();
  } finally { database.close(); }
});

test("failed-job retry and publication reconciliation are guarded and idempotent", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = { ...repository, id: "reconcile-repo", reviewConfigId: reviewIdentity.reviewConfigId, enabled: true };
    repositories.upsertRepository(configured);
    const headSha = "c".repeat(40);
    const queued = repositories.recordCiAndEnqueue(configured.id, 8, headSha, "PASSED", undefined, reviewIdentity);
    if (!queued) throw new Error("review job was not queued");
    const claimed = repositories.claimNextReviewJob();
    if (!claimed?.claimToken) throw new Error("review job was not claimed");
    expect(repositories.commitDashboardPublication(claimed.id, claimed.claimToken)).toBeTrue();
    repositories.failReviewJob(claimed.id, claimed.claimToken, "publication uncertain");
    expect(repositories.retryFailedReviewJob(claimed.id, repositories.recordCiSnapshot(configured.id, 8, headSha, "PASSED"), 0)).toBe("blocked_publication_committed");
    expect(repositories.resolvePublicationReconciledJob(claimed.id)).toBe("resolved");
    expect(repositories.resolvePublicationReconciledJob(claimed.id)).toBe("not_found");
    expect(database.sqlite.query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM audit_log WHERE reconciliation_key = ?").get(`resolve:${claimed.id}:${headSha}`)).toEqual({ count: 1 });
  } finally { database.close(); }
});

test("controller reservation retry reuses the same session and recovery preserves a live running-job reservation", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const headSha = "d".repeat(40);
    repositories.recordCiAndEnqueue(repository.id, 4687, headSha, "PASSED", undefined, reviewIdentity);
    const job = repositories.claimNextReviewJob();
    if (!job?.claimToken) throw new Error("review job was not claimed");
    const first = repositories.reserveControllerGeneration({
      sessionId: "d125-first",
      jobId: job.id,
      repositoryId: repository.id,
      pullRequestNumber: 4687,
      headSha,
      baseSha: reviewIdentity.baseSha,
      presetId: reviewIdentity.reviewConfigId,
    });
    repositories.admitControllerSession({
      jobId: job.id,
      repositoryId: repository.id,
      pullRequestNumber: 4687,
      headSha,
      baseSha: reviewIdentity.baseSha,
      presetId: reviewIdentity.reviewConfigId,
      generation: first.generation,
    }, first.sessionId, first.taskId);
    const retried = repositories.reserveControllerGeneration({
      sessionId: "d125-retry-must-not-win",
      jobId: job.id,
      repositoryId: repository.id,
      pullRequestNumber: 4687,
      headSha,
      baseSha: reviewIdentity.baseSha,
      presetId: reviewIdentity.reviewConfigId,
    });
    expect(retried).toEqual(first);
    expect(() => repositories.admitControllerSession({
      jobId: job.id,
      repositoryId: repository.id,
      pullRequestNumber: 4687,
      headSha,
      baseSha: reviewIdentity.baseSha,
      presetId: reviewIdentity.reviewConfigId,
      generation: retried.generation,
    }, retried.sessionId, retried.taskId)).not.toThrow();
    repositories.reconcileExpiredLeases();
    expect(database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_sessions WHERE id = ?").get(first.sessionId)).toEqual({ state: "ADMITTED" });
    expect(database.sqlite.query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM review_sessions WHERE job_id = ?").get(job.id)).toEqual({ count: 1 });
  } finally { database.close(); }
});

test("fresh controller attempts can advance past terminal sessions without consuming legacy recovery budget", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const headSha = "e".repeat(40);
    repositories.recordCiAndEnqueue(repository.id, 4602, headSha, "PASSED", undefined, reviewIdentity);
    let job = repositories.claimNextReviewJob();
    if (!job?.claimToken) throw new Error("review job was not claimed");
    for (const [attempt, sessionId] of ["fresh-g1", "fresh-g2", "fresh-g3"].entries()) {
      const reserved = repositories.reserveControllerGeneration({
        sessionId,
        jobId: job.id,
        repositoryId: repository.id,
        pullRequestNumber: 4602,
        headSha,
        baseSha: reviewIdentity.baseSha,
        presetId: reviewIdentity.reviewConfigId,
      });
      repositories.admitControllerSession({
        jobId: job.id,
        repositoryId: repository.id,
        pullRequestNumber: 4602,
        headSha,
        baseSha: reviewIdentity.baseSha,
        presetId: reviewIdentity.reviewConfigId,
        generation: reserved.generation,
      }, reserved.sessionId, reserved.taskId);
      database.sqlite.query("UPDATE review_sessions SET state = 'FAILED', finished_at = ?, job_id = ? WHERE id = ?")
        .run(new Date().toISOString(), job.id, reserved.sessionId);
      if (attempt < 2) {
        expect(repositories.retryReviewJob(job.id, job.claimToken!, `controller attempt ${attempt + 1} failed`)).toBeTrue();
        job = repositories.claimNextReviewJob();
        if (!job?.claimToken) throw new Error("review retry was not reclaimed");
      }
    }
    database.sqlite.query("INSERT INTO audit_log (id, repository_id, event_type, subject, detail_json, created_at) VALUES (?, ?, 'review.generation.restarted', ?, '{}', ?)")
      .run("legacy-budget-a", repository.id, job.id, new Date().toISOString());
    database.sqlite.query("INSERT INTO audit_log (id, repository_id, event_type, subject, detail_json, created_at) VALUES (?, ?, 'review.generation.restarted', ?, '{}', ?)")
      .run("legacy-budget-b", repository.id, job.id, new Date().toISOString());
    database.sqlite.query("INSERT INTO audit_log (id, repository_id, event_type, subject, detail_json, created_at) VALUES (?, ?, 'review.generation.restarted', ?, '{}', ?)")
      .run("legacy-budget-c", repository.id, job.id, new Date().toISOString());
    const next = repositories.reserveControllerGeneration({
      sessionId: "fresh-g4",
      jobId: job.id,
      repositoryId: repository.id,
      pullRequestNumber: 4602,
      headSha,
      baseSha: reviewIdentity.baseSha,
      presetId: reviewIdentity.reviewConfigId,
    });
    expect(next.generation).toBe(4);
    expect(database.sqlite.query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM review_sessions WHERE job_id = ?").get(job.id)).toEqual({ count: 1 });
    expect(database.sqlite.query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM audit_log WHERE event_type = 'review.generation.restarted' AND subject = ?").get(job.id)).toEqual({ count: 3 });
  } finally { database.close(); }
});

test("legacy exhausted-budget jobs migrate once into a fresh normal attempt", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = { ...repository, id: "legacy-recovery-repo", reviewConfigId: reviewIdentity.reviewConfigId, enabled: true };
    repositories.upsertRepository(configured);
    const headSha = "f".repeat(40);
    const queued = repositories.recordCiAndEnqueue(configured.id, 4602, headSha, "PASSED", undefined, reviewIdentity);
    if (!queued) throw new Error("legacy recovery job was not queued");
    const claimed = repositories.claimNextReviewJob();
    if (!claimed?.claimToken) throw new Error("legacy recovery job was not claimed");
    const generation = repositories.reserveControllerGeneration({
      sessionId: "legacy-session",
      jobId: claimed.id,
      repositoryId: configured.id,
      pullRequestNumber: 4602,
      headSha,
      baseSha: reviewIdentity.baseSha,
      presetId: reviewIdentity.reviewConfigId,
    });
    database.sqlite.query("UPDATE review_sessions SET state = 'FAILED', job_id = NULL, finished_at = ? WHERE id = ?")
      .run(new Date().toISOString(), generation.sessionId);
    repositories.failReviewJob(claimed.id, claimed.claimToken, `Review job ${claimed.id} exhausted its bounded controller generation restart budget`);
    const snapshotId = repositories.recordCiSnapshot(configured.id, 4602, headSha, "PASSED");
    expect(repositories.recoverLegacyControllerBudgetJob({ jobId: claimed.id, ciSnapshotId: snapshotId, priority: 0, baseSha: reviewIdentity.baseSha, evidenceEpoch: snapshotId })).toBe("legacy_recovered");
    expect(database.sqlite.query<{ state: string; error: string | null }, [string]>("SELECT state, error FROM review_jobs WHERE id = ?").get(claimed.id)).toEqual({ state: "QUEUED", error: null });
    expect(database.sqlite.query<{ state: string; job_id: string | null }, [string]>("SELECT state, job_id FROM review_sessions WHERE id = ?").get(generation.sessionId)).toEqual({ state: "FAILED", job_id: null });
    expect(repositories.recoverLegacyControllerBudgetJob(claimed.id, snapshotId, 0, reviewIdentity.baseSha, snapshotId)).toBe("legacy_recovery_already_applied");
    const fresh = repositories.claimNextReviewJob();
    if (!fresh?.claimToken) throw new Error("migrated job was not claimed");
    const replacement = repositories.reserveControllerGeneration({
      sessionId: "fresh-legacy-session",
      jobId: fresh.id,
      repositoryId: configured.id,
      pullRequestNumber: 4602,
      headSha,
      baseSha: reviewIdentity.baseSha,
      presetId: reviewIdentity.reviewConfigId,
    });
    expect(replacement.generation).toBe(generation.generation + 1);
    expect(database.sqlite.query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM review_sessions WHERE job_id = ? AND state IN ('ADMITTED', 'SYNTHESIZING')").get(fresh.id)).toEqual({ count: 1 });
  } finally { database.close(); }
});

test("exhausted controller jobs restart atomically with fresh generation evidence", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = { ...repository, id: "controller-restart-repo", reviewConfigId: reviewIdentity.reviewConfigId, enabled: true };
    repositories.upsertRepository(configured);
    const headSha = "d".repeat(40);
    const queued = repositories.recordCiAndEnqueue(configured.id, 4603, headSha, "PASSED", undefined, reviewIdentity);
    if (!queued) throw new Error("restart fixture was not queued");
    const claimed = repositories.claimNextReviewJob();
    if (!claimed?.claimToken) throw new Error("restart fixture was not claimed");
    const generation = repositories.reserveControllerGeneration({ jobId: claimed.id, repositoryId: configured.id, pullRequestNumber: 4603, headSha, baseSha: reviewIdentity.baseSha, presetId: reviewIdentity.reviewConfigId, sessionId: "restart-old" });
    for (const lane of ["A1", "A2", "A3", "A4", "A5"] as const) {
      const allocation = repositories.resumeLaneAttempt({ jobId: claimed.id, repositoryId: configured.id, pullRequestNumber: 4603, headSha, baseSha: reviewIdentity.baseSha, presetId: reviewIdentity.reviewConfigId, generation: generation.generation, sessionId: generation.sessionId, taskId: generation.taskId, lane, attempt: 1, maxAttempts: 2, protocolSessionNonce: `session-${lane}`, protocolLaneNonce: `lane-${lane}`, snapshotDigest: "e".repeat(64) });
      if (allocation.kind !== "admitted") throw new Error(`lane ${lane} was not admitted`);
      repositories.failLaneLaunch(allocation.allocation.id, allocation.allocation.leaseToken, { category: "timeout", rootError: "temporary provider timeout", retryable: true }, "temporary provider timeout");
    }
    const detail = { phase: "controller", code: "controller_lanes_exhausted", laneDiagnostics: ["A1", "A2", "A3", "A4", "A5"].map((lane) => ({ lane, category: "timeout", retryable: true })) } as const;
    repositories.failReviewGeneration({ jobId: claimed.id, repositoryId: configured.id, pullRequestNumber: 4603, headSha, baseSha: reviewIdentity.baseSha, presetId: reviewIdentity.reviewConfigId, generation: generation.generation }, "All review lanes exhausted their transient retry budgets; synthesis was not attempted", detail);
    repositories.failReviewJob(claimed.id, claimed.claimToken, "All review lanes exhausted their transient retry budgets; synthesis was not attempted", detail, { kind: "lane_exhausted", code: "controller_lanes_exhausted", detail, retry: "none", phase: "controller" });
    const snapshotId = repositories.recordCiSnapshot(configured.id, 4603, headSha, "PASSED");
    const evidenceEpoch = repositories.getControllerRestartEvidenceEpoch(claimed.id, snapshotId, reviewIdentity.baseSha);
    expect(repositories.controllerLanesExhaustionClassification(claimed.id)).toMatchObject({ kind: "restartable", reason: "transient" });
    expect(repositories.dashboardStatus().jobs.find((job) => job.id === claimed.id)).toMatchObject({ restartable: true });
    for (const intentState of ["PENDING", "DEFERRED"] as const) {
      const intentEpoch = `${intentState.toLowerCase()}-${snapshotId}`;
      repositories.upsertReviewPublicationIntent({ repositoryId: configured.id, pullRequestNumber: 4603, headSha, baseSha: reviewIdentity.baseSha, reviewConfigId: reviewIdentity.reviewConfigId, evidenceEpoch: intentEpoch, actionKey: `publish:APPROVED:${intentEpoch}`, verdict: "APPROVED", body: `restart guard <!-- parang:${intentEpoch} -->`, jobId: claimed.id, state: intentState });
      expect(repositories.listRestartableExhaustedControllerJobs()).toHaveLength(0);
      expect(repositories.restartExhaustedControllerJob({ jobId: claimed.id, ciSnapshotId: snapshotId, priority: 0, baseSha: reviewIdentity.baseSha, evidenceEpoch })).toBe("blocked_stale");
      database.sqlite.query("DELETE FROM review_publication_intents WHERE job_id = ?").run(claimed.id);
    }
    expect(repositories.restartExhaustedControllerJob({ jobId: claimed.id, ciSnapshotId: snapshotId, priority: 0, baseSha: reviewIdentity.baseSha, evidenceEpoch })).toBe("restart_queued");
    expect(database.sqlite.query<{ state: string; job_id: string | null }, [string]>("SELECT state, job_id FROM review_sessions WHERE id = ?").get(generation.sessionId)).toEqual({ state: "FAILED", job_id: null });
    expect(repositories.restartExhaustedControllerJob({ jobId: claimed.id, ciSnapshotId: snapshotId, priority: 0, baseSha: reviewIdentity.baseSha, evidenceEpoch })).toBe("restart_already_applied");
    expect(repositories.claimNextReviewJob()).toMatchObject({ id: claimed.id, state: "RUNNING" });
  } finally { database.close(); }
});

test("CI schedules only a passed current head and delivery recording is idempotent", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    expect(repositories.recordWebhookDelivery("github", "delivery-1", "digest-a")).toBe(true);
    const deliveryClaim = repositories.claimWebhookDelivery("github", "delivery-1", "digest-a");
    expect(deliveryClaim).not.toBeNull();
    if (deliveryClaim === null) throw new Error("delivery claim was not acquired");
    repositories.markWebhookProcessed("delivery-1", deliveryClaim);
    expect(repositories.recordWebhookDelivery("github", "delivery-1", "digest-a")).toBe(false);
    expect(() => repositories.recordWebhookDelivery("github", "delivery-1", "digest-b")).toThrow(DeliverySecurityError);

    expect(repositories.recordWebhookDelivery("github", "delivery-unprocessed", "digest-retry")).toBe(true);
    const initialRetryClaim = repositories.claimWebhookDelivery("github", "delivery-unprocessed", "digest-retry");
    expect(initialRetryClaim).not.toBeNull();
    if (initialRetryClaim === null) throw new Error("delivery retry claim was not acquired");
    expect(() => repositories.releaseWebhookDeliveryClaim("delivery-unprocessed", "stale-token")).toThrow();
    repositories.releaseWebhookDeliveryClaim("delivery-unprocessed", initialRetryClaim);
    const retryClaim = repositories.claimWebhookDelivery("github", "delivery-unprocessed", "digest-retry");
    expect(retryClaim).not.toBeNull();
    if (retryClaim === null) throw new Error("delivery retry claim was not reacquired");
    repositories.markWebhookProcessed("delivery-unprocessed", retryClaim);
    expect(repositories.claimWebhookDelivery("github", "delivery-unprocessed", "digest-retry")).toBeNull();

    expect(repositories.recordCiAndEnqueue(repository.id, 7, "old-head", "FAILED")).toBeNull();
    database.sqlite.query("UPDATE ci_snapshots SET observed_at = ? WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ?")
      .run("2000-01-01T00:00:00.000Z", repository.id, 7, "old-head");
    const job = repositories.recordCiAndEnqueue(repository.id, 7, "current-head", "PASSED", undefined, reviewIdentity);
    expect(job?.state).toBe("QUEUED");
    expect(repositories.recordCiAndEnqueue(repository.id, 7, "current-head", "PASSED", undefined, reviewIdentity)?.id).toBe(job?.id);
    repositories.recordCiSnapshot(repository.id, 7, "new-head", "PENDING");
    database.sqlite.query("UPDATE ci_snapshots SET observed_at = ? WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ?")
      .run("2099-01-01T00:00:00.000Z", repository.id, 7, "new-head");
    expect(repositories.enqueueReviewForPassedHead(repository.id, 7, "current-head", reviewIdentity)).toBeNull();
  } finally {
    database.close();
  }
});

test("repository CI policy persists and permits a failing exact head without revoking active work", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const head = "a".repeat(40);
    repositories.upsertRepository({ ...repository, requirePassedCi: false });
    expect(repositories.listRepositories()).toEqual([{ ...repository, enabled: true, useWebhook: false, ciSource: "rest_check_runs", webhookState: "disabled", webhookAttempts: 0, requirePassedCi: false, requiredCiChecks: [], commentOnSelfReview: true }]);
    const job = repositories.recordCiAndEnqueue(repository.id, 7, head, "FAILED", undefined, reviewIdentity);
    expect(job?.state).toBe("QUEUED");
    const running = repositories.claimNextReviewJob();
    expect(running?.state).toBe("RUNNING");
    repositories.recordCiAndEnqueue(repository.id, 7, head, "PENDING", undefined, reviewIdentity);
    expect(repositories.heartbeatReviewJob(running!.id, running!.claimToken!)).toBe("renewed");
  } finally {
    database.close();
  }
});
test("repository review policy persists durable comment fallback configuration", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({ ...repository, requiredCiChecks: ["unit", "lint"], commentOnSelfReview: false });
    expect(repositories.listRepositories()).toMatchObject([{ ...repository, requiredCiChecks: ["unit", "lint"], commentOnSelfReview: false }]);
    expect(database.sqlite.query<{ required_ci_checks: string; comment_on_self_review: number }, [string]>("SELECT required_ci_checks, comment_on_self_review FROM repositories WHERE id = ?").get(repository.id))
      .toEqual({ required_ci_checks: '["unit","lint"]', comment_on_self_review: 0 });
  } finally {
    database.close();
  }
});
test("webhook intent is durable and known-hook cleanup is idempotent", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({ ...repository, useWebhook: true, webhookId: 17, webhookUrl: "https://parang.example/webhook", webhookState: "enabled" });
    expect(repositories.listRepositories()[0]).toMatchObject({ useWebhook: true, webhookId: 17, webhookState: "enabled" });
    expect(repositories.setUseWebhookIntent(repository.id, false)).toBe("updated");
    expect(repositories.listRepositories()[0]).toMatchObject({ useWebhook: false, webhookId: 17, webhookState: "disabling" });
    expect(repositories.completeWebhookLifecycle(repository.id, false)).toBeTrue();
    expect(repositories.listRepositories()[0]).toMatchObject({ useWebhook: false, webhookState: "disabled" });
  } finally {
    database.close();
  }
});
test("contiguous storage migrations preserve existing repositories", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-storage-migration-"));
  const path = join(root, "parang.sqlite");
  try {
    const legacy = new Database(path, { create: true, strict: true });
    legacy.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);");
    for (const migration of migrations.slice(0, -1)) {
      legacy.exec(migration.sql);
      legacy.query("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)").run(migration.version, "2000-01-01T00:00:00.000Z");
    }
    legacy.query("INSERT INTO repositories (id, provider, external_id, owner, name, default_branch, enabled, require_passed_ci, created_at, updated_at) VALUES (?, 'github', ?, ?, ?, ?, 1, 1, ?, ?)")
      .run(repository.id, repository.externalId, repository.owner, repository.name, repository.defaultBranch, "2000-01-01T00:00:00.000Z", "2000-01-01T00:00:00.000Z");
    legacy.query("INSERT INTO completed_review_snapshots (id, repository_id, pull_request_number, head_sha, status, review_state, submitted_at, observed_at) VALUES (?, ?, ?, ?, 'RESOLVED', 'APPROVED', ?, ?)")
      .run("snapshot-v26", repository.id, 7, "a".repeat(40), "2000-01-01T00:01:00.000Z", "2000-01-01T00:02:00.000Z");
    legacy.close();
    const migrated = new ParangDatabase(path);
    expect(new Repositories(migrated).listRepositories()[0]).toMatchObject({ requiredCiChecks: [], commentOnSelfReview: true, useWebhook: false, ciSource: "rest_check_runs", webhookState: "disabled" });
    expect(migrated.sqlite.query<{ status: string }, [string]>("SELECT status FROM completed_review_snapshots WHERE id = ?").get("snapshot-v26")).toEqual({ status: "RESOLVED" });
    expect(migrated.sqlite.query<{ version: number }, []>("SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1").get()).toEqual({ version: 44 });
    migrated.sqlite.query("INSERT INTO merged_review_dismissals (id, repository_id, pull_request_number, head_sha, submitted_at, dismissed_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run("dismissal-v28", repository.id, 7, "a".repeat(40), "2000-01-01T00:01:00.000Z", "2000-01-01T00:03:00.000Z");
    expect(migrated.sqlite.query<{ id: string }, [string]>("SELECT id FROM merged_review_dismissals WHERE repository_id = ?").get(repository.id)).toEqual({ id: "dismissal-v28" });
    migrated.sqlite.query("DELETE FROM repositories WHERE id = ?").run(repository.id);
    expect(migrated.sqlite.query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM merged_review_dismissals WHERE repository_id = ?").get(repository.id)).toEqual({ count: 0 });
    migrated.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);

test("review description snapshots migrate, insert idempotently, and read only bounded projections", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const headSha = "a".repeat(40);
    const baseSha = "b".repeat(40);
    const observation = createDescriptionObservationV1({ title: "Add cache", body: `${"x".repeat(16_384)} suffix-not-retained` });
    const input = {
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      baseSha,
      observedDescriptionDigest: observation.observedDescriptionDigest,
      projectionDigest: observation.projection.projectionDigest,
      projection: observation.projection,
      observedAt: "2026-08-25T00:00:00.000Z",
    };
    const first = repositories.insertOrGetReviewDescriptionSnapshot(input);
    const second = repositories.insertOrGetReviewDescriptionSnapshot({ ...input, observedAt: "2026-08-25T00:01:00.000Z" });
    expect(second).toEqual(first);
    expect(repositories.readReviewDescriptionSnapshot(input)).toEqual(first);
    expect(database.sqlite.query<{ version: number }, []>("SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1").get()).toEqual({ version: 44 });
    expect(database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM review_description_snapshots").get()).toEqual({ count: 1 });
    const stored = database.sqlite.query<{ projection_json: string }, [string]>("SELECT projection_json FROM review_description_snapshots WHERE repository_id = ?").get(repository.id);
    expect(stored?.projection_json.includes("suffix-not-retained")).toBeFalse();
    expect(() => repositories.insertOrGetReviewDescriptionSnapshot({ ...input, projection: { ...input.projection, title: { ...input.projection.title, text: "Different", retainedUtf8Bytes: 9, totalUtf8Bytes: 9, omittedUtf8Bytes: 0 } } })).toThrow(/digest|conflicts/);
  } finally {
    database.close();
  }
});

test("review description snapshots distinguish full-observation and retained-projection digests", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const headSha = "c".repeat(40);
    const baseSha = "d".repeat(40);
    const firstObservation = createDescriptionObservationV1({ title: "Title", body: `${"x".repeat(16_384)} first` });
    const secondObservation = createDescriptionObservationV1({ title: "Title", body: `${"x".repeat(16_384)} second` });
    expect(secondObservation.projection.projectionDigest).toBe(firstObservation.projection.projectionDigest);
    expect(secondObservation.observedDescriptionDigest).not.toBe(firstObservation.observedDescriptionDigest);
    repositories.insertOrGetReviewDescriptionSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 8,
      headSha,
      baseSha,
      observedDescriptionDigest: firstObservation.observedDescriptionDigest,
      projectionDigest: firstObservation.projection.projectionDigest,
      projection: firstObservation.projection,
    });
    expect(repositories.insertOrGetReviewDescriptionSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 8,
      headSha,
      baseSha,
      observedDescriptionDigest: secondObservation.observedDescriptionDigest,
      projectionDigest: secondObservation.projection.projectionDigest,
      projection: secondObservation.projection,
    })).toMatchObject({ observedDescriptionDigest: secondObservation.observedDescriptionDigest });
    expect(database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM review_description_snapshots").get()).toEqual({ count: 2 });
    expect(() => repositories.insertOrGetReviewDescriptionSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 8,
      headSha,
      baseSha,
      observedDescriptionDigest: "not-a-digest",
      projectionDigest: firstObservation.projection.projectionDigest,
      projection: firstObservation.projection,
    })).toThrow(/digest/);
  } finally {
    database.close();
  }
});

test("description identity changes produce a distinct same-head evidence epoch and durable job identity", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({ ...repository, reviewConfigId: reviewIdentity.reviewConfigId });
    const headSha = "e".repeat(40);
    const firstObservation = createDescriptionObservationV1({ title: "Title", body: `${"x".repeat(16_384)} first` });
    const secondObservation = createDescriptionObservationV1({ title: "Title", body: `${"x".repeat(16_384)} second` });
    const first = repositories.recordCiAndEnqueue(repository.id, 81, headSha, "PASSED", undefined, {
      ...reviewIdentity,
      observedDescriptionDigest: firstObservation.observedDescriptionDigest,
      projectionDigest: firstObservation.projection.projectionDigest,
    });
    const second = repositories.recordCiAndEnqueue(repository.id, 81, headSha, "PASSED", undefined, {
      ...reviewIdentity,
      observedDescriptionDigest: secondObservation.observedDescriptionDigest,
      projectionDigest: secondObservation.projection.projectionDigest,
    });
    expect(first?.evidenceEpoch).toBeDefined();
    expect(second?.evidenceEpoch).toBeDefined();
    expect(second!.evidenceEpoch).not.toBe(first!.evidenceEpoch);
    expect(second?.observedDescriptionDigest).toBe(secondObservation.observedDescriptionDigest);
    expect(second?.projectionDigest).toBe(secondObservation.projection.projectionDigest);
    expect(repositories.getReviewEvidenceEpoch(repository.id, 81, headSha, {
      ...reviewIdentity,
      observedDescriptionDigest: secondObservation.observedDescriptionDigest,
      projectionDigest: secondObservation.projection.projectionDigest,
    }).digest).toBe(second!.evidenceEpoch!);
    expect(repositories.getReviewIdentity(repository.id, 81, headSha)).toMatchObject({
      observedDescriptionDigest: secondObservation.observedDescriptionDigest,
      projectionDigest: secondObservation.projection.projectionDigest,
    });
  } finally {
    database.close();
  }
});

test("legacy review jobs without description identity are readable but non-current", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({ ...repository, reviewConfigId: reviewIdentity.reviewConfigId });
    const headSha = "f".repeat(40);
    const legacy = repositories.recordCiAndEnqueue(repository.id, 82, headSha, "PASSED", undefined, legacyReviewIdentity);
    expect(legacy).toBeDefined();
    expect(descriptionIdentityIsCurrent(legacy ?? {})).toBeFalse();
    expect(descriptionIdentityIsCurrent({ observedDescriptionDigest: "a".repeat(64), projectionDigest: "b".repeat(64) })).toBeTrue();
    expect(descriptionIdentityIsCurrent({ observedDescriptionDigest: "A".repeat(64), projectionDigest: "b".repeat(64) })).toBeFalse();
  } finally {
    database.close();
  }
});

test("claiming terminalizes queued jobs without a complete description identity", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = { ...repository, id: "legacy-claim-repo", reviewConfigId: reviewIdentity.reviewConfigId, enabled: true };
    repositories.upsertRepository(configured);
    const queued = repositories.recordCiAndEnqueue(configured.id, 83, "f".repeat(40), "PASSED", undefined, legacyReviewIdentity);
    if (!queued) throw new Error("expected an unsealed queued review job");

    expect(repositories.claimNextReviewJob()).toBeNull();
    expect(database.sqlite.query<{ state: string; error: string | null; completion_code: string | null; claim_token: string | null; lease_expires_at: string | null }, [string]>("SELECT state, error, completion_code, claim_token, lease_expires_at FROM review_jobs WHERE id = ?").get(queued.id)).toEqual({
      state: "CANCELLED",
      error: "description_changed",
      completion_code: "description_changed",
      claim_token: null,
      lease_expires_at: null,
    });
    expect(database.sqlite.query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM review_runs WHERE job_id = ? AND state = 'RUNNING'").get(queued.id)).toEqual({ count: 0 });
  } finally {
    database.close();
  }
});

test("publication description identity rejects malformed keys and binds available exact-head context", () => {
  const observedDescriptionDigest = "a".repeat(64);
  const projectionDigest = "b".repeat(64);
  expect(publicationDescriptionIdentityIsCurrent({
    observedDescriptionDigest,
    projectionDigest,
    descriptionSnapshotKey: "not-a-snapshot-key",
  })).toBeFalse();
  const exact = {
    repositoryId: repository.id,
    pullRequestNumber: 83,
    headSha: "1".repeat(40),
    baseSha: "2".repeat(40),
    observedDescriptionDigest,
    projectionDigest,
    descriptionSnapshotKey: makeDescriptionSnapshotKey({
      repositoryId: repository.id,
      pullRequestNumber: 83,
      headSha: "1".repeat(40),
      baseSha: "2".repeat(40),
      observedDescriptionDigest,
    }),
  };
  expect(publicationDescriptionIdentityIsCurrent(exact)).toBeTrue();
  expect(publicationDescriptionIdentityIsCurrent({ ...exact, repositoryId: "other-repository" })).toBeFalse();
  expect(publicationDescriptionIdentityIsCurrent({ ...exact, pullRequestNumber: 84 })).toBeFalse();
  expect(publicationDescriptionIdentityIsCurrent({ ...exact, headSha: "3".repeat(40) })).toBeFalse();
  expect(publicationDescriptionIdentityIsCurrent({ ...exact, baseSha: "4".repeat(40) })).toBeFalse();
});

test("publication intents and action reservations retain description snapshot identity without retaining raw prose", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({ ...repository, reviewConfigId: reviewIdentity.reviewConfigId });
    const headSha = "1".repeat(40);
    const baseSha = "2".repeat(40);
    const observation = createDescriptionObservationV1({ title: "Identity", body: "bounded body" });
    repositories.insertOrGetReviewDescriptionSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 83,
      headSha,
      baseSha,
      observedDescriptionDigest: observation.observedDescriptionDigest,
      projectionDigest: observation.projection.projectionDigest,
      projection: observation.projection,
    });
    const descriptionSnapshotKey = makeDescriptionSnapshotKey({ repositoryId: repository.id, pullRequestNumber: 83, headSha, baseSha, observedDescriptionDigest: observation.observedDescriptionDigest });
    const actionKey = "publish:APPROVED:identity-83";
    const intent = repositories.upsertReviewPublicationIntent({
      repositoryId: repository.id,
      pullRequestNumber: 83,
      headSha,
      baseSha,
      reviewConfigId: reviewIdentity.reviewConfigId,
      evidenceEpoch: "3".repeat(64),
      descriptionIdentity: { observedDescriptionDigest: observation.observedDescriptionDigest, projectionDigest: observation.projection.projectionDigest, snapshotKey: descriptionSnapshotKey },
      actionKey,
      verdict: "APPROVED",
      body: "review body <!-- parang:identity-83 -->",
    });
    expect(intent).toMatchObject({ observedDescriptionDigest: observation.observedDescriptionDigest, projectionDigest: observation.projection.projectionDigest, descriptionSnapshotKey });
    expect(publicationDescriptionIdentityIsCurrent(intent)).toBeTrue();
    expect(database.sqlite.query<{ observed_description_digest: string; projection_digest: string; description_snapshot_key: string }, [string]>("SELECT observed_description_digest, projection_digest, description_snapshot_key FROM review_publication_intents WHERE id = ?").get(intent.id)).toEqual({ observed_description_digest: observation.observedDescriptionDigest, projection_digest: observation.projection.projectionDigest, description_snapshot_key: descriptionSnapshotKey });

    const reservation = repositories.reserveAction(repository.id, 83, headSha, actionKey, { body: intent.body }, undefined, undefined, intent.evidenceEpoch, { observedDescriptionDigest: observation.observedDescriptionDigest, projectionDigest: observation.projection.projectionDigest, snapshotKey: descriptionSnapshotKey });
    expect(reservation).not.toBeNull();
    if (reservation === null) throw new Error("description-bound action reservation was not acquired");
    repositories.markActionAmbiguous(repository.id, 83, headSha, actionKey, reservation.claimToken);
    expect(repositories.listAmbiguousActionReservations()).toMatchObject([{ observedDescriptionDigest: observation.observedDescriptionDigest, projectionDigest: observation.projection.projectionDigest, descriptionSnapshotKey }]);
    expect(repositories.listPublicationReconciliationActions()).toMatchObject([{ observedDescriptionDigest: observation.observedDescriptionDigest, projectionDigest: observation.projection.projectionDigest, descriptionSnapshotKey }]);
  } finally {
    database.close();
  }
});

test("legacy publication rows migrate with null description identity and remain non-current", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-publication-identity-migration-"));
  const path = join(root, "parang.sqlite");
  const timestamp = "2000-01-01T00:00:00.000Z";
  try {
    const legacy = new Database(path, { create: true, strict: true });
    legacy.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);");
    for (const migration of migrations.slice(0, -1)) {
      legacy.exec(migration.sql);
      legacy.query("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)").run(migration.version, timestamp);
    }
    legacy.query("INSERT INTO repositories (id, provider, external_id, owner, name, default_branch, enabled, require_passed_ci, created_at, updated_at) VALUES (?, 'github', ?, ?, ?, ?, 1, 1, ?, ?)")
      .run(repository.id, repository.externalId, repository.owner, repository.name, repository.defaultBranch, timestamp, timestamp);
    legacy.query("INSERT INTO review_publication_intents (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, evidence_epoch, action_key, verdict, body, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'APPROVED', ?, 'PENDING', ?, ?)")
      .run("legacy-intent-identity", repository.id, 84, "3".repeat(40), "4".repeat(40), reviewIdentity.reviewConfigId, "5".repeat(64), "publish:APPROVED:legacy-identity", "legacy body <!-- parang:legacy-identity -->", timestamp, timestamp);
    legacy.query("INSERT INTO action_reservations (id, repository_id, pull_request_number, head_sha, action_key, state, reserved_at) VALUES (?, ?, ?, ?, ?, 'AMBIGUOUS', ?)")
      .run("legacy-action-identity", repository.id, 84, "3".repeat(40), "publish:APPROVED:legacy-identity", timestamp);
    legacy.close();

    const migrated = new ParangDatabase(path);
    const repositories = new Repositories(migrated);
    const intent = repositories.getReviewPublicationIntent(repository.id, 84, "3".repeat(40), "publish:APPROVED:legacy-identity");
    expect(intent).toBeDefined();
    expect(publicationDescriptionIdentityIsCurrent(intent ?? {})).toBeFalse();
    expect(repositories.listAmbiguousActionReservations()).toEqual([{ repositoryId: repository.id, pullRequestNumber: 84, headSha: "3".repeat(40), actionKey: "publish:APPROVED:legacy-identity" }]);
    expect(repositories.listPublicationReconciliationActions()).toEqual([]);
    expect(migrated.sqlite.query<{ observed_description_digest: string | null; projection_digest: string | null; description_snapshot_key: string | null }, [string]>("SELECT observed_description_digest, projection_digest, description_snapshot_key FROM review_publication_intents WHERE id = ?").get("legacy-intent-identity")).toEqual({ observed_description_digest: null, projection_digest: null, description_snapshot_key: null });
    migrated.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);

test("legacy unsealed live, retry, and pre-publication state is quarantined during startup recovery", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-unsealed-state-migration-"));
  const path = join(root, "parang.sqlite");
  const timestamp = "2000-01-01T00:00:00.000Z";
  try {
    const legacy = new Database(path, { create: true, strict: true });
    legacy.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);");
    for (const migration of migrations.slice(0, -2)) {
      legacy.exec(migration.sql);
      legacy.query("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)").run(migration.version, timestamp);
    }
    legacy.query("INSERT INTO repositories (id, provider, external_id, owner, name, default_branch, enabled, require_passed_ci, created_at, updated_at) VALUES (?, 'github', ?, 'acme', 'unsealed', 'main', 1, 1, ?, ?)")
      .run("unsealed-repo", "acme/unsealed", timestamp, timestamp);
    const insertJob = (id: string, pullRequestNumber: number, state: "QUEUED" | "FAILED", error: string | null): void => {
      legacy.query("INSERT INTO review_jobs (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, requested_at, finished_at, error, completion_code) VALUES (?, 'unsealed-repo', ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(id, pullRequestNumber, `${pullRequestNumber}`.repeat(40), "b".repeat(40), "c".repeat(64), state, timestamp, state === "FAILED" ? timestamp : null, error, error);
    };
    insertJob("legacy-live-unsealed", 201, "QUEUED", null);
    insertJob("legacy-retry-unsealed", 202, "FAILED", "transient failure");
    insertJob("legacy-boundary-unsealed", 203, "FAILED", "publication_ambiguous");
    legacy.query("INSERT INTO review_publication_intents (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, evidence_epoch, action_key, verdict, body, job_id, state, created_at, updated_at) VALUES (?, 'unsealed-repo', ?, ?, ?, ?, ?, ?, 'APPROVED', ?, ?, ?, ?, ?)")
      .run("legacy-pending-unsealed", 202, "202".repeat(20), "b".repeat(40), "c".repeat(64), "e".repeat(64), "publish:APPROVED:pending", "pending <!-- parang:pending-unsealed -->", "legacy-retry-unsealed", "PENDING", timestamp, timestamp);
    legacy.query("INSERT INTO review_publication_intents (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, evidence_epoch, action_key, verdict, body, job_id, state, created_at, updated_at) VALUES (?, 'unsealed-repo', ?, ?, ?, ?, ?, ?, 'APPROVED', ?, ?, ?, ?, ?)")
      .run("legacy-deferred-unsealed", 202, "202".repeat(20), "b".repeat(40), "c".repeat(64), "e".repeat(64), "publish:APPROVED:deferred", "deferred <!-- parang:deferred-unsealed -->", "legacy-retry-unsealed", "DEFERRED", timestamp, timestamp);
    legacy.query("INSERT INTO review_publication_intents (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, evidence_epoch, action_key, verdict, body, job_id, state, created_at, updated_at) VALUES (?, 'unsealed-repo', ?, ?, ?, ?, ?, ?, 'APPROVED', ?, ?, ?, ?, ?)")
      .run("legacy-ambiguous-unsealed", 203, "203".repeat(20), "b".repeat(40), "c".repeat(64), "e".repeat(64), "publish:APPROVED:ambiguous", "ambiguous <!-- parang:ambiguous-unsealed -->", "legacy-boundary-unsealed", "AMBIGUOUS", timestamp, timestamp);
    legacy.query("INSERT INTO action_reservations (id, repository_id, pull_request_number, head_sha, action_key, state, reserved_at, job_id) VALUES (?, 'unsealed-repo', ?, ?, ?, 'RESERVED', ?, ?)")
      .run("legacy-reserved-unsealed", 202, "202".repeat(20), "publish:APPROVED:pending", timestamp, "legacy-retry-unsealed");
    legacy.query("INSERT INTO action_reservations (id, repository_id, pull_request_number, head_sha, action_key, state, reserved_at, job_id) VALUES (?, 'unsealed-repo', ?, ?, ?, 'AMBIGUOUS', ?, ?)")
      .run("legacy-ambiguous-action", 203, "203".repeat(20), "publish:APPROVED:ambiguous", timestamp, "legacy-boundary-unsealed");
    legacy.close();

    const migrated = new ParangDatabase(path);
    expect(migrated.sqlite.query<{ state: string; completion_code: string | null }, [string]>("SELECT state, completion_code FROM review_jobs WHERE id = ?").get("legacy-live-unsealed")).toEqual({ state: "CANCELLED", completion_code: "description_changed" });
    expect(migrated.sqlite.query<{ state: string; completion_code: string | null }, [string]>("SELECT state, completion_code FROM review_jobs WHERE id = ?").get("legacy-retry-unsealed")).toEqual({ state: "FAILED", completion_code: "description_changed" });
    expect(migrated.sqlite.query<{ state: string; last_error: string | null }, [string]>("SELECT state, last_error FROM review_publication_intents WHERE id = ?").get("legacy-pending-unsealed")).toEqual({ state: "RELEASED", last_error: "description_changed" });
    expect(migrated.sqlite.query<{ state: string; last_error: string | null }, [string]>("SELECT state, last_error FROM review_publication_intents WHERE id = ?").get("legacy-deferred-unsealed")).toEqual({ state: "RELEASED", last_error: "description_changed" });
    expect(migrated.sqlite.query<{ state: string }, [string]>("SELECT state FROM action_reservations WHERE id = ?").get("legacy-reserved-unsealed")).toEqual({ state: "RELEASED" });
    expect(migrated.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_publication_intents WHERE id = ?").get("legacy-ambiguous-unsealed")).toEqual({ state: "AMBIGUOUS" });
    expect(migrated.sqlite.query<{ state: string }, [string]>("SELECT state FROM action_reservations WHERE id = ?").get("legacy-ambiguous-action")).toEqual({ state: "AMBIGUOUS" });
    const repositories = new Repositories(migrated);
    expect(migrated.sqlite.query<{ phase: string; code: string; reconciliation: string }, [string]>("SELECT json_extract(detail_json, '$.phase') AS phase, json_extract(detail_json, '$.code') AS code, json_extract(detail_json, '$.reconciliation') AS reconciliation FROM review_publication_intents WHERE id = ?").get("legacy-ambiguous-unsealed")).toEqual({ phase: "recovery", code: "legacy_publication_unprovable", reconciliation: "quarantined" });
    expect(migrated.sqlite.query<{ phase: string; code: string; reconciliation: string }, [string]>("SELECT json_extract(detail_json, '$.phase') AS phase, json_extract(detail_json, '$.code') AS code, json_extract(detail_json, '$.reconciliation') AS reconciliation FROM action_reservations WHERE id = ?").get("legacy-ambiguous-action")).toEqual({ phase: "recovery", code: "legacy_publication_unprovable", reconciliation: "quarantined" });
    expect(repositories.listPublicationReconciliationActions()).toEqual([]);
    expect(repositories.claimNextReviewJob()).toBeNull();
    expect(repositories.retryFailedReviewJob("legacy-retry-unsealed", "missing-ci", 0)).toBe("blocked_stale");
    migrated.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);

test("description edits release pre-POST publication state atomically while preserving ambiguous boundaries", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = { ...repository, id: "edit-cleanup-repo", reviewConfigId: reviewIdentity.reviewConfigId };
    repositories.upsertRepository(configured);
    const requestEpoch = "2026-08-25T00:00:00.000Z";
    const headSha = "a".repeat(40);
    const baseSha = "b".repeat(40);
    repositories.upsertReviewRequest({ repositoryId: configured.id, pullRequestNumber: 301, headSha, source: "poll", requestedAt: requestEpoch });
    const firstObservation = createDescriptionObservationV1({ title: "First", body: "before edit" });
    const secondObservation = createDescriptionObservationV1({ title: "Second", body: "after edit" });
    const initial = repositories.recordCiAndEnqueue(configured.id, 301, headSha, "PASSED", undefined, {
      baseSha,
      reviewConfigId: configured.reviewConfigId!,
      observedDescriptionDigest: firstObservation.observedDescriptionDigest,
      projectionDigest: firstObservation.projection.projectionDigest,
    });
    if (!initial) throw new Error("expected initial automatic job");
    const identity = (observation: typeof firstObservation, actionKey: string) => ({
      observedDescriptionDigest: observation.observedDescriptionDigest,
      projectionDigest: observation.projection.projectionDigest,
      snapshotKey: makeDescriptionSnapshotKey({ repositoryId: configured.id, pullRequestNumber: 301, headSha, baseSha, observedDescriptionDigest: observation.observedDescriptionDigest }),
      actionKey,
    });
    const pendingKey = "publish:APPROVED:edit-pending";
    const deferredKey = "publish:APPROVED:edit-deferred";
    const ambiguousKey = "publish:APPROVED:edit-ambiguous";
    const pendingIntent = repositories.upsertReviewPublicationIntent({
      repositoryId: configured.id, pullRequestNumber: 301, headSha, baseSha, reviewConfigId: configured.reviewConfigId!, evidenceEpoch: "1".repeat(64),
      ...identity(firstObservation, pendingKey), verdict: "APPROVED", body: "pending <!-- parang:edit-pending -->", jobId: initial.id, state: "PENDING",
    });
    const deferredIntent = repositories.upsertReviewPublicationIntent({
      repositoryId: configured.id, pullRequestNumber: 301, headSha, baseSha, reviewConfigId: configured.reviewConfigId!, evidenceEpoch: "2".repeat(64),
      ...identity(firstObservation, deferredKey), verdict: "APPROVED", body: "deferred <!-- parang:edit-deferred -->", jobId: initial.id, state: "DEFERRED",
    });
    const pendingReservation = repositories.reserveAction(configured.id, 301, headSha, pendingKey, { body: pendingIntent.body }, undefined, initial.id, pendingIntent.evidenceEpoch, identity(firstObservation, pendingKey));
    const deferredReservation = repositories.reserveAction(configured.id, 301, headSha, deferredKey, { body: deferredIntent.body }, undefined, initial.id, deferredIntent.evidenceEpoch, identity(firstObservation, deferredKey));
    expect(pendingReservation).not.toBeNull();
    expect(deferredReservation).not.toBeNull();
    const ambiguousReservation = repositories.reserveAction(configured.id, 301, headSha, ambiguousKey, { body: "ambiguous <!-- parang:edit-ambiguous -->" }, undefined, initial.id, "3".repeat(64), identity(firstObservation, ambiguousKey));
    if (!ambiguousReservation) throw new Error("expected ambiguous reservation");
    repositories.markActionAmbiguous(configured.id, 301, headSha, ambiguousKey, ambiguousReservation.claimToken);
    repositories.upsertReviewPublicationIntent({
      repositoryId: configured.id, pullRequestNumber: 301, headSha, baseSha, reviewConfigId: configured.reviewConfigId!, evidenceEpoch: "3".repeat(64),
      ...identity(firstObservation, ambiguousKey), verdict: "APPROVED", body: "ambiguous <!-- parang:edit-ambiguous -->", jobId: initial.id, state: "AMBIGUOUS",
    });

    const outcome = repositories.reconcileAutomaticDescriptionEdit({
      repositoryId: configured.id,
      pullRequestNumber: 301,
      headSha,
      baseSha,
      reviewConfigId: configured.reviewConfigId!,
      requestAuthority: "assignment",
      requestEpoch,
      status: "PASSED",
      observedDescriptionDigest: secondObservation.observedDescriptionDigest,
      projectionDigest: secondObservation.projection.projectionDigest,
      projection: secondObservation.projection,
    });
    expect(outcome).toMatchObject({ outcome: "requeued", job: { id: initial.id, observedDescriptionDigest: secondObservation.observedDescriptionDigest } });
    expect(database.sqlite.query<{ state: string; last_error: string | null }, [string]>("SELECT state, last_error FROM review_publication_intents WHERE id = ?").get(pendingIntent.id)).toEqual({ state: "RELEASED", last_error: "description_changed" });
    expect(database.sqlite.query<{ state: string; last_error: string | null }, [string]>("SELECT state, last_error FROM review_publication_intents WHERE id = ?").get(deferredIntent.id)).toEqual({ state: "RELEASED", last_error: "description_changed" });
    expect(database.sqlite.query<{ state: string }, [string]>("SELECT state FROM action_reservations WHERE action_key = ?").get(pendingKey)).toEqual({ state: "RELEASED" });
    expect(database.sqlite.query<{ state: string }, [string]>("SELECT state FROM action_reservations WHERE action_key = ?").get(deferredKey)).toEqual({ state: "RELEASED" });
    expect(database.sqlite.query<{ state: string }, [string]>("SELECT state FROM action_reservations WHERE action_key = ?").get(ambiguousKey)).toEqual({ state: "AMBIGUOUS" });
    const ambiguousIntent = repositories.getReviewPublicationIntent(configured.id, 301, headSha, ambiguousKey, "3".repeat(64));
    expect(ambiguousIntent?.state).toBe("AMBIGUOUS");
  } finally {
    database.close();
  }
});

test("legacy lane-context migration stamps only exact preexisting complete generations", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-lane-context-migration-"));
  const path = join(root, "parang.sqlite");
  const timestamp = "2000-01-01T00:00:00.000Z";
  const headFor = (number: number): string => number.toString(16).padStart(2, "0").repeat(20);
  const diagnostic = (lane: string, overrides: Record<string, unknown> = {}): string => JSON.stringify({ lane, category: "transport_error", rootError: "lane context contains a non-JSON value", retryable: false, ...overrides });
  try {
    const legacy = new Database(path, { create: true, strict: true });
    legacy.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);");
    for (const migration of migrations.filter((candidate) => candidate.version < 36)) {
      legacy.exec(migration.sql);
      legacy.query("INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)").run(migration.version, timestamp);
    }
    legacy.query("INSERT INTO repositories (id, provider, external_id, owner, name, default_branch, enabled, require_passed_ci, created_at, updated_at) VALUES (?, 'github', ?, ?, ?, ?, 1, 1, ?, ?)")
      .run("lane-context-repo", "lane-context-external", "acme", "lane-context", "main", timestamp, timestamp);
    const insertJob = (jobId: string, pullRequestNumber: number): void => {
      legacy.query("INSERT INTO review_jobs (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, requested_at, finished_at, error, completion_code) VALUES (?, ?, ?, ?, ?, ?, 'FAILED', ?, ?, 'controller_lanes_exhausted', 'controller_lanes_exhausted')")
        .run(jobId, "lane-context-repo", pullRequestNumber, headFor(pullRequestNumber), reviewIdentity.baseSha, reviewIdentity.reviewConfigId, timestamp, timestamp);
    };
    const insertGeneration = (_jobId: string, pullRequestNumber: number, sessionId: string, generation: number, jobOwner: string | null, laneDiagnostics: readonly string[], state = "FAILED"): void => {
      legacy.query("INSERT INTO review_sessions (id, repository_id, pull_request_number, head_sha, base_sha, preset_id, generation, task_id, job_id, state, created_at, updated_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(sessionId, "lane-context-repo", pullRequestNumber, headFor(pullRequestNumber), reviewIdentity.baseSha, reviewIdentity.reviewConfigId, generation, `${sessionId}-task`, jobOwner, state, timestamp, timestamp, timestamp);
      for (const [index, lane] of ["A1", "A2", "A3", "A4", "A5"].entries()) {
        const terminalJson = laneDiagnostics[index];
        if (terminalJson === undefined) continue;
        legacy.query("INSERT INTO review_lane_allocations (id, session_id, generation, lane, attempt, max_attempts, state, terminal_json, created_at, updated_at, finished_at, protocol_session_nonce, protocol_lane_nonce, snapshot_digest) VALUES (?, ?, ?, ?, 1, 2, ?, ?, ?, ?, ?, ?, ?, ?)")
          .run(`${sessionId}-${lane}`, sessionId, generation, lane, state, terminalJson, timestamp, timestamp, timestamp, `${sessionId}-protocol`, `${sessionId}-${lane}-protocol`, "d".repeat(64));
      }
    };

    insertJob("legacy-exact", 101);
    insertGeneration("legacy-exact", 101, "legacy-exact-session", 1, "legacy-exact", [diagnostic("A1"), diagnostic("A2"), diagnostic("A3"), diagnostic("A4"), diagnostic("A5")]);

    insertJob("legacy-mixed", 102);
    insertGeneration("legacy-mixed", 102, "legacy-mixed-session", 1, "legacy-mixed", [
      diagnostic("A1"), diagnostic("A2"), diagnostic("A3", { category: "assistant_error" }), diagnostic("A4", { category: "completion_schema", rootError: "schema mismatch" }), diagnostic("A5"),
    ]);

    insertJob("legacy-partial", 103);
    insertGeneration("legacy-partial", 103, "legacy-partial-session", 1, "legacy-partial", [diagnostic("A1"), diagnostic("A2"), diagnostic("A3"), diagnostic("A4")]);

    insertJob("legacy-publication-owned", 104);
    insertGeneration("legacy-publication-owned", 104, "legacy-publication-owned-session", 1, "legacy-publication-owned", [diagnostic("A1"), diagnostic("A2"), diagnostic("A3"), diagnostic("A4"), diagnostic("A5")]);
    legacy.query("INSERT INTO review_publication_intents (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, evidence_epoch, action_key, verdict, body, job_id, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'APPROVED', 'legacy publication', ?, 'PENDING', ?, ?)")
      .run("legacy-publication-intent", "lane-context-repo", 104, headFor(104), reviewIdentity.baseSha, reviewIdentity.reviewConfigId, "e".repeat(64), "publish:APPROVED:legacy", "legacy-publication-owned", timestamp, timestamp);

    insertJob("legacy-detached", 105);
    insertGeneration("legacy-detached", 105, "legacy-detached-session", 1, null, [diagnostic("A1"), diagnostic("A2"), diagnostic("A3"), diagnostic("A4"), diagnostic("A5")]);

    insertJob("legacy-owned-partial", 106);
    insertGeneration("legacy-owned-partial", 106, "legacy-owned-partial-old", 1, null, [diagnostic("A1"), diagnostic("A2"), diagnostic("A3"), diagnostic("A4"), diagnostic("A5")]);
    insertGeneration("legacy-owned-partial", 106, "legacy-owned-partial-current", 2, "legacy-owned-partial", [diagnostic("A1"), diagnostic("A2"), diagnostic("A3"), diagnostic("A4")]);
    legacy.close();

    const migrated = new ParangDatabase(path);
    const readSignature = (sessionId: string, lane: string): string | null => migrated.sqlite.query<{ legacy_signature: string | null }, [string, string]>("SELECT json_extract(terminal_json, '$.legacySignature') AS legacy_signature FROM review_lane_allocations WHERE session_id = ? AND lane = ?").get(sessionId, lane)?.legacy_signature ?? null;
    expect(["A1", "A2", "A3", "A4", "A5"].map((lane) => readSignature("legacy-exact-session", lane))).toEqual([LEGACY_LANE_CONTEXT_UNDEFINED_FIELD_SIGNATURE, LEGACY_LANE_CONTEXT_UNDEFINED_FIELD_SIGNATURE, LEGACY_LANE_CONTEXT_UNDEFINED_FIELD_SIGNATURE, LEGACY_LANE_CONTEXT_UNDEFINED_FIELD_SIGNATURE, LEGACY_LANE_CONTEXT_UNDEFINED_FIELD_SIGNATURE]);
    expect(["A1", "A2", "A3", "A4", "A5"].map((lane) => readSignature("legacy-detached-session", lane))).toEqual([LEGACY_LANE_CONTEXT_UNDEFINED_FIELD_SIGNATURE, LEGACY_LANE_CONTEXT_UNDEFINED_FIELD_SIGNATURE, LEGACY_LANE_CONTEXT_UNDEFINED_FIELD_SIGNATURE, LEGACY_LANE_CONTEXT_UNDEFINED_FIELD_SIGNATURE, LEGACY_LANE_CONTEXT_UNDEFINED_FIELD_SIGNATURE]);
    for (const sessionId of ["legacy-mixed-session", "legacy-partial-session", "legacy-publication-owned-session", "legacy-owned-partial-old", "legacy-owned-partial-current"]) {
      expect(migrated.sqlite.query<{ count: number }, [string, string]>("SELECT COUNT(*) AS count FROM review_lane_allocations WHERE session_id = ? AND json_extract(terminal_json, '$.legacySignature') = ?").get(sessionId, LEGACY_LANE_CONTEXT_UNDEFINED_FIELD_SIGNATURE)).toEqual({ count: 0 });
    }
    migrated.close();

    const reopened = new ParangDatabase(path);
    expect(reopened.sqlite.query<{ count: number }, [string, string]>("SELECT COUNT(*) AS count FROM review_lane_allocations WHERE session_id = ? AND json_extract(terminal_json, '$.legacySignature') = ?").get("legacy-exact-session", LEGACY_LANE_CONTEXT_UNDEFINED_FIELD_SIGNATURE)).toEqual({ count: 5 });
    expect(reopened.sqlite.query<{ version: number }, []>("SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1").get()).toEqual({ version: 44 });
    reopened.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);

test("lane-context migration does not authorize generic failures created after migration", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({ ...repository, id: "post-migration-lane-context", reviewConfigId: reviewIdentity.reviewConfigId });
    const timestamp = new Date().toISOString();
    const headSha = "f".repeat(40);
    database.sqlite.query("INSERT INTO review_jobs (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, requested_at, finished_at, error, completion_code) VALUES (?, ?, ?, ?, ?, ?, 'FAILED', ?, ?, 'controller_lanes_exhausted', 'controller_lanes_exhausted')")
      .run("post-migration-job", "post-migration-lane-context", 107, headSha, reviewIdentity.baseSha, reviewIdentity.reviewConfigId, timestamp, timestamp);
    database.sqlite.query("INSERT INTO review_sessions (id, repository_id, pull_request_number, head_sha, base_sha, preset_id, generation, task_id, job_id, state, created_at, updated_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, 'FAILED', ?, ?, ?)")
      .run("post-migration-session", "post-migration-lane-context", 107, headSha, reviewIdentity.baseSha, reviewIdentity.reviewConfigId, "post-migration-session-task", "post-migration-job", timestamp, timestamp, timestamp);
    for (const lane of ["A1", "A2", "A3", "A4", "A5"]) database.sqlite.query("INSERT INTO review_lane_allocations (id, session_id, generation, lane, attempt, max_attempts, state, terminal_json, created_at, updated_at, finished_at, protocol_session_nonce, protocol_lane_nonce, snapshot_digest) VALUES (?, ?, 1, ?, 1, 2, 'FAILED', ?, ?, ?, ?, ?, ?, ?)")
      .run(`post-migration-${lane}`, "post-migration-session", lane, JSON.stringify({ category: "transport_error", rootError: "lane context contains a non-JSON value", retryable: false }), timestamp, timestamp, timestamp, "post-migration-session-protocol", `post-migration-${lane}-protocol`, "d".repeat(64));
    expect(database.sqlite.query<{ count: number }, [string, string]>("SELECT COUNT(*) AS count FROM review_lane_allocations WHERE session_id = ? AND json_extract(terminal_json, '$.legacySignature') = ?").get("post-migration-session", LEGACY_LANE_CONTEXT_UNDEFINED_FIELD_SIGNATURE)).toEqual({ count: 0 });
    expect(repositories.controllerLanesExhaustionClassification("post-migration-job")).toMatchObject({ kind: "rejected", outcome: "restart_rejected_deterministic" });
  } finally {
    database.close();
  }
});

test("repository identity conflicts preserve the original row and its foreign-key work", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    repositories.recordCiSnapshot(repository.id, 7, "a".repeat(40), "PENDING");

    expect(() => repositories.upsertRepository({ ...repository, id: "repo-2", owner: "other" })).toThrow(RepositoryIdentityConflictError);
    expect(repositories.listRepositories()).toMatchObject([repository]);
    expect(repositories.listPendingCiObservations()).toEqual([
      { repositoryId: repository.id, pullRequestNumber: 7, headSha: "a".repeat(40) },
    ]);
  } finally {
    database.close();
  }
});

test("repository seed conflicts fail while same-id seeds remain idempotent and preserve tombstones", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.seedRepository(repository);
    repositories.seedRepository({ ...repository, owner: "changed" });
    expect(repositories.listRepositories()).toMatchObject([repository]);
    repositories.upsertRepository({ ...repository, owner: "updated" });
    expect(repositories.listRepositories()).toMatchObject([{ ...repository, owner: "updated" }]);
    repositories.seedRepository({ ...repository, owner: "changed" });
    expect(repositories.listRepositories()).toMatchObject([{ ...repository, owner: "updated" }]);

    expect(() => repositories.seedRepository({ ...repository, id: "repo-2" })).toThrow(RepositoryIdentityConflictError);
    repositories.removeRepository(repository.id);
    repositories.seedRepository(repository);
    expect(repositories.listEnabledRepositories()).toEqual([]);
  } finally {
    database.close();
  }
});

test("PASSED enqueue rejects blank, legacy, and malformed review identities without a job row", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const oldPolicy = "a".repeat(64);
    repositories.upsertRepository({ ...repository, reviewConfigId: oldPolicy });
    for (const identity of [
      { baseSha: "", reviewConfigId: oldPolicy },
      { baseSha: "c".repeat(40), reviewConfigId: "legacy" },
      { baseSha: "not-a-commit-sha", reviewConfigId: oldPolicy },
    ]) {
      expect(() => repositories.recordCiAndEnqueue(repository.id, 7, "d".repeat(40), "PASSED", undefined, identity)).toThrow(TypeError);
    }
    expect(database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM review_jobs").get()).toEqual({ count: 0 });
    expect(database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM ci_snapshots").get()).toEqual({ count: 0 });
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally {
    database.close();
  }
});

test("claiming never executes queued work whose policy no longer matches the repository", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const oldPolicy = "a".repeat(64);
    const currentPolicy = "b".repeat(64);
    repositories.upsertRepository({ ...repository, reviewConfigId: oldPolicy });
    repositories.recordCiAndEnqueue(repository.id, 7, "d".repeat(40), "PASSED", undefined, { baseSha: "e".repeat(40), reviewConfigId: oldPolicy, observedDescriptionDigest: "d".repeat(64), projectionDigest: "e".repeat(64) });
    database.sqlite.query("UPDATE repositories SET review_config_id = ? WHERE id = ?").run(currentPolicy, repository.id);

    expect(repositories.claimNextReviewJob()).toBeNull();
    expect(database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE repository_id = ?").get(repository.id)).toEqual({ state: "QUEUED" });
  } finally {
    database.close();
  }
});

test("outbox delivery can be claimed and sent only once", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const id = repositories.enqueueOutbox("review.completed", { review: 1 });
    const message = repositories.claimNextOutboxMessage();
    expect(message?.id).toBe(id);
    expect(message?.claimToken).toEqual(expect.any(String));
    if (!message) throw new Error("outbox message was not claimed");
    expect(() => repositories.markOutboxSent(id, "stale-token")).toThrow();
    repositories.markOutboxSent(id, message.claimToken);
    expect(repositories.claimNextOutboxMessage()).toBeNull();
  } finally {
    database.close();
  }
});
test("SQLite repository add and remove persist across new process-style database instances", async () => {
  const root = await mkdtemp(join(tmpdir(), "parang-storage-"));
  const path = join(root, "parang.sqlite");
  try {
    const first = new ParangDatabase(path);
    new Repositories(first).upsertRepository(repository);
    first.close();

    const second = new ParangDatabase(path);
    const reloaded = new Repositories(second);
    expect(reloaded.listRepositories()).toMatchObject([repository]);
    expect(reloaded.removeRepository(repository.id)).toBeTrue();
    second.close();

    const third = new ParangDatabase(path);
    expect(new Repositories(third).listEnabledRepositories()).toEqual([]);
    third.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("dashboard status bounds sessions to 200 newest rows in deterministic order", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const sessionIds: string[] = [];
    for (let index = 0; index <= 200; index += 1) {
      const sessionId = `session-${index}`;
      sessionIds.push(sessionId);
      repositories.admitControllerSession({
        repositoryId: repository.id,
        pullRequestNumber: index + 1,
        headSha: index.toString(16).padStart(40, "0"),
        baseSha: "b".repeat(40),
        presetId: "c".repeat(64),
        generation: 1,
      }, sessionId, `task-${index}`);
      database.sqlite.query("UPDATE review_sessions SET updated_at = ? WHERE id = ?")
        .run(new Date(1_700_000_000_000 + index * 1_000).toISOString(), sessionId);
    }

    const sessions = repositories.reviewControllerStatus();
    expect(sessions).toHaveLength(200);
    expect(sessions.map((session) => session.sessionId)).toEqual(sessionIds.slice(1).reverse());
    expect(sessions[0]?.lanes).toHaveLength(5);
    expect(sessions.every((session) => session.state === "ADMITTED")).toBeTrue();
  } finally {
    database.close();
  }
});

test("dashboard status exposes bounded failed and user-stopped inactive rows as noncancellable", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const stoppedIds: string[] = [];
    for (let index = 0; index <= 50; index += 1) {
      const job = repositories.recordCiAndEnqueue(repository.id, index + 1, index.toString(16).padStart(40, "0"), "PASSED", undefined, reviewIdentity);
      if (!job) throw new Error("expected a queued review job");
      const reason = index % 2 === 0 ? "cancelled_by_dashboard" : "cancelled_by_chat";
      expect(repositories.cancelDashboardJob(job.id, reason)).toMatchObject({ outcome: "cancelled", jobId: job.id });
      stoppedIds.push(job.id);
    }
    const disallowed = repositories.recordCiAndEnqueue(repository.id, 1000, "d".repeat(40), "PASSED", undefined, reviewIdentity);
    if (!disallowed) throw new Error("expected a disallowed stopped row");
    expect(repositories.cancelDashboardJob(disallowed.id, "worker_failure")).toMatchObject({ outcome: "cancelled", jobId: disallowed.id });
    database.sqlite.query("UPDATE review_jobs SET finished_at = ? WHERE state = 'CANCELLED'").run("2026-01-01T00:00:00.000Z");

    const status = repositories.dashboardStatus();
    expect(status.jobs).toHaveLength(50);
    expect(status.jobs.map((job) => job.id)).toEqual(stoppedIds.slice(1).reverse());
    expect(status.jobs.every((job) => job.state === "CANCELLED" && job.cancellable === false)).toBeTrue();
    expect(status.jobs.some((job) => job.id === disallowed.id)).toBeFalse();
  } finally {
    database.close();
  }
});

test("dashboard status projects failed reviews into the inactive lane", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository(repository);
    const job = repositories.recordCiAndEnqueue(repository.id, 7, "f".repeat(40), "PASSED", undefined, reviewIdentity);
    if (!job) throw new Error("expected queued review job");
    const claimed = repositories.claimNextReviewJob();
    if (!claimed?.claimToken) throw new Error("expected running review job");
    repositories.failReviewJob(claimed.id, claimed.claimToken, "worker failed");
    expect(repositories.dashboardStatus().jobs).toMatchObject([{ id: job.id, state: "FAILED", cancellable: false }]);
  } finally {
    database.close();
  }
});

test("dashboard history suppresses stale terminal PRs and tags only retained merged-without-fix evidence", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = { ...repository, requirePassedCi: false, reviewConfigId: reviewIdentity.reviewConfigId };
    repositories.upsertRepository(configured);
    const fail = (pullRequestNumber: number, headSha: string): void => {
      repositories.recordCiAndEnqueue(configured.id, pullRequestNumber, headSha, "FAILED", undefined, reviewIdentity);
      const claimed = repositories.claimNextReviewJob();
      if (!claimed?.claimToken) throw new Error("expected a running failed job");
      repositories.failReviewJob(claimed.id, claimed.claimToken, "worker failed");
    };
    fail(7, "a".repeat(40));
    fail(8, "b".repeat(40));
    fail(9, "c".repeat(40));
    const stopped = repositories.recordCiAndEnqueue(configured.id, 10, "d".repeat(40), "PASSED", undefined, reviewIdentity);
    if (!stopped) throw new Error("expected a queued stopped job");
    expect(repositories.cancelDashboardJob(stopped.id, "cancelled_by_dashboard")).toMatchObject({ outcome: "cancelled" });
    repositories.recordCompletedReviewSnapshot({ repositoryId: configured.id, pullRequestNumber: 8, headSha: "b".repeat(40), status: "STALE", staleReason: "closed" });
    repositories.recordCompletedReviewSnapshot({ repositoryId: configured.id, pullRequestNumber: 9, headSha: "c".repeat(40), status: "MERGED", reviewState: "CHANGES_REQUESTED", submittedAt: "2026-08-20T00:00:00.000Z" });
    repositories.recordCompletedReviewSnapshot({ repositoryId: configured.id, pullRequestNumber: 10, headSha: "d".repeat(40), status: "STALE", staleReason: "closed" });
    const historical = repositories.recordCiAndEnqueue(configured.id, 11, "1".repeat(40), "PASSED", undefined, reviewIdentity);
    if (!historical) throw new Error("expected a historical completed job");
    const historicalClaim = repositories.claimNextReviewJob();
    if (!historicalClaim?.claimToken) throw new Error("expected a historical completed claim");
    repositories.completeReviewJob(historicalClaim.id, historicalClaim.claimToken, "APPROVED", { publicationBody: "historical completion" });
    repositories.recordCompletedReviewSnapshot({ repositoryId: configured.id, pullRequestNumber: 11, headSha: "2".repeat(40), status: "STALE", staleReason: "merged" });
    expect(repositories.dashboardStatus().jobs.map((job) => job.pullRequestNumber)).toEqual([7]);
    expect(repositories.dashboardStatus().cards.some((card) => card.pullRequestNumber === 11)).toBeFalse();
    expect(repositories.dashboardStatus().completedReviews).toMatchObject([{
      pullRequestNumber: 9,
      reviewState: "CHANGES_REQUESTED",
      tag: "MERGED WITHOUT FIX",
    }]);
    expect(() => repositories.recordCompletedReviewSnapshot({ repositoryId: configured.id, pullRequestNumber: 10, headSha: "d".repeat(40), status: "MERGED", reviewState: "APPROVED", submittedAt: "2026-08-20T00:00:00.000Z" })).toThrow(TypeError);
    repositories.recordDiscoveryHealth(configured.id, "completed_reviews", "success");
    database.sqlite.query("UPDATE completed_review_snapshots SET observed_at = '2000-01-01T00:00:00.000Z' WHERE pull_request_number = 9").run();
    expect(repositories.dashboardStatus().completedReviews).toMatchObject([{ pullRequestNumber: 9, tag: "MERGED WITHOUT FIX" }]);

    const currentHead = "e".repeat(40);
    repositories.upsertReviewRequest({ repositoryId: configured.id, pullRequestNumber: 8, headSha: currentHead, source: "poll", requestedAt: "2026-08-21T00:01:00.000Z" });
    expect(repositories.dashboardStatus().cards).toEqual(expect.arrayContaining([
      expect.objectContaining({ pullRequestNumber: 8, headSha: currentHead, kind: "REQUESTED_AWAITING_CI" }),
    ]));
  } finally {
    database.close();
  }
});

test("merged review dismissal is exact-epoch, idempotent, and reopens only on new evidence", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({ ...repository, requirePassedCi: false });
    const mergedHead = "a".repeat(40);
    const mergedAt = "2026-08-20T00:00:00.000Z";
    repositories.recordCompletedReviewSnapshot({ repositoryId: repository.id, pullRequestNumber: 21, headSha: mergedHead, status: "MERGED", reviewState: "CHANGES_REQUESTED", submittedAt: mergedAt });
    expect(repositories.dashboardStatus().completedReviews).toHaveLength(1);
    expect(repositories.dismissMergedCompletedReview(repository.id, 21, mergedHead)).toBe("dismissed");
    expect(repositories.dismissMergedCompletedReview(repository.id, 21, mergedHead)).toBe("dismissed");
    expect(repositories.dashboardStatus().completedReviews).toEqual([]);
    expect(database.sqlite.query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM audit_log WHERE event_type = ?").get("dashboard.merged_review_dismissed")).toEqual({ count: 1 });

    repositories.recordCompletedReviewSnapshot({ repositoryId: repository.id, pullRequestNumber: 21, headSha: mergedHead, status: "MERGED", reviewState: "CHANGES_REQUESTED", submittedAt: mergedAt });
    expect(repositories.dashboardStatus().completedReviews).toEqual([]);
    expect(repositories.dismissMergedCompletedReview(repository.id, 21, "b".repeat(40))).toBe("conflict");

    repositories.recordCompletedReviewSnapshot({ repositoryId: repository.id, pullRequestNumber: 21, headSha: "c".repeat(40), status: "STALE", staleReason: "closed" });
    expect(repositories.dashboardStatus().completedReviews).toEqual([]);
    expect(repositories.dismissMergedCompletedReview(repository.id, 21, mergedHead)).toBe("conflict");
    repositories.recordCompletedReviewSnapshot({ repositoryId: repository.id, pullRequestNumber: 21, headSha: "d".repeat(40), status: "RESOLVED", reviewState: "APPROVED", submittedAt: "2026-08-21T00:00:00.000Z" });
    expect(repositories.dashboardStatus().completedReviews).toMatchObject([{ pullRequestNumber: 21, headSha: "d".repeat(40) }]);
    repositories.recordCompletedReviewSnapshot({ repositoryId: repository.id, pullRequestNumber: 21, headSha: "e".repeat(40), status: "MERGED", reviewState: "CHANGES_REQUESTED", submittedAt: "2026-08-22T00:00:00.000Z" });
    expect(repositories.dashboardStatus().completedReviews).toMatchObject([{ pullRequestNumber: 21, headSha: "e".repeat(40), tag: "MERGED WITHOUT FIX" }]);
    expect(repositories.dismissMergedCompletedReview(repository.id, 99, mergedHead)).toBe("not_found");
    expect(repositories.dismissMergedCompletedReview("missing", 21, mergedHead)).toBe("not_found");
    expect(() => repositories.dismissMergedCompletedReview(repository.id, 0, mergedHead)).toThrow(TypeError);
    expect(() => repositories.dismissMergedCompletedReview(repository.id, 21, "bad")).toThrow(TypeError);
  } finally {
    database.close();
  }
});

test("dismissed merged evidence never places its terminal job in Inactive", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({ ...repository, requirePassedCi: false });
    const headSha = "f".repeat(40);
    const job = repositories.recordCiAndEnqueue(repository.id, 22, headSha, "FAILED", undefined, reviewIdentity);
    if (!job) throw new Error("expected queued job");
    const running = repositories.claimNextReviewJob();
    if (!running?.claimToken) throw new Error("expected running job");
    repositories.failReviewJob(running.id, running.claimToken, "failed");
    repositories.recordCompletedReviewSnapshot({ repositoryId: repository.id, pullRequestNumber: 22, headSha, status: "MERGED", reviewState: "CHANGES_REQUESTED", submittedAt: "2026-08-20T00:00:00.000Z" });
    expect(repositories.dismissMergedCompletedReview(repository.id, 22, headSha)).toBe("dismissed");
    expect(repositories.dashboardStatus().jobs).toEqual([]);
  } finally {
    database.close();
  }
});

test("current review request projection keeps one exact-head dashboard card across transitions", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({ ...repository, id: "projection-repo", reviewConfigId: reviewIdentity.reviewConfigId });
    const oldHead = "1".repeat(40);
    const currentHead = "2".repeat(40);
    repositories.upsertReviewRequest({ repositoryId: "projection-repo", pullRequestNumber: 7, headSha: oldHead, source: "webhook", requestedAt: "2026-08-21T00:00:00.000Z" });
    expect(repositories.dashboardStatus().requested).toMatchObject([{ pullRequestNumber: 7, headSha: oldHead }]);
    repositories.recordCiAndEnqueue("projection-repo", 7, oldHead, "PASSED", undefined, reviewIdentity);
    repositories.upsertReviewRequest({ repositoryId: "projection-repo", pullRequestNumber: 7, headSha: currentHead, source: "poll", requestedAt: "2026-08-21T00:01:00.000Z" });
    const transitioned = repositories.dashboardStatus();
    const transitionedCards = transitioned.cards.filter((card) => card.pullRequestNumber === 7);
    expect(transitionedCards).toHaveLength(1);
    expect(transitioned.requested).toMatchObject([{ pullRequestNumber: 7, headSha: currentHead }]);
    repositories.recordCiSnapshot("projection-repo", 7, currentHead, "PENDING", undefined, true);
    expect(repositories.dashboardStatus().waitingForCi).toMatchObject([{ pullRequestNumber: 7, headSha: currentHead }]);
    expect(repositories.dashboardStatus().requested).toEqual([]);
    repositories.clearReviewRequest("projection-repo", 7, "old head removal", oldHead);
    expect(repositories.listOpenReviewRequests("projection-repo")).toHaveLength(1);
    repositories.clearReviewRequest("projection-repo", 7, "verified removal", currentHead);
    expect(repositories.listOpenReviewRequests("projection-repo")).toEqual([]);
  } finally {
    database.close();
  }
});

test("review request bootstrap preserves same-epoch failures and admits newer exact evidence", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = { ...repository, id: "bootstrap-failed-repo", reviewConfigId: reviewIdentity.reviewConfigId };
    repositories.upsertRepository(configured);
    const failedHead = "9".repeat(40);
    const newerHead = "8".repeat(40);
    repositories.upsertReviewRequest({ repositoryId: configured.id, pullRequestNumber: 7, headSha: failedHead, source: "poll", requestedAt: "2026-08-22T00:00:00.000Z" });
    const job = repositories.recordCiAndEnqueue(configured.id, 7, failedHead, "PASSED", undefined, reviewIdentity);
    if (!job) throw new Error("expected queued job");
    const running = repositories.claimNextReviewJob();
    if (!running?.claimToken) throw new Error("expected running job");
    repositories.failReviewJob(running.id, running.claimToken, "transient lane failure");
    repositories.upsertReviewRequest({ repositoryId: configured.id, pullRequestNumber: 7, headSha: failedHead, source: "poll", requestedAt: "2026-08-22T00:00:00.000Z" });
    expect(repositories.listReviewRequestsNeedingCi(configured.id)).toEqual([]);
    repositories.upsertReviewRequest({ repositoryId: configured.id, pullRequestNumber: 8, headSha: newerHead, source: "poll", requestedAt: "2999-01-01T00:00:00.000Z" });
    expect(repositories.listReviewRequestsNeedingCi(configured.id)).toMatchObject([{ pullRequestNumber: 8, headSha: newerHead }]);
    repositories.upsertReviewRequest({ repositoryId: configured.id, pullRequestNumber: 7, headSha: failedHead, source: "poll", requestedAt: "2999-01-01T00:01:00.000Z" });
    expect(repositories.listReviewRequestsNeedingCi(configured.id)).toEqual(expect.arrayContaining([
      expect.objectContaining({ pullRequestNumber: 7, headSha: failedHead }),
      expect.objectContaining({ pullRequestNumber: 8, headSha: newerHead }),
    ]));
  } finally {
    database.close();
  }
});

test("legacy publication-stale migration matches only the exact signature and is idempotent", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = { ...repository, id: "legacy-stale-exact", reviewConfigId: reviewIdentity.reviewConfigId, requirePassedCi: false };
    repositories.upsertRepository(configured);
    const head = "a".repeat(40);
    const queued = repositories.recordCiAndEnqueue(configured.id, 7, head, "FAILED", undefined, reviewIdentity);
    if (!queued) throw new Error("expected legacy fixture job");
    database.sqlite.query("UPDATE review_jobs SET state = 'CANCELLED', finished_at = ?, error = ?, completion_code = NULL WHERE id = ?").run(new Date().toISOString(), LEGACY_PUBLICATION_STALE_ERROR, queued.id);
    const nearby = repositories.recordCiAndEnqueue(configured.id, 8, "b".repeat(40), "FAILED", undefined, reviewIdentity);
    if (!nearby) throw new Error("expected nearby fixture job");
    database.sqlite.query("UPDATE review_jobs SET state = 'CANCELLED', finished_at = ?, error = 'Formal review publication became stale: nearby', completion_code = NULL WHERE id = ?").run(new Date().toISOString(), nearby.id);
    expect(repositories.listLegacyPublicationStaleCandidates()).toMatchObject([{ jobId: queued.id, error: LEGACY_PUBLICATION_STALE_ERROR }]);
    expect(repositories.listLegacyPublicationStaleCandidates()).toHaveLength(1);
    expect(repositories.applyLegacyPublicationStaleDecision(queued.id, { kind: "terminal", code: "request_not_active" })).toBe("terminal");
    expect(repositories.applyLegacyPublicationStaleDecision(queued.id, { kind: "terminal", code: "request_not_active" })).toBe("already_applied");
    expect(database.sqlite.query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM audit_log WHERE reconciliation_key = ?").get(`review.legacy_publication_stale:${queued.id}`)).toEqual({ count: 1 });
  } finally { database.close(); }
});

test("legacy publication-stale classifications never queue a controller for publication evidence", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = { ...repository, id: "legacy-stale-evidence", reviewConfigId: reviewIdentity.reviewConfigId, requirePassedCi: false };
    repositories.upsertRepository(configured);
    const head = "c".repeat(40);
    const queued = repositories.recordCiAndEnqueue(configured.id, 7, head, "FAILED", undefined, legacyReviewIdentity);
    if (!queued) throw new Error("expected legacy fixture job");
    database.sqlite.query("UPDATE review_jobs SET state = 'CANCELLED', finished_at = ?, error = ?, completion_code = NULL WHERE id = ?").run(new Date().toISOString(), LEGACY_PUBLICATION_STALE_ERROR, queued.id);
    const body = "review body <!-- parang:legacy-marker -->";
    const intent = repositories.upsertReviewPublicationIntent({
      repositoryId: configured.id, pullRequestNumber: 7, headSha: head, baseSha: reviewIdentity.baseSha, reviewConfigId: reviewIdentity.reviewConfigId,
      evidenceEpoch: "e".repeat(64), actionKey: `publish:APPROVED:${"e".repeat(64)}`, verdict: "APPROVED", body, jobId: queued.id, state: "AMBIGUOUS",
    });
    const candidate = repositories.listLegacyPublicationStaleCandidates()[0];
    if (!candidate) throw new Error("expected candidate");
    expect(repositories.classifyLegacyPublicationStaleCandidate(candidate)).toMatchObject({ kind: "reconciling", actionKey: intent.actionKey });
    expect(repositories.applyLegacyPublicationStaleDecision(candidate.jobId, repositories.classifyLegacyPublicationStaleCandidate(candidate))).toBe("terminal");
    expect(repositories.claimNextReviewJob()).toBeNull();
    expect(database.sqlite.query<{ state: string; completion_code: string | null }, [string]>("SELECT state, completion_code FROM review_jobs WHERE id = ?").get(queued.id)).toEqual({ state: "FAILED", completion_code: "legacy_publication_unprovable" });
  } finally { database.close(); }
});

test("legacy publication-stale migration resumes a durable intent without resetting controller evidence", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = { ...repository, id: "legacy-stale-resume", reviewConfigId: reviewIdentity.reviewConfigId, requirePassedCi: false };
    repositories.upsertRepository(configured);
    const head = "d".repeat(40);
    const queued = repositories.recordCiAndEnqueue(configured.id, 7, head, "FAILED", undefined, reviewIdentity);
    if (!queued) throw new Error("expected legacy fixture job");
    database.sqlite.query("UPDATE review_jobs SET state = 'CANCELLED', finished_at = ?, error = ?, completion_code = NULL WHERE id = ?").run(new Date().toISOString(), LEGACY_PUBLICATION_STALE_ERROR, queued.id);
    const intent = repositories.upsertReviewPublicationIntent({
      repositoryId: configured.id, pullRequestNumber: 7, headSha: head, baseSha: reviewIdentity.baseSha, reviewConfigId: reviewIdentity.reviewConfigId,
      evidenceEpoch: "f".repeat(64), actionKey: `publish:APPROVED:${"f".repeat(64)}`, verdict: "APPROVED", body: "body <!-- parang:resume-marker -->", jobId: queued.id, state: "DEFERRED",
    });
    const candidate = repositories.listLegacyPublicationStaleCandidates()[0];
    if (!candidate) throw new Error("expected candidate");
    const classification = repositories.classifyLegacyPublicationStaleCandidate(candidate);
    expect(classification).toMatchObject({ kind: "unprovable", code: "legacy_publication_unprovable" });
    expect(repositories.applyLegacyPublicationStaleDecision(queued.id, classification)).toBe("terminal");
    expect(repositories.claimNextReviewJob()).toBeNull();
    expect(repositories.getReviewPublicationIntent(configured.id, 7, head, intent.actionKey, intent.evidenceEpoch)?.state).toBe("DEFERRED");
  } finally { database.close(); }
});

test("legacy publication terminal-to-live decisions return a typed live conflict", () => {
  for (const kind of ["publication_resume", "controller_requeued"] as const) {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      const configured = { ...repository, id: `legacy-live-conflict-${kind}`, reviewConfigId: reviewIdentity.reviewConfigId, requirePassedCi: false };
      repositories.upsertRepository(configured);
      const legacyHead = kind === "publication_resume" ? "7".repeat(40) : "8".repeat(40);
      const currentHead = kind === "publication_resume" ? "9".repeat(40) : "a".repeat(40);
      const legacy = repositories.recordCiAndEnqueue(configured.id, 71, legacyHead, "FAILED", undefined, legacyReviewIdentity);
      if (!legacy) throw new Error("expected legacy conflict fixture");
      database.sqlite.query("UPDATE review_jobs SET state = 'CANCELLED', finished_at = ?, error = ?, completion_code = NULL WHERE id = ?").run(new Date().toISOString(), LEGACY_PUBLICATION_STALE_ERROR, legacy.id);
      const live = repositories.recordCiAndEnqueue(configured.id, 71, currentHead, "PASSED", undefined, reviewIdentity);
      if (!live) throw new Error("expected live conflict owner");
      const decision = kind === "publication_resume"
        ? { kind, intentId: "intent", detail: { code: kind } }
        : { kind, snapshotId: repositories.recordCiSnapshot(configured.id, 71, legacyHead, "FAILED"), baseSha: reviewIdentity.baseSha, evidenceEpoch: "f".repeat(64), detail: { code: kind } };
      expect(repositories.applyLegacyPublicationStaleDecision(legacy.id, decision)).toBe("terminal");
      expect(database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(legacy.id)).toEqual({ state: "FAILED" });
      expect(database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(live.id)).toEqual({ state: "QUEUED" });
      expect(database.sqlite.query<{ count: number }, [string, string]>("SELECT COUNT(*) AS count FROM audit_log WHERE event_type = 'review.live_constraint' AND subject = ? AND detail_json LIKE '%' || ? || '%' ").get(`${configured.id}:71`, kind)).toEqual({ count: 0 });
    } finally { database.close(); }
  }
});


test("dashboard request projection reports observed terminal CI as awaiting admission", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = { ...repository, id: "dashboard-observed-ci", requirePassedCi: true, reviewConfigId: reviewIdentity.reviewConfigId };
    repositories.upsertRepository(configured);
    repositories.upsertReviewRequest({ repositoryId: configured.id, pullRequestNumber: 7, headSha: "a".repeat(40), source: "poll" });
    repositories.recordCiSnapshot(configured.id, 7, "a".repeat(40), "FAILED", undefined, false);
    expect(repositories.dashboardStatus().requested).toMatchObject([{ pullRequestNumber: 7, ciStatus: "FAILED", ciDisposition: "awaiting_admission" }]);
  } finally { database.close(); }
});


test("legacy publication boundary without a deterministic marker is quarantined", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = { ...repository, id: "legacy-stale-unprovable", reviewConfigId: reviewIdentity.reviewConfigId, requirePassedCi: false };
    repositories.upsertRepository(configured);
    const head = "e".repeat(40);
    const queued = repositories.recordCiAndEnqueue(configured.id, 7, head, "FAILED", undefined, reviewIdentity);
    if (!queued) throw new Error("expected legacy fixture job");
    database.sqlite.query("UPDATE review_jobs SET state = 'CANCELLED', finished_at = ?, error = ?, completion_code = NULL, publication_committed_at = ? WHERE id = ?").run(new Date().toISOString(), LEGACY_PUBLICATION_STALE_ERROR, new Date().toISOString(), queued.id);
    const candidate = repositories.listLegacyPublicationStaleCandidates()[0];
    if (!candidate) throw new Error("expected candidate");
    const classification = repositories.classifyLegacyPublicationStaleCandidate(candidate);
    expect(classification).toMatchObject({ kind: "unprovable", code: "legacy_publication_unprovable" });
    expect(repositories.applyLegacyPublicationStaleDecision(queued.id, classification)).toBe("terminal");
    expect(database.sqlite.query<{ state: string; completion_code: string | null }, [string]>("SELECT state, completion_code FROM review_jobs WHERE id = ?").get(queued.id)).toEqual({ state: "FAILED", completion_code: "legacy_publication_unprovable" });
  } finally { database.close(); }
});


test("completed legacy publication evidence is reconciled durably without requeue", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const configured = { ...repository, id: "legacy-stale-completed", reviewConfigId: reviewIdentity.reviewConfigId, requirePassedCi: false };
    repositories.upsertRepository(configured);
    const head = "6".repeat(40);
    const queued = repositories.recordCiAndEnqueue(configured.id, 7, head, "FAILED", undefined, reviewIdentity);
    if (!queued) throw new Error("expected legacy fixture job");
    database.sqlite.query("UPDATE review_jobs SET state = 'CANCELLED', finished_at = ?, error = ?, completion_code = NULL WHERE id = ?").run(new Date().toISOString(), LEGACY_PUBLICATION_STALE_ERROR, queued.id);
    const actionKey = `publish:APPROVED:${"6".repeat(64)}`;
    repositories.reserveAction(configured.id, 7, head, actionKey, { body: "body <!-- parang:completed-marker -->" }, undefined, queued.id, "6".repeat(64));
    const reservation = repositories.actionReservationState(configured.id, 7, head, actionKey);
    expect(reservation).toBe("RESERVED");
    const claim = repositories.reserveAction(configured.id, 7, head, actionKey, { body: "body <!-- parang:completed-marker -->" }, undefined, queued.id, "6".repeat(64));
    expect(claim).toBeNull();
    database.sqlite.query("UPDATE action_reservations SET state = 'COMPLETED', completed_at = ? WHERE action_key = ?").run(new Date().toISOString(), actionKey);
    const candidate = repositories.listLegacyPublicationStaleCandidates()[0];
    if (!candidate) throw new Error("expected candidate");
    expect(repositories.classifyLegacyPublicationStaleCandidate(candidate)).toMatchObject({ kind: "completed" });
    expect(repositories.applyLegacyPublicationStaleDecision(queued.id, repositories.classifyLegacyPublicationStaleCandidate(candidate))).toBe("resolved");
    expect(database.sqlite.query<{ state: string; completion_code: string | null }, [string]>("SELECT state, completion_code FROM review_jobs WHERE id = ?").get(queued.id)).toEqual({ state: "COMPLETED", completion_code: "publication_reconciled" });
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally { database.close(); }
});
