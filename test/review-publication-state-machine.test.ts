import { expect, test } from "bun:test";
import { canonicalizeJson, sha256Hex } from "../src/contracts/canonical.js";
import { createDescriptionObservationV1 } from "../src/github-user/pr-intent.js";
import { ParangDatabase } from "../src/storage/database.js";
import { Repositories } from "../src/storage/repositories.js";
import {
  canonicalPublicationIdentityV2,
  makeDescriptionSnapshotKey,
  publicationActionKeyV2,
  publicationBodyDigestV2,
  publicationIdentityDigestV2,
  publicationMarkerV2,
} from "../src/storage/repository-types.js";

const headSha = "a".repeat(40);
const baseSha = "b".repeat(40);
const policyDigest = "c".repeat(64);
const reviewConfigId = "d".repeat(64);
const requestEpoch = "2026-08-29T00:00:00.000Z";
const repository = {
  id: "outcomes-repo",
  provider: "github" as const,
  externalId: "acme/outcomes",
  owner: "acme",
  name: "outcomes",
  defaultBranch: "main",
  enabled: true,
  requirePassedCi: true,
  reviewConfigId,
  policyDigest,
};
const description = createDescriptionObservationV1({ title: "Publication state", body: "Exact publication authority" });
const ciFingerprint = sha256Hex(canonicalizeJson({ headSha: headSha.toLowerCase(), status: "PASSED", running: false }));

function setupPublicationAuthority(repositories: Repositories) {
  repositories.upsertRepository(repository);
  repositories.upsertReviewRequest({
    repositoryId: repository.id,
    pullRequestNumber: 7,
    headSha,
    source: "poll",
    requestedAt: requestEpoch,
    requestEpoch,
  });
  const descriptionSnapshotKey = makeDescriptionSnapshotKey({
    repositoryId: repository.id,
    pullRequestNumber: 7,
    headSha,
    baseSha,
    observedDescriptionDigest: description.observedDescriptionDigest,
  });
  repositories.insertOrGetReviewDescriptionSnapshot({
    repositoryId: repository.id,
    pullRequestNumber: 7,
    headSha,
    baseSha,
    observedDescriptionDigest: description.observedDescriptionDigest,
    projectionDigest: description.projection.projectionDigest,
    projection: description.projection,
  });
  const queued = repositories.recordCiAndEnqueue(
    repository.id,
    7,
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
  return { job, descriptionSnapshotKey };
}

test("v2 canonical bytes, digest, key, and marker exclude auxiliary authority metadata", () => {
  const identity = {
    channel: "review" as const,
    repositoryId: "repo-1",
    pullRequestNumber: 7,
    headSha,
    baseSha,
    verdict: "APPROVED" as const,
    evidenceEpoch: "e".repeat(64),
    requestEpoch: "request-a",
    ciFingerprint: "f".repeat(64),
    reviewConfigId: "config-a",
    policyDigest,
    observedDescriptionDigest: "d".repeat(64),
    projectionDigest: "1".repeat(64),
    descriptionSnapshotKey: "snapshot-a",
  };
  const canonical =
    '{"baseSha":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","channel":"review","evidenceEpoch":"eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee","headSha":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","pullRequestNumber":7,"repositoryId":"repo-1","verdict":"APPROVED","version":2}';
  const digest = "6200f929730f71b7b9f99ad198a610fabf3b38291df16e19a9fc38f60722e689";
  expect(canonicalPublicationIdentityV2(identity)).toBe(canonical);
  expect(publicationIdentityDigestV2(identity)).toBe(digest);
  expect(publicationActionKeyV2(identity)).toBe(`pub.v2:review:APPROVED:${digest}`);
  expect(publicationMarkerV2(identity)).toBe(`<!-- parang:pub.v2:${digest} -->`);
  expect(
    publicationIdentityDigestV2({
      ...identity,
      requestEpoch: "request-b",
      ciFingerprint: "2".repeat(64),
      reviewConfigId: "config-b",
      policyDigest: "3".repeat(64),
      observedDescriptionDigest: "4".repeat(64),
      projectionDigest: "5".repeat(64),
      descriptionSnapshotKey: "snapshot-b",
    }),
  ).toBe(digest);
});

test("same canonical identity rejects auxiliary or body drift while a new evidence epoch is distinct", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const { job, descriptionSnapshotKey } = setupPublicationAuthority(repositories);
    const identity = {
      channel: "ci_failure" as const,
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      baseSha,
      verdict: "APPROVED" as const,
      evidenceEpoch: job.evidenceEpoch!,
      requestEpoch: job.requestEpoch!,
      ciFingerprint: job.ciFingerprint!,
      reviewConfigId,
      policyDigest,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      descriptionSnapshotKey,
    };
    const marker = publicationMarkerV2(identity);
    const body = `review\n${marker}`;
    const first = repositories.materializePublicationIntentV2({ ...identity, body });
    expect(() =>
      repositories.materializePublicationIntentV2({ ...identity, requestEpoch: "2026-08-30T00:00:00.000Z", body }),
    ).toThrow("publication identity conflicts");
    expect(() => repositories.materializePublicationIntentV2({ ...identity, body: `changed\n${marker}` })).toThrow(
      "publication identity conflicts",
    );

    const nextIdentity = { ...identity, evidenceEpoch: "f".repeat(64) };
    const next = repositories.materializePublicationIntentV2({
      ...nextIdentity,
      body: `review\n${publicationMarkerV2(nextIdentity)}`,
    });
    expect(next.identityDigest).not.toBe(first.identityDigest);
    expect(next.intentId).not.toBe(first.intentId);
    expect(publicationActionKeyV2(nextIdentity)).not.toBe(publicationActionKeyV2(identity));
    expect(publicationMarkerV2(nextIdentity)).not.toBe(marker);
  } finally {
    database.close();
  }
});

