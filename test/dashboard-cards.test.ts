import { expect, test } from "bun:test";
import { policyReviewConfigId } from "../src/cli/policy-identity.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { createDashboardHandler } from "../src/http/dashboard.js";
import { gjcReviewPolicyDigest } from "../src/runtime/gjc-review-session.js";
import { ciAuthorizationFingerprint } from "../src/runtime/production-command.js";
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
  githubHost: "github.com",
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
// Earlier releases deferred a claimed review as `ci_running` while CI ran; such rows can still be in a database.
function completion(code: string): ReviewCompletion {
  return { kind: "runtime_failure", code, retry: "defer", phase: "admission", detail: { phase: "admission", code } };
}
test("card status uses repository metadata casing and hyphens without changing durable identity", async () => {
  const database = new ParangDatabase(":memory:");
  const repositories = new Repositories(database);
  const policy = {
    ...repository,
    id: "internal-repository-key-not-a-github-path",
    externalId: "Acme-Team/Widget-Core",
    owner: "Acme-Team",
    name: "Widget-Core",
  };
  const handler = createDashboardHandler({
    controls: {
      status: () => repositories.dashboardStatus(),
      setPriority: () => "updated",
      cancel: async () => "cancelled",
      dismissMerged: () => "dismissed",
      concurrency: () => ({ target: 1, active: 0 }),
      setConcurrency: (target) => ({ target, active: 0 }),
    },
  });
  const status = async () =>
    (await (await handler(new Request("http://localhost/dashboard/api/status"))).json()) as { cards: DashboardCard[] };
  try {
    repositories.upsertRepository(policy);
    repositories.upsertReviewRequest({
      repositoryId: policy.id,
      pullRequestNumber: 7,
      headSha: head("a"),
      source: "poll",
    });
    repositories.recordPullRequestAuthor(policy.id, 7, "octocat");
    const original = (await status()).cards;
    expect(original).toHaveLength(1);
    expect(original[0]).toMatchObject({
      repositoryId: policy.id,
      repositoryLabel: "Acme-Team/Widget-Core",
      pullRequestUrl: "https://github.com/Acme-Team/Widget-Core/pull/7",
      authorLogin: "octocat",
      kind: "REQUESTED_AWAITING_CI",
    });

    database.sqlite
      .query("UPDATE repositories SET owner = ?, name = ? WHERE id = ?")
      .run("ACME-Team", "widget-CORE", policy.id);
    const refreshed = (await status()).cards;
    expect(refreshed).toHaveLength(1);
    expect(refreshed[0]).toMatchObject({
      ...original[0],
      repositoryLabel: "ACME-Team/widget-CORE",
      pullRequestUrl: "https://github.com/ACME-Team/widget-CORE/pull/7",
    });
    expect(repositories.listRepositories()[0]).toMatchObject({ id: policy.id, externalId: policy.externalId });

    for (const [owner, name] of [
      ["", "Widget"],
      ["Acme/Team", "Widget"],
      ["-Acme", "Widget"],
      ["Acme", ""],
      ["Acme", ".."],
      ["Acme", "Widget/Core"],
    ]) {
      database.sqlite.query("UPDATE repositories SET owner = ?, name = ? WHERE id = ?").run(owner!, name!, policy.id);
      const invalid = (await status()).cards;
      expect(invalid).toHaveLength(1);
      expect(invalid[0]).not.toHaveProperty("repositoryLabel");
      expect(invalid[0]?.repositoryId).toBe(policy.id);
    }
  } finally {
    database.close();
  }
});
test("same-head CI readiness requires the policy that evaluated the observation", () => {
  const { database, repositories } = fixture();
  try {
    const sha = head("a");
    const originalPolicy = { ...repository, requiredCiChecks: ["A"], policyDigest: "f".repeat(64) };
    const nextPolicy = { ...originalPolicy, requiredCiChecks: ["A", "B"] };
    const originalConfig = policyReviewConfigId(originalPolicy);
    const nextConfig = policyReviewConfigId(nextPolicy);
    repositories.upsertRepository({ ...originalPolicy, reviewConfigId: originalConfig });
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 620,
      headSha: sha,
      source: "poll",
    });
    const originalIdentity = { ...identity, reviewConfigId: originalConfig, policyDigest: originalPolicy.policyDigest };
    repositories.recordCiAndEnqueue(repository.id, 620, sha, "PASSED", undefined, originalIdentity);
    expect(cards(repositories).find((card) => card.pullRequestNumber === 620)).toMatchObject({
      kind: "REQUESTED_AWAITING_ADMISSION",
      ciStatus: "PASSED",
      ciRunning: false,
    });

    repositories.upsertRepository({ ...nextPolicy, reviewConfigId: nextConfig });
    expect(cards(repositories).find((card) => card.pullRequestNumber === 620)).toMatchObject({
      kind: "REQUESTED_AWAITING_CI",
      ciRunning: false,
      headSha: sha,
    });
    // An old-policy observation arriving after the update is still old-policy evidence.
    repositories.recordCiAndEnqueue(repository.id, 620, sha, "PASSED", undefined, originalIdentity);
    expect(cards(repositories).find((card) => card.pullRequestNumber === 620)).toMatchObject({
      kind: "REQUESTED_AWAITING_CI",
      ciRunning: false,
    });

    repositories.recordCiAndEnqueue(repository.id, 620, sha, "PASSED", undefined, {
      ...originalIdentity,
      reviewConfigId: nextConfig,
    });
    expect(cards(repositories).find((card) => card.pullRequestNumber === 620)).toMatchObject({
      kind: "REQUESTED_AWAITING_ADMISSION",
      ciStatus: "PASSED",
      ciRunning: false,
    });
  } finally {
    database.close();
  }
});
test("unknown latest CI provenance cannot reuse older authorized evidence", () => {
  const { database, repositories } = fixture();
  try {
    const sha = head("b");
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 621,
      headSha: sha,
      source: "poll",
    });
    repositories.recordCiSnapshot(repository.id, 621, sha, "PASSED", undefined, false, undefined, { reviewConfigId });
    expect(cards(repositories).find((card) => card.pullRequestNumber === 621)).toMatchObject({
      kind: "REQUESTED_AWAITING_ADMISSION",
      ciRunning: false,
    });
    for (const status of ["PASSED", "FAILED", "PENDING"] as const) {
      repositories.recordCiSnapshot(repository.id, 621, sha, status);
      expect(cards(repositories).find((card) => card.pullRequestNumber === 621)).toMatchObject({
        kind: "REQUESTED_AWAITING_CI",
        ciRunning: false,
      });
    }
  } finally {
    database.close();
  }
});

test("controller policy changes require both observation policy identities to match", () => {
  const { database, repositories } = fixture();
  try {
    const sha = head("c");
    const oldDigest = "f".repeat(64);
    const currentDigest = "1".repeat(64);
    repositories.upsertRepository({ ...repository, policyDigest: oldDigest });
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 622,
      headSha: sha,
      source: "poll",
    });
    repositories.recordCiSnapshot(repository.id, 622, sha, "PASSED", undefined, false, undefined, {
      reviewConfigId,
      policyDigest: oldDigest,
    });
    expect(cards(repositories).find((card) => card.pullRequestNumber === 622)?.kind).toBe(
      "REQUESTED_AWAITING_ADMISSION",
    );
    repositories.upsertRepository({ ...repository, policyDigest: currentDigest });
    expect(cards(repositories).find((card) => card.pullRequestNumber === 622)).toMatchObject({
      kind: "REQUESTED_AWAITING_CI",
      ciRunning: false,
    });
    repositories.recordCiSnapshot(repository.id, 622, sha, "PASSED", undefined, false, undefined, { reviewConfigId });
    expect(cards(repositories).find((card) => card.pullRequestNumber === 622)?.kind).toBe("REQUESTED_AWAITING_CI");
    repositories.recordCiSnapshot(repository.id, 622, sha, "PASSED", undefined, false, undefined, {
      reviewConfigId,
      policyDigest: currentDigest,
    });
    expect(cards(repositories).find((card) => card.pullRequestNumber === 622)).toMatchObject({
      kind: "REQUESTED_AWAITING_ADMISSION",
      ciStatus: "PASSED",
      ciRunning: false,
    });
  } finally {
    database.close();
  }
});

test("a fresh policy-bound observation updates readiness and the CI change timestamp", () => {
  const { database, repositories } = fixture();
  try {
    const sha = head("e");
    const requestedAt = "2026-08-20T00:00:00.000Z";
    const firstObservedAt = "2026-08-20T00:01:00.000Z";
    const nextObservedAt = "2026-08-20T00:02:00.000Z";
    const nextConfig = "1".repeat(64);
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 624,
      headSha: sha,
      requestedAt,
      source: "poll",
    });
    database.sqlite.query("UPDATE review_requests SET observed_at = ?").run(requestedAt);
    const first = repositories.recordCiSnapshot(repository.id, 624, sha, "PASSED", undefined, false, undefined, {
      reviewConfigId,
    });
    database.sqlite.query("UPDATE ci_snapshots SET observed_at = ? WHERE id = ?").run(firstObservedAt, first);
    expect(cards(repositories).find((card) => card.pullRequestNumber === 624)).toMatchObject({
      kind: "REQUESTED_AWAITING_ADMISSION",
      updatedAt: firstObservedAt,
    });
    repositories.upsertRepository({ ...repository, reviewConfigId: nextConfig });
    const next = repositories.recordCiSnapshot(repository.id, 624, sha, "PASSED", undefined, false, undefined, {
      reviewConfigId: nextConfig,
    });
    database.sqlite.query("UPDATE ci_snapshots SET observed_at = ? WHERE id = ?").run(nextObservedAt, next);
    expect(cards(repositories).find((card) => card.pullRequestNumber === 624)).toMatchObject({
      kind: "REQUESTED_AWAITING_ADMISSION",
      updatedAt: nextObservedAt,
    });
  } finally {
    database.close();
  }
});

test("late old-policy CI keeps queued controls and deferral history without claiming readiness", () => {
  const { database, repositories } = fixture();
  try {
    const sha = head("d");
    const { queued, claimed } = queueAutomaticClaim(database, repositories, 623, sha);
    const retryNotBefore = "2999-01-01T00:00:00.000Z";
    expect(
      repositories.deferReviewJob(queued.id, claimed.claimToken!, completion("ci_running"), retryNotBefore),
    ).toBeTrue();
    repositories.recordCiSnapshot(repository.id, 623, sha, "PASSED", undefined, false, undefined, {
      reviewConfigId: "1".repeat(64),
      policyDigest: "f".repeat(64),
    });
    expect(cards(repositories).find((card) => card.pullRequestNumber === 623)).toMatchObject({
      kind: "QUEUED",
      jobId: queued.id,
      cancellable: true,
      retryNotBefore,
      gate: { kind: "CI_RUNNING", retryNotBefore },
      ciObservation: { status: "PASSED", running: false, requirePassedCi: true, policyCurrent: false },
    });
    repositories.recordCiSnapshot(repository.id, 623, sha, "PASSED", undefined, false, undefined, {
      reviewConfigId,
      policyDigest: "f".repeat(64),
    });
    expect(cards(repositories).find((card) => card.pullRequestNumber === 623)).toMatchObject({
      kind: "QUEUED",
      jobId: queued.id,
      retryNotBefore,
      gate: { kind: "CI_RUNNING", retryNotBefore },
      ciObservation: { status: "PASSED", running: false, requirePassedCi: true, policyCurrent: true },
    });
    expect(
      database.sqlite
        .query<{ completion_code: string }, [string]>("SELECT completion_code FROM review_jobs WHERE id = ?")
        .get(queued.id)?.completion_code,
    ).toBe("ci_running");
  } finally {
    database.close();
  }
});

