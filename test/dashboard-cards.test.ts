import { expect, test } from "bun:test";
import { createDashboardHandler } from "../src/http/dashboard.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import {
  type DashboardCard,
  makeDescriptionSnapshotKey,
  type PublicationIntentV2Identity,
  publicationMarkerV2,
  type ReviewCompletion,
} from "../src/storage/repository-types.js";
import { runOneReview } from "../src/workers/scheduler.js";

const head = (digit: string): string => digit.repeat(40);
const reviewConfigId = "c".repeat(64);
const baseSha = head("b");
const repository = {
  id: "cards-repo",
  provider: "github" as const,
  externalId: "acme/cards",
  owner: "acme",
  name: "cards",
  defaultBranch: "main",
  requirePassedCi: true,
  reviewConfigId,
};
const identity = {
  baseSha,
  reviewConfigId,
  observedDescriptionDigest: "d".repeat(64),
  projectionDigest: "e".repeat(64),
};

function fixture(requirePassedCi = true): { database: ParangDatabase; repositories: Repositories } {
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  repositories.upsertRepository({ ...repository, requirePassedCi });
  return { database, repositories };
}
function cards(repositories: Repositories): readonly DashboardCard[] {
  return repositories.dashboardStatus().cards ?? [];
}
function completion(code: string): ReviewCompletion {
  return { kind: "ci_running", code, retry: "defer", phase: "admission", detail: { phase: "admission", code } };
}
function publicationIdentity(
  pullRequestNumber: number,
  headSha: string,
  evidenceDigit: string,
  verdict: "APPROVED" | "CHANGES_REQUESTED" = "APPROVED",
): PublicationIntentV2Identity {
  return {
    channel: "ci_failure",
    repositoryId: repository.id,
    pullRequestNumber,
    headSha,
    baseSha,
    verdict,
    evidenceEpoch: evidenceDigit.repeat(64),
    reviewConfigId,
    policyDigest: "f".repeat(64),
    observedDescriptionDigest: identity.observedDescriptionDigest,
    projectionDigest: identity.projectionDigest,
    descriptionSnapshotKey: `description-${pullRequestNumber}-${evidenceDigit}`,
  };
}
function materialize(repositories: Repositories, publicationIdentity: PublicationIntentV2Identity, label: string) {
  const body = `${label}\n${publicationMarkerV2(publicationIdentity)}`;
  return { body, action: repositories.materializePublicationIntentV2({ ...publicationIdentity, body }) };
}
function setPublicationState(
  database: ParangDatabase,
  publication: ReturnType<typeof materialize>["action"],
  state: "AMBIGUOUS" | "CONFIRMED",
  target = "formal_review",
): void {
  const timestamp = new Date().toISOString();
  database.sqlite
    .query(
      "UPDATE review_publication_intents SET state = ?, confirmed_at = CASE WHEN ? = 'CONFIRMED' THEN ? ELSE NULL END, updated_at = ? WHERE id = ? AND identity_digest = ?",
    )
    .run(
      state === "CONFIRMED" ? "CONFIRMED" : "ACTIVE",
      state,
      timestamp,
      timestamp,
      publication.intentId,
      publication.identityDigest,
    );
  database.sqlite
    .query(
      "UPDATE action_reservations SET state = ?, publication_target = ?, post_fenced_at = ?, confirmed_at = CASE WHEN ? = 'CONFIRMED' THEN ? ELSE NULL END, updated_at = ? WHERE id = ? AND publication_intent_id = ? AND identity_digest = ?",
    )
    .run(
      state,
      target,
      timestamp,
      state,
      timestamp,
      timestamp,
      publication.actionId,
      publication.intentId,
      publication.identityDigest,
    );
}

test("dashboard emits one queued CI-running card for a deferred row", async () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("a");
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha: sha,
      source: "poll",
    });
    const job = repositories.recordCiAndEnqueue(repository.id, 7, sha, "PASSED", undefined, identity);
    expect(job).not.toBeNull();
    await runOneReview(repositories, async () => ({
      verdict: "OWNER_CONFIRMATION_REQUIRED",
      detail: { code: "ci_running" },
      completion: completion("ci_running"),
    }));
    const projected = cards(repositories).filter(
      (card) => card.repositoryId === repository.id && card.pullRequestNumber === 7,
    );
    expect(projected).toHaveLength(1);
    expect(repositories.dashboardStatus().jobs.filter((candidate) => candidate.id === job!.id)).toHaveLength(1);
    expect(projected[0]).toMatchObject({ kind: "REQUESTED_AWAITING_ADMISSION", tag: "CI OBSERVED" });
  } finally {
    database.close();
  }
});

test("owner confirmation without publication is terminal and not scheduler-retryable", async () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("f");
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 4934,
      headSha: sha,
      source: "poll",
    });
    const queued = repositories.recordCiAndEnqueue(repository.id, 4934, sha, "PASSED", undefined, identity);
    expect(queued).not.toBeNull();
    await runOneReview(repositories, async () => ({
      verdict: "OWNER_CONFIRMATION_REQUIRED",
      detail: { code: "description_changed" },
    }));

    expect(cards(repositories).filter((card) => card.pullRequestNumber === 4934)).toEqual([
      expect.objectContaining({ kind: "REQUESTED_AWAITING_ADMISSION", lane: "Queued", tag: "CI OBSERVED" }),
    ]);
  } finally {
    database.close();
  }
});

test("CI running never projects a Running card", () => {
  const { database, repositories } = fixture();
  try {
    const sha = head("a");
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 8,
      headSha: sha,
      source: "poll",
    });
    repositories.recordCiAndEnqueue(repository.id, 8, sha, "PASSED", undefined, identity);
    const claimed = repositories.claimNextReviewJob();
    expect(claimed).not.toBeNull();
    repositories.recordCiSnapshot(repository.id, 8, sha, "PENDING", undefined, true);
    const card = cards(repositories).find((candidate) => candidate.pullRequestNumber === 8);
    expect(card?.kind).not.toBe("RUNNING");
    expect(card).toMatchObject({ kind: "QUEUED", gate: { kind: "CI_RUNNING" } });
  } finally {
    database.close();
  }
});