test("v2 fence seals one endpoint and rejects all same-identity rearm or target switching", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const { job, descriptionSnapshotKey } = setupPublicationAuthority(repositories);
    const identity = {
      channel: "ci_failure" as const,
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      baseSha,
      verdict: "APPROVED" as const,
      evidenceEpoch: job.evidenceEpoch!,
      requestEpoch: job.requestEpoch!,
      ciFingerprint: job.ciFingerprint!,
      reviewConfigId,
      policyDigest,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      descriptionSnapshotKey,
    };
    const body = `review\n${publicationMarkerV2(identity)}`;
    const action = repositories.materializePublicationIntentV2({ ...identity, body });
    const owner = { jobId: job.id, jobEpoch: job.evidenceEpoch!, jobClaimToken: job.claimToken! };
    const reservation = repositories.reservePublicationIntentV2(action.intentId, action.actionId, owner);
    if (!reservation) throw new Error("expected v2 reservation");
    const fence = {
      intentId: action.intentId,
      actionId: action.actionId,
      identityDigest: action.identityDigest,
      actionKey: publicationActionKeyV2(identity),
      bodyDigest: publicationBodyDigestV2(body),
      claimToken: reservation.claimToken,
    };
    const staleFingerprint = sha256Hex(
      canonicalizeJson({ headSha: headSha.toLowerCase(), status: "PENDING", running: true }),
    );
    repositories.recordCiSnapshot(repository.id, 7, headSha, "PENDING", undefined, true, staleFingerprint, {
      reviewConfigId: "a".repeat(64),
      policyDigest: "e".repeat(64),
    });
    expect(repositories.fencePublicationV2({ ...fence, target: "formal_review" })).toBeTrue();
    expect(repositories.reservePublicationIntentV2(action.intentId, action.actionId, owner)).toBeNull();
    expect(repositories.fencePublicationV2({ ...fence, target: "formal_review" })).toBeFalse();
    expect(repositories.fencePublicationV2({ ...fence, target: "pr_comment" })).toBeFalse();
  } finally {
    database.close();
  }
});

test("a current digest change blocks an older reserved job and intent despite compatible CI", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const { job, descriptionSnapshotKey } = setupPublicationAuthority(repositories);
    const identity = {
      channel: "ci_failure" as const,
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      baseSha,
      verdict: "APPROVED" as const,
      evidenceEpoch: job.evidenceEpoch!,
      requestEpoch: job.requestEpoch!,
      ciFingerprint: job.ciFingerprint!,
      reviewConfigId,
      policyDigest,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      descriptionSnapshotKey,
    };
    const body = `review\n${publicationMarkerV2(identity)}`;
    const action = repositories.materializePublicationIntentV2({ ...identity, body });
    const owner = { jobId: job.id, jobEpoch: job.evidenceEpoch!, jobClaimToken: job.claimToken! };
    const reservation = repositories.reservePublicationIntentV2(action.intentId, action.actionId, owner);
    if (!reservation) throw new Error("expected old-policy reservation");
    const unreservedIdentity = { ...identity, evidenceEpoch: "f".repeat(64) };
    const unreservedBody = `review\n${publicationMarkerV2(unreservedIdentity)}`;
    const unreservedAction = repositories.materializePublicationIntentV2({
      ...unreservedIdentity,
      body: unreservedBody,
    });
    repositories.upsertRepository({ ...repository, policyDigest: "f".repeat(64) });
    repositories.recordCiSnapshot(repository.id, 7, headSha, "PASSED", undefined, false, job.ciFingerprint, {
      reviewConfigId,
      policyDigest: "f".repeat(64),
    });

    expect(repositories.reservePublicationIntentV2(unreservedAction.intentId, unreservedAction.actionId)).toBeNull();
    expect(
      repositories.fencePublicationV2({
        intentId: action.intentId,
        actionId: action.actionId,
        identityDigest: action.identityDigest,
        actionKey: publicationActionKeyV2(identity),
        bodyDigest: publicationBodyDigestV2(body),
        claimToken: reservation.claimToken,
        target: "formal_review",
      }),
    ).toBeFalse();
    expect(repositories.hasLiveReviewClaim(job.id, job.claimToken!)).toBeTrue();
    expect(
      database.sqlite.query("SELECT state FROM action_reservations WHERE id = ?").get(action.actionId),
    ).toMatchObject({
      state: "RESERVED",
    });
  } finally {
    database.close();
  }
});

