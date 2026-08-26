import { expect, test } from "bun:test";

import { canonicalizeJson, sha256Hex } from "../src/contracts/canonical.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { publishReview } from "../src/workers/publication.js";
import type { GhGateway } from "../src/github-user/gh-gateway.js";
import { Repositories } from "../src/storage/repositories.js";
import { ParangDatabase } from "../src/storage/database.js";
import { processCiObservation } from "../src/workers/ci-gate.js";
import { runOneReview } from "../src/workers/scheduler.js";
import { makeDescriptionSnapshotKey } from "../src/storage/repository-types.js";

const headSha = "a".repeat(40);
const baseSha = "b".repeat(40);
const reviewConfigId = "c".repeat(64);
const requestEpoch = "2026-08-25T00:00:00.000Z";
const description = createDescriptionObservationV1({ title: "Review", body: "Review body" });
const pr = { owner: "acme", repo: "widget", number: 7, headSha };
const publicationIdentity = (repositoryId: string) => ({
  snapshotKey: makeDescriptionSnapshotKey({ repositoryId, pullRequestNumber: pr.number, headSha, baseSha, observedDescriptionDigest: description.observedDescriptionDigest }),
  observedDescriptionDigest: description.observedDescriptionDigest,
  projectionDigest: description.projection.projectionDigest,
});