test("a changed exact CI fingerprint demotes a live job even when passed CI is not required", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("b");
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 81,
      headSha: sha,
      source: "poll",
    });
    repositories.recordCiAndEnqueue(repository.id, 81, sha, "PASSED", undefined, identity);
    expect(repositories.claimNextReviewJob()).not.toBeNull();
    repositories.recordCiSnapshot(repository.id, 81, sha, "PENDING", undefined, true);
    expect(cards(repositories).find((candidate) => candidate.pullRequestNumber === 81)).toMatchObject({
      kind: "QUEUED",
      lane: "Queued",
      tag: "CI RUNNING",
    });
  } finally {
    database.close();
  }
});

test("a live default-policy claim is projected as the single active review", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("8");
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 82,
      headSha: sha,
      source: "poll",
    });
    database.sqlite
      .query(
        "INSERT INTO review_description_snapshots (repository_id, pull_request_number, head_sha, base_sha, observed_description_digest, projection_digest, projection_json, observed_at) VALUES (?, ?, ?, ?, ?, ?, '{}', ?)",
      )
      .run(
        repository.id,
        82,
        sha,
        baseSha,
        identity.observedDescriptionDigest,
        identity.projectionDigest,
        new Date().toISOString(),
      );
    repositories.recordCiAndEnqueue(repository.id, 82, sha, "PASSED", undefined, identity);
    expect(repositories.claimNextReviewJob()).not.toBeNull();

    const status = repositories.dashboardStatus();
    expect(status.cards.filter((card) => card.pullRequestNumber === 82)).toMatchObject([
      { kind: "RUNNING", lane: "In progress" },
    ]);
    expect(status.concurrency.active).toBe(1);
  } finally {
    database.close();
  }
});

test("a live claim remains active when its CI epoch includes a revocation transition", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("7");
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 82,
      headSha: sha,
      source: "poll",
      requestedAt: "2026-09-02T00:00:00.000Z",
    });
    database.sqlite
      .query(
        "INSERT INTO review_description_snapshots (repository_id, pull_request_number, head_sha, base_sha, observed_description_digest, projection_digest, projection_json, observed_at) VALUES (?, ?, ?, ?, ?, ?, '{}', ?)",
      )
      .run(
        repository.id,
        82,
        sha,
        baseSha,
        identity.observedDescriptionDigest,
        identity.projectionDigest,
        new Date().toISOString(),
      );
    repositories.recordCiAndEnqueue(repository.id, 82, sha, "FAILED", undefined, identity);
    expect(repositories.claimNextReviewJob()).not.toBeNull();

    expect(cards(repositories).find((candidate) => candidate.pullRequestNumber === 82)).toMatchObject({
      kind: "RUNNING",
      lane: "In progress",
      tag: "IN PROGRESS",
    });
  } finally {
    database.close();
  }
});

test("an expired durable row does not consume durable claim capacity", () => {
  const { database, repositories } = fixture(false);
  try {
    repositories.setDashboardConcurrencyTarget(1);
    const first = repositories.recordCiAndEnqueue(repository.id, 83, head("3"), "PASSED", undefined, identity);
    expect(repositories.claimNextReviewJob()?.id).toBe(first?.id);
    database.sqlite
      .query("UPDATE review_jobs SET lease_expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?")
      .run(first!.id);

    const second = repositories.recordCiAndEnqueue(repository.id, 84, head("4"), "PASSED", undefined, identity);
    expect(repositories.claimNextReviewJob()?.id).toBe(second?.id);
  } finally {
    database.close();
  }
});

test("a running row with revoked CI authority does not consume durable claim capacity", () => {
  const { database, repositories } = fixture(false);
  try {
    repositories.setDashboardConcurrencyTarget(1);
    const first = repositories.recordCiAndEnqueue(repository.id, 85, head("5"), "PASSED", undefined, identity);
    expect(repositories.claimNextReviewJob()?.id).toBe(first?.id);
    repositories.recordCiSnapshot(repository.id, 85, head("5"), "FAILED");

    const second = repositories.recordCiAndEnqueue(repository.id, 86, head("6"), "PASSED", undefined, identity);
    expect(repositories.claimNextReviewJob()?.id).toBe(second?.id);
  } finally {
    database.close();
  }
});

test("claim rejects stale or different-head CI snapshots and reopens on newer same-head completion", () => {
  const { database, repositories } = fixture();
  try {
    const sha = head("a");
    repositories.recordCiAndEnqueue(repository.id, 9, sha, "PASSED", undefined, identity);
    repositories.recordCiSnapshot(repository.id, 9, head("d"), "PENDING", undefined, true);
    expect(repositories.claimNextReviewJob()).toBeNull();

    const other = repositories.recordCiAndEnqueue(repository.id, 10, sha, "PASSED", undefined, identity);
    expect(other).not.toBeNull();
    repositories.recordCiSnapshot(repository.id, 10, sha, "PENDING", undefined, true);
    expect(repositories.claimNextReviewJob()).toBeNull();
    const rearmed = repositories.recordCiAndEnqueue(repository.id, 10, sha, "PASSED", undefined, identity);
    expect(rearmed?.id).toBe(other?.id);
    expect(repositories.claimNextReviewJob()?.id).toBe(other?.id);
  } finally {
    database.close();
  }
});