test("a current-policy CI failure blocks the owned publication fence", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const { job, descriptionSnapshotKey } = setupPublicationAuthority(repositories);
    const identity = {
      channel: "ci_failure" as const,
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      baseSha,
      verdict: "APPROVED" as const,
      evidenceEpoch: job.evidenceEpoch!,
      requestEpoch: job.requestEpoch!,
      ciFingerprint: job.ciFingerprint!,
      reviewConfigId,
      policyDigest,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      descriptionSnapshotKey,
    };
    const body = `review\n${publicationMarkerV2(identity)}`;
    const action = repositories.materializePublicationIntentV2({ ...identity, body });
    const owner = { jobId: job.id, jobEpoch: job.evidenceEpoch!, jobClaimToken: job.claimToken! };
    const reservation = repositories.reservePublicationIntentV2(action.intentId, action.actionId, owner);
    if (!reservation) throw new Error("expected current-policy reservation");
    const failedFingerprint = sha256Hex(
      canonicalizeJson({ headSha: headSha.toLowerCase(), status: "FAILED", running: false }),
    );
    repositories.recordCiSnapshot(repository.id, 7, headSha, "FAILED", undefined, false, failedFingerprint, {
      reviewConfigId,
      policyDigest,
    });

    expect(
      repositories.fencePublicationV2({
        intentId: action.intentId,
        actionId: action.actionId,
        identityDigest: action.identityDigest,
        actionKey: publicationActionKeyV2(identity),
        bodyDigest: publicationBodyDigestV2(body),
        claimToken: reservation.claimToken,
        target: "formal_review",
      }),
    ).toBeFalse();
  } finally {
    database.close();
  }
});

test("compatible wrong-head and unknown CI observations remain fence barriers", () => {
  const scenarios: readonly {
    readonly headSha: string;
    readonly status: "PASSED" | "PENDING";
    readonly running: boolean;
    readonly sourcePolicy?: { readonly reviewConfigId: string; readonly policyDigest: string };
  }[] = [
    { headSha: "f".repeat(40), status: "PASSED", running: false, sourcePolicy: { reviewConfigId, policyDigest } },
    { headSha, status: "PENDING", running: true },
  ];
  for (const scenario of scenarios) {
    const database = new ParangDatabase(":memory:");
    try {
      const repositories = new Repositories(database);
      const { job, descriptionSnapshotKey } = setupPublicationAuthority(repositories);
      const identity = {
        channel: "ci_failure" as const,
        repositoryId: repository.id,
        pullRequestNumber: 7,
        headSha,
        baseSha,
        verdict: "APPROVED" as const,
        evidenceEpoch: job.evidenceEpoch!,
        requestEpoch: job.requestEpoch!,
        ciFingerprint: job.ciFingerprint!,
        reviewConfigId,
        policyDigest,
        observedDescriptionDigest: description.observedDescriptionDigest,
        projectionDigest: description.projection.projectionDigest,
        descriptionSnapshotKey,
      };
      const body = `review\n${publicationMarkerV2(identity)}`;
      const action = repositories.materializePublicationIntentV2({ ...identity, body });
      const reservation = repositories.reservePublicationIntentV2(action.intentId, action.actionId, {
        jobId: job.id,
        jobEpoch: job.evidenceEpoch!,
        jobClaimToken: job.claimToken!,
      });
      if (!reservation) throw new Error("expected v2 reservation");
      repositories.recordCiSnapshot(
        repository.id,
        7,
        scenario.headSha,
        scenario.status,
        undefined,
        scenario.running,
        sha256Hex(
          canonicalizeJson({
            headSha: scenario.headSha.toLowerCase(),
            status: scenario.status,
            running: scenario.running,
          }),
        ),
        scenario.sourcePolicy,
      );

      expect(
        repositories.fencePublicationV2({
          intentId: action.intentId,
          actionId: action.actionId,
          identityDigest: action.identityDigest,
          actionKey: publicationActionKeyV2(identity),
          bodyDigest: publicationBodyDigestV2(body),
          claimToken: reservation.claimToken,
          target: "formal_review",
        }),
      ).toBeFalse();
    } finally {
      database.close();
    }
  }
});