function queueAutomaticJob(
  database: ParangDatabase,
  repositories: Repositories,
  pullRequestNumber: number,
  sha: string,
  requirePassedCi = true,
) {
  repositories.upsertRepository({ ...repository, requirePassedCi, policyDigest: "f".repeat(64) });
  repositories.upsertReviewRequest({
    repositoryId: repository.id,
    pullRequestNumber,
    headSha: sha,
    source: "poll",
    requestedAt: new Date().toISOString(),
  });
  const queued = repositories.recordCiAndEnqueue(repository.id, pullRequestNumber, sha, "PASSED", undefined, {
    ...identity,
    policyDigest: "f".repeat(64),
  });
  database.sqlite
    .query(
      "INSERT INTO review_description_snapshots (repository_id, pull_request_number, head_sha, base_sha, observed_description_digest, projection_digest, projection_json, observed_at) VALUES (?, ?, ?, ?, ?, ?, '{}', ?)",
    )
    .run(
      repository.id,
      pullRequestNumber,
      sha,
      baseSha,
      identity.observedDescriptionDigest,
      identity.projectionDigest,
      new Date().toISOString(),
    );
  if (!queued) throw new Error("expected an exact-head automatic job");
  return queued;
}
function queueAutomaticClaim(
  database: ParangDatabase,
  repositories: Repositories,
  pullRequestNumber: number,
  sha: string,
) {
  const queued = queueAutomaticJob(database, repositories, pullRequestNumber, sha);
  const claimed = repositories.claimNextReviewJob();
  if (!claimed?.claimToken) throw new Error("expected an exact-head automatic claim");
  return { queued, claimed };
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
  return {
    body,
    action: repositories.materializePublicationIntentV2({
      ...publicationIdentity,
      body,
      publisherUserId: "12345",
      publisherLogin: "parang-reviewer",
      publisherHost: "github.com",
    }),
  };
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
    .query("UPDATE action_reservations SET state = 'RESERVED' WHERE id = ? AND publication_target IS NULL")
    .run(publication.actionId);
  database.sqlite
    .query(
      "UPDATE action_reservations SET state = 'POST_FENCED', publication_target = ?, publication_protocol = 'github_review_v1', post_fenced_at = ? WHERE id = ? AND publication_target IS NULL",
    )
    .run(target, timestamp, publication.actionId);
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

test("a historical CI deferral is presented from fresh exact-head CI without re-enqueueing", () => {
  const observations = [
    { status: "PASSED", running: false },
    { status: "FAILED", running: false },
    { status: "PENDING", running: false },
    { status: "FAILED", running: true },
  ] as const;
  for (const [index, observation] of observations.entries()) {
    const { database, repositories } = fixture();
    try {
      const sha = head(String(index + 1));
      const { queued, claimed } = queueAutomaticClaim(database, repositories, 600 + index, sha);
      const retryNotBefore = "2999-01-01T00:00:00.000Z";
      expect(
        repositories.deferReviewJob(queued.id, claimed.claimToken!, completion("ci_running"), retryNotBefore),
      ).toBeTrue();

      repositories.recordCiSnapshot(
        repository.id,
        600 + index,
        sha,
        observation.status,
        undefined,
        observation.running,
        undefined,
        { reviewConfigId, policyDigest: "f".repeat(64) },
      );
      const card = cards(repositories).find((candidate) => candidate.pullRequestNumber === 600 + index);
      expect(card).toMatchObject({
        kind: "QUEUED",
        gate: { kind: "CI_RUNNING", retryNotBefore },
        jobId: queued.id,
        retryNotBefore,
        ciObservation: {
          status: observation.status,
          running: observation.running,
          requirePassedCi: true,
          policyCurrent: true,
        },
      });
      expect(repositories.dashboardStatus().jobs.filter((job) => job.id === queued.id)).toHaveLength(1);
    } finally {
      database.close();
    }
  }
});

test("deferred automatic publication recency follows the first newly authorized exact-head CI observation", async () => {
  const { database, repositories } = fixture();
  try {
    const pullRequestNumber = 627;
    const sha = head("7");
    const wrongHead = head("8");
    const policyDigest = gjcReviewPolicyDigest();
    const policy = { ...repository, requiredCiChecks: ["Required check"], policyDigest };
    const currentReviewConfigId = policyReviewConfigId(policy);
    repositories.upsertRepository({ ...policy, reviewConfigId: currentReviewConfigId });
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber,
      headSha: sha,
      source: "poll",
    });

    const description = createDescriptionObservationV1({ title: "Automatic request", body: "Current description." });
    repositories.insertOrGetReviewDescriptionSnapshot({
      repositoryId: repository.id,
      pullRequestNumber,
      headSha: sha,
      baseSha,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      projection: description.projection,
    });
    const checks = [{ name: "Required check", state: "SUCCESS", bucket: "pass" }] as const;
    const authorizationFingerprint = ciAuthorizationFingerprint(policy, sha, baseSha, checks);
    const historicalSnapshot = repositories.recordCiSnapshot(
      repository.id,
      pullRequestNumber,
      sha,
      "PASSED",
      undefined,
      false,
      authorizationFingerprint,
      {},
    );
    const reviewIdentity = {
      baseSha,
      reviewConfigId: currentReviewConfigId,
      policyDigest,
      ciFingerprint: authorizationFingerprint,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
    };
    const queued = repositories.enqueueReviewForPassedHead(
      repository.id,
      pullRequestNumber,
      sha,
      reviewIdentity,
      historicalSnapshot,
      false,
      0,
      "assignment",
    );
    if (!queued) throw new Error("expected an automatic assignment job");
    const claimed = repositories.claimNextReviewJob();
    if (!claimed?.claimToken || !claimed.evidenceEpoch || !claimed.ciFingerprint)
      throw new Error("expected an exact automatic claim");
    expect(claimed.ciFingerprint).toBe(authorizationFingerprint);

    const publication = {
      channel: "ci_failure" as const,
      repositoryId: repository.id,
      pullRequestNumber,
      headSha: sha,
      baseSha,
      verdict: "APPROVED" as const,
      evidenceEpoch: claimed.evidenceEpoch,
      ...(claimed.requestEpoch === undefined ? {} : { requestEpoch: claimed.requestEpoch }),
      ciFingerprint: claimed.ciFingerprint,
      reviewConfigId: currentReviewConfigId,
      policyDigest,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      descriptionSnapshotKey: makeDescriptionSnapshotKey({
        repositoryId: repository.id,
        pullRequestNumber,
        headSha: sha,
        baseSha,
        observedDescriptionDigest: description.observedDescriptionDigest,
      }),
    } satisfies PublicationIntentV2Identity;
    const intent = materialize(repositories, publication, "deferred automatic publication");
    const reservation = repositories.reservePublicationIntentV2(intent.action.intentId, intent.action.actionId, {
      jobId: queued.id,
      jobEpoch: claimed.evidenceEpoch,
      jobClaimToken: claimed.claimToken,
    });
    if (!reservation) throw new Error("expected exact automatic publication reservation");
    const retryNotBefore = "2999-01-01T00:00:00.000Z";
    expect(
      repositories.deferPublicationReservationV2(
        intent.action.intentId,
        intent.action.actionId,
        reservation.claimToken,
        retryNotBefore,
        "deferred while CI was running",
      ),
    ).toBeTrue();
    expect(
      repositories.deferReviewJob(queued.id, claimed.claimToken, completion("ci_running"), retryNotBefore),
    ).toBeTrue();

    const selectedCard = () => cards(repositories).filter((card) => card.pullRequestNumber === pullRequestNumber);
    const historicalCard = selectedCard();
    expect(historicalCard).toHaveLength(1);
    if (!historicalCard[0]) throw new Error("expected historical publication card");
    expect(historicalCard[0]).toMatchObject({
      kind: "QUEUED",
      jobId: queued.id,
      publicationState: "DEFERRED",
      retryNotBefore,
      ciObservation: { status: "PASSED", running: false, requirePassedCi: true, policyCurrent: false },
    });
    const beforeAuthorization = historicalCard[0].updatedAt;

    await Bun.sleep(5);
    const freshSnapshot = repositories.recordCiSnapshot(
      repository.id,
      pullRequestNumber,
      sha,
      "PASSED",
      undefined,
      false,
      authorizationFingerprint,
      { reviewConfigId: currentReviewConfigId, policyDigest },
    );
    const firstChange = database.sqlite
      .query<{ observed_at: string }, [string]>("SELECT observed_at FROM ci_snapshots WHERE id = ?")
      .get(freshSnapshot);
    if (!firstChange) throw new Error("expected the first current-policy CI observation");
    const readyCard = selectedCard();
    expect(readyCard).toHaveLength(1);
    expect(readyCard[0]).toMatchObject({
      kind: "QUEUED",
      jobId: queued.id,
      publicationState: "DEFERRED",
      retryNotBefore,
      ciObservation: { status: "PASSED", running: false, requirePassedCi: true, policyCurrent: true },
      updatedAt: firstChange.observed_at,
    });
    // The dashboard maps the unknown-provenance observation to the gray
    // requested chip and the current exact-head pass to Ready.
    expect(readyCard[0]?.updatedAt).not.toBe(beforeAuthorization);

    await Bun.sleep(5);
    repositories.recordCiSnapshot(
      repository.id,
      pullRequestNumber,
      sha,
      "PASSED",
      undefined,
      false,
      authorizationFingerprint,
      { reviewConfigId: currentReviewConfigId, policyDigest },
    );
    expect(selectedCard()).toEqual(readyCard);

    await Bun.sleep(5);
    const wrongHeadFingerprint = ciAuthorizationFingerprint(policy, wrongHead, baseSha, checks);
    repositories.recordCiSnapshot(
      repository.id,
      pullRequestNumber,
      wrongHead,
      "PASSED",
      undefined,
      false,
      wrongHeadFingerprint,
      { reviewConfigId: currentReviewConfigId, policyDigest },
    );
    const wrongHeadCard = selectedCard();
    expect(wrongHeadCard).toHaveLength(1);
    const requestTime = database.sqlite
      .query<{ changed_at: string }, [string, number]>(
        "SELECT MAX(COALESCE(requested_at, ''), COALESCE(observed_at, '')) AS changed_at FROM review_requests WHERE repository_id = ? AND pull_request_number = ?",
      )
      .get(repository.id, pullRequestNumber);
    if (!requestTime) throw new Error("expected active request time");
    expect(wrongHeadCard[0]).toMatchObject({
      kind: "REQUESTED_AWAITING_CI",
      ciRunning: false,
      updatedAt: requestTime.changed_at,
    });
    expect(wrongHeadCard[0]).not.toHaveProperty("ciObservation");
    expect(database.sqlite.query("SELECT state, completion_code FROM review_jobs WHERE id = ?").get(queued.id)).toEqual(
      {
        state: "QUEUED",
        completion_code: "ci_running",
      },
    );
  } finally {
    database.close();
  }
});

test("fresh queued CI overrides historical-free gates, while optional and manual reviews retain admission", () => {
  const { database, repositories } = fixture();
  try {
    const sha = head("c");
    const queued = queueAutomaticJob(database, repositories, 610, sha);
    repositories.recordCiSnapshot(repository.id, 610, sha, "FAILED", undefined, false, undefined, {
      reviewConfigId,
      policyDigest: "f".repeat(64),
    });
    expect(cards(repositories).find((card) => card.pullRequestNumber === 610)).toMatchObject({
      kind: "QUEUED",
      jobId: queued.id,
      gate: { kind: "NONE" },
      ciObservation: { status: "FAILED", running: false, requirePassedCi: true, policyCurrent: true },
    });

    repositories.upsertRepository({ ...repository, requirePassedCi: false, policyDigest: "f".repeat(64) });
    const optionalSha = head("d");
    const optionalJob = queueAutomaticJob(database, repositories, 611, optionalSha, false);
    repositories.recordCiSnapshot(repository.id, 611, optionalSha, "CANCELLED", undefined, false, undefined, {
      reviewConfigId,
      policyDigest: "f".repeat(64),
    });
    expect(cards(repositories).find((card) => card.pullRequestNumber === 611)).toMatchObject({
      kind: "QUEUED",
      jobId: optionalJob.id,
      ciObservation: { status: "CANCELLED", running: false, requirePassedCi: false, policyCurrent: true },
    });

    repositories.upsertRepository({ ...repository, requirePassedCi: true, policyDigest: "f".repeat(64) });
    const manualSha = head("e");
    const snapshotId = repositories.recordCiSnapshot(repository.id, 612, manualSha, "PASSED");
    const manualJob = repositories.enqueueReviewForPassedHead(
      repository.id,
      612,
      manualSha,
      { ...identity, policyDigest: "f".repeat(64) },
      snapshotId,
      true,
      0,
      "manual",
    );
    expect(manualJob).not.toBeNull();
    repositories.recordCiSnapshot(repository.id, 612, manualSha, "PENDING", undefined, true);
    expect(cards(repositories).find((card) => card.pullRequestNumber === 612)).toMatchObject({
      kind: "QUEUED",
      gate: { kind: "NONE" },
      ciBypass: true,
    });
    expect(cards(repositories).find((card) => card.pullRequestNumber === 612)).not.toHaveProperty("ciObservation");
  } finally {
    database.close();
  }
});

test("manual queued readiness requires current policy identity and re-admission", () => {
  for (const [index, hasFreshSnapshot] of [false, true].entries()) {
    const { database, repositories } = fixture();
    try {
      const pullRequestNumber = 614 + index;
      const sha = head(index === 0 ? "6" : "7");
      const originalDigest = "f".repeat(64);
      const currentDigest = "1".repeat(64);
      repositories.upsertRepository({ ...repository, policyDigest: originalDigest });
      repositories.setDashboardConcurrencyTarget(0);
      const originalSnapshot = repositories.recordCiSnapshot(
        repository.id,
        pullRequestNumber,
        sha,
        "PASSED",
        undefined,
        false,
        undefined,
        { reviewConfigId, policyDigest: originalDigest },
      );
      const queued = repositories.enqueueReviewForPassedHead(
        repository.id,
        pullRequestNumber,
        sha,
        { ...identity, policyDigest: originalDigest },
        originalSnapshot,
        true,
        0,
        "manual",
      );
      if (!queued) throw new Error("expected an initially current manual queue");
      expect(
        database.sqlite
          .query<{ count: number }, [string, number]>(
            "SELECT COUNT(*) AS count FROM review_requests WHERE repository_id = ? AND pull_request_number = ?",
          )
          .get(repository.id, pullRequestNumber)?.count,
      ).toBe(0);
      expect(cards(repositories).find((card) => card.pullRequestNumber === pullRequestNumber)).toMatchObject({
        kind: "QUEUED",
        jobId: queued.id,
        ciBypass: true,
      });
      expect(repositories.claimNextReviewJob()).toBeNull();

      repositories.upsertRepository({ ...repository, policyDigest: currentDigest });
      repositories.setDashboardConcurrencyTarget(1);
      let currentSnapshot: string | undefined;
      if (hasFreshSnapshot)
        currentSnapshot = repositories.recordCiSnapshot(
          repository.id,
          pullRequestNumber,
          sha,
          "PASSED",
          undefined,
          false,
          undefined,
          { reviewConfigId, policyDigest: currentDigest },
        );

      const expectStaleAuthority = () => {
        const card = cards(repositories).find((candidate) => candidate.pullRequestNumber === pullRequestNumber);
        expect(card).toMatchObject({ kind: "QUEUED", jobId: queued.id, gate: { kind: "NONE" } });
        expect(card).not.toHaveProperty("ciBypass");
        expect(card).not.toHaveProperty("ciObservation");
        expect(repositories.claimNextReviewJob()).toBeNull();
      };
      expectStaleAuthority();

      currentSnapshot ??= repositories.recordCiSnapshot(
        repository.id,
        pullRequestNumber,
        sha,
        "PASSED",
        undefined,
        false,
        undefined,
        { reviewConfigId, policyDigest: currentDigest },
      );
      // A current-policy pass alone does not refresh the queued job's authority.
      expectStaleAuthority();

      const readmitted = repositories.enqueueReviewForPassedHead(
        repository.id,
        pullRequestNumber,
        sha,
        { ...identity, policyDigest: currentDigest },
        currentSnapshot,
        true,
        0,
        "manual",
      );
      expect(readmitted?.id).toBe(queued.id);
      expect(cards(repositories).find((card) => card.pullRequestNumber === pullRequestNumber)).toMatchObject({
        kind: "QUEUED",
        jobId: queued.id,
        ciBypass: true,
      });
      expect(repositories.claimNextReviewJob()?.id).toBe(queued.id);
    } finally {
      database.close();
    }
  }
});