test("latest same-head CI reversal is the only claim authority after PASSED", () => {
  const { database, repositories } = fixture();
  try {
    const sha = head("7");
    const queued = repositories.recordCiAndEnqueue(repository.id, 15, sha, "PASSED", undefined, identity);
    expect(queued).not.toBeNull();

    repositories.recordCiSnapshot(repository.id, 15, sha, "PENDING", undefined, true);
    expect(repositories.claimNextReviewJob()).toBeNull();

    repositories.recordCiSnapshot(repository.id, 15, sha, "FAILED", undefined, false);
    expect(repositories.claimNextReviewJob()).toBeNull();

    const completedSnapshot = repositories.recordCiSnapshot(
      repository.id,
      15,
      sha,
      "PASSED",
      undefined,
      false,
      "f".repeat(64),
    );
    const claimed = repositories.claimNextReviewJob();
    expect(claimed).toMatchObject({ id: queued!.id, state: "RUNNING", ciFingerprint: "f".repeat(64) });
    expect(
      database.sqlite
        .query<{ ci_snapshot_id: string; state: string }, [string]>(
          "SELECT ci_snapshot_id, state FROM review_jobs WHERE id = ?",
        )
        .get(queued!.id),
    ).toEqual({ ci_snapshot_id: completedSnapshot, state: "RUNNING" });
  } finally {
    database.close();
  }
});

test("ci_running retry remains deferred while CI observations change", async () => {
  const { database, repositories } = fixture();
  try {
    const sha = head("8");
    const queued = repositories.recordCiAndEnqueue(repository.id, 16, sha, "PASSED", undefined, identity);
    expect(queued).not.toBeNull();
    await runOneReview(repositories, async () => ({
      verdict: "OWNER_CONFIRMATION_REQUIRED",
      detail: { code: "ci_running" },
      completion: completion("ci_running"),
    }));

    repositories.recordCiSnapshot(repository.id, 16, sha, "PENDING", undefined, true);
    expect(repositories.claimNextReviewJob()).toBeNull();
    repositories.recordCiSnapshot(repository.id, 16, head("9"), "PASSED", undefined, false);
    expect(repositories.claimNextReviewJob()).toBeNull();
    repositories.recordCiSnapshot(repository.id, 16, sha, "FAILED", undefined, false);
    expect(repositories.claimNextReviewJob()).toBeNull();
    repositories.recordCiSnapshot(repository.id, 16, sha, "PASSED", undefined, false, "e".repeat(64));
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally {
    database.close();
  }
});

test("partial live-job invariant reconciles a second evidence identity", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("a");
    const first = repositories.recordCiAndEnqueue(repository.id, 11, sha, "PASSED", undefined, identity);
    const second = repositories.recordCiAndEnqueue(repository.id, 11, sha, "PASSED", undefined, {
      baseSha: head("d"),
      reviewConfigId,
    });
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(
      database.sqlite
        .query<{ count: number }, [string, number]>(
          "SELECT COUNT(*) AS count FROM review_jobs WHERE repository_id = ? AND pull_request_number = ? AND state IN ('QUEUED', 'RUNNING')",
        )
        .get(repository.id, 11),
    ).toEqual({ count: 1 });
    expect(
      database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(first!.id),
    ).toEqual({ state: "CANCELLED" });
  } finally {
    database.close();
  }
});

test("terminal-to-live retry blocked by another live job records a typed constraint audit", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("a");
    const terminal = repositories.recordCiAndEnqueue(repository.id, 17, sha, "PASSED", undefined, {
      ...identity,
      baseSha: head("d"),
    });
    expect(terminal).not.toBeNull();
    const failed = repositories.claimNextReviewJob();
    expect(failed?.id).toBe(terminal?.id);
    repositories.failReviewJob(failed!.id, failed!.claimToken!, "retryable worker failure");
    const live = repositories.recordCiAndEnqueue(repository.id, 17, sha, "PASSED", undefined, {
      ...identity,
      baseSha: head("e"),
    });
    expect(live).not.toBeNull();
    const snapshot = database.sqlite
      .query<{ id: string }, [string, number, string]>(
        "SELECT id FROM ci_snapshots WHERE repository_id = ? AND pull_request_number = ? AND head_sha = ? ORDER BY rowid DESC LIMIT 1",
      )
      .get(repository.id, 17, sha);
    expect(snapshot).not.toBeNull();
    const blocked = repositories.retryFailedReviewJob(failed!.id, snapshot!.id, 0, head("d"));
    expect(blocked).toBe("blocked_stale");
    expect(
      database.sqlite
        .query<{ event_type: string; detail_json: string }, [string]>(
          "SELECT event_type, detail_json FROM audit_log WHERE event_type = 'review.live_constraint' AND subject = ? ORDER BY rowid DESC LIMIT 1",
        )
        .get(`${repository.id}:17`),
    ).toMatchObject({ event_type: "review.live_constraint" });
  } finally {
    database.close();
  }
});

test("superseded running jobs revoke their run and controller session linkage", () => {
  const { database, repositories } = fixture(false);
  try {
    const oldHead = head("a");
    const newHead = head("d");
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 111,
      headSha: oldHead,
      source: "poll",
    });
    repositories.recordCiAndEnqueue(repository.id, 111, oldHead, "PASSED", undefined, identity);
    const running = repositories.claimNextReviewJob();
    expect(running?.claimToken).toBeTruthy();
    repositories.admitControllerSession(
      {
        jobId: running!.id,
        repositoryId: repository.id,
        pullRequestNumber: 111,
        headSha: oldHead,
        baseSha,
        presetId: "test",
        generation: 1,
      },
      "session-111",
      "task-111",
    );
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 111,
      headSha: newHead,
      source: "poll",
    });
    expect(
      database.sqlite
        .query<{ state: string; claim_token: string | null }, [string]>(
          "SELECT state, claim_token FROM review_jobs WHERE id = ?",
        )
        .get(running!.id),
    ).toEqual({ state: "CANCELLED", claim_token: null });
    expect(
      database.sqlite
        .query<{ state: string }, [string]>("SELECT state FROM review_sessions WHERE id = ?")
        .get("session-111"),
    ).toEqual({ state: "CANCELLED" });
    expect(
      database.sqlite
        .query<{ state: string }, [string]>(
          "SELECT state FROM review_runs WHERE job_id = ? ORDER BY attempt DESC LIMIT 1",
        )
        .get(running!.id),
    ).toEqual({ state: "CANCELLED" });
  } finally {
    database.close();
  }
});