test("ownerless v2 CI-failure fence ignores a later foreign-policy observation", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const { job, descriptionSnapshotKey } = setupPublicationAuthority(repositories);
    const failedFingerprint = sha256Hex(
      canonicalizeJson({ headSha: headSha.toLowerCase(), status: "FAILED", running: false }),
    );
    repositories.recordCiSnapshot(repository.id, 7, headSha, "FAILED", undefined, false, failedFingerprint, {
      reviewConfigId,
      policyDigest,
    });
    const identity = {
      channel: "ci_failure" as const,
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      baseSha,
      verdict: "APPROVED" as const,
      evidenceEpoch: job.evidenceEpoch!,
      requestEpoch: job.requestEpoch!,
      ciFingerprint: failedFingerprint,
      reviewConfigId,
      policyDigest,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      descriptionSnapshotKey,
    };
    const body = `review\n${publicationMarkerV2(identity)}`;
    const action = repositories.materializePublicationIntentV2({ ...identity, body });
    const reservation = repositories.reservePublicationIntentV2(action.intentId, action.actionId);
    if (!reservation) throw new Error("expected ownerless CI-failure reservation");
    repositories.recordCiSnapshot(
      repository.id,
      7,
      headSha,
      "PENDING",
      undefined,
      true,
      sha256Hex(canonicalizeJson({ headSha: headSha.toLowerCase(), status: "PENDING", running: true })),
      { reviewConfigId: "a".repeat(64), policyDigest: "e".repeat(64) },
    );

    expect(
      repositories.fencePublicationV2({
        intentId: action.intentId,
        actionId: action.actionId,
        identityDigest: action.identityDigest,
        actionKey: publicationActionKeyV2(identity),
        bodyDigest: publicationBodyDigestV2(body),
        claimToken: reservation.claimToken,
        target: "formal_review",
      }),
    ).toBeTrue();
  } finally {
    database.close();
  }
});

test("pre-fence recovery does not replay a failed review or revive its publication claim", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const { job, descriptionSnapshotKey } = setupPublicationAuthority(repositories);
    const identity = {
      channel: "ci_failure" as const,
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      baseSha,
      verdict: "APPROVED" as const,
      evidenceEpoch: job.evidenceEpoch!,
      requestEpoch: job.requestEpoch!,
      ciFingerprint: job.ciFingerprint!,
      reviewConfigId,
      policyDigest,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      descriptionSnapshotKey,
    };
    const body = `review\n${publicationMarkerV2(identity)}`;
    const action = repositories.materializePublicationIntentV2({ ...identity, body });
    const oldOwner = { jobId: job.id, jobEpoch: job.evidenceEpoch!, jobClaimToken: job.claimToken! };
    const oldReservation = repositories.reservePublicationIntentV2(action.intentId, action.actionId, oldOwner);
    if (!oldReservation) throw new Error("expected old reservation");
    repositories.reconcileStartup();
    expect(repositories.claimNextReviewJob()).toBeNull();
    expect(database.sqlite.query("SELECT state FROM review_jobs WHERE id = ?").get(job.id)).toMatchObject({
      state: "FAILED",
    });
    expect(repositories.reservePublicationIntentV2(action.intentId, action.actionId, oldOwner)).toBeNull();
    expect(
      repositories.fencePublicationV2({
        intentId: action.intentId,
        actionId: action.actionId,
        identityDigest: action.identityDigest,
        actionKey: publicationActionKeyV2(identity),
        bodyDigest: publicationBodyDigestV2(body),
        claimToken: oldReservation.claimToken,
        target: "formal_review",
      }),
    ).toBeFalse();
  } finally {
    database.close();
  }
});