test("deferred automatic publication CI cards use the current observation for the associated exact-head job", () => {
  const { database, repositories } = fixture();
  try {
    const pullRequestNumber = 613;
    const sha = head("f");
    const { queued, claimed } = queueAutomaticClaim(database, repositories, pullRequestNumber, sha);
    if (!claimed.evidenceEpoch || !claimed.requestEpoch || !claimed.ciFingerprint)
      throw new Error("expected exact current publication identities");
    const publication = {
      ...publicationIdentity(pullRequestNumber, sha, "6"),
      evidenceEpoch: claimed.evidenceEpoch,
      requestEpoch: claimed.requestEpoch,
      ciFingerprint: claimed.ciFingerprint,
      descriptionSnapshotKey: makeDescriptionSnapshotKey({
        repositoryId: repository.id,
        pullRequestNumber,
        headSha: sha,
        baseSha,
        observedDescriptionDigest: identity.observedDescriptionDigest,
      }),
    };
    const intent = materialize(repositories, publication, "deferred exact-head publication");
    const reservation = repositories.reservePublicationIntentV2(intent.action.intentId, intent.action.actionId, {
      jobId: queued.id,
      jobEpoch: claimed.evidenceEpoch,
      jobClaimToken: claimed.claimToken!,
    });
    if (!reservation) throw new Error("expected current publication reservation");
    const retryNotBefore = "2999-01-01T00:00:00.000Z";
    expect(
      repositories.deferPublicationReservationV2(
        intent.action.intentId,
        intent.action.actionId,
        reservation.claimToken,
        retryNotBefore,
        "deferred while CI was running",
      ),
    ).toBeTrue();
    expect(
      repositories.deferReviewJob(queued.id, claimed.claimToken!, completion("ci_running"), retryNotBefore),
    ).toBeTrue();

    repositories.recordCiSnapshot(repository.id, pullRequestNumber, sha, "PASSED", undefined, false, undefined, {
      reviewConfigId,
      policyDigest: "f".repeat(64),
    });
    expect(cards(repositories).find((card) => card.pullRequestNumber === pullRequestNumber)).toMatchObject({
      kind: "QUEUED",
      gate: { kind: "CI_RUNNING", retryNotBefore },
      publicationState: "DEFERRED",
      retryNotBefore,
      ciObservation: { status: "PASSED", running: false, requirePassedCi: true, policyCurrent: true },
    });

    repositories.recordCiSnapshot(repository.id, pullRequestNumber, head("a"), "FAILED");
    database.sqlite
      .query("UPDATE review_requests SET cleared_at = ? WHERE repository_id = ? AND pull_request_number = ?")
      .run(new Date().toISOString(), repository.id, pullRequestNumber);
    const historicalPublicationCard = cards(repositories).find((card) => card.pullRequestNumber === pullRequestNumber);
    expect(historicalPublicationCard).toMatchObject({
      kind: "QUEUED",
      gate: { kind: "CI_RUNNING" },
      publicationState: "DEFERRED",
    });
    expect(historicalPublicationCard).not.toHaveProperty("ciObservation");
  } finally {
    database.close();
  }
});

test("deferred automatic publication cannot borrow a same-ID manual replacement epoch", async () => {
  const { database, repositories } = fixture();
  try {
    const pullRequestNumber = 629;
    const sha = head("9");
    const policyDigest = gjcReviewPolicyDigest();
    const policy = { ...repository, requiredCiChecks: ["Required check"], policyDigest };
    const currentReviewConfigId = policyReviewConfigId(policy);
    repositories.upsertRepository({ ...policy, reviewConfigId: currentReviewConfigId });
    repositories.upsertReviewRequest({ repositoryId: repository.id, pullRequestNumber, headSha: sha, source: "poll" });
    const description = createDescriptionObservationV1({ title: "Automatic request", body: "Current description." });
    repositories.insertOrGetReviewDescriptionSnapshot({
      repositoryId: repository.id,
      pullRequestNumber,
      headSha: sha,
      baseSha,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      projection: description.projection,
    });
    const checks = [{ name: "Required check", state: "SUCCESS", bucket: "pass" }] as const;
    const authorizationFingerprint = ciAuthorizationFingerprint(policy, sha, baseSha, checks);
    const snapshotId = repositories.recordCiSnapshot(
      repository.id,
      pullRequestNumber,
      sha,
      "PASSED",
      undefined,
      false,
      authorizationFingerprint,
      {},
    );
    const reviewIdentity = {
      baseSha,
      reviewConfigId: currentReviewConfigId,
      policyDigest,
      ciFingerprint: authorizationFingerprint,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
    };
    const queued = repositories.enqueueReviewForPassedHead(
      repository.id,
      pullRequestNumber,
      sha,
      reviewIdentity,
      snapshotId,
      false,
      0,
      "assignment",
    );
    const claimed = repositories.claimNextReviewJob();
    if (!queued || !claimed?.claimToken || !claimed.evidenceEpoch || !claimed.ciFingerprint)
      throw new Error("expected an exact automatic claim");
    const publication = {
      channel: "ci_failure" as const,
      repositoryId: repository.id,
      pullRequestNumber,
      headSha: sha,
      baseSha,
      verdict: "APPROVED" as const,
      evidenceEpoch: claimed.evidenceEpoch,
      ...(claimed.requestEpoch === undefined ? {} : { requestEpoch: claimed.requestEpoch }),
      ciFingerprint: claimed.ciFingerprint,
      reviewConfigId: currentReviewConfigId,
      policyDigest,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      descriptionSnapshotKey: makeDescriptionSnapshotKey({
        repositoryId: repository.id,
        pullRequestNumber,
        headSha: sha,
        baseSha,
        observedDescriptionDigest: description.observedDescriptionDigest,
      }),
    } satisfies PublicationIntentV2Identity;
    const intent = materialize(repositories, publication, "retained automatic publication");
    const reservation = repositories.reservePublicationIntentV2(intent.action.intentId, intent.action.actionId, {
      jobId: queued.id,
      jobEpoch: claimed.evidenceEpoch,
      jobClaimToken: claimed.claimToken,
    });
    if (!reservation) throw new Error("expected exact automatic publication reservation");
    const publicationDeadline = "2999-01-01T00:00:00.000Z";
    expect(
      repositories.deferPublicationReservationV2(
        intent.action.intentId,
        intent.action.actionId,
        reservation.claimToken,
        publicationDeadline,
        "deferred while CI was running",
      ),
    ).toBeTrue();
    expect(
      repositories.deferReviewJob(queued.id, claimed.claimToken, completion("ci_running"), publicationDeadline),
    ).toBeTrue();
    repositories.clearReviewRequest(repository.id, pullRequestNumber, "review_request_removed", sha);
    const runningSnapshot = repositories.recordCiSnapshot(
      repository.id,
      pullRequestNumber,
      sha,
      "PENDING",
      undefined,
      true,
      undefined,
      { reviewConfigId: currentReviewConfigId, policyDigest },
    );
    await Bun.sleep(5);
    const replacement = repositories.enqueueReviewForPassedHead(
      repository.id,
      pullRequestNumber,
      sha,
      { ...reviewIdentity, requestEpoch: new Date(Date.now() + 1).toISOString() },
      runningSnapshot,
      true,
      50,
      "manual",
    );
    expect(replacement?.id).toBe(queued.id);
    expect(replacement?.evidenceEpoch).not.toBe(claimed.evidenceEpoch);
    const replacementClaim = repositories.claimNextReviewJob();
    if (!replacement || !replacementClaim?.claimToken || !replacementClaim.evidenceEpoch)
      throw new Error("expected the replacement manual claim");
    expect(replacementClaim.id).toBe(queued.id);
    expect(replacementClaim.evidenceEpoch).not.toBe(claimed.evidenceEpoch);
    const replacementDeadline = "2999-02-01T00:00:00.000Z";
    expect(
      repositories.deferReviewJob(
        replacement.id,
        replacementClaim.claimToken,
        completion("ci_running"),
        replacementDeadline,
      ),
    ).toBeTrue();
    const retainedCard = () => cards(repositories).filter((card) => card.pullRequestNumber === pullRequestNumber);
    const beforeSettled = retainedCard();
    expect(beforeSettled).toHaveLength(1);
    await Bun.sleep(5);
    repositories.recordCiSnapshot(repository.id, pullRequestNumber, sha, "FAILED", undefined, false, undefined, {
      reviewConfigId: currentReviewConfigId,
      policyDigest,
    });
    const projected = retainedCard();
    expect(projected).toHaveLength(1);
    expect(projected[0]).toMatchObject({
      kind: "PUBLICATION_RETRYING",
      lane: "In progress",
      tag: "PUBLICATION RETRY",
      publicationState: "DEFERRED",
      evidenceEpoch: claimed.evidenceEpoch,
      retryNotBefore: publicationDeadline,
      cancellable: false,
    });
    for (const field of [
      "ciObservation",
      "ciBypass",
      "cancellation",
      "jobId",
      "priority",
      "retryable",
      "requestedAt",
      "gate",
    ])
      expect(projected[0]).not.toHaveProperty(field);
    expect(projected[0]?.updatedAt).toBe(beforeSettled[0]?.updatedAt);
    expect(projected[0]?.updatedAt).not.toBe(replacementClaim.requestedAt);
  } finally {
    database.close();
  }
});

test("manual deferred publication follows settled exact-head CI recency without imposing required-CI policy", async () => {
  const { database, repositories } = fixture();
  try {
    repositories.upsertRepository({ ...repository, requirePassedCi: true, policyDigest: "f".repeat(64) });
    const pullRequestNumber = 614;
    const sha = head("7");
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber,
      headSha: sha,
      source: "poll",
      requestedAt: new Date().toISOString(),
    });
    const snapshotId = repositories.recordCiSnapshot(repository.id, pullRequestNumber, sha, "PENDING", undefined, true);
    database.sqlite
      .query(
        "INSERT INTO review_description_snapshots (repository_id, pull_request_number, head_sha, base_sha, observed_description_digest, projection_digest, projection_json, observed_at) VALUES (?, ?, ?, ?, ?, ?, '{}', ?)",
      )
      .run(
        repository.id,
        pullRequestNumber,
        sha,
        baseSha,
        identity.observedDescriptionDigest,
        identity.projectionDigest,
        new Date().toISOString(),
      );
    const queued = repositories.enqueueReviewForPassedHead(
      repository.id,
      pullRequestNumber,
      sha,
      { ...identity, policyDigest: "f".repeat(64) },
      snapshotId,
      true,
      0,
      "manual",
    );
    const claimed = repositories.claimNextReviewJob();
    if (!queued || !claimed?.claimToken || !claimed.evidenceEpoch || !claimed.ciFingerprint)
      throw new Error("expected an exact current manual claim");
    const publication = {
      ...publicationIdentity(pullRequestNumber, sha, "7"),
      evidenceEpoch: claimed.evidenceEpoch,
      ...(claimed.requestEpoch === undefined ? {} : { requestEpoch: claimed.requestEpoch }),
      ciFingerprint: claimed.ciFingerprint,
      descriptionSnapshotKey: makeDescriptionSnapshotKey({
        repositoryId: repository.id,
        pullRequestNumber,
        headSha: sha,
        baseSha,
        observedDescriptionDigest: identity.observedDescriptionDigest,
      }),
    };
    const intent = materialize(repositories, publication, "manual deferred publication");
    const reservation = repositories.reservePublicationIntentV2(intent.action.intentId, intent.action.actionId, {
      jobId: queued.id,
      jobEpoch: claimed.evidenceEpoch,
      jobClaimToken: claimed.claimToken,
    });
    if (!reservation) throw new Error("expected exact manual publication reservation");
    const retryNotBefore = "2999-01-01T00:00:00.000Z";
    expect(
      repositories.deferPublicationReservationV2(
        intent.action.intentId,
        intent.action.actionId,
        reservation.claimToken,
        retryNotBefore,
        "deferred while CI was running",
      ),
    ).toBeTrue();
    expect(
      repositories.deferReviewJob(queued.id, claimed.claimToken, completion("ci_running"), retryNotBefore),
    ).toBeTrue();
    repositories.recordCiSnapshot(repository.id, pullRequestNumber, sha, "PENDING", undefined, true);

    const runningCard = cards(repositories).find((card) => card.pullRequestNumber === pullRequestNumber);
    expect(runningCard).toMatchObject({
      kind: "QUEUED",
      gate: { kind: "CI_RUNNING", retryNotBefore },
      publicationState: "DEFERRED",
      ciObservation: { status: "PENDING", running: true, requirePassedCi: false, policyCurrent: true },
    });
    repositories.clearReviewRequest(repository.id, pullRequestNumber, "review_request_removed");
    await Bun.sleep(5);
    const settledSnapshot = repositories.recordCiSnapshot(
      repository.id,
      pullRequestNumber,
      sha,
      "PASSED",
      undefined,
      false,
    );
    const settledAt = database.sqlite
      .query<{ observed_at: string }, [string]>("SELECT observed_at FROM ci_snapshots WHERE id = ?")
      .get(settledSnapshot);
    if (!settledAt) throw new Error("expected settled CI observation");
    const settledCard = cards(repositories).find((card) => card.pullRequestNumber === pullRequestNumber);
    expect(settledCard).toMatchObject({
      kind: "QUEUED",
      publicationState: "DEFERRED",
      ciObservation: { status: "PASSED", running: false, requirePassedCi: false, policyCurrent: true },
      updatedAt: settledAt.observed_at,
    });
    expect(settledCard?.updatedAt).not.toBe(runningCard?.updatedAt);

    for (const status of ["FAILED", "CANCELLED"] as const) {
      repositories.recordCiSnapshot(repository.id, pullRequestNumber, sha, status);
      expect(cards(repositories).find((card) => card.pullRequestNumber === pullRequestNumber)).toMatchObject({
        kind: "QUEUED",
        publicationState: "DEFERRED",
        ciObservation: { status, running: false, requirePassedCi: false },
      });
    }

    const currentDigest = "1".repeat(64);
    expect(repositories.reconcileRepositoryPolicy(repository.id, reviewConfigId, true, currentDigest)).toBeTrue();
    for (const running of [true, false]) {
      repositories.recordCiSnapshot(repository.id, pullRequestNumber, sha, "PASSED", undefined, running, undefined, {
        reviewConfigId,
        policyDigest: currentDigest,
      });
      expect(cards(repositories).find((card) => card.pullRequestNumber === pullRequestNumber)).toMatchObject({
        kind: "QUEUED",
        publicationState: "DEFERRED",
        ciObservation: { status: "PASSED", running, requirePassedCi: true, policyCurrent: false },
      });
    }
    database.sqlite
      .query("UPDATE review_jobs SET retry_not_before = ? WHERE id = ?")
      .run("2000-01-01T00:00:00.000Z", queued.id);
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally {
    database.close();
  }
});