test("head rollover, request clear, and re-upsert preserve one current card", () => {
  const { database, repositories } = fixture();
  try {
    const oldHead = head("1");
    const currentHead = head("2");
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 12,
      headSha: oldHead,
      source: "webhook",
      requestedAt: "2026-08-22T00:00:00.000Z",
    });
    repositories.recordCiAndEnqueue(repository.id, 12, oldHead, "PASSED", undefined, identity);
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 12,
      headSha: currentHead,
      source: "poll",
      requestedAt: "2026-08-22T00:01:00.000Z",
    });
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 12)).toMatchObject([
      { headSha: currentHead, kind: "REQUESTED_AWAITING_CI" },
    ]);
    repositories.clearReviewRequest(repository.id, 12, "closed", currentHead);
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 12)).toHaveLength(0);
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 12,
      headSha: currentHead,
      source: "poll",
    });
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 12)).toHaveLength(1);
  } finally {
    database.close();
  }
});

test("historical exact-head completion cannot consume a newer request", () => {
  const { database, repositories } = fixture();
  try {
    const sha = head("e");
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 13,
      headSha: sha,
      source: "poll",
      requestedAt: "2026-08-22T00:00:00.000Z",
    });
    expect(cards(repositories)).toMatchObject([{ pullRequestNumber: 13, kind: "REQUESTED_AWAITING_CI" }]);
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 13,
      headSha: sha,
      status: "RESOLVED",
      reviewState: "APPROVED",
      submittedAt: "2026-08-21T23:59:00.000Z",
    });
    expect(cards(repositories)).toMatchObject([{ pullRequestNumber: 13, kind: "REQUESTED_AWAITING_CI" }]);
  } finally {
    database.close();
  }
});

test("same-head failed CI is a typed blocked queue card, never an Inactive duplicate", () => {
  const { database, repositories } = fixture();
  try {
    const sha = head("f");
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 14,
      headSha: sha,
      source: "poll",
    });
    repositories.recordCiSnapshot(repository.id, 14, sha, "FAILED");
    const projected = cards(repositories).filter((card) => card.pullRequestNumber === 14);
    expect(projected).toHaveLength(1);
    expect(projected[0]).toMatchObject({ kind: "CI_BLOCKED", tag: "CI BLOCKED", ciStatus: "FAILED" });
  } finally {
    database.close();
  }
});

test("no active request retains local completion while hiding unrelated terminal jobs", async () => {
  const { database, repositories } = fixture(false);
  try {
    repositories.recordCiAndEnqueue(repository.id, 22, head("2"), "PASSED", undefined, identity);
    const running = repositories.claimNextReviewJob();
    expect(running?.pullRequestNumber).toBe(22);

    repositories.recordCiAndEnqueue(repository.id, 23, head("3"), "PASSED", undefined, identity);
    const failed = repositories.claimNextReviewJob();
    expect(failed?.pullRequestNumber).toBe(23);
    repositories.failReviewJob(failed!.id, failed!.claimToken!, "worker failure");

    const cancelled = repositories.recordCiAndEnqueue(repository.id, 24, head("4"), "PASSED", undefined, identity);
    expect(cancelled).not.toBeNull();
    expect(repositories.cancelDashboardJob(cancelled!.id, "cancelled_by_dashboard").outcome).toBe("cancelled");

    repositories.recordCiAndEnqueue(repository.id, 25, head("5"), "PASSED", undefined, identity);
    const completed = repositories.claimNextReviewJob();
    expect(completed?.pullRequestNumber).toBe(25);
    repositories.completeReviewJob(completed!.id, completed!.claimToken!, "APPROVED", {
      publicationBody: "<!-- parang:no-active -->",
    });

    const queued = repositories.recordCiAndEnqueue(repository.id, 21, head("1"), "PASSED", undefined, identity);
    expect(queued).not.toBeNull();

    const noActive = cards(repositories).filter((card) => card.pullRequestNumber >= 21 && card.pullRequestNumber <= 25);
    expect(noActive).toMatchObject([
      { pullRequestNumber: 25, kind: "COMPLETED", tag: "APPROVED", completionSource: "LOCAL_PROVISIONAL" },
    ]);

    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 27,
      headSha: head("7"),
      status: "RESOLVED",
      reviewState: "APPROVED",
      submittedAt: "2026-08-22T00:01:00.000Z",
    });
    expect(cards(repositories)).toContainEqual(
      expect.objectContaining({ pullRequestNumber: 27, kind: "COMPLETED", tag: "APPROVED" }),
    );

    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 26,
      headSha: head("6"),
      status: "MERGED",
      reviewState: "CHANGES_REQUESTED",
      submittedAt: "2026-08-22T00:02:00.000Z",
    });
    expect(cards(repositories)).toContainEqual(
      expect.objectContaining({
        pullRequestNumber: 26,
        kind: "COMPLETED",
        lane: "Inactive",
        tag: "MERGED WITHOUT FIX",
      }),
    );

    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 29,
      headSha: head("9"),
      status: "RESOLVED",
      reviewState: "APPROVED",
      submittedAt: "2026-08-22T00:03:00.000Z",
    });
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 29,
      headSha: head("a"),
      status: "STALE",
      staleReason: "merged",
    });
    expect(cards(repositories)).not.toContainEqual(expect.objectContaining({ pullRequestNumber: 29 }));

    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 30,
      headSha: head("b"),
      status: "RESOLVED",
      reviewState: "APPROVED",
      submittedAt: "2026-08-22T00:04:00.000Z",
    });
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 30,
      headSha: head("c"),
      status: "STALE",
      staleReason: "closed",
    });
    expect(cards(repositories)).not.toContainEqual(expect.objectContaining({ pullRequestNumber: 30 }));
  } finally {
    database.close();
  }
});