function sealedObservation(repositories: Repositories, status: "PENDING" | "PASSED", sourceUrl?: string) {
  repositories.upsertReviewRequest({ repositoryId: "repo-1", pullRequestNumber: 7, headSha, source: "poll", requestedAt: requestEpoch, requestEpoch });
  repositories.insertOrGetReviewDescriptionSnapshot({
    repositoryId: "repo-1",
    pullRequestNumber: 7,
    headSha,
    baseSha,
    observedDescriptionDigest: description.observedDescriptionDigest,
    projectionDigest: description.projection.projectionDigest,
    projection: description.projection,
  });
  return {
    repositoryId: "repo-1",
    pullRequestNumber: 7,
    headSha,
    status,
    reviewRequestAt: requestEpoch,
    ciFingerprint: sha256Hex(canonicalizeJson({ headSha: headSha.toLowerCase(), status, running: false })),
    baseSha,
    reviewConfigId,
    snapshotKey: makeDescriptionSnapshotKey({ repositoryId: "repo-1", pullRequestNumber: 7, headSha, baseSha, observedDescriptionDigest: description.observedDescriptionDigest }),
    observedDescriptionDigest: description.observedDescriptionDigest,
    projectionDigest: description.projection.projectionDigest,
    intentProjection: description.projection,
    ...(sourceUrl === undefined ? {} : { sourceUrl }),
  };
}
test("a stale head prevents formal-review publication before GitHub mutation", async () => {
  const repositoryCalls: string[] = [];
  const repositories = {
    reserveAction: () => { repositoryCalls.push("reserve"); return true; },
    releaseActionReservation: () => repositoryCalls.push("release"),
    completeActionReservation: () => repositoryCalls.push("complete"),
    appendAudit: () => repositoryCalls.push("audit"),
  } as unknown as Repositories;
  const gateway: GhGateway = {
    verifyUser: async () => ({ login: "owner" }), getPullRequest: async () => { throw new Error("must not read PR"); },
    getPullRequestChecks: async () => { throw new Error("must not read checks"); }, run: async () => { throw new Error("must not publish"); },
  };
  expect(await publishReview("CHANGES_REQUESTED", { repositories, repositoryId: "repo", gateway, isCurrent: async () => false, pr, baseSha, descriptionIdentity: publicationIdentity("repo"), body: "body" })).toMatchObject({ kind: "stale", code: "request_not_active" });
  expect(repositoryCalls).toEqual([]);
});
test("publication rechecks the exact head after reservation before mutating GitHub", async () => {
  const calls: string[] = [];
  const repositories = {
    reserveAction: () => { calls.push("reserve"); return true; },
    releaseActionReservation: () => calls.push("release"),
    heartbeatActionReservation: () => calls.push("heartbeat"),
    completeActionReservation: () => calls.push("complete"),
    markActionAmbiguous: () => calls.push("ambiguous"),
  } as unknown as Repositories;
  const gateway: GhGateway = {
    verifyUser: async () => ({ login: "owner" }),
    getPullRequest: async () => { throw new Error("must not read PR"); },
    getPullRequestChecks: async () => { throw new Error("must not read checks"); },
    run: async () => ({ exitCode: 0, stdout: "[]", stderr: "" }),
  };
  let checks = 0;

  expect(await publishReview("APPROVED", {
    repositories, repositoryId: "repo", gateway, pr, baseSha, descriptionIdentity: publicationIdentity("repo"), body: "body\n<!-- parang:test:APPROVED -->",
    isCurrent: async () => ++checks === 1,
  })).toMatchObject({ kind: "stale", code: "head_changed" });
  expect(calls).toEqual(["reserve", "release"]);
});
test("CI polling persists PENDING before scheduling exactly one PASSED current-head review", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({ id: "repo-1", provider: "github", externalId: "123", owner: "acme", name: "widget", defaultBranch: "main" });

    expect(processCiObservation(repositories, sealedObservation(repositories, "PENDING"))).toBeNull();
    expect(repositories.claimNextReviewJob()).toBeNull();
    const scheduled = processCiObservation(repositories, sealedObservation(repositories, "PASSED"));
    expect(scheduled).toMatchObject({ repositoryId: "repo-1", pullRequestNumber: 7, headSha, state: "QUEUED" });
    expect(processCiObservation(repositories, sealedObservation(repositories, "PASSED"))?.id).toBe(scheduled?.id);
  } finally {
    database.close();
  }
});
test("an unposted owner-confirmation verdict fails its durable job for explicit retry", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({ id: "repo-1", provider: "github", externalId: "123", owner: "acme", name: "widget", defaultBranch: "main" });
    const job = processCiObservation(repositories, sealedObservation(repositories, "PASSED"))!;

    expect(await runOneReview(repositories, async () => ({
      verdict: "OWNER_CONFIRMATION_REQUIRED",
      detail: { reason: "stale_head" },
    }))).toBeTrue();
    expect(database.sqlite.query<{ state: string; error: string | null }, [string]>("SELECT state, error FROM review_jobs WHERE id = ?").get(job.id)).toEqual({ state: "FAILED", error: "owner_confirmation_required" });
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally {
    database.close();
  }
});
test("transient review failures retry twice before becoming terminal", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({ id: "repo-1", provider: "github", externalId: "123", owner: "acme", name: "widget", defaultBranch: "main" });
    const job = processCiObservation(repositories, sealedObservation(repositories, "PASSED"))!;
    const failureMessage = `transient review failure\n${"x".repeat(2_000)}`;
    const fail = async () => { throw new Error(failureMessage); };

    await expect(runOneReview(repositories, fail)).rejects.toThrow("transient review failure");
    expect(database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(job.id)?.state).toBe("QUEUED");
    expect(database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM audit_log WHERE event_type = 'review.failed'").get()?.count).toBe(0);
    expect(database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM outbox WHERE topic = 'review.failed'").get()?.count).toBe(0);
    await expect(runOneReview(repositories, fail)).rejects.toThrow("transient review failure");
    expect(database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(job.id)?.state).toBe("QUEUED");
    expect(database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM audit_log WHERE event_type = 'review.failed'").get()?.count).toBe(0);
    expect(database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM outbox WHERE topic = 'review.failed'").get()?.count).toBe(0);
    await expect(runOneReview(repositories, fail)).rejects.toThrow("transient review failure");
    expect(database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(job.id)?.state).toBe("FAILED");
    const audit = database.sqlite.query<{ detail_json: string }, []>("SELECT detail_json FROM audit_log WHERE event_type = 'review.failed'").get();
    const outbox = database.sqlite.query<{ topic: string; payload_json: string }, []>("SELECT topic, payload_json FROM outbox WHERE topic = 'review.failed'").get();
    const terminalFailure = { repositoryId: "repo-1", pullRequestNumber: 7, headSha, attempt: 3 };
    const auditPayload = audit === null || audit === undefined ? undefined : JSON.parse(audit.detail_json);
    const outboxPayload = outbox === null || outbox === undefined ? undefined : JSON.parse(outbox.payload_json);
    expect(auditPayload).toMatchObject(terminalFailure);
    expect(typeof auditPayload?.error).toBe("string");
    expect(auditPayload?.error.length).toBe(2_000);
    expect(auditPayload?.error).not.toMatch(/[\u0000-\u001F\u007F]/);
    expect({ topic: outbox?.topic, payload: outboxPayload }).toEqual({ topic: "review.failed", payload: auditPayload });
    expect(await runOneReview(repositories, fail)).toBeFalse();
    expect(processCiObservation(repositories, sealedObservation(repositories, "PASSED"))?.state).toBe("FAILED");
    expect(database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM audit_log WHERE event_type = 'review.failed'").get()?.count).toBe(1);
    expect(database.sqlite.query<{ count: number }, []>("SELECT COUNT(*) AS count FROM outbox WHERE topic = 'review.failed'").get()?.count).toBe(1);
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally {
    database.close();
  }
});
test("aborted review generation becomes terminally cancelled without retry", async () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({ id: "repo-1", provider: "github", externalId: "123", owner: "acme", name: "widget", defaultBranch: "main" });
    const job = processCiObservation(repositories, sealedObservation(repositories, "PASSED"))!;
    await expect(runOneReview(repositories, async () => { throw new DOMException("cancelled", "AbortError"); })).resolves.toBeTrue();
    expect(database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(job.id)?.state).toBe("CANCELLED");
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally {
    database.close();
  }
});
test("CI observations retain the exact-head source artifact before scheduling", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    repositories.upsertRepository({ id: "repo-1", provider: "github", externalId: "123", owner: "acme", name: "widget", defaultBranch: "main" });
    const sourceUrl = "https://ci.example.test/runs/42";
    processCiObservation(repositories, sealedObservation(repositories, "PASSED", sourceUrl));

    expect(database.sqlite.query<{ head_sha: string; source_url: string | null }, [string, number]>(
      "SELECT head_sha, source_url FROM ci_snapshots WHERE repository_id = ? AND pull_request_number = ?",
    ).get("repo-1", 7)).toEqual({ head_sha: headSha, source_url: sourceUrl });
  } finally {
    database.close();
  }
});