test("ownerless pending automatic publications retain only fresh exact-head CI and current-policy evidence", () => {
  const cases: readonly {
    readonly name: string;
    readonly status?: "PASSED" | "FAILED" | "CANCELLED" | "PENDING";
    readonly running?: boolean;
    readonly reviewConfigId?: string;
    readonly policyDigest?: string;
    readonly wrongHead?: boolean;
    readonly nearbyManual?: boolean;
    readonly expected?: {
      readonly status: "PASSED" | "FAILED" | "CANCELLED" | "PENDING";
      readonly running: boolean;
      readonly requirePassedCi: boolean;
      readonly policyCurrent: boolean;
    };
  }[] = [
    {
      name: "running CI",
      status: "PENDING",
      running: true,
      expected: { status: "PENDING", running: true, requirePassedCi: true, policyCurrent: true },
    },
    {
      name: "required failed CI",
      status: "FAILED",
      running: false,
      expected: { status: "FAILED", running: false, requirePassedCi: true, policyCurrent: true },
    },
    {
      name: "stale-policy passed CI",
      status: "PASSED",
      running: false,
      reviewConfigId: "1".repeat(64),
      policyDigest: "2".repeat(64),
      expected: { status: "PASSED", running: false, requirePassedCi: true, policyCurrent: false },
    },
    { name: "missing CI" },
    {
      name: "ownerless action does not inherit a nearby manual bypass",
      status: "FAILED",
      running: false,
      nearbyManual: true,
      expected: { status: "FAILED", running: false, requirePassedCi: true, policyCurrent: true },
    },
    { name: "latest CI is for another head", status: "PASSED", wrongHead: true },
    {
      name: "fresh passed CI",
      status: "PASSED",
      running: false,
      expected: { status: "PASSED", running: false, requirePassedCi: true, policyCurrent: true },
    },
  ] as const;

  for (const [index, scenario] of cases.entries()) {
    const { database, repositories } = fixture();
    try {
      const pullRequestNumber = 614 + index;
      const sha = head(String(index + 1));
      const claimed =
        scenario.name === "missing CI"
          ? undefined
          : queueAutomaticClaim(database, repositories, pullRequestNumber, sha).claimed;
      if (claimed && (!claimed.evidenceEpoch || !claimed.requestEpoch || !claimed.ciFingerprint))
        throw new Error("expected exact automatic claim identity");
      const publication = {
        ...publicationIdentity(pullRequestNumber, sha, String(index + 1)),
        ...(claimed === undefined
          ? {}
          : {
              evidenceEpoch: claimed.evidenceEpoch!,
              requestEpoch: claimed.requestEpoch!,
              ciFingerprint: claimed.ciFingerprint!,
            }),
        descriptionSnapshotKey: makeDescriptionSnapshotKey({
          repositoryId: repository.id,
          pullRequestNumber,
          headSha: sha,
          baseSha,
          observedDescriptionDigest: identity.observedDescriptionDigest,
        }),
      };
      const intent = materialize(repositories, publication, `ownerless automatic publication ${pullRequestNumber}`);
      expect(
        database.sqlite
          .query<{ owner_job_id: string | null; owner_job_epoch: string | null }, [string]>(
            "SELECT owner_job_id, owner_job_epoch FROM action_reservations WHERE id = ?",
          )
          .get(intent.action.actionId),
      ).toEqual({ owner_job_id: null, owner_job_epoch: null });

      if (claimed) repositories.cancelReviewJobById(claimed.id, "fixture_ownerless_publication");
      repositories.clearReviewRequest(repository.id, pullRequestNumber, "review_request_removed", sha);
      expect(repositories.listOpenReviewRequests(repository.id)).toEqual([]);
      if (scenario.name !== "missing CI") {
        if (scenario.status === undefined) throw new Error("expected a CI status");
        if (scenario.nearbyManual) {
          const manualSnapshotId = repositories.recordCiSnapshot(
            repository.id,
            pullRequestNumber,
            sha,
            "PASSED",
            undefined,
            false,
            undefined,
            { reviewConfigId, policyDigest: "f".repeat(64) },
          );
          const nearbyManual = repositories.enqueueReviewForPassedHead(
            repository.id,
            pullRequestNumber,
            sha,
            { ...identity, policyDigest: "f".repeat(64) },
            manualSnapshotId,
            true,
            0,
            "manual",
          );
          if (!nearbyManual) throw new Error("expected a nearby manual queue");
        }
        repositories.recordCiSnapshot(
          repository.id,
          pullRequestNumber,
          scenario.wrongHead ? head("f") : sha,
          scenario.status,
          undefined,
          scenario.running ?? false,
          undefined,
          {
            reviewConfigId: scenario.reviewConfigId ?? reviewConfigId,
            policyDigest: scenario.policyDigest ?? "f".repeat(64),
          },
        );
      }

      const projected = cards(repositories).filter((candidate) => candidate.pullRequestNumber === pullRequestNumber);
      expect(projected).toHaveLength(1);
      const card = projected[0];
      expect(card).toMatchObject({
        kind: "QUEUED",
        lane: "Queued",
        gate: { kind: "NONE" },
        publicationState: "PENDING",
        headSha: sha,
      });
      expect(card).not.toHaveProperty("ciBypass");
      if (scenario.expected) expect(card).toMatchObject({ ciObservation: scenario.expected });
      else expect(card).not.toHaveProperty("ciObservation");
    } finally {
      database.close();
    }
  }
});

test("pending publication changes follow exact-head CI boundaries without polling churn", async () => {
  const { database, repositories } = fixture();
  try {
    const pullRequestNumber = 626;
    const sha = head("9");
    const { claimed } = queueAutomaticClaim(database, repositories, pullRequestNumber, sha);
    if (!claimed.evidenceEpoch || !claimed.requestEpoch || !claimed.ciFingerprint)
      throw new Error("expected exact automatic identity");
    materialize(
      repositories,
      {
        ...publicationIdentity(pullRequestNumber, sha, "9"),
        evidenceEpoch: claimed.evidenceEpoch,
        requestEpoch: claimed.requestEpoch,
        ciFingerprint: claimed.ciFingerprint,
      },
      "pending publication timestamps",
    );
    repositories.cancelReviewJobById(claimed.id, "fixture_ownerless_publication");
    repositories.clearReviewRequest(repository.id, pullRequestNumber, "review_request_removed", sha);
    const initial = cards(repositories).find((card) => card.pullRequestNumber === pullRequestNumber);
    await Bun.sleep(5);
    const snapshotId = repositories.recordCiSnapshot(
      repository.id,
      pullRequestNumber,
      sha,
      "FAILED",
      undefined,
      false,
      undefined,
      {
        reviewConfigId,
        policyDigest: "f".repeat(64),
      },
    );
    const observation = database.sqlite
      .query<{ observed_at: string }, [string]>("SELECT observed_at FROM ci_snapshots WHERE id = ?")
      .get(snapshotId);
    if (!observation) throw new Error("expected changed CI observation");
    const changed = cards(repositories).find((card) => card.pullRequestNumber === pullRequestNumber);
    expect(changed?.updatedAt).toBe(observation.observed_at);
    expect(changed?.updatedAt).not.toBe(initial?.updatedAt);
    await Bun.sleep(5);
    repositories.recordCiSnapshot(repository.id, pullRequestNumber, sha, "FAILED", undefined, false, undefined, {
      reviewConfigId,
      policyDigest: "f".repeat(64),
    });
    expect(cards(repositories).find((card) => card.pullRequestNumber === pullRequestNumber)?.updatedAt).toBe(
      changed?.updatedAt,
    );
    await Bun.sleep(5);
    repositories.recordCiSnapshot(repository.id, pullRequestNumber, head("a"), "PASSED", undefined, false, undefined, {
      reviewConfigId,
      policyDigest: "f".repeat(64),
    });
    const wrongHead = cards(repositories).find((card) => card.pullRequestNumber === pullRequestNumber);
    expect(wrongHead).not.toHaveProperty("ciObservation");
    expect(wrongHead?.updatedAt).toBe(initial?.updatedAt);
  } finally {
    database.close();
  }
});

test("only an exact owner binding retains pending manual CI bypass apart from deferred CI wait", async () => {
  const { database, repositories } = fixture();
  try {
    repositories.upsertRepository({ ...repository, requirePassedCi: true, policyDigest: "f".repeat(64) });
    const pullRequestNumber = 624;
    const sha = head("8");
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber,
      headSha: sha,
      source: "poll",
    });
    const snapshotId = repositories.recordCiSnapshot(
      repository.id,
      pullRequestNumber,
      sha,
      "PASSED",
      undefined,
      false,
      undefined,
      {
        reviewConfigId,
        policyDigest: "f".repeat(64),
      },
    );
    database.sqlite
      .query(
        "INSERT INTO review_description_snapshots (repository_id, pull_request_number, head_sha, base_sha, observed_description_digest, projection_digest, projection_json, observed_at) VALUES (?, ?, ?, ?, ?, ?, '{}', ?)",
      )
      .run(
        repository.id,
        pullRequestNumber,
        sha,
        baseSha,
        identity.observedDescriptionDigest,
        identity.projectionDigest,
        new Date().toISOString(),
      );
    const queued = repositories.enqueueReviewForPassedHead(
      repository.id,
      pullRequestNumber,
      sha,
      { ...identity, policyDigest: "f".repeat(64) },
      snapshotId,
      true,
      0,
      "manual",
    );
    const claimed = repositories.claimNextReviewJob();
    if (!queued || !claimed?.claimToken || !claimed.evidenceEpoch || !claimed.ciFingerprint)
      throw new Error("expected an exact manual claim");
    const publication = {
      ...publicationIdentity(pullRequestNumber, sha, "8"),
      evidenceEpoch: claimed.evidenceEpoch,
      ...(claimed.requestEpoch === undefined ? {} : { requestEpoch: claimed.requestEpoch }),
      ciFingerprint: claimed.ciFingerprint,
      descriptionSnapshotKey: makeDescriptionSnapshotKey({
        repositoryId: repository.id,
        pullRequestNumber,
        headSha: sha,
        baseSha,
        observedDescriptionDigest: identity.observedDescriptionDigest,
      }),
    };
    const intent = materialize(repositories, publication, "pending manual publication");
    const reservation = repositories.reservePublicationIntentV2(intent.action.intentId, intent.action.actionId, {
      jobId: queued.id,
      jobEpoch: claimed.evidenceEpoch,
      jobClaimToken: claimed.claimToken,
    });
    if (!reservation) throw new Error("expected exact manual publication ownership");
    expect(
      database.sqlite
        .query<{ owner_job_id: string | null; owner_job_epoch: string | null }, [string]>(
          "SELECT owner_job_id, owner_job_epoch FROM action_reservations WHERE id = ?",
        )
        .get(intent.action.actionId),
    ).toEqual({ owner_job_id: queued.id, owner_job_epoch: claimed.evidenceEpoch });
    repositories.recordCiSnapshot(repository.id, pullRequestNumber, sha, "PENDING", undefined, true, undefined, {
      reviewConfigId,
      policyDigest: "f".repeat(64),
    });
    const retryNotBefore = "2999-01-01T00:00:00.000Z";
    expect(
      repositories.deferReviewJob(queued.id, claimed.claimToken, completion("ci_running"), retryNotBefore),
    ).toBeTrue();
    repositories.clearReviewRequest(repository.id, pullRequestNumber, "review_request_removed", sha);

    const card = cards(repositories).find((candidate) => candidate.pullRequestNumber === pullRequestNumber);
    expect(card).toMatchObject({
      kind: "QUEUED",
      gate: { kind: "NONE" },
      publicationState: "PENDING",
      ciBypass: true,
    });
    expect(card).not.toHaveProperty("ciObservation");

    await Bun.sleep(5);
    repositories.recordCiSnapshot(repository.id, pullRequestNumber, sha, "FAILED", undefined, false, undefined, {
      reviewConfigId,
      policyDigest: "f".repeat(64),
    });
    expect(cards(repositories).find((candidate) => candidate.pullRequestNumber === pullRequestNumber)?.updatedAt).toBe(
      card?.updatedAt,
    );

    const replacement = repositories.enqueueReviewForPassedHead(
      repository.id,
      pullRequestNumber,
      sha,
      {
        ...identity,
        policyDigest: "f".repeat(64),
        requestEpoch: new Date(Date.now() + 1).toISOString(),
      },
      undefined,
      true,
      0,
      "manual",
    );
    expect(replacement?.id).toBe(queued.id);
    expect(replacement?.evidenceEpoch).not.toBe(claimed.evidenceEpoch);
    const mismatched = cards(repositories).find((candidate) => candidate.pullRequestNumber === pullRequestNumber);
    expect(mismatched).toMatchObject({
      kind: "QUEUED",
      publicationState: "PENDING",
      ciObservation: { status: "FAILED", running: false, requirePassedCi: true, policyCurrent: true },
    });
    expect(mismatched).not.toHaveProperty("ciBypass");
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

test("CI discovery changes do not hide an owned Running card before cancellation", () => {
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
    expect(card).toMatchObject({ kind: "RUNNING", lane: "In progress", tag: "IN PROGRESS", jobId: claimed!.id });
    expect(repositories.dashboardStatus().concurrency.active).toBe(1);
    expect(repositories.cancelDashboardJob(claimed!.id, "cancelled_by_dashboard").outcome).toBe("cancelled");
    expect(cards(repositories).find((candidate) => candidate.pullRequestNumber === 8)?.kind).not.toBe("RUNNING");
    expect(repositories.dashboardStatus().concurrency.active).toBe(0);
  } finally {
    database.close();
  }
});