test("current B publication outranks historical A across every durable auxiliary identity mismatch", () => {
  const { database, repositories } = fixture(false);
  try {
    repositories.upsertRepository({ ...repository, requirePassedCi: false, policyDigest: "f".repeat(64) });
    const mismatches = ["ci", "config", "policy", "description"] as const;
    for (const [index, mismatch] of mismatches.entries()) {
      const pullRequestNumber = 28 + index;
      const sha = head(String(index + 5));
      const requestEpoch = `2026-08-29T10:0${index}:00.000Z`;
      repositories.upsertReviewRequest({
        repositoryId: repository.id,
        pullRequestNumber,
        headSha: sha,
        source: "poll",
        requestedAt: requestEpoch,
      });
      const queued = repositories.recordCiAndEnqueue(repository.id, pullRequestNumber, sha, "PASSED", undefined, {
        ...identity,
        policyDigest: "f".repeat(64),
      });
      database.sqlite
        .query(`INSERT INTO review_description_snapshots
        (repository_id, pull_request_number, head_sha, base_sha, observed_description_digest, projection_digest, projection_json, observed_at)
        VALUES (?, ?, ?, ?, ?, ?, '{}', ?)`)
        .run(
          repository.id,
          pullRequestNumber,
          sha,
          baseSha,
          identity.observedDescriptionDigest,
          identity.projectionDigest,
          requestEpoch,
        );
      const claimed = repositories.claimNextReviewJob();
      if (!queued || !claimed?.claimToken || !claimed.evidenceEpoch || !claimed.requestEpoch || !claimed.ciFingerprint)
        throw new Error("expected current B job identity");
      const currentB: PublicationIntentV2Identity = {
        channel: "ci_failure",
        repositoryId: repository.id,
        pullRequestNumber,
        headSha: sha,
        baseSha,
        verdict: "APPROVED",
        evidenceEpoch: claimed.evidenceEpoch,
        requestEpoch: claimed.requestEpoch,
        ciFingerprint: claimed.ciFingerprint,
        reviewConfigId,
        policyDigest: "f".repeat(64),
        observedDescriptionDigest: identity.observedDescriptionDigest,
        projectionDigest: identity.projectionDigest,
        descriptionSnapshotKey: makeDescriptionSnapshotKey({
          repositoryId: repository.id,
          pullRequestNumber,
          headSha: sha,
          baseSha,
          observedDescriptionDigest: identity.observedDescriptionDigest,
        }),
      };
      const historicalObserved = mismatch === "description" ? "a".repeat(64) : currentB.observedDescriptionDigest;
      const historicalA: PublicationIntentV2Identity = {
        ...currentB,
        verdict: "CHANGES_REQUESTED",
        ...(mismatch === "ci" ? { ciFingerprint: "1".repeat(64) } : {}),
        ...(mismatch === "config" ? { reviewConfigId: "2".repeat(64) } : {}),
        ...(mismatch === "policy" ? { policyDigest: "3".repeat(64) } : {}),
        ...(mismatch === "description"
          ? {
              observedDescriptionDigest: historicalObserved,
              projectionDigest: "4".repeat(64),
              descriptionSnapshotKey: makeDescriptionSnapshotKey({
                repositoryId: repository.id,
                pullRequestNumber,
                headSha: sha,
                baseSha,
                observedDescriptionDigest: historicalObserved,
              }),
            }
          : {}),
      };
      const publicationA = materialize(repositories, historicalA, `historical A ${mismatch}`);
      setPublicationState(database, publicationA.action, "AMBIGUOUS");
      const publicationB = materialize(repositories, currentB, `current B ${mismatch}`);
      database.sqlite
        .query("UPDATE action_reservations SET owner_job_id = ?, owner_job_epoch = ? WHERE id = ?")
        .run(claimed.id, claimed.evidenceEpoch, publicationB.action.actionId);
      expect(cards(repositories).filter((card) => card.pullRequestNumber === pullRequestNumber)).toMatchObject([
        { kind: "RUNNING", publicationState: "PENDING", jobId: claimed.id, headSha: sha },
      ]);
    }
  } finally {
    database.close();
  }
});

test("matching remote resolved evidence upgrades a local provisional completion in place", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("a");
    const queued = repositories.recordCiAndEnqueue(repository.id, 32, sha, "PASSED", undefined, identity);
    const claimed = repositories.claimNextReviewJob();
    expect(queued).not.toBeNull();
    expect(claimed?.claimToken).toBeTruthy();
    repositories.completeReviewJob(claimed!.id, claimed!.claimToken!, "APPROVED", {
      phase: "publication",
      code: "publication_confirmed",
    });
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 32)).toMatchObject([
      { kind: "COMPLETED", completionSource: "LOCAL_PROVISIONAL" },
    ]);

    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 32,
      headSha: sha,
      status: "RESOLVED",
      reviewState: "APPROVED",
      submittedAt: "2026-08-22T00:32:00.000Z",
    });
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 32)).toMatchObject([
      {
        kind: "COMPLETED",
        completionSource: "REMOTE_VERIFIED",
        submittedAt: "2026-08-22T00:32:00.000Z",
        reviewState: "APPROVED",
        headSha: sha,
      },
    ]);
  } finally {
    database.close();
  }
});

