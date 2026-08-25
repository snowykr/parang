import { expect, test } from "bun:test";
import { canonicalizeJson, sha256Hex } from "../src/contracts/canonical.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { processCiObservation } from "../src/workers/ci-gate.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import { makeDescriptionSnapshotKey } from "../src/storage/repository-types.js";
import type { LaneResumeRequest, LaneRetryPermit, ReviewGeneration } from "../src/storage/repository-types.js";

const headSha = "a".repeat(40);
const baseSha = "b".repeat(40);
const reviewConfigId = "c".repeat(64);
const snapshotDigest = "d".repeat(64);
const requestEpoch = "2026-08-25T00:00:00.000Z";

function setup() {
  const database = new ParangDatabase(":memory:");
  const stores = new Repositories(database);
  stores.upsertRepository({ id: "repo-1", provider: "github", externalId: "123", owner: "acme", name: "widget", defaultBranch: "main" });
  stores.upsertReviewRequest({ repositoryId: "repo-1", pullRequestNumber: 7, headSha, source: "poll", requestedAt: requestEpoch, requestEpoch });
  const description = createDescriptionObservationV1({ title: "Review", body: "Review body" });
  stores.insertOrGetReviewDescriptionSnapshot({
    repositoryId: "repo-1",
    pullRequestNumber: 7,
    headSha,
    baseSha,
    observedDescriptionDigest: description.observedDescriptionDigest,
    projectionDigest: description.projection.projectionDigest,
    projection: description.projection,
  });
  processCiObservation(stores, {
    repositoryId: "repo-1",
    pullRequestNumber: 7,
    headSha,
    status: "PASSED",
    reviewRequestAt: requestEpoch,
    ciFingerprint: sha256Hex(canonicalizeJson({ headSha: headSha.toLowerCase(), status: "PASSED", running: false })),
    baseSha,
    reviewConfigId,
    snapshotKey: makeDescriptionSnapshotKey({ repositoryId: "repo-1", pullRequestNumber: 7, headSha, baseSha, observedDescriptionDigest: description.observedDescriptionDigest }),
    observedDescriptionDigest: description.observedDescriptionDigest,
    projectionDigest: description.projection.projectionDigest,
    intentProjection: description.projection,
  });
  const job = stores.claimNextReviewJob();
  if (!job?.claimToken) throw new Error("test job was not claimed");
  const reserved = stores.reserveControllerGeneration({ jobId: job.id, repositoryId: "repo-1", pullRequestNumber: 7, headSha, baseSha, presetId: "preset", sessionId: "controller-session" });
  const generation: ReviewGeneration = { jobId: job.id, repositoryId: "repo-1", pullRequestNumber: 7, headSha, baseSha, presetId: "preset", generation: reserved.generation };
  const request: LaneResumeRequest = {
    ...generation, sessionId: reserved.sessionId, taskId: reserved.taskId, lane: "A1", attempt: 1, maxAttempts: 2,
    protocolSessionNonce: "session-nonce", protocolLaneNonce: "lane-nonce", snapshotDigest,
  };
  return { database, stores, job, generation, request };
}

test("durable resume adopts exact-head successes and never duplicates a live lane", () => {
  const { database, stores, request } = setup();
  try {
    const first = stores.resumeLaneAttempt(request);
    expect(first.kind).toBe("admitted");
    if (first.kind !== "admitted") return;
    const duplicate = stores.resumeLaneAttempt(request);
    expect(duplicate.kind).toBe("owned");
    stores.bindLaneSdkIdentity(first.allocation.id, first.allocation.leaseToken, "sdk-session", "sdk-task");
    const output = "exact-head completion";
    const artifact = { schemaVersion: 1, allocationId: first.allocation.id, generation: String(request.generation), lane: "A1", status: "COMPLETE", snapshotDigest, output, outputDigest: "e".repeat(64), findings: [], limitations: [], coverage: "covered" } as const;
    stores.recordLaneTerminal(first.allocation.id, first.allocation.leaseToken, "SUCCEEDED", artifact, undefined, first.allocation.protocolSessionNonce, first.allocation.protocolLaneNonce, "sdk-session", "sdk-task");
    const adopted = stores.resumeLaneAttempt({ ...request, protocolSessionNonce: "new-session", protocolLaneNonce: "new-lane" });
    expect(adopted.kind).toBe("adopted");
    expect(database.sqlite.query<{ count: number }, [string, number, string]>("SELECT COUNT(*) AS count FROM review_lane_allocations WHERE session_id = ? AND generation = ? AND lane = ?").get(request.sessionId, request.generation, request.lane)?.count).toBe(1);
  } finally {
    database.close();
  }
});