test("a changed exact CI fingerprint does not hide an owned Running card", () => {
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
      kind: "RUNNING",
      lane: "In progress",
      tag: "IN PROGRESS",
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

test("a same-head manual rereview remains In progress over rediscovered completion and dismissal", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("9");
    const snapshotId = repositories.recordCiSnapshot(repository.id, 90, sha, "PASSED");
    const queued = repositories.enqueueReviewForPassedHead(
      repository.id,
      90,
      sha,
      identity,
      snapshotId,
      true,
      0,
      "manual",
    );
    const claimed = repositories.claimNextReviewJob();
    if (!queued || !claimed?.claimToken) throw new Error("expected a live manual rereview");

    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 90,
      headSha: sha,
      status: "RESOLVED",
      reviewState: "APPROVED",
      submittedAt: "2026-08-30T00:00:00.000Z",
    });
    expect(repositories.dismissCompletedCard(repository.id, 90, sha)).toBe("dismissed");

    const status = repositories.dashboardStatus();
    expect(status.cards.filter((card) => card.pullRequestNumber === 90)).toMatchObject([
      { kind: "RUNNING", lane: "In progress", tag: "IN PROGRESS", jobId: claimed.id, headSha: sha },
    ]);
    expect(status.completedReviews.some((review) => review.pullRequestNumber === 90)).toBeFalse();
    expect(status.concurrency.active).toBe(1);
  } finally {
    database.close();
  }
});

test("a same-head assignment rerequest remains In progress while refreshed identity is unavailable", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("a");
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 91,
      headSha: sha,
      source: "poll",
      requestedAt: "2026-08-30T00:01:00.000Z",
    });
    repositories.recordCiSnapshot(repository.id, 91, sha, "PASSED");
    const queued = repositories.recordCiAndEnqueue(repository.id, 91, sha, "PASSED", undefined, identity);
    const claimed = repositories.claimNextReviewJob();
    if (!queued || !claimed?.claimToken) throw new Error("expected a live assignment rerequest");

    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 91,
      headSha: sha,
      status: "RESOLVED",
      reviewState: "CHANGES_REQUESTED",
      submittedAt: "2026-08-29T00:00:00.000Z",
    });

    expect(repositories.dashboardStatus().cards.filter((card) => card.pullRequestNumber === 91)).toMatchObject([
      { kind: "RUNNING", lane: "In progress", tag: "IN PROGRESS", jobId: claimed.id, headSha: sha },
    ]);
  } finally {
    database.close();
  }
});

test("a valid manual queue remains visible over an older exact-head completion", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("b");
    const snapshotId = repositories.recordCiSnapshot(repository.id, 92, sha, "PASSED");
    const queued = repositories.enqueueReviewForPassedHead(
      repository.id,
      92,
      sha,
      identity,
      snapshotId,
      true,
      0,
      "manual",
    );
    if (!queued) throw new Error("expected a queued manual rereview");

    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 92,
      headSha: sha,
      status: "RESOLVED",
      reviewState: "APPROVED",
      submittedAt: "2026-08-30T00:00:00.000Z",
    });

    expect(repositories.dashboardStatus().cards.filter((card) => card.pullRequestNumber === 92)).toMatchObject([
      { kind: "QUEUED", lane: "Queued", tag: "QUEUED", jobId: queued.id, headSha: sha },
    ]);
  } finally {
    database.close();
  }
});

test("an old-head live claim remains visible when a newer head completion is observed", () => {
  const { database, repositories } = fixture(false);
  try {
    const oldHead = head("c");
    const newHead = head("d");
    const snapshotId = repositories.recordCiSnapshot(repository.id, 93, oldHead, "PASSED");
    const queued = repositories.enqueueReviewForPassedHead(
      repository.id,
      93,
      oldHead,
      identity,
      snapshotId,
      true,
      0,
      "manual",
    );
    const claimed = repositories.claimNextReviewJob();
    if (!queued || !claimed?.claimToken) throw new Error("expected a live old-head review");

    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 93,
      headSha: newHead,
      status: "RESOLVED",
      reviewState: "APPROVED",
      submittedAt: "2026-08-30T00:00:00.000Z",
    });

    expect(repositories.dashboardStatus().cards.filter((card) => card.pullRequestNumber === 93)).toMatchObject([
      { kind: "RUNNING", lane: "In progress", jobId: claimed.id, headSha: oldHead },
    ]);
  } finally {
    database.close();
  }
});

test("terminal cancellation resumes inactive projection after a live claim settles", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("e");
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 94,
      headSha: sha,
      source: "poll",
      requestedAt: "2026-08-30T00:00:00.000Z",
    });
    const queued = repositories.recordCiAndEnqueue(repository.id, 94, sha, "PASSED", undefined, identity);
    const claimed = repositories.claimNextReviewJob();
    if (!queued || !claimed?.claimToken) throw new Error("expected a live review");
    database.sqlite
      .query(
        "INSERT INTO review_description_snapshots (repository_id, pull_request_number, head_sha, base_sha, observed_description_digest, projection_digest, projection_json, observed_at) VALUES (?, ?, ?, ?, ?, ?, '{}', ?)",
      )
      .run(
        repository.id,
        94,
        sha,
        baseSha,
        identity.observedDescriptionDigest,
        identity.projectionDigest,
        new Date().toISOString(),
      );
    expect(repositories.cancelDashboardJob(claimed.id, "cancelled_by_dashboard").outcome).toBe("cancelled");

    expect(repositories.dashboardStatus().cards.filter((card) => card.pullRequestNumber === 94)).toMatchObject([
      { kind: "INACTIVE", lane: "Inactive", tag: "STOPPED", jobId: claimed.id, headSha: sha },
    ]);
    expect(repositories.dashboardStatus().concurrency.active).toBe(0);
  } finally {
    database.close();
  }
});

// Was: the stop held every head of the PR. Now it holds the stopped head; a new head is admitted as usual.
test("an operator stop holds the stopped head across CI, policy rows, and completion evidence; a new head is admitted", () => {
  const { database, repositories } = fixture(false);
  try {
    const stoppedHead = head("a");
    const newHead = head("c");
    const queued = repositories.recordCiAndEnqueue(repository.id, 101, stoppedHead, "PASSED", undefined, identity);
    const claimed = repositories.claimNextReviewJob();
    if (!queued || !claimed?.claimToken) throw new Error("expected a claimed review");
    expect(repositories.cancelDashboardJob(claimed.id, "cancelled_by_dashboard").outcome).toBe("cancelled");

    // CI rediscovery of the stopped head admits nothing.
    expect(repositories.recordCiAndEnqueue(repository.id, 101, stoppedHead, "PASSED", undefined, identity)).toBeNull();
    // A policy reseed can leave a replacement row for the stopped head in older
    // databases; claim admission closes it rather than letting it bypass the stop.
    database.sqlite
      .query(
        "INSERT INTO review_jobs (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, requested_at) VALUES (?, ?, ?, ?, ?, ?, 'QUEUED', ?)",
      )
      .run("policy-reseed-101", repository.id, 101, stoppedHead, baseSha, "d".repeat(64), new Date().toISOString());
    expect(repositories.claimNextReviewJob()).toBeNull();
    expect(
      database.sqlite
        .query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?")
        .get("policy-reseed-101"),
    ).toEqual({ state: "CANCELLED" });
    // Completion evidence of the stopped head does not settle it either.
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 101,
      headSha: stoppedHead,
      status: "RESOLVED",
      reviewState: "APPROVED",
      submittedAt: "2026-09-04T00:00:00.000Z",
    });
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 101)).toMatchObject([
      { kind: "INACTIVE", lane: "Inactive", tag: "STOPPED", retryable: true },
    ]);
    expect(
      database.sqlite.query<{ state: string }, [string]>("SELECT state FROM review_jobs WHERE id = ?").get(claimed.id),
    ).toEqual({ state: "CANCELLED" });

    // A push with the review request open: the new head is admitted and claimed, and its card replaces the stop.
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 101,
      headSha: newHead,
      source: "poll",
    });
    const admitted = repositories.recordCiAndEnqueue(repository.id, 101, newHead, "PASSED", undefined, identity);
    expect(admitted).toMatchObject({ headSha: newHead, state: "QUEUED" });
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 101)).toMatchObject([
      { lane: "Queued", headSha: newHead },
    ]);
    expect(repositories.claimNextReviewJob()).toMatchObject({ id: admitted!.id, headSha: newHead });
    expect(repositories.getOperatorStoppedReview(claimed.id)).toBeDefined();
  } finally {
    database.close();
  }
});

test("a rollout-requeued stopped job remains unclaimable until its captured stop is retried", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("d");
    const queued = repositories.recordCiAndEnqueue(repository.id, 102, sha, "PASSED", undefined, identity);
    const claimed = repositories.claimNextReviewJob();
    if (!queued || !claimed?.claimToken) throw new Error("expected a claimed review");
    expect(repositories.cancelDashboardJob(claimed.id, "cancelled_by_chat").outcome).toBe("cancelled");
    database.sqlite.query("DELETE FROM audit_log WHERE event_type = 'review.operator_stopped'").run();
    database.sqlite
      .query(
        "UPDATE review_jobs SET state = 'QUEUED', finished_at = NULL, error = NULL, completion_code = NULL WHERE id = ?",
      )
      .run(claimed.id);

    database.sqlite
      .query(
        "INSERT INTO review_jobs (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, requested_at) VALUES (?, ?, ?, ?, ?, ?, 'FAILED', ?)",
      )
      .run("newer-unrelated-history", repository.id, 102, head("f"), baseSha, reviewConfigId, new Date().toISOString());
    const stopped = repositories.getOperatorStoppedReview(claimed.id);
    expect(stopped).toMatchObject({ jobId: claimed.id, repositoryId: repository.id, pullRequestNumber: 102 });
    expect(stopped?.stopToken).toBeTruthy();
    expect(repositories.claimNextReviewJob()).toBeNull();
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 102)).toMatchObject([
      { kind: "INACTIVE", tag: "STOPPED", retryable: true },
    ]);
  } finally {
    database.close();
  }
});

test("failed explicit stop admission rolls back release and nested evidence writes", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("e");
    const queued = repositories.recordCiAndEnqueue(repository.id, 103, sha, "PASSED", undefined, identity);
    const claimed = repositories.claimNextReviewJob();
    if (!queued || !claimed?.claimToken) throw new Error("expected a claimed review");
    repositories.cancelDashboardJob(claimed.id, "cancelled_by_dashboard");
    const stopped = repositories.getOperatorStoppedReview(claimed.id);
    if (!stopped) throw new Error("expected an operator stop");
    const snapshotsBefore = database.sqlite
      .query<{ count: number }, [string, number]>(
        "SELECT COUNT(*) AS count FROM ci_snapshots WHERE repository_id = ? AND pull_request_number = ?",
      )
      .get(repository.id, 103)?.count;
    expect(
      repositories.retryOperatorReview(claimed.id, stopped.stopToken, sha, () => {
        repositories.recordCiSnapshot(repository.id, 103, sha, "PASSED");
        return null;
      }),
    ).toBe("blocked_stale");
    expect(repositories.getOperatorStoppedReview(claimed.id)?.stopToken).toBe(stopped.stopToken);
    expect(
      database.sqlite
        .query<{ count: number }, [string, number]>(
          "SELECT COUNT(*) AS count FROM ci_snapshots WHERE repository_id = ? AND pull_request_number = ?",
        )
        .get(repository.id, 103)?.count,
    ).toBe(snapshotsBefore);
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally {
    database.close();
  }
});

test("a retry from another head's card of the pull request releases the stop and admits the current head", () => {
  const { database, repositories } = fixture(false);
  try {
    const stoppedHead = head("7");
    const queued = repositories.recordCiAndEnqueue(repository.id, 105, stoppedHead, "PASSED", undefined, identity);
    const claimed = repositories.claimNextReviewJob();
    if (!queued || !claimed?.claimToken) throw new Error("expected a claimed review");
    expect(repositories.cancelDashboardJob(claimed.id, "cancelled_by_dashboard").outcome).toBe("cancelled");
    // A newer failed review of another head of the same pull request; GitHub's head is the stopped one again.
    database.sqlite
      .query(
        "INSERT INTO review_jobs (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, requested_at) VALUES (?, ?, ?, ?, ?, ?, 'FAILED', ?)",
      )
      .run("other-head-105", repository.id, 105, head("8"), baseSha, reviewConfigId, new Date().toISOString());
    repositories.recordCiSnapshot(repository.id, 105, stoppedHead, "PASSED");
    const disposition = repositories.operatorRetryDisposition("other-head-105");
    expect(disposition).toMatchObject({ outcome: "retryable" });
    expect(
      repositories.retryOperatorReview(
        "other-head-105",
        disposition.outcome === "retryable" ? disposition.stopToken : undefined,
        stoppedHead,
        () =>
          repositories.enqueueReviewForPassedHead(
            repository.id,
            105,
            stoppedHead,
            // A manual request carries its own fresh request epoch.
            { ...identity, requestEpoch: new Date(Date.now() + 1_000).toISOString() },
            undefined,
            true,
            0,
            "manual",
          ),
      ),
    ).toBe("requeued");
    expect(repositories.getOperatorStoppedReview(claimed.id)).toBeUndefined();
    expect(repositories.claimNextReviewJob()).toMatchObject({ id: claimed.id, headSha: stoppedHead });
  } finally {
    database.close();
  }
});