test("matching remote resolved evidence upgrades a locally verified completion in place", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("b");
    const publicationIdentityV2 = publicationIdentity(33, sha, "3");
    const publication = materialize(repositories, publicationIdentityV2, "verified 33");
    setPublicationState(database, publication.action, "CONFIRMED");
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 33)).toMatchObject([
      { kind: "COMPLETED", completionSource: "LOCAL_VERIFIED" },
    ]);

    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 33,
      headSha: sha,
      status: "RESOLVED",
      reviewState: "CHANGES_REQUESTED",
      submittedAt: "2026-08-22T00:33:00.000Z",
    });
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 33)).toMatchObject([
      {
        kind: "COMPLETED",
        completionSource: "REMOTE_VERIFIED",
        submittedAt: "2026-08-22T00:33:00.000Z",
        reviewState: "CHANGES_REQUESTED",
        tag: "CHANGES REQUESTED",
        headSha: sha,
      },
    ]);
  } finally {
    database.close();
  }
});

for (const reviewState of ["APPROVED", "CHANGES_REQUESTED"] as const) {
  test(`current GitHub ${reviewState} replaces an opposite verdict on a historical head`, () => {
    const { database, repositories } = fixture(false);
    try {
      const historicalHead = head("1");
      const currentHead = head("2");
      const historicalVerdict = reviewState === "APPROVED" ? "CHANGES_REQUESTED" : "APPROVED";
      const publication = materialize(
        repositories,
        publicationIdentity(40, historicalHead, "6", historicalVerdict),
        "old review",
      );
      setPublicationState(database, publication.action, "CONFIRMED");
      expect(cards(repositories)).toMatchObject([
        { kind: "COMPLETED", reviewState: historicalVerdict, headSha: historicalHead },
      ]);
      repositories.recordCompletedReviewSnapshot({
        repositoryId: repository.id, pullRequestNumber: 40, headSha: currentHead,
        status: "STALE", staleReason: "stale_head",
      });
      expect(cards(repositories)).toHaveLength(0);
      repositories.recordCompletedReviewSnapshot({
        repositoryId: repository.id,
        pullRequestNumber: 40,
        headSha: currentHead,
        status: "RESOLVED",
        reviewState,
        submittedAt: new Date().toISOString(),
      });
      expect(cards(repositories)).toMatchObject([
        {
          kind: "COMPLETED",
          completionSource: "REMOTE_VERIFIED",
          reviewState,
          headSha: currentHead,
          tag: reviewState === "APPROVED" ? "APPROVED" : "CHANGES REQUESTED",
        },
      ]);
      expect(cards(repositories)).toHaveLength(1);
      repositories.recordCiSnapshot(repository.id, 40, currentHead, "PENDING", undefined, true);
      expect(cards(repositories)).toMatchObject([{ kind: "COMPLETED", headSha: currentHead, reviewState }]);
      expect(repositories.dismissCompletedCard(repository.id, 40, currentHead)).toBe("dismissed");
      expect(cards(repositories)).toHaveLength(0);
    } finally {
      database.close();
    }
  });
}

test("completed-card dismissal targets the exact locally verified projection", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("4");
    const publication = materialize(repositories, publicationIdentity(35, sha, "5"), "dismiss verified 35");
    setPublicationState(database, publication.action, "CONFIRMED");
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 35)).toMatchObject([
      { kind: "COMPLETED", completionSource: "LOCAL_VERIFIED", headSha: sha },
    ]);

    expect(repositories.dismissCompletedCard(repository.id, 35, sha)).toBe("dismissed");
    expect(cards(repositories).some((card) => card.pullRequestNumber === 35)).toBeFalse();
    expect(repositories.dismissCompletedCard(repository.id, 35, sha)).toBe("dismissed");
  } finally {
    database.close();
  }
});

test("matching remote resolved evidence replaces an orphaned pending publication card", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("9");
    materialize(repositories, publicationIdentity(40, sha, "4"), "pending 40");
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 40)).toMatchObject([
      { kind: "QUEUED", publicationState: "PENDING", headSha: sha },
    ]);

    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 40,
      headSha: sha,
      status: "RESOLVED",
      reviewState: "CHANGES_REQUESTED",
      submittedAt: "2026-08-22T00:40:00.000Z",
    });
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 40)).toMatchObject([
      {
        kind: "COMPLETED",
        completionSource: "REMOTE_VERIFIED",
        submittedAt: "2026-08-22T00:40:00.000Z",
        reviewState: "CHANGES_REQUESTED",
        headSha: sha,
      },
    ]);
  } finally {
    database.close();
  }
});

test("a live claimed job keeps its pending publication card In progress", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("c");
    const queued = repositories.recordCiAndEnqueue(repository.id, 34, sha, "PASSED", undefined, identity);
    const claimed = repositories.claimNextReviewJob();
    expect(queued).not.toBeNull();
    expect(claimed?.claimToken).toBeTruthy();
    repositories.admitControllerSession(
      {
        jobId: claimed!.id,
        repositoryId: repository.id,
        pullRequestNumber: 34,
        headSha: sha,
        baseSha,
        presetId: "test",
        generation: 1,
      },
      "session-34",
      "task-34",
    );
    database.sqlite
      .query("UPDATE review_sessions SET state = 'SUCCEEDED', finished_at = ?, updated_at = ? WHERE id = ?")
      .run(new Date().toISOString(), new Date().toISOString(), "session-34");
    const pendingIdentity = {
      ...publicationIdentity(34, sha, "4"),
      evidenceEpoch: claimed!.evidenceEpoch!,
      ...(claimed!.requestEpoch === undefined ? {} : { requestEpoch: claimed!.requestEpoch }),
      ...(claimed!.ciFingerprint === undefined ? {} : { ciFingerprint: claimed!.ciFingerprint }),
    };
    const pending = materialize(repositories, pendingIdentity, "pending 34");
    database.sqlite
      .query("UPDATE action_reservations SET owner_job_id = ?, owner_job_epoch = ? WHERE id = ?")
      .run(claimed!.id, claimed!.evidenceEpoch!, pending.action.actionId);
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 34)).toMatchObject([
      { kind: "RUNNING", lane: "In progress", publicationState: "PENDING", jobId: claimed!.id, headSha: sha },
    ]);
  } finally {
    database.close();
  }
});