test("retry requires an exact host permit and exhausts only after the finite lane budget", () => {
  const { database, stores, request } = setup();
  try {
    const first = stores.resumeLaneAttempt(request);
    if (first.kind !== "admitted") throw new Error("first lane was not admitted");
    stores.failLaneLaunch(first.allocation.id, first.allocation.leaseToken, { category: "assistant_error", rootError: "Provider returned HTTP 429", rootCause: "providerCode=rate_limit_exceeded", retryable: true, evidence: "bounded" }, "assistant error");
    expect(stores.resumeLaneAttempt({ ...request, attempt: 2, protocolSessionNonce: "retry-session", protocolLaneNonce: "retry-lane" }).kind).toBe("invalid");
    const permit = stores.createLaneRetryPermit(request);
    if (!permit) throw new Error("host could not approve the durable retry");
    const retry = stores.resumeLaneAttempt({ ...request, attempt: 2, retryPermit: permit, protocolSessionNonce: "retry-session", protocolLaneNonce: "retry-lane" });
    expect(retry.kind).toBe("admitted");
    if (retry.kind !== "admitted") return;
    stores.failLaneLaunch(retry.allocation.id, retry.allocation.leaseToken, { category: "assistant_truncated", evidence: "bounded" }, "truncated");
    const exhausted = stores.resumeLaneAttempt({ ...request, attempt: 3, retryPermit: { ...permit, allocationId: retry.allocation.id, attempt: 2 }, protocolSessionNonce: "retry2-session", protocolLaneNonce: "retry2-lane" });
    expect(exhausted.kind).toBe("exhausted");
    if (exhausted.kind === "exhausted") expect(exhausted.detail).toMatchObject({ category: "assistant_truncated", evidence: "bounded" });
    expect(stores.reviewControllerStatus()[0]?.lanes.find((lane) => lane.lane === "A1")?.diagnostic).toMatchObject({ category: "assistant_truncated", error: "truncated" });
    expect(database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_lane_allocations WHERE id = ?").get(retry.allocation.id)?.state).toBe("FAILED");
  } finally {
    database.close();
  }
});

test("resume rejects stale policy/session/job identity and reaps an expired lane once", () => {
  const { database, stores, request, job } = setup();
  try {
    const first = stores.resumeLaneAttempt(request);
    if (first.kind !== "admitted") throw new Error("first lane was not admitted");
    database.sqlite.query("UPDATE review_lane_allocations SET lease_expires_at = ? WHERE id = ?").run("2000-01-01T00:00:00.000Z", first.allocation.id);
    const permit: LaneRetryPermit = { allocationId: first.allocation.id, sessionId: request.sessionId, generation: request.generation, lane: request.lane, attempt: 1, snapshotDigest };
    expect(stores.resumeLaneAttempt({ ...request, retryPermit: permit, attempt: 2, protocolSessionNonce: "stale-session", protocolLaneNonce: "stale-lane" }).kind).toBe("admitted");
    database.sqlite.query("UPDATE review_sessions SET state = 'CANCELLED' WHERE id = ?").run(request.sessionId);
    expect(stores.resumeLaneAttempt({ ...request, retryPermit: permit, attempt: 2 }).kind).toBe("invalid");
    database.sqlite.query("UPDATE review_sessions SET state = 'ADMITTED' WHERE id = ?").run(request.sessionId);
    database.sqlite.query("UPDATE review_jobs SET lease_expires_at = ? WHERE id = ?").run("2000-01-01T00:00:00.000Z", job.id);
    expect(stores.resumeLaneAttempt({ ...request, retryPermit: permit, attempt: 2 }).kind).toBe("invalid");
  } finally {
    database.close();
  }
});

test("#4712 legacy recovery closes a canceled/mismatched generation and starts one fresh exact-head generation", () => {
  const { database, stores, request, job, generation } = setup();
  try {
    const old = stores.resumeLaneAttempt({ ...request, snapshotDigest: "e".repeat(64) });
    if (old.kind !== "admitted") throw new Error("legacy lane was not admitted");
    database.sqlite.query("UPDATE review_sessions SET state = 'CANCELLED', cancellation_reason = 'legacy worker canceled' WHERE id = ?").run(request.sessionId);
    const recovered = stores.recoverLegacyControllerGeneration({
      ...generation,
      sessionId: request.sessionId,
      snapshotDigest,
      maxRestarts: 3,
    });
    expect(recovered.kind).toBe("restarted");
    if (recovered.kind !== "restarted") return;
    expect(recovered.generation).toBe(generation.generation + 1);
    expect(database.sqlite.query<{ state: string; lease_token: string | null }, [string]>("SELECT state, lease_token FROM review_lane_allocations WHERE id = ?").get(old.allocation.id)).toEqual({ state: "FAILED", lease_token: null });
    expect(database.sqlite.query<{ state: string; job_id: string | null }, [string]>("SELECT state, job_id FROM review_sessions WHERE id = ?").get(request.sessionId)).toEqual({ state: "CANCELLED", job_id: null });
    expect(database.sqlite.query<{ state: string; job_id: string | null; generation: number }, [string]>("SELECT state, job_id, generation FROM review_sessions WHERE id = ?").get(recovered.sessionId)).toEqual({ state: "ADMITTED", job_id: job.id, generation: generation.generation + 1 });
    expect(database.sqlite.query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM audit_log WHERE event_type = 'review.generation.restarted' AND subject = ?").get(job.id)?.count).toBe(1);
    expect(stores.recoverLegacyControllerGeneration({ ...generation, sessionId: request.sessionId, snapshotDigest })).toMatchObject({ kind: "rejected", reason: "legacy controller generation was already recovered" });
    database.sqlite.query("UPDATE review_sessions SET state = 'CANCELLED' WHERE id = ?").run(recovered.sessionId);
    const exhausted = stores.recoverLegacyControllerGeneration({
      ...generation,
      generation: recovered.generation,
      sessionId: recovered.sessionId,
      snapshotDigest: "f".repeat(64),
      maxRestarts: 1,
    });
    expect(exhausted.kind).toBe("rejected");
  } finally {
    database.close();
  }
});

test("legacy recovery preserves a live exact-head session with a matching lane snapshot", () => {
  const { database, stores, request, generation } = setup();
  try {
    const admitted = stores.resumeLaneAttempt(request);
    if (admitted.kind !== "admitted") throw new Error("lane was not admitted");
    const result = stores.recoverLegacyControllerGeneration({ ...generation, sessionId: request.sessionId, snapshotDigest });
    expect(result).toEqual({ kind: "valid" });
    expect(database.sqlite.query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM review_sessions WHERE repository_id = ?").get(request.repositoryId)?.count).toBe(1);
  } finally {
    database.close();
  }
});

test("legacy recovery does not spend restart budget on a normal terminal lane-backed attempt", () => {
  const { database, stores, request, generation, job } = setup();
  try {
    const admitted = stores.resumeLaneAttempt(request);
    if (admitted.kind !== "admitted") throw new Error("lane was not admitted");
    database.sqlite.query("UPDATE review_sessions SET state = 'FAILED', finished_at = ? WHERE id = ?")
      .run(new Date().toISOString(), request.sessionId);
    expect(stores.recoverLegacyControllerGeneration({ ...generation, sessionId: request.sessionId, snapshotDigest })).toEqual({ kind: "valid" });
    expect(database.sqlite.query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM audit_log WHERE event_type = 'review.generation.restarted' AND subject = ?").get(job.id)?.count).toBe(0);
  } finally {
    database.close();
  }
});