test("transiently deferred owner reservation accepts only the still-current exact job claim", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const { job, descriptionSnapshotKey } = setupPublicationAuthority(repositories);
    const identity = {
      channel: "ci_failure" as const,
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      baseSha,
      verdict: "APPROVED" as const,
      evidenceEpoch: job.evidenceEpoch!,
      requestEpoch: job.requestEpoch!,
      ciFingerprint: job.ciFingerprint!,
      reviewConfigId,
      policyDigest,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      descriptionSnapshotKey,
    };
    const body = `review\n${publicationMarkerV2(identity)}`;
    const action = repositories.materializePublicationIntentV2({ ...identity, body });
    const owner = { jobId: job.id, jobEpoch: job.evidenceEpoch!, jobClaimToken: job.claimToken! };
    const first = repositories.reservePublicationIntentV2(action.intentId, action.actionId, owner);
    if (!first) throw new Error("expected first reservation");
    expect(
      repositories.deferPublicationReservationV2(
        action.intentId,
        action.actionId,
        first.claimToken,
        "2026-08-29T00:01:00.000Z",
        "transient",
      ),
    ).toBeTrue();
    const second = repositories.reservePublicationIntentV2(action.intentId, action.actionId, owner);
    if (!second) throw new Error("expected same-claim retry reservation");
    expect(second.claimToken).not.toBe(first.claimToken);
    expect(
      repositories.fencePublicationV2({
        intentId: action.intentId,
        actionId: action.actionId,
        identityDigest: action.identityDigest,
        actionKey: publicationActionKeyV2(identity),
        bodyDigest: publicationBodyDigestV2(body),
        claimToken: first.claimToken,
        target: "formal_review",
      }),
    ).toBeFalse();
    expect(
      repositories.fencePublicationV2({
        intentId: action.intentId,
        actionId: action.actionId,
        identityDigest: action.identityDigest,
        actionKey: publicationActionKeyV2(identity),
        bodyDigest: publicationBodyDigestV2(body),
        claimToken: second.claimToken,
        target: "formal_review",
      }),
    ).toBeTrue();
  } finally {
    database.close();
  }
});

test("expired reconciliation claims are reclaimed by token CAS without reopening publication", () => {
  const database = new ParangDatabase(":memory:");
  try {
    const repositories = new Repositories(database);
    const { job, descriptionSnapshotKey } = setupPublicationAuthority(repositories);
    const identity = {
      channel: "ci_failure" as const,
      repositoryId: repository.id,
      pullRequestNumber: 7,
      headSha,
      baseSha,
      verdict: "APPROVED" as const,
      evidenceEpoch: job.evidenceEpoch!,
      requestEpoch: job.requestEpoch!,
      ciFingerprint: job.ciFingerprint!,
      reviewConfigId,
      policyDigest,
      observedDescriptionDigest: description.observedDescriptionDigest,
      projectionDigest: description.projection.projectionDigest,
      descriptionSnapshotKey,
    };
    const body = `review\n${publicationMarkerV2(identity)}`;
    const action = repositories.materializePublicationIntentV2({ ...identity, body });
    const reservation = repositories.reservePublicationIntentV2(action.intentId, action.actionId, {
      jobId: job.id,
      jobEpoch: job.evidenceEpoch!,
      jobClaimToken: job.claimToken!,
    });
    if (!reservation) throw new Error("expected reservation");
    expect(
      repositories.fencePublicationV2({
        ...action,
        actionKey: publicationActionKeyV2(identity),
        bodyDigest: publicationBodyDigestV2(body),
        claimToken: reservation.claimToken,
        target: "formal_review",
      }),
    ).toBeTrue();
    expect(repositories.markPublicationPostAmbiguousV2(action.intentId, action.actionId, "formal_review")).toBeTrue();
    const first = repositories.claimPublicationReconciliationWork(1)[0];
    if (!first) throw new Error("expected reconciliation work");
    database.sqlite
      .query(
        "UPDATE action_reservations SET reconciliation_lease_expires_at = ? WHERE id = ? AND reconciliation_token = ?",
      )
      .run("2000-01-01T00:00:00.000Z", action.actionId, first.reconciliationToken);
    const reclaimed = repositories.claimPublicationReconciliationWork(1)[0];
    if (!reclaimed) throw new Error("expected expired reconciliation reclaim");
    expect(reclaimed.reconciliationToken).not.toBe(first.reconciliationToken);
    expect(reclaimed.actionId).toBe(action.actionId);
    expect(
      database.sqlite
        .query<{ state: string; publication_target: string }, [string]>(
          "SELECT state, publication_target FROM action_reservations WHERE id = ?",
        )
        .get(action.actionId),
    ).toEqual({ state: "RECONCILING", publication_target: "formal_review" });
  } finally {
    database.close();
  }
});