test("deferred publication projects an explicit retry gate and retry time", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("d");
    const deferredIdentity = publicationIdentity(35, sha, "5");
    const intent = materialize(repositories, deferredIdentity, "deferred 35");
    const reservation = repositories.reservePublicationIntentV2(intent.action.intentId, intent.action.actionId);
    if (!reservation) throw new Error("expected deferred publication reservation");
    const retryNotBefore = "2026-08-22T00:35:00.000Z";
    expect(
      repositories.deferPublicationReservationV2(
        intent.action.intentId,
        intent.action.actionId,
        reservation.claimToken,
        retryNotBefore,
        "rate limited",
      ),
    ).toBeTrue();
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 35)).toMatchObject([
      {
        kind: "PUBLICATION_RETRYING",
        lane: "In progress",
        publicationState: "DEFERRED",
        tag: "PUBLICATION RETRY",
        copy: "Publication retry is deferred.",
        retryNotBefore,
      },
    ]);
  } finally {
    database.close();
  }
});

test("failed current job without unresolved publication is inactive rather than synthetic reconciliation", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("e");
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 36,
      headSha: sha,
      source: "poll",
      requestedAt: "2026-08-22T00:36:00.000Z",
    });
    const queued = repositories.recordCiAndEnqueue(repository.id, 36, sha, "PASSED", undefined, identity);
    expect(queued).not.toBeNull();
    const claimed = repositories.claimNextReviewJob();
    if (!claimed?.claimToken) throw new Error("expected current job claim");
    repositories.failReviewJob(claimed.id, claimed.claimToken, "worker failed");
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 36)).toMatchObject([
      {
        kind: "REQUESTED_AWAITING_ADMISSION",
        lane: "Queued",
        tag: "CI OBSERVED",
      },
    ]);
  } finally {
    database.close();
  }
});

test("terminal ABSENT does not keep stale reconciliation and a new epoch is independently queued", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("9");
    const epochA = publicationIdentity(29, sha, "6");
    const publicationA = materialize(repositories, epochA, "epoch A");
    setPublicationState(database, publicationA.action, "AMBIGUOUS");
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 29)).toMatchObject([
      {
        kind: "PUBLICATION_RECONCILING",
        lane: "In progress",
        publicationState: "AMBIGUOUS",
        tag: "PUBLICATION RECONCILIATION",
        copy: "Publication requires reconciliation.",
      },
    ]);
    const workA = repositories.claimPublicationReconciliationWork(1)[0];
    if (!workA) throw new Error("expected epoch A reconciliation work");
    expect(repositories.applyPublicationReconciliationObservation({ ...workA, observation: "NOT_OBSERVED" })).toBe(
      "inconclusive",
    );
    database.sqlite
      .query("UPDATE action_reservations SET updated_at = '2000-01-01T00:00:00.000Z' WHERE id = ?")
      .run(workA.actionId);
    const confirmedAbsence = repositories.claimPublicationReconciliationWork(1)[0];
    if (!confirmedAbsence) throw new Error("expected repeated epoch A reconciliation work");
    expect(
      repositories.applyPublicationReconciliationObservation({ ...confirmedAbsence, observation: "NOT_OBSERVED" }),
    ).toBe("absent");
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 29)).toEqual([]);

    const epochB = publicationIdentity(29, sha, "7");
    materialize(repositories, epochB, "epoch B");
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 29)).toMatchObject([
      { kind: "QUEUED", publicationState: "PENDING" },
    ]);
  } finally {
    database.close();
  }
});

test("cards include the observed pull request author handle", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("f");
    repositories.recordPullRequestAuthor(repository.id, 37, "octocat");
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 37,
      headSha: sha,
      source: "poll",
    });
    const queued = repositories.recordCiAndEnqueue(repository.id, 37, sha, "PASSED", undefined, identity);
    expect(queued).not.toBeNull();
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 37)).toMatchObject([
      { authorLogin: "octocat" },
    ]);
  } finally {
    database.close();
  }
});

test("manual summary rejection remains an inactive retryable card", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("e");
    const snapshotId = repositories.recordCiSnapshot(repository.id, 38, sha, "PASSED");
    const queued = repositories.enqueueReviewForPassedHead(
      repository.id,
      38,
      sha,
      identity,
      snapshotId,
      true,
      0,
      "manual",
    );
    if (!queued) throw new Error("expected queued manual review");
    const claimed = repositories.claimNextReviewJob();
    if (!claimed?.claimToken) throw new Error("expected claimed manual review");
    repositories.failReviewJob(
      claimed.id,
      claimed.claimToken,
      "controller_summary_rejected",
      { phase: "controller", code: "controller_summary_rejected" },
      {
        kind: "retryable_lane_runtime_failure",
        code: "controller_summary_rejected",
        detail: { phase: "controller", code: "controller_summary_rejected" },
        retry: "none",
        phase: "controller",
      },
    );
    expect(repositories.manualReviewCanRetry(repository.id, 38, sha)).toBeFalse();
    const failed = cards(repositories).filter((card) => card.pullRequestNumber === 38);
    expect(failed).toMatchObject([{ kind: "INACTIVE", tag: "FAILED", reason: "controller_summary_rejected" }]);
    expect(failed[0]).not.toHaveProperty("retryable");
  } finally {
    database.close();
  }
});