test("retry acknowledges every older same-PR stop without consuming a later stop", () => {
  const { database, repositories } = fixture(false);
  try {
    const firstHead = head("1");
    const secondHead = head("2");
    const first = repositories.recordCiAndEnqueue(repository.id, 104, firstHead, "PASSED", undefined, identity);
    const firstClaim = repositories.claimNextReviewJob();
    if (!first || !firstClaim) throw new Error("expected the first review claim");
    expect(repositories.cancelDashboardJob(first.id, "cancelled_by_dashboard").outcome).toBe("cancelled");

    const secondId = "same-pr-second-stop";
    database.sqlite
      .query(
        "INSERT INTO review_jobs (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, requested_at) VALUES (?, ?, ?, ?, ?, ?, 'QUEUED', ?)",
      )
      .run(secondId, repository.id, 104, secondHead, baseSha, reviewConfigId, new Date().toISOString());
    repositories.recordCiSnapshot(repository.id, 104, secondHead, "PASSED");
    expect(repositories.cancelDashboardJob(secondId, "cancelled_by_dashboard").outcome).toBe("cancelled");
    // Existing deployments only retained job/run cancellation evidence.
    database.sqlite.query("DELETE FROM audit_log WHERE event_type = 'review.operator_stopped'").run();
    const latest = repositories.getOperatorStoppedReview(secondId);
    if (!latest) throw new Error("expected the latest same-PR stop");

    expect(
      repositories.retryOperatorReview(secondId, latest.stopToken, secondHead, () =>
        repositories.enqueueReviewForPassedHead(repository.id, 104, secondHead, identity, undefined, true, 0, "manual"),
      ),
    ).toBe("requeued");
    expect(repositories.getOperatorStoppedReview(first.id)).toBeUndefined();
    expect(repositories.getOperatorStoppedReview(secondId)).toBeUndefined();

    const secondClaim = repositories.claimNextReviewJob();
    if (!secondClaim) throw new Error("expected the retried second review claim");
    expect(repositories.cancelDashboardJob(secondId, "cancelled_by_chat").outcome).toBe("cancelled");
    const later = repositories.getOperatorStoppedReview(secondId);
    expect(later).toMatchObject({ jobId: secondId, pullRequestNumber: 104 });
    expect(later?.stopToken).not.toBe(latest.stopToken);
    expect(repositories.claimNextReviewJob()).toBeNull();
  } finally {
    database.close();
  }
});

for (const staleReason of ["closed", "merged"] as const) {
  test(`a live claim remains visible over a terminal ${staleReason} observation until it settles`, () => {
    const { database, repositories } = fixture(false);
    try {
      const sha = head(staleReason === "closed" ? "1" : "2");
      const snapshotId = repositories.recordCiSnapshot(repository.id, 96, sha, "PASSED");
      const queued = repositories.enqueueReviewForPassedHead(
        repository.id,
        96,
        sha,
        identity,
        snapshotId,
        true,
        0,
        "manual",
      );
      const claimed = repositories.claimNextReviewJob();
      if (!queued || !claimed?.claimToken) throw new Error("expected a live review");

      repositories.recordCompletedReviewSnapshot({
        repositoryId: repository.id,
        pullRequestNumber: 96,
        headSha: sha,
        status: "STALE",
        staleReason,
      });
      expect(repositories.dashboardStatus().cards.filter((card) => card.pullRequestNumber === 96)).toMatchObject([
        { kind: "RUNNING", lane: "In progress", jobId: claimed.id, headSha: sha },
      ]);

      expect(repositories.cancelDashboardJob(claimed.id, "cancelled_by_dashboard").outcome).toBe("cancelled");
      expect(repositories.dashboardStatus().cards.filter((card) => card.pullRequestNumber === 96)).toEqual([]);
      expect(repositories.dashboardStatus().concurrency.active).toBe(0);
    } finally {
      database.close();
    }
  });
}

test("a stopped card remains actionable until a merged completion is projected", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("5");
    const snapshotId = repositories.recordCiSnapshot(repository.id, 99, sha, "PASSED");
    const queued = repositories.enqueueReviewForPassedHead(
      repository.id,
      99,
      sha,
      identity,
      snapshotId,
      true,
      0,
      "manual",
    );
    const claimed = repositories.claimNextReviewJob();
    if (!queued || !claimed?.claimToken) throw new Error("expected a live review");

    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 99,
      headSha: sha,
      status: "MERGED",
      reviewState: "CHANGES_REQUESTED",
      submittedAt: "2026-08-30T00:00:00.000Z",
    });
    expect(repositories.dashboardStatus().cards.filter((card) => card.pullRequestNumber === 99)).toMatchObject([
      { kind: "RUNNING", lane: "In progress", jobId: claimed.id, headSha: sha },
    ]);

    expect(repositories.cancelDashboardJob(claimed.id, "cancelled_by_dashboard").outcome).toBe("cancelled");
    expect(repositories.dashboardStatus().cards.filter((card) => card.pullRequestNumber === 99)).toMatchObject([
      { kind: "INACTIVE", lane: "Inactive", tag: "STOPPED", headSha: sha, retryable: true },
    ]);
  } finally {
    database.close();
  }
});

test("expired or mismatched running ownership is not projected as an active review", () => {
  const { database, repositories } = fixture(false);
  try {
    const expiredSha = head("3");
    const expiredSnapshot = repositories.recordCiSnapshot(repository.id, 97, expiredSha, "PASSED");
    const expired = repositories.enqueueReviewForPassedHead(
      repository.id,
      97,
      expiredSha,
      identity,
      expiredSnapshot,
      true,
      0,
      "manual",
    );
    const expiredClaim = repositories.claimNextReviewJob();
    if (!expired || !expiredClaim?.claimToken) throw new Error("expected an expired running review");
    database.sqlite
      .query("UPDATE review_jobs SET lease_expires_at = '2000-01-01T00:00:00.000Z' WHERE id = ?")
      .run(expiredClaim.id);

    const mismatchedSha = head("4");
    const mismatchedSnapshot = repositories.recordCiSnapshot(repository.id, 98, mismatchedSha, "PASSED");
    const mismatched = repositories.enqueueReviewForPassedHead(
      repository.id,
      98,
      mismatchedSha,
      identity,
      mismatchedSnapshot,
      true,
      0,
      "manual",
    );
    const mismatchedClaim = repositories.claimNextReviewJob();
    if (!mismatched || !mismatchedClaim?.claimToken) throw new Error("expected a mismatched running review");
    database.sqlite
      .query("UPDATE review_jobs SET claim_token = 'orphaned-claim-token' WHERE id = ?")
      .run(mismatchedClaim.id);

    const status = repositories.dashboardStatus();
    expect(status.cards.filter((card) => card.pullRequestNumber === 97)).toMatchObject([
      { kind: "QUEUED", lane: "Queued", jobId: expiredClaim.id },
    ]);
    expect(status.cards.filter((card) => card.pullRequestNumber === 98)).toMatchObject([
      { kind: "QUEUED", lane: "Queued", jobId: mismatchedClaim.id },
    ]);
    expect(status.cards.some((card) => card.kind === "RUNNING")).toBeFalse();
    expect(status.concurrency.active).toBe(0);
  } finally {
    database.close();
  }
});

test("older live claims are retained ahead of a bounded terminal-history suffix", () => {
  const { database, repositories } = fixture(false);
  try {
    const liveHead = head("f");
    const snapshotId = repositories.recordCiSnapshot(repository.id, 95, liveHead, "PASSED");
    const queued = repositories.enqueueReviewForPassedHead(
      repository.id,
      95,
      liveHead,
      identity,
      snapshotId,
      true,
      0,
      "manual",
    );
    const claimed = repositories.claimNextReviewJob();
    if (!queued || !claimed?.claimToken) throw new Error("expected a live review");

    for (let pullRequestNumber = 100; pullRequestNumber < 1_105; pullRequestNumber += 1) {
      const historicalHead = pullRequestNumber.toString(16).padStart(40, "0");
      database.sqlite
        .query(
          "INSERT INTO review_jobs (id, repository_id, pull_request_number, head_sha, base_sha, review_config_id, state, requested_at, finished_at, completion_code) VALUES (?, ?, ?, ?, ?, ?, 'COMPLETED', ?, ?, 'remote_review_verified')",
        )
        .run(
          `history-${pullRequestNumber}`,
          repository.id,
          pullRequestNumber,
          historicalHead,
          baseSha,
          reviewConfigId,
          "2026-08-30T00:00:00.000Z",
          "2026-08-30T00:00:00.000Z",
        );
    }

    expect(repositories.dashboardStatus().cards.filter((card) => card.pullRequestNumber === 95)).toMatchObject([
      { kind: "RUNNING", lane: "In progress", jobId: claimed.id, headSha: liveHead },
    ]);
    expect(repositories.dashboardStatus().concurrency.active).toBe(1);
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

test("a live running row consumes durable claim capacity after CI changes until completion", () => {
  const { database, repositories } = fixture(false);
  try {
    repositories.setDashboardConcurrencyTarget(1);
    const first = repositories.recordCiAndEnqueue(repository.id, 85, head("5"), "PASSED", undefined, identity);
    const claimed = repositories.claimNextReviewJob();
    if (!first || !claimed?.claimToken || claimed.id !== first.id) throw new Error("expected first live claim");
    repositories.recordCiSnapshot(repository.id, 85, head("5"), "FAILED");

    const second = repositories.recordCiAndEnqueue(repository.id, 86, head("6"), "PASSED", undefined, identity);
    expect(repositories.hasLiveReviewClaim(claimed.id, claimed.claimToken)).toBeTrue();
    expect(repositories.claimNextReviewJob()).toBeNull();
    repositories.completeReviewJob(claimed.id, claimed.claimToken, "APPROVED", {});
    expect(repositories.hasLiveReviewClaim(claimed.id, claimed.claimToken)).toBeFalse();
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
    repositories.recordCiSnapshot(repository.id, 14, sha, "FAILED", undefined, false, undefined, { reviewConfigId });
    const projected = cards(repositories).filter((card) => card.pullRequestNumber === 14);
    expect(projected).toHaveLength(1);
    expect(projected[0]).toMatchObject({ kind: "CI_BLOCKED", tag: "CI BLOCKED", ciStatus: "FAILED" });
  } finally {
    database.close();
  }
});

test("no active request retains live execution and local completion while hiding unrelated terminal jobs", async () => {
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
      { pullRequestNumber: 24, kind: "INACTIVE", tag: "STOPPED", retryable: true },
      { pullRequestNumber: 22, kind: "RUNNING", lane: "In progress", jobId: running!.id },
      { pullRequestNumber: 25, kind: "COMPLETED", tag: "APPROVED", completionSource: "LOCAL_PROVISIONAL" },
    ]);
    expect(noActive).toContainEqual(
      expect.objectContaining({ pullRequestNumber: 24, kind: "INACTIVE", tag: "STOPPED", retryable: true }),
    );
    expect(repositories.dashboardStatus().concurrency.active).toBe(1);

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
        repositoryId: repository.id,
        pullRequestNumber: 40,
        headSha: currentHead,
        status: "STALE",
        staleReason: "stale_head",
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

function failManualReview(repositories: Repositories, number: number, sha: string, code = "runtime_failure") {
  const snapshot = repositories.recordCiSnapshot(repository.id, number, sha, "PASSED");
  const job = repositories.enqueueReviewForPassedHead(
    repository.id,
    number,
    sha,
    identity,
    snapshot,
    true,
    0,
    "manual",
  );
  if (!job) throw new Error("expected manual job");
  const claimed = repositories.claimNextReviewJob();
  if (!claimed?.claimToken) throw new Error("expected manual claim");
  repositories.failReviewJob(
    claimed.id,
    claimed.claimToken,
    "private execution diagnostic",
    {
      phase: "controller",
      code,
    },
    { kind: "runtime_failure", code, retry: "none", phase: "controller", detail: { phase: "controller", code } },
  );
  return claimed;
}

test.each([
  "runtime_failure",
  "gjc_no_review_submitted",
])("manual %s without an assignment request remains Inactive", (code) => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("e");
    const failed = failManualReview(repositories, 55, sha, code);
    expect(
      database.sqlite
        .query("SELECT COUNT(*) AS count FROM review_requests WHERE repository_id = ? AND pull_request_number = ?")
        .get(repository.id, 55),
    ).toEqual({ count: 0 });
    const projected = cards(repositories).filter((card) => card.pullRequestNumber === 55);
    expect(projected).toHaveLength(1);
    expect(projected[0]).toMatchObject({
      kind: "INACTIVE",
      lane: "Inactive",
      tag: "FAILED",
      jobId: failed.id,
      headSha: sha,
      reason: code,
    });
  } finally {
    database.close();
  }
});

test("a manual retry and subsequent completion supersede the previous failure", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("e");
    failManualReview(repositories, 55, sha);
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 55)).toMatchObject([{ kind: "INACTIVE" }]);
    const snapshot = repositories.recordCiSnapshot(repository.id, 55, sha, "PASSED");
    const retried = repositories.enqueueReviewForPassedHead(
      repository.id,
      55,
      sha,
      { ...identity, requestEpoch: new Date().toISOString() },
      snapshot,
      true,
      0,
      "manual",
    );
    if (!retried) throw new Error("expected manual retry");
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 55)).toMatchObject([{ kind: "QUEUED" }]);
    const claim = repositories.claimNextReviewJob();
    if (!claim?.claimToken) throw new Error("expected retry claim");
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 55)).toMatchObject([{ kind: "RUNNING" }]);
    repositories.completeReviewJob(claim.id, claim.claimToken, "APPROVED", { publicationBody: "manual review" });
    const projected = cards(repositories).filter((card) => card.pullRequestNumber === 55);
    expect(projected).toHaveLength(1);
    expect(projected[0]).toMatchObject({ kind: "COMPLETED" });
  } finally {
    database.close();
  }
});

test.each([
  "COMMENTED",
  "APPROVED",
] as const)("verified %s review takes precedence over a manual failure", (reviewState) => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("e");
    failManualReview(repositories, 55, sha);
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 55,
      headSha: sha,
      status: "RESOLVED",
      reviewState,
      submittedAt: new Date().toISOString(),
      ...(reviewState === "COMMENTED" ? { verifiedCommentReview: true } : {}),
    });
    const projected = cards(repositories).filter((card) => card.pullRequestNumber === 55);
    expect(projected).toHaveLength(1);
    expect(projected[0]).toMatchObject({ kind: "COMPLETED", reviewState, completionSource: "REMOTE_VERIFIED" });
  } finally {
    database.close();
  }
});