test("manual publication completion remains visible without a formal-review snapshot", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("d");
    const snapshotId = repositories.recordCiSnapshot(repository.id, 39, sha, "PASSED");
    const queued = repositories.enqueueReviewForPassedHead(
      repository.id,
      39,
      sha,
      identity,
      snapshotId,
      true,
      0,
      "manual",
    );
    if (!queued) throw new Error("expected queued manual review");
    const claimed = repositories.claimNextReviewJob();
    if (!claimed?.claimToken) throw new Error("expected claimed manual review");
    repositories.completeReviewJob(claimed.id, claimed.claimToken, "APPROVED", {
      publicationBody: "<!-- parang:manual-comment -->",
    });
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 39)).toMatchObject([
      { kind: "COMPLETED", tag: "APPROVED", headSha: sha },
    ]);
  } finally {
    database.close();
  }
});

test("not_resolved polling cannot downgrade an exact-head resolved card", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("d");
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 30,
      headSha: sha,
      status: "RESOLVED",
      reviewState: "APPROVED",
      submittedAt: "2026-08-22T00:01:00.000Z",
    });
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 30,
      headSha: sha,
      status: "STALE",
      staleReason: "not_resolved",
    });
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 30)).toMatchObject([
      { kind: "COMPLETED", tag: "APPROVED", headSha: sha, completionSource: "REMOTE_VERIFIED" },
    ]);
  } finally {
    database.close();
  }
});

test("a genuinely newer request epoch supersedes the prior exact-head completion", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("e");
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 31,
      headSha: sha,
      status: "RESOLVED",
      reviewState: "APPROVED",
      submittedAt: "2026-08-22T00:01:00.000Z",
    });
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 31,
      headSha: sha,
      source: "poll",
      requestedAt: "2026-08-22T00:02:00.000Z",
    });
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 31)).toMatchObject([
      { kind: "REQUESTED_AWAITING_CI", headSha: sha },
    ]);
  } finally {
    database.close();
  }
});

test("dashboard renderer consumes the typed card projection", async () => {
  const handler = createDashboardHandler({
    controls: {
      status: () => ({
        cards: [
          {
            kind: "QUEUED",
            lane: "Queued",
            gate: { kind: "CI_RUNNING", tag: "CI RUNNING", copy: "Waiting for CI checks to finish." },
            tag: "CI RUNNING",
            copy: "Waiting for CI checks to finish.",
            repositoryId: "repo",
            pullRequestNumber: 7,
            pullRequestUrl: "https://github.com/acme/cards/pull/7",
            headSha: head("a"),
            cancellable: false,
          },
        ],
        jobs: [],
        waitingForCi: [],
        completedReviews: [],
        requested: [],
        queueDepth: 1,
        concurrency: { target: 1, active: 0 },
      }),
      setPriority: () => "updated",
      cancel: async () => "cancelled",
      dismissMerged: () => "dismissed",
      concurrency: () => ({ target: 1, active: 0 }),
      setConcurrency: (value) => ({ target: value, active: 0 }),
    },
  });
  const html = await (await handler(new Request("http://localhost/dashboard"))).text();
  expect(html).toContain("drawCards");
  expect(html).toContain("renderTypedCard");
  expect(html).toContain("item.gate.tag");
  expect(html).toContain("card-top-actions");
  expect(html).toContain("Open GitHub pull request #");
  expect(html).not.toContain("link.textContent='Open'");
  const rendererStart = html.indexOf("function renderTypedCard");
  const rendererEnd = html.indexOf("function drawCards", rendererStart);
  if (rendererStart < 0 || rendererEnd < 0) throw new Error("typed card renderer is missing");
  const renderer = html.slice(rendererStart, rendererEnd);
  expect(renderer).toContain("icon-button danger");
  expect(renderer).toContain("icon-button retry-button");
  expect(renderer).toContain("icon-button dismiss-button");
  expect(renderer).toContain("icon-button pr-link-button");
  expect(html).toContain(
    ".card-top-actions .icon-button{width:32px;min-width:32px;height:32px;min-height:32px;padding:0;display:grid;place-items:center;border-radius:50%}",
  );
  expect(renderer).toContain("svg.setAttribute('aria-hidden','true')");
  expect(renderer).toContain("item.cancellable&&item.jobId&&(item.kind==='QUEUED'||item.kind==='RUNNING')");
  expect(renderer).toContain("item.kind==='INACTIVE'&&item.jobId&&item.retryable===true");
  expect(renderer).toContain("item.kind==='COMPLETED'&&item.mergedWithoutFix");
  expect(renderer.indexOf("topActions.append(stop)")).toBeLessThan(renderer.indexOf("topActions.append(retry)"));
  expect(renderer.indexOf("topActions.append(retry)")).toBeLessThan(renderer.indexOf("topActions.append(dismiss)"));
  expect(renderer.indexOf("topActions.append(dismiss)")).toBeLessThan(renderer.indexOf("topActions.append(link)"));
  expect(renderer).toContain("M6 6h12v12H6V6Z");
  expect(renderer).toContain("M12 5a7 7 0 1 1-6.7 5H3");
  expect(renderer).toContain("M6.4 7.8 7.8 6.4");
  expect(renderer).toContain("M14 3h7v7h-2V6.41");
  expect(renderer).toContain("linkSvg.append(linkPath)");
  expect(renderer).not.toMatch(/textContent='(?:Stop|Retry|Restart|Dismiss)'/);
  expect(renderer).toContain("jsonOptions({jobId:item.jobId})");
  expect(html).not.toContain("startsWith");
  expect(html).not.toContain("jobsFrom(status)");
  expect(html).not.toContain("job.id");
  expect(html).not.toContain("statusName(");
  expect(html).not.toContain("const baseCard=card");
  expect(html).not.toContain("const renderCard=card");
});