test.each([
  "new_head",
  "closed",
  "merged",
  "merged_with_fix",
  "dismissed",
  "new_request",
  "stale_head",
  "merged_without_fix",
] as const)("manual failure respects %s disposition", (disposition) => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("e");
    failManualReview(repositories, 55, sha);
    if (disposition === "merged_without_fix") {
      repositories.recordCompletedReviewSnapshot({
        repositoryId: repository.id,
        pullRequestNumber: 55,
        headSha: sha,
        status: "MERGED",
        reviewState: "CHANGES_REQUESTED",
        submittedAt: new Date().toISOString(),
      });
      expect(cards(repositories).filter((card) => card.pullRequestNumber === 55)).toMatchObject([
        { kind: "COMPLETED", tag: "MERGED WITHOUT FIX" },
      ]);
    } else {
      repositories.recordCompletedReviewSnapshot({
        repositoryId: repository.id,
        pullRequestNumber: 55,
        headSha: disposition === "new_head" || disposition === "stale_head" ? head("f") : sha,
        status: "STALE",
        staleReason: disposition === "new_head" ? "not_resolved" : disposition,
      });
      expect(cards(repositories).filter((card) => card.pullRequestNumber === 55)).toEqual([]);
    }
  } finally {
    database.close();
  }
});

test.each([
  "PASSED",
  "FAILED",
  "PENDING",
] as const)("newer %s CI head suppresses the old manual failure before review polling catches up", (status) => {
  const { database, repositories } = fixture(false);
  try {
    const previousHead = head("d");
    const currentHead = head("e");
    const failed = failManualReview(repositories, 55, previousHead);
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 55,
      headSha: previousHead,
      status: "STALE",
      staleReason: "stale_head",
    });
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 55)).toMatchObject([
      { kind: "INACTIVE", jobId: failed.id },
    ]);
    repositories.recordCiSnapshot(repository.id, 55, currentHead, status, undefined, status === "PENDING");
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 55)).toEqual([]);
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 55,
      headSha: currentHead,
      status: "STALE",
      staleReason: "stale_head",
    });
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 55)).toEqual([]);
  } finally {
    database.close();
  }
});

test("manual failure waits for head evidence to agree when completed-review polling lags CI", () => {
  const { database, repositories } = fixture(false);
  try {
    const currentHead = head("e");
    const failed = failManualReview(repositories, 55, currentHead);
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 55,
      headSha: head("d"),
      status: "STALE",
      staleReason: "stale_head",
    });
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 55)).toEqual([]);
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 55,
      headSha: currentHead,
      status: "STALE",
      staleReason: "stale_head",
    });
    const projected = cards(repositories).filter((card) => card.pullRequestNumber === 55);
    expect(projected).toHaveLength(1);
    expect(projected[0]).toMatchObject({ kind: "INACTIVE", jobId: failed.id, headSha: currentHead });
  } finally {
    database.close();
  }
});

test.each([
  "APPROVED",
  "COMMENTED",
] as const)("late stale-head discovery of an older %s review retains the current-head manual failure", (reviewState) => {
  const { database, repositories } = fixture(false);
  try {
    const olderHead = head("d");
    const currentHead = head("e");
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 55,
      headSha: olderHead,
      status: "RESOLVED",
      reviewState,
      submittedAt: "2000-01-01T00:00:00.000Z",
      ...(reviewState === "COMMENTED" ? { verifiedCommentReview: true } : {}),
    });
    const failed = failManualReview(repositories, 55, currentHead);
    const observedAt = new Date(Date.now() + 1_000).toISOString();
    expect(Date.parse(observedAt)).toBeGreaterThan(Date.parse(failed.requestedAt));
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 55,
      headSha: currentHead,
      status: "STALE",
      staleReason: "stale_head",
      observedAt,
    });
    expect(
      database.sqlite
        .query("SELECT COUNT(*) AS count FROM review_requests WHERE repository_id = ? AND pull_request_number = ?")
        .get(repository.id, 55),
    ).toEqual({ count: 0 });
    const projected = cards(repositories).filter((card) => card.pullRequestNumber === 55);
    expect(projected).toHaveLength(1);
    expect(projected[0]).toMatchObject({ kind: "INACTIVE", tag: "FAILED", headSha: currentHead, jobId: failed.id });
    expect(repositories.dashboardStatus().completedReviews.filter((review) => review.pullRequestNumber === 55)).toEqual(
      [],
    );
  } finally {
    database.close();
  }
});

test.each([
  "new_request",
  "stale_head",
] as const)("a newer manual failure survives older %s invalidation", (staleReason) => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("e");
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 55,
      headSha: sha,
      status: "STALE",
      staleReason,
      observedAt: "2000-01-01T00:00:00.000Z",
    });
    const failed = failManualReview(repositories, 55, sha);
    const projected = cards(repositories).filter((card) => card.pullRequestNumber === 55);
    expect(projected).toHaveLength(1);
    expect(projected[0]).toMatchObject({ kind: "INACTIVE", tag: "FAILED", jobId: failed.id });
  } finally {
    database.close();
  }
});

test("dismissing merged-without-fix evidence does not resurrect the old manual failure", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("e");
    failManualReview(repositories, 55, sha);
    repositories.recordCompletedReviewSnapshot({
      repositoryId: repository.id,
      pullRequestNumber: 55,
      headSha: sha,
      status: "MERGED",
      reviewState: "CHANGES_REQUESTED",
      submittedAt: new Date().toISOString(),
    });
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 55)).toMatchObject([
      { tag: "MERGED WITHOUT FIX" },
    ]);
    expect(repositories.dismissMergedCompletedReview(repository.id, 55, sha)).toBe("dismissed");
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 55)).toEqual([]);
    expect(cards(repositories).filter((card) => card.pullRequestNumber === 55)).toEqual([]);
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
    // The operator's Retry is offered for every failed review, whatever its code.
    expect(failed[0]).toMatchObject({ retryable: true });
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

test("manual card change times follow enqueue, exact attempts, deferral and failure, never heartbeat or retry deadlines", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("a");
    const snapshotId = repositories.recordCiSnapshot(repository.id, 401, sha, "PASSED");
    const queued = repositories.enqueueReviewForPassedHead(
      repository.id,
      401,
      sha,
      identity,
      snapshotId,
      true,
      0,
      "manual",
    );
    if (!queued) throw new Error("expected manual queue");
    const requestedAt = "2026-08-22T00:01:00.000Z";
    const startedAt = "2026-08-22T00:02:00.000Z";
    const deferredAt = "2026-08-22T00:03:00.000Z";
    const restartedAt = "2026-08-22T00:04:00.000Z";
    const failedAt = "2026-08-22T00:05:00.000Z";
    const retryNotBefore = "2999-01-01T00:00:00.000Z";
    database.sqlite.query("UPDATE review_jobs SET requested_at = ? WHERE id = ?").run(requestedAt, queued.id);
    expect(cards(repositories)).toMatchObject([{ kind: "QUEUED", updatedAt: requestedAt }]);

    const first = repositories.claimNextReviewJob();
    if (!first?.claimToken) throw new Error("expected first claim");
    database.sqlite.query("UPDATE review_jobs SET started_at = ? WHERE id = ?").run(startedAt, first.id);
    database.sqlite.query("UPDATE review_runs SET started_at = ? WHERE id = ?").run(startedAt, first.claimToken);
    expect(cards(repositories)).toMatchObject([{ kind: "RUNNING", updatedAt: startedAt }]);
    expect(repositories.heartbeatReviewJob(first.id, first.claimToken)).toBe("renewed");
    expect(cards(repositories)).toMatchObject([{ kind: "RUNNING", updatedAt: startedAt }]);

    expect(
      repositories.deferReviewJob(first.id, first.claimToken, completion("ci_running"), retryNotBefore),
    ).toBeTrue();
    database.sqlite.query("UPDATE review_runs SET finished_at = ? WHERE id = ?").run(deferredAt, first.claimToken);
    expect(cards(repositories)).toMatchObject([{ kind: "QUEUED", updatedAt: deferredAt, retryNotBefore }]);
    expect(cards(repositories)).toMatchObject([{ updatedAt: deferredAt }]);

    database.sqlite.query("UPDATE review_jobs SET retry_not_before = NULL WHERE id = ?").run(first.id);
    repositories.recordCiSnapshot(repository.id, 401, sha, "PASSED");
    const second = repositories.claimNextReviewJob();
    if (!second?.claimToken) throw new Error("expected second claim");
    database.sqlite.query("UPDATE review_jobs SET started_at = ? WHERE id = ?").run(restartedAt, second.id);
    database.sqlite.query("UPDATE review_runs SET started_at = ? WHERE id = ?").run(restartedAt, second.claimToken);
    // A historical attempt with an implausibly late finish must not own a live card.
    database.sqlite.query("UPDATE review_runs SET finished_at = ? WHERE id = ?").run(retryNotBefore, first.claimToken);
    expect(cards(repositories)).toMatchObject([{ kind: "RUNNING", updatedAt: restartedAt }]);
    repositories.failReviewJob(second.id, second.claimToken, "controller_summary_rejected");
    database.sqlite.query("UPDATE review_jobs SET finished_at = ? WHERE id = ?").run(failedAt, second.id);
    database.sqlite.query("UPDATE review_runs SET finished_at = ? WHERE id = ?").run(failedAt, second.claimToken);
    expect(cards(repositories)).toMatchObject([{ kind: "INACTIVE", tag: "FAILED", updatedAt: failedAt }]);
  } finally {
    database.close();
  }
});

test("a legitimate live CI fingerprint refresh retains the deferred attempt change time", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("a");
    const snapshot = repositories.recordCiSnapshot(repository.id, 411, sha, "PASSED", undefined, false, "a".repeat(64));
    const queued = repositories.enqueueReviewForPassedHead(
      repository.id,
      411,
      sha,
      identity,
      snapshot,
      true,
      0,
      "manual",
    );
    if (!queued) throw new Error("expected manual queue");
    const claim = repositories.claimNextReviewJob();
    if (!claim?.claimToken) throw new Error("expected live claim");
    const requestedAt = "2026-08-22T00:01:00.000Z",
      startedAt = "2026-08-22T00:02:00.000Z",
      deferredAt = "2026-08-22T00:03:00.000Z";
    database.sqlite
      .query("UPDATE review_jobs SET requested_at = ?, started_at = ? WHERE id = ?")
      .run(requestedAt, startedAt, claim.id);
    database.sqlite.query("UPDATE review_runs SET started_at = ? WHERE id = ?").run(startedAt, claim.claimToken);
    expect(
      repositories.recordCiAndEnqueue(
        repository.id,
        411,
        sha,
        "PASSED",
        undefined,
        identity,
        false,
        false,
        0,
        "b".repeat(64),
      )?.id,
    ).toBe(claim.id);
    const fingerprints = database.sqlite
      .query<{ job_ci: string; run_ci: string }, [string]>(
        "SELECT jobs.ci_fingerprint AS job_ci, runs.ci_fingerprint AS run_ci FROM review_jobs jobs JOIN review_runs runs ON runs.id=jobs.claim_token WHERE jobs.id=?",
      )
      .get(claim.id)!;
    // The claimed row keeps the CI authorization it was claimed under.
    expect(fingerprints.job_ci).toBe(fingerprints.run_ci);
    expect(repositories.deferReviewJob(claim.id, claim.claimToken, completion("ci_running"))).toBeTrue();
    database.sqlite.query("UPDATE review_runs SET finished_at = ? WHERE id = ?").run(deferredAt, claim.claimToken);
    expect(cards(repositories)).toMatchObject([{ kind: "QUEUED", updatedAt: deferredAt }]);
  } finally {
    database.close();
  }
});

test("long unchanged CI histories resolve the current change boundary without quadratic rescans", () => {
  const { database, repositories } = fixture();
  try {
    const sha = head("b"),
      requestedAt = "2026-08-22T00:01:00.000Z",
      changedAt = "2026-08-22T00:02:00.000Z";
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 412,
      headSha: sha,
      source: "poll",
    });
    database.sqlite
      .query("UPDATE review_requests SET observed_at = ? WHERE pull_request_number = 412")
      .run(requestedAt);
    database.sqlite
      .query(`WITH RECURSIVE sequence(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM sequence WHERE n<12000)
      INSERT INTO ci_snapshots(id,repository_id,pull_request_number,head_sha,status,running,observed_at)
      SELECT 'long-ci-'||n,?,412,?,'PENDING',1,CASE WHEN n=1 THEN ? ELSE '2026-08-22T00:03:00.000Z' END FROM sequence`)
      .run(repository.id, sha, changedAt);
    expect(cards(repositories)).toMatchObject([{ kind: "QUEUED", updatedAt: changedAt }]);
  } finally {
    database.close();
  }
}, 5000);

test("same-head failed CI that is still running keeps the CI-running gate when CI is optional", () => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("b");
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 413,
      headSha: sha,
      source: "poll",
    });
    repositories.recordCiSnapshot(repository.id, 413, sha, "FAILED", undefined, true);

    expect(cards(repositories)).toMatchObject([
      {
        kind: "QUEUED",
        gate: { kind: "CI_RUNNING" },
      },
    ]);
  } finally {
    database.close();
  }
});

test.each(["PASSED", "FAILED"] as const)("non-running optional %s CI is observed for admission", (status) => {
  const { database, repositories } = fixture(false);
  try {
    const sha = head("b");
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 416,
      headSha: sha,
      source: "poll",
    });
    repositories.recordCiSnapshot(repository.id, 416, sha, status, undefined, false, undefined, { reviewConfigId });
    expect(cards(repositories)).toMatchObject([
      { kind: "REQUESTED_AWAITING_ADMISSION", ciStatus: status, ciRunning: false },
    ]);
  } finally {
    database.close();
  }
});

test("wrong-head running CI and stale request CI status do not override the current request", () => {
  const { database, repositories } = fixture(false);
  try {
    const currentHead = head("c");
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 414,
      headSha: currentHead,
      source: "poll",
    });
    repositories.recordCiSnapshot(repository.id, 414, currentHead, "PASSED");
    repositories.recordCiSnapshot(repository.id, 414, head("d"), "FAILED", undefined, true);

    const [card] = cards(repositories);
    expect(card).toMatchObject({
      kind: "REQUESTED_AWAITING_CI",
      headSha: currentHead,
      ciRunning: false,
    });
    expect(card && "ciStatus" in card).toBeFalse();
  } finally {
    database.close();
  }
});

test("an unobserved current head is explicitly not shown as running CI", () => {
  const { database, repositories } = fixture(false);
  try {
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 415,
      headSha: head("e"),
      source: "poll",
    });

    expect(cards(repositories)).toMatchObject([{ kind: "REQUESTED_AWAITING_CI", ciRunning: false }]);
  } finally {
    database.close();
  }
});

test("request and displayed CI changes have stable first-observed times across unchanged polling", () => {
  const { database, repositories } = fixture();
  try {
    const sha = head("b");
    const request = { repositoryId: repository.id, pullRequestNumber: 402, headSha: sha, source: "poll" as const };
    repositories.upsertReviewRequest(request);
    const requestedAt = "2026-08-22T00:01:00.000Z";
    database.sqlite
      .query("UPDATE review_requests SET observed_at = ? WHERE pull_request_number = 402")
      .run(requestedAt);
    expect(cards(repositories)).toMatchObject([{ kind: "REQUESTED_AWAITING_CI", updatedAt: requestedAt }]);
    repositories.upsertReviewRequest(request);
    expect(cards(repositories)).toMatchObject([{ updatedAt: requestedAt }]);

    const observations = [
      { status: "PENDING", running: false, kind: "REQUESTED_AWAITING_CI" },
      { status: "FAILED", running: false, kind: "CI_BLOCKED" },
      { status: "FAILED", running: true, kind: "QUEUED" },
      { status: "PASSED", running: false, kind: "REQUESTED_AWAITING_ADMISSION" },
      { status: "FAILED", running: false, kind: "CI_BLOCKED" },
    ] as const;
    for (const [index, observation] of observations.entries()) {
      const changedAt = `2026-08-22T00:0${index + 2}:00.000Z`;
      const snapshot = repositories.recordCiSnapshot(
        repository.id,
        402,
        sha,
        observation.status,
        undefined,
        observation.running,
        undefined,
        { reviewConfigId },
      );
      database.sqlite.query("UPDATE ci_snapshots SET observed_at = ? WHERE id = ?").run(changedAt, snapshot);
      expect(cards(repositories)).toMatchObject([{ kind: observation.kind, updatedAt: changedAt }]);
      repositories.recordCiSnapshot(
        repository.id,
        402,
        sha,
        observation.status,
        "https://example.com/check",
        observation.running,
        "f".repeat(64),
        { reviewConfigId },
      );
      repositories.upsertReviewRequest(request);
      expect(cards(repositories)).toMatchObject([{ kind: observation.kind, updatedAt: changedAt }]);
    }
  } finally {
    database.close();
  }
});

test("timestamps do not borrow from another head or a previous request's run", () => {
  const { database, repositories } = fixture(false);
  try {
    const oldSnapshot = repositories.recordCiSnapshot(repository.id, 403, head("c"), "PASSED");
    const old = repositories.enqueueReviewForPassedHead(
      repository.id,
      403,
      head("c"),
      identity,
      oldSnapshot,
      true,
      0,
      "manual",
    );
    if (!old) throw new Error("expected old manual job");
    const claimed = repositories.claimNextReviewJob();
    if (!claimed?.claimToken) throw new Error("expected old claim");
    repositories.completeReviewJob(claimed.id, claimed.claimToken, "APPROVED", {});
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 403,
      headSha: head("d"),
      source: "poll",
    });
    const requestedAt = "2026-08-22T00:01:00.000Z";
    database.sqlite
      .query("UPDATE review_requests SET observed_at = ? WHERE pull_request_number = 403")
      .run(requestedAt);
    expect(cards(repositories)).toMatchObject([
      { kind: "REQUESTED_AWAITING_CI", headSha: head("d"), updatedAt: requestedAt },
    ]);

    const retrySnapshot = repositories.recordCiSnapshot(repository.id, 404, head("e"), "PASSED");
    const retry = repositories.enqueueReviewForPassedHead(
      repository.id,
      404,
      head("e"),
      identity,
      retrySnapshot,
      true,
      0,
      "manual",
    );
    if (!retry) throw new Error("expected manual retry job");
    const run = repositories.claimNextReviewJob();
    if (!run?.claimToken || run.id !== retry.id) throw new Error("expected manual retry claim");
    repositories.deferReviewJob(run.id, run.claimToken, completion("ci_running"), "2999-01-01T00:00:00.000Z");
    database.sqlite
      .query("UPDATE review_runs SET started_at = ?, finished_at = ? WHERE id = ?")
      .run("2026-08-22T00:00:00.000Z", "2999-01-01T00:00:00.000Z", run.claimToken);
    database.sqlite.query("UPDATE review_jobs SET requested_at = ? WHERE id = ?").run(requestedAt, run.id);
    expect(cards(repositories).find((card) => card.pullRequestNumber === 404)).toMatchObject({
      kind: "QUEUED",
      updatedAt: requestedAt,
    });
    database.sqlite
      .query("UPDATE review_runs SET started_at = ?, evidence_epoch = ? WHERE id = ?")
      .run(requestedAt, "unrelated-epoch", run.claimToken);
    expect(cards(repositories).find((card) => card.pullRequestNumber === 404)).toMatchObject({
      updatedAt: requestedAt,
    });
  } finally {
    database.close();
  }
});

test("operator stopped card uses the captured stop even when the job row is rewritten", () => {
  const { database, repositories } = fixture(false);
  try {
    const snapshotId = repositories.recordCiSnapshot(repository.id, 405, head("f"), "PASSED");
    const queued = repositories.enqueueReviewForPassedHead(
      repository.id,
      405,
      head("f"),
      identity,
      snapshotId,
      true,
      0,
      "manual",
    );
    if (!queued) throw new Error("expected manual queue");
    expect(repositories.cancelDashboardJob(queued.id, "cancelled_by_dashboard").outcome).toBe("cancelled");
    const stoppedAt = "2026-08-22T00:02:00.000Z";
    database.sqlite
      .query("UPDATE audit_log SET created_at = ? WHERE event_type = 'review.operator_stopped'")
      .run(stoppedAt);
    database.sqlite.query("UPDATE review_jobs SET finished_at = ? WHERE id = ?").run(stoppedAt, queued.id);
    expect(cards(repositories)).toMatchObject([{ kind: "INACTIVE", tag: "STOPPED", updatedAt: stoppedAt }]);
    database.sqlite
      .query(
        "UPDATE review_jobs SET state = 'QUEUED', finished_at = NULL, requested_at = ?, completion_code = NULL WHERE id = ?",
      )
      .run("2026-08-22T00:03:00.000Z", queued.id);
    expect(cards(repositories)).toMatchObject([{ kind: "INACTIVE", tag: "STOPPED", updatedAt: stoppedAt }]);
  } finally {
    database.close();
  }
});

test("local completion uses finish time and remote submission ignores repeated observations", () => {
  const { database, repositories } = fixture(false);
  try {
    const snapshotId = repositories.recordCiSnapshot(repository.id, 406, head("a"), "PASSED");
    const queued = repositories.enqueueReviewForPassedHead(
      repository.id,
      406,
      head("a"),
      identity,
      snapshotId,
      true,
      0,
      "manual",
    );
    if (!queued) throw new Error("expected manual queue");
    const claimed = repositories.claimNextReviewJob();
    if (!claimed?.claimToken) throw new Error("expected manual claim");
    repositories.completeReviewJob(claimed.id, claimed.claimToken, "APPROVED", {});
    const completedAt = "2026-08-22T00:03:00.000Z";
    database.sqlite
      .query("UPDATE review_jobs SET requested_at = ?, started_at = ?, finished_at = ? WHERE id = ?")
      .run("2026-08-22T00:01:00.000Z", "2026-08-22T00:02:00.000Z", completedAt, queued.id);
    database.sqlite
      .query("UPDATE review_runs SET started_at = ?, finished_at = ? WHERE id = ?")
      .run("2026-08-22T00:02:00.000Z", completedAt, claimed.claimToken);
    expect(cards(repositories)).toMatchObject([{ kind: "COMPLETED", updatedAt: completedAt }]);

    const remote = {
      repositoryId: repository.id,
      pullRequestNumber: 411,
      headSha: head("a"),
      status: "RESOLVED" as const,
      reviewState: "CHANGES_REQUESTED" as const,
      submittedAt: "2026-08-22T02:04:00+02:00",
    };
    const remoteCard = () => cards(repositories).find((card) => card.pullRequestNumber === 411);
    repositories.recordCompletedReviewSnapshot(remote);
    expect(remoteCard()).toMatchObject({ kind: "COMPLETED", updatedAt: "2026-08-22T00:04:00.000Z" });
    repositories.recordCompletedReviewSnapshot({ ...remote, observedAt: "2026-08-22T00:06:00.000Z" });
    expect(remoteCard()).toMatchObject({ updatedAt: "2026-08-22T00:04:00.000Z" });
    repositories.recordCompletedReviewSnapshot({ ...remote, status: "MERGED", observedAt: "2026-08-22T00:07:00.000Z" });
    expect(remoteCard()).toMatchObject({ tag: "MERGED WITHOUT FIX", updatedAt: "2026-08-22T00:07:00.000Z" });
    repositories.recordCompletedReviewSnapshot({ ...remote, status: "MERGED", observedAt: "2026-08-22T00:08:00.000Z" });
    expect(remoteCard()).toMatchObject({ updatedAt: "2026-08-22T00:07:00.000Z" });
  } finally {
    database.close();
  }
});

test("publication cards use intent transitions, post fences and confirmation, not reconciliation leases", () => {
  const { database, repositories } = fixture(false);
  try {
    const publication = publicationIdentity(407, head("b"), "7");
    const action = materialize(repositories, publication, "timestamp publication").action;
    const pendingAt = database.sqlite
      .query<{ updated_at: string }, [string]>("SELECT updated_at FROM review_publication_intents WHERE id = ?")
      .get(action.intentId)!.updated_at;
    expect(cards(repositories)).toMatchObject([{ kind: "QUEUED", updatedAt: pendingAt }]);
    materialize(repositories, publication, "timestamp publication");
    expect(cards(repositories)).toMatchObject([{ kind: "QUEUED", updatedAt: pendingAt }]);
    const reservation = repositories.reservePublicationIntentV2(action.intentId, action.actionId);
    if (!reservation) throw new Error("expected publication reservation");
    expect(
      repositories.deferPublicationReservationV2(
        action.intentId,
        action.actionId,
        reservation.claimToken,
        "2999-01-01T00:00:00.000Z",
        "rate limited",
      ),
    ).toBeTrue();
    const deferredAt = database.sqlite
      .query<{ updated_at: string }, [string]>("SELECT updated_at FROM review_publication_intents WHERE id = ?")
      .get(action.intentId)!.updated_at;
    expect(cards(repositories)).toMatchObject([{ kind: "PUBLICATION_RETRYING", updatedAt: deferredAt }]);
    materialize(repositories, publication, "timestamp publication");
    expect(cards(repositories)).toMatchObject([{ kind: "PUBLICATION_RETRYING", updatedAt: deferredAt }]);
    setPublicationState(database, action, "AMBIGUOUS");
    const fencedAt = database.sqlite
      .query<{ post_fenced_at: string }, [string]>("SELECT post_fenced_at FROM action_reservations WHERE id = ?")
      .get(action.actionId)!.post_fenced_at;
    expect(cards(repositories)).toMatchObject([{ kind: "PUBLICATION_RECONCILING", updatedAt: fencedAt }]);
    database.sqlite
      .query(
        "UPDATE action_reservations SET state = 'RECONCILING', updated_at = ?, reconciliation_lease_expires_at = ? WHERE id = ?",
      )
      .run("2999-01-01T00:00:00.000Z", "2999-01-01T00:00:00.000Z", action.actionId);
    expect(cards(repositories)).toMatchObject([{ kind: "PUBLICATION_RECONCILING", updatedAt: fencedAt }]);
    setPublicationState(database, action, "CONFIRMED");
    const confirmedAt = database.sqlite
      .query<{ confirmed_at: string }, [string]>("SELECT confirmed_at FROM action_reservations WHERE id = ?")
      .get(action.actionId)!.confirmed_at;
    expect(cards(repositories)).toMatchObject([{ kind: "COMPLETED", updatedAt: confirmedAt }]);
  } finally {
    database.close();
  }
});

test("missing or invalid RFC 3339 event evidence stays absent and valid dates normalize without reordering cards", () => {
  const { database, repositories } = fixture(false);
  try {
    for (const number of [408, 409]) {
      const snapshotId = repositories.recordCiSnapshot(repository.id, number, head("c"), "PASSED");
      const queued = repositories.enqueueReviewForPassedHead(
        repository.id,
        number,
        head("c"),
        identity,
        snapshotId,
        true,
        0,
        "manual",
      );
      if (!queued) throw new Error("expected manual queue");
      database.sqlite
        .query("UPDATE review_jobs SET requested_at = ? WHERE id = ?")
        .run(number === 408 ? "2026-02-30T00:00:00Z" : "2026-08-22T02:00:00+02:00", queued.id);
    }
    expect(cards(repositories).map((card) => card.pullRequestNumber)).toEqual([409, 408]);
    expect(cards(repositories)[0]).toMatchObject({ updatedAt: "2026-08-22T00:00:00.000Z" });
    expect(cards(repositories)[1]).not.toHaveProperty("updatedAt");
    database.sqlite.query("UPDATE review_jobs SET requested_at = '' WHERE pull_request_number = 409").run();
    expect(cards(repositories).every((card) => card.updatedAt === undefined)).toBeTrue();
    repositories.upsertReviewRequest({
      repositoryId: repository.id,
      pullRequestNumber: 410,
      headSha: head("d"),
      source: "poll",
    });
    database.sqlite
      .query(
        "UPDATE review_requests SET observed_at = '', requested_at = '2026-08-22T00:00:00' WHERE pull_request_number = 410",
      )
      .run();
    expect(cards(repositories).find((card) => card.pullRequestNumber === 410)).not.toHaveProperty("updatedAt");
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
  expect(renderer).toContain("if(item.jobId&&item.retryable===true)");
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
